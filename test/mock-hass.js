/* Mock-`hass` für Tests und Demo. Läuft in Node und im Browser. */
(function (root) {
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** timelines: { entity_id: [{s, a, t(ms)}] } – chronologisch sortiert */
  function createMockHass(o) {
    const calls = [];
    return {
      states: o.states, entities: o.entities || {}, areas: o.areas || {}, devices: {},
      language: o.language || "de", locale: { language: o.language || "de" }, user: { id: "u1" },
      calls, config: { currency: "EUR", unit_system: { temperature: "°C" } },
      async callWS(msg) {
        calls.push(msg);
        if (msg.type === "energy/get_prefs") { if (!o.energyPrefs) throw new Error("not_found"); return o.energyPrefs; }
        if (msg.type === "recorder/get_statistics_metadata") return [];
        if (msg.type === "recorder/statistics_during_period") {
          const s0 = Date.parse(msg.start_time), e0 = Date.parse(msg.end_time), out = {};
          for (const id of msg.statistic_ids) {
            const rows = (o.statistics || {})[id];
            if (rows) out[id] = rows.filter((r) => r.start >= s0 && r.start < e0).map((r) => ({ ...r, end: r.start + 3600000 }));
          }
          return out;
        }
        if (msg.type === "history/history_during_period") {
          const s = Date.parse(msg.start_time);
          const e = Date.parse(msg.end_time);
          const out = {};
          for (const id of msg.entity_ids) {
            const tl = o.timelines[id];
            if (!tl) continue;
            let base = null;
            const inside = [];
            for (const r of tl) {
              if (r.t <= s) base = r;
              else if (r.t < e) inside.push(r);
            }
            let rows = [];
            if (msg.include_start_time_state && base) rows.push({ ...base, t: s });
            rows.push(...inside);
            if (msg.significant_changes_only) rows = rows.filter((r, i) => i === 0 || r.s !== rows[i - 1].s);
            if (!rows.length) continue;
            out[id] = rows.map((r, i) => {
              const x = { s: r.s, lu: r.t / 1000 };
              if (!msg.no_attributes && (!msg.minimal_response || i === 0) && r.a) x.a = r.a;
              return x;
            });
          }
          return out;
        }
        if (msg.type === "backup/info") return { backups: o.backups || [], agent_errors: {}, last_attempted_automatic_backup: null };
        if (msg.type === "logbook/get_events") return [];
        throw new Error("unsupported " + msg.type);
      },
    };
  }

  /** Reichhaltige Demo-Daten für Jahr `year`, bis `nowMs` */
  function richFixture(year, nowMs) {
    const rnd = mulberry32(7);
    const R = (a, b) => a + rnd() * (b - a);
    const start = new Date(year, 0, 1).getTime();
    const end = Math.min(nowMs, new Date(year + 1, 0, 1).getTime());
    const timelines = {};
    const states = {};
    const entities = {};
    const areas = { living: { name: "Wohnzimmer" }, kitchen: { name: "Küche" }, bed: { name: "Schlafzimmer" }, hall: { name: "Flur" }, garten: { name: "Garten" }, keller: { name: "Keller" } };
    const add = (id, name, extra) => {
      states[id] = { state: "off", attributes: { friendly_name: name, ...(extra || {}) } };
      timelines[id] = [];
    };
    const lights = [
      ["light.wohnzimmer_decke", "Wohnzimmer Decke", "living", 4.5, 19],
      ["light.kueche_spots", "Küche Spots", "kitchen", 3, 18],
      ["light.flur", "Flur", "hall", 1, 22],
      ["light.nachttisch", "Nachttisch", "bed", 1.6, 22],
      ["light.buero", "Büro Schreibtisch", "living", 5, 9],
      ["light.terrasse", "Terrasse", "living", 2.2, 20],
      ["light.keller", "Keller", "hall", 0.3, 15],
      ["light.gaestezimmer", "Gästezimmer", "bed", 0.05, 17],
    ];
    const switches = [
      ["switch.kaffeemaschine", "Kaffeemaschine", "kitchen", 0.4, 7],
      ["switch.steckdose_tv", "Steckdose TV", "living", 3.5, 19],
      ["switch.bewaesserung", "Bewässerung", "hall", 0.5, 6],
      ["switch.ventilator", "Ventilator", "bed", 1, 21],
    ];
    const gen = ([id, name, area, avgH, hour]) => {
      add(id, name);
      entities[id] = { area_id: area };
      let day = new Date(year, 0, 1);
      while (day.getTime() < end) {
        const p = avgH > 1 ? 0.92 : avgH > 0.2 ? 0.55 : 0.1;
        if (rnd() < p) {
          const sessions = rnd() < 0.3 ? 2 : 1;
          for (let k = 0; k < sessions; k++) {
            const h = Math.max(0, Math.min(22, hour + R(-1.5, 1.5) - k * R(6, 9)));
            const from = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(h), Math.floor((h % 1) * 60)).getTime();
            const dur = Math.max(5 * 60000, avgH * 3600000 * R(0.4, 1.6) / sessions);
            const to = Math.min(from + dur, new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() - 1000);
            const tl = timelines[id];
            if (from < end && (!tl.length || from > tl[tl.length - 1].t)) {
              tl.push({ s: "on", t: from }, { s: "off", t: Math.min(to, end) });
            }
          }
        }
        day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
      }
      timelines[id].unshift({ s: "off", t: start - 86400000 });
    };
    lights.forEach(gen);
    switches.forEach(gen);
    add("light.alle_lichter", "Alle Lichter", null, { entity_id: ["light.flur"] });
    states["light.alle_lichter"].attributes.entity_id = ["light.flur"];

    // Automationen
    const autos = [
      ["automation.flur_licht_bewegung", "Flur-Licht bei Bewegung", 22],
      ["automation.rollaeden_sonnenuntergang", "Rollläden bei Sonnenuntergang", 1],
      ["automation.heizung_absenken", "Heizung nachts absenken", 2],
      ["automation.anwesenheit", "Anwesenheit erkennen", 6],
      ["automation.waschmaschine_fertig", "Waschmaschine fertig", 0.4],
      ["automation.tuer_offen_warnung", "Tür offen Warnung", 0.7],
      ["automation.gute_nacht", "Gute-Nacht-Szene", 1],
      ["automation.nie_gelaufen", "Alte Test-Automation", 0],
    ];
    autos.forEach(([id, name, perDay]) => {
      add(id, name, { last_triggered: null });
      const tl = timelines[id];
      tl.push({ s: "on", t: start - 86400000, a: { friendly_name: name, last_triggered: null, current: 0 } });
      const days = (end - start) / 86400000;
      const n = Math.round(perDay * days);
      const ts = Array.from({ length: n }, () => start + rnd() * (end - start)).sort((a, b) => a - b);
      ts.forEach((t) => {
        const iso = new Date(t).toISOString();
        tl.push({ s: "on", t, a: { friendly_name: name, last_triggered: iso, current: 1 } });
        tl.push({ s: "on", t: t + 2000, a: { friendly_name: name, last_triggered: iso, current: 0 } });
      });
      if (ts.length) states[id].attributes.last_triggered = new Date(ts[ts.length - 1]).toISOString();
    });

    // Uptime
    add("sensor.uptime", "Uptime", { device_class: "timestamp" });
    const bootTimes = [start - 12 * 86400000, new Date(year, 1, 11, 10).getTime(), new Date(year, 3, 3, 21).getTime(), new Date(year, 5, 17, 8).getTime(), new Date(year, 8, 2, 7).getTime(), new Date(year, 9, 21, 19).getTime()].filter((b) => b < end);
    bootTimes.forEach((b) => timelines["sensor.uptime"].push({ s: new Date(b).toISOString(), t: Math.max(b, start - 1000) }));

    // Updates
    const upd = [
      ["update.home_assistant_core_update", "Home Assistant Core Update", 12],
      ["update.home_assistant_operating_system_update", "Home Assistant Operating System Update", 5],
      ["update.mosquitto_update", "Mosquitto broker Update", 3],
      ["update.esphome_update", "ESPHome Update", 9],
      ["update.zigbee2mqtt_update", "Zigbee2MQTT Update", 7],
    ];
    upd.forEach(([id, name, n], ix) => {
      add(id, name);
      let inst = "1.0.0";
      const tl = timelines[id];
      tl.push({ s: "off", t: start - 86400000, a: { installed_version: inst, latest_version: inst } });
      for (let k = 1; k <= n; k++) {
        const avail = start + ((k - 0.6) / n) * (end - start) * 0.97;
        const wait = Math.pow(rnd(), 2.2) * 8 * 86400000 + 1800000;
        const inTime = avail + wait;
        if (inTime >= end) {
          const v = `1.${k}.0`;
          tl.push({ s: "on", t: avail, a: { installed_version: inst, latest_version: v } });
          states[id].state = "on";
          states[id].attributes.latest_version = v;
          states[id].attributes.installed_version = inst;
          break;
        }
        const v = `1.${k}.0`;
        tl.push({ s: "on", t: avail, a: { installed_version: inst, latest_version: v } });
        tl.push({ s: "off", t: inTime, a: { installed_version: v, latest_version: v } });
        inst = v;
      }
    });

    // Backups
    const backups = [];
    const evRows = [];
    add("event.backup_automatic_backup", "Automatic backup", {});
    for (let d = 0; d < 300 && end - d * 86400000 > start; d++) {
      const t = new Date(end - d * 86400000);
      t.setHours(3, 0, 0, 0);
      if (t.getTime() < start || t.getTime() > end) continue;
      const failed = rnd() < 0.02;
      evRows.push({ s: t.toISOString(), t: t.getTime(), a: { event_type: failed ? "failed" : "completed" } });
      if (!failed && d < 14 + (d % 7 === 0 ? 40 : 0)) {
        backups.push({
          backup_id: "b" + d, date: t.toISOString(), name: "Automatic backup",
          with_automatic_settings: true, agents: { "hassio.local": { protected: true, size: Math.round(R(0.9, 1.2) * 1.4e9 + d * 2e6) } },
        });
      }
    }
    backups.push({ backup_id: "m1", date: new Date(year, 3, 8, 14).toISOString(), name: "Vor Update", with_automatic_settings: false,
      agents: { "hassio.local": { protected: false, size: 1.2e9 }, "cloud.cloud": { protected: false, size: 1.2e9 } } });
    timelines["event.backup_automatic_backup"] = evRows.sort((a, b) => a.t - b.t);


    // Energie-Dashboard + Statistik
    const statistics = {};
    const dayRows = (fn) => { const rows = []; for (let t = start; t < end; t = new Date(new Date(t).getFullYear(), new Date(t).getMonth(), new Date(t).getDate() + 1).getTime()) rows.push({ start: t, change: fn(new Date(t)) }); return rows; };
    const season = (d) => 1 + 0.45 * Math.cos(((d.getMonth() + d.getDate() / 30) / 12) * 2 * Math.PI);
    const sunny = (d) => 1 - 0.85 * Math.max(0, Math.cos(((d.getMonth() + d.getDate() / 30) / 12) * 2 * Math.PI));
    statistics["sensor.netz_bezug"] = dayRows((d) => Math.max(1, 9 * season(d) * R(0.75, 1.3) - 4 * sunny(d)));
    statistics["sensor.netz_einspeisung"] = dayRows((d) => Math.max(0, 7 * sunny(d) * R(0.2, 1.1)));
    statistics["sensor.pv_ertrag"] = dayRows((d) => Math.max(0.2, 14 * sunny(d) * R(0.3, 1.1)));
    statistics["sensor.netz_kosten"] = statistics["sensor.netz_bezug"].map((r) => ({ start: r.start, change: r.change * 0.31 }));
    statistics["sensor.netz_verguetung"] = statistics["sensor.netz_einspeisung"].map((r) => ({ start: r.start, change: r.change * 0.082 }));
    const devs = [["sensor.waermepumpe_energie", 3.2, null], ["sensor.trockner_energie", 0.8, null], ["sensor.waschmaschine_energie", 0.5, null], ["sensor.buero_energie", 1.1, null], ["sensor.pc_energie", 0.7, "sensor.buero_energie"], ["sensor.kuehlschrank_energie", 0.9, null], ["sensor.tv_energie", 0.5, null]];
    const names = { "sensor.waermepumpe_energie": "Wärmepumpe", "sensor.trockner_energie": "Trockner", "sensor.waschmaschine_energie": "Waschmaschine", "sensor.buero_energie": "Büro", "sensor.pc_energie": "PC", "sensor.kuehlschrank_energie": "Kühlschrank", "sensor.tv_energie": "Fernseher" };
    devs.forEach(([id, kwh]) => { statistics[id] = dayRows((d) => kwh * season(d) * R(0.6, 1.4)); states[id] = { state: "0", attributes: { friendly_name: names[id] } }; });
    // Temperatur-Statistik (stündlich)
    const hourRows = (fn) => { const rows = []; for (let t = start; t < end; t += 3600000) { const d = new Date(t); const m = fn(d); rows.push({ start: t, mean: m, min: m - R(0.1, 0.6), max: m + R(0.1, 0.6) }); } return rows; };
    const doy = (d) => (d - new Date(d.getFullYear(), 0, 0)) / 86400000;
    statistics["sensor.aussen_temperatur"] = hourRows((d) => 10.5 - 11 * Math.cos((2 * Math.PI * (doy(d) + 10)) / 365) + 5 * Math.sin((2 * Math.PI * (d.getHours() - 9)) / 24) + R(-1.5, 1.5));
    statistics["sensor.wohnzimmer_temperatur"] = hourRows((d) => 21 + 1.2 * Math.sin((2 * Math.PI * (d.getHours() - 9)) / 24) + 1.5 * Math.cos((2 * Math.PI * (doy(d) - 200)) / 365) + R(-0.3, 0.3));
    statistics["sensor.keller_temperatur"] = hourRows((d) => 13 + 4 * Math.cos((2 * Math.PI * (doy(d) - 210)) / 365) + R(-0.2, 0.2));
    statistics["sensor.aussen_temperatur"].push({ start: start + 5 * 3600000, mean: 20, min: 20, max: 99 }); // Ausreißer, muss gefiltert werden
    [["sensor.aussen_temperatur", "Außentemperatur"], ["sensor.wohnzimmer_temperatur", "Wohnzimmer"], ["sensor.keller_temperatur", "Keller"]].forEach(([id, name]) => { states[id] = { state: "15", attributes: { friendly_name: name, device_class: "temperature" } }; });
    statistics["sensor.aussen_temperatur"].sort((a, b) => a.start - b.start);
    entities["sensor.aussen_temperatur"] = { area_id: "garten" };
    entities["sensor.wohnzimmer_temperatur"] = { area_id: "living" };
    entities["sensor.keller_temperatur"] = { area_id: "keller" };
    const energyPrefs = {
      energy_sources: [
        { type: "grid", flow_from: [{ stat_energy_from: "sensor.netz_bezug", stat_cost: "sensor.netz_kosten", entity_energy_price: null, number_energy_price: null }],
          flow_to: [{ stat_energy_to: "sensor.netz_einspeisung", stat_compensation: "sensor.netz_verguetung" }], cost_adjustment_day: 0 },
        { type: "solar", stat_energy_from: "sensor.pv_ertrag" },
      ],
      device_consumption: devs.map(([id, , parent]) => ({ stat_consumption: id, ...(parent ? { included_in_stat: parent } : {}) })),
    };
    return { timelines, states, entities, areas, backups, statistics, energyPrefs };
  }

  const api = { createMockHass, richFixture, mulberry32 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.YWMock = api;
})(typeof window !== "undefined" ? window : globalThis);
