/* Mini-Lernmodell (bewusst kein großes Netz):
 * Zählt aus deinen Korrekturen, welche Zeichen die OCR immer wieder falsch
 * liest (z. B. 8 statt 9 in der PLZ, s statt e im Straßennamen). Der Parser
 * wertet solche gelernten Ersetzungen bei der Kandidaten-Suche billiger –
 * Vorschläge werden dadurch besser gerankt, aber NIE still ersetzt.
 * Alles bleibt lokal im Browser (localStorage). */

export interface LernModell {
  /** verw[falsch] = { richtig: Anzahl } */
  verw: Record<string, Record<string, number>>;
  gesamt: number;
  aktualisiertAm: string;
}

const KEY = 'ocr-videocodierung:lernmodell-v1';

export function leeresLernModell(): LernModell {
  return { verw: {}, gesamt: 0, aktualisiertAm: '' };
}

export function loadLernModell(): LernModell {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return leeresLernModell();
    const p = JSON.parse(raw) as LernModell;
    if (!p || typeof p.verw !== 'object' || typeof p.gesamt !== 'number') return leeresLernModell();
    return p;
  } catch { return leeresLernModell(); }
}

export function saveLernModell(m: LernModell) {
  try { localStorage.setItem(KEY, JSON.stringify(m)); } catch { /* ignorieren */ }
}

export function clearLernModell() {
  try { localStorage.removeItem(KEY); } catch { /* ignorieren */ }
}

/** Wie foldToken im Parser: für den Vergleich auf a–z/0–9 normalisieren. */
function falte(s: string): string {
  return s.toLowerCase()
    .replace(/ß/g, 'ss').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/[^a-z0-9]/g, '');
}

interface Op { art: 'sub' | 'ins' | 'del'; von: string; zu: string }

/** Levenshtein-Alignierung mit Rückwärtspfad (für Lern-Paare). */
function alignieren(a: string, b: string): Op[] {
  const n = a.length; const m = b.length;
  const d: number[][] = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? 0 : i)));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  const ops: Op[] = [];
  let i = n; let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      if (a[i - 1] !== b[j - 1]) ops.push({ art: 'sub', von: a[i - 1], zu: b[j - 1] });
      i -= 1; j -= 1;
    } else if (j > 0 && (i === 0 || d[i][j] === d[i][j - 1] + 1)) {
      ops.push({ art: 'ins', von: '', zu: b[j - 1] }); j -= 1;
    } else {
      ops.push({ art: 'del', von: a[i - 1], zu: '' }); i -= 1;
    }
  }
  return ops.reverse();
}

/** Aus einem korrigierten Paar (OCR roh -> deine Version) Verwechslungen zählen. */
export function lernenAusPaar(modell: LernModell, roh: string, richtig: string): LernModell {
  const a = falte(roh); const b = falte(richtig);
  if (!a || !b || a === b) return modell;
  const verw: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(modell.verw)) verw[k] = { ...v };
  let neu = 0;
  for (const op of alignieren(a, b)) {
    if (op.art !== 'sub') continue;
    verw[op.von] = verw[op.von] ?? {};
    verw[op.von][op.zu] = (verw[op.von][op.zu] ?? 0) + 1;
    neu += 1;
  }
  if (neu === 0) return modell;
  return { verw, gesamt: modell.gesamt + neu, aktualisiertAm: new Date().toISOString() };
}

/** Anzahl einer gelernten Verwechslung (0, wenn unbekannt). */
export function verwechslungsZahl(modell: LernModell | null | undefined, falsch: string, richtig: string): number {
  if (!modell) return 0;
  return modell.verw[falsch]?.[richtig] ?? 0;
}

/**
 * Editierdistanz mit Lern-Bonus: Ersetzung falsch->richtig kostet nur 0,35,
 * wenn sie mindestens 2x gelernt wurde (sonst 1 wie üblich).
 */
