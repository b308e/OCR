/* Kamera-Kalibrierung:
   - DIN-A4-Referenz: Viereck im Foto finden, Perspektive per Homographie auf die
     Blattebene entzerren (210 x 297 mm bekannt -> Umschlag in mm messbar).
   - Weißabgleich/Flatfield: Weißes Blatt (vollflächig) -> Weißabgleich-Faktoren
     + Helligkeits-Raster gegen Vignettierung/ungleichmäßige Beleuchtung.
   Ein Schwarzbild-Abzug wird bewusst nicht angeboten: Ohne feste Belichtung
   (Browser/Foto-Auswahl) ist ein abgedecktes Foto nicht vergleichbar. */
import { bestTextBlock, findTextBlocks, detectEnvelopeInPlane } from './textblock';

export interface Pt { x: number; y: number }
/** TL, TR, BR, BL in Bruchteilen der Bildbreite/-höhe (0..1). */
export type QuadFrac = [Pt, Pt, Pt, Pt];

export const A4_W_MM = 210;
export const A4_H_MM = 297;

function otsu(gray: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const g of gray) hist[g] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0; let wB = 0; let best = -1; let thr = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Größtes helles Objekt (z. B. A4-Blatt) als Viereck (TL,TR,BR,BL, Bruchteile). */
export function detectBrightQuad(source: CanvasImageSource & { width: number; height: number }): QuadFrac | null {
  const sw = source.width;
  const sh = source.height;
  if (!sw || !sh) return null;
  const scale = Math.min(1, 240 / Math.max(sw, sh));
  const w = Math.max(16, Math.round(sw * scale));
  const h = Math.max(16, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  const thr = otsu(gray);
  const label = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  for (let start = 0; start < w * h; start += 1) {
    if (gray[start] <= thr || label[start] >= 0) continue;
    const id = sizes.length;
    let size = 0;
    const stack = [start];
    label[start] = id;
    while (stack.length > 0) {
      const idx = stack.pop() as number;
      size += 1;
      const px = idx % w; const py = Math.floor(idx / w);
      const nb = [idx - 1, idx + 1, idx - w, idx + w];
      for (const n of nb) {
        if (n < 0 || n >= w * h || label[n] >= 0 || gray[n] <= thr) continue;
        if ((n === idx - 1 || n === idx + 1) && Math.floor(n / w) !== py) continue;
        label[n] = id;
        stack.push(n);
      }
    }
    sizes.push(size);
  }
  if (sizes.length === 0) return null;
  let bestId = 0;
  for (let i = 1; i < sizes.length; i += 1) if (sizes[i] > sizes[bestId]) bestId = i;
  if (sizes[bestId] < w * h * 0.18) return null;

  const pts: Pt[] = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (label[y * w + x] === bestId) pts.push({ x, y });
    }
  }
  if (pts.length < 20) return null;

  // Konvexe Hülle (Monotone Chain)
  pts.sort((a, b) => a.x - b.x || a.y - b.y);
  const uniq: Pt[] = [];
  for (const p of pts) {
    const last = uniq[uniq.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) uniq.push(p);
  }
  const build = (seq: Pt[]) => {
    const hull: Pt[] = [];
    for (const p of seq) {
      while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
      hull.push(p);
    }
    return hull;
  };
  const lower = build(uniq);
  const upper = build([...uniq].reverse());
  lower.pop(); upper.pop();
  let hull = [...lower, ...upper];
  if (hull.length < 4) return null;
  // Visvalingam: Punkt mit kleinster Dreiecksfläche entfernen, bis 4 Ecken übrig sind
  while (hull.length > 4) {
    let minI = 1; let minArea = Infinity;
    for (let i = 0; i < hull.length; i += 1) {
      const prev = hull[(i - 1 + hull.length) % hull.length];
      const cur = hull[i];
      const next = hull[(i + 1) % hull.length];
      const area = Math.abs(cross(prev, cur, next));
      if (area < minArea) { minArea = area; minI = i; }
    }
    hull.splice(minI, 1);
  }
  const tl = hull.reduce((bestP, p) => (p.x + p.y < bestP.x + bestP.y ? p : bestP), hull[0]);
  const br = hull.reduce((bestP, p) => (p.x + p.y > bestP.x + bestP.y ? p : bestP), hull[0]);
  const tr = hull.reduce((bestP, p) => (p.x - p.y > bestP.x - bestP.y ? p : bestP), hull[0]);
  const bl = hull.reduce((bestP, p) => (p.x - p.y < bestP.x - bestP.y ? p : bestP), hull[0]);
  const quadPx: QuadFrac = [tl, tr, br, bl];
  const frac = (p: Pt): Pt => ({ x: p.x / w, y: p.y / h });
  const q = quadPx.map(frac) as QuadFrac;
  const xs = q.map((p) => p.x); const ys = q.map((p) => p.y);
  const bw = Math.max(...xs) - Math.min(...xs);
  const bh = Math.max(...ys) - Math.min(...ys);
  if (bw < 0.35 || bh < 0.25) return null;
  const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  const top = dist(q[0], q[1]); const left = dist(q[0], q[3]);
  const ratio = Math.max(top, left) / Math.max(0.001, Math.min(top, left));
  if (ratio < 1.05 || ratio > 2.1) return null; // A4-Verhältnis ist 1,414 (Perspektive großzügig)
  return q;
}

