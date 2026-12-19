<p align="center"><img src="assets/icon.svg" alt="AEB HA Wrapped" width="120"></p>

# AEB HA Wrapped 🎁

Ein Jahresrückblick für dein Home Assistant Dashboard im Stil von „Spotify Wrapped“: Story-Slides mit Zählanimationen, Ranglisten und „Awards“.
*English: a Spotify-Wrapped-style year in review for Home Assistant (UI auto-switches to English).*

**Was wird ausgewertet?**

| Bereich | Inhalt |
|---|---|
| 💡 Lichter & 🔌 Schalter | Laufzeit gesamt/pro Tag, Top-5, Lieblingsstunde, hellster Raum, längste Dauer am Stück, Schaltvorgänge, Rekordtag, nie benutzte Geräte |
| ⚡ Energie | Netzbezug, Kosten, Tages-/Monatsrekord, Solar (Autarkie, Eigenverbrauch, Einspeisung), Stromfresser-Top-5 mit Geräte-Hierarchie, nicht zugeordneter Verbrauch, Gas & Wasser |
| 🌡️ Temperaturen | Bis zu 3 Karten: **Innen**, **Außen**, **Gesamt** – Höchst-/Tiefstwert mit Sensor und Zeitpunkt, Durchschnitt, außen zusätzlich Sommer-/Hitze-/Frost-/Eistage |
| 🤖 Automationen | Auslösungen gesamt/pro Tag, Top-Automationen, Rekordtag, erste Auslösung des Jahres, nie gelaufene Automationen |
| 🛡️ Backups | Anzahl (auto/manuell), Gesamtgröße, größtes Backup, längste Pause, verschlüsselt, erfolgreiche/fehlgeschlagene Läufe |
| 🟢 Uptime | Verfügbarkeit in %, Neustarts, längste Laufzeit, Ø zwischen Neustarts |
| ⬆️ Updates | installierte Updates, **Zeit zwischen Verfügbarkeit und Installation** (Ø, Median, schnellstes/langsamstes), noch offene Updates |

Alles wird **im Browser** aus den Verlaufsdaten von Home Assistant berechnet – es verlässt nichts dein Netzwerk.

## Installation (HACS)

1. HACS → ⋮ → *Benutzerdefinierte Repositories* → `https://github.com/aebgit/ha-wrapped` einfügen, Kategorie **Dashboard**.
2. „AEB HA Wrapped“ installieren und die Home Assistant-Seite neu laden (HACS legt die Ressource `/hacsfiles/ha-wrapped/ha-wrapped.js` automatisch an).
   (Manuell: `dist/ha-wrapped.js` nach `/config/www/` kopieren und unter *Einstellungen → Dashboards → Ressourcen* als `/local/ha-wrapped.js` (JavaScript-Modul) hinzufügen.)

Für die Aufnahme in den offiziellen HACS-Store: Release mit Tag erstellen, Repo-Beschreibung und Topics (`home-assistant`, `hacs`, `lovelace`) setzen und einen PR gegen `hacs/default` öffnen. Die GitHub-Action in `.github/workflows` validiert das Repo.

## ⚠️ Wichtig: Recorder-Aufbewahrung

Lichter, Schalter, Automationen und Updates werden aus dem **Verlauf (Recorder)** gelesen. Standard ist `purge_keep_days: 10` – dann gibt es nur 10 Tage Daten. Für einen echten Jahresrückblick:

```yaml
recorder:
  purge_keep_days: 400
```

(Die Datenbank wächst dadurch; ggf. `exclude:` für unwichtige Entitäten nutzen.) Die Card zeigt auf dem ersten Slide an, ab wann Daten vorliegen. Backups stammen aus der Backup-Integration – Backups, die deine Aufbewahrungsregel schon gelöscht hat, fehlen.

## Verwendung

> Umstieg von der früheren Version „Year Wrapped Card“: Der alte Kartentyp `custom:year-wrapped-card` funktioniert weiter, solange die neue Datei als Ressource geladen ist. Die alte Ressource (`ha-year-wrapped-card.js`) bitte entfernen.

```yaml
type: custom:aeb-ha-wrapped-card
```

Die Card zeigt eine Vorschaukachel; Tippen öffnet den Rückblick als Vollbild-Story (Tippen rechts/links = vor/zurück, gedrückt halten = Pause, `Esc` = schließen). Das Ergebnis wird 6 Stunden im Browser zwischengespeichert.

### Optionen

