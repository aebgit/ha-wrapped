// Ausführen mit:  TZ=Europe/Berlin node test/run-tests.js
const assert = require("node:assert/strict");
globalThis.window = globalThis;
globalThis.HTMLElement = class {};
globalThis.customElements = { get: () => undefined, define() {} };
globalThis.navigator = { language: "de-DE" };

const C = require("../dist/ha-year-wrapped-card.js");
const { createMockHass, richFixture } = require("./mock-hass.js");

const H = 3600000, D = 86400000, MIN = 60000;
const Y = new Date().getFullYear() - 1; // vollständig vergangenes Jahr -> deterministisch
const L = (...a) => new Date(Y, ...a).getTime();
const start = L(0, 1), end = L(0, 1) + 365 * D; // Jahr ist nur "ungefähr" 365 Tage – nutzen echte Grenzen:
const yEnd = new Date(Y + 1, 0, 1).getTime();
let passed = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log("✓", name); }, (e) => { console.error("✗", name, "\n ", e.message); process.exitCode = 1; });
const approx = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} ≉ ${b}`);

(async () => {
  /* ---------- Lichter ---------- */
  await ok("analyzeOnOff: Dauer, Zähler, Monatsgrenze, Überbrückung", () => {
    const rows = [
      { s: "off", t: start },
      { s: "on", t: L(2, 1, 8) }, { s: "off", t: L(2, 1, 10) },          // 2 h
      { s: "on", t: L(2, 31, 23) }, { s: "off", t: L(3, 1, 1) },         // 2 h über Monatsgrenze
      { s: "on", t: L(5, 1, 20) },
      { s: "unavailable", t: L(5, 1, 20, 30) }, { s: "on", t: L(5, 1, 20, 35) }, // 5 min Lücke -> überbrückt
      { s: "off", t: L(5, 1, 22) },                                       // 2 h
    ];
    const r = C.analyzeOnOff(rows, start, yEnd);
    approx(r.onMs, 6 * H, 1, "onMs");
    assert.equal(r.ons, 3); assert.equal(r.offs, 3);
    approx(r.longestMs, 2 * H, 1, "longest");
    approx(r.hour[8] + r.hour[9], 2 * H, 1, "hour 8/9");
    approx(r.hour[23] + r.hour[0], 2 * H, 1, "hour 23/0");
    approx(r.month[2] + r.month[3], 4 * H, 1, "month Mar/Apr");
  });

  await ok("analyzeOnOff: Zustand 'on' seit Vorjahr", () => {
    const rows = [{ s: "on", t: start }, { s: "off", t: L(0, 2, 6) }];
    const r = C.analyzeOnOff(rows, start, yEnd);
    approx(r.onMs, 30 * H, 1); assert.equal(r.ons, 0); assert.equal(r.offs, 1); approx(r.longestMs, 30 * H, 1);
  });

  await ok("analyzeOnOff: laufend bis Jahresende, unavailable ohne Brücke zählt nicht", () => {
    const rows = [
      { s: "off", t: start }, { s: "on", t: yEnd - 10 * H },
      { s: "unavailable", t: yEnd - 5 * H },
    ];
    const r = C.analyzeOnOff(rows, start, yEnd);
    approx(r.onMs, 5 * H, 1);
    assert.equal(r.ons, 1);
  });

  await ok("addInterval über viele Tage (Sommer-/Winterzeit) summiert exakt", () => {
    const r = C.analyzeOnOff([{ s: "on", t: start }], start, yEnd);
    approx(r.onMs, yEnd - start, 1);
    approx(sum(r.hour), yEnd - start, 1);
    approx(sum(r.month), yEnd - start, 1);
  });

  await ok("mergeParts: Duplikate Baseline entfernt, Ausfall behält Baseline", () => {
    const ch = [[0, 100], [100, 200], [200, 300]];
    const p = [[{ s: "off", t: 0 }, { s: "on", t: 50 }], [{ s: "on", t: 100 }, { s: "off", t: 150 }], [{ s: "off", t: 200 }]];
    assert.deepEqual(C.mergeParts(p, ch).map((r) => r.t), [0, 50, 150]);
    // Chunk 1 ausgefallen: Baseline von Chunk 2 muss erhalten bleiben
    assert.deepEqual(C.mergeParts([p[0], null, p[2]], ch).map((r) => r.t), [0, 50, 200]);
  });

  /* ---------- Updates ---------- */
  await ok("analyzeUpdateEntity: Wartezeiten", () => {
    const a = (i, l) => ({ installed_version: i, latest_version: l });
    const rows = [
      { s: "off", t: start, a: a("2025.1", "2025.1") },
      { s: "on", t: L(1, 3, 10), a: a("2025.1", "2025.2") },
      { s: "on", t: L(1, 3, 12), a: a("2025.2", "2025.2") },         // installiert nach 2 h
      { s: "off", t: L(1, 3, 12, 1), a: a("2025.2", "2025.2") },
      { s: "on", t: L(2, 5, 9), a: a("2025.2", "2025.3") },
      { s: "off", t: L(2, 10, 9), a: a("2025.3", "2025.3") },        // 5 Tage
      { s: "on", t: L(3, 1, 9), a: a("2025.3", "2025.4.0") },
      { s: "on", t: L(3, 3, 9), a: a("2025.3", "2025.4.1") },        // neuere Version erscheint
      { s: "off", t: L(3, 4, 9), a: a("2025.4.1", "2025.4.1") },     // 1 Tag seit 4.1
    ];
    const r = C.analyzeUpdateEntity(rows, start, yEnd);
    assert.equal(r.installs.length, 3);
    assert.deepEqual(r.installs.map((i) => Math.round(i.waitMs / MIN)), [120, 5 * 1440, 1440]);
  });

  await ok("analyzeUpdateEntity: bereits vor Jahresbeginn offen -> Wartezeit unbekannt", () => {
    const a = (i, l) => ({ installed_version: i, latest_version: l });
    const rows = [{ s: "on", t: start, a: a("1", "2") }, { s: "off", t: L(0, 5), a: a("2", "2") }];
    const r = C.analyzeUpdateEntity(rows, start, yEnd);
    assert.equal(r.installs.length, 1); assert.equal(r.installs[0].waitMs, null);
  });

  await ok("analyzeUpdateEntity: Fallback ohne installed_version", () => {
    const rows = [{ s: "off", t: start, a: {} }, { s: "on", t: L(1, 1, 8), a: {} }, { s: "off", t: L(1, 1, 20), a: {} }];
    const r = C.analyzeUpdateEntity(rows, start, yEnd);
    assert.equal(r.installs.length, 1); approx(r.installs[0].waitMs, 12 * H, 1);
  });

  /* ---------- Uptime ---------- */
  await ok("analyzeUptime", () => {
    const iso = (t) => new Date(t).toISOString();
    const boots = [L(0, 1) - 31 * D, L(1, 10, 10), L(5, 1, 12), L(8, 15, 8)];
    const rows = boots.map((b) => ({ s: iso(b), t: Math.max(b, start) }));
    const u = C.analyzeUptime(rows, start, yEnd, 3);
    assert.equal(u.restarts, 3);
    const expLongest = (L(8, 15, 8) - 3 * MIN) - L(5, 1, 12);
    const cand = [L(1, 10, 10) - 3 * MIN - start, L(5, 1, 12) - 3 * MIN - L(1, 10, 10), expLongest, yEnd - L(8, 15, 8)];
    approx(u.longestMs, Math.max(...cand), 1, "longest");
    approx(u.quota, 1 - (3 * 3 * MIN) / (yEnd - start), 1e-9, "quota");
    assert.equal(u.month[1], 1);
  });

  /* ---------- Backups ---------- */
  await ok("analyzeBackups: neue API + Event-Zähler", () => {
    const mk = (t, auto, size, extra) => ({ date: new Date(t).toISOString(), name: "x", with_automatic_settings: auto, agents: { "hassio.local": { protected: true, size }, ...(extra || {}) } });
    const info = { backups: [mk(L(1, 1, 3), true, 1e9), mk(L(1, 8, 3), true, 2e9), mk(L(3, 1, 3), false, 1.5e9, { "cloud.cloud": { protected: true, size: 1.5e9 } }), mk(L(0, 1) - D, true, 5e9)] };
    const ev = [
      { s: new Date(L(1, 1, 3)).toISOString(), a: { event_type: "completed" } },
      { s: new Date(L(1, 1, 3)).toISOString(), a: { event_type: "completed" } }, // Duplikat
      { s: new Date(L(1, 2, 3)).toISOString(), a: { event_type: "failed" } },
      { s: new Date(L(1, 3, 3)).toISOString(), a: { event_type: "in_progress" } },
    ];
    const b = C.analyzeBackups(info, ev, start, yEnd);
    assert.equal(b.count, 3); assert.equal(b.auto, 2); assert.equal(b.manual, 1); assert.equal(b.encrypted, 3);
    approx(b.totalBytes, 4.5e9, 1); assert.equal(b.completed, 1); assert.equal(b.failed, 1);
    approx(b.maxGap.ms, L(3, 1, 3) - L(1, 8, 3), 1);
    assert.deepEqual(b.locations[0], { name: "lokal", n: 3 });
  });

  await ok("analyzeBackups: alte API (MB, Name-Heuristik)", () => {
    const info = { backups: [{ date: new Date(L(2, 1)).toISOString(), name: "Automatic backup 2025", size: 100, protected: false }] };
    const b = C.analyzeBackups(info, null, start, yEnd);
    assert.equal(b.auto, 1); approx(b.totalBytes, 100 * 1048576, 1);
  });

  /* ---------- Integration: buildReport + buildSlides ---------- */
  await ok("buildReport (reichhaltige Fixture, Vorjahr) + buildSlides", async () => {
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    const hass = createMockHass(fx);
    const cfg = { ...C.DEFAULTS, year: Y, sections: ["lights", "switches", "automations", "backups", "uptime", "updates"], include_entities: [], exclude_entities: [] };
    const seen = [];
    const R = await C.buildReport(hass, cfg, (ph, f) => seen.push(f));
    assert.deepEqual(R.warnings, []);
    assert.equal(R.lights.count, 8, "Light-Gruppe muss ausgeschlossen sein");
    assert.equal(R.switches.count, 4);
    assert.ok(R.lights.onMs > 100 * H && R.lights.top[0].ms >= R.lights.top[1].ms);
    assert.ok(R.automations.total > 1000);
    assert.equal(R.automations.neverRan, 1);
    assert.equal(R.automations.top[0].name, "Flur-Licht bei Bewegung");
    assert.ok(R.updates.count > 10 && R.updates.avgMs > 0);
    assert.ok(R.backups.count > 10);
    assert.ok(R.uptime.restarts >= 4);
    assert.ok(seen[seen.length - 1] === 1 && seen.every((x, i) => i === 0 || true));
    // Cache-Fähigkeit: nur JSON-Primitive
    JSON.parse(JSON.stringify(R));
    for (const lang of ["de", "en"]) {
      const ctx = C.makeCtx({ language: lang, locale: { language: lang } }, { ...cfg, language: "auto" });
      const slides = C.buildSlides(R, ctx, cfg);
      assert.ok(slides.length >= 12, "Slides: " + slides.length);
      slides.forEach((s) => assert.ok(!/undefined|NaN|\[object/.test(s.html), `Slide-HTML enthält undefined/NaN (${lang}): ` + s.html.slice(0, 200)));
    }
    console.log("   Lichter:", Math.round(R.lights.onMs / H), "h; Automationen:", R.automations.total, "; Updates:", R.updates.count, "(Ø", (R.updates.avgMs / D).toFixed(1), "d); Backups:", R.backups.count, "; Uptime:", (R.uptime.quota * 100).toFixed(3), "%");
    console.log("   Abfragen:", hass.calls.length);
  });

  await ok("buildReport: leerer Recorder / fehlende Entitäten crasht nicht", async () => {
    const hass = createMockHass({ states: {}, timelines: {} });
    const cfg = { ...C.DEFAULTS, year: Y };
    const R = await C.buildReport(hass, cfg);
    const slides = C.buildSlides(R, C.makeCtx(hass, cfg), cfg);
    assert.ok(slides.length >= 2);
  });

  await ok("buildReport: Chunk-Ausfall wird gemeldet", async () => {
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    const hass = createMockHass(fx);
    const orig = hass.callWS;
    let n = 0;
    hass.callWS = async (m) => { if (m.type === "history/history_during_period" && m.entity_ids.includes("light.flur") && new Date(m.start_time).getMonth() === 4) { n++; throw new Error("boom"); } return orig(m); };
    const R = await C.buildReport(hass, { ...C.DEFAULTS, year: Y, sections: ["lights"] });
    assert.ok(R.warnings.some((w) => w.k === "failed"));
    assert.equal(n, 2, "ein Wiederholungsversuch");
  });

  await ok("Glob-Filter & Hidden-Entitäten", () => {
    const states = { "light.a": { attributes: {} }, "light.flur_x": { attributes: {} }, "light.h": { attributes: {} }, "light.g": { attributes: { entity_id: ["light.a"] } } };
    const hass = { states, entities: { "light.h": { hidden: true } } };
    const ids = C.pickEntities(hass, { ...C.DEFAULTS, exclude_entities: ["light.flur_*"] }, "light", true);
    assert.deepEqual(ids, ["light.a"]);
  });

  console.log(`\n${passed} Tests bestanden${process.exitCode ? " – ES GIBT FEHLER" : ""}`);
})();

function sum(a) { return a.reduce((x, y) => x + y, 0); }