/** Homographie (3x3, h8=1) aus 4 Punktpaaren lösen (Gauß-Jordan). */
export function computeHomography(src: Pt[], dst: Pt[]): number[] | null {
  const n = 8;
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let col = 0; col < n; col += 1) {
    let piv = col;
    for (let r = col + 1; r < n; r += 1) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    if (piv !== col) { const t = A[col]; A[col] = A[piv]; A[piv] = t; const tb = b[col]; b[col] = b[piv]; b[piv] = tb; }
    const d = A[col][col];
    for (let j = col; j < n; j += 1) A[col][j] /= d;
    b[col] /= d;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const f = A[r][col];
      if (f === 0) continue;
      for (let j = col; j < n; j += 1) A[r][j] -= f * A[col][j];
      b[r] -= f * b[col];
    }
  }
  return [...b, 1];
}

export function applyHomography(h: number[], x: number, y: number): Pt {
  const denom = h[6] * x + h[7] * y + h[8];
  return {
    x: (h[0] * x + h[1] * y + h[2]) / denom,
    y: (h[3] * x + h[4] * y + h[5]) / denom,
  };
}

/** Quelle auf die A4-Ebene warpen (1050 x 1485 px ≈ A4-Verhältnis). */
export function warpPerspective(source: HTMLCanvasElement, quad: QuadFrac): HTMLCanvasElement {
  const outW = 1050;
  const outH = Math.round((outW * A4_H_MM) / A4_W_MM);
  const sw = source.width; const sh = source.height;
  const srcPts = quad.map((p) => ({ x: p.x * sw, y: p.y * sh }));
  const dstPts = [
    { x: 0, y: 0 }, { x: outW, y: 0 }, { x: outW, y: outH }, { x: 0, y: outH },
  ];
  const out = document.createElement('canvas');
  out.width = outW; out.height = outH;
  const octx = out.getContext('2d');
  if (!octx) return out;
  const h = computeHomography(dstPts, srcPts); // Ziel -> Quelle (Rückwärtsabbildung)
  const sctx = source.getContext('2d');
  if (!h || !sctx) return out;
  const srcData = sctx.getImageData(0, 0, sw, sh).data;
  const img = octx.createImageData(outW, outH);
  const dst = img.data;
  const sample = (x: number, y: number): [number, number, number] => {
    const x0 = Math.floor(x); const y0 = Math.floor(y);
    const fx = x - x0; const fy = y - y0;
    let r = 0; let g = 0; let b = 0;
    const wts: Array<[number, number, number]> = [
      [x0, y0, (1 - fx) * (1 - fy)], [x0 + 1, y0, fx * (1 - fy)],
      [x0, y0 + 1, (1 - fx) * fy], [x0 + 1, y0 + 1, fx * fy],
    ];
    for (const [px, py, wt] of wts) {
      if (px < 0 || py < 0 || px >= sw || py >= sh || wt === 0) continue;
      const idx = (py * sw + px) * 4;
      r += srcData[idx] * wt; g += srcData[idx + 1] * wt; b += srcData[idx + 2] * wt;
    }
    return [r, g, b];
  };
  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      const p = applyHomography(h, x + 0.5, y + 0.5);
      const idx = (y * outW + x) * 4;
      if (p.x < -1 || p.y < -1 || p.x > sw || p.y > sh) {
        dst[idx + 3] = 255;
        continue;
      }
      const [r, g, b] = sample(p.x - 0.5, p.y - 0.5);
      dst[idx] = r; dst[idx + 1] = g; dst[idx + 2] = b; dst[idx + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

/** Rechteck (Bruchteile, im Originalfoto) über das A4-Viereck in mm messen. */
export function measureRectMm(
  quad: QuadFrac,
  rect: { x: number; y: number; w: number; h: number },
): { wMm: number; hMm: number } | null {
  const dst = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const h = computeHomography(quad, dst);
  if (!h) return null;
  const corners = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.w, y: rect.y },
    { x: rect.x + rect.w, y: rect.y + rect.h },
    { x: rect.x, y: rect.y + rect.h },
  ].map((p) => applyHomography(h, p.x, p.y));
  const toMm = (p: Pt) => ({ x: p.x * A4_W_MM, y: p.y * A4_H_MM });
  const m = corners.map(toMm);
  const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  const wMm = (dist(m[0], m[1]) + dist(m[3], m[2])) / 2;
  const hMm = (dist(m[0], m[3]) + dist(m[1], m[2])) / 2;
  // Plausibilität: kein Blatt selbst (~210x297) und keine Fantasmaße
  if (!(wMm >= 60 && wMm <= 205 && hMm >= 35 && hMm <= 290)) return null;
  if (wMm > 195 && hMm > 280) return null;
  return { wMm: Math.round(wMm), hMm: Math.round(hMm) };
}

