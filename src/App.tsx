import { useEffect, useMemo, useRef, useState } from 'react';
import './index.css';
import {
  ScanLine, Camera, FileText, CheckCircle2, AlertTriangle, XCircle, Info,
  Save, Trash2, Search, Download, BookOpen, ClipboardList, FlaskConical,
  PenLine, RefreshCw, Ruler, Mail, Layers, Eye, Database, MapPin, BarChart3, QrCode, Share2,
} from 'lucide-react';
import {
  extractPlzAll, loadCachedEntries, loadManualFile, loadPrefix, nominatimFallback,
  type AdressEntry,
} from './adressDB';
import QRCode from 'react-qr-code';
import {
  applyAutoWhiteGains, applyHomography, applyWhiteCalibration, captureWhiteCalibration, clearWhiteCalibration,
  computeHomography, detectBrightQuad, detectEnvelopeInPlaneCanvas, detectTextWindow, detectTextWindows, estimateAutoWhiteGains, loadWhiteCalibration, measureRectMm,
  saveWhiteCalibration, warpPerspective,
  type QuadFrac, type WhiteCalibration,
} from './kalibrierung';
import {
  clearLernModell, lernenAusPaar, lernDistanz, loadLernModell, mergeLernModell, modellAlsCsv, modellAusCsv,
  parseLernExport, saveLernModell, topVerwechslungen,
  type LernModell,
} from './lernen';

/* ================= Verzeichnis & Parser (bestehend, erweitert) ================= */

type Status = 'AUTO' | 'VORSCHLAG' | 'UNKLAR';

interface DirEntry {
  plz: string; ort: string; strasse: string; houses: string[]; similarOnly?: boolean;
}
const BASE_DIRECTORY: DirEntry[] = [
  { plz: '1234', ort: 'Teststadt', strasse: 'Musterstraße', houses: ['15', '15a', '15/2', '15d', '22'] },
  { plz: '1234', ort: 'Teststadt', strasse: 'Münsterstraße', houses: ['22'], similarOnly: true },
  { plz: '1234', ort: 'Teststadt', strasse: 'Straße des 17. Juni', houses: ['1', '2', '17'] },
  { plz: '5678', ort: 'Beispieldorf', strasse: 'Am Markt', houses: ['3'] },
];
interface Alias { phrase: string[]; target: string; plz?: string }
const BASE_ALIASES: Alias[] = [{ phrase: ['alte', 'musterallee'], target: 'Musterstraße', plz: '1234' }];

function damerau(a: string, b: string): number {
  const m = a.length, n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

function foldToken(raw: string): string {
  let t = raw.toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/[.,;:]+$/g, '').replace(/^[.,;:]+/g, '');
  if (t === 'str') t = 'strasse';
  else if (t.endsWith('str') && t.length > 4) t = t.slice(0, -3) + 'strasse';
  return t;
}
const foldPhrase = (s: string) => s.split(/\s+/).filter(Boolean).map(foldToken);

/** Externe Adressdaten (BW/OSM) in ein Verzeichnis einmischen, Hausnummern je Straße vereinen. */
function mergeEntries(base: DirEntry[], extra: AdressEntry[]): DirEntry[] {
  const out = base.map((e) => ({ ...e, houses: [...e.houses] }));
  for (const e of extra) {
    const existing = out.find(
      (d) => d.plz === e.plz && foldPhrase(d.strasse).join(' ') === foldPhrase(e.strasse).join(' '),
    );
    if (existing) {
      for (const h of e.houses) if (!existing.houses.includes(h)) existing.houses.push(h);
    } else {
      out.push({ plz: e.plz, ort: e.ort, strasse: e.strasse, houses: [...e.houses] });
    }
  }
  return out;
}

interface Tok { raw: string; norm: string; used: boolean; line: number }
function tokenize(raw: string): Tok[] {
  const out: Tok[] = [];
  raw.split(/\r?\n/).forEach((lineText, line) => {
    const cleaned = lineText.replace(/\b(DE|D)-(?=\d)/gi, '$1 ').replace(/,/g, ' ');
    for (const t of cleaned.split(/\s+/).filter(Boolean)) {
      out.push({ raw: t, norm: foldToken(t), used: false, line });
    }
  });
  return out;
}

/**
 * Zeilenebene vor dem Token-Parsing (der Zeilenumbruch der OCR ist Information!):
 * - Doppelte Zeile (gleicher Adressblock zweimal gelesen): frühere Kopie weg.
 * - Absender: Adresse mit EIGENER PLZ-Zeile über dem Empfänger (Fensterbrief,
 *   z. B. „Landratsamt …, 71034 Böblingen“ über der Empfängeradresse) wird
 *   abgetrennt – maßgeblich ist die untere, größere Empfänger-PLZ-Zeile.
 *   Enthält eine Zeile Straße+Hausnummer und PLZ, ist sie eine komplette
 *   (Absender-)Adresse und gehört nicht zum Empfängerblock.
 */
function bereiteZeilenVor(rawInput: string, directory: DirEntry[]): { text: string; senderAbgetrennt: boolean; doppelt: boolean } {
  let lines = rawInput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { text: rawInput, senderAbgetrennt: false, doppelt: false };
  const normLine = (s: string) => foldPhrase(s.replace(/,/g, ' ')).join(' ');
  // Doppelte Zeilen: nur die letzte (untere) Kopie behalten.
  let doppelt = false;
  const lastIdx = new Map<string, number>();
  lines.forEach((l, i) => lastIdx.set(normLine(l), i));
  lines = lines.filter((l, i) => {
    if (lastIdx.get(normLine(l)) !== i) { doppelt = true; return false; }
    return true;
  });
  const plzOf = (l: string) => l.match(/\b\d{5}\b/)?.[0] ?? null;
  const plzZeilen = lines.map((l, i) => (plzOf(l) ? i : -1)).filter((i) => i >= 0);
  let senderAbgetrennt = false;
  if (plzZeilen.length >= 2) {
    const knownPlz = new Set(directory.map((e) => e.plz).filter(Boolean));
    // Empfänger-PLZ: bekannte PLZ gewinnt, sonst die unterste PLZ-Zeile.
    let empfaenger = plzZeilen[plzZeilen.length - 1];
    for (const i of plzZeilen) {
      if (knownPlz.has(plzOf(lines[i]) as string)) empfaenger = i;
    }
    if (new Set(plzZeilen.map((i) => plzOf(lines[i]))).size < plzZeilen.length) doppelt = true;
    // Blockstart: bis zu 3 Zeilen über der Empfänger-PLZ mitnehmen (Name, c/o, Straße),
    // aber NIE über eine andere PLZ-Zeile (Absender) hinaus.
    let start = empfaenger;
    while (start > 0 && empfaenger - start < 3 && !plzOf(lines[start - 1])) start -= 1;
    if (start > 0) {
      lines = lines.slice(start);
      senderAbgetrennt = true;
    }
  }
  return { text: lines.join('\n'), senderAbgetrennt, doppelt };
}

interface Field {
  key: string; label: string; value: string;
  percent: number | null; status: Status; note: string;
}
interface Segment { text: string; box?: string; kind?: 'green' | 'amber' }
interface ParseResult {
  fields: Field[];
  overall: Status; overallPercent: number; reason: string;
  errorClasses: string[]; normalized: string;
  lines: Segment[][]; blockLines: string[];
  secondCandidate: string | null;
}
export type DbMatchMode = 'sicher' | 'wahrscheinlich' | 'schwächer' | 'none';
interface ParseOpts { similarActive?: boolean; foil?: boolean; senderSeparated?: boolean; learned?: LernModell | null; dbMatchMode?: DbMatchMode }

/** Schwelle (Gesamt-Schnitt in %) für die 80%-Trefferregel des Verzeichnisses. null = nie. */
const DB_MATCH_THRESHOLD: Record<DbMatchMode, number | null> = {
  sicher: 100,
  wahrscheinlich: 80,
  schwächer: 0,
  none: null,
};
const DB_MATCH_LABEL: Record<DbMatchMode, string> = {
  sicher: 'sicher (≥ 100 %)',
  wahrscheinlich: 'wahrscheinlich (≥ 80 %)',
  schwächer: 'schwächer (≥ 0 %)',
  none: 'keine',
};

export function parseAddress(
  rawInput: string,
  opts: ParseOpts = {},
  directory: DirEntry[] = BASE_DIRECTORY,
  aliases: Alias[] = BASE_ALIASES,
): ParseResult {
  const dbMatchMode = opts.dbMatchMode ?? 'wahrscheinlich';
  const dbThreshold = DB_MATCH_THRESHOLD[dbMatchMode];
  const vorbereitet = bereiteZeilenVor(rawInput, directory);
  const toks = tokenize(vorbereitet.text);
  const normalized = toks.map((t) => t.norm).join(' ');
  const errors: string[] = [];
  const reasons: { sev: number; text: string }[] = [];
  const addErr = (e: string) => { if (!errors.includes(e)) errors.push(e); };
  if (vorbereitet.doppelt) {
    addErr('Doppelte Adresse');
    reasons.push({ sev: 2, text: 'Adressblock stand doppelt im Text – nur der untere (Empfänger-)Block wurde verwendet, bitte prüfen.' });
  }
  if (vorbereitet.senderAbgetrennt) {
    addErr('Absender abgetrennt');
    reasons.push({ sev: 1, text: 'Absenderadresse (eigene PLZ-Zeile über dem Empfänger) wurde ausgeschlossen.' });
  }

  let land = '';
  toks.forEach((t) => {
    if (!t.used && (t.norm === 'de' || t.norm === 'd' || t.norm === 'deutschland')) {
      land = 'Deutschland'; t.used = true; addErr('Länderkürzel DE/D');
    }
  });

  let postfach = '';
  const pfIdx = toks.findIndex((t) => t.norm === 'postfach');
  if (pfIdx >= 0) {
    toks[pfIdx].used = true;
    const num = toks[pfIdx + 1];
    if (num && /^\d+$/.test(num.norm)) { postfach = num.raw; num.used = true; }
    addErr('Sonderfall Postfach');
    reasons.push({ sev: 2, text: 'Postfach statt Straße – Zustellweg manuell prüfen.' });
  }

  let co = '';
  const coIdx = toks.findIndex((t) => t.norm === 'c/o');
  if (coIdx >= 0) {
    toks[coIdx].used = true;
    const parts: string[] = [];
    for (let i = coIdx + 1; i < toks.length && parts.length < 2; i++) {
      const t = toks[i];
      if (t.used || /^\d{4,5}$/.test(t.norm) || t.norm === 'postfach') break;
      parts.push(t.raw); t.used = true;
    }
    co = parts.join(' ');
    addErr('Sonderfall c/o');
    reasons.push({ sev: 2, text: 'c/o-Zusatzzeile erkannt – Empfänger über Dritten prüfen.' });
  }
  // z. Hd.
  const zIdx = toks.findIndex((t) => t.norm === 'z.' || t.norm === 'z');
  if (!co && zIdx >= 0 && toks[zIdx + 1]?.norm.startsWith('hd')) {
    toks[zIdx].used = true; toks[zIdx + 1].used = true;
    const parts: string[] = [];
    for (let i = zIdx + 2; i < toks.length && parts.length < 2; i++) {
      const t = toks[i];
      if (t.used || /^\d{4,5}$/.test(t.norm) || t.norm === 'postfach') break;
      parts.push(t.raw); t.used = true;
    }
    co = `z. Hd. ${parts.join(' ')}`.trim();
    addErr('Sonderfall z. Hd.');
    reasons.push({ sev: 2, text: 'z.-Hd.-Zusatzzeile erkannt – bitte prüfen.' });
  }

  interface Cand { entry: DirEntry; dist: number; start: number; end: number; alias: boolean }
  const candidates: Cand[] = [];
  for (const al of aliases) {
    for (let i = 0; i + al.phrase.length <= toks.length; i++) {
      const win = toks.slice(i, i + al.phrase.length);
      const dist = win.reduce((s, t, k) => s + damerau(t.norm, al.phrase[k]), 0);
      if (dist <= 1) {
        const entry = directory.find((e) => e.strasse === al.target)
          ?? { plz: al.plz ?? '', ort: '', strasse: al.target, houses: [] };
        candidates.push({ entry, dist: 0, start: i, end: i + al.phrase.length, alias: true });
      }
    }
  }
  for (const entry of directory) {
    const st = foldPhrase(entry.strasse);
    if (st.length === 0) continue;
    for (let i = 0; i + st.length <= toks.length; i++) {
      const win = toks.slice(i, i + st.length);
      if (win.some((t) => /^\d{4,5}$/.test(t.norm))) continue;
      const dist = win.reduce((s, t, k) => s + (opts.learned ? lernDistanz(t.norm, st[k], opts.learned) : damerau(t.norm, st[k])), 0);
      candidates.push({ entry, dist, start: i, end: i + st.length, alias: false });
    }
  }
  candidates.sort((a, b) => a.dist - b.dist || (b.end - b.start) - (a.end - a.start));
  const best = candidates[0];
  const second = candidates.find((c) => c.entry.strasse !== best?.entry.strasse);
  const streetAccepted = !!best && best.dist <= 2 && !postfach;
  let streetEntry: DirEntry | null = null;
  let rawStreet = '';
  let streetDist = 99;
  let aliasUsed = false;
  if (streetAccepted) {
    streetEntry = best.entry; streetDist = best.dist; aliasUsed = best.alias;
    rawStreet = toks.slice(best.start, best.end).map((t) => t.raw).join(' ');
    toks.slice(best.start, best.end).forEach((t) => { t.used = true; });
    if (aliasUsed) { addErr('Alias'); reasons.push({ sev: 0, text: `Alias „${rawStreet}“ → ${streetEntry.strasse} (Aliasliste).` }); }
    else if (streetDist > 0) addErr('Schreibfehler');
    else if (foldPhrase(rawStreet).join(' ') === foldPhrase(streetEntry.strasse).join(' ')
      && rawStreet.toLowerCase() !== streetEntry.strasse.toLowerCase()) addErr('Schreibvariante (Str./ß/Umlaut)');
  }
  const secondCandidate = second && second.dist <= 4
    ? `${second.entry.strasse} (Abstand ${second.dist})` : null;
  const gap = second ? second.dist - (best?.dist ?? 0) : 99;

  let plzRaw = ''; let plzDisplay = ''; let plzStatus: Status = 'UNKLAR';
  let plzPercent = 30; let plzNote = 'Keine PLZ gelesen.';
  const plzTok = toks.find((t) => !t.used && /^\d{4,5}$/.test(t.norm));
  const knownPlz = [...new Set(directory.map((e) => e.plz).filter(Boolean))];
  if (plzTok) {
    plzTok.used = true; plzRaw = plzTok.raw;
    if (knownPlz.includes(plzRaw)) {
      plzDisplay = plzRaw; plzStatus = 'AUTO'; plzPercent = 98; plzNote = 'Im Verzeichnis.';
    } else {
      const near = knownPlz.map((p) => ({ p, d: opts.learned ? lernDistanz(plzRaw, p, opts.learned) : damerau(plzRaw, p) })).sort((a, b) => a.d - b.d)[0];
      if (near && near.d <= 1) {
        plzDisplay = `${plzRaw} → ${near.p}?`; plzStatus = 'VORSCHLAG'; plzPercent = 72;
        plzNote = `Nicht im Verzeichnis. Vorschlag ${near.p} (Zahlendreher?) – nicht still korrigieren.`;
        addErr('PLZ-Abweichung');
        reasons.push({ sev: 2, text: `PLZ ${plzRaw} gibt es nicht – Vorschlag ${near.p}, bitte bestätigen.` });
      } else {
        plzDisplay = plzRaw; plzStatus = 'UNKLAR'; plzPercent = 38;
        plzNote = 'PLZ nicht im Verzeichnis – reales Verzeichnis/CSV-Import nötig.';
        addErr('PLZ unbekannt');
        reasons.push({ sev: 3, text: `PLZ ${plzRaw} ist unbekannt.` });
      }
    }
  } else {
    addErr('PLZ fehlt');
    reasons.push({ sev: 3, text: 'Keine PLZ gelesen.' });
  }

  // Straße auch ohne Verzeichnis-Treffer erkennen (vor der PLZ stehen).
  // Wichtig: sonst landen die Straßentoken in „name“ (rest) oder werden fälschlich
  // als Ort interpretiert, weil sie nicht als „used“ markiert sind.
  if (!streetAccepted && plzTok) {
    const plzIdx = toks.indexOf(plzTok);
    const mehrzeilig = new Set(toks.map((t) => t.line)).size > 1;
    let streetToks: Tok[] = [];
    if (mehrzeilig) {
      // Zeilenbewusst: Straße steht auf der Zeile ÜBER der PLZ-Zeile (oder davor
      // auf derselben Zeile) – NIE Namen der Zeile darüber mitnehmen.
      const davor = toks.slice(0, plzIdx).filter((t) => t.line === plzTok.line && !t.used);
      if (davor.length > 0) {
        streetToks = davor.filter((t) => !/^\d+$/.test(t.norm));
      } else {
        const prevLine = Math.max(-1, ...toks.filter((t) => t.line < plzTok.line).map((t) => t.line));
        streetToks = toks.filter((t) => t.line === prevLine && !t.used && !/^\d+$/.test(t.norm));
        if (streetToks.length > 3) streetToks = streetToks.slice(-3);
      }
    } else {
      // Einzeilig (z. B. Tipptext): bisherige Rückwärtssuche vor der PLZ.
      let i = plzIdx - 1;
      while (i >= 0 && /^\d+$/.test(toks[i].norm)) i--;
      let streetStart = i;
      let streetCount = 0;
      while (streetStart >= 0 && streetCount < 3 && !toks[streetStart].used && !/^\d+$/.test(toks[streetStart].norm)) {
        streetStart--;
        streetCount++;
      }
      streetStart++;
      if (streetCount > 0 && streetStart < plzIdx) streetToks = toks.slice(streetStart, streetStart + streetCount);
    }
    if (streetToks.length > 0) {
      rawStreet = streetToks.map((t) => t.raw).join(' ');
      streetToks.forEach((t) => { t.used = true; });
    }
  }

  let ortDisplay = ''; let rawOrt = ''; let ortStatus: Status = 'UNKLAR';
  let ortPercent = 30; let ortNote = 'Kein Ort gelesen.';
  const orte = [...new Set(directory.map((e) => e.ort).filter(Boolean))];
  // Ort als PHRASE suchen („Weil im Schönbuch“ sind drei Wörter) – nicht
  // wortweise, sonst bleibt „im Schönbuch“ als Namensrest übrig.
  let ortBest: { ort: string; dist: number; start: number; len: number } | null = null;
  const plzIdxForOrt = plzTok ? toks.indexOf(plzTok) : -1;
  for (const o of orte) {
    const phrase = foldPhrase(o);
    if (phrase.length === 0) continue;
    for (let i = 0; i + phrase.length <= toks.length; i++) {
      const win = toks.slice(i, i + phrase.length);
      if (win.some((t) => t.used || /^\d+$/.test(t.norm))) continue;
      const dist = win.reduce((s, t, k) => s + damerau(t.norm, phrase[k]), 0);
      const direktNachPlz = plzIdxForOrt >= 0 && i === plzIdxForOrt + 1 ? -0.5 : 0;
      if (!ortBest || dist + direktNachPlz < ortBest.dist || (dist === ortBest.dist && phrase.length > ortBest.len)) {
        ortBest = { ort: o, dist, start: i, len: phrase.length };
      }
    }
  }
  if (ortBest && ortBest.dist <= 2) {
    const winToks = toks.slice(ortBest.start, ortBest.start + ortBest.len);
    winToks.forEach((t) => { t.used = true; });
    rawOrt = winToks.map((t) => t.raw).join(' '); ortDisplay = ortBest.ort;
    if (ortBest.dist === 0) { ortStatus = 'AUTO'; ortPercent = 98; ortNote = 'Passt zu PLZ/Verzeichnis.'; }
    else {
      ortStatus = 'AUTO'; ortPercent = 86; ortNote = `Schreibfehler korrigiert: „${rawOrt}“ → ${ortDisplay}.`;
      addErr('Schreibfehler');
    }
  } else if (plzTok) {
    // Fallback zeilenbewusst: ganzer Rest der PLZ-Zeile hinter der PLZ ist der
    // Ort (mehrwortig!), zusammenhängend und nur solange ungenutzt/nicht-numerisch.
    const restToks: Tok[] = [];
    for (let i = toks.indexOf(plzTok) + 1; i < toks.length; i++) {
      const t = toks[i];
      if (t.line !== plzTok.line || t.used || /^\d+$/.test(t.norm)) break;
      restToks.push(t);
    }
    if (restToks.length > 0) {
      restToks.forEach((t) => { t.used = true; });
      rawOrt = restToks.map((t) => t.raw).join(' '); ortDisplay = rawOrt;
      ortStatus = 'UNKLAR'; ortPercent = 40; ortNote = 'Ort nicht im Verzeichnis.';
      addErr('Ort unbekannt');
      reasons.push({ sev: 3, text: `Ort „${ortDisplay}“ ist unbekannt.` });
    }
  }

  let house = ''; let zusatz = ''; let houseDisplay = '';
  let houseStatus: Status = 'UNKLAR'; let housePercent = 30;
  let houseNote = 'Keine Hausnummer gelesen.';
  const houseRe = /^(\d{1,3})([a-z]|\/\d{1,2})?$/;
  let houseTok: Tok | undefined;
  if (streetAccepted && best) {
    for (let i = best.end; i < Math.min(best.end + 2, toks.length); i++) {
      if (!toks[i].used && houseRe.test(toks[i].norm)) { houseTok = toks[i]; break; }
    }
  }
  if (!houseTok) houseTok = toks.find((t) => !t.used && houseRe.test(t.norm) && t.norm !== plzRaw);
  if (houseTok && !postfach) {
    houseTok.used = true;
    const m = houseTok.norm.match(houseRe)!;
    house = m[1]; zusatz = m[2] ?? '';
    houseDisplay = houseTok.raw;
    const next = toks[toks.indexOf(houseTok) + 1];
    if (!zusatz && next && !next.used && /^[a-z]$/.test(next.norm)) {
      zusatz = next.norm; next.used = true;
      houseDisplay = `${house} ${zusatz}`;
      addErr('Hausnummern-Zusatz');
    } else if (zusatz) addErr('Hausnummern-Zusatz');
    const key = (house + zusatz).toLowerCase();
    if (streetEntry && streetEntry.houses.length > 0) {
      if (streetEntry.houses.includes(key)) {
        houseStatus = 'AUTO'; housePercent = 97;
        houseNote = `Im Verzeichnis (${streetEntry.strasse} ${streetEntry.houses.join(', ')}).`;
      } else {
        houseStatus = 'UNKLAR'; housePercent = 42;
        houseNote = `${houseDisplay} steht nicht im Verzeichnis – wird nicht korrigiert.`;
        addErr('Hausnummer nicht im Verzeichnis');
        reasons.push({ sev: 3, text: `Hausnummer ${houseDisplay} nicht im Verzeichnis – nie still korrigieren.` });
      }
    } else {
      houseStatus = 'VORSCHLAG'; housePercent = 70; houseNote = 'Ohne Straßen-Treffer nicht prüfbar.';
    }
  } else if (!postfach) {
    addErr('Hausnummer fehlt');
    reasons.push({ sev: 3, text: 'Keine Hausnummer gelesen.' });
  }

  const rest = toks.filter((t) => !t.used).map((t) => t.raw);
  const name = rest.join(' ');
  if (opts.senderSeparated) addErr('Absender abgetrennt');

  let streetStatus: Status = 'UNKLAR'; let streetPercent = 32;
  let streetValue = '—'; let streetNote = 'Keine Straße im Verzeichnis gefunden.';
  if (postfach) {
    streetStatus = 'VORSCHLAG'; streetPercent = 55;
    streetValue = '— (Postfach)'; streetNote = 'Sonderfall: Postfach statt Straße.';
  } else if (streetEntry) {
    streetValue = streetEntry.strasse;
    if (aliasUsed) {
      streetStatus = 'AUTO'; streetPercent = 90;
      streetNote = `Alias „${rawStreet}“ → ${streetEntry.strasse}.`;
    } else if (streetDist === 0) {
      streetStatus = 'AUTO'; streetPercent = 97;
      streetNote = rawStreet.toLowerCase() === streetEntry.strasse.toLowerCase()
        ? 'Exakt im Verzeichnis.' : `Normalisiert: „${rawStreet}“ → ${streetEntry.strasse}.`;
    } else if (opts.similarActive && second && second.dist <= 3) {
      streetStatus = 'VORSCHLAG'; streetPercent = 74;
      streetNote = `„${rawStreet}“ – ähnlich: ${second.entry.strasse} unter gleicher PLZ. Abstand zum 2. Kandidaten zu klein.`;
      addErr('Ähnliche Straße');
      reasons.push({ sev: 2, text: `Ähnliche Straße ${second.entry.strasse} unter PLZ ${streetEntry.plz} – Vorschlag statt Automatik.` });
    } else if (gap <= 1) {
      streetStatus = 'VORSCHLAG'; streetPercent = 72;
      streetNote = `„${rawStreet}“ – 2. Kandidat zu nah (${secondCandidate}).`;
      addErr('Ähnliche Straße');
      reasons.push({ sev: 2, text: 'Abstand zum zweiten Kandidaten zu klein für Automatik.' });
    } else {
      streetStatus = 'AUTO'; streetPercent = streetDist === 1 ? 88 : 78;
      streetNote = `Schreibfehler korrigiert: „${rawStreet}“ → ${streetEntry.strasse} (Abstand ${streetDist}, 2. Kandidat: ${secondCandidate ?? 'keiner'}).`;
      reasons.push({ sev: 0, text: `Schreibfehler „${rawStreet}“ eindeutig korrigiert.` });
    }
  } else if (rawStreet) {
    streetValue = rawStreet;
    streetStatus = 'VORSCHLAG';
    streetPercent = 40;
    streetNote = `Straße erkannt (nicht im Verzeichnis): "${rawStreet}".`;
    addErr('Straße nicht im Verzeichnis');
    reasons.push({ sev: 3, text: `Straße "${rawStreet}" nicht im Verzeichnis – bitte prüfen.` });
  } else {
    addErr('Straße unbekannt');
    reasons.push({ sev: 3, text: 'Straße nicht im Verzeichnis gefunden.' });
  }

  if (opts.foil) {
    addErr('Folienreflexion');
    streetPercent = Math.max(40, streetPercent - 20);
    if (house) housePercent = Math.max(40, housePercent - 14);
    if (streetStatus === 'AUTO') streetStatus = 'VORSCHLAG';
    streetNote += ' Folienreflexion über der Zeile senkt die Sicherheit.';
    reasons.push({ sev: 2, text: 'Folienreflexion über Straße/Hausnummer – Lesesicherheit gesenkt.' });
  }

  const fields: Field[] = [
    {
      key: 'name', label: 'Name / Zusatzzeile', value: name || '—',
      percent: name ? 94 : null, status: 'AUTO',
      note: name ? 'Empfängerzeile gelesen.' : 'Keine Namenszeile gelesen.',
    },
    { key: 'strasse', label: 'Straße', value: streetValue, percent: streetPercent, status: streetStatus, note: streetNote },
    {
      key: 'hausnr', label: 'Hausnummer', value: house || '—',
      percent: postfach ? null : housePercent,
      status: postfach ? 'AUTO' : houseStatus,
      note: postfach ? 'Entfällt bei Postfach.' : houseNote,
    },
    {
      key: 'zusatz', label: 'Zusatz', value: zusatz || '—',
      percent: zusatz ? 95 : null, status: 'AUTO',
      note: zusatz ? `Zusatz „${zusatz}“ bleibt erhalten, wird nie verworfen.` : 'Kein Zusatz gelesen.',
    },
    { key: 'plz', label: 'PLZ', value: plzDisplay || '—', percent: plzPercent, status: plzStatus, note: plzNote },
    { key: 'ort', label: 'Ort', value: ortDisplay || '—', percent: ortPercent, status: ortStatus, note: ortNote },
  ];
  if (co) fields.splice(1, 0, {
    key: 'co', label: 'c/o · z. Hd.', value: co, percent: 88, status: 'VORSCHLAG',
    note: 'Zusatzzeile über Dritten.',
  });
  if (postfach) fields.splice(2, 0, {
    key: 'postfach', label: 'Postfach', value: postfach, percent: 93, status: 'VORSCHLAG',
    note: 'Sonderfall statt Straße/Hausnummer.',
  });
  if (land) fields.push({
    key: 'land', label: 'Land', value: land, percent: 96, status: 'AUTO',
    note: 'DE/D vor der PLZ normalisiert.',
  });

  const sevOf = (s: Status) => (s === 'UNKLAR' ? 3 : s === 'VORSCHLAG' ? 2 : 0);
  const worst = Math.max(...fields.filter((f) => f.percent !== null).map((f) => sevOf(f.status)), 0);
  let overall: Status = worst >= 3 ? 'UNKLAR' : worst >= 2 ? 'VORSCHLAG' : 'AUTO';
  const scored = fields.filter((f) => f.percent !== null);
  let overallPercent = Math.round(scored.reduce((s, f) => s + (f.percent ?? 0), 0) / Math.max(1, scored.length));
  // Trefferregel des Verzeichnisses (eigene Einstellung): Ist das Verzeichnis
  // die Referenz und liegen die Kernfelder (PLZ, Ort, Straße) im Verzeichnis,
  // gilt der Brief bei Bedarf als Treffer – auch wenn ein Nebenfeld
  // schwächelt (z. B. Hausnummer in OSM nicht enthalten oder ähnliche
  // Straße). Einzelstatus der Felder bleiben sichtbar; ohne Kern-Treffer
  // bleibt es UNKLAR.
  const kernOk = (['plz', 'ort', 'strasse'] as const).every((k) => {
    const f = fields.find((x) => x.key === k);
    return f && f.status !== 'UNKLAR';
  });
  if (overall !== 'AUTO' && kernOk && dbThreshold !== null && overallPercent >= dbThreshold) {
    overall = 'AUTO';
    reasons.push({ sev: 4, text: `Treffer nach ${DB_MATCH_LABEL[dbMatchMode]} (Gesamt ${overallPercent} %, PLZ/Ort/Straße im Verzeichnis).` });
  }
  if (overall === 'UNKLAR') overallPercent = Math.min(overallPercent, 64);
  if (overall === 'VORSCHLAG') overallPercent = Math.min(overallPercent, 86);
  reasons.sort((a, b) => b.sev - a.sev);
  const reason = reasons[0]?.text
    ?? (overall === 'AUTO' ? 'Alle Felder eindeutig im Verzeichnis.' : 'Bitte prüfen.');

  const plzFirst = plzTok && best ? toks.indexOf(plzTok) < best.start : false;
  const streetSegs: Segment[] = postfach
    ? [{ text: `Postfach ${postfach}`, box: 'Postfach', kind: 'amber' }]
    : [
        ...(rawStreet ? [{ text: rawStreet, box: 'Straße', kind: 'green' as const }] : []),
        ...(houseDisplay
          ? zusatz && houseDisplay.includes(' ')
            ? [
                { text: house, box: 'Hausnummer', kind: 'green' as const },
                { text: zusatz, box: 'Zusatz', kind: 'green' as const },
              ]
            : [{ text: houseDisplay, box: zusatz ? 'Hausnr. + Zusatz' : 'Hausnummer', kind: 'green' as const }]
          : []),
      ];
  const plzSegs: Segment[] = [
    ...(land ? [{ text: 'D-', box: 'Land', kind: 'green' as const }] : []),
    ...(plzRaw ? [{ text: plzRaw, box: 'PLZ', kind: plzStatus === 'AUTO' ? 'green' as const : 'amber' as const }] : []),
    ...(rawOrt ? [{ text: rawOrt, box: 'Ort', kind: 'green' as const }] : []),
  ];
  const lines: Segment[][] = [];
  if (name) lines.push([{ text: name }]);
  if (co) lines.push([{ text: co.startsWith('z.') ? co : `c/o ${co}`, box: 'c/o', kind: 'amber' }]);
  if (plzFirst && !postfach) { lines.push(plzSegs, streetSegs); }
  else { lines.push(streetSegs, plzSegs); }
  const cleanLines = lines.filter((l) => l.length > 0);
  if (cleanLines.length === 0) cleanLines.push([{ text: rawInput || '—' }]);

  const blockLines: string[] = [];
  if (name) blockLines.push(name);
  if (co) blockLines.push(co.startsWith('z.') ? co : `c/o ${co}`);
  if (postfach) blockLines.push(`Postfach ${postfach}`);
  else if (streetEntry) blockLines.push(`${streetEntry.strasse}${houseDisplay ? ' ' + houseDisplay : ''}`);
  else if (rawStreet || houseDisplay) blockLines.push(`${rawStreet} ${houseDisplay}`.trim());
  // PLZ-Zeile aus dem ROHWert bauen (plzDisplay kann „→ Vorschlag?“ enthalten);
  // Land gehört in dieselbe Zeile („D-71093 …“), nicht alsExtra-Zeile darunter.
  const plzBlock = plzRaw || plzDisplay.replace(/\s*→.*$/, '').replace(/\?$/, '');
  if (plzBlock || ortDisplay) blockLines.push(`${land ? 'D-' : ''}${plzBlock} ${ortDisplay}`.trim());
  if (blockLines.length === 0) blockLines.push('—');

  return {
    fields, overall, overallPercent, reason,
    errorClasses: errors, normalized,
    lines: cleanLines, blockLines, secondCandidate,
  };
}

