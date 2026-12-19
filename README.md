# Year Wrapped Card 🎁

Ein Jahresrückblick für dein Home Assistant Dashboard im Stil von „Spotify Wrapped“: Story-Slides mit Zählanimationen, Ranglisten und „Awards“.
*English: a Spotify-Wrapped-style year in review for Home Assistant (UI auto-switches to English).*

**Was wird ausgewertet?**

| Bereich | Inhalt |
|---|---|
| 💡 Lichter & 🔌 Schalter | Laufzeit gesamt/pro Tag, Top-5, Lieblingsstunde, hellster Raum, längste Dauer am Stück, Schaltvorgänge, Rekordtag, nie benutzte Geräte |
| 🤖 Automationen | Auslösungen gesamt/pro Tag, Top-Automationen, Rekordtag, erste Auslösung des Jahres, nie gelaufene Automationen |
| 🛡️ Backups | Anzahl (auto/manuell), Gesamtgröße, größtes Backup, längste Pause, verschlüsselt, erfolgreiche/fehlgeschlagene Läufe |
| 🟢 Uptime | Verfügbarkeit in %, Neustarts, längste Laufzeit, Ø zwischen Neustarts |
| ⬆️ Updates | installierte Updates, **Zeit zwischen Verfügbarkeit und Installation** (Ø, Median, schnellstes/langsamstes), noch offene Updates |

Alles wird **im Browser** aus den Verlaufsdaten von Home Assistant berechnet – es verlässt nichts dein Netzwerk.

## Installation (HACS)

1. Repository auf GitHub veröffentlichen (Ordnerstruktur wie hier, Datei in `dist/`).
2. HACS → ⋮ → *Benutzerdefinierte Repositories* → URL einfügen, Kategorie **Dashboard**.
3. „Year Wrapped Card“ installieren und Home Assistant-Seite neu laden.
   (Manuell: `dist/ha-year-wrapped-card.js` nach `/config/www/` kopieren und unter *Einstellungen → Dashboards → Ressourcen* als `/local/ha-year-wrapped-card.js` (JavaScript-Modul) hinzufügen.)

Für die Aufnahme in den offiziellen HACS-Store: Release mit Tag erstellen, Repo-Beschreibung und Topics (`home-assistant`, `hacs`, `lovelace`) setzen und einen PR gegen `hacs/default` öffnen. Die GitHub-Action in `.github/workflows` validiert das Repo.

## ⚠️ Wichtig: Recorder-Aufbewahrung

Lichter, Schalter, Automationen und Updates werden aus dem **Verlauf (Recorder)** gelesen. Standard ist `purge_keep_days: 10` – dann gibt es nur 10 Tage Daten. Für einen echten Jahresrückblick:

```yaml
recorder:
  purge_keep_days: 400
```

(Die Datenbank wächst dadurch; ggf. `exclude:` für unwichtige Entitäten nutzen.) Die Card zeigt auf dem ersten Slide an, ab wann Daten vorliegen. Backups stammen aus der Backup-Integration – Backups, die deine Aufbewahrungsregel schon gelöscht hat, fehlen.

## Verwendung

```yaml
type: custom:year-wrapped-card
```

Die Card zeigt eine Vorschaukachel; Tippen öffnet den Rückblick als Vollbild-Story (Tippen rechts/links = vor/zurück, gedrückt halten = Pause, `Esc` = schließen). Das Ergebnis wird 6 Stunden im Browser zwischengespeichert.

### Optionen

| Option | Standard | Beschreibung |
|---|---|---|
| `title` | – | Eigener Titel auf Intro-Slide/Kachel |
| `year` | aktuelles Jahr | Auszuwertendes Jahr |
| `language` | `auto` | `auto`, `de`, `en` |
| `sections` | alle | Liste aus `lights`, `switches`, `automations`, `backups`, `uptime`, `updates` |
| `include_entities` | – | Nur diese Lichter/Schalter (Wildcards `*` möglich) |
| `exclude_entities` | – | Entitäten ausschließen (Wildcards, gilt auch für Automationen/Updates) |
| `exclude_groups` | `true` | Licht-/Schaltergruppen ignorieren (sonst doppelt gezählt) |
| `include_hidden` | `false` | Versteckte/Diagnose-Entitäten einbeziehen |
| `uptime_entity` | auto | Timestamp-Sensor mit Startzeit, z. B. `sensor.uptime` |
| `backup_event_entity` | `event.backup_automatic_backup` | Für Zähler erfolgreicher/fehlgeschlagener Backup-Läufe |
| `restart_downtime_minutes` | `3` | Geschätzte Ausfallzeit je Neustart (für die Uptime-Quote) |
| `automation_seconds_saved` | `10` | Annahme für die „gesparte Handarbeit“-Rechnung |
| `cache_minutes` | `360` | Dauer des Browser-Caches |
| `slide_duration` | `7` | Sekunden pro Slide |
| `concurrency` | `3` | Parallele Abfragen an den Recorder |

Beispiel:

```yaml
type: custom:year-wrapped-card
title: Familie Müller
year: 2026
exclude_entities:
  - light.test_*
  - switch.*_energy
sections: [lights, switches, automations, updates]
```

## Voraussetzungen & Grenzen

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
