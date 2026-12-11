# CAM-Prozessor – STEP → G-Code für GRBL

Browserbasierter 2,5D-CAM-Prozessor: 3D-Modell (STEP) laden, Nullpunkt setzen, Operationen
grafisch festlegen und G-Code für eine 3-Achs-Fräse mit GRBL 1.1 erzeugen.
Alles läuft lokal im Browser, es werden keine Daten hochgeladen.

## Starten

Das Projekt besteht nur aus statischen Dateien. Es genügt, den Ordner über einen beliebigen
Webserver auszuliefern (nginx, Apache, Caddy …), zum Beispiel lokal:

```sh
python3 -m http.server 8080    # danach http://localhost:8080 öffnen
```

Ein Webserver ist nötig, weil der STEP-Import (OpenCascade als WebAssembly) nicht über `file://` läuft.
Die Dateien verwenden nur relative Pfade und funktionieren daher auch in einem Unterverzeichnis.

## Ablauf

1. **STEP öffnen** (oder Datei in die Ansicht ziehen). Die Genauigkeit der Tessellierung ist wählbar.
2. **Ausrichten**: Das Modell wird so gefräst, wie es in der Ansicht liegt (+Z = Spindelseite).
   Mit „X/Y/Z +90°“ drehen oder eine ebene Fläche wählen und „Gewählte Fläche nach oben“.
3. **Rohteil**: Aufmaß rundum, oben und unten.
4. **Werkstück-Nullpunkt (G54)**: Vorgabe (Rohteil/Bauteil, Ecke/Mitte, Ober-/Unterkante)
   oder „Punkt im Modell wählen“: fängt Eckpunkte und Bohrungsmitten.
5. **Werkzeuge** anlegen (Nummer, Typ, Ø, Drehzahl, Vorschübe, Zustellung). Die Werkzeugliste wird im Browser gespeichert.
6. **Operationen**: Flächen im Modell anklicken (Strg/Shift für mehrere) und eine Operation hinzufügen.
   Die gewählten Flächen werden übernommen. Werkzeugwege werden sofort berechnet und angezeigt.
7. **Simulation**: Mit Schieberegler/Play das Werkzeug abfahren, optional mit Materialabtrag (Höhenfeld).
8. **G-Code**: Vorschau oder Herunterladen (eine Datei mit M0-Pause beim Werkzeugwechsel oder je Werkzeug eine Datei).

## Operationen

| Operation | Geometrie | Verhalten |
|---|---|---|
| **Planen** | keine | Zickzack über das ganze Rohteil, von Rohteil-OK bis Bauteil-OK (oder eingegebener Abtrag). |
| **Tasche** | waagrechte Bodenfläche(n) | Räumt von Rohteil-OK bis zum Boden aus. Inseln und offene Seiten werden aus dem Modell erkannt: Das Werkzeug verletzt auf keiner Ebene Material oberhalb der Zustellung. Konzentrische Bahnen von innen nach außen, Rampen- oder senkrechtes Eintauchen, Aufmaß Wand/Boden. |
| **Kontur** | Wandflächen *oder* waagrechte Fläche *oder* „Bauteil-Außenkontur“ | Werkzeugradius wird automatisch auf der Luftseite angesetzt (außen/innen erkannt). Die Tiefe ergibt sich aus den Wänden, Durchstich und Haltestege sind einstellbar. Die Außenkontur berücksichtigt Überhänge (Silhouette je Zustellung). |
| **Bohren** | Bohrungswände oder Durchmesser-Filter | Bohrungen werden automatisch erkannt (senkrechte Zylinder ≥ 350°). Bohren mit optionalem Spanbruch oder Helix-Fräsen mit Schaftfräser. Durchgangsbohrungen bekommen Durchstich + Bohrerspitze. |

Fräsrichtung: Gleichlauf/Gegenlauf (rechtsdrehende Spindel M3).

## G-Code (GRBL 1.1)

* `G90 G94 G17 G21`, `G54`, nur `G0`/`G1`/`G4`. Bohrzyklen (G81–G83) werden aufgelöst, weil GRBL sie nicht kennt.
* Kein `M6` (von GRBL nicht unterstützt): Werkzeugwechsel = `M5`, Rückzug, Kommentar, `M0`.
  Nach dem Wechsel Z neu antasten und Zyklusstart drücken.
* Kommentare ohne Umlaute, Zeilen ≤ 80 Zeichen.
* Alle Koordinaten beziehen sich auf den gewählten Nullpunkt. Auf der Maschine G54 an genau diesem Punkt setzen.

## Grenzen

* 2,5D: senkrechte Wände und waagrechte Böden werden exakt gefräst. Schrägen/Freiformflächen werden
  nur stufenweise (je Zustellung) angenähert, ohne 3D-Schlichten.
* Werkzeugtypen: Schaftfräser (flach) und Bohrer.
* Die Werkzeugwege bitte immer in der Simulation prüfen und den ersten Lauf vorsichtig fahren
  (Vorschub-Override, Luftlauf über dem Werkstück).

## Aufbau

```
index.html           Oberfläche
css/style.css
js/main.js           Zustand, UI, Ablauf
js/model.js          STEP-Modell: Flächenanalyse, Bohrungserkennung, Z-Schnitte
js/geom.js           2D-Polygonoperationen (Clipper)
js/ops.js            Werkzeugwege: Planen, Tasche, Kontur, Bohren
js/gcode.js          GRBL-Postprozessor
js/sim.js            Materialabtrags-Simulation (Höhenfeld)
js/viewer.js         3D-Ansicht (Three.js)
js/occt-worker.js    STEP-Import im Web-Worker
vendor/              three.js r160, occt-import-js 0.0.23 (OpenCascade), Clipper 6.4.2
```

## Lizenz

Der eigene Code des CAM-Prozessors steht unter der MIT-Lizenz (siehe `LICENSE`), © 2026 Sebastian Neu.
Die Bibliotheken in `vendor/` behalten ihre eigenen Lizenzen:

* three.js: MIT
* Clipper: Boost Software License 1.0
* occt-import-js / OpenCascade: LGPL-2.1

Details, Quellen und die Lizenztexte stehen in `THIRD-PARTY-NOTICES.md` und im Ordner `licenses/`.