/* ================= Briefformate ================= */

interface FormatDef { name: string; w: number | null; h: number | null; ratio: number }
const FORMATS: FormatDef[] = [
  { name: 'DL', w: 220, h: 110, ratio: 220 / 110 },
  { name: 'C6', w: 162, h: 114, ratio: 162 / 114 },
  { name: 'C6/5', w: 229, h: 114, ratio: 229 / 114 },
  { name: 'C5', w: 229, h: 162, ratio: 229 / 162 },
  { name: 'C4', w: 324, h: 229, ratio: 324 / 229 },
  { name: 'quadratisch', w: null, h: null, ratio: 1 },
  { name: 'unbekannt', w: null, h: null, ratio: 0 },
];

function estimateFormat(
  widthMm: number | null, heightMm: number | null, ratioPreset: number | null,
  windowEnv: string, position: string,
): { name: string; percent: number; second: string; basis: string } {
  const hasMm = !!widthMm && !!heightMm && widthMm > 20 && heightMm > 20;
  const ratio = hasMm
    ? Math.max(widthMm!, heightMm!) / Math.min(widthMm!, heightMm!)
    : ratioPreset;
  if (!ratio) {
    return {
      name: 'unbekannt', percent: 25, second: '—',
      basis: 'Kein Maß und kein Seitenverhältnis angegeben – keine Schätzung möglich.',
    };
  }
  const scored = FORMATS.filter((f) => f.ratio > 0).map((f) => {
    let score: number;
    if (hasMm && f.w && f.h) {
      const a = [widthMm!, heightMm!].sort((x, y) => y - x);
      const b = [f.w, f.h].sort((x, y) => y - x);
      const rel = (Math.abs(a[0] - b[0]) / b[0] + Math.abs(a[1] - b[1]) / b[1]) / 2;
      score = Math.max(4, Math.round(99 - rel * 320));
    } else {
      const rel = Math.abs(ratio - f.ratio) / f.ratio;
      // Ohne absolutes Maß bleibt es eine Schätzung: DL≈C6/5 und C6≈C5≈C4 sind am Verhältnis allein nicht trennbar.
      score = Math.max(4, Math.round(74 - rel * 260));
    }
    if (windowEnv === 'ja' && position === 'mitte-rechts' && (f.name === 'DL' || f.name === 'C6/5')) score += 4;
    if (position === 'unten-rechts' && (f.name === 'C5' || f.name === 'C4' || f.name === 'C6')) score += 2;
    return { name: f.name, score: Math.min(99, score) };
  }).sort((a, b) => b.score - a.score);
  const top = scored[0];
  const basis = hasMm
    ? `Aus gemessenen ${widthMm}×${heightMm} mm, Ausrichtung und Lage des Adressblocks.`
    : `Nur aus Seitenverhältnis ca. ${ratio.toFixed(2).replace('.', ',')}:1, Ausrichtung und Adressblock-Lage – DL/C6/5 bzw. C6/C5/C4 sind so nicht sicher trennbar.`;
  return {
    name: top.score < 35 ? 'unbekannt' : top.name,
    percent: top.score < 35 ? 30 : top.score,
    second: scored[1] ? `${scored[1].name} (${scored[1].score} %)` : '—',
    basis,
  };
}

/* ================= Testbeispiele (klein, kein Hauptweg) ================= */

interface CaseDef {
  id: number; label: string; raw: string;
  similarActive?: boolean; foil?: boolean; senderSeparated?: boolean;
}
const TEST_CASES: CaseDef[] = [
  { id: 1, label: 'Standard', raw: 'Musterstr. 22, 1234 Teststadt' },
  { id: 2, label: 'PLZ zuerst', raw: '1234 Teststadt, Musterstraße 22' },
  { id: 3, label: 'Schreibfehler', raw: '1234 Teststadt, Mussterstrasse 22' },
  { id: 4, label: 'DE vor PLZ', raw: 'DE 1234 Teststadt, Mussterstrasse 22' },
  { id: 5, label: 'Alias · 15 a', raw: 'Herr Max Muster, Alte Musterallee 15 a, D-1234 Teststadt' },
  { id: 6, label: 'Ähnliche Straße', raw: 'Mussterstrasse 22, 1234 Teststadt', similarActive: true },
  { id: 7, label: 'Falsche PLZ', raw: '1243 Teststadt, Musterstr. 22' },
  { id: 8, label: 'Hausnr. unbekannt', raw: 'Musterstr. 23, 1234 Teststadt' },
  { id: 9, label: 'Absender + Empfänger', raw: 'Frau Anna Beispiel, Musterstraße 15/2, 1234 Teststadt', senderSeparated: true },
  { id: 10, label: 'Folienreflexion', raw: 'Herr Max Muster, Musterstraße 15 d, 1234 Teststadt', foil: true },
  { id: 11, label: 'Postfach / c/o', raw: 'Frau Anna Beispiel, c/o Muster GmbH, Postfach 123, 1234 Teststadt' },
];

const TAGS = ['Unschärfe', 'Folienreflexion', 'Stempel', 'Absender', 'Fenster', 'Handschrift', 'Schreibfehler', 'Alias'];

/* ================= Lokale Speicherung (Git-Version) ================= */

interface Rec { id: string; value: Record<string, unknown>; created_at: string; updated_at: string }

const LS_PREFIX = 'ocr-videocodierung:';
const APP_VERSION = '0.1.6'; // bei jedem 0.x-Schritt zusammen mit package.json erhöhen
function readCollection(collection: string): Rec[] {
  try { return JSON.parse(localStorage.getItem(LS_PREFIX + collection) ?? '[]') as Rec[]; }
  catch { return []; }
}
function writeCollection(collection: string, records: Rec[]) {
  localStorage.setItem(LS_PREFIX + collection, JSON.stringify(records));
}
async function api(action: string, args: Record<string, unknown>): Promise<unknown> {
  const collection = String(args.collection ?? 'items');
  const records = readCollection(collection);
  if (action === 'records.list') return { records };
  if (action === 'records.create') {
    const now = new Date().toISOString();
    const rec: Rec = {
      id: String(args.idempotency_key ?? `r-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`),
      value: (args.value ?? {}) as Record<string, unknown>,
      created_at: now,
      updated_at: now,
    };
    if (!records.some((r) => r.id === rec.id)) {
      records.push(rec);
      writeCollection(collection, records);
    }
    return rec;
  }
  if (action === 'records.delete') {
    writeCollection(collection, records.filter((r) => r.id !== String(args.id)));
    return { deleted: true };
  }
  throw new Error(`Unbekannte Speicheraktion: ${action}`);
}
async function listRecords(collection: string): Promise<Rec[]> {
  const data = await api("records.list", { collection }) as { records: Rec[] };
  return data.records ?? [];
}
async function createRecord(collection: string, value: Record<string, unknown>, key: string): Promise<Rec> {
  return await api("records.create", { collection, value, idempotency_key: key }) as Rec;
}
const newKey = () => `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/* Gelernte Drehung: welche Drehung beim Lesen zuletzt erfolgreich war, wird
   zuerst probiert (wie das Zeichen-Lernmodell, aber für Lage/Drehung). */
const LAGE_LERN_KEY = `${LS_PREFIX}lage-lernen-v1`;
function loadRotationsLernen(): Record<string, number> {
  try {
    const p = JSON.parse(localStorage.getItem(LAGE_LERN_KEY) ?? '{}') as Record<string, number>;
    return p && typeof p === 'object' ? p : {};
  } catch { return {}; }
}
function merkeRotation(rot: number) {
  try {
    const m = loadRotationsLernen();
    const k = String(((rot % 360) + 360) % 360);
    m[k] = (m[k] ?? 0) + 1;
    localStorage.setItem(LAGE_LERN_KEY, JSON.stringify(m));
  } catch { /* ignorieren */ }
}
function rotationOrderGelernt(w: number, h: number): number[] {
  const basis = w >= h ? [0, 180, 90, 270] : [90, 270, 0, 180];
  const gelernt = Object.entries(loadRotationsLernen())
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => Number(k))
    .filter((v) => [0, 90, 180, 270].includes(v));
  return [...new Set([...gelernt, ...basis])];
}

/* Lernende Aliase: wiederholte Straßen-Korrekturen (roh -> richtig) zählen und ab 2x vorschlagen. */
interface AliasSuggestion { raw: string; canonical: string; plz: string; count: number; rejected?: boolean }
function loadAliasSuggestions(): AliasSuggestion[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(`${LS_PREFIX}alias-vorschlaege`) ?? '[]') as AliasSuggestion[];
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}
function storeAliasSuggestions(list: AliasSuggestion[]) {
  try { localStorage.setItem(`${LS_PREFIX}alias-vorschlaege`, JSON.stringify(list)); } catch { /* ignore */ }
}

/* QR-Transfer: ein Fall (ohne Foto/Rohtext) als Link im QR-Code.
   Scannen öffnet die App mit #/transfer/<base64url> und importiert den Fall dort. */
function truncStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function strArray(v: unknown, maxItems: number, maxLen: number): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, maxItems).map((x) => x.slice(0, maxLen)) : [];
}
function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(b64: string): string {
  const padded = b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function makeTransferUrl(value: Record<string, unknown>): { url: string } | { error: string } {
  const k = (value.korrigiert ?? {}) as Record<string, unknown>;
  const payload = {
    v: 1,
    zeit: truncStr(value.zeit, 40),
    korrigiert: {
      name: truncStr(k.name, 120), co: truncStr(k.co, 120), strasse: truncStr(k.strasse, 120),
      hausnr: truncStr(k.hausnr, 20), zusatz: truncStr(k.zusatz, 40), postfach: truncStr(k.postfach, 40),
      plz: truncStr(k.plz, 10), ort: truncStr(k.ort, 80), land: truncStr(k.land, 40),
    },
    entscheidung: truncStr(value.entscheidung, 20),
    notiz: truncStr(value.notiz, 240),
    parserStatus: truncStr(value.parserStatus, 12),
    fehlerklassen: strArray(value.fehlerklassen, 20, 60),
    engine: truncStr(value.engine, 20),
    formatBestaetigt: truncStr(value.formatBestaetigt, 40),
    stoerungen: strArray(value.stoerungen, 12, 30),
  };
  const encoded = b64urlEncode(JSON.stringify(payload));
  if (encoded.length > 1800) {
    return { error: 'Fall ist für einen QR-Code zu groß (v. a. Notiz kürzen) – für große Mengen JSON-Export nutzen.' };
  }
  return { url: `${window.location.origin}${import.meta.env.BASE_URL}#/transfer/${encoded}` };
}
function parseTransferHash(hash: string): Record<string, unknown> | null {
  const m = hash.match(/^#\/transfer\/([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(b64urlDecode(m[1])) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}
function importedCaseValue(p: Record<string, unknown>): Record<string, unknown> {
  const k = (p.korrigiert ?? {}) as Record<string, unknown>;
  const status = truncStr(p.parserStatus, 12);
  const entscheidung = truncStr(p.entscheidung, 20);
  return {
    zeit: truncStr(p.zeit, 40) || new Date().toISOString(),
    formatGeschaetzt: '', formatProzent: null, formatBestaetigt: truncStr(p.formatBestaetigt, 40),
    ausrichtung: '', fensterbrief: 'unsicher', adressblockLage: '',
    engine: truncStr(p.engine, 20) || 'manuell',
    ocrRohtext: '— per QR-Code übertragen (ohne Foto) —',
    wortKonfidenzen: [],
    parserStatus: status === 'AUTO' || status === 'VORSCHLAG' || status === 'UNKLAR' ? status : 'UNKLAR',
    parserProzent: null,
    parserGrund: 'Per QR-Code übertragen.',
    fehlerklassen: strArray(p.fehlerklassen, 20, 60),
    parserFelder: [],
    korrigiert: {
      name: truncStr(k.name, 120), co: truncStr(k.co, 120), strasse: truncStr(k.strasse, 120),
      hausnr: truncStr(k.hausnr, 20), zusatz: truncStr(k.zusatz, 40), postfach: truncStr(k.postfach, 40),
      plz: truncStr(k.plz, 10), ort: truncStr(k.ort, 80), land: truncStr(k.land, 40),
    },
    entscheidung: entscheidung === 'richtig' || entscheidung === 'falsch' ? entscheidung : 'unklar',
    stoerungen: strArray(p.stoerungen, 12, 30),
    notiz: truncStr(p.notiz, 240),
    bildGespeichert: false,
    bildDataUrl: undefined,
    qrUebertragung: true,
  };
}

/** Google-Maps-Link aus den korrigierten Adressfeldern (Punkt 1 der Feature-Auswahl). */
function googleMapsUrl(c: Corrected): string | null {
  const query = [c.strasse, c.hausnr, c.zusatz, c.plz, c.ort, c.land || 'Deutschland']
    .map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
  if (!query) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/* ================= UI-Bausteine ================= */

const STATUS_STYLE: Record<Status, { bg: string; fg: string; bar: string; icon: typeof CheckCircle2 }> = {
  AUTO: { bg: 'var(--green-bg)', fg: 'var(--green)', bar: 'var(--green)', icon: CheckCircle2 },
  VORSCHLAG: { bg: 'var(--amber-bg)', fg: 'var(--amber)', bar: 'var(--amber-solid)', icon: AlertTriangle },
  UNKLAR: { bg: 'var(--red-bg)', fg: 'var(--red)', bar: 'var(--red)', icon: XCircle },
};

function Chips({ options, value, onChange, label }: {
  options: { v: string; label: string }[]; value: string;
  onChange: (v: string) => void; label: string;
}) {
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label={label}>
      {options.map((o) => {
        const active = value === o.v;
        return (
          <button
            key={o.v} type="button" aria-pressed={active} onClick={() => onChange(o.v)}
            className="min-h-[48px] rounded-xl border px-3.5 py-2 text-[14px] font-bold transition-colors"
            style={active
              ? { background: 'var(--blue)', color: '#fff', borderColor: 'var(--blue)' }
              : { background: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line)' }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function TextField({ label, value, onChange, placeholder, mono }: {
  label: string; value: string; onChange: (v: string) => void;
  placeholder?: string; mono?: boolean;
}) {
  const id = `f-${label.replace(/[^a-z0-9]/gi, '')}`;
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
        {label}
      </label>
      <input
        id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className={`mt-1 min-h-[52px] w-full rounded-xl border px-3 py-2.5 text-[16px] outline-none focus:ring-2 ${mono ? 'font-mono2' : ''}`}
        style={{ borderColor: 'var(--line)', background: 'var(--bg)', ['--tw-ring-color' as string]: 'var(--blue)' }}
      />
    </div>
  );
}

function SectionTitle({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <h2 className="flex items-center gap-2 text-[17px] font-extrabold tracking-tight" style={{ color: 'var(--blue-deep)' }}>
      {icon}{children}
    </h2>
  );
}

interface Corrected {
  name: string; co: string; strasse: string; hausnr: string; zusatz: string;
  postfach: string; plz: string; ort: string; land: string;
}
const EMPTY_CORRECTED: Corrected = {
  name: '', co: '', strasse: '', hausnr: '', zusatz: '', postfach: '', plz: '', ort: '', land: '',
};
function correctedFrom(result: ParseResult): Corrected {
  const get = (k: string) => {
    const v = result.fields.find((f) => f.key === k)?.value ?? '';
    return v === '—' || v.startsWith('—') ? '' : v.replace(/\s*→.*\?$/, '');
  };
  return {
    name: get('name'), co: get('co'), strasse: get('strasse'), hausnr: get('hausnr'),
    zusatz: get('zusatz'), postfach: get('postfach'), plz: get('plz'), ort: get('ort'), land: get('land'),
  };
}

function download(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;


/* ================= Foto, Zuschnitt und OCR (Git-Version) ================= */

interface OcrWord { text: string; confidence: number; bbox?: { x0: number; y0: number; x1: number; y1: number } }

function cropFractions(position: string) {
  if (position === 'mitte-rechts') return { x: 0.34, y: 0.28, w: 0.64, h: 0.50 };
  if (position === 'unten-links') return { x: 0.02, y: 0.42, w: 0.64, h: 0.55 };
  if (position === 'mitte') return { x: 0.18, y: 0.28, w: 0.68, h: 0.55 };
  return { x: 0.34, y: 0.42, w: 0.64, h: 0.55 }; // unten-rechts
}

async function loadHtmlImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Bildquelle um deg Grad im Uhrzeigersinn drehen (0/90/180/270) und als PNG-Blob liefern. */
async function rotateSourceToBlob(
  source: CanvasImageSource & { width: number; height: number },
  deg: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  const sw = (source as HTMLImageElement).naturalWidth || source.width;
  const sh = (source as HTMLImageElement).naturalHeight || source.height;
  const swap = deg === 90 || deg === 270;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? sh : sw;
  canvas.height = swap ? sw : sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas nicht verfügbar.');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(source, -sw / 2, -sh / 2);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Drehung fehlgeschlagen.'))), 'image/png'));
  return { blob, width: canvas.width, height: canvas.height };
}

/** Rechteck aus einem gedrehten Bild zurück ins ungedrehte Zielkoordinatensystem abbilden. */
function mapRectFromRotated(
  rect: RectFrac,
  rotW: number,
  rotH: number,
  origW: number,
  origH: number,
  deg: number,
): RectFrac {
  const corners = [
    { u: rect.x * rotW, v: rect.y * rotH },
    { u: (rect.x + rect.w) * rotW, v: rect.y * rotH },
    { u: rect.x * rotW, v: (rect.y + rect.h) * rotH },
    { u: (rect.x + rect.w) * rotW, v: (rect.y + rect.h) * rotH },
  ].map(({ u, v }) => {
    if (deg === 90) return { x: v, y: origH - u };
    if (deg === 180) return { x: origW - u, y: origH - v };
    if (deg === 270) return { x: origW - v, y: u };
    return { x: u, y: v };
  });
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x0 = Math.max(0, Math.min(...xs));
  const x1 = Math.min(origW, Math.max(...xs));
  const y0 = Math.max(0, Math.min(...ys));
  const y1 = Math.min(origH, Math.max(...ys));
  return { x: x0 / origW, y: y0 / origH, w: (x1 - x0) / origW, h: (y1 - y0) / origH };
}

type PreprocessMode = 'original' | 'grau' | 'kontrast' | 'binar';
interface RectFrac { x: number; y: number; w: number; h: number }

/** Lesebereich: fest nach Lage — oder, falls Umschlag erkannt, relativ zur Umschlagfläche. */
function effectiveCropFractions(position: string, envelope: RectFrac | null): RectFrac {
  const f = cropFractions(position);
  if (!envelope) return f;
  return {
    x: envelope.x + f.x * envelope.w,
    y: envelope.y + f.y * envelope.h,
    w: f.w * envelope.w,
    h: f.h * envelope.h,
  };
}

function rectCorners(r: RectFrac): { x: number; y: number }[] {
  return [
    { x: r.x, y: r.y },
    { x: r.x + r.w, y: r.y },
    { x: r.x + r.w, y: r.y + r.h },
    { x: r.x, y: r.y + r.h },
  ];
}
function withRectCorner(r: RectFrac, idx: number, x: number, y: number): RectFrac {
  let x0 = r.x; let y0 = r.y; let x1 = r.x + r.w; let y1 = r.y + r.h;
  if (idx === 0 || idx === 3) x0 = x;
  if (idx === 1 || idx === 2) x1 = x;
  if (idx === 0 || idx === 1) y0 = y;
  if (idx === 2 || idx === 3) y1 = y;
  if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
  if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
  return { x: x0, y: y0, w: Math.max(0.02, x1 - x0), h: Math.max(0.02, y1 - y0) };
}

function otsuThreshold(gray: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const g of gray) hist[g] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0; let wB = 0; let best = -1; let threshold = 128;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; threshold = t; }
  }
  return threshold;
}

