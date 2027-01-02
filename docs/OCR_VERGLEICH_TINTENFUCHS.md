# Tintenfuchs-OCR: Einbau + Vergleichstest

## Was gebaut wurde

Tintenfuchs (`LESUNG/Tintenfuchs_0.05.pth`, CRNN: CNN + 2× BiLSTM + CTC) ist jetzt
als wählbare Engine „Tintenfuchs Handschrift (lokal, experimentell)“ neben
Tesseract und TrOCR in der App auswählbar (`src/tintenfuchs.ts`, `App.tsx`).
Das Modell wurde nach ONNX exportiert (`public/models/tintenfuchs.onnx`, 15,4 MB)
und läuft lokal im Browser (onnxruntime-web, WASM-Dateien in `public/ort/`).
Die App segmentiert den Adressblock in Zeilen, jede Zeile wird einzeln gelesen.

## Rekonstruierte Architektur (ohne Trainingscode/Charset-Datei mitgeliefert)

- ConvNet-Kanäle 32→64→128→128→256→256→256(2×2), Conv 11/14 ohne Bias (BatchNorm),
  Pooling (2,2), (2,2), (2,1), (2,1) – aus den Layer-Indizes der Gewichte.
- Sequenz: 2× BiLSTM(256) mit Linear-Projektion, Prediction 352 Klassen.
- Zeichensatz: Index 0 = Blank, 1–95 = ASCII ab Leerzeichen, 96–351 = Unicode ab 192
  (verifiziert: ß=127, ä=132, ö=150; Differenzen passen exakt zu den Codepoints).
- Vorverarbeitung (per Gittertest auf den 32 Testzeilen): Grau, Höhe 40, Breite
  proportional, bilinear, Werte [-1, 1]. CER damit 14,2 % (bei Höhe 32: 33 %).

## Vergleichstest (32 Handschrift-Zeilen `LESUNG/adr_bauFalse/`)

Soll-Texte manuell abgelesen (`scripts/vergleich_gt.json`); beide Engines bekamen
dieselben Zeilenbilder. Reproduzierbar: `node scripts/vergleich_tesseract.mjs`,
danach `python scripts/vergleich_tintenfuchs.py`.

| Engine | CER | Zeilen exakt | PLZ korrekt |
|---|---|---|---|
| **Tintenfuchs** (lokal) | **14,2 %** | 3/32 | **11/15** |
| Tesseract deu+eng (verbaut, unverändert) | 56,4 % | 0/32 | 0/15 |

Einzel­ergebnisse: `scripts/vergleich_tintenfuchs.json`,
`scripts/vergleich_tesseract.json`.

## Einschränkungen

- Tesseract lief unverändert auf den Original-Zeilen-PNGs (kein Upscaling/Binarisieren
  wie in der App-Aufbereitung) – sein CER ist auf Handschrift generell schlecht.
- Tintenfuchs bekam perfekte Zeilenzuschnitte; die Zeilen­segmentierung der App
  auf echten Fotos ist noch nicht gegengeprüft.
- Wenige Soll-Texte sind unsicher abgelesen (z. B. 00005, 00017, 00019, 00022, 00028).
- Modell + WASM (~30 MB) werden beim ersten Einsatz vom eigenen Server geladen;
  danach Browser-Cache. Kein Internet nötig (anders als Tesseract/TrOCR).
- Tintenfuchs bleibt experimentell: Ergebnis immer im Rohtext prüfen, der Parser
  korrigiert nie still.