export interface RectFrac { x: number; y: number; w: number; h: number }

/**
 * Adressfenster finden: besten Textblock auf Papier innerhalb einer Region
 * (Standard: ganzes Bild) – hoch- wie querformatig, dunkler Tisch wird
 * über die Papiermaske ausgeschlossen (siehe textblock.ts).
 * Liefert das Fenster leicht aufgeweitet in Bruchteilen des Gesamtbilds.
 */
export function detectTextWindow(
  source: CanvasImageSource & { width: number; height: number },
  region: RectFrac = { x: 0, y: 0, w: 1, h: 1 },
): RectFrac | null {
  const sw = (source as HTMLImageElement).naturalWidth || source.width;
  const sh = (source as HTMLImageElement).naturalHeight || source.height;
  if (!sw || !sh) return null;
  const rw = Math.max(16, region.w * sw);
  const rh = Math.max(16, region.h * sh);
  const scale = Math.min(1, 1100 / Math.max(rw, rh));
  const dw = Math.max(16, Math.round(rw * scale));
  const dh = Math.max(16, Math.round(rh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dw; canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, region.x * sw, region.y * sh, rw, rh, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;
  const gray = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i += 1) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  const best = bestTextBlock(gray, dw, dh);
  if (!best) return null;
  // Etwas Luft um den Block lassen (OCR mag Rand), aber im Bild bleiben.
  const padX = Math.max(0.015, best.w * 0.08);
  const padY = Math.max(0.012, best.h * 0.12);
  const rx0 = Math.max(0, best.x - padX);
  const ry0 = Math.max(0, best.y - padY);
  const rx1 = Math.min(1, best.x + best.w + padX);
  const ry1 = Math.min(1, best.y + best.h + padY);
  return {
    x: region.x + rx0 * region.w,
    y: region.y + ry0 * region.h,
    w: (rx1 - rx0) * region.w,
    h: (ry1 - ry0) * region.h,
  };
}

/**
 * Mehrere Textfenster-Kandidaten (nach Score sortiert): Wenn der beste Block
 * kein Adressfenster ist (z. B. Papierkante/Sofa-Muster), probiert die App
 * der Reihe nach die nächsten – gefiltert auf sich überschneidende Blöcke.
 */
export function detectTextWindows(
  source: CanvasImageSource & { width: number; height: number },
  region: RectFrac = { x: 0, y: 0, w: 1, h: 1 },
  max = 3,
): RectFrac[] {
  const sw = (source as HTMLImageElement).naturalWidth || source.width;
  const sh = (source as HTMLImageElement).naturalHeight || source.height;
  if (!sw || !sh) return [];
  const rw = Math.max(16, region.w * sw);
  const rh = Math.max(16, region.h * sh);
  const scale = Math.min(1, 1100 / Math.max(rw, rh));
  const dw = Math.max(16, Math.round(rw * scale));
  const dh = Math.max(16, Math.round(rh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dw; canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  ctx.drawImage(source, region.x * sw, region.y * sh, rw, rh, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;
  const gray = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i += 1) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  const toRect = (b: { x: number; y: number; w: number; h: number }): RectFrac => {
    const padX = Math.max(0.015, b.w * 0.08);
    const padY = Math.max(0.012, b.h * 0.12);
    const rx0 = Math.max(0, b.x - padX); const ry0 = Math.max(0, b.y - padY);
    const rx1 = Math.min(1, b.x + b.w + padX); const ry1 = Math.min(1, b.y + b.h + padY);
    return {
      x: region.x + rx0 * region.w, y: region.y + ry0 * region.h,
      w: (rx1 - rx0) * region.w, h: (ry1 - ry0) * region.h,
    };
  };
  const out: RectFrac[] = [];
  for (const b of findTextBlocks(gray, dw, dh)) {
    const r = toRect(b);
    const overlaps = out.some((o) => {
      const ix = Math.max(0, Math.min(o.x + o.w, r.x + r.w) - Math.max(o.x, r.x));
      const iy = Math.max(0, Math.min(o.y + o.h, r.y + r.h) - Math.max(o.y, r.y));
      const inter = ix * iy;
      return inter > 0.5 * Math.min(o.w * o.h, r.w * r.h);
    });
    if (!overlaps) out.push(r);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Umschlag in der entzerrten A4-Ebene finden (Canvas -> Graustufen -> Kantenprojektion).
 * `inside` = optionaler Textblock, der im Umschlag liegen muss.
 */
export function detectEnvelopeInPlaneCanvas(
  source: CanvasImageSource & { width: number; height: number },
  inside?: RectFrac | null,
): RectFrac | null {
  const sw = source.width; const sh = source.height;
  if (!sw || !sh) return null;
  const scale = Math.min(1, 560 / Math.max(sw, sh));
  const dw = Math.max(16, Math.round(sw * scale));
  const dh = Math.max(16, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dw; canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, dw, dh);
  const data = ctx.getImageData(0, 0, dw, dh).data;
  const gray = new Uint8Array(dw * dh);
  for (let i = 0; i < dw * dh; i += 1) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  const r = detectEnvelopeInPlane(gray, dw, dh, inside ?? null);
  return r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null;
}

/* ---------- Weißabgleich / Flatfield ---------- */

export interface WhiteCalibration {
  wb: { r: number; g: number; b: number };
  grid: number[]; // Helligkeits-Gains, zeilenweise gw x gh
  gw: number;
  gh: number;
  createdAt: string;
}

const WHITE_KEY = 'ocr-videocodierung:white-cal-v1';

export function loadWhiteCalibration(): WhiteCalibration | null {
  try {
    const raw = localStorage.getItem(WHITE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WhiteCalibration;
    if (!parsed.grid || parsed.grid.length !== parsed.gw * parsed.gh) return null;
    return parsed;
  } catch { return null; }
}

export function saveWhiteCalibration(cal: WhiteCalibration) {
  localStorage.setItem(WHITE_KEY, JSON.stringify(cal));
}

export function clearWhiteCalibration() {
  localStorage.removeItem(WHITE_KEY);
}

export function captureWhiteCalibration(source: CanvasImageSource & { width: number; height: number }): WhiteCalibration {
  const gw = 32; const gh = 24;
  const canvas = document.createElement('canvas');
  canvas.width = gw; canvas.height = gh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas nicht verfügbar.');
  ctx.drawImage(source, 0, 0, gw, gh);
  const data = ctx.getImageData(0, 0, gw, gh).data;
  const lums: number[] = [];
  let sumR = 0; let sumG = 0; let sumB = 0;
  for (let i = 0; i < gw * gh; i += 1) {
    const r = data[i * 4]; const g = data[i * 4 + 1]; const b = data[i * 4 + 2];
    sumR += r; sumG += g; sumB += b;
    lums.push(0.299 * r + 0.587 * g + 0.114 * b);
  }
  const sorted = [...lums].sort((a, b2) => a - b2);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  if (median < 70) {
    throw new Error('Zu dunkel: Weißes Blatt muss bei gleichem Licht das Bild weitgehend füllen.');
  }
  const n = gw * gh;
  const meanR = sumR / n; const meanG = sumG / n; const meanB = sumB / n;
  const meanLum = 0.299 * meanR + 0.587 * meanG + 0.114 * meanB;
  const cap = (v: number) => Math.max(0.55, Math.min(1.9, v));
  const grid = lums.map((l) => Math.round(Math.max(0.65, Math.min(1.75, median / Math.max(1, l))) * 10000) / 10000);
  return {
    wb: {
      r: Math.round(cap(meanLum / Math.max(1, meanR)) * 10000) / 10000,
      g: Math.round(cap(meanLum / Math.max(1, meanG)) * 10000) / 10000,
      b: Math.round(cap(meanLum / Math.max(1, meanB)) * 10000) / 10000,
    },
    grid,
    gw, gh,
    createdAt: new Date().toISOString(),
  };
}

export function applyWhiteCalibration(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cal: WhiteCalibration,
) {
  for (let i = 0; i < w * h; i += 1) {
    const px = i % w; const py = Math.floor(i / w);
    const gx = Math.min(cal.gw - 1, Math.floor((px / w) * cal.gw));
    const gy = Math.min(cal.gh - 1, Math.floor((py / h) * cal.gh));
    const gain = cal.grid[gy * cal.gw + gx] ?? 1;
    const idx = i * 4;
    data[idx] = Math.min(255, data[idx] * cal.wb.r * gain);
    data[idx + 1] = Math.min(255, data[idx + 1] * cal.wb.g * gain);
    data[idx + 2] = Math.min(255, data[idx + 2] * cal.wb.b * gain);
  }
}

/** Weißabgleich pro Bild schätzen: Mittel der hellsten ~5 % Pixel als Weißpunkt. */
export function estimateAutoWhiteGains(data: Uint8ClampedArray): { r: number; g: number; b: number } {
  const total = data.length / 4;
  const step = Math.max(1, Math.floor(total / 20000));
  const lums: number[] = [];
  for (let i = 0; i < total; i += step) {
    lums.push(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  if (lums.length === 0) return { r: 1, g: 1, b: 1 };
  const sorted = [...lums].sort((a, b) => a - b);
  const thr = sorted[Math.floor(sorted.length * 0.95)] ?? 255;
  let sr = 0; let sg = 0; let sb = 0; let cnt = 0;
  for (let i = 0; i < total; i += step) {
    const idx = i * 4;
    const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    if (lum >= thr) { sr += data[idx]; sg += data[idx + 1]; sb += data[idx + 2]; cnt += 1; }
  }
  if (cnt === 0) return { r: 1, g: 1, b: 1 };
  const mr = sr / cnt; const mg = sg / cnt; const mb = sb / cnt;
  const ml = 0.299 * mr + 0.587 * mg + 0.114 * mb;
  const cap = (v: number) => Math.max(0.7, Math.min(1.6, v));
  return {
    r: cap(ml / Math.max(1, mr)),
    g: cap(ml / Math.max(1, mg)),
    b: cap(ml / Math.max(1, mb)),
  };
}

export function applyAutoWhiteGains(data: Uint8ClampedArray, gains: { r: number; g: number; b: number }) {
  for (let i = 0; i < data.length; i += 4) {
    data[i] = Math.min(255, data[i] * gains.r);
    data[i + 1] = Math.min(255, data[i + 1] * gains.g);
    data[i + 2] = Math.min(255, data[i + 2] * gains.b);
  }
}