/** Helles zusammenhängendes Objekt (Briefumschlag) im verkleinerten Foto finden. */
async function detectEnvelope(file: File): Promise<RectFrac | null> {
  const img = await loadHtmlImage(file);
  const scale = Math.min(1, 180 / Math.max(1, img.naturalWidth, img.naturalHeight));
  const w = Math.max(8, Math.round(img.naturalWidth * scale));
  const h = Math.max(8, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  const thr = otsuThreshold(gray);
  const bright = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) bright[i] = gray[i] > thr ? 1 : 0;
  const seen = new Uint8Array(w * h);
  let best: { area: number; x0: number; y0: number; x1: number; y1: number } | null = null;
  for (let start = 0; start < w * h; start += 1) {
    if (!bright[start] || seen[start]) continue;
    let area = 0; let x0 = w; let y0 = h; let x1 = 0; let y1 = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length > 0) {
      const idx = stack.pop() as number;
      const px = idx % w; const py = Math.floor(idx / w);
      area += 1;
      if (px < x0) x0 = px; if (px > x1) x1 = px;
      if (py < y0) y0 = py; if (py > y1) y1 = py;
      const neighbours = [idx - 1, idx + 1, idx - w, idx + w];
      for (const nb of neighbours) {
        if (nb < 0 || nb >= w * h || seen[nb] || !bright[nb]) continue;
        if ((nb === idx - 1 || nb === idx + 1) && Math.floor(nb / w) !== py) continue;
        seen[nb] = 1;
        stack.push(nb);
      }
    }
    if (!best || area > best.area) best = { area, x0, y0, x1, y1 };
  }
  if (!best || best.area < w * h * 0.12) return null;
  const bw = (best.x1 - best.x0 + 1) / w;
  const bh = (best.y1 - best.y0 + 1) / h;
  if (bw < 0.4 || bh < 0.25) return null;
  const padX = bw * 0.02; const padY = bh * 0.02;
  return {
    x: Math.max(0, best.x0 / w - padX),
    y: Math.max(0, best.y0 / h - padY),
    w: Math.min(1 - Math.max(0, best.x0 / w - padX), bw + padX * 2),
    h: Math.min(1 - Math.max(0, best.y0 / h - padY), bh + padY * 2),
  };
}

/** Empfängerblock aus OCR-Wörtern finden: PLZ-Wort suchen, Zeilen darüber/darum als Block nehmen. */
function locateRecipient(
  words: OcrWord[],
  canvasW: number,
  canvasH: number,
): RectFrac | null {
  if (canvasW <= 0 || canvasH <= 0) return null;
  const withBox = words.filter((w) => w.bbox);
  const candidates = withBox.filter((w) => {
    const digits = w.text.replace(/\D/g, '');
    // PLZ als eigenes Wort oder am Wortanfang („71093Weil“); schwache Treffer raus
    return (digits.length === 5 && /^\d{5}(\D|$)/.test(w.text.trim())) && w.confidence >= 35;
  });
  let best: { score: number; rect: RectFrac } | null = null;
  for (const cand of candidates) {
    const b = cand.bbox as NonNullable<OcrWord['bbox']>;
    const cy = (b.y0 + b.y1) / 2 / canvasH;
    const lineH = Math.max(1, b.y1 - b.y0);
    const yMin = b.y0 - lineH * 4.5;
    const yMax = b.y1 + lineH * 1.3;
    const cluster = withBox.filter((w) => {
      const wb = w.bbox as NonNullable<OcrWord['bbox']>;
      const wy = (wb.y0 + wb.y1) / 2;
      // Nur Wörter, die grob am selben linken Rand wie die PLZ-Zeile stehen –
      // sonst mischt sich z. B. ein Stempelblock rechts daneben in den Block.
      return wy >= yMin && wy <= yMax && wb.x0 <= b.x1 + canvasW * 0.3 && wb.x1 >= b.x0 - canvasW * 0.05;
    });
    if (cluster.length < 2) continue;
    const lineYs = cluster.map((w) => Math.round((w.bbox as NonNullable<OcrWord['bbox']>).y0 / Math.max(4, lineH / 2)));
    const lines = new Set(lineYs).size;
    if (lines < 2) continue; // Empfängerblock hat Name/Straße über der PLZ
    // Absender-PLZ (klein, weit oben) nur abwerten statt hart zu überspringen:
    // In gedrehten Bildern kann auch die echte PLZ oben landen.
    const score = lines * 10 + (lineH / canvasH) * 200 + cy * 5 - (cy < 0.15 ? 25 : 0) + cand.confidence / 10;
    let x0 = canvasW; let x1 = 0; let yy0 = canvasH; let yy1 = 0;
    for (const w of cluster) {
      const wb = w.bbox as NonNullable<OcrWord['bbox']>;
      x0 = Math.min(x0, wb.x0); x1 = Math.max(x1, wb.x1);
      yy0 = Math.min(yy0, wb.y0); yy1 = Math.max(yy1, wb.y1);
    }
    const mx = canvasW * 0.03; const my = lineH * 0.7;
    const rect: RectFrac = {
      x: Math.max(0, (x0 - mx) / canvasW),
      y: Math.max(0, (yy0 - my) / canvasH),
      w: Math.min(1, (x1 + mx) / canvasW) - Math.max(0, (x0 - mx) / canvasW),
      h: Math.min(1, (yy1 + my) / canvasH) - Math.max(0, (yy0 - my) / canvasH),
    };
    if (rect.w > 0.08 && rect.h > 0.03 && (!best || score > best.score)) best = { score, rect };
  }
  return best?.rect ?? null;
}

function positionFromRect(r: RectFrac): string {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  if (cx >= 0.55 && cy >= 0.55) return 'unten-rechts';
  if (cx >= 0.55) return 'mitte-rechts';
  if (cx < 0.4 && cy >= 0.55) return 'unten-links';
  return 'mitte';
}

async function makeCrop(
  file: File,
  position: string,
  opts: {
    mode?: PreprocessMode;
    envelope?: RectFrac | null;
    directRect?: RectFrac | null;
    a4?: boolean;
    a4Quad?: QuadFrac | null;
    whiteCal?: WhiteCalibration | null;
    autoWhite?: boolean;
    rotateDeg?: number;
    /** 'original' = directRect gilt im ungezerrten Original (wird bei A4-Entzerrung umgerechnet) */
    directRectSpace?: 'canvas' | 'original';
    /** Ohne directRect: Adressfenster per Textblock-Suche in der Arbeitsebene finden */
    autoText?: boolean;
    /** Manuell gezogene Umschlag-Kontur (Originalfoto). Wenn gesetzt, wird der
     *  Umschlag NICHT neu erkannt, sondern diese Kontur für die mm-Messung genutzt. */
    envelopeQuad?: QuadFrac | null;
  } = {},
): Promise<{
  blob: Blob; dataUrl: string; thumbDataUrl: string; width: number; height: number;
  canvasWidth: number; canvasHeight: number;
  a4Quad: QuadFrac | null; envelopeMm: { wMm: number; hMm: number } | null;
  /** Gefundenes Textfenster in Arbeitsebenen-Bruchteilen (nach A4-Entzerrung ggf. Blattebene) */
  autoRect: RectFrac | null;
  /** Dasselbe Fenster zurück ins Originalfoto abgebildet (fürs Overlay) */
  autoRectOriginal: RectFrac | null;
  /** Umschlag-Kontur im Originalfoto (auto-erkannt in der A4-Ebene oder manuell) */
  envelopeQuad: QuadFrac | null;
}> {
  const img = await loadHtmlImage(file);

  // Arbeitsbild (max. 2400 px): Weißabgleich/Flatfield in Originalkoordinaten anwenden.
  // 2400 statt 1600, damit kleine Fenstertexte nicht wegschrumpfen.
  const workScale = Math.min(1, 2400 / Math.max(1, img.naturalWidth, img.naturalHeight));
  const work = document.createElement('canvas');
  work.width = Math.max(1, Math.round(img.naturalWidth * workScale));
  work.height = Math.max(1, Math.round(img.naturalHeight * workScale));
  const wctx = work.getContext('2d');
  if (!wctx) throw new Error('Canvas nicht verfügbar.');
  wctx.drawImage(img, 0, 0, work.width, work.height);
  if (opts.whiteCal) {
    const px = wctx.getImageData(0, 0, work.width, work.height);
    applyWhiteCalibration(px.data, work.width, work.height, opts.whiteCal);
    wctx.putImageData(px, 0, 0);
  } else if (opts.autoWhite) {
    // Weißabgleich pro Bild (wird bei jedem Foto neu geschätzt, abschaltbar über die Auswahl)
    const px = wctx.getImageData(0, 0, work.width, work.height);
    applyAutoWhiteGains(px.data, estimateAutoWhiteGains(px.data));
    wctx.putImageData(px, 0, 0);
  }

  // Optional: auf die DIN-A4-Ebene entzerren (bekannte Kantenlänge 210 x 297 mm)
  let srcCanvas: HTMLCanvasElement = work;
  let usedQuad: QuadFrac | null = opts.a4Quad ?? null;
  if (opts.a4) {
    if (!usedQuad) usedQuad = detectBrightQuad(work);
    if (usedQuad) srcCanvas = warpPerspective(work, usedQuad);
  }
  let envelopeMm = usedQuad && opts.envelope ? measureRectMm(usedQuad, opts.envelope) : null;

  // Nach A4-Entzerrung beziehen sich Lage-Brüche auf das Blatt selbst (nicht auf den Umschlag im Original).
  // Ein von Hand im Originalfoto markiertes Rechteck wird per Homographie in die Blattebene umgerechnet.
  let direct = opts.directRect ?? null;
  if (direct && opts.directRectSpace === 'original' && usedQuad) {
    const hFwd = computeHomography(usedQuad, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]);
    if (hFwd) {
      const mapped = [
        { x: direct.x, y: direct.y },
        { x: direct.x + direct.w, y: direct.y },
        { x: direct.x, y: direct.y + direct.h },
        { x: direct.x + direct.w, y: direct.y + direct.h },
      ].map((p) => applyHomography(hFwd, p.x, p.y));
      const xs = mapped.map((p) => p.x);
      const ys = mapped.map((p) => p.y);
      const x0 = Math.max(0, Math.min(...xs));
      const y0 = Math.max(0, Math.min(...ys));
      direct = {
        x: x0, y: y0,
        w: Math.max(0.02, Math.min(1, Math.max(...xs)) - x0),
        h: Math.max(0.02, Math.min(1, Math.max(...ys)) - y0),
      };
    }
  }
  // Automatische Textsuche in der Arbeitsebene (nach A4-Entzerrung = Blattebene,
  // sonst Originalfoto). Das ersetzt die frühere Annahme „Umschlag = das helle
  // A4-Blatt darunter, Adresse fest unten rechts“.
  let autoRect: RectFrac | null = null;
  if (!direct && opts.autoText) {
    try { autoRect = detectTextWindow(srcCanvas); } catch { autoRect = null; }
  }
  const f = direct ?? autoRect
    ?? (usedQuad ? cropFractions(position) : effectiveCropFractions(position, opts.envelope ?? null));
  // Fenster fürs Overlay ins Originalfoto zurückrechnen
  let autoRectOriginal: RectFrac | null = null;
  if (autoRect) {
    if (usedQuad) {
      const hInv = computeHomography([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], usedQuad);
      if (hInv) {
        const mapped = [
          { x: autoRect.x, y: autoRect.y },
          { x: autoRect.x + autoRect.w, y: autoRect.y },
          { x: autoRect.x, y: autoRect.y + autoRect.h },
          { x: autoRect.x + autoRect.w, y: autoRect.y + autoRect.h },
        ].map((p) => applyHomography(hInv, p.x, p.y));
        const xs = mapped.map((p) => p.x); const ys = mapped.map((p) => p.y);
        const x0 = Math.max(0, Math.min(...xs)); const y0 = Math.max(0, Math.min(...ys));
        autoRectOriginal = {
          x: x0, y: y0,
          w: Math.max(0.02, Math.min(1, Math.max(...xs)) - x0),
          h: Math.max(0.02, Math.min(1, Math.max(...ys)) - y0),
        };
      }
    } else {
      autoRectOriginal = autoRect;
    }
  }
  // Umschlag-Kontur: manuell gezogene Kontur hat Vorrang ("hängt an den
  // Kanten"), sonst in der entzerrten A4-Ebene automatisch erkennen und
  // Ecken zurück ins Originalfoto abbilden. Daraus auch das mm-Maß.
  let envelopeQuadOut: QuadFrac | null = opts.envelopeQuad ?? null;
  if (usedQuad) {
    const unit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
    const hFwd = computeHomography(usedQuad, unit);
    const hInv = computeHomography(unit, usedQuad);
    const mmFromPlanePts = (pts: { x: number; y: number }[]) => {
      const mm = pts.map((p) => ({ x: p.x * 210, y: p.y * 297 }));
      const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
      const wMm = Math.round((d(mm[0], mm[1]) + d(mm[3], mm[2])) / 2);
      const hMm = Math.round((d(mm[0], mm[3]) + d(mm[1], mm[2])) / 2);
      return wMm >= 55 && wMm <= 240 && hMm >= 35 && hMm <= 295 && !(wMm > 195 && hMm > 280)
        ? { wMm, hMm } : null;
    };
    if (opts.envelopeQuad && hFwd) {
      const pts = opts.envelopeQuad.map((p) => applyHomography(hFwd, p.x, p.y));
      envelopeMm = mmFromPlanePts(pts) ?? envelopeMm;
    } else if (!opts.envelopeQuad) {
      try {
        const planeRect = detectEnvelopeInPlaneCanvas(srcCanvas, autoRect);
        if (planeRect && hInv) {
          const corners = [
            { x: planeRect.x, y: planeRect.y },
            { x: planeRect.x + planeRect.w, y: planeRect.y },
            { x: planeRect.x + planeRect.w, y: planeRect.y + planeRect.h },
            { x: planeRect.x, y: planeRect.y + planeRect.h },
          ];
          envelopeQuadOut = corners.map((p) => applyHomography(hInv, p.x, p.y)) as unknown as QuadFrac;
          envelopeMm = mmFromPlanePts(corners) ?? envelopeMm;
        }
      } catch { /* Erkennung optional – manuelles Ziehen bleibt möglich */ }
    }
  }
  const sx = Math.round(srcCanvas.width * f.x);
  const sy = Math.round(srcCanvas.height * f.y);
  const sw = Math.round(srcCanvas.width * f.w);
  const sh = Math.round(srcCanvas.height * f.h);
  // Kleine Zuschnitte (Adressfenster) auf ~1400 px Zielbreite hochskalieren –
  // OCR braucht eine Mindestschriftgröße; riesige Canvas durch Pixeldeckel vermeiden.
  let scale = Math.min(4, Math.max(0.4, 1400 / Math.max(1, sw)));
  while (sw * scale * sh * scale > 6_000_000 && scale > 0.2) scale *= 0.8;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas nicht verfügbar.');
  ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  const mode = opts.mode ?? 'kontrast';
  if (mode !== 'original') {
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const count = canvas.width * canvas.height;
    const grays = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) {
      grays[i] = Math.round(0.299 * pixels.data[i * 4] + 0.587 * pixels.data[i * 4 + 1] + 0.114 * pixels.data[i * 4 + 2]);
    }
    if (mode === 'binar') {
      // Pipeline (am echten Fensterfoto getestet): Graustufen -> lokaler
      // Kontrast (Abweichung vom lokalen Mittel x1,6 um 128 zentriert) ->
      // lokal-adaptive Schwelle per Integralbild. Übersteht Folien-Reflexe und
      // Schattenverläufe, an denen globale Schwellen scheitern. Schärfen wurde
      // getestet und verworfen (verstärkt JPEG-/Reflex-Artefakte im Text).
      const cw = canvas.width; const chh = canvas.height;
      const radius = Math.max(8, Math.round(Math.min(cw, chh) / 28));
      const buildIntegral = (data: Uint8Array) => {
        const integral = new Float64Array((cw + 1) * (chh + 1));
        for (let y = 0; y < chh; y += 1) {
          let row = 0;
          for (let x = 0; x < cw; x += 1) {
            row += data[y * cw + x];
            integral[(y + 1) * (cw + 1) + x + 1] = integral[y * (cw + 1) + x + 1] + row;
          }
        }
        return integral;
      };
      const localMean = (integral: Float64Array, x: number, y: number) => {
        const xa = Math.max(0, x - radius); const xb = Math.min(cw, x + radius + 1);
        const ya = Math.max(0, y - radius); const yb = Math.min(chh, y + radius + 1);
        const sum = integral[yb * (cw + 1) + xb] - integral[ya * (cw + 1) + xb]
          - integral[yb * (cw + 1) + xa] + integral[ya * (cw + 1) + xa];
        return sum / Math.max(1, (xb - xa) * (yb - ya));
      };
      // 1) Lokaler Kontrast
      const int1 = buildIntegral(grays);
      const contrasted = new Uint8Array(count);
      for (let y = 0; y < chh; y += 1) {
        for (let x = 0; x < cw; x += 1) {
          const i = y * cw + x;
          contrasted[i] = Math.max(0, Math.min(255, Math.round((grays[i] - localMean(int1, x, y)) * 1.6 + 128)));
        }
      }
      // 2) Adaptive Schwelle auf dem kontrastierten Bild
      const int2 = buildIntegral(contrasted);
      for (let y = 0; y < chh; y += 1) {
        for (let x = 0; x < cw; x += 1) {
          const i = y * cw + x;
          const v = contrasted[i] < localMean(int2, x, y) - 12 ? 0 : 255;
          pixels.data[i * 4] = v; pixels.data[i * 4 + 1] = v; pixels.data[i * 4 + 2] = v;
        }
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        let v: number;
        if (mode === 'grau') v = grays[i];
        else v = Math.max(0, Math.min(255, (grays[i] - 128) * 1.35 + 128)); // kontrast
        pixels.data[i * 4] = v;
        pixels.data[i * 4 + 1] = v;
        pixels.data[i * 4 + 2] = v;
      }
    }
    ctx.putImageData(pixels, 0, 0);
  }
  // Optional gedreht ausgeben (z. B. hochkant/schräg liegender Umschlag -> Text aufrecht)
  let blob: Blob;
  let dataUrl: string;
  let finalW = canvas.width;
  let finalH = canvas.height;
  if (opts.rotateDeg) {
    const rotated = await rotateSourceToBlob(canvas, opts.rotateDeg);
    blob = rotated.blob;
    finalW = rotated.width;
    finalH = rotated.height;
    dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Bild konnte nicht gelesen werden.'));
      reader.readAsDataURL(blob);
    });
  } else {
    blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Zuschnitt konnte nicht erzeugt werden.'))), 'image/png'));
    dataUrl = canvas.toDataURL('image/png');
  }

  const thumb = document.createElement('canvas');
  const tScale = Math.min(1, 1000 / Math.max(img.naturalWidth, img.naturalHeight));
  thumb.width = Math.round(img.naturalWidth * tScale);
  thumb.height = Math.round(img.naturalHeight * tScale);
  const tctx = thumb.getContext('2d');
  if (tctx) tctx.drawImage(img, 0, 0, thumb.width, thumb.height);

  return {
    blob,
    dataUrl,
    thumbDataUrl: thumb.toDataURL('image/jpeg', 0.72),
    width: img.naturalWidth,
    height: img.naturalHeight,
    canvasWidth: finalW,
    canvasHeight: finalH,
    a4Quad: usedQuad,
    envelopeMm,
    autoRect,
    autoRectOriginal,
    envelopeQuad: envelopeQuadOut,
  };
}

/* ================= App ================= */

type Tab = 'erfassen' | 'ergebnis' | 'faelle' | 'tests';

