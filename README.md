# OCR Videocodierung Erfassung

> **Privat – alle Rechte vorbehalten.** Siehe `LICENSE`. Keine Nutzung, Kopie oder Weitergabe ohne schriftliche Genehmigung.

## Was die App macht

Mobile Web-App (PWA) zum Erfassen von Briefadressen aus Fotos – gedacht für die schnelle Arbeit unterwegs, direkt auf dem Handy:

1. **Foto aufnehmen oder wählen** – Brief fotografieren oder ein vorhandenes Bild laden.
2. **Briefformat schätzen** – aus dem Seitenverhältnis (und optional einem Maß) wird das Format eingegrenzt (z. B. DL/C6, C5, C4). Weil ein Foto allein keine absolute Größe kennt, bleibt das eine Schätzung mit Lage-Hinweis, keine Garantie.
3. **Empfängerbereich zuschneiden** – je nach Lage der Adresse (z. B. Mitte links, Empfängerfeld unten rechts) wird nur der Lesebereich fürs OCR verwendet.
4. **Adresse per OCR lesen** – zwei Engines zur Wahl: Tesseract.js (`deu+eng`, Druckschrift) oder TrOCR Handschrift (experimentell, über Transformers.js). Beim ersten Lauf werden Modell-/Sprachdaten geladen, dafür ist Internet nötig.
5. **Parser + Verzeichnis-Abgleich** – der OCR-Text wird in Empfänger, PLZ, Ort, Straße und Hausnummer zerlegt (normalisiert u. a. `DE`/`D` vor der PLZ, `Str.`, ß/ss und Umlaute) und gegen ein lokales Verzeichnis geprüft. Eindeutige Treffer werden als `AUTO` markiert; Unklares (unbekannte PLZ, ähnliche Straßen, Hausnummer nicht im Verzeichnis) wird rot/gelb angezeigt und **nie still korrigiert** – der Mensch bestätigt.
6. **Korrigieren und sammeln** – Felder sind editierbar. Fälle (inkl. verkleinertem Foto) und Verzeichnis liegen nur lokal im Browser (`localStorage`).
7. **Exportieren** – manuell als JSON (mit Foto) oder CSV (ohne Bilddaten).
8. **Verzeichnis pflegen** – PLZ/Ort/Straße/Hausnummern und Straßen-Aliase per CSV importieren; der Parser nutzt sie sofort.

Das Startverzeichnis enthält nur Testdaten. Für den Echtbetrieb ist ein internes Verzeichnis bzw. der CSV-Import vorgesehen.

## Lokal starten

Voraussetzung: Node.js 20 oder neuer.

```bash
npm install
npm run dev
```

Dann im Browser öffnen:

```text
http://localhost:5173
```

Auf dem Handy im gleichen WLAN die angezeigte Netzwerk-Adresse öffnen, zum Beispiel `http://192.168.1.50:5173`. Kamera und PWA-Installation brauchen auf dem Handy in der Regel HTTPS oder localhost. Für echten Handytest deshalb auf internem Server mit HTTPS bereitstellen oder einen HTTPS-Tunnel nur für Testdaten nutzen.

## Produktions-Build

```bash
npm run build
npm run preview
```

Der Build liegt danach in `dist/` und kann auf einen internen Webserver kopiert werden.

## In Git pushen

Neues leeres Repository auf GitHub, GitLab oder internem Git anlegen, dann:

```bash
git init
git add .
git commit -m "OCR Videocodierung Erfassung"
git branch -M main
git remote add origin <REPO-URL>
git push -u origin main
```

## OCR

- Tesseract.js mit `deu+eng` für Druckschrift und einfache Handschrift-Versuche.
- Tintenfuchs (lokales CRNN-Handschriftmodell, ONNX im Browser, experimentell) – siehe `docs/OCR_VERGLEICH_TINTENFUCHS.md`.
- TrOCR über Transformers.js als experimenteller zweiter Handschrift-Versuch.
- Beim ersten OCR-Lauf werden Modell- und Sprachdaten geladen, Internet nötig.
- Fälle, Verzeichnis und verkleinerte Fotos liegen lokal im Browser (`localStorage`). Export als JSON oder CSV ist manuell.
- Das Startverzeichnis ist nur Testdatenbank. Reale Adressen kommen aus der BW-Adressdatenbank (OpenStreetMap, nur Adressen): Sie wird automatisch pro PLZ-Bereich geladen und lokal zwischengespeichert — die Datendateien selbst liegen **nicht** im Git, nur die Beschreibung in [`docs/ADRESSDATENBANK.md`](docs/ADRESSDATENBANK.md). Fallback: Adressdatei manuell wählen oder CSV-Import unten.

## CSV-Import

Verzeichnis:

```text
70173;Stuttgart;Königstraße;5,7,9
```

Alias:

```text
70173;alias;Alte Königallee;Königstraße
```
