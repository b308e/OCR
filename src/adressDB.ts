/* Lokale BW-Adressdatenbank (nur Adressen, aus OpenStreetMap gefiltert).
   Das vorgegebene Verzeichnis ist die Referenz für den Abgleich. Die Dateien
   liegen NICHT im Git (siehe docs/ADRESSDATENBANK.md), sondern werden vom
   Bereitsteller neben der App abgelegt: ocr/bw-<PLZ3>.csv.gz (Fallback:
   adressen/...). Geladen wird nur, was eine erkannte PLZ braucht – der
   Bereich kommt in den RAM, wird in IndexedDB zwischengespeichert und steht
   danach auch offline zur Verfügung. Erstes Entpacken (.gz) kann dauern.
   Format je Zeile: plz;ort;strasse;hausnummer;breitengrad;laengengrad
   Adressdaten © OpenStreetMap-Mitwirkende (ODbL). */

export interface AdressEntry {
  plz: string;
  ort: string;
  strasse: string;
  houses: string[];
}

const DB_NAME = 'ocr-adressdaten';
const STORE = 'dateien';
/* Bei neu erzeugten Datendateien erhöhen (z. B. 'v2'), damit Handys die alte
   Zwischenspeicherung nicht weiter verwenden. */
const DATA_VERSION = 'v1';

function storageKey(logicalKey: string): string {
  return logicalKey === 'manual' ? 'manual' : `bw-${DATA_VERSION}-${logicalKey.slice(3)}`;
}

const memory = new Map<string, AdressEntry[]>();
const pending = new Map<string, Promise<AdressEntry[]>>();

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key: string): Promise<string | undefined> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as string | undefined);
      req.onerror = () => reject(req.error);
    });
  } catch { return undefined; }
}

async function idbSet(key: string, value: string): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction(STORE, 'readwrite').objectStore(STORE).put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    return true;
  } catch { return false; }
}

async function idbKeys(): Promise<string[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
      req.onsuccess = () => resolve((req.result as string[]).map(String));
      req.onerror = () => reject(req.error);
    });
  } catch { return []; }
}

export function parseAdressCsv(text: string): AdressEntry[] {
  const grouped = new Map<string, { entry: AdressEntry; houses: Set<string> }>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(';');
    if (parts.length < 3) continue;
    const [plz = '', ort = '', strasse = '', hausnr = ''] = parts.map((p) => p.trim());
    if (!/^\d{5}$/.test(plz) || !strasse) continue;
    if (plz === 'plz') continue; // Kopfzeile
    const key = `${plz}\0${ort}\0${strasse}`;
    let g = grouped.get(key);
    if (!g) {
      g = { entry: { plz, ort, strasse, houses: [] }, houses: new Set() };
      grouped.set(key, g);
    }
    if (hausnr && !g.houses.has(hausnr)) g.houses.add(hausnr);
  }
  return [...grouped.values()].map((g) => ({
    ...g.entry,
    houses: [...g.houses].sort((a, b) => a.localeCompare(b, 'de', { numeric: true })),
  }));
}

