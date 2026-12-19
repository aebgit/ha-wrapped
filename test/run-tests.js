// Ausführen mit:  TZ=Europe/Berlin node test/run-tests.js
const assert = require("node:assert/strict");
globalThis.window = globalThis;
globalThis.HTMLElement = class {};
globalThis.customElements = { get: () => undefined, define() {} };
globalThis.navigator = { language: "de-DE" };

const C = require("../dist/ha-wrapped.js");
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


  /* ---------- Energie ---------- */
  await ok("analyzeEnergy: Autarkie, Hierarchie, Kosten", () => {
    const row = (t, c) => ({ t, change: c });
    const stats = {
      imp: [row(L(0, 1), 10), row(L(0, 2), 20), row(L(1, 1), 5)],
      cost: [row(L(0, 1), 3), row(L(0, 2), 6), row(L(1, 1), 1.5)],
      exp: [row(L(5, 1), 30)], comp: [row(L(5, 1), 2.4)], pv: [row(L(5, 1), 100)],
      a: [row(L(0, 1), 12)], a1: [row(L(0, 1), 4)], b: [row(L(0, 1), 8)],
    };
    const prefs = {
      energy_sources: [
        { type: "grid", flow_from: [{ stat_energy_from: "imp", stat_cost: "cost" }], flow_to: [{ stat_energy_to: "exp", stat_compensation: "comp" }] },
        { type: "solar", stat_energy_from: "pv" },
        { type: "gas", stat_energy_from: "gasx", number_energy_price: 0.1 },
      ],
      device_consumption: [{ stat_consumption: "a" }, { stat_consumption: "a1", included_in_stat: "a" }, { stat_consumption: "b", name: "Bee" }],
    };
    stats.gasx = [row(L(0, 1), 50)];
    const E = C.analyzeEnergy(prefs, stats, { nameOf: (i) => i.toUpperCase(), priceOf: () => null, fallbackPrice: null, currency: "EUR", units: { gas: "m³", water: "m³" }, startMs: start, endMs: yEnd });
    approx(E.imp, 35, 1e-9); approx(E.cost, 10.5, 1e-9); approx(E.exp, 30, 1e-9); approx(E.comp, 2.4, 1e-9);
    approx(E.home, 35 + 100 - 30, 1e-9); approx(E.autarky, 1 - 35 / 105, 1e-9); approx(E.selfUse, 0.7, 1e-9);
    approx(E.tracked, 20, 1e-9, "Kind-Gerät darf nicht doppelt zählen"); approx(E.untracked, 85, 1e-9);
    assert.equal(E.peakDay.kwh, 20); assert.equal(E.busiestMonth, 0); approx(E.month[0], 30, 1e-9);
    assert.equal(E.devices[0].name, "A"); assert.equal(E.devices.find((d) => d.name === "A1").child, true);
    approx(E.gas.amount, 50, 1e-9); approx(E.gas.cost, 5, 1e-9);
  });

  await ok("analyzeEnergy: Preis-Fallback & leer", () => {
    const prefs = { energy_sources: [{ type: "grid", flow_from: [{ stat_energy_from: "imp", entity_energy_price: "sensor.p" }] }], device_consumption: [] };
    const E = C.analyzeEnergy(prefs, { imp: [{ t: L(0, 1), change: 10 }] }, { nameOf: (i) => i, priceOf: () => 0.3, fallbackPrice: null, currency: "EUR", units: {}, startMs: start, endMs: yEnd });
    approx(E.cost, 3, 1e-9);
    assert.equal(C.analyzeEnergy({ energy_sources: [] }, {}, { nameOf: (i) => i, priceOf: () => null, units: {}, startMs: start, endMs: yEnd }), null);
  });

  await ok("buildReport: Energie über WebSocket", async () => {
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    const hass = createMockHass(fx);
    const R = await C.buildReport(hass, { ...C.DEFAULTS, year: Y, sections: ["energy"] });
    assert.deepEqual(R.warnings, []);
    assert.ok(R.energy.imp > 1000 && R.energy.solar > 1000 && R.energy.cost > 100);
    assert.equal(R.energy.devices[0].name, "Wärmepumpe");
    console.log(`   Netz ${Math.round(R.energy.imp)} kWh, PV ${Math.round(R.energy.solar)} kWh, Autarkie ${(R.energy.autarky * 100).toFixed(0)} %, Kosten ${R.energy.cost.toFixed(0)} €`);
    // ohne Energie-Dashboard
    const h2 = createMockHass({ ...fx, energyPrefs: null });
    const R2 = await C.buildReport(h2, { ...C.DEFAULTS, year: Y, sections: ["energy"] });
    assert.ok(R2.warnings.some((w) => w.k === "no_energy") && !R2.energy);
    C.buildSlides(R2, C.makeCtx(h2, C.DEFAULTS), C.DEFAULTS);
  });



  /* ---------- Temperatur ---------- */
  await ok("analyzeTemperature: Gruppe, Extremwerte, Tageskategorien, Ausreißerfilter, °F", () => {
    const h = (d, hh, min, max, mean) => ({ t: L(0, d, hh), min, max, mean });
    const rows = [h(1, 3, -5, -2, -3.5), h(1, 14, -3, 1, -1), h(2, 14, 26, 31, 28), h(3, 15, 10, 99, 12), h(4, 12, 24, 25, 24.5), h(5, 2, -80, 5, 2)];
    const info = { ids: ["a", "b"], unit: "°C", nameOf: (i) => i.toUpperCase(), validMin: -60, validMax: 70 };
    const G = C.analyzeTemperature({ a: rows, b: [] }, info);
    assert.equal(G.sensors.length, 1);
    assert.equal(G.hottest.v, 31); assert.equal(G.coldest.v, -5); assert.equal(G.coldest.name, "A");
    assert.equal(G.hot, 1); assert.equal(G.summer, 2); assert.equal(G.frost, 1); assert.equal(G.ice, 0);
    const f = rows.map((r) => ({ ...r, min: r.min * 9 / 5 + 32, max: r.max * 9 / 5 + 32, mean: r.mean * 9 / 5 + 32 }));
    assert.equal(C.analyzeTemperature({ a: f }, { ...info, unit: "°F" }).hot, 1);
    assert.equal(C.analyzeTemperature({}, info), null);
    const G2 = C.analyzeTemperature({ a: [h(1, 3, 5, 8, 6)], b: [h(1, 14, 20, 27, 24)] }, info);
    assert.equal(G2.summer, 1); assert.equal(G2.hottest.name, "B"); assert.equal(G2.coldest.name, "A");
  });

  await ok("Räume: Auflösung per ID/Name, Sensoren via Entität oder Gerät", async () => {
    const hass = {
      states: { "sensor.t1": { attributes: { device_class: "temperature" } }, "sensor.t2": { attributes: { device_class: "temperature" } },
        "sensor.t3": { attributes: { device_class: "temperature" } }, "sensor.h": { attributes: { device_class: "humidity" } }, "sensor.t4": { attributes: { device_class: "temperature" } } },
      entities: { "sensor.t1": { area_id: "a1" }, "sensor.t2": { device_id: "d1" }, "sensor.t3": { area_id: "a2" }, "sensor.h": { area_id: "a1" }, "sensor.t4": { area_id: "a1", hidden: true } },
      devices: { d1: { area_id: "a1" } },
      areas: { a1: { area_id: "a1", name: "Wohnzimmer" }, a2: { area_id: "a2", name: "Garten" } },
    };
    const { ids, missing } = await C.resolveAreaIds(hass, ["wohnzimmer", "Nirgendwo"]);
    assert.deepEqual([...ids], ["a1"]); assert.deepEqual(missing, ["Nirgendwo"]);
    assert.deepEqual(C.tempSensorsIn(hass, C.DEFAULTS, ids).sort(), ["sensor.t1", "sensor.t2"]);
  });

  await ok("buildReport: Temperatur innen/außen/gesamt (max. 3 Karten), Ausreißer gefiltert", async () => {
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    const hass = createMockHass(fx);
    const cfg = { ...C.DEFAULTS, year: Y, sections: ["temperature"], temperature_rooms_indoor: ["Wohnzimmer", "keller", "Phantasie"], temperature_rooms_outdoor: ["garten"] };
    const R = await C.buildReport(hass, cfg);
    assert.ok(R.warnings.some((w) => w.k === "area_missing"));
    const T = R.temperature;
    assert.equal(T.indoor.sensors.length, 2); assert.equal(T.outdoor.sensors.length, 1); assert.equal(T.total.sensors.length, 3);
    assert.ok(T.outdoor.hottest.v < 40 && T.outdoor.hottest.v > 25, "Ausreißer 99 gefiltert: " + T.outdoor.hottest.v);
    assert.ok(T.outdoor.coldest.v < 0 && T.indoor.coldest.v > 5);
    assert.ok(T.total.hottest.v >= T.outdoor.hottest.v - 1e-9 && T.total.coldest.v <= T.outdoor.coldest.v + 1e-9);
    const call = hass.calls.find((c) => c.statistic_ids && c.types && c.types.includes("max"));
    assert.equal(call.period, "hour");
    const slides = C.buildSlides(R, C.makeCtx(hass, cfg), cfg).filter((s) => /Temperatur ·|Temperature ·/.test(s.html));
    assert.equal(slides.length, 3, "genau 3 Temperatur-Karten");
    assert.ok(slides.every((s) => !/undefined|NaN/.test(s.html)));
    console.log(`   außen ${T.outdoor.coldest.v.toFixed(0)}…${T.outdoor.hottest.v.toFixed(0)} °C, innen ${T.indoor.coldest.v.toFixed(0)}…${T.indoor.hottest.v.toFixed(0)} °C`);
    const R2 = await C.buildReport(hass, { ...cfg, temperature_rooms_indoor: [] });
    assert.ok(R2.temperature.outdoor && !R2.temperature.indoor && !R2.temperature.total);
    assert.equal(C.buildSlides(R2, C.makeCtx(hass, cfg), cfg).filter((s) => /Temperatur ·/.test(s.html)).length, 1);
    const R3 = await C.buildReport(hass, { ...cfg, temperature_rooms_indoor: [], temperature_rooms_outdoor: [] });
    assert.ok(!R3.temperature && R3.warnings.length === 0);
    const R4 = await C.buildReport(hass, { ...cfg, temperature_rooms_indoor: ["Küche"], temperature_rooms_outdoor: [] });
    assert.ok(R4.warnings.some((w) => w.k === "no_temp_sensors"));
  });

  /* ---------- Labels ---------- */
  await ok("Labels: Ausschluss per Entität-/Geräte-Label, ID oder Name, Energie unberührt", async () => {
    const hass = {
      states: { "light.a": { attributes: {} }, "light.b": { attributes: {} }, "light.c": { attributes: {} }, "switch.d": { attributes: {} } },
      entities: { "light.b": { labels: ["privat"] }, "light.c": { device_id: "dev1" }, "switch.d": { labels: ["x"] } },
      devices: { dev1: { labels: ["l_2"] } },
      labels: { privat: { label_id: "privat", name: "Privat" }, l_2: { label_id: "l_2", name: "Nicht zeigen" }, x: { label_id: "x", name: "Anderes" } },
    };
    const { ids, missing } = await C.resolveLabelIds(hass, ["PRIVAT", "nicht zeigen", "gibtsnicht"]);
    assert.deepEqual([...ids].sort(), ["l_2", "privat"]); assert.deepEqual(missing, ["gibtsnicht"]);
    const cfg = { ...C.DEFAULTS, _labelIds: ids };
    assert.deepEqual(C.pickEntities(hass, cfg, "light", true), ["light.a"]);
    assert.deepEqual(C.pickEntities(hass, cfg, "switch", true), ["switch.d"]);
    // Registry nicht verfügbar -> Eintrag gilt als ID
    const h2 = { ...hass, labels: undefined, callWS: async () => { throw new Error("denied"); } };
    assert.deepEqual([...(await C.resolveLabelIds(h2, ["privat"])).ids], ["privat"]);
    // Energie ist vom Ignorieren NICHT betroffen: Gerät "b" bleibt in der Stromfresser-Liste
    const rows = (c) => [{ t: L(0, 1), change: c }];
    const prefs = { energy_sources: [{ type: "grid", flow_from: [{ stat_energy_from: "imp" }] }], device_consumption: [{ stat_consumption: "a" }, { stat_consumption: "b" }] };
    const E = C.analyzeEnergy(prefs, { imp: rows(100), a: rows(30), b: rows(50) }, { nameOf: (i) => i, priceOf: () => null, units: {}, startMs: start, endMs: yEnd, isExcluded: (id) => id === "b" });
    assert.deepEqual(E.devices.map((d) => d.name), ["b", "a"]); approx(E.untracked, 20, 1e-9);
    // End-to-End: Label-Ausschluss in buildReport
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    fx.entities["light.flur"] = { labels: ["ignore"] };
    const h3 = createMockHass(fx); h3.labels = { ignore: { label_id: "ignore", name: "Wrapped ignorieren" } };
    const R = await C.buildReport(h3, { ...C.DEFAULTS, year: Y, sections: ["lights"], exclude_labels: ["wrapped ignorieren"] });
    assert.equal(R.lights.count, 7);
    assert.ok(!R.lights.top.some((x) => x.id === "light.flur"));
    const R2 = await C.buildReport(h3, { ...C.DEFAULTS, year: Y, sections: ["lights"], exclude_labels: ["nope"] });
    assert.ok(R2.warnings.some((w) => w.k === "label_missing"));
  });

  /* ---------- Integration: buildReport + buildSlides ---------- */
  await ok("buildReport (reichhaltige Fixture, Vorjahr) + buildSlides", async () => {
    const fx = richFixture(Y, new Date(Y + 1, 0, 1).getTime());
    const hass = createMockHass(fx);
    const cfg = { ...C.DEFAULTS, year: Y, sections: ["lights", "switches", "energy", "temperature", "automations", "backups", "uptime", "updates"], temperature_rooms_indoor: ["living"], temperature_rooms_outdoor: ["garten"], include_entities: [], exclude_entities: [] };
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
      assert.equal(C.DEFAULTS.slide_duration, 5);
      if (lang === "de") slides.forEach((s) => { const txt = s.html.replace(/<[^>]*>/g, " "); assert.ok(!/\d,\d/.test(txt), "Nachkommastelle gefunden: " + (txt.match(/.{0,25}\d,\d.{0,15}/) || [""])[0]); });
      slides.forEach((s) => assert.ok(s.scope && s.scope.from < s.scope.to, "Zeitraum fehlt"));
      assert.ok(slides.length >= 20, "Slides: " + slides.length);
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