export default function App() {
  const [tab, setTab] = useState<Tab>('erfassen');

  // Erfassung
  const [rawText, setRawText] = useState('');
  const [engine, setEngine] = useState<'manuell' | 'tesseract' | 'trocr' | 'tintenfuchs'>('manuell');
  const [engineMsg, setEngineMsg] = useState<string | null>(null);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoUrl, setPhotoUrl] = useState('');
  const [photoThumb, setPhotoThumb] = useState('');
  const [ocrWords, setOcrWords] = useState<OcrWord[]>([]);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrStatus, setOcrStatus] = useState('');
  const [testOpts, setTestOpts] = useState<ParseOpts>({});
  // Trefferregel des Verzeichnisses (Referenz): wie stark der Fall
  // „Treffer“ durch den Verzeichnisabgleich werden darf.
  const [dbMatchMode, setDbMatchMode] = useState<DbMatchMode>('wahrscheinlich');
  // Bildverarbeitung & Ablauf (Auswahl in der App, wird lokal gespeichert)
  const [preprocess, setPreprocess] = useState<PreprocessMode>(() => {
    const v = localStorage.getItem(`${LS_PREFIX}preprocess`);
    // 'kontrast' war der alte Standard und wird auf das adaptive Schwarz-Weiß
    // migriert (liest Folien-Reflexe deutlich besser); Wahl bleibt änderbar.
    return v === 'original' || v === 'grau' ? v : 'binar';
  });
  const [cropMode, setCropMode] = useState<'fest' | 'auto' | 'vollauto'>(() => {
    const v = localStorage.getItem(`${LS_PREFIX}cropmode`);
    // 'auto' (nur Umschlag-Rechteck) wird zur Vollautomatik; neu: ebenfalls Vollautomatik
    return v === 'fest' ? 'fest' : 'vollauto';
  });
  const [envelope, setEnvelope] = useState<RectFrac | null>(null);
  /** Umschlag als Vierpunkt-Kontur im Originalfoto (TL,TR,BR,BL) – auto oder von Hand gezogen */
  const [envelopeQuad, setEnvelopeQuad] = useState<QuadFrac | null>(null);
  const [detectedRect, setDetectedRect] = useState<RectFrac | null>(null);
  const [lockZones, setLockZones] = useState(() =>
    localStorage.getItem(`${LS_PREFIX}zonefix`) === '1');
  // Referenzebene (DIN A4) + Weißabgleich-Auswahl pro Bild: aus / automatisch / kalibriert
  const [refMode, setRefMode] = useState<'keine' | 'a4'>(() =>
    localStorage.getItem(`${LS_PREFIX}referenz`) === 'a4' ? 'a4' : 'keine');
  const [whiteMode, setWhiteMode] = useState<'aus' | 'auto' | 'kalibriert'>(() => {
    const v = localStorage.getItem(`${LS_PREFIX}whitemode`);
    return v === 'aus' || v === 'kalibriert' ? v : 'auto';
  });
  const [whiteCal, setWhiteCal] = useState<WhiteCalibration | null>(() => loadWhiteCalibration());
  const [whiteMsg, setWhiteMsg] = useState<string | null>(null);
  const [a4Quad, setA4Quad] = useState<QuadFrac | null>(null);
  // Manuelle Eingriffe (0.1.3): eigene Drehung, Kanten per Ziehen korrigieren, Live-Vorschau
  const [manualRotate, setManualRotate] = useState<number>(() => {
    const v = Number.parseInt(localStorage.getItem(`${LS_PREFIX}rotation`) ?? '0', 10);
    return v === 90 || v === 180 || v === 270 ? v : 0;
  });
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}rotation`, String(manualRotate)); }, [manualRotate]);
  const [editMode, setEditMode] = useState<'aus' | 'a4' | 'brief' | 'adresse'>('aus');
  const [manualAddrRect, setManualAddrRect] = useState<RectFrac | null>(null);
  /** Ausschluss-Fenster (rot): Wörter darin werden vom OCR-Text ausgenommen (z. B. Absender oben links). */
  const [excludeRect, setExcludeRect] = useState<RectFrac | null>(null);
  const [processedPreview, setProcessedPreview] = useState('');
  const [photoSize, setPhotoSize] = useState<{ w: number; h: number } | null>(null);
  const [locatedRotationSaved, setLocatedRotationSaved] = useState(0);
  const photoWrapRef = useRef<HTMLDivElement | null>(null);
  const activeWhiteCal = whiteMode === 'kalibriert' && whiteCal ? whiteCal : null;
  const activeAutoWhite = whiteMode === 'auto';
  const [seriesMode, setSeriesMode] = useState(() =>
    localStorage.getItem(`${LS_PREFIX}seriesmode`) === '1');
  const [seriesCount, setSeriesCount] = useState(0);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}preprocess`, preprocess); }, [preprocess]);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}cropmode`, cropMode); }, [cropMode]);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}seriesmode`, seriesMode ? '1' : '0'); }, [seriesMode]);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}zonefix`, lockZones ? '1' : '0'); }, [lockZones]);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}referenz`, refMode); }, [refMode]);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}whitemode`, whiteMode); }, [whiteMode]);
  const [widthMm, setWidthMm] = useState('');
  const [heightMm, setHeightMm] = useState('');
  const [ratioPreset, setRatioPreset] = useState('');
  const [orientation, setOrientation] = useState('quer');
  const [position, setPosition] = useState('unten-rechts');
  const [windowEnv, setWindowEnv] = useState('unsicher');
  const [confirmedFormat, setConfirmedFormat] = useState('unbekannt');
  const [formatTouched, setFormatTouched] = useState(false);
  const [tags, setTags] = useState<string[]>([]);

  // Ergebnis / Korrektur
  const [corrected, setCorrected] = useState<Corrected>(EMPTY_CORRECTED);
  const [decision, setDecision] = useState('unklar');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const saveKey = useRef<string>(newKey());

  // Fälle + Verzeichnis (gespeichert)
  const [cases, setCases] = useState<Rec[]>([]);
  const [casesError, setCasesError] = useState<string | null>(null);
  const [casesLoading, setCasesLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('alle');
  const [openCase, setOpenCase] = useState<Rec | null>(null);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirRecords, setDirRecords] = useState<Rec[]>([]);
  const [csvText, setCsvText] = useState('');
  const [importResult, setImportResult] = useState<string | null>(null);
  // BW-Adressdatenbank (OSM, lokal): automatisch pro PLZ-Bereich geladen
  const [osmEntries, setOsmEntries] = useState<AdressEntry[]>([]);
  const [osmStatus, setOsmStatus] = useState<string | null>(
    'BW-Adressdaten werden bei der ersten PLZ automatisch geladen (siehe unten).',
  );
  const osmLoadedRef = useRef<Set<string>>(new Set());
  const [aliasSuggestions, setAliasSuggestions] = useState<AliasSuggestion[]>(() => loadAliasSuggestions());
  const [qrState, setQrState] = useState<{ id: string; url?: string; error?: string } | null>(null);
  const [transferMsg, setTransferMsg] = useState<string | null>(null);
  // Versionshinweis / Zwangsupdate-Schalter / Teilen (0.1.2)
  const [forceUpdate, setForceUpdate] = useState(() =>
    localStorage.getItem(`${LS_PREFIX}zwangsupdate`) === '1');
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const updateClickedRef = useRef(false);
  useEffect(() => { localStorage.setItem(`${LS_PREFIX}zwangsupdate`, forceUpdate ? '1' : '0'); }, [forceUpdate]);

  const [activeTest, setActiveTest] = useState<CaseDef>(TEST_CASES[0]);

  const reloadCases = async () => {
    const recs = await listRecords('faelle');
    setCases(recs);
    setCasesError(null);
  };
  const reloadDirectory = async () => {
    const recs = await listRecords('verzeichnis');
    setDirRecords(recs);
  };
  useEffect(() => {
    (async () => {
      try { await reloadCases(); }
      catch (e) { setCasesError(e instanceof Error ? e.message : String(e)); }
      finally { setCasesLoading(false); }
      try { await reloadDirectory(); } catch { /* Verzeichnis bleibt Startbestand */ }
      try {
        const cached = await loadCachedEntries();
        if (cached.entries.length > 0) {
          const neu = cached.prefixes.filter((p) => !osmLoadedRef.current.has(p));
          cached.prefixes.forEach((p) => osmLoadedRef.current.add(p));
          setOsmEntries(cached.entries);
          setOsmStatus(
            neu.length > 0
              ? `Neu in der Adressdatenbank: ${neu.join(', ')} geladen (${cached.entries.length} Straßenabschnitte). ` +
                'Weitere PLZ-Bereiche werden bei Bedarf automatisch nachgeladen.'
              : `Lokale BW-Adressdaten geladen (${cached.prefixes.join(', ')}). ` +
                'Weitere PLZ-Bereiche werden bei Bedarf automatisch nachgeladen.',
          );
        }
      } catch { /* ohne Cache: automatisches Laden beim ersten Abgleich */ }
    })();
  }, []);

  // QR-Transfer-Empfang: #/transfer/<payload> importieren, dann Hash entfernen
  useEffect(() => {
    const parsed = parseTransferHash(window.location.hash);
    if (!parsed) return;
    (async () => {
      try {
        await createRecord('faelle', importedCaseValue(parsed), newKey());
        await reloadCases();
        setCasesLoading(false);
        setTransferMsg('Fall per QR-Code übernommen (ohne Foto). Er steht jetzt unter „Gesammelte Fälle“.');
        setTab('faelle');
      } catch {
        setTransferMsg('QR-Übertragung konnte nicht importiert werden (ungültiger Inhalt).');
        setTab('faelle');
      } finally {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Neue Version erkennen (Service Worker): beim Start, beim Sichtbarwerden, alle 30 Min.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    let cancelled = false;
    const attach = async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (!reg || cancelled) return;
        if (reg.waiting && navigator.serviceWorker.controller) setUpdateAvailable(true);
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              setUpdateAvailable(true);
              setUpdateDismissed(false);
            }
          });
        });
      } catch { /* kein SW im Dev-Modus o. ä. */ }
    };
    void attach();
    const poll = () => {
      navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => undefined);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') poll(); };
    document.addEventListener('visibilitychange', onVisible);
    const iv = window.setInterval(poll, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(iv);
    };
  }, []);

  // Nach Klick auf „Jetzt aktualisieren“: bei Controllerwechsel genau einmal neu laden
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onControllerChange = () => {
      if (updateClickedRef.current) window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    return () => navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
  }, []);

  const checkForUpdate = async (manual = false) => {
    if (!('serviceWorker' in navigator)) {
      if (manual) setNoticeMsg('Kein Service Worker aktiv (z. B. im Entwicklungsmodus).');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        if (manual) setNoticeMsg('Noch kein Service Worker registriert.');
        return;
      }
      await reg.update();
      if (reg.waiting || reg.installing) {
        setUpdateAvailable(true);
        setUpdateDismissed(false);
        if (manual) setNoticeMsg('Neue Version gefunden – bitte unten aktualisieren.');
      } else if (manual) {
        setNoticeMsg(`Bereits aktuell: Version ${APP_VERSION}.`);
      }
    } catch {
      if (manual) setNoticeMsg('Update-Prüfung fehlgeschlagen (offline?). Später erneut versuchen.');
    }
  };

  const applyUpdate = async () => {
    updateClickedRef.current = true;
    setUpdating(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        else await reg.update();
        if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
    } catch { /* Fallback: gleich neu laden */ }
    window.setTimeout(() => window.location.reload(), 6000);
  };

  const shareApp = async () => {
    const url = window.location.href.split('#')[0];
    const data = {
      title: 'OCR Videocodierung Erfassung',
      text: 'Briefadressen fotografieren, per OCR lesen und gegen das Adressverzeichnis prüfen:',
      url,
    };
    try {
      if (navigator.share) {
        await navigator.share(data);
        return;
      }
      throw new Error('no-share');
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      try {
        await navigator.clipboard.writeText(url);
        setNoticeMsg(`Link zum Teilen kopiert: ${url}`);
      } catch {
        setNoticeMsg(`Teilen hier nicht verfügbar – Link: ${url}`);
      }
    }
  };

  const { directory, aliases } = useMemo(() => {
    const dir: DirEntry[] = BASE_DIRECTORY.map((e) => ({ ...e, houses: [...e.houses] }));
    const al: Alias[] = [...BASE_ALIASES];
    for (const r of dirRecords) {
      const v = r.value as { kind?: string; plz?: string; ort?: string; strasse?: string; houses?: string[]; alias?: string; canonical?: string };
      if (v.kind === 'alias' && v.alias && v.canonical) {
        al.push({ phrase: foldPhrase(v.alias), target: v.canonical, plz: v.plz });
      } else if (v.strasse) {
        const existing = dir.find((e) => e.plz === v.plz && foldPhrase(e.strasse).join(' ') === foldPhrase(v.strasse!).join(' '));
        if (existing) {
          for (const h of v.houses ?? []) if (!existing.houses.includes(h)) existing.houses.push(h);
        } else {
          dir.push({ plz: v.plz ?? '', ort: v.ort ?? '', strasse: v.strasse, houses: v.houses ?? [] });
        }
      }
    }
    return { directory: mergeEntries(dir, osmEntries), aliases: al };
  }, [dirRecords, osmEntries]);

  const [lernModell, setLernModell] = useState<LernModell>(() => loadLernModell());
  const [lernMsg, setLernMsg] = useState<string | null>(null);
  const result = useMemo(
    () => parseAddress(rawText, { ...testOpts, dbMatchMode, learned: lernModell }, directory, aliases),
    [rawText, testOpts, dbMatchMode, directory, aliases, lernModell],
  );
  const testResult = useMemo(
    () => parseAddress(activeTest.raw, { ...activeTest, dbMatchMode }, directory, aliases),
    [activeTest, dbMatchMode, directory, aliases],
  );

  const estimate = useMemo(() => estimateFormat(
    widthMm ? Number(widthMm) : null,
    heightMm ? Number(heightMm) : null,
    ratioPreset ? Number(ratioPreset) : null,
    windowEnv, position,
  ), [widthMm, heightMm, ratioPreset, windowEnv, position]);

  useEffect(() => {
    if (!formatTouched) setConfirmedFormat(estimate.name);
  }, [estimate.name, formatTouched]);

  const derivedOrientation = widthMm && heightMm
    ? (Number(widthMm) > Number(heightMm) ? 'quer' : Number(widthMm) < Number(heightMm) ? 'hoch' : 'quadratisch')
    : orientation;

  // BW-Adressdaten zu den PLZ im Text automatisch (nach)laden.
  // Referenz-Verzeichnis: Es wird nur geladen, was gebraucht wird – Bereich
  // für Bereich in den RAM (begrenzt auf die letzten 6), persistent in
  // IndexedDB. Absender-PLZ im Text lädt ihren Bereich mit, die Empfänger-PLZ
  // wird dadurch nicht mehr "übersehen".
  function pruneOsmEntries(all: AdressEntry[]): AdressEntry[] {
    const order: string[] = [];
    for (const e of all) {
      const p = e.plz.slice(0, 3);
      if (!order.includes(p)) order.push(p);
    }
    const keep = new Set(order.slice(-6));
    return all.filter((e) => keep.has(e.plz.slice(0, 3)));
  };

  const ensureOsmForText = async (text: string): Promise<AdressEntry[] | null> => {
    const plzs = extractPlzAll(text).slice(0, 3);
    if (plzs.length === 0) return null;
    const todo = plzs.filter((plz) => !osmLoadedRef.current.has(`bw-${plz.slice(0, 3)}`));
    if (todo.length === 0) return null;
    const freshAll: AdressEntry[] = [];
    const geladen: string[] = [];
    let letzterFehler: string | null = null;
    for (const plz of todo) {
      const prefix = plz.slice(0, 3);
      const key = `bw-${prefix}`;
      osmLoadedRef.current.add(key); // vor await: keine Doppel-Ladung bei schnellen Tastenschlägen
      setOsmStatus(`Adressdaten für PLZ ${plz} werden geladen …`);
      try {
        const entries = await loadPrefix(prefix, (phase) => {
          setOsmStatus(phase === 'entpacken'
            ? `Adressdaten ${prefix} werden entpackt (erstes Mal kann einen Moment dauern) …`
            : `Adressdaten für PLZ ${plz} werden geladen …`);
        });
        freshAll.push(...entries);
        geladen.push(plz);
      } catch (e) {
        osmLoadedRef.current.delete(key);
        letzterFehler = e instanceof Error ? e.message : String(e);
      }
    }
    if (geladen.length > 0) {
      setOsmEntries((prev) => pruneOsmEntries([...prev, ...freshAll]));
      setOsmStatus(
        `Neu in der Adressdatenbank: ${geladen.map((p) => p.slice(0, 3)).join(', ')} geladen (${freshAll.length} Straßenabschnitte) – ` +
        'diese PLZ-Bereiche liegen jetzt im RAM. © OpenStreetMap-Mitwirkende (ODbL).',
      );
      return freshAll;
    }
    if (letzterFehler) {
      // Keine lokale Datei für diese Bereiche: einmalig Nominatim (OSM online) als Fallback.
      try {
        const online = await nominatimFallback(text);
        if (online.length > 0) {
          setOsmEntries((prev) => pruneOsmEntries([...prev, ...online]));
          setOsmStatus(
            `Keine lokale Adressdatei für PLZ ${todo.join(', ')} – ${online.length} Treffer von Nominatim (OSM online). ` +
            '© OpenStreetMap-Mitwirkende (ODbL).',
          );
          return online;
        }
      } catch { /* Fallback fehlgeschlagen: unten Fehlermeldung zeigen */ }
      setOsmStatus(`Adressdaten nicht geladen: ${letzterFehler}`);
    }
    return null;
  };

  // Während des Tippens/OCR: PLZ erkennen und Daten im Hintergrund bereitstellen
  useEffect(() => {
    const t = window.setTimeout(() => { void ensureOsmForText(rawText); }, 700);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawText]);

  const analyzeText = async (text: string) => {
    const fresh = await ensureOsmForText(text);
    const dirForParse = fresh ? mergeEntries(directory, fresh) : directory;
    setCorrected(correctedFrom(parseAddress(text, { ...testOpts, dbMatchMode, learned: lernModell }, dirForParse, aliases)));
    setSaveMsg(null);
    saveKey.current = newKey();
    setTab('ergebnis');
  };
  const analyze = () => { void analyzeText(rawText); };

  const onPhoto = async (file: File | null) => {
    if (!file) return;
    setPhotoFile(file);
    setPhotoUrl(URL.createObjectURL(file));
    setOcrWords([]);
    setEngineMsg(null);
    try {
      setDetectedRect(null);
      setA4Quad(null);
      let env: RectFrac | null = null;
      // Ohne A4-Referenz: helles Objekt auf dunklem Grund als Umschlag-Rechteck.
      // MIT A4-Referenz erkennt makeCrop den Umschlag innerhalb der entzerrten
      // Blattebene (das helle Objekt im Original wäre das Blatt selbst!).
      if (refMode !== 'a4' && cropMode !== 'fest') {
        env = await detectEnvelope(file).catch(() => null);
        setEnvelope(env);
      } else {
        setEnvelope(null);
      }
      setEnvelopeQuad(null);
      const crop = await makeCrop(file, position, {
        mode: preprocess,
        envelope: env,
        a4: refMode === 'a4',
        a4Quad: null,
        whiteCal: activeWhiteCal,
        autoWhite: activeAutoWhite,
        autoText: cropMode === 'vollauto',
        envelopeQuad: null,
      });
      if (crop.envelopeQuad) {
        setEnvelopeQuad(crop.envelopeQuad);
        const xs = crop.envelopeQuad.map((p) => p.x); const ys = crop.envelopeQuad.map((p) => p.y);
        const x0 = Math.min(...xs); const y0 = Math.min(...ys);
        setEnvelope({ x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 });
      }
      if (crop.autoRectOriginal) {
        setDetectedRect(crop.autoRectOriginal);
        setPosition(positionFromRect(crop.autoRectOriginal));
        setWindowEnv('ja');
      }
      setPhotoThumb(crop.thumbDataUrl);
      setA4Quad(crop.a4Quad);
      setPhotoSize({ w: crop.width, h: crop.height });
      setProcessedPreview(crop.dataUrl);
      const aspect = crop.width / Math.max(1, crop.height);
      let a4Msg = '';
      if (refMode === 'a4') {
        if (crop.a4Quad && crop.envelopeMm) {
          a4Msg = ` DIN A4 erkannt & entzerrt; Umschlag gemessen: ${crop.envelopeMm.wMm}×${crop.envelopeMm.hMm} mm.`;
          if (!lockZones) {
            setWidthMm(String(crop.envelopeMm.wMm));
            setHeightMm(String(crop.envelopeMm.hMm));
            setFormatTouched(false);
          }
        } else if (crop.a4Quad) {
          a4Msg = ' DIN A4 erkannt & entzerrt (keine sichere Umschlag-Messung).';
        } else {
          a4Msg = ' Kein DIN-A4-Viereck sicher erkannt – normale Verarbeitung ohne Entzerrung.';
        }
      }
      if (!lockZones && !(refMode === 'a4' && crop.envelopeMm)) {
        // Automatisch aus dem Foto: Seitenverhältnis + Hoch/Quer (Format folgt daraus)
        setRatioPreset(aspect.toFixed(3));
        setOrientation(aspect > 1.08 ? 'quer' : aspect < 0.92 ? 'hoch' : 'quadratisch');
        setWidthMm('');
        setHeightMm('');
        setFormatTouched(false);
      }
      if (engine === 'manuell') setEngine('tesseract');
      setOcrStatus(
        `Foto geladen: ${crop.width}×${crop.height}, Seitenverhältnis ${aspect.toFixed(2)}:1` +
        (lockZones ? ' – Zone fixiert, Verhältnis/Lage/Format bleiben wie eingestellt.' : '.') +
        (cropMode === 'auto'
          ? crop.autoRectOriginal
              ? ' Adressfenster im Foto gefunden (grün). „Adresse lesen“ probiert die Drehungen durch und liest nur diesen Bereich.'
              : ' Kein Textbereich sicher gefunden – fester Lesebereich wird verwendet. Fotografieren Sie näher/direkter oder stellen Sie unter Erweitert „Fest“ ein.'
            : ' Fester Lesebereich nach Lage unten. Jetzt OCR versuchen.') + a4Msg,
      );
    } catch (e) {
      setEngineMsg(`Foto konnte nicht gelesen werden: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const tryEngine = async () => {
    if (engine === 'manuell') {
      setEngineMsg(null);
      analyze();
      return;
    }
    if (!photoFile) {
      setEngineMsg('Erst Brief fotografieren oder Foto wählen, dann OCR versuchen.');
      return;
    }
    setOcrBusy(true);
    setEngineMsg(null);
    try {
      let crop = await makeCrop(photoFile, position, {
        mode: preprocess, envelope,
        a4: refMode === 'a4', a4Quad, whiteCal: activeWhiteCal, autoWhite: activeAutoWhite,
        directRect: manualAddrRect,
        directRectSpace: manualAddrRect ? 'original' : 'canvas',
        autoText: cropMode === 'vollauto' && !manualAddrRect,
        envelopeQuad,
        rotateDeg: manualRotate,
      });
      setA4Quad(crop.a4Quad);
      setPhotoThumb(crop.thumbDataUrl);
      let text = '';
      let foundWords: OcrWord[] = [];
      let locatedRect: RectFrac | null = null;
      let locatedWords: OcrWord[] | null = null;
      let locatedCanvas = { w: 0, h: 0 };
      let locatedFrameRect: RectFrac = { x: 0, y: 0, w: 1, h: 1 };
      let locatedRotation = 0;

      if (cropMode === 'vollauto' && !manualAddrRect) {
        // Neue Reihenfolge (0.1.4):
        // 1) Adressfenster per Textblock-Suche im Arbeitsbild finden (klein/schnell,
        //    hoch- wie querformatig). Darauf alle Drehungen mit Bewertung probieren
        //    und die beste behalten – NICHT bei der ersten PLZ-Ziffernfolge abbrechen.
        // 2) Erst wenn das scheitert: PLZ-Suche im Gesamtbild (alle Drehungen bewerten).
        // 3) Sonst fester Lesebereich (crop oben).
        setOcrStatus('Adressfenster wird gesucht und gelesen …');
        const full = await makeCrop(photoFile, position, {
          mode: preprocess, directRect: { x: 0, y: 0, w: 1, h: 1 },
          a4: refMode === 'a4', a4Quad, whiteCal: activeWhiteCal, autoWhite: activeAutoWhite,
          envelopeQuad,
        });
        setA4Quad(full.a4Quad);
        const baseImg = await loadImageFromBlob(full.blob);
        const baseW = full.canvasWidth;
        const baseH = full.canvasHeight;
        const wins = detectTextWindows(baseImg, { x: 0, y: 0, w: 1, h: 1 }, 3);
        const win = wins[0] ?? detectTextWindow(baseImg);
        // Fenster aus der Arbeitsebene (ggf. A4-Blattebene) zurück ins Originalfoto
        const toOriginal = (r: RectFrac): RectFrac => {
          if (!full.a4Quad) return r;
          const hInv = computeHomography([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], full.a4Quad);
          if (!hInv) return r;
          const m = [
            { x: r.x, y: r.y }, { x: r.x + r.w, y: r.y },
            { x: r.x, y: r.y + r.h }, { x: r.x + r.w, y: r.y + r.h },
          ].map((p) => applyHomography(hInv, p.x, p.y));
          const xs = m.map((p) => p.x); const ys = m.map((p) => p.y);
          const x0 = Math.max(0, Math.min(...xs)); const y0 = Math.max(0, Math.min(...ys));
          return {
            x: x0, y: y0,
            w: Math.max(0.02, Math.min(1, Math.max(...xs)) - x0),
            h: Math.max(0.02, Math.min(1, Math.max(...ys)) - y0),
          };
        };
        const rotationOrder = rotationOrderGelernt;
        const scoreText = (t: string, ws: OcrWord[]) => {
          const plz = /\b\d{5}\b/.test(t);
          const street = /(str\.|straße|strasse|weg|allee|platz|ring|damm|ufer|gasse|chaussee)/i.test(t);
          const avg = ws.length ? ws.reduce((s, w) => s + w.confidence, 0) / ws.length : 0;
          return { score: (plz ? 1000 : 0) + (street ? 250 : 0) + avg + Math.min(ws.length, 25) * 2, plz, street, avg };
        };

        if (engine === 'tesseract') {
          const TesseractLocate = await import('tesseract.js');
          const locateWorker = await TesseractLocate.createWorker('deu+eng', 1);
          const recognize = async (blob: Blob): Promise<{ words: OcrWord[]; text: string }> => {
            const rec = await locateWorker.recognize(blob);
            return {
              text: rec.data.text ?? '',
              words: (rec.data.words ?? []).map((w: { text: string; confidence: number; bbox?: OcrWord['bbox'] }) => ({
                text: w.text, confidence: Math.round(w.confidence), bbox: w.bbox,
              })),
            };
          };
          try {
            // Kandidaten der Reihe nach: bester Block zuerst, bei Fehlschlag
            // (keine PLZ) die nächsten Textblöcke – erst dann Stufe 2.
            for (const win of wins) {
              if (locatedRect) break;
              const winCanvas = document.createElement('canvas');
              winCanvas.width = Math.max(8, Math.round(win.w * baseW));
              winCanvas.height = Math.max(8, Math.round(win.h * baseH));
              const wctx = winCanvas.getContext('2d');
              if (wctx) {
                wctx.drawImage(baseImg, win.x * baseW, win.y * baseH, win.w * baseW, win.h * baseH, 0, 0, winCanvas.width, winCanvas.height);
                let best: { rot: number; words: OcrWord[]; text: string; width: number; height: number } & ReturnType<typeof scoreText> | null = null;
                // Erst AUTO (im Test am zuverlässigsten auf adaptiv-binarisierten
                // Fensterfotos), dann SINGLE_BLOCK als zweite Chance.
                for (const psm of [TesseractLocate.PSM.AUTO, TesseractLocate.PSM.SINGLE_BLOCK]) {
                  await locateWorker.setParameters({ tessedit_pageseg_mode: psm });
                  for (const rot of rotationOrder(win.w * baseW, win.h * baseH)) {
                    const rotated = await rotateSourceToBlob(winCanvas, rot);
                    const { words, text: t } = await recognize(rotated.blob);
                    const sc = scoreText(t, words);
                    if (!best || sc.score > best.score) best = { rot, words, text: t, width: rotated.width, height: rotated.height, ...sc };
                    setOcrStatus(`Adressfenster: Drehung ${rot}° probiert (PLZ ${sc.plz ? 'gefunden' : 'nicht sicher'}) …`);
                    if (sc.plz && ((sc.street && sc.avg >= 55) || (sc.avg >= 70 && words.length >= 6))) break;
                  }
                  if (best?.plz) break;
                }
                if (best && best.plz && best.words.length > 0) {
                  merkeRotation(best.rot);
                  locatedRotation = best.rot;
                  locatedRect = win;
                  locatedWords = best.words;
                  locatedCanvas = { w: best.width, h: best.height };
                  locatedFrameRect = { x: 0, y: 0, w: 1, h: 1 };
                  (win as unknown as { __text?: string }).__text = best.text;
                }
              }
            }
            if (!locatedRect) {
              // Stufe 2: PLZ-Suche im Gesamtbild, alle Drehungen bewerten (kein break)
              await locateWorker.setParameters({ tessedit_pageseg_mode: TesseractLocate.PSM.AUTO });
              let bestFull: { rot: number; rect: RectFrac; words: OcrWord[]; width: number; height: number; score: number } | null = null;
              for (const rot of rotationOrder(baseW, baseH)) {
                const rotated = rot === 0
                  ? { blob: full.blob, width: baseW, height: baseH }
                  : await rotateSourceToBlob(baseImg, rot);
                const { words } = await recognize(rotated.blob);
                const rectRot = locateRecipient(words, rotated.width, rotated.height);
                if (!rectRot) continue;
                const avg = words.length ? words.reduce((s, w) => s + w.confidence, 0) / words.length : 0;
                const score = avg + Math.min(words.length, 30);
                if (!bestFull || score > bestFull.score) {
                  bestFull = { rot, rect: rectRot, words, width: rotated.width, height: rotated.height, score };
                }
              }
              if (bestFull) {
                merkeRotation(bestFull.rot);
                locatedRotation = bestFull.rot;
                locatedFrameRect = bestFull.rect;
                locatedWords = bestFull.words;
                locatedCanvas = { w: bestFull.width, h: bestFull.height };
                locatedRect = mapRectFromRotated(bestFull.rect, bestFull.width, bestFull.height, baseW, baseH, bestFull.rot);
              }
            }
          } finally { await locateWorker.terminate(); }
        } else if (win) {
          // TrOCR: Drehung nur aus der Blockform schätzen (Querformat 0°, sonst 90°)
          locatedRect = win;
          locatedRotation = win.w >= win.h ? 0 : 90;
        }

        if (locatedRect) {
          const origRect = toOriginal(locatedRect);
          setDetectedRect(origRect);
          setPosition(positionFromRect(origRect));
          setLocatedRotationSaved(locatedRotation);
          setWindowEnv('ja');
          crop = await makeCrop(photoFile, position, {
            mode: preprocess, directRect: origRect, directRectSpace: 'original',
            rotateDeg: (locatedRotation + manualRotate) % 360,
            a4: refMode === 'a4', a4Quad, whiteCal: activeWhiteCal, autoWhite: activeAutoWhite,
            envelopeQuad,
          });
          setPhotoThumb(crop.thumbDataUrl);
          setOcrStatus(
            `Adressbereich gefunden${locatedRotation ? ` (Drehung ${locatedRotation}°)` : ''} – wird jetzt gezielt gelesen …`,
          );
        } else {
          setOcrStatus('Kein Adressfenster sicher gefunden – fester Lesebereich wird verwendet …');
        }
      }

      setProcessedPreview(crop.dataUrl);
      if (engine === 'tesseract' && locatedRect && locatedWords) {
        // Stufe 2 (Tesseract): Wörter aus Stufe 1 innerhalb des Blocks wiederverwenden
        const inRect = locatedWords.filter((w) => {
          if (!w.bbox) return false;
          const cx = ((w.bbox.x0 + w.bbox.x1) / 2) / locatedCanvas.w;
          const cy = ((w.bbox.y0 + w.bbox.y1) / 2) / locatedCanvas.h;
          if (cx < locatedFrameRect.x || cx > locatedFrameRect.x + locatedFrameRect.w
            || cy < locatedFrameRect.y || cy > locatedFrameRect.y + locatedFrameRect.h) return false;
          // Ausschluss-Fenster (rot): Wörter darin (z. B. Absender oben links) herausnehmen
          if (excludeRect) {
            const ex = excludeRect;
            if (cx >= ex.x && cx <= ex.x + ex.w && cy >= ex.y && cy <= ex.y + ex.h) return false;
          }
          return true;
        });
        const sorted = [...inRect].sort((a, b) => {
          const ay = a.bbox?.y0 ?? 0; const by = b.bbox?.y0 ?? 0;
          const lh = Math.max(6, ((a.bbox?.y1 ?? 0) - ay) || 10);
          return Math.abs(ay - by) > lh * 0.6 ? ay - by : (a.bbox?.x0 ?? 0) - (b.bbox?.x0 ?? 0);
        });
        const lines: string[] = [];
        const lineHeights: number[] = [];
        let lastY: number | null = null;
        for (const w of sorted) {
          const y = w.bbox?.y0 ?? 0;
          const lh = Math.max(6, ((w.bbox?.y1 ?? y) - y) || 10);
          if (lastY === null || Math.abs(y - lastY) > lh * 0.6) {
            lines.push(w.text); lineHeights.push(lh); lastY = y;
          } else {
            lines[lines.length - 1] += ` ${w.text}`;
            lineHeights[lineHeights.length - 1] = Math.max(lineHeights[lineHeights.length - 1], lh);
          }
        }
        // Absenderzeile im Fenster (kleine Schrift, eigene PLZ) verwerfen:
        // maßgeblich ist die PLZ-Zeile mit der größten Schrift; Zeilen darüber
        // nur behalten, wenn sie ähnlich groß sind (Name/Straße).
        const plzLineIdx = lines.map((l, i) => (/\b\d{5}\b/.test(l) ? i : -1)).filter((i) => i >= 0);
        let outLines = lines;
        if (plzLineIdx.length > 1) {
          const recipient = plzLineIdx.reduce((a, b) => (lineHeights[b] >= lineHeights[a] ? b : a));
          let start = recipient;
          while (start > 0 && recipient - start < 3 && lineHeights[start - 1] >= lineHeights[recipient] * 0.7) start -= 1;
          outLines = lines.slice(start);
        }
        text = outLines.join('\n');
        foundWords = inRect;
      } else if (engine === 'tesseract') {
        setOcrStatus('Tesseract.js lädt Sprachdaten deu+eng …');
        const Tesseract = await import('tesseract.js');
        const worker = await Tesseract.createWorker('deu+eng', 1, {
          logger: (m: { status?: string; progress?: number }) => {
            if (m.status) setOcrStatus(`${m.status} ${Math.round((m.progress ?? 0) * 100)} %`);
          },
        });
        try {
          const recognized = await worker.recognize(crop.blob);
          text = recognized.data.text ?? '';
          foundWords = (recognized.data.words ?? []).map((w: { text: string; confidence: number; bbox?: OcrWord['bbox'] }) => ({
            text: w.text, confidence: Math.round(w.confidence), bbox: w.bbox,
          }));
        } finally {
          await worker.terminate();
        }
      } else if (engine === 'tintenfuchs') {
        setOcrStatus('Tintenfuchs-Handschriftmodell wird geladen (lokal) …');
        const { recognizeTintenfuchs } = await import('./tintenfuchs');
        text = await recognizeTintenfuchs(crop.blob, setOcrStatus);
      } else {
        setOcrStatus('TrOCR-Handschriftmodell lädt, erster Lauf kann dauern …');
        const transformers = await import('@huggingface/transformers');
        const recognizer = await transformers.pipeline('image-to-text', 'Xenova/trocr-base-handwritten');
        const output = await recognizer(crop.dataUrl) as Array<{ generated_text?: string }> | { generated_text?: string };
        text = Array.isArray(output) ? (output[0]?.generated_text ?? '') : (output.generated_text ?? '');
      }
      const clean = text.trim();
      setOcrWords(foundWords);
      setRawText(clean);
      setTestOpts({});
      setOcrStatus(clean ? 'OCR fertig. Rohtext prüfen, dann Parser-Ergebnis korrigieren.' : 'OCR hat keinen Text gefunden. Näher fotografieren, Lage ändern oder andere Engine versuchen.');
      if (clean) analyzeText(clean);
    } catch (e) {
      setEngineMsg(`OCR fehlgeschlagen: ${e instanceof Error ? e.message : String(e)} Internet für Modelldaten prüfen oder Text manuell eintragen.`);
    } finally {
      setOcrBusy(false);
    }
  };

  const toggleTag = (t: string) =>
    setTags((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]));

  const saveCase = async () => {
    if (!rawText.trim() && !corrected.strasse && !corrected.plz) {
      setSaveMsg({ ok: false, text: 'Nichts zu speichern: erst Adresstext erfassen oder Korrektur ausfüllen.' });
      return;
    }
    if (rawText.length > 6000) {
      setSaveMsg({ ok: false, text: 'OCR-Text zu lang zum Speichern (max. 6000 Zeichen). Bitte kürzen.' });
      return;
    }
    setSaving(true);
    setSaveMsg(null);
    const value: Record<string, unknown> = {
      zeit: new Date().toISOString(),
      formatGeschaetzt: estimate.name,
      formatProzent: estimate.percent,
      formatBestaetigt: confirmedFormat,
      ausrichtung: derivedOrientation,
      fensterbrief: windowEnv,
      adressblockLage: position,
      engine,
      bildvorverarbeitung: preprocess,
      referenzModus: refMode,
      weissabgleich: whiteMode,
      a4Erkannt: Boolean(a4Quad),
      zuschnittModus: cropMode,
      zoneFixiert: lockZones,
      eigeneDrehung: manualRotate,
      manuellerAdressbereich: manualAddrRect,
      gefundenerEmpfaengerBereich: detectedRect,
      umschlagErkannt: Boolean(envelope),
      umschlagViereck: envelopeQuad,
      serie: seriesMode,
      ocrRohtext: rawText,
      wortKonfidenzen: ocrWords,
      parserStatus: result.overall,
      parserProzent: result.overallPercent,
      parserGrund: result.reason,
      fehlerklassen: result.errorClasses,
      parserFelder: result.fields.map((f) => ({
        feld: f.label, wert: f.value, prozent: f.percent, status: f.status, notiz: f.note,
      })),
      korrigiert: corrected,
      entscheidung: decision,
      stoerungen: tags,
      notiz: note,
      bildGespeichert: Boolean(photoThumb),
      bildDataUrl: photoThumb || undefined,
    };
    try {
      await createRecord('faelle', value, saveKey.current);
      saveKey.current = newKey();
      await reloadCases();

      // Lernender Alias: Roh-Schreibweise aus der Parser-Notiz vs. deine Korrektur
      let aliasNote = '';
      const streetField = result.fields.find((f) => f.key === 'strasse');
      const rawStreet = streetField?.note.match(/„([^“]+)“/)?.[1]?.trim();
      const fold = (s: string) => foldPhrase(s).join(' ');
      if (
        rawStreet && corrected.strasse && streetField
        && fold(rawStreet) !== fold(corrected.strasse)
        && fold(corrected.strasse) !== fold(streetField.value)
        && !aliases.some((a) => a.phrase.join(' ') === fold(rawStreet) && fold(a.target) === fold(corrected.strasse))
      ) {
        const list = loadAliasSuggestions();
        const hit = list.find(
          (s) => fold(s.raw) === fold(rawStreet) && fold(s.canonical) === fold(corrected.strasse),
        );
        if (hit) hit.count += 1;
        else list.push({ raw: rawStreet, canonical: corrected.strasse, plz: corrected.plz, count: 1 });
        storeAliasSuggestions(list);
        setAliasSuggestions(list);
        const now = list.find(
          (s) => fold(s.raw) === fold(rawStreet) && fold(s.canonical) === fold(corrected.strasse),
        );
        if (now && now.count >= 2 && !now.rejected) {
          aliasNote = ` Lern-Alias erkannt: „${rawStreet}“ → „${corrected.strasse}“ – Vorschlag im Verzeichnis prüfen.`;
        }
      }

      // Mini-Lernmodell: Zeichen-Verwechslungen aus DEINER Korrektur lernen
      // (nur beim Speichern – das ist das bestätigte Signal). Künftige
      // Vorschläge des Parsers werden damit besser gerankt, nie still ersetzt.
      {
        let lm = lernModell;
        // Empfänger-PLZ fürs Lernen: die PLZ-Zeile, deren Ort zu deiner
        // Korrektur passt (nicht blind die erste – das kann die Absender-PLZ sein).
        const plzMatches = [...rawText.matchAll(/\b\d{5}\b/g)];
        const ortErstesWort = foldToken(corrected.ort.split(/\s+/)[0] ?? '');
        const plzMatch = plzMatches.find((m) => {
          const danach = rawText.slice(m.index + m[0].length).trim().split(/\s+/)[0] ?? '';
          return ortErstesWort && damerau(foldToken(danach), ortErstesWort) <= 1;
        }) ?? plzMatches[plzMatches.length - 1];
        const plzTok = plzMatch?.[0];
        if (plzTok && corrected.plz && /^\d{5}$/.test(corrected.plz)) lm = lernenAusPaar(lm, plzTok, corrected.plz);
        const ortTok = plzMatch ? rawText.slice(plzMatch.index + plzTok!.length).trim().split(/\s+/)[0] : '';
        if (ortTok && corrected.ort) lm = lernenAusPaar(lm, ortTok, corrected.ort);
        if (rawStreet && corrected.strasse) lm = lernenAusPaar(lm, rawStreet, corrected.strasse);
        if (lm !== lernModell) { saveLernModell(lm); setLernModell(lm); }
      }

      if (seriesMode) {
        const nr = seriesCount + 1;
        setSeriesCount(nr);
        setRawText('');
        setCorrected(EMPTY_CORRECTED);
        setDecision('unklar');
        setNote('');
        setTags([]);
        setPhotoFile(null);
        setPhotoUrl('');
        setPhotoThumb('');
        setOcrWords([]);
        setTestOpts({});
        if (!lockZones) {
          // Ohne Fixierung: Verhältnis/Hoch-Quer/Maße/Format für den nächsten Brief neu schätzen.
          // Mit „Zone fixieren“ (gleiche Briefe) bleiben alle diese Einstellungen bestehen.
          setWidthMm('');
          setHeightMm('');
          setRatioPreset('');
          setFormatTouched(false);
          setManualAddrRect(null);
        }
        setEnvelope(null);
        setDetectedRect(null);
        setProcessedPreview('');
        setSaveMsg(null);
        setEngineMsg(null);
        setOcrStatus(`Serie: Brief #${nr} gespeichert. Jetzt den nächsten Brief fotografieren.${aliasNote}`);
        setTab('erfassen');
      } else {
        setSaveMsg({
          ok: true,
          text: `Fall gespeichert. Er steht jetzt unter „Gesammelte Fälle“.${aliasNote}`,
        });
      }
    } catch (e) {
      setSaveMsg({
        ok: false,
        text: `Nicht gespeichert: ${e instanceof Error ? e.message : String(e)} Eingaben bleiben stehen – erneut versuchen.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const deleteCase = async (rec: Rec) => {
    setBusy(true);
    try {
      await api("records.delete", { collection: 'faelle', id: rec.id });
      if (openCase?.id === rec.id) setOpenCase(null);
      await reloadCases();
    } catch (e) {
      setCasesError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  const deleteAll = async () => {
    setBusy(true);
    let deleted = 0;
    let error: string | null = null;
    try {
      for (const rec of cases) {
        await api("records.delete", { collection: 'faelle', id: rec.id });
        deleted += 1;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    try { await reloadCases(); } catch { /* Fehler unten anzeigen */ }
    setConfirmDeleteAll(false);
    setOpenCase(null);
    setCasesError(error ? `${deleted} gelöscht, Rest nicht: ${error}` : null);
    setBusy(false);
  };

  const filteredCases = cases.filter((c) => {
    const v = c.value as { parserStatus?: string };
    if (statusFilter !== 'alle' && v.parserStatus !== statusFilter) return false;
    if (!search.trim()) return true;
    return JSON.stringify(c.value).toLowerCase().includes(search.trim().toLowerCase());
  });

  const exportJson = () => {
    download('ocr-faelle.json', JSON.stringify(
      cases.map((c) => ({ id: c.id, ...c.value })), null, 2,
    ), 'application/json');
  };
  const exportCsv = () => {
    const head = ['id', 'zeit', 'formatGeschaetzt', 'formatProzent', 'formatBestaetigt', 'ausrichtung',
      'fensterbrief', 'adressblockLage', 'engine', 'ocrRohtext', 'parserStatus', 'parserProzent',
      'parserGrund', 'fehlerklassen', 'name', 'co', 'strasse', 'hausnr', 'zusatz', 'postfach',
      'plz', 'ort', 'land', 'entscheidung', 'stoerungen', 'notiz'];
    const rows = cases.map((c) => {
      const v = c.value as Record<string, unknown>;
      const k = (v.korrigiert ?? {}) as Record<string, unknown>;
      const vals: Record<string, unknown> = {
        ...v, id: c.id,
        fehlerklassen: Array.isArray(v.fehlerklassen) ? v.fehlerklassen.join('|') : '',
        stoerungen: Array.isArray(v.stoerungen) ? v.stoerungen.join('|') : '',
        name: k.name, co: k.co, strasse: k.strasse, hausnr: k.hausnr, zusatz: k.zusatz,
        postfach: k.postfach, plz: k.plz, ort: k.ort, land: k.land,
      };
      return head.map((h) => csvCell(vals[h])).join(';');
    });
    download('ocr-faelle.csv', [head.join(';'), ...rows].join('\n'), 'text/csv;charset=utf-8');
  };

  const importCsv = async () => {
    const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let invalid = 0;
    for (const line of lines) {
      const parts = line.split(';').map((p) => p.trim());
      if (parts.length < 4 || !parts[0]) { invalid += 1; continue; }
      let value: Record<string, unknown>;
      if (parts[1].toLowerCase().includes('alias')) {
        if (!parts[2] || !parts[3]) { invalid += 1; continue; }
        value = { kind: 'alias', plz: parts[0], alias: parts[2], canonical: parts[3] };
      } else {
        if (!parts[2]) { invalid += 1; continue; }
        value = {
          kind: 'strasse', plz: parts[0], ort: parts[1], strasse: parts[2],
          houses: parts[3] ? parts[3].split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) : [],
        };
      }
      const key = JSON.stringify(value);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(value);
    }
    if (rows.length === 0) {
      setImportResult(`Keine gültige Zeile gefunden (${invalid} ungültig). Format prüfen.`);
      return;
    }
    const keys = rows.map(() => newKey());
    setBusy(true);
    let saved = 0;
    let error: string | null = null;
    try {
      for (let i = 0; i < rows.length; i++) {
        await createRecord('verzeichnis', rows[i], keys[i]);
        saved += 1;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    let reloadError: string | null = null;
    try { await reloadDirectory(); }
    catch (e) { reloadError = e instanceof Error ? e.message : String(e); }
    setImportResult(
      `${saved} Zeilen importiert, ${rows.length - saved} nicht importiert`
      + (invalid ? `, ${invalid} ungültige Zeilen übersprungen` : '')
      + (error ? `. Fehler: ${error}` : '.')
      + (reloadError ? ` Neuladen fehlgeschlagen: ${reloadError}` : ''),
    );
    if (!error) setCsvText('');
    setBusy(false);
  };

  const acceptAliasSuggestion = async (s: AliasSuggestion) => {
    try {
      await createRecord('verzeichnis', {
        kind: 'alias', plz: s.plz, alias: s.raw, canonical: s.canonical,
      }, newKey());
      await reloadDirectory();
    } catch { /* Vorschlag bleibt sichtbar, erneuter Versuch möglich */ }
    const list = loadAliasSuggestions().filter(
      (x) => !(x.raw === s.raw && x.canonical === s.canonical && x.plz === s.plz),
    );
    storeAliasSuggestions(list);
    setAliasSuggestions(list);
  };

  const rejectAliasSuggestion = (s: AliasSuggestion) => {
    const list = loadAliasSuggestions().map(
      (x) => (x.raw === s.raw && x.canonical === s.canonical && x.plz === s.plz ? { ...x, rejected: true } : x),
    );
    storeAliasSuggestions(list);
    setAliasSuggestions(list);
  };

  // Gelerntes exportieren/importieren (Sicherung, zweites Gerät, Auswertung)
  const exportLernJson = () => {
    download('gelerntes-ocr-lernen.json', JSON.stringify({
      exportiertAm: new Date().toISOString(), version: 1, lernModell, aliasVorschlaege: aliasSuggestions,
    }, null, 2), 'application/json');
    setLernMsg('JSON-Export heruntergeladen (Lernmodell + Alias-Vorschläge).');
  };
  const exportLernCsv = () => {
    download('zeichen-verwechslungen.csv', modellAlsCsv(lernModell), 'text/csv');
    setLernMsg('CSV-Export heruntergeladen (falsch;richtig;anzahl).');
  };
  const importLernFile = async (file: File | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      let merged = lernModell;
      let aliasN = 0;
      if (file.name.toLowerCase().endsWith('.csv')) {
        merged = mergeLernModell(lernModell, modellAusCsv(text));
      } else {
        const parsed = parseLernExport(text);
        if (parsed.modell) merged = mergeLernModell(lernModell, parsed.modell);
        if (parsed.aliasVorschlaege && parsed.aliasVorschlaege.length > 0) {
          const kk = (s: { raw: string; canonical: string }) => `${s.raw.toLowerCase()}|${s.canonical.toLowerCase()}`;
          const list = loadAliasSuggestions();
          for (const inc of parsed.aliasVorschlaege) {
            const hit = list.find((x) => kk(x) === kk(inc));
            if (hit) hit.count += inc.count; else list.push({ ...inc });
            aliasN += 1;
          }
          storeAliasSuggestions(list);
          setAliasSuggestions(list);
        }
      }
      saveLernModell(merged);
      setLernModell(merged);
      setLernMsg(`Importiert: ${merged.gesamt} gelernte Ersetzungen gesamt${aliasN ? `, ${aliasN} Alias-Vorschläge zusammengeführt` : ''}.`);
    } catch (e) {
      setLernMsg(`Import fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onWhiteCalFile = async (file: File | null) => {
    if (!file) return;
    setWhiteMsg('Kalibrierung wird aus dem Weißbild berechnet …');
    try {
      const img = await loadHtmlImage(file);
      const cal = captureWhiteCalibration(img);
      saveWhiteCalibration(cal);
      setWhiteCal(cal);
      setWhiteMode('kalibriert');
      setWhiteMsg(
        `Weiß-Kalibrierung gespeichert (${new Date(cal.createdAt).toLocaleString('de-DE')}). ` +
        'Sie wird jetzt bei jedem Bild angewendet – über „Weißabgleich“ jederzeit abschaltbar.',
      );
    } catch (e) {
      setWhiteMsg(`Kalibrierung nicht gespeichert: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onClearWhiteCal = () => {
    clearWhiteCalibration();
    setWhiteCal(null);
    if (whiteMode === 'kalibriert') setWhiteMode('auto');
    setWhiteMsg('Gespeicherte Weiß-Kalibrierung gelöscht. „Automatisch pro Bild“ bleibt verfügbar.');
  };

  // Eckpunkt einer Kontur per Ziehen verschieben (Koordinaten in Bild-Bruchteilen)
  const startDrag = (kind: 'a4' | 'brief' | 'adresse' | 'exclude', idx: number) =>
    (e: React.PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const move = (ev: PointerEvent) => {
        const el = photoWrapRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
        const y = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
        if (kind === 'a4') {
          setA4Quad((prev) => {
            if (!prev) return prev;
            const n = [...prev] as unknown as QuadFrac;
            (n as unknown as { x: number; y: number }[])[idx] = { x, y };
            return n;
          });
        } else if (kind === 'brief') {
          // Umschlag hängt an seiner Vierpunkt-Kontur (auto oder von Hand)
          setEnvelopeQuad((prev) => {
            if (!prev) return prev;
            const n = [...prev] as unknown as QuadFrac;
            (n as unknown as { x: number; y: number }[])[idx] = { x, y };
            return n;
          });
          setEnvelope((prev) => (prev ? withRectCorner(prev, idx, x, y) : prev));
        } else if (kind === 'adresse') {
          setManualAddrRect((prev) => (prev ? withRectCorner(prev, idx, x, y) : prev));
        } else {
          // Ausschluss-Fenster (rot) per Ecke ziehen
          setExcludeRect((prev) => (prev ? withRectCorner(prev, idx, x, y) : prev));
        }
      };
      const up = () => window.removeEventListener('pointermove', move);
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up, { once: true });
    };
  // Live-Vorschau des verarbeiteten OCR-Bildes bei jeder Schalter-Änderung aktualisieren
  const refreshProcessedPreview = async () => {
    if (!photoFile) return;
    try {
      const previewRotate = manualAddrRect
        ? manualRotate
        : (manualRotate + (cropMode === 'vollauto' && detectedRect ? locatedRotationSaved : 0)) % 360;
      const c = await makeCrop(photoFile, position, {
        mode: preprocess,
        envelope,
        a4: refMode === 'a4',
        a4Quad,
        whiteCal: activeWhiteCal,
        autoWhite: activeAutoWhite,
        directRect: manualAddrRect
          ?? (cropMode === 'vollauto' && detectedRect ? detectedRect : null),
        // detectedRect/manualAddrRect sind Originalfoto-Koordinaten
        directRectSpace: 'original',
        autoText: cropMode === 'vollauto' && !manualAddrRect && !detectedRect,
        envelopeQuad,
        rotateDeg: previewRotate,
      });
      setProcessedPreview(c.dataUrl);
    } catch { /* Vorschau bleibt, OCR meldet Fehler später */ }
  };

  useEffect(() => {
    if (!photoFile) return;
    const t = window.setTimeout(() => { void refreshProcessedPreview(); }, 500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoFile, preprocess, cropMode, refMode, whiteMode, manualRotate, position, envelope, envelopeQuad, a4Quad, manualAddrRect, detectedRect, locatedRotationSaved]);

  const onOsmFile = async (file: File | null) => {
    if (!file) return;
    setOsmStatus(`Adressdatei „${file.name}“ wird eingelesen …`);
    try {
      const { entries, persisted } = await loadManualFile(file);
      osmLoadedRef.current.add('manual');
      const neu = [...new Set(entries.map((e) => e.plz.slice(0, 3)))].filter((p) => !osmLoadedRef.current.has(p));
      neu.forEach((p) => osmLoadedRef.current.add(p));
      setOsmEntries((prev) => [...prev, ...entries]);
      setOsmStatus(
        `Adressdatei eingelesen: ${entries.length} Straßenabschnitte` +
        (neu.length > 0 ? ` – Neu in der Adressdatenbank: ${neu.join(', ')}` : '') +
        (persisted ? ' (lokal gespeichert, offline verfügbar).' : ' (nur für diese Sitzung im RAM).'),
      );
    } catch (e) {
      setOsmStatus(`Adressdatei nicht eingelesen: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const stats = useMemo(() => {
    const byStatus: Record<string, number> = {};
    const byDecision: Record<string, number> = {};
    const byEngine: Record<string, number> = {};
    const errors = new Map<string, number>();
    for (const rec of cases) {
      const v = rec.value as {
        parserStatus?: string; entscheidung?: string; engine?: string; fehlerklassen?: string[];
      };
      const st = String(v.parserStatus ?? '—');
      byStatus[st] = (byStatus[st] ?? 0) + 1;
      const de = String(v.entscheidung ?? '—');
      byDecision[de] = (byDecision[de] ?? 0) + 1;
      const en = String(v.engine ?? '—');
      byEngine[en] = (byEngine[en] ?? 0) + 1;
      for (const e of v.fehlerklassen ?? []) errors.set(e, (errors.get(e) ?? 0) + 1);
    }
    return {
      total: cases.length,
      byStatus, byDecision, byEngine,
      topErrors: [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    };
  }, [cases]);

  const words = rawText.split(/\s+/).filter(Boolean);
  const knownWords = useMemo(() => {
    const s = new Set<string>();
    for (const e of directory) {
      foldPhrase(e.strasse).forEach((t) => s.add(t));
      s.add(foldToken(e.ort)); s.add(e.plz);
    }
    aliases.forEach((a) => a.phrase.forEach((t) => s.add(t)));
    return s;
  }, [directory, aliases]);

  const st = STATUS_STYLE[result.overall];
  const StatusIcon = st.icon;
  const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'erfassen', label: 'Erfassen', icon: <Camera size={17} aria-hidden /> },
    { id: 'ergebnis', label: 'Ergebnis/Korrektur', icon: <PenLine size={17} aria-hidden /> },
    { id: 'faelle', label: `Fälle (${cases.length})`, icon: <ClipboardList size={17} aria-hidden /> },
    { id: 'tests', label: 'Testbeispiele', icon: <FlaskConical size={17} aria-hidden /> },
  ];
  const h1 = tab === 'erfassen' ? 'Brief erfassen'
    : tab === 'ergebnis' ? 'Ergebnis und Korrektur'
    : tab === 'faelle' ? 'Gesammelte Fälle' : 'Testbeispiele und Verzeichnis';

  // Nur anzeigen, was wirklich erkannt/gesetzt wurde – kein geratenes Rechteck.
  const overlayAddrRect: RectFrac | null = manualAddrRect ?? detectedRect
    ?? (cropMode === 'fest' && refMode !== 'a4' ? effectiveCropFractions(position, envelope) : null);

  const renderHandles = (kind: 'a4' | 'brief' | 'adresse' | 'exclude', corners: { x: number; y: number }[]) =>
    corners.map((p, i) => (
      <button
        key={`${kind}-${i}`}
        type="button"
        aria-label={`Eckpunkt ${i + 1} ziehen`}
        onPointerDown={startDrag(kind, i)}
        className="absolute z-30 h-9 w-9 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full border-[3px] bg-white shadow-md"
        style={{
          left: `${p.x * 100}%`,
          top: `${p.y * 100}%`,
          borderColor: kind === 'a4' ? 'var(--blue)' : kind === 'brief' ? 'var(--green)' : '#ea580c',
        }}
      />
    ));

  return (
    <div
      data-safe-area-inset-root
      className="min-h-screen overflow-x-clip"
      style={{ boxSizing: 'border-box', paddingTop: 'var(--safe-area-inset-top)', background: 'var(--bg)' }}
    >
      <header
        data-safe-area-sticky-top
        className="sticky z-40 text-white shadow-md"
        style={{ top: 'var(--safe-area-inset-top)', background: 'linear-gradient(90deg, var(--blue-deep), var(--blue))' }}
      >
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
          <span className="flex items-center gap-2 text-[15px] font-extrabold tracking-tight">
            <ScanLine size={20} aria-hidden /> OCR Videocodierung Erfassung
          </span>
          <span className="ml-auto rounded-full bg-white/15 px-2 py-1 text-[11px] font-semibold">
            Version {APP_VERSION}
          </span>
        </div>
        <nav className="mx-auto flex max-w-5xl gap-1 px-2 pb-2" aria-label="Bereiche">
          {TABS.map((t) => (
            <button
              key={t.id} type="button" onClick={() => setTab(t.id)} aria-pressed={tab === t.id}
              className="flex min-h-[52px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[12px] font-bold leading-tight transition-colors sm:flex-row sm:gap-1.5 sm:text-[14px]"
              style={tab === t.id
                ? { background: '#fff', color: 'var(--blue-deep)' }
                : { background: 'rgba(255,255,255,.14)', color: '#fff' }}
            >
              {t.icon}<span className="[overflow-wrap:anywhere]">{t.label}</span>
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-5xl px-3 pb-12 pt-4 sm:px-4">
        <h1 className="text-[clamp(24px,6vw,34px)] font-extrabold leading-tight tracking-tight" style={{ color: 'var(--blue-deep)' }}>
          {h1}
        </h1>

        {tab === 'erfassen' && (
          <div className="mt-3 space-y-4">
            <section className="rounded-2xl border p-4" style={{ background: 'var(--amber-bg)', borderColor: 'var(--amber-solid)' }} aria-label="Kamera und OCR-Status">
              <SectionTitle icon={<Camera size={20} aria-hidden />}>Foto aufnehmen &amp; Adresse lesen</SectionTitle>
              <p className="mt-2 text-[15px] leading-snug">
                <strong>1</strong> Brief fotografieren &nbsp;→&nbsp; <strong>2</strong> „Adresse lesen“ &nbsp;→&nbsp; <strong>3</strong> Ergebnis prüfen.
                Die App sucht das Adressfenster selbst – auch wenn der Brief hochkant liegt.
                Blau = A4-Blatt (Referenz), Grün = Briefumschlag &amp; Adresse.
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className="flex min-h-[56px] cursor-pointer items-center justify-center gap-2 rounded-2xl px-4 text-center text-[16px] font-extrabold text-white shadow-md" style={{ background: 'linear-gradient(90deg, var(--blue-dark), var(--blue))' }}>
                  <Camera size={20} aria-hidden /> Brief fotografieren
                  <input className="sr-only" type="file" accept="image/*" capture="environment" onChange={(e) => void onPhoto(e.target.files?.[0] ?? null)} />
                </label>
                <label className="flex min-h-[56px] cursor-pointer items-center justify-center gap-2 rounded-2xl border px-4 text-center text-[16px] font-extrabold" style={{ borderColor: 'var(--blue)', color: 'var(--blue-dark)', background: '#fff' }}>
                  <FileText size={20} aria-hidden /> Foto wählen
                  <input className="sr-only" type="file" accept="image/*" onChange={(e) => void onPhoto(e.target.files?.[0] ?? null)} />
                </label>
              </div>
              {photoUrl && (
                <div
                  ref={photoWrapRef}
                  className="relative mt-3 overflow-hidden rounded-2xl border bg-white"
                  style={{
                    borderColor: 'var(--line)',
                    aspectRatio: photoSize ? `${photoSize.w}/${photoSize.h}` : undefined,
                    minHeight: photoSize ? undefined : 220,
                  }}
                >
                  <img src={photoUrl} alt="Fotografierter Brief" className="absolute inset-0 h-full w-full object-cover" />
                  {refMode === 'a4' && a4Quad && (
                    <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                      <polygon
                        points={a4Quad.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                        fill="rgba(0,75,155,.10)" stroke="var(--blue)" strokeWidth="3" vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                  )}
                                    {envelopeQuad && (
                    <>
                      <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <polygon
                          points={envelopeQuad.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                          fill="rgba(10,125,66,.07)" stroke="var(--green)" strokeWidth="3" vectorEffect="non-scaling-stroke"
                        />
                      </svg>
                      <span className="pointer-events-none absolute rounded bg-white/90 px-1.5 py-0.5 text-[11px] font-extrabold" style={{ left: `${envelopeQuad[0].x * 100}%`, top: `${envelopeQuad[0].y * 100}%`, color: 'var(--green)' }}>
                        Briefumschlag{editMode === 'brief' ? ' – Ecken ziehen' : ''}
                      </span>
                    </>
                  )}
                  {!envelopeQuad && envelope && editMode === 'brief' && (
                    <div className="pointer-events-none absolute border-4 border-dashed" style={{
                      left: `${envelope.x * 100}%`, top: `${envelope.y * 100}%`,
                      width: `${envelope.w * 100}%`, height: `${envelope.h * 100}%`,
                      borderColor: 'var(--green)',
                    }}>
                      <span className="absolute bottom-1 right-1 rounded bg-white/90 px-1.5 py-0.5 text-[11px] font-extrabold" style={{ color: 'var(--green)' }}>Briefumschlag – Ecken ziehen</span>
                    </div>
                  )}
                  {overlayAddrRect && (
                    <div className="pointer-events-none absolute border-4" style={{
                      left: `${overlayAddrRect.x * 100}%`, top: `${overlayAddrRect.y * 100}%`,
                      width: `${overlayAddrRect.w * 100}%`, height: `${overlayAddrRect.h * 100}%`,
                      borderColor: manualAddrRect ? '#ea580c' : 'var(--green)', background: 'rgba(10,125,66,.08)',
                    }}>
                      <span className="absolute left-1 top-1 rounded bg-white/90 px-1.5 py-0.5 text-[11px] font-extrabold" style={{ color: manualAddrRect ? '#ea580c' : 'var(--green)' }}>
                        {manualAddrRect ? 'Adresse (manuell gesetzt)' : detectedRect ? 'Adresse – wird gelesen' : 'Fester Lesebereich'}
                      </span>
                    </div>
                  )}
                  {excludeRect && (
                    <div className="pointer-events-none absolute border-4 border-dashed" style={{
                      left: `${excludeRect.x * 100}%`, top: `${excludeRect.y * 100}%`,
                      width: `${excludeRect.w * 100}%`, height: `${excludeRect.h * 100}%`,
                      borderColor: '#ea580c', background: 'rgba(234,88,12,.12)',
                    }}>
                      <span className="absolute left-1 top-1 rounded bg-white/90 px-1.5 py-0.5 text-[11px] font-extrabold" style={{ color: '#ea580c' }}>
                        Ausschluss (rot){editMode === 'adresse' ? ' – Ecken ziehen' : ''}
                      </span>
                    </div>
                  )}
                  {editMode === 'a4' && a4Quad && renderHandles('a4', a4Quad)}
                  {editMode === 'brief' && (envelopeQuad ?? (envelope ? rectCorners(envelope) : null)) && renderHandles('brief', envelopeQuad ?? rectCorners(envelope as RectFrac))}
                  {editMode === 'adresse' && manualAddrRect && renderHandles('adresse', rectCorners(manualAddrRect))}
                  {editMode === 'adresse' && excludeRect && renderHandles('exclude', rectCorners(excludeRect))}
                </div>
              )}
              {processedPreview && (
                <div className="mt-2">
                  <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                    Vorschau: so wird gelesen (Drehung/Vorverarbeitung/Abgleich angewendet)
                  </p>
                  <img src={processedPreview} alt="Verarbeitetes OCR-Bild (Vorschau)"
                    className="mt-1 max-h-[300px] w-full rounded-xl border bg-white object-contain" style={{ borderColor: 'var(--line)' }} />
                </div>
              )}
              {ocrStatus && <p className="mt-2 rounded-xl bg-white/80 p-3 text-[14px] font-semibold" role="status">{ocrStatus}</p>}
              {ocrWords.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5" aria-label="OCR-Wörter mit Konfidenz">
                  {ocrWords.map((w, i) => (
                    <span key={`${w.text}-${i}`} className="rounded-lg px-2 py-1 text-[13px] font-bold" style={{
                      background: w.confidence >= 75 ? 'var(--green-bg)' : w.confidence >= 45 ? 'var(--amber-bg)' : 'var(--red-bg)',
                      color: w.confidence >= 75 ? 'var(--green)' : w.confidence >= 45 ? 'var(--amber)' : 'var(--red)',
                    }}>{w.text} {w.confidence}%</span>
                  ))}
                </div>
              )}
              <button
                type="button" disabled={ocrBusy || !photoFile} onClick={() => void tryEngine()}
                className="mt-3 flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl text-[16px] font-extrabold text-white shadow-md disabled:opacity-50"
                style={{ background: 'linear-gradient(90deg, var(--blue-dark), var(--blue))' }}
              >
                <ScanLine size={20} aria-hidden />
                {ocrBusy ? 'OCR läuft …' : engine === 'manuell' ? 'Text analysieren' : 'Adresse automatisch lesen'}
              </button>
              <details className="mt-3 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'rgba(255,255,255,.6)' }}>
                <summary className="cursor-pointer text-[14px] font-extrabold" style={{ color: 'var(--blue-deep)' }}>
                  Erweiterte Einstellungen (Engine, Drehung, Kanten, A4-Referenz, Weißabgleich, Trefferregel)
                </summary>
              <div className="mt-3">
                <Chips
                  label="OCR-Engine"
                  value={engine}
                  onChange={(v) => { setEngine(v as typeof engine); setEngineMsg(null); }}
                  options={[
                    { v: 'manuell', label: 'Manuell / eingefügt' },
                    { v: 'tesseract', label: 'Tesseract deu+eng' },
                    { v: 'trocr', label: 'TrOCR Handschrift (experimentell)' },
                    { v: 'tintenfuchs', label: 'Tintenfuchs Handschrift (lokal, experimentell)' },
                  ]}
                />
              </div>
              <div className="mt-3">
                <Chips
                  label="Bildvorverarbeitung vor OCR"
                  value={preprocess}
                  onChange={(v) => setPreprocess(v as PreprocessMode)}
                  options={[
                    { v: 'original', label: 'Original' },
                    { v: 'grau', label: 'Graustufen' },
                    { v: 'kontrast', label: 'Kontrast' },
                    { v: 'binar', label: 'Schwarz-Weiß adaptiv (Standard)' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  Empfehlung: Druckschrift → Kontrast oder Schwarz-Weiß; Handschrift/TrOCR/Tintenfuchs → Graustufen oder Original.
                </p>
              </div>
              <div className="mt-3">
                <Chips
                  label="Zuschnitt"
                  value={cropMode}
                  onChange={(v) => { setCropMode(v as 'fest' | 'vollauto'); setEnvelope(null); setEnvelopeQuad(null); setDetectedRect(null); }}
                  options={[
                    { v: 'vollauto', label: 'Automatisch: Adressfenster suchen (Standard)' },
                    { v: 'fest', label: 'Fest nach Lage (unten)' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  {cropMode === 'vollauto'
                    ? 'Automatisch sucht den Textblock des Adressfensters im Foto (auch hochkant), probiert die Drehungen und liest nur diesen Bereich. Ecken von A4 und Umschlag lassen sich unten per Ziehen korrigieren.'
                    : 'Fest schneidet einen festen Bereich nach der Lage-Auswahl unten zu – nur sinnvoll, wenn das Adressfenster immer gleich liegt.'}
                </p>
              </div>
              <div className="mt-3">
                <Chips
                  label="Eigene Drehung (wird auf das OCR-Bild angewandt)"
                  value={String(manualRotate)}
                  onChange={(v) => setManualRotate(Number(v))}
                  options={[
                    { v: '0', label: '0° wie fotografiert' },
                    { v: '90', label: '90°' },
                    { v: '180', label: '180°' },
                    { v: '270', label: '270°' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  Dreht das verarbeitete Bild sichtbar in der Vorschau unten. In der Vollautomatik
                  kommt sie zur automatisch gefundenen Drehung dazu.
                </p>
              </div>
              <div className="mt-3">
                <Chips
                  label="Kanten von Hand korrigieren (Ecken im Foto ziehen)"
                  value={editMode}
                  onChange={(v) => setEditMode(v as 'aus' | 'a4' | 'brief' | 'adresse')}
                  options={[
                    { v: 'aus', label: 'Aus (nur anzeigen)' },
                    { v: 'a4', label: 'DIN A4' },
                    { v: 'brief', label: 'Umschlag (Brief)' },
                    { v: 'adresse', label: 'Adresse markieren' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  {editMode === 'aus'
                    ? 'Erkannte Kanten: blau = DIN A4 (Referenz zum Entzerren/Messen), grün = Briefumschlag darauf, Adresse = grün/orange umrandet. Zum Korrigieren Kontur wählen und Ecken im Foto ziehen – die Kontur hängt dann an deinen Punkten und wird für Vorschau, Messung und OCR benutzt.'
                    : 'Zieh die Eckpunkte der gewählten Kontur im Foto an die richtige Stelle. A4-Ecken neu ziehen entzerrt das Bild sofort neu; die Umschlag-Kontur bleibt an deinen Punkten hängen (wird nicht mehr automatisch überschrieben).'}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {editMode === 'a4' && !a4Quad && (
                    <button type="button"
                      onClick={() => { setRefMode('a4'); setA4Quad([{ x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 }, { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }]); }}
                      className="min-h-[48px] rounded-xl border px-3 text-[13px] font-extrabold" style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                      A4-Viereck setzen
                    </button>
                  )}
                  {editMode === 'brief' && !envelopeQuad && !envelope && (
                    <button type="button"
                      onClick={() => {
                        setEnvelopeQuad([{ x: 0.15, y: 0.15 }, { x: 0.85, y: 0.15 }, { x: 0.85, y: 0.85 }, { x: 0.15, y: 0.85 }]);
                        setEnvelope({ x: 0.15, y: 0.15, w: 0.7, h: 0.7 });
                      }}
                      className="min-h-[48px] rounded-xl border px-3 text-[13px] font-extrabold" style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                      Umschlag-Kontur setzen
                    </button>
                  )}
                  {editMode === 'adresse' && !manualAddrRect && (
                    <>
                      <button type="button"
                        onClick={() => setManualAddrRect(effectiveCropFractions(position, envelope))}
                        className="min-h-[48px] rounded-xl border px-3 text-[13px] font-extrabold" style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                        Adressbereich hier setzen
                      </button>
                      {detectedRect && (
                        <button type="button"
                          onClick={() => setManualAddrRect(detectedRect)}
                          className="min-h-[48px] rounded-xl border px-3 text-[13px] font-extrabold" style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                          Erkanntes (grünes) Fenster übernehmen und bearbeiten
                        </button>
                      )}
                    </>
                  )}
                  {manualAddrRect && (
                    <button type="button" onClick={() => setManualAddrRect(null)}
                      className="min-h-[48px] rounded-xl border px-3 text-[13px] font-extrabold" style={{ borderColor: 'var(--line)', color: 'var(--red)' }}>
                      Manuellen Adressbereich löschen
                    </button>
                  )}
                  <div className="mt-2">
                    <button type="button"
                      onClick={() => setExcludeRect(effectiveCropFractions(position, envelope))}
                      className="min-h-[44px] rounded-xl border px-3 text-[12px] font-extrabold" style={{ borderColor: '#ea580c', color: '#ea580c' }}>
                      {excludeRect ? 'Rotes Ausschluss-Fenster neu setzen' : 'Rotes Ausschluss-Fenster setzen (z. B. Absender)'}
                    </button>
                    {excludeRect && (
                      <button type="button" onClick={() => setExcludeRect(null)}
                        className="min-h-[44px] rounded-xl border px-3 text-[12px] font-extrabold" style={{ borderColor: '#ea580c', color: '#ea580c' }}>
                        Rotes Fenster löschen
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <div className="mt-3">
                <Chips
                  label="Referenzebene (Kalibrierung Geometrie)"
                  value={refMode}
                  onChange={(v) => { setRefMode(v as 'keine' | 'a4'); setA4Quad(null); }}
                  options={[
                    { v: 'keine', label: 'Keine (wie bisher)' },
                    { v: 'a4', label: 'DIN A4 unter dem Brief' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  DIN A4: Brief flach auf ein weißes A4-Blatt legen, alle 4 Blattecken im Foto sichtbar.
                  Die App entzerrt die Perspektive auf die Blattebene (210×297 mm) und misst den Umschlag in mm
                  (Format wird Messung statt Schätzung). Ohne sichere Eckenerkennung wird normal weitergearbeitet.
                </p>
              </div>
              <div className="mt-3 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}>
                <Chips
                  label="Weißabgleich / Flatfield (bei jedem Bild, abschaltbar)"
                  value={whiteMode}
                  onChange={(v) => setWhiteMode(v as 'aus' | 'auto' | 'kalibriert')}
                  options={[
                    { v: 'aus', label: 'Aus' },
                    { v: 'auto', label: 'Automatisch pro Bild' },
                    { v: 'kalibriert', label: 'Kalibriert (Weißblatt)' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  {whiteMode === 'aus'
                    ? 'Kein Weißabgleich – Bilder werden unverändert (außer der gewählten Vorverarbeitung) gelesen.'
                    : whiteMode === 'auto'
                      ? 'Bei jedem Bild wird der Weißpunkt aus den hellsten Bereichen neu geschätzt. Kein Blatt nötig.'
                      : whiteCal
                        ? `Gespeicherte Kalibrierung vom ${new Date(whiteCal.createdAt).toLocaleString('de-DE')} wird bei jedem Bild angewendet (Weißabgleich + Vignettierung).`
                        : 'Noch keine Kalibrierung gespeichert – bitte unten ein Weißbild aufnehmen oder „Automatisch pro Bild“ wählen.'}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <label className="flex min-h-[48px] cursor-pointer items-center justify-center gap-2 rounded-xl border px-3 text-[13px] font-extrabold"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                    <FileText size={16} aria-hidden /> Weißes Blatt fotografieren (Kalibrierung)
                    <input type="file" accept="image/*" capture="environment" className="sr-only"
                      onChange={(e) => { void onWhiteCalFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
                  </label>
                  {whiteCal && (
                    <button type="button" onClick={onClearWhiteCal}
                      className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-[13px] font-extrabold"
                      style={{ borderColor: 'var(--line)', color: 'var(--red)' }}>
                      <Trash2 size={15} aria-hidden /> Kalibrierung löschen
                    </button>
                  )}
                </div>
                {whiteMsg && (
                  <p className="mt-2 text-[12px] font-semibold leading-snug" role="status">{whiteMsg}</p>
                )}
              </div>
              <div className="mt-3">
                <Chips
                  label="Trefferregel (Verzeichnis als Referenz)"
                  value={dbMatchMode}
                  onChange={(v) => setDbMatchMode(v as DbMatchMode)}
                  options={[
                    { v: 'sicher', label: 'sicher – nur volle Treffer (Gesamt ≥ 100 %)' },
                    { v: 'wahrscheinlich', label: 'wahrscheinlich – ab 80 % Gesamt' },
                    { v: 'schwächer', label: 'schwächer – ab 0 % Gesamt' },
                    { v: 'none', label: 'keine – nie automatisch' },
                  ]}
                />
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  Der Verzeichnis-Abgleich ist die Referenz. Ist PLZ, Ort und Straße im Verzeichnis
                  und erreicht das Gesamt der Kernfelder genug den gewählten Schwellen,
                  gilt der Brief als Treffer – korrigiert wird trotzdem nie automatisch.
                </p>
              </div>
              </details>
              {engineMsg && (
                <p className="fade-up mt-3 flex items-start gap-2 rounded-xl bg-white/80 p-3 text-[14px] font-semibold leading-snug" role="alert">
                  <AlertTriangle size={18} className="mt-px shrink-0" style={{ color: 'var(--red)' }} aria-hidden />
                  {engineMsg}
                </p>
              )}
            </section>

            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Briefformat">
              <SectionTitle icon={<Mail size={20} aria-hidden />}>Briefformat erkennen</SectionTitle>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <TextField label="Breite mm (gemessen)" value={widthMm} onChange={setWidthMm} placeholder="z. B. 220" mono />
                <TextField label="Höhe mm (gemessen)" value={heightMm} onChange={setHeightMm} placeholder="z. B. 110" mono />
              </div>
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Oder Seitenverhältnis schätzen
              </p>
              <div className="mt-1.5">
                <Chips
                  label="Seitenverhältnis"
                  value={ratioPreset}
                  onChange={setRatioPreset}
                  options={[
                    { v: '', label: 'weiß nicht' },
                    { v: '2', label: 'ca. 2:1 lang' },
                    { v: '1.42', label: 'ca. 1,4:1' },
                    { v: '1', label: 'ca. 1:1' },
                  ]}
                />
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>Ausrichtung</p>
                  <div className="mt-1.5">
                    <Chips label="Ausrichtung" value={derivedOrientation} onChange={setOrientation}
                      options={[{ v: 'quer', label: 'Quer' }, { v: 'hoch', label: 'Hoch' }, { v: 'quadratisch', label: 'Quadratisch' }]} />
                  </div>
                </div>
                <div>
                  <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>Fensterbrief?</p>
                  <div className="mt-1.5">
                    <Chips label="Fensterbrief" value={windowEnv} onChange={setWindowEnv}
                      options={[{ v: 'ja', label: 'Ja' }, { v: 'nein', label: 'Nein' }, { v: 'unsicher', label: 'Unsicher' }]} />
                  </div>
                </div>
              </div>
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Lage Empfängeradresse <span style={{ color: 'var(--green)' }}>(grün = Lesebereich)</span>
              </p>
              <div className="mt-1.5">
                <Chips label="Lage Empfängeradresse" value={position} onChange={setPosition}
                  options={[
                    { v: 'unten-rechts', label: 'Unten rechts' },
                    { v: 'mitte-rechts', label: 'Mitte rechts / Fenster' },
                    { v: 'unten-links', label: 'Unten links' },
                    { v: 'mitte', label: 'Mitte' },
                  ]} />
              </div>
              <p className="mt-2 text-[13px]" style={{ color: 'var(--muted)' }}>
                <span className="font-bold" style={{ color: 'var(--red)' }}>Rot = Störbereich:</span>{' '}
                Absender oben links, Stempel, Briefmarke, Barcode – unten als Störungs-Tags markieren.
              </p>
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Zone fixieren (gleiche Briefe in Serie)
              </p>
              <div className="mt-1.5">
                <Chips label="Zone fixieren" value={lockZones ? 'an' : 'aus'}
                  onChange={(v) => setLockZones(v === 'an')}
                  options={[
                    { v: 'aus', label: 'Aus – pro Foto neu schätzen' },
                    { v: 'an', label: 'An – alles bleibt gleich' },
                  ]} />
              </div>
              <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                {lockZones
                  ? 'Fixiert: Seitenverhältnis, Hoch/Quer, Maße (mm), Lage, Fensterbrief und bestätigtes Format bleiben für die nächsten Briefe unverändert – ideal bei vielen gleichen Briefen. Nur der Empfängerbereich wird pro Foto neu gesucht (Vollautomatik), falls gewählt.'
                  : 'Aus: Seitenverhältnis und Hoch/Quer werden bei jedem Foto automatisch neu aus dem Bild bestimmt; Lage und Fensterbrief stellst du pro Brief ein (bzw. Vollautomatik).'}
              </p>

              <div className="mt-3 rounded-xl p-3" style={{ background: 'var(--blue-soft)' }} role="status">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="text-[13px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>Geschätzt</span>
                  <span className="text-[28px] font-extrabold leading-none" style={{ color: 'var(--blue-deep)' }}>{estimate.name}</span>
                  <span className="font-mono2 text-[20px] font-bold" style={{ color: 'var(--blue-deep)' }}>{estimate.percent} %</span>
                  <span className="text-[13px] font-semibold" style={{ color: 'var(--muted)' }}>2. Kandidat: {estimate.second}</span>
                </div>
                <p className="mt-1.5 text-[13px] leading-snug">{estimate.basis}</p>
                <p className="mt-1 flex items-start gap-1.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  <Info size={14} className="mt-px shrink-0" aria-hidden />
                  Ein Foto allein kennt keine absolute Größe – ohne Maß ist das Format nur eine
                  Schätzung aus Verhältnis und Layout. Gespeichert wird das bestätigte Format.
                </p>
              </div>
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Bestätigtes Format (manuell korrigierbar)
              </p>
              <div className="mt-1.5">
                <Chips label="Bestätigtes Format" value={confirmedFormat}
                  onChange={(v) => { setConfirmedFormat(v); setFormatTouched(true); }}
                  options={FORMATS.map((f) => ({
                    v: f.name,
                    label: f.w ? `${f.name} ${f.w}×${f.h}` : f.name,
                  }))} />
              </div>
            </section>

            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="OCR-Rohtext">
              <SectionTitle icon={<FileText size={20} aria-hidden />}>OCR-Rohtext / abgetippte Adresse</SectionTitle>
              <label htmlFor="ocrtext" className="mt-2 block text-[13px] font-semibold" style={{ color: 'var(--muted)' }}>
                Empfängeradresse, Reihenfolge egal – Parser normalisiert DE/D, Str., ß/ss und Umlaute.
              </label>
              <textarea
                id="ocrtext" value={rawText} rows={4}
                onChange={(e) => { setRawText(e.target.value); setTestOpts({}); }}
                placeholder={'z. B.\nFrau Anna Beispiel\nMusterstr. 15/2\nD-1234 Teststadt'}
                className="font-mono2 mt-2 w-full resize-y rounded-xl border px-3 py-3 text-[16px] leading-relaxed outline-none focus:ring-2"
                style={{ borderColor: 'var(--line)', background: 'var(--bg)', ['--tw-ring-color' as string]: 'var(--blue)' }}
              />
              {words.length > 0 && (
                <div className="mt-3">
                  <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                    Wörter · keine OCR-Konfidenz (manuell) · grün = im Verzeichnis, gelb = unbekannt
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {words.map((w, i) => {
                      const known = knownWords.has(foldToken(w)) || /^\d{1,3}([a-z]|\/\d+)?$/i.test(w);
                      return (
                        <span key={i} className="font-mono2 rounded-lg px-2 py-1 text-[13px] font-bold [overflow-wrap:anywhere]"
                          style={known
                            ? { background: 'var(--green-bg)', color: 'var(--green)' }
                            : { background: 'var(--amber-bg)', color: 'var(--amber)' }}>
                          {w} <span className="font-normal opacity-70">— %</span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Störungen am Brief
              </p>
              <div className="mt-1.5 flex flex-wrap gap-2" role="group" aria-label="Störungs-Tags">
                {TAGS.map((t) => {
                  const active = tags.includes(t);
                  return (
                    <button key={t} type="button" aria-pressed={active} onClick={() => toggleTag(t)}
                      className="min-h-[48px] rounded-xl border px-3.5 py-2 text-[14px] font-bold"
                      style={active
                        ? { background: 'var(--red)', color: '#fff', borderColor: 'var(--red)' }
                        : { background: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line)' }}>
                      {t}
                    </button>
                  );
                })}
              </div>
              <button type="button" onClick={analyze}
                className="mt-4 flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl text-[16px] font-extrabold text-white shadow-md"
                style={{ background: 'linear-gradient(90deg, var(--blue-dark), var(--blue))' }}>
                <ScanLine size={20} aria-hidden /> Analysieren → Ergebnis/Korrektur
              </button>
            </section>
          </div>
        )}

        {tab === 'ergebnis' && (
          <div className="mt-3 space-y-4">
            {!rawText.trim() ? (
              <section className="rounded-2xl border border-dashed bg-white p-5 text-center" style={{ borderColor: 'var(--line)' }}>
                <p className="text-[16px] font-bold">Noch kein Adresstext erfasst.</p>
                <button type="button" onClick={() => setTab('erfassen')}
                  className="mt-3 min-h-[52px] rounded-2xl px-5 text-[15px] font-extrabold text-white"
                  style={{ background: 'var(--blue)' }}>
                  Zu Erfassen
                </button>
              </section>
            ) : (
              <>
                <section className="rounded-2xl border p-4" style={{ background: st.bg, borderColor: st.fg }} role="status" aria-label="Parser-Ergebnis">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <StatusIcon size={30} style={{ color: st.fg }} aria-hidden />
                    <span className="text-[clamp(28px,7vw,38px)] font-extrabold leading-none" style={{ color: st.fg }}>{result.overall}</span>
                    <span className="font-mono2 text-[clamp(20px,5vw,28px)] font-bold" style={{ color: st.fg }}>{result.overallPercent} %</span>
                    <span className="text-[13px] font-semibold" style={{ color: 'var(--muted)' }}>
                      Format {confirmedFormat} (geschätzt {estimate.name}, {estimate.percent} %) · Fensterbrief: {windowEnv}
                    </span>
                  </div>
                  <p className="mt-2 text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{result.reason}</p>
                  {result.errorClasses.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {result.errorClasses.map((e) => (
                        <span key={e} className="rounded-full bg-white/70 px-2 py-0.5 text-[11px] font-bold">{e}</span>
                      ))}
                    </div>
                  )}
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <div className="rounded-xl bg-white/70 p-3">
                      <div className="text-[11px] font-extrabold uppercase tracking-wide" style={{ color: 'var(--red)' }}>Rohtext</div>
                      <p className="font-mono2 mt-1 whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere]">{rawText}</p>
                    </div>
                    <div className="rounded-xl bg-white/70 p-3">
                      <div className="text-[11px] font-extrabold uppercase tracking-wide" style={{ color: 'var(--green)' }}>Normalisiert</div>
                      <p className="font-mono2 mt-1 text-[13px] leading-relaxed [overflow-wrap:anywhere]">{result.normalized}</p>
                    </div>
                  </div>
                </section>

                <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Zerlegte Adresse">
                  <SectionTitle icon={<Layers size={20} aria-hidden />}>Zerlegte Adresse</SectionTitle>
                  <div className="mt-2 border-l-4 pl-3" style={{ borderColor: 'var(--green)' }}>
                    {result.blockLines.map((l, i) => (
                      <div key={i} className="text-[clamp(19px,4.6vw,24px)] font-bold leading-snug [overflow-wrap:anywhere]" style={{ color: 'var(--blue-deep)' }}>{l}</div>
                    ))}
                  </div>
                  {result.secondCandidate && (
                    <p className="mt-2 text-[13px] font-semibold" style={{ color: 'var(--muted)' }}>
                      2. Kandidat Straße: {result.secondCandidate}
                    </p>
                  )}
                  <ul className="mt-3 divide-y" style={{ borderColor: 'var(--line)' }}>
                    {result.fields.map((f) => {
                      const fs = STATUS_STYLE[f.status];
                      return (
                        <li key={f.key} className="py-2.5">
                          <div className="flex flex-wrap items-baseline gap-x-2">
                            <span className="w-[118px] shrink-0 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>{f.label}</span>
                            {/* Auf dem Handy volle Breite in eigener Zeile – sonst
                                wird der Wert in der schmalen Spalte mitten im Wort umbrochen */}
                            <span className="min-w-0 basis-full flex-1 text-[16px] font-bold [overflow-wrap:anywhere] sm:basis-auto">{f.value}</span>
                            <span className="rounded-full px-2 py-0.5 text-[11px] font-extrabold" style={{ background: fs.bg, color: fs.fg }}>{f.status}</span>
                            <span className="font-mono2 w-[52px] text-right text-[14px] font-bold">{f.percent !== null ? `${f.percent} %` : '—'}</span>
                          </div>
                          <div className="mt-1.5 h-2 overflow-hidden rounded-full sm:ml-[126px]" style={{ background: 'var(--blue-soft)' }}>
                            {f.percent !== null && (
                              <div className="bar-anim h-full rounded-full" style={{ width: `${f.percent}%`, background: fs.bar }} />
                            )}
                          </div>
                          <p className="mt-1 text-[12px] leading-snug sm:ml-[126px]" style={{ color: 'var(--muted)' }}>{f.note}</p>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              </>
            )}

            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Korrekturformular">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SectionTitle icon={<PenLine size={20} aria-hidden />}>Korrektur – richtige Adresse</SectionTitle>
                <button type="button" onClick={() => setCorrected(correctedFrom(result))}
                  className="flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-[13px] font-bold"
                  style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                  <RefreshCw size={15} aria-hidden /> Aus Parser übernehmen
                </button>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <TextField label="Name" value={corrected.name} onChange={(v) => setCorrected({ ...corrected, name: v })} />
                <TextField label="Zusatzzeile c/o · z. Hd." value={corrected.co} onChange={(v) => setCorrected({ ...corrected, co: v })} />
                <TextField label="Straße" value={corrected.strasse} onChange={(v) => setCorrected({ ...corrected, strasse: v })} />
                <div className="grid grid-cols-2 gap-3">
                  <TextField label="Hausnummer" value={corrected.hausnr} onChange={(v) => setCorrected({ ...corrected, hausnr: v })} />
                  <TextField label="Zusatz" value={corrected.zusatz} onChange={(v) => setCorrected({ ...corrected, zusatz: v })} placeholder="a, /2 …" />
                </div>
                <TextField label="Postfach" value={corrected.postfach} onChange={(v) => setCorrected({ ...corrected, postfach: v })} />
                <div className="grid grid-cols-2 gap-3">
                  <TextField label="PLZ" value={corrected.plz} onChange={(v) => setCorrected({ ...corrected, plz: v })} mono />
                  <TextField label="Ort" value={corrected.ort} onChange={(v) => setCorrected({ ...corrected, ort: v })} />
                </div>
                <TextField label="Land" value={corrected.land} onChange={(v) => setCorrected({ ...corrected, land: v })} placeholder="Deutschland" />
              </div>

              <p className="mt-4 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Menschliche Entscheidung: Parser-Ergebnis …
              </p>
              <div className="mt-1.5">
                <Chips label="Entscheidung" value={decision} onChange={setDecision}
                  options={[
                    { v: 'richtig', label: 'Richtig' },
                    { v: 'falsch', label: 'Falsch' },
                    { v: 'unklar', label: 'Unklar' },
                  ]} />
              </div>
              <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>Störungen</p>
              <div className="mt-1.5 flex flex-wrap gap-2" role="group" aria-label="Störungs-Tags Korrektur">
                {TAGS.map((t) => {
                  const active = tags.includes(t);
                  return (
                    <button key={t} type="button" aria-pressed={active} onClick={() => toggleTag(t)}
                      className="min-h-[48px] rounded-xl border px-3.5 py-2 text-[14px] font-bold"
                      style={active
                        ? { background: 'var(--red)', color: '#fff', borderColor: 'var(--red)' }
                        : { background: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line)' }}>
                      {t}
                    </button>
                  );
                })}
              </div>
              <div className="mt-3">
                <label htmlFor="note" className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>Notiz</label>
                <textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} rows={2}
                  placeholder="z. B. Handschrift, 5 und S verwechselt …"
                  className="mt-1 w-full resize-y rounded-xl border px-3 py-2.5 text-[16px] outline-none focus:ring-2"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)', ['--tw-ring-color' as string]: 'var(--blue)' }} />
              </div>
              <p className="mt-2 flex items-start gap-1.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                <Info size={14} className="mt-px shrink-0" aria-hidden />
                Das verkleinerte Foto wird lokal im Browser mitgespeichert, damit OCR-Fehler später
                nachvollziehbar bleiben. Export nur manuell. Bei echten Kundendaten Firmenregeln beachten.
              </p>
              {googleMapsUrl(corrected) && (
                <a href={googleMapsUrl(corrected) as string} target="_blank" rel="noreferrer"
                  className="mt-3 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl border text-[15px] font-extrabold"
                  style={{ borderColor: 'var(--line)', color: 'var(--blue)', background: 'var(--surface)' }}>
                  <MapPin size={18} aria-hidden /> Adresse auf Google Maps prüfen
                </a>
              )}
              <p className="mt-4 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Ablauf nach dem Speichern
              </p>
              <div className="mt-1.5">
                <Chips label="Ablauf nach Speichern" value={seriesMode ? 'serie' : 'einzeln'}
                  onChange={(v) => { setSeriesMode(v === 'serie'); if (v !== 'serie') setSeriesCount(0); }}
                  options={[
                    { v: 'einzeln', label: 'Einzeln (wie bisher)' },
                    { v: 'serie', label: `Serie – danach direkt nächster Brief${seriesCount > 0 ? ` (#${seriesCount + 1})` : ''}` },
                  ]} />
              </div>
              <button type="button" onClick={saveCase} disabled={saving}
                className="mt-3 flex min-h-[60px] w-full items-center justify-center gap-2 rounded-2xl text-[17px] font-extrabold text-white shadow-md disabled:opacity-60"
                style={{ background: 'linear-gradient(90deg, var(--green), #0a9d52)' }}>
                <Save size={21} aria-hidden /> {saving ? 'Speichere …' : seriesMode ? `Brief speichern & nächsten erfassen` : 'Fall speichern'}
              </button>
              {saveMsg && (
                <p className="fade-up mt-3 flex items-start gap-2 rounded-xl p-3 text-[14px] font-bold leading-snug" role="status"
                  style={saveMsg.ok
                    ? { background: 'var(--green-bg)', color: 'var(--green)' }
                    : { background: 'var(--red-bg)', color: 'var(--red)' }}>
                  {saveMsg.ok ? <CheckCircle2 size={18} className="mt-px shrink-0" aria-hidden />
                    : <XCircle size={18} className="mt-px shrink-0" aria-hidden />}
                  {saveMsg.text}
                </p>
              )}
            </section>
          </div>
        )}

        {tab === 'faelle' && (
          <div className="mt-3 space-y-4">
            {transferMsg && (
              <p className="fade-up flex items-start gap-2 rounded-xl p-3 text-[14px] font-bold leading-snug" role="status"
                style={{ background: 'var(--green-bg)', color: 'var(--green)' }}>
                <CheckCircle2 size={18} className="mt-px shrink-0" aria-hidden /> {transferMsg}
              </p>
            )}
            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Statistik">
              <SectionTitle icon={<BarChart3 size={20} aria-hidden />}>Statistik der gespeicherten Fälle</SectionTitle>
              {stats.total === 0 ? (
                <p className="mt-2 text-[14px]" style={{ color: 'var(--muted)' }}>
                  Noch keine Fälle gespeichert — die Statistik füllt sich mit jedem erfassten Brief.
                </p>
              ) : (
                <>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {(
                      [
                        ['AUTO', 'var(--green-bg)', 'var(--green)'],
                        ['VORSCHLAG', 'var(--amber-bg)', 'var(--amber)'],
                        ['UNKLAR', 'var(--red-bg)', 'var(--red)'],
                      ] as const
                    ).map(([label, bg, fg]) => (
                      <span key={label} className="rounded-xl px-3 py-2 text-[14px] font-extrabold"
                        style={{ background: bg, color: fg }}>
                        {label}: {stats.byStatus[label] ?? 0} ({Math.round(((stats.byStatus[label] ?? 0) / stats.total) * 100)} %)
                      </span>
                    ))}
                    <span className="rounded-xl px-3 py-2 text-[14px] font-extrabold" style={{ background: 'var(--blue-soft)', color: 'var(--blue-deep)' }}>
                      gesamt: {stats.total}
                    </span>
                  </div>
                  <p className="mt-3 text-[13px] leading-snug" style={{ color: 'var(--muted)' }}>
                    Entscheidung: {Object.entries(stats.byDecision).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'}
                    {'  |  '}Engine: {Object.entries(stats.byEngine).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'}
                  </p>
                  <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                    Häufigste Fehlerklassen (hier klemmt der Parser am oftsten)
                  </p>
                  {stats.topErrors.length === 0 ? (
                    <p className="mt-1 text-[14px]">Keine Fehlerklassen aufgezeichnet.</p>
                  ) : (
                    <ul className="mt-1.5 space-y-1.5">
                      {stats.topErrors.map(([name, count]) => (
                        <li key={name} className="flex items-center gap-2 text-[14px]">
                          <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{name}</span>
                          <span className="ml-auto flex items-center gap-2">
                            <span className="h-2.5 rounded-full" style={{ width: `${Math.max(8, Math.round((count / stats.total) * 160))}px`, background: 'var(--amber-solid)' }} />
                            <span className="font-mono2 font-bold">{count}×</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </section>
            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Fallliste">
              <div className="flex flex-wrap items-center gap-2">
                <SectionTitle icon={<ClipboardList size={20} aria-hidden />}>
                  {cases.length} {cases.length === 1 ? 'Fall' : 'Fälle'}
                </SectionTitle>
                <span className="ml-auto flex flex-wrap gap-2">
                  <button type="button" onClick={() => void shareApp()}
                    className="flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-[13px] font-bold"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue-deep)' }}>
                    <Share2 size={15} aria-hidden /> Teilen
                  </button>
                  <button type="button" onClick={exportJson} disabled={cases.length === 0}
                    className="flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-[13px] font-bold disabled:opacity-50"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                    <Download size={15} aria-hidden /> JSON
                  </button>
                  <button type="button" onClick={exportCsv} disabled={cases.length === 0}
                    className="flex min-h-[48px] items-center gap-1.5 rounded-xl border px-3 text-[13px] font-bold disabled:opacity-50"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                    <Download size={15} aria-hidden /> CSV
                  </button>
                </span>
              </div>
              <div className="relative mt-3">
                <Search size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--muted)' }} aria-hidden />
                <input value={search} onChange={(e) => setSearch(e.target.value)}
                  placeholder="Suche in Rohtext, Adresse, Notiz …" aria-label="Fälle durchsuchen"
                  className="min-h-[52px] w-full rounded-xl border py-2.5 pl-10 pr-3 text-[16px] outline-none focus:ring-2"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg)', ['--tw-ring-color' as string]: 'var(--blue)' }} />
              </div>
              <div className="mt-2">
                <Chips label="Status-Filter" value={statusFilter} onChange={setStatusFilter}
                  options={[
                    { v: 'alle', label: 'Alle' }, { v: 'AUTO', label: 'AUTO' },
                    { v: 'VORSCHLAG', label: 'VORSCHLAG' }, { v: 'UNKLAR', label: 'UNKLAR' },
                  ]} />
              </div>

              {casesLoading && <p className="mt-4 text-[15px] font-semibold" style={{ color: 'var(--muted)' }}>Fälle werden geladen …</p>}
              {casesError && (
                <p className="mt-4 flex items-start gap-2 rounded-xl p-3 text-[14px] font-bold" role="alert"
                  style={{ background: 'var(--red-bg)', color: 'var(--red)' }}>
                  <AlertTriangle size={18} className="mt-px shrink-0" aria-hidden />
                  Speicher nicht erreichbar: {casesError}
                </p>
              )}
              {!casesLoading && !casesError && filteredCases.length === 0 && (
                <p className="mt-4 text-[15px] font-semibold" style={{ color: 'var(--muted)' }}>
                  {cases.length === 0 ? 'Noch keine Fälle gespeichert.' : 'Kein Fall passt zu Suche/Filter.'}
                </p>
              )}
              <ul className="mt-3 space-y-2">
                {filteredCases.map((c) => {
                  const v = c.value as {
                    zeit?: string; formatBestaetigt?: string; parserStatus?: Status;
                    parserProzent?: number; entscheidung?: string; ocrRohtext?: string;
                    korrigiert?: Corrected;
                  };
                  const cs = STATUS_STYLE[v.parserStatus ?? 'UNKLAR'];
                  const k = v.korrigiert;
                  return (
                    <li key={c.id} className="rounded-xl border p-3" style={{ borderColor: 'var(--line)' }}>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="rounded-full px-2 py-0.5 text-[11px] font-extrabold" style={{ background: cs.bg, color: cs.fg }}>
                          {v.parserStatus ?? '—'} {v.parserProzent ?? '—'} %
                        </span>
                        <span className="text-[13px] font-bold">{v.formatBestaetigt ?? '—'}</span>
                        <span className="text-[13px] font-semibold" style={{ color: 'var(--muted)' }}>
                          Entscheidung: {v.entscheidung ?? '—'}
                        </span>
                        <span className="ml-auto text-[12px]" style={{ color: 'var(--muted)' }}>
                          {v.zeit ? new Date(v.zeit).toLocaleString('de-DE') : ''}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">
                        {k ? [k.name, k.strasse && `${k.strasse} ${k.hausnr}${k.zusatz}`, k.plz && `${k.plz} ${k.ort}`]
                          .filter(Boolean).join(' · ') || '—' : '—'}
                      </p>
                      <p className="font-mono2 mt-0.5 line-clamp-2 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--muted)' }}>
                        {v.ocrRohtext}
                      </p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" onClick={() => setOpenCase(openCase?.id === c.id ? null : c)}
                          className="flex min-h-[48px] flex-1 items-center justify-center gap-1.5 rounded-xl border text-[14px] font-bold"
                          style={{ borderColor: 'var(--line)', color: 'var(--blue)' }}>
                          <Eye size={16} aria-hidden /> {openCase?.id === c.id ? 'Schließen' : 'Fall öffnen'}
                        </button>
                        <button type="button" onClick={() => {
                            if (qrState?.id === c.id) { setQrState(null); return; }
                            const made = makeTransferUrl(c.value);
                            setQrState('error' in made ? { id: c.id, error: made.error } : { id: c.id, url: made.url });
                          }}
                          className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-[14px] font-bold"
                          style={{ borderColor: 'var(--line)', color: 'var(--blue-deep)' }}>
                          <QrCode size={16} aria-hidden /> QR
                        </button>
                        <button type="button" onClick={() => deleteCase(c)} disabled={busy}
                          className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-4 text-[14px] font-bold disabled:opacity-50"
                          style={{ borderColor: 'var(--line)', color: 'var(--red)' }}>
                          <Trash2 size={16} aria-hidden /> Löschen
                        </button>
                      </div>
                      {qrState?.id === c.id && (
                        <div className="fade-up mt-2 rounded-xl p-3 text-center" style={{ background: 'var(--bg)' }} role="status">
                          {qrState.error ? (
                            <p className="text-[14px] font-bold leading-snug" style={{ color: 'var(--red)' }}>{qrState.error}</p>
                          ) : qrState.url ? (
                            <>
                              <div className="mx-auto w-fit bg-white p-3 rounded-xl" >
                                <QRCode value={qrState.url} size={210} />
                              </div>
                              <p className="mt-2 text-[13px] leading-snug" style={{ color: 'var(--muted)' }}>
                                Mit der Kamera des anderen Geräts scannen – die App öffnet sich dort
                                und übernimmt diesen Fall (ohne Foto und Rohtext). Der Link steht
                                auch unten, falls Scannen nicht geht.
                              </p>
                              <p className="font-mono2 mt-1 text-[11px] [overflow-wrap:anywhere]" style={{ color: 'var(--muted)' }}>
                                {qrState.url}
                              </p>
                            </>
                          ) : null}
                        </div>
                      )}
                      {openCase?.id === c.id && (
                        <pre className="font-mono2 fade-up mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-xl p-3 text-[12px] leading-relaxed [overflow-wrap:anywhere]"
                          style={{ background: 'var(--bg)' }}>
                          {JSON.stringify(c.value, null, 2)}
                        </pre>
                      )}
                    </li>
                  );
                })}
              </ul>

              {cases.length > 0 && (
                confirmDeleteAll ? (
                  <div className="mt-4 flex flex-wrap gap-2 rounded-xl p-3" style={{ background: 'var(--red-bg)' }} role="alert">
                    <span className="w-full text-[14px] font-bold" style={{ color: 'var(--red)' }}>
                      Wirklich alle {cases.length} Fälle löschen?
                    </span>
                    <button type="button" onClick={deleteAll} disabled={busy}
                      className="min-h-[52px] flex-1 rounded-xl text-[15px] font-extrabold text-white disabled:opacity-60"
                      style={{ background: 'var(--red)' }}>
                      {busy ? 'Lösche …' : 'Ja, alle löschen'}
                    </button>
                    <button type="button" onClick={() => setConfirmDeleteAll(false)}
                      className="min-h-[52px] flex-1 rounded-xl border bg-white text-[15px] font-bold"
                      style={{ borderColor: 'var(--line)' }}>
                      Abbrechen
                    </button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setConfirmDeleteAll(true)}
                    className="mt-4 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-xl border text-[15px] font-bold"
                    style={{ borderColor: 'var(--line)', color: 'var(--red)' }}>
                    <Trash2 size={17} aria-hidden /> Alle Fälle löschen
                  </button>
                )
              )}
              <p className="mt-3 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                JSON-Export enthält auch das lokal gespeicherte Foto, CSV bleibt ohne Bilddaten.
                Export nur manuell über die Buttons oben.
              </p>
            </section>
          </div>
        )}

        {tab === 'tests' && (
          <div className="mt-3 space-y-4">
            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Testbeispiele">
              <SectionTitle icon={<FlaskConical size={20} aria-hidden />}>Testbeispiele (nur zum Prüfen des Parsers)</SectionTitle>
              <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Beispielfälle">
                {TEST_CASES.map((c) => {
                  const active = activeTest.id === c.id;
                  return (
                    <button key={c.id} type="button" aria-pressed={active} onClick={() => setActiveTest(c)}
                      className="min-h-[48px] rounded-xl border px-3 py-2 text-left text-[13px] font-bold"
                      style={active
                        ? { background: 'var(--blue)', color: '#fff', borderColor: 'var(--blue)' }
                        : { background: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line)' }}>
                      <span className="font-mono2 text-[11px] opacity-70">{c.id}</span> · {c.label}
                    </button>
                  );
                })}
              </div>
              <div className="paper relative mt-3 overflow-hidden rounded-lg px-4 py-5">
                <div className="text-[11px] font-extrabold uppercase tracking-wide" style={{ color: 'var(--red)' }}>
                  Absender oben links · Stempel · Briefmarke = Störbereiche
                </div>
                <div className="font-hand mt-3 text-right text-[clamp(22px,6vw,32px)] font-semibold leading-[1.25] text-[#1d2f45]">
                  {testResult.lines.map((line, li) => (
                    <div key={li}>{line.map((s) => s.text).join(' ')}</div>
                  ))}
                </div>
                <div className="mt-2 text-right text-[11px] font-extrabold uppercase tracking-wide" style={{ color: 'var(--green)' }}>
                  Empfänger unten rechts = Lesebereich
                </div>
              </div>
              <p className="font-mono2 mt-3 text-[13px] [overflow-wrap:anywhere]">{activeTest.raw}</p>
              <p className="mt-1 text-[14px] font-bold">
                <span style={{ color: STATUS_STYLE[testResult.overall].fg }}>
                  {testResult.overall} · {testResult.overallPercent} %
                </span>{' '}
                <span className="font-semibold" style={{ color: 'var(--muted)' }}>{testResult.reason}</span>
              </p>
              <button type="button"
                onClick={() => {
                  setRawText(activeTest.raw);
                  setTestOpts(activeTest);
                  setEngine('manuell');
                  setEngineMsg(null);
                  setTab('erfassen');
                }}
                className="mt-3 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl text-[15px] font-extrabold text-white"
                style={{ background: 'var(--blue)' }}>
                <PenLine size={17} aria-hidden /> In Erfassung übernehmen
              </button>
            </section>

            <section className="rounded-2xl border bg-white p-4" style={{ borderColor: 'var(--line)' }} aria-label="Verzeichnis und CSV-Import">
              <SectionTitle icon={<BookOpen size={20} aria-hidden />}>Verzeichnis + Aliasliste</SectionTitle>
              <p className="mt-2 flex items-start gap-1.5 text-[13px] leading-snug" style={{ color: 'var(--muted)' }}>
                <Info size={15} className="mt-px shrink-0" aria-hidden />
                Das Testverzeichnis ist nur Startbestand. Zusätzlich werden BW-Adressdaten
                (OpenStreetMap) automatisch pro PLZ-Bereich geladen und lokal gespeichert –
                oder hier per CSV einfügen (wird gespeichert und vom Parser genutzt).
              </p>
              <div className="mt-3 rounded-xl p-3 text-[13px] leading-snug" style={{ background: 'var(--blue-soft)' }} role="status">
                <p className="flex items-start gap-1.5 font-semibold">
                  <Database size={15} className="mt-px shrink-0" aria-hidden />
                  <span>{osmStatus}</span>
                </p>
                <label className="mt-2 flex min-h-[48px] cursor-pointer items-center justify-center gap-2 rounded-xl border text-[14px] font-bold"
                  style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}>
                  <FileText size={16} aria-hidden /> Adressdatei (.csv/.csv.gz) manuell wählen
                  <input type="file" accept=".csv,.gz,text/csv" className="sr-only"
                    onChange={(ev) => { void onOsmFile(ev.target.files?.[0] ?? null); ev.target.value = ''; }} />
                </label>
                <p className="mt-1.5" style={{ color: 'var(--muted)' }}>
                  Normalfall: automatisch. Manuell wählen ist nur Fallback, falls keine Datei
                  im Ordner „adressen“ neben der App liegt. ©{' '}
                  <a className="underline" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
                    OpenStreetMap-Mitwirkende
                  </a> (ODbL).
                </p>
              </div>
              {aliasSuggestions.filter((s) => s.count >= 2 && !s.rejected).length > 0 && (
                <div className="mt-3 rounded-xl p-3" style={{ background: 'var(--amber-bg)' }} role="status">
                  <p className="text-[13px] font-extrabold">Gelernte Alias-Vorschläge</p>
                  <p className="mt-0.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                    Du hast diese Schreibweise mehrfach zur selben Straße korrigiert.
                  </p>
                  <ul className="mt-2 space-y-2">
                    {aliasSuggestions.filter((s) => s.count >= 2 && !s.rejected).map((s) => (
                      <li key={`${s.plz}-${s.raw}-${s.canonical}`} className="flex flex-wrap items-center gap-2 text-[14px]">
                        <span className="font-semibold">
                          „{s.raw}“ → „{s.canonical}“{s.plz ? ` (${s.plz})` : ''} · {s.count}× korrigiert
                        </span>
                        <span className="ml-auto flex gap-1.5">
                          <button type="button" onClick={() => void acceptAliasSuggestion(s)}
                            className="min-h-[44px] rounded-lg px-3 text-[13px] font-extrabold text-white" style={{ background: 'var(--green)' }}>
                            Übernehmen
                          </button>
                          <button type="button" onClick={() => rejectAliasSuggestion(s)}
                            className="min-h-[44px] rounded-lg border px-3 text-[13px] font-extrabold"
                            style={{ borderColor: 'var(--line)', background: '#fff' }}>
                            Ablehnen
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-3 rounded-xl p-3" style={{ background: 'var(--blue-soft)' }} role="status">
                <p className="flex flex-wrap items-center gap-2 text-[13px] font-extrabold">
                  Gelernte Zeichen-Korrekturen (Mini-Lernmodell)
                  {lernModell.gesamt > 0 && (
                    <button type="button"
                      onClick={() => { clearLernModell(); setLernModell(loadLernModell()); }}
                      className="ml-auto min-h-[40px] rounded-lg border px-3 text-[12px] font-extrabold"
                      style={{ borderColor: 'var(--line)', background: '#fff', color: 'var(--red)' }}>
                      Zurücksetzen
                    </button>
                  )}
                </p>
                <p className="mt-0.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  Beim Speichern lernt die App, welche Zeichen die OCR bei dir immer wieder falsch liest
                  (z. B. 8 statt 9). Ab 2× Korrektur werden diese Ersetzungen bei Vorschlägen bevorzugt –
                  korrigiert wird trotzdem nie automatisch. Lokal gespeichert, {lernModell.gesamt} gelernte Ersetzungen.
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" onClick={exportLernJson} disabled={lernModell.gesamt === 0 && aliasSuggestions.length === 0}
                    className="min-h-[44px] rounded-lg px-3 text-[13px] font-extrabold text-white disabled:opacity-50" style={{ background: 'var(--blue)' }}>
                    Gelerntes exportieren (JSON)
                  </button>
                  <button type="button" onClick={exportLernCsv} disabled={lernModell.gesamt === 0}
                    className="min-h-[44px] rounded-lg px-3 text-[13px] font-extrabold text-white disabled:opacity-50" style={{ background: 'var(--blue)' }}>
                    Verwechslungen als CSV
                  </button>
                  <label className="flex min-h-[44px] cursor-pointer items-center rounded-lg border px-3 text-[13px] font-extrabold"
                    style={{ borderColor: 'var(--line)', background: '#fff', color: 'var(--blue-deep)' }}>
                    <Download size={15} aria-hidden />&nbsp; Gelerntes importieren (JSON/CSV)
                    <input type="file" accept=".json,.csv,application/json,text/csv" className="sr-only"
                      onChange={(e) => { void importLernFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
                  </label>
                </div>
                {lernMsg && <p className="mt-1.5 text-[12px] font-semibold" role="status">{lernMsg}</p>}
                {topVerwechslungen(lernModell).length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {topVerwechslungen(lernModell).map((v) => (
                      <span key={`${v.falsch}-${v.richtig}`} className="rounded-lg bg-white/80 px-2 py-1 text-[13px] font-bold">
                        {v.falsch} → {v.richtig} · {v.anzahl}×
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-[12px]">Noch nichts gelernt – speichere einen Fall mit korrigierter Adresse.</p>
                )}
              </div>
              <ul className="mt-3 space-y-1.5 text-[14px]">
                {directory.slice(0, 30).map((e) => (
                  <li key={`${e.plz}-${e.strasse}`} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-mono2 font-bold">{e.plz} {e.ort}</span>
                    <span className="font-semibold">{e.strasse}</span>
                    <span style={{ color: 'var(--muted)' }}>Nr. {e.houses.join(', ') || '—'}</span>
                    {e.similarOnly && (
                      <span className="rounded-full px-2 py-0.5 text-[11px] font-bold" style={{ background: 'var(--amber-bg)', color: 'var(--amber)' }}>
                        ähnliche Straße / 2. Kandidat
                      </span>
                    )}
                  </li>
                ))}
                {aliases.map((a, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                    <Layers size={14} style={{ color: 'var(--blue)' }} aria-hidden />
                    <span className="font-semibold">Alias:</span>
                    <span className="capitalize">{a.phrase.join(' ')}</span>
                    <span>→ {a.target}</span>
                  </li>
                ))}
              </ul>
              {directory.length > 30 && (
                <p className="mt-2 text-[13px]" style={{ color: 'var(--muted)' }}>
                  + {directory.length - 30} weitere Einträge aus dem Verzeichnis/den BW-Adressdaten
                  (Anzeige gekürzt, Abgleich nutzt alle).
                </p>
              )}
              <label htmlFor="csvimport" className="mt-4 block text-[13px] font-bold">
                CSV einfügen – eine Zeile je Eintrag
              </label>
              <p className="font-mono2 mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                PLZ;Ort;Straße;Hausnummern (Komma-getrennt)<br />
                PLZ;Alias;Aliasname;Kanonische Straße
              </p>
              <textarea id="csvimport" value={csvText} onChange={(e) => setCsvText(e.target.value)} rows={4}
                placeholder={'70173;Stuttgart;Königstraße;1,2,3\n70173;Alias;Alte Königstr.;Königstraße'}
                className="font-mono2 mt-2 w-full resize-y rounded-xl border px-3 py-2.5 text-[14px] leading-relaxed outline-none focus:ring-2"
                style={{ borderColor: 'var(--line)', background: 'var(--bg)', ['--tw-ring-color' as string]: 'var(--blue)' }} />
              <button type="button" onClick={importCsv} disabled={busy || !csvText.trim()}
                className="mt-2 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl text-[15px] font-extrabold text-white disabled:opacity-50"
                style={{ background: 'var(--blue)' }}>
                <BookOpen size={17} aria-hidden /> {busy ? 'Importiere …' : 'CSV importieren'}
              </button>
              {importResult && (
                <p className="fade-up mt-2 rounded-xl p-3 text-[14px] font-bold" role="status" style={{ background: 'var(--blue-soft)' }}>
                  {importResult}
                </p>
              )}
              <div className="mt-4 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg)' }}>
                <p className="text-[13px] font-extrabold">Version &amp; Updates</p>
                <p className="mt-1 text-[13px] leading-snug" style={{ color: 'var(--muted)' }}>
                  Installierte Version: <strong style={{ color: 'var(--ink)' }}>{APP_VERSION}</strong>
                  {updateAvailable ? ' · Neue Version verfügbar!' : ' · aktuell'}
                </p>
                <p className="mt-3 text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                  Zwangsupdate
                </p>
                <div className="mt-1.5">
                  <Chips label="Zwangsupdate" value={forceUpdate ? 'an' : 'aus'}
                    onChange={(v) => { setForceUpdate(v === 'an'); setUpdateDismissed(false); }}
                    options={[
                      { v: 'aus', label: 'Aus – Hinweis wegklickbar' },
                      { v: 'an', label: 'An – Aktualisieren nötig' },
                    ]} />
                </div>
                <p className="mt-1 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                  {forceUpdate
                    ? 'An: Bei einer neuen Version erscheint eine Sperre, die erst nach dem Aktualisieren weitergeht. Ungespeicherte Eingaben vorher sichern!'
                    : 'Aus (Standard): Neue Version wird nur angezeigt, du kannst sie wegklicken und später aktualisieren.'}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" onClick={() => void checkForUpdate(true)}
                    className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-[13px] font-extrabold"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue)', background: 'var(--surface)' }}>
                    <RefreshCw size={15} aria-hidden /> Nach Update suchen
                  </button>
                  {updateAvailable && (
                    <button type="button" onClick={() => void applyUpdate()} disabled={updating}
                      className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl px-3 text-[13px] font-extrabold text-white disabled:opacity-60"
                      style={{ background: 'var(--blue)' }}>
                      <RefreshCw size={15} aria-hidden /> {updating ? 'Aktualisiere …' : 'Jetzt aktualisieren'}
                    </button>
                  )}
                  <button type="button" onClick={() => void shareApp()}
                    className="flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-[13px] font-extrabold"
                    style={{ borderColor: 'var(--line)', color: 'var(--blue-deep)', background: 'var(--surface)' }}>
                    <Share2 size={15} aria-hidden /> App teilen
                  </button>
                </div>
                {noticeMsg && (
                  <p className="mt-2 rounded-lg p-2.5 text-[13px] font-semibold leading-snug" role="status" style={{ background: 'var(--blue-soft)' }}>
                    {noticeMsg}
                  </p>
                )}
              </div>
              <p className="mt-3 flex items-start gap-1.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
                <Ruler size={14} className="mt-px shrink-0" aria-hidden />
                Installation: Diese Seite lässt sich über „Zum Startbildschirm hinzufügen“ wie eine
                App ablegen. Fälle und Verzeichnis liegen lokal im Browser dieses Geräts.
                OCR-Modelle brauchen beim ersten Laden Internet und werden danach vom Browser zwischengespeichert.
              </p>
            </section>
          </div>
        )}
      </main>

      {updateAvailable && !updateDismissed && (
        forceUpdate ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4" role="alertdialog" aria-label="Update erforderlich">
            <div className="w-full max-w-sm rounded-2xl bg-white p-5 text-center shadow-xl">
              <p className="text-[18px] font-extrabold" style={{ color: 'var(--blue-deep)' }}>Neue Version verfügbar</p>
              <p className="mt-2 text-[14px] leading-snug">
                Version {APP_VERSION} ist installiert, eine neuere Version ist bereit.
                Zwangsupdate ist eingeschaltet: Bitte jetzt aktualisieren, um weiterzuarbeiten.
                Nicht gespeicherte Eingaben gehen dabei verloren.
              </p>
              <button type="button" onClick={() => void applyUpdate()} disabled={updating}
                className="mt-4 flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl text-[16px] font-extrabold text-white disabled:opacity-60"
                style={{ background: 'linear-gradient(90deg, var(--blue-dark), var(--blue))' }}>
                <RefreshCw size={18} aria-hidden /> {updating ? 'Aktualisiere …' : 'Jetzt aktualisieren'}
              </button>
            </div>
          </div>
        ) : (
          <div className="fixed bottom-3 left-3 right-3 z-50 mx-auto max-w-xl rounded-2xl border bg-white p-3 shadow-xl sm:left-auto sm:right-4"
            role="status" style={{ borderColor: 'var(--line)' }}>
            <div className="flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1 text-[14px] font-bold leading-snug">
                Neue Version verfügbar (installiert: {APP_VERSION})
              </p>
              <button type="button" onClick={() => void applyUpdate()} disabled={updating}
                className="min-h-[48px] rounded-xl px-3 text-[14px] font-extrabold text-white disabled:opacity-60"
                style={{ background: 'var(--blue)' }}>
                {updating ? 'Aktualisiere …' : 'Jetzt aktualisieren'}
              </button>
              <button type="button" onClick={() => setUpdateDismissed(true)}
                className="min-h-[48px] rounded-xl border px-3 text-[14px] font-bold"
                style={{ borderColor: 'var(--line)' }}>
                Später
              </button>
            </div>
          </div>
        )
      )}
    </div>
  );
}
