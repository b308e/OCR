# OCR Videocodierung Erfassung

Mobile Erfassungs-App für Briefadressen: Foto aufnehmen, Briefformat aus Seitenverhältnis schätzen, Empfängerbereich zuschneiden, Adresse per OCR zu lesen versuchen, Parser-Ergebnis korrigieren und Fälle lokal sammeln.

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
- TrOCR über Transformers.js als experimenteller zweiter Handschrift-Versuch.
- Beim ersten OCR-Lauf werden Modell- und Sprachdaten geladen, Internet nötig.
- Fälle, Verzeichnis und verkleinerte Fotos liegen lokal im Browser (`localStorage`). Export als JSON oder CSV ist manuell.
- Das Startverzeichnis ist nur Testdatenbank. Reale Adressen brauchen internes Verzeichnis oder CSV-Import.

## CSV-Import

Verzeichnis:

```text
70173;Stuttgart;Königstraße;5,7,9
```

Alias:

```text
70173;alias;Alte Königallee;Königstraße
```
