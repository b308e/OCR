/* Tintenfuchs-CRNN (CNN + 2x BiLSTM, CTC) als lokale Alternative zu
 * Tesseract/TrOCR. Modell: public/models/tintenfuchs.onnx (exportiert aus
 * LESUNG/Tintenfuchs_0.05.pth; Architektur/Vorverarbeitung rekonstruiert,
 * siehe docs/OCR_VERGLEICH_TINTENFUCHS.md).
 * Zeichensatz: Index 0 = Blank, 1..95 = ASCII ab Leerzeichen (Codepoint-31),
 * 96..351 = Unicode ab 192 (Codepoint-96) – verifiziert an den Testdaten
 * (ß=127, ä=132, ö=150). Eingang: Grau, Höhe 40, Breite proportional,
 * Werte auf [-1, 1] (weiß = +1). */

const MODEL_URL = `${import.meta.env.BASE_URL}models/tintenfuchs.onnx`;
const INPUT_H = 40;

type OrtSession = Awaited<ReturnType<typeof import('onnxruntime-web').InferenceSession.create>>;
let sessionPromise: Promise<OrtSession> | null = null;

function getSession(): Promise<OrtSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = await import('onnxruntime-web');
      // WASM-Dateien lokal ausliefern (public/ort/), nicht von CDN.
      ort.env.wasm.wasmPaths = `${import.meta.env.BASE_URL}ort/`;
      return ort.InferenceSession.create(MODEL_URL, { executionProviders: ['wasm'] });
    })();
  }
  return sessionPromise;
}

export function tintenfuchsChar(idx: number): string {
  if (idx <= 0) return '';
  return String.fromCodePoint(idx <= 95 ? idx + 31 : idx + 96);
}

function decodeGreedy(logits: Float32Array, time: number, classes: number): string {
  let out = '';
  let prev = -1;
  for (let t = 0; t < time; t += 1) {
    let best = 0;
    let bestV = -Infinity;
    const row = t * classes;
    for (let c = 0; c < classes; c += 1) {
      const v = logits[row + c];
      if (v > bestV) { bestV = v; best = c; }
    }
    if (best !== prev && best !== 0) out += tintenfuchsChar(best);
    prev = best;
  }
  return out.trim();
}

interface Band { y0: number; y1: number; x0: number; x1: number; ink: number }

/** Zeilenbänder aus der Zeilenprojektion der Tinte (dunkler als Papierpegel). */
function findLineBands(gray: Uint8Array, w: number, h: number): Band[] {
  const step = Math.max(1, Math.floor(gray.length / 40000));
  const sample: number[] = [];
  for (let i = 0; i < gray.length; i += step) sample.push(gray[i]);
  sample.sort((a, b) => a - b);
  const paper = sample[Math.floor(sample.length * 0.9)] ?? 255;
  const thr = Math.min(220, paper - 45);
  const rowInk = new Int32Array(h);
  for (let y = 0; y < h; y += 1) {
    let n = 0;
    const row = y * w;
    for (let x = 0; x < w; x += 1) if (gray[row + x] < thr) n += 1;
    rowInk[y] = n;
  }
  const bands: Band[] = [];
  let y = 0;
  while (y < h) {
    if (rowInk[y] === 0) { y += 1; continue; }
    let y1 = y;
    let gap = 0;
    let lastInk = y;
    while (y1 < h && gap <= Math.max(3, Math.round(h * 0.012))) {
      if (rowInk[y1] > 0) { lastInk = y1; gap = 0; } else gap += 1;
      y1 += 1;
    }
    y1 = lastInk + 1;
    let ink = 0; let x0 = w; let x1 = 0;
    for (let yy = y; yy < y1; yy += 1) {
      const row = yy * w;
      for (let x = 0; x < w; x += 1) {
        if (gray[row + x] < thr) { ink += 1; if (x < x0) x0 = x; if (x > x1) x1 = x; }
      }
    }
    if (y1 - y >= 6 && ink >= 20 && x1 > x0) bands.push({ y0: y, y1, x0, x1, ink });
    y = y1;
  }
  // Kleinere Stö­r-Bänder (Punkt-/Datumreste benachbarter Zeilen) verwerfen:
  if (bands.length > 1) {
    const heights = bands.map((b) => b.y1 - b.y0).sort((a, b) => a - b);
    const med = heights[Math.floor(heights.length / 2)] || 10;
    return bands.filter((b) => b.y1 - b.y0 >= med * 0.35 && b.ink >= 40);
  }
  return bands;
}

async function recognizeBand(
  session: OrtSession,
  bmp: ImageBitmap,
  band: Band,
  fullW: number,
  fullH: number,
): Promise<string> {
  const ort = await import('onnxruntime-web');
  const padY = Math.round((band.y1 - band.y0) * 0.18);
  const padX = Math.round((band.x1 - band.x0) * 0.01) + 2;
  const sx = Math.max(0, band.x0 - padX);
  const sy = Math.max(0, band.y0 - padY);
  const sw = Math.min(fullW - sx, band.x1 - band.x0 + padX * 2);
  const sh = Math.min(fullH - sy, band.y1 - band.y0 + padY * 2);
  const targetW = Math.max(16, Math.min(1400, Math.round((sw * INPUT_H) / Math.max(1, sh))));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = INPUT_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '';
  ctx.imageSmoothingEnabled = true;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, targetW, INPUT_H);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, targetW, INPUT_H);
  const data = ctx.getImageData(0, 0, targetW, INPUT_H).data;
  const input = new Float32Array(targetW * INPUT_H);
  for (let i = 0; i < targetW * INPUT_H; i += 1) {
    const g = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000;
    input[i] = (g / 255) * 2 - 1;
  }
  const tensor = new ort.Tensor('float32', input, [1, 1, INPUT_H, targetW]);
  const out = await session.run({ input: tensor });
  const logits = out.logits as unknown as { data: Float32Array; dims: readonly number[] };
  const classes = logits.dims[2] ?? 352;
  return decodeGreedy(logits.data, logits.dims[1] ?? 0, classes);
}

/** Erkennt alle Zeilen im (bereits zugeschnittenen/gedrehten) Adressbild. */
export async function recognizeTintenfuchs(
  blob: Blob,
  onStatus?: (msg: string) => void,
): Promise<string> {
  onStatus?.('Tintenfuchs-Modell wird geladen (lokal, ~15 MB) …');
  const session = await getSession();
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, 1800 / bmp.width);
  const w = Math.max(16, Math.round(bmp.width * scale));
  const h = Math.max(16, Math.round(bmp.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas nicht verfügbar');
  ctx.drawImage(bmp, 0, 0, w, h);
  const src = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    gray[i] = (src[i * 4] * 299 + src[i * 4 + 1] * 587 + src[i * 4 + 2] * 114) / 1000;
  }
  let bands = findLineBands(gray, w, h);
  if (bands.length === 0) bands = [{ y0: 0, y1: h, x0: 0, x1: w, ink: 1 }];
  if (bands.length > 8) bands = bands.slice(0, 8);
  const lines: string[] = [];
  for (const band of bands) {
    const text = await recognizeBand(session, bmp, {
      y0: Math.round(band.y0 / scale), y1: Math.round(band.y1 / scale),
      x0: Math.round(band.x0 / scale), x1: Math.round(band.x1 / scale), ink: band.ink,
    }, bmp.width, bmp.height);
    if (text) lines.push(text);
  }
  return lines.join('\n');
}
