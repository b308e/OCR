// Vergleichstest Teil 1: verbauter Scanner (Tesseract.js deu+eng, wie in der App)
// auf denselben Zeilenbildern wie Tintenfuchs. usage: node scripts/vergleich_tesseract.mjs
import { readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Tesseract from 'tesseract.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(root, 'LESUNG', 'adr_bauFalse');
const files = (await readdir(dir)).filter((f) => f.endsWith('.png')).sort();
const worker = await Tesseract.createWorker('deu+eng', 1);
const out = {};
for (const f of files) {
  const r = await worker.recognize(path.join(dir, f));
  out[f.replace('.png', '')] = (r.data.text ?? '').replace(/\s+/g, ' ').trim();
  console.log(f, JSON.stringify(out[f.replace('.png', '')]));
}
await worker.terminate();
await writeFile(path.join(root, 'scripts', 'vergleich_tesseract.json'), JSON.stringify(out, null, 1));
console.log('geschrieben: scripts/vergleich_tesseract.json');
