/* Reine Pixel-Logik (ohne DOM/Canvas), damit sie in Node testbar ist.
 *
 * Findet Textblöcke auf hellem Papier: Dunkle Umgebung (Tisch) wird über die
 * Papiermaske ausgeschlossen, Tinte ist deutlich dunkler als das Papier der
 * Zelle. Funktioniert für hoch- und querformatige Textblöcke – die Drehung
 * wird erst beim OCR-Versuch entschieden. */

export interface TextBlock {
  /** Bruchteile 0..1 des (Teil-)Bilds */
  x: number; y: number; w: number; h: number;
  /** Tintenpixel im Block (auf der Analyseskala) */
  ink: number;
  /** Tinte / Blockfläche */
  density: number;
  /** Grob geschätzte Textzeilen */
  lines: number;
  score: number;
}

interface CellBox { x0: number; y0: number; x1: number; y1: number; ink: number }

export function findTextBlocks(gray: Uint8Array, w: number, h: number): TextBlock[] {
  if (w < 16 || h < 16 || gray.length < w * h) return [];
  // Papierpegel = 90. Perzentil (hellste Fläche). Otsu eignet sich hier nicht:
  // bei großem dunklen Hintergrund landet er auf dessen Peak statt zwischen
  // Papier und Text. Text = deutlich dunkler als der Papierpegel.
  const step = Math.max(1, Math.floor(gray.length / 20000));
  const sample: number[] = [];
  for (let i = 0; i < gray.length; i += step) sample.push(gray[i]);
  sample.sort((a, b) => a - b);
  const paperLevel = sample[Math.floor(sample.length * 0.9)] ?? 0;
  if (paperLevel < 100) return [];
  const paperThr = paperLevel - 50;
  const textThr = paperLevel - 80;
  const cell = Math.max(4, Math.min(12, Math.round(Math.max(w, h) / 90)));
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const inkCell = new Uint8Array(gw * gh);
  const cellInkPx = new Int32Array(gw * gh);

  for (let cy = 0; cy < gh; cy += 1) {
    for (let cx = 0; cx < gw; cx += 1) {
      let bright = 0; let dark = 0; let n = 0;
      const y0 = cy * cell; const y1 = Math.min(h, y0 + cell);
      const x0 = cx * cell; const x1 = Math.min(w, x0 + cell);
      for (let y = y0; y < y1; y += 1) {
        const row = y * w;
        for (let x = x0; x < x1; x += 1) {
          const g = gray[row + x];
          n += 1;
          if (g > paperThr) bright += 1;
          if (g <= textThr) dark += 1;
        }
      }
      // Papier-Zelle: überwiegend hell, aber nicht halb dunkel (Papierkante).
      // Tisch/Schatten-Zellen fallen raus, Schriftstriche bleiben.
      const isPaper = bright >= n * 0.4 && dark <= n * 0.6;
      if (isPaper && dark >= Math.max(2, n * 0.05)) {
        inkCell[cy * gw + cx] = 1;
        cellInkPx[cy * gw + cx] = dark;
      }
    }
  }

  // Zusammenhangskomponenten der Tinten-Zellen (8-Nachbarschaft)
  const seen = new Uint8Array(gw * gh);
  const boxes: CellBox[] = [];
  for (let s = 0; s < gw * gh; s += 1) {
    if (!inkCell[s] || seen[s]) continue;
    let ink = 0; let cells = 0;
    let x0 = gw; let y0 = gh; let x1 = -1; let y1 = -1;
    const stack = [s];
    seen[s] = 1;
    while (stack.length > 0) {
      const idx = stack.pop() as number;
      const px = idx % gw; const py = Math.floor(idx / gw);
      ink += cellInkPx[idx];
      cells += 1;
      if (px < x0) x0 = px; if (px > x1) x1 = px;
      if (py < y0) y0 = py; if (py > y1) y1 = py;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = px + dx; const ny = py + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const ni = ny * gw + nx;
          if (seen[ni] || !inkCell[ni]) continue;
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    // Strukturlinien aussortieren: Umschlagkanten/Fensterrahmen sind 1 Zelle
    // dicke, lange Linien bzw. große Rahmen mit geringer Füllung. Sie würden
    // sonst beim Verschmelzen den Textblock über das ganze Kuvert ziehen.
    const bwC = x1 - x0 + 1; const bhC = y1 - y0 + 1;
    const fill = cells / Math.max(1, bwC * bhC);
    const isFrame = fill < 0.22 && bwC * bhC > 120;
    const isRuler = Math.min(bwC, bhC) <= 1 && Math.max(bwC, bhC) >= 10;
    if (ink >= 12 && !isFrame && !isRuler) boxes.push({ x0, y0, x1, y1, ink });
  }
  if (boxes.length === 0) return [];

  // Nahe Blöcke verschmelzen: Wort- und Zeilenabstände, Absender über Empfänger.
  const gapX = 3; const gapY = 4;
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]; const b = boxes[j];
        const near = a.x0 - gapX <= b.x1 && b.x0 - gapX <= a.x1
          && a.y0 - gapY <= b.y1 && b.y0 - gapY <= a.y1;
        if (!near) continue;
        boxes[i] = {
          x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
          x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
          ink: a.ink + b.ink,
        };
        boxes.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }

  const blocks: TextBlock[] = [];
  for (const b of boxes) {
    const px0 = b.x0 * cell; const py0 = b.y0 * cell;
    const px1 = Math.min(w, (b.x1 + 1) * cell); const py1 = Math.min(h, (b.y1 + 1) * cell);
    const bw = px1 - px0; const bh = py1 - py0;
    if (bw < w * 0.035 || bh < h * 0.012) continue;
    const areaFrac = (bw * bh) / (w * h);
    if (areaFrac > 0.55 || b.ink < 50) continue;
    // Zeilen über die Projektion quer zur längeren Blockseite zählen
    const quer = bw >= bh;
    const projLen = quer ? bh : bw;
    const proj = new Int32Array(projLen);
    for (let cy = b.y0; cy <= b.y1; cy += 1) {
      for (let cx = b.x0; cx <= b.x1; cx += 1) {
        const ink = cellInkPx[cy * gw + cx];
        if (ink > 0) proj[quer ? (cy * cell - py0) : (cx * cell - px0)] += ink;
      }
    }
    let lines = 0; let inBand = false;
    for (let i = 0; i < projLen; i += 1) {
      if (proj[i] > 0 && !inBand) { lines += 1; inBand = true; }
      else if (proj[i] === 0) inBand = false;
    }
    const density = b.ink / Math.max(1, bw * bh);
    // Dichte gewichten: Papierkanten-Rahmen haben viel Tinte bei ~0,03 Dichte,
    // echte Schrift ~0,08–0,2. Zusätzlich Zeilen-Bonus (Adresse = mehrere Zeilen).
    let score = b.ink * Math.min(1, density / 0.08) * (0.6 + 0.3 * Math.min(Math.max(lines, 1), 6));
    if (density > 0.38) score *= 0.45;      // Barcode/Stempel-artig: wenig Zeilenstruktur
    if (areaFrac > 0.35) score *= 0.6;       // fast das ganze Bild: unspezifisch
    blocks.push({
      x: px0 / w, y: py0 / h, w: bw / w, h: bh / h,
      ink: b.ink, density, lines, score,
    });
  }
  return blocks.sort((a, b2) => b2.score - a.score);
}