export function lernDistanz(roh: string, ziel: string, modell?: LernModell | null): number {
  const a = falte(roh); const b = falte(ziel);
  const n = a.length; const m = b.length;
  let prev: number[] = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i += 1) {
    const cur: number[] = [i];
    for (let j = 1; j <= m; j += 1) {
      const sub = a[i - 1] === b[j - 1] ? 0
        : verwechslungsZahl(modell, a[i - 1], b[j - 1]) >= 2 ? 0.35 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + sub);
    }
    prev = cur;
  }
  return prev[m];
}

export interface TopVerwechslung { falsch: string; richtig: string; anzahl: number }

/** Zwei Modelle zusammenführen (Import): Zähler addieren. */
export function mergeLernModell(base: LernModell, add: LernModell): LernModell {
  const verw: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(base.verw)) verw[k] = { ...v };
  for (const [k, v] of Object.entries(add.verw ?? {})) {
    verw[k] = verw[k] ?? {};
    for (const [z, n] of Object.entries(v)) verw[k][z] = (verw[k][z] ?? 0) + (Number(n) || 0);
  }
  const gesamt = Object.values(verw).reduce((s, m) => s + Object.values(m).reduce((a, b) => a + b, 0), 0);
  return { verw, gesamt, aktualisiertAm: new Date().toISOString() };
}

/** Export als CSV (falsch;richtig;anzahl) – z. B. für Tabellenkalkulation. */
export function modellAlsCsv(modell: LernModell): string {
  const rows = topVerwechslungen(modell, 100000).map((v) => `${v.falsch};${v.richtig};${v.anzahl}`);
  return ['falsch;richtig;anzahl', ...rows].join('\n');
}

/** CSV importieren (gleiches Format wie modellAlsCsv). */
export function modellAusCsv(text: string): LernModell {
  const verw: Record<string, Record<string, number>> = {};
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(';').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 3 || parts[0] === 'falsch') continue;
    const n = Number.parseInt(parts[2], 10);
    if (!Number.isFinite(n) || n <= 0) continue;
    const [falsch, richtig] = [parts[0], parts[1]];
    verw[falsch] = verw[falsch] ?? {};
    verw[falsch][richtig] = (verw[falsch][richtig] ?? 0) + n;
  }
  return mergeLernModell(leeresLernModell(), { verw, gesamt: 0, aktualisiertAm: '' });
}

export interface LernExport {
  modell?: LernModell;
  aliasVorschlaege?: Array<{ raw: string; canonical: string; plz: string; count: number; rejected?: boolean }>;
}

/** JSON-Export lesen: akzeptiert das Wrapper-Format und ein reines Modell. */
export function parseLernExport(text: string): LernExport {
  const p = JSON.parse(text) as Record<string, unknown>;
  const asModell = (v: unknown): LernModell | undefined => {
    if (!v || typeof v !== 'object') return undefined;
    const o = v as { verw?: unknown; gesamt?: unknown };
    if (!o.verw || typeof o.verw !== 'object') return undefined;
    return { verw: o.verw as LernModell['verw'], gesamt: Number(o.gesamt) || 0, aktualisiertAm: String((v as { aktualisiertAm?: unknown }).aktualisiertAm ?? '') };
  };
  const wrapperModell = asModell(p.lernModell ?? p.modell);
  const direkt = wrapperModell ?? asModell(p);
  const aliasRaw = (p.aliasVorschlaege ?? p.aliasSuggestions) as LernExport['aliasVorschlaege'];
  const aliasVorschlaege = Array.isArray(aliasRaw)
    ? aliasRaw.filter((a) => a && typeof a.raw === 'string' && typeof a.canonical === 'string')
      .map((a) => ({ raw: a.raw, canonical: a.canonical, plz: String(a.plz ?? ''), count: Math.max(1, Number(a.count) || 1), rejected: Boolean(a.rejected) }))
    : undefined;
  return { modell: direkt, aliasVorschlaege };
}

/** Häufigste gelernte Verwechslungen für die Anzeige. */
export function topVerwechslungen(modell: LernModell, max = 12): TopVerwechslung[] {
  const out: TopVerwechslung[] = [];
  for (const [falsch, map] of Object.entries(modell.verw)) {
    for (const [richtig, anzahl] of Object.entries(map)) out.push({ falsch, richtig, anzahl });
  }
  return out.sort((a, b) => b.anzahl - a.anzahl).slice(0, max);
}