async function gunzipText(blob: Blob): Promise<string> {
  if (!('DecompressionStream' in window)) {
    throw new Error('Dieser Browser kann keine .gz-Dateien entpacken – bitte eine unkomprimierte .csv wählen.');
  }
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function blobToCsvText(blob: Blob, filename: string): Promise<string> {
  if (/\.gz$/i.test(filename)) return gunzipText(blob);
  return blob.text();
}

/** Erste 5-stellige PLZ im Text finden (z. B. aus OCR-/Tipptext). */
export function extractPlz(text: string): string | null {
  const matches = text.matchAll(/(?:^|[^0-9])([0-9]{5})(?:[^0-9]|$)/g);
  for (const m of matches) return m[1];
  return null;
}

/** Alle verschiedenen 5-stelligen PLZ im Text (Absender-PLZ kann vor der Empfänger-PLZ stehen). */
export function extractPlzAll(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[^0-9])([0-9]{5})(?:[^0-9]|$)/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** RAM-Cache begrenzen (älteste Bereiche raus) – nur wenige Bereiche gleichzeitig im Speicher. */
const MEMORY_MAX_PREFIXES = 8;
function remember(key: string, entries: AdressEntry[]) {
  memory.delete(key); // LRU: zuletzt genutzter Bereich ans Ende
  memory.set(key, entries);
  while (memory.size > MEMORY_MAX_PREFIXES) {
    const oldest = memory.keys().next().value as string | undefined;
    if (!oldest) break;
    memory.delete(oldest);
  }
}

export type LadePhase = 'laden' | 'entpacken';

/** Adressdaten für den PLZ-Bereich (erste 3 Stellen) laden: RAM → IndexedDB → Server (ocr/, sonst adressen/). */
export function loadPrefix(prefix3: string, onPhase?: (phase: LadePhase) => void): Promise<AdressEntry[]> {
  const key = `bw-${prefix3}`;
  const hit = memory.get(key);
  if (hit) { remember(key, hit); return Promise.resolve(hit); }
  const running = pending.get(key);
  if (running) return running;

  const job = (async () => {
    const cached = await idbGet(storageKey(key));
    if (cached !== undefined) {
      const entries = parseAdressCsv(cached);
      remember(key, entries);
      return entries;
    }
    onPhase?.('laden');
    let res: Response | null = null;
    let lastStatus = 0;
    for (const ordner of ['ocr', 'adressen']) {
      res = await fetch(`${import.meta.env.BASE_URL}${ordner}/${key}.csv.gz`, { cache: 'force-cache' });
      if (res.ok) break;
      lastStatus = res.status;
      res = null;
    }
    if (!res) {
      throw new Error(
        `Adressdatei ${key}.csv.gz nicht gefunden (HTTP ${lastStatus}). ` +
        'Sie muss neben der App im Ordner „ocr“ (oder „adressen“) liegen – oder die Datei unten manuell wählen.',
      );
    }
    onPhase?.('entpacken');
    const text = await gunzipText(await res.blob());
    await idbSet(storageKey(key), text);
    try { await navigator.storage?.persist(); } catch { /* optional */ }
    const entries = parseAdressCsv(text);
    remember(key, entries);
    return entries;
  })();

  pending.set(key, job);
  job.catch(() => undefined).finally(() => pending.delete(key));
  return job;
}

/** Beim Start: alle bereits im Browser gespeicherten Bereiche (offline) laden. */
export async function loadCachedEntries(): Promise<{ entries: AdressEntry[]; prefixes: string[] }> {
  const keys = await idbKeys();
  const storedKeys = keys.filter((k) => k === 'manual' || k.startsWith(`bw-${DATA_VERSION}-`));
  const entries: AdressEntry[] = [];
  const prefixes: string[] = [];
  for (const storedKey of storedKeys) {
    const key = storedKey === 'manual' ? 'manual' : `bw-${storedKey.slice(-3)}`;
    prefixes.push(key);
    const hit = memory.get(key);
    if (hit) { entries.push(...hit); continue; }
    const text = await idbGet(storedKey);
    if (text !== undefined) {
      const parsed = parseAdressCsv(text);
      remember(key, parsed);
      entries.push(...parsed);
    }
  }
  return { entries, prefixes };
}

/**
 * Fallback außerhalb der BW-Datei: Nominatim (OSM-Suchdienst) online fragen.
 * Nur bei Bedarf (PLZ nicht in der lokalen BW-Datenbank) und nach
 * menschlicher Aktion (Tippen/Analysieren) — öffentliche Instanz, max. ~1 Anfrage/Sekunde,
 * Attribution erforderlich (wird in der App angezeigt).
 * © OpenStreetMap-Mitwirkende (ODbL).
 */
export async function nominatimFallback(rawText: string): Promise<AdressEntry[]> {
  const q = rawText.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const params = new URLSearchParams({
    q,
    format: 'jsonv2',
    addressdetails: '1',
    limit: '5',
    countrycodes: 'de',
    'accept-language': 'de',
  });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`);
  if (!res.ok) throw new Error(`Nominatim (OSM online) nicht erreichbar (HTTP ${res.status}).`);
  const data = await res.json() as Array<{ address?: Record<string, string> }>;
  const out: AdressEntry[] = [];
  for (const item of data) {
    const a = item.address ?? {};
    const plz = (a.postcode ?? '').trim();
    const ort = (a.city ?? a.town ?? a.village ?? a.municipality ?? '').trim();
    const strasse = (a.road ?? '').trim();
    const hnr = (a.house_number ?? '').trim();
    if (!/^\d{5}$/.test(plz) || !strasse) continue;
    out.push({ plz, ort, strasse, houses: hnr ? [hnr] : [] });
  }
  return out;
}

/** Manueller Fallback: CSV-/GZ-Datei vom Gerät wählen und lokal speichern. */
export async function loadManualFile(file: File): Promise<{ entries: AdressEntry[]; persisted: boolean; lines: number }> {
  const text = await blobToCsvText(file, file.name);
  const entries = parseAdressCsv(text);
  memory.set('manual', entries);
  const persisted = await idbSet('manual', text);
  try { await navigator.storage?.persist(); } catch { /* optional */ }
  return { entries, persisted, lines: text.split(/\r?\n/).length };
}