export function bestTextBlock(gray: Uint8Array, w: number, h: number): TextBlock | null {
  const blocks = findTextBlocks(gray, w, h);
  return blocks.length > 0 ? blocks[0] : null;
}

export interface PlaneRect {
  x: number; y: number; w: number; h: number;
  /** Mittlere Kantenstärke entlang des Umfangs (Graustufen pro px) */
  support: number;
}

/**
 * Umschlag in der entzerrten A4-Ebene finden: lange gerade Kanten (Schatten/
 * Helligkeitssprung) über ihre Projektion suchen und Rechteck-Kombination mit
 * bester Umfang-Kantenstärke wählen. `inside` (z. B. gefundenes Adressfenster)
 * muss im Rechteck liegen. Alle Angaben in Bruchteilen der Ebene.
 */
export function detectEnvelopeInPlane(
  gray: Uint8Array, w: number, h: number,
  inside?: { x: number; y: number; w: number; h: number } | null,
): PlaneRect | null {
  if (w < 60 || h < 60 || gray.length < w * h) return null;
  // Kantenmagnitude (|dx|+|dy|) + Integralbild für Umfang-Summen
  const mag = new Float32Array(w * h);
  const rowProj = new Float64Array(h);
  const colProj = new Float64Array(w);
  for (let y = 1; y < h - 1; y += 1) {
    const r = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const mx = Math.abs(gray[r + x + 1] - gray[r + x - 1]);
      const my = Math.abs(gray[r + w + x] - gray[r - w + x]);
      const m = mx + my;
      mag[r + x] = m;
      // Horizontale Kante (oben/unten) ändert sich entlang y -> dy pro Zeile;
      // vertikale Kante (links/rechts) entlang x -> dx pro Spalte.
      rowProj[y] += my;
      colProj[x] += mx;
    }
  }
  const integral = new Float64Array((w + 1) * (h + 1));
  const strongInt = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y += 1) {
    let rowSum = 0; let strongSum = 0;
    for (let x = 0; x < w; x += 1) {
      const m = mag[y * w + x];
      rowSum += m;
      strongSum += m > 9 ? 1 : 0;
      integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + rowSum;
      strongInt[(y + 1) * (w + 1) + x + 1] = strongInt[y * (w + 1) + x + 1] + strongSum;
    }
  }
  const sumStrong = (x0: number, y0: number, x1: number, y1: number) => {
    const X0 = Math.max(0, Math.floor(x0)); const Y0 = Math.max(0, Math.floor(y0));
    const X1 = Math.min(w, Math.ceil(x1)); const Y1 = Math.min(h, Math.ceil(y1));
    if (X1 <= X0 || Y1 <= Y0) return 0;
    return strongInt[Y1 * (w + 1) + X1] - strongInt[Y0 * (w + 1) + X1]
      - strongInt[Y1 * (w + 1) + X0] + strongInt[Y0 * (w + 1) + X0];
  };
  const sumRect = (x0: number, y0: number, x1: number, y1: number) => {
    const X0 = Math.max(0, Math.floor(x0)); const Y0 = Math.max(0, Math.floor(y0));
    const X1 = Math.min(w, Math.ceil(x1)); const Y1 = Math.min(h, Math.ceil(y1));
    if (X1 <= X0 || Y1 <= Y0) return 0;
    return integral[Y1 * (w + 1) + X1] - integral[Y0 * (w + 1) + X1]
      - integral[Y1 * (w + 1) + X0] + integral[Y0 * (w + 1) + X0];
  };
  const smooth = (src: Float64Array, win: number): Float64Array => {
    const out = new Float64Array(src.length);
    let acc = 0;
    for (let i = 0; i < src.length; i += 1) {
      acc += src[i];
      if (i - win >= 0) acc -= src[i - win];
      out[i] = acc / Math.min(i + 1, win);
    }
    return out;
  };
  const rowS = smooth(rowProj, Math.max(3, Math.round(h / 150)));
  const colS = smooth(colProj, Math.max(3, Math.round(w / 150)));
  const peaks = (proj: Float64Array, len: number, margin: number, minDist: number): number[] => {
    const cand: Array<{ i: number; v: number }> = [];
    for (let i = margin; i < len - margin; i += 1) cand.push({ i, v: proj[i] });
    cand.sort((a, b) => b.v - a.v);
    const picked: number[] = [];
    for (const c of cand) {
      if (picked.length >= 7) break;
      if (picked.some((p) => Math.abs(p - c.i) < minDist)) continue;
      picked.push(c.i);
    }
    return picked.sort((a, b) => a - b);
  };
  const rows = peaks(rowS, h, Math.round(h * 0.045), Math.round(h * 0.05));
  const cols = peaks(colS, w, Math.round(w * 0.045), Math.round(w * 0.05));
  if (rows.length < 2 || cols.length < 2) return null;
  const band = Math.max(2, Math.round(Math.min(w, h) / 200));
  let best: PlaneRect | null = null;
  for (let yi = 0; yi < rows.length; yi += 1) {
    for (let yj = yi + 1; yj < rows.length; yj += 1) {
      const y0 = rows[yi]; const y1 = rows[yj];
      const hh = y1 - y0;
      if (hh < h * 0.12 || hh > h * 0.92) continue;
      for (let xi = 0; xi < cols.length; xi += 1) {
        for (let xj = xi + 1; xj < cols.length; xj += 1) {
          const x0 = cols[xi]; const x1 = cols[xj];
          const ww = x1 - x0;
          if (ww < w * 0.15 || ww > w * 0.95) continue;
          const area = (ww * hh) / (w * h);
          if (area < 0.06 || area > 0.8) continue;
          const aspect = Math.max(ww / hh, hh / ww);
          if (aspect < 1.12 || aspect > 2.45) continue; // Briefformate ~1,2–2,2
          if (inside) {
            const cx = (inside.x + inside.w / 2) * w;
            const cy = (inside.y + inside.h / 2) * h;
            if (cx < x0 || cx > x1 || cy < y0 || cy > y1) continue;
          }
          const top = sumRect(x0, y0 - band, x1, y0 + band + 1) / Math.max(1, ww * (2 * band + 1));
          const bot = sumRect(x0, y1 - band, x1, y1 + band + 1) / Math.max(1, ww * (2 * band + 1));
          const left = sumRect(x0 - band, y0, x0 + band + 1, y1) / Math.max(1, hh * (2 * band + 1));
          const right = sumRect(x1 - band, y0, x1 + band + 1, y1) / Math.max(1, hh * (2 * band + 1));
          const support = (top + bot + left + right) / 4;
          const weakest = Math.min(top, bot, left, right);
          // Durchgehende Kanten fordern: Abdeckung = Anteil starker Kantenpixel
          // im Band. Textstriche als „Kante“ haben nur ~0,15, echte Umschlag-
          // kanten über die ganze Seite ~0,35+.
          const bw2 = 2 * band + 1;
          const covTop = sumStrong(x0, y0 - band, x1, y0 + band + 1) / Math.max(1, ww * bw2);
          const covBot = sumStrong(x0, y1 - band, x1, y1 + band + 1) / Math.max(1, ww * bw2);
          const covLeft = sumStrong(x0 - band, y0, x0 + band + 1, y1) / Math.max(1, hh * bw2);
          const covRight = sumStrong(x1 - band, y0, x1 + band + 1, y1) / Math.max(1, hh * bw2);
          const minCov = Math.min(covTop, covBot, covLeft, covRight);
          if (minCov < 0.12) continue;
          // Schwächste Seite + Abdeckung zählen mit – ein Rechteck aus nur
          // 2 starken Kanten (Blattkante + Falzlinie) soll nicht gewinnen.
          const score = (support * 0.7 + weakest * 0.6) * Math.min(1, minCov / 0.3);
          if (!best || score > (best as PlaneRect & { _s?: number })._s!) {
            best = { x: x0 / w, y: y0 / h, w: ww / w, h: hh / h, support: score, _s: score } as PlaneRect & { _s?: number };
          }
        }
      }
    }
  }
  if (!best || (best as PlaneRect & { _s?: number }).support! < 4) return null;
  return best;
}
