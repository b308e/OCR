# BW-Adressdatenbank (OpenStreetMap, nur Adressen)

> Diese Beschreibung liegt im Git. **Die Datendateien selbst liegen NICHT im Git**
> (per `.gitignore` ausgeschlossen: `public/adressen/`) — sie werden lokal erzeugt
> und neben der App bereitgestellt. Dadurch bleibt das Repository klein und die
> Adressdaten lassen sich unabhängig aktualisieren.

Adressdaten: © OpenStreetMap-Mitwirkende, lizenziert unter der ODbL
(https://www.openstreetmap.org/copyright). Die Attribution erfolgt in der App
an der Statusanzeige der Adressdatenbank.

## Was die Datenbank enthält

Nur Adressen, keine Karte: PLZ, Ort, Straße, Hausnummer sowie Breiten-/Längengrad
für Baden-Württemberg (das Geofabrik-Extract enthält an den Rändern auch wenige
Nachbar-PLZ — das ist gewollt und nützlich an Landesgrenzen).

- Quelle: Geofabrik-Extract `baden-wuerttemberg-latest.osm.pbf`
  (zuletzt geprüft 26.12.2026: 657.691.337 Bytes ≈ 658 MB)
- Gefiltert werden alle Objekte (Knoten, Wege, Relationen) mit `addr:*`-Tags.
  Ausgeschlossen: `addr:interpolation`-Wege (ihre Endpunkte sind echte Adressen
  und kommen als eigene Objekte vor).
- Es zählen Adressen mit Straße; Hausnummer darf fehlen (dann ist die Straße
  im Verzeichnis bekannt, die Hausnummer aber „unbekannt“ statt falsch).
- Fehlende PLZ werden, wenn möglich, aus einem anderen Datensatz mit gleicher
  Orts-/Straßen-/Hausnummer-Kombination ergänzt; ohne PLZ wird der Satz verworfen,
  weil die App-Dateien nach PLZ organisiert sind.
- Dubletten (gleiche PLZ/Ort/Straße/Hausnummer) werden entfernt; `;` und Zeilen-
  umbrüche in Namen werden durch Leerzeichen ersetzt.

Größenordnung nur-Adressen BW: ca. 2–2,8 Mio. Datensätze, als CSV ca. 110–160 MB,
gzip ca. 30–45 MB (gesamt, aufgeteilt s. u.).

Stand der letzten Erzeugung (Extract vom 26.12.2026, erzeugt am 27.12.2026):
**2.554.653 Adressen** (257.523 Objekte ohne ermittelbare PLZ verworfen;
Koordinaten liegen für die Adress-Knoten vor, bei Gebäude-Wegen aus der
Vereinfachung leer) in **121 PLZ-Dateien**, gesamt **9,4 MiB** gzip.

## Dateiformat (Ablage neben der App)

Pro PLZ-Bereich (erste 3 PLZ-Stellen) eine gzip-komprimierte CSV-Datei:

```text
public/adressen/bw-701.csv.gz      (PLZ 701xx–709xx)
public/adressen/bw-760.csv.gz      (PLZ 760xx–769xx)
...
```

`public/` wird von Vite bei jedem Build nach `dist/` kopiert — die Dateien
liegen damit lokal im gebauten Stand bzw. können auf einen internen Server
neben die App gestellt werden. Einzelne Dateien sind typischerweise
ca. 0,5–2 MB (gzip).

Inhalt je Zeile (Semikolon-getrennt, UTF-8, ohne Kopfzeile):

```text
70173;Stuttgart;Königstraße;5;48.778445;9.180703
```

Felder: `plz;ort;strasse;hausnummer;breitengrad;laengengrad`
(Leer bei Wegeobjekten ohne abgeleitete Koordinate).

## Erzeugung (Download → Filter → Dateien)

Einmalig bzw. bei Aktualisierung (z. B. vierteljährlich) ausführen:

1. Extract herunterladen:

   ```powershell
   curl.exe -L -o bw.osm.pbf https://download.geofabrik.de/europe/germany/baden-wuerttemberg-latest.osm.pbf
   ```

2. Filtern und aufteilen — Beispiel mit Python + PyOsmium
   (`pip install osmium`, Python ≥ 3.10; alternativ geht auch das
   `osmium`-Kommandozeilenwerkzeug mit Tags-Filter):

   ```python
   import gzip, csv, os, io
   import osmium

   OUT = 'public/adressen'
   os.makedirs(OUT, exist_ok=True)
   recs = {}  # (plz, ort.lower, strasse.lower, hausnr.lower) -> Zeile

   def clean(s): return ' '.join((s or '').replace(';', ' ').split())

   class H(osmium.SimpleHandler):
       def add(self, obj, lon='', lat=''):
           t = obj.tags
           if 'addr:interpolation' in t: return
           plz = clean(t.get('addr:postcode', ''))
           ort = clean(t.get('addr:city', ''))
           strasse = clean(t.get('addr:street', ''))
           hnr = clean(t.get('addr:housenumber', ''))
           if not strasse: return
           if plz and len(plz) != 5: return
           recs[(plz, ort.lower(), strasse.lower(), hnr.lower())] = \
               [plz, ort, strasse, hnr, lat, lon]
       def node(self, n):
           if n.tags and 'addr:street' in n.tags:
               self.add(n, f'{n.location.lon:.6f}', f'{n.location.lat:.6f}')
       def way(self, w):
           if w.tags and 'addr:street' in w.tags: self.add(w)
       def relation(self, r):
           if r.tags and 'addr:street' in r.tags: self.add(r)

   H().apply_file('bw.osm.pbf', locations=False)

   # Fehlende PLZ aus gleicher Orts-/Straßen-/Hausnummer-Kombination ergänzen
   by_key = {}
   for (plz, ort, strasse, hnr), v in recs.items():
       if plz: by_key[(ort, strasse, hnr)] = plz
   rows = []
   for (plz, ort, strasse, hnr), v in recs.items():
       if not plz:
           plz2 = by_key.get((ort, strasse, hnr), '')
           if not plz2: continue
           v = [plz2, *v[1:]]
       rows.append(v)
   rows.sort(key=lambda r: (r[0], r[2].lower(), r[3].lower()))

   # Je 3-stelligem PLZ-Präfix eine .csv.gz schreiben
   files = {}
   for r in rows: files.setdefault(r[0][:3], []).append(r)
   for prefix, data in sorted(files.items()):
       buf = io.StringIO(newline='')
       csv.writer(buf, delimiter=';', lineterminator='\n').writerows(data)
       with gzip.open(os.path.join(OUT, f'bw-{prefix}.csv.gz'), 'wt', encoding='utf-8') as f:
           f.write(buf.getvalue())
   print(f'{len(rows)} Adressen in {len(files)} PLZ-Dateien')
   ```

3. Ergebnis prüfen (`public/adressen/` enthält `bw-*.csv.gz`),
   danach wie beschrieben bereitstellen. Die `.osm.pbf` und das
   Erzeugungsskript bleiben außerhalb des Repos.

## Wie die App die Daten nutzt

Implementierung: `src/adressDB.ts`, eingebunden in `src/App.tsx`.

1. **Automatisch laden (Normalfall):** Sobald im Adresstext eine 5-stellige PLZ
   erkannt wird (beim Tippen, nach OCR oder spätestens beim „Analysieren“),
   lädt die App die Datei zur PLZ (`adressen/bw-<PLZ3>.csv.gz`) vom selben
   Server, entpackt sie im Browser (`DecompressionStream`) und mischt die
   Straßen/Hausnummern in das Prüfverzeichnis. Der Ladezustand steht in der
   Anzeige „Verzeichnis + Aliasliste“.
2. **Zwischenspeicherung:** Geladene Bereiche werden (a) im RAM der Sitzung und
   (b) dauerhaft in IndexedDB (`ocr-adressdaten`) gespeichert. Danach ist der
   Bereich offline verfügbar; beim nächsten Start werden gespeicherte Bereiche
   automatisch wiederhergestellt. Es wird `navigator.storage.persist()` versucht.
3. **Manueller Fallback:** Schlägt das automatische Laden fehl (keine Datei
   neben der App) oder soll eine eigene Datei genutzt werden, kann im
   Verzeichnis-Bereich eine `.csv`/`.csv.gz` vom Gerät gewählt werden
   (wird ebenfalls lokal gespeichert).
4. **Abgleich-Prinzip:** Die Daten ändern nur das Verzeichnis, gegen das der
   bestehende Parser prüft. Es wird weiterhin **nichts automatisch korrigiert** —
   Unklares bleibt markiert und muss bestätigt werden.
5. **Aktualisieren:** Neue Datendateien erzeugen, `DATA_VERSION` in
   `src/adressDB.ts` erhöhen (z. B. `v1` → `v2`) und die App neu bereitstellen.
   Handys erkennen die neue Version und laden die Bereiche frisch; alte
   Zwischenspeicherungen der Vorgängerversion werden ignoriert.
6. **Hinweise:** Die App muss vom Server laufen (HTTPS oder localhost),
   damit der Browser die Dateien laden und im IndexedDB speichern darf.
   Liegen die Dateien nicht im `adressen`-Ordner neben der App, erscheint
   eine Fehlermeldung mit dem Fallback-Hinweis (Button „Adressdatei wählen“).