| Option | Standard | Beschreibung |
|---|---|---|
| `title` | – | Eigener Titel auf Intro-Slide/Kachel |
| `year` | aktuelles Jahr | Auszuwertendes Jahr |
| `language` | `auto` | `auto`, `de`, `en` |
| `sections` | alle | Liste aus `lights`, `switches`, `energy`, `temperature`, `automations`, `backups`, `uptime`, `updates` |
| `include_entities` | – | Nur diese Lichter/Schalter (Wildcards `*` möglich) |
| `exclude_entities` | – | **Ignorieren:** einzelne Entitäten (Wildcards `*` möglich). Wirkt auf Schaltvorgänge, Einschaltdauer, Automationen, Updates – **nicht** auf Energie |
| `exclude_labels` | – | **Ignorieren:** Geräte/Entitäten mit diesen **Labels** (Name oder ID). Gleicher Geltungsbereich wie oben – **nicht** Energie |
| `temperature_rooms_indoor` | – | Innenräume: alle Thermometer (`device_class: temperature`) in diesen Räumen bilden die Karte „Innen“ (Raum-Name oder -ID) |
| `temperature_rooms_outdoor` | – | Außenbereiche: bilden die Karte „Außen“. Gibt es innen und außen, kommt „Gesamt“ dazu |
| `temperature_valid_min` / `temperature_valid_max` | `-60` / `70` | Gültiger Bereich in °C – Messwerte außerhalb (Sensorfehler) werden ignoriert |
| `exclude_groups` | `true` | Licht-/Schaltergruppen ignorieren (sonst doppelt gezählt) |
| `include_hidden` | `false` | Versteckte/Diagnose-Entitäten einbeziehen |
| `uptime_entity` | auto | Timestamp-Sensor mit Startzeit, z. B. `sensor.uptime` |
| `backup_event_entity` | `event.backup_automatic_backup` | Für Zähler erfolgreicher/fehlgeschlagener Backup-Läufe |
| `energy_price_per_kwh` | – | Ersatzpreis, falls im Energie-Dashboard weder Kosten-Sensor noch Preis hinterlegt ist |
| `restart_downtime_minutes` | `3` | Geschätzte Ausfallzeit je Neustart (für die Uptime-Quote) |
| `automation_seconds_saved` | `10` | Annahme für die „gesparte Handarbeit“-Rechnung |
| `cache_minutes` | `360` | Dauer des Browser-Caches |
| `slide_duration` | `5` | Anzeigedauer pro Slide in Sekunden (2–60), auch im Karteneditor einstellbar |
| `concurrency` | `3` | Parallele Abfragen an den Recorder |

### Geräte per Label ausschließen

1. *Einstellungen → Bereiche, Labels & Zonen → Labels*: Label anlegen, z. B. „Wrapped ignorieren“.
2. Label an Entitäten **oder Geräte** hängen (Mehrfachauswahl in der Entitäten-/Geräteliste).
3. In der Card eintragen (Name oder ID, mehrere möglich – oder im Karteneditor auswählen):

```yaml
type: custom:aeb-ha-wrapped-card
exclude_labels:
  - Wrapped ignorieren
  - privat
```

**Was wird ignoriert?** Ignorierte Geräte zählen nicht bei **Anzahl der Schaltvorgänge** und **Einschaltdauer** (Lichter/Schalter) und außerdem nicht bei Automationen und Updates. Der **Energieverbrauch ist ausdrücklich nicht betroffen**: Ein ignoriertes Gerät erscheint weiterhin in der Stromfresser-Liste und in den Energie-Summen. Ein Label am Gerät gilt für alle seine Entitäten. Wird ein Label nicht gefunden, steht ein Hinweis auf dem letzten Slide.

Beispiel:

```yaml
type: custom:aeb-ha-wrapped-card
title: Familie Müller
year: 2026
exclude_entities:
  - light.test_*
  - switch.*_energy
sections: [lights, switches, automations, updates]
```

## Voraussetzungen & Grenzen

- **Temperatur:** Du gibst Räume an (im Karteneditor per Raumauswahl), und alle dortigen Thermometer werden genutzt – egal ob die Entität oder ihr Gerät dem Raum zugeordnet ist. Grundlage ist die **Langzeitstatistik** (stündliche Min/Max/Mittel-Werte); der Sensor braucht `state_class: measurement`, eine lange Recorder-Aufbewahrung ist nicht nötig. Sommertage (≥ 25 °C), Hitzetage (≥ 30 °C), Frosttage (Tagestief < 0 °C) und Eistage (Tageshoch < 0 °C) werden über alle Außen-Thermometer zusammengefasst.

- **Energie:** nutzt die Konfiguration des Energie-Dashboards (`energy/get_prefs`) und die **Langzeitstatistik** – dafür ist *keine* lange Recorder-Aufbewahrung nötig. Geräte mit `included_in_stat` werden nicht doppelt gezählt. Kosten kommen aus dem Kosten-Sensor, sonst aus festem/Entitäts-Preis des Dashboards, sonst aus `energy_price_per_kwh`.

- **Uptime:** benötigt die Integration *Uptime* (`sensor.uptime`) oder einen anderen Timestamp-Sensor mit Startzeit. Die Ausfallzeit pro Neustart wird geschätzt (siehe `restart_downtime_minutes`), die Quote ist daher eine Näherung.
- **Backups:** benötigt Admin-Rechte (WebSocket `backup/info`). Für Nicht-Admins entfällt der Bereich.
- **Updates:** Wartezeit = Zeit von der ersten Anzeige *genau der installierten Version* bis zur Installation. Updates, die schon vor Jahresbeginn offen waren, zählen als installiert, fließen aber nicht in die Wartezeit ein.
- **Automationen:** gezählt werden Änderungen von `last_triggered` im Verlauf (Fallback: Logbuch).
- Kurze `unavailable`-Phasen (< 15 min, z. B. HA-Neustart) werden bei Lichtern/Schaltern überbrückt.
- Zeiten (Stunde, Wochentag) beziehen sich auf die Zeitzone deines Browsers.

## Entwicklung

```bash
TZ=Europe/Berlin node test/run-tests.js    # Unit- & Integrationstests mit Mock-hass
python3 -m http.server                      # dann demo.html öffnen (Demo mit Fake-Daten)
```

Keine Build-Schritte, keine Abhängigkeiten.
