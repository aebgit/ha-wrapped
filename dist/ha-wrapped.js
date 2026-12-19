/*!
 * AEB HA Wrapped – Home Assistant Jahresrückblick (Custom Card)
 * Ein Jahresrückblick im "Wrapped"-Stil: Lichter & Schalter, Automationen,
 * Backups, Uptime sowie Updates. Alles wird im Browser berechnet, es werden
 * keine Daten nach außen gesendet.
 *
 * MIT License
 */
(() => {
  "use strict";

  const VERSION = "1.0.0";
  const DAY = 864e5;
  const HOUR = 36e5;
  const MIN = 6e4;
  const SECTIONS = ["lights", "switches", "energy", "temperature", "automations", "backups", "uptime", "updates"];
  const BAD = new Set(["unavailable", "unknown"]);

  const DEFAULTS = {
    title: null,
    year: null,
    language: "auto",
    sections: SECTIONS,
    include_entities: [],
    exclude_entities: [],
    exclude_labels: [],
    exclude_groups: true,
    include_hidden: false,
    uptime_entity: null,
    backup_event_entity: "event.backup_automatic_backup",
    restart_downtime_minutes: 3,
    energy_price_per_kwh: null,
    temperature_rooms_indoor: [],
    temperature_rooms_outdoor: [],
    temperature_valid_min: -60,
    temperature_valid_max: 70,
    automation_seconds_saved: 10,
    cache_minutes: 360,
    slide_duration: 5,
    concurrency: 3,
  };

  /* ------------------------------------------------------------------ */
  /* Helfer                                                             */
  /* ------------------------------------------------------------------ */

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad2 = (n) => String(n).padStart(2, "0");
  const z = (n) => new Array(n).fill(0);
  const dayKey = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };
  const dowOf = (d) => (d.getDay() + 6) % 7; // Montag = 0
  const argmax = (arr) => arr.reduce((bi, v, i, a) => (v > a[bi] ? i : bi), 0);
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const addInto = (target, src) => src.forEach((v, i) => (target[i] += v));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const median = (arr) => {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  function globToRegExp(g) {
    return new RegExp(
      "^" + String(g).split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
      "i"
    );
  }
  function makeMatcher(list) {
    const res = (list || []).map(globToRegExp);
    return (id) => res.some((r) => r.test(id));
  }

  function monthChunks(startMs, endMs) {
    const out = [];
    let s = new Date(startMs);
    while (s.getTime() < endMs) {
      const n = new Date(s.getFullYear(), s.getMonth() + 1, 1);
      out.push([s.getTime(), Math.min(n.getTime(), endMs)]);
      s = n;
    }
    return out;
  }

  async function pool(tasks, limit, onDone) {
    let i = 0;
    let done = 0;
    const results = new Array(tasks.length);
    const worker = async () => {
      while (i < tasks.length) {
        const k = i++;
        try {
          results[k] = await tasks[k]();
        } catch (e) {
          results[k] = { __error: e };
        }
        done++;
        if (onDone) onDone(done, tasks.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
  }

  /* ------------------------------------------------------------------ */
  /* Verlaufsdaten laden                                                */
  /* ------------------------------------------------------------------ */

  function normRows(list) {
    return (list || [])
      .map((r) => {
        const s = r.s !== undefined ? r.s : r.state;
        const a = r.a !== undefined ? r.a : r.attributes;
        let t;
        if (r.lu !== undefined) t = r.lu * 1000;
        else if (r.last_updated) t = Date.parse(r.last_updated);
        else if (r.lc !== undefined) t = r.lc * 1000;
        else if (r.last_changed) t = Date.parse(r.last_changed);
        return { s, a: a || null, t };
      })
      .filter((r) => Number.isFinite(r.t));
  }

  async function historyCall(hass, ids, startMs, endMs, flags) {
    const msg = {
      type: "history/history_during_period",
      start_time: new Date(startMs).toISOString(),
      end_time: new Date(endMs).toISOString(),
      entity_ids: ids,
      include_start_time_state: true,
      significant_changes_only: !!flags.significant,
      minimal_response: !!flags.minimal,
      no_attributes: !!flags.noAttributes,
    };
    let res;
    try {
      res = await hass.callWS(msg);
    } catch (e) {
      await new Promise((r) => setTimeout(r, 400));
      res = await hass.callWS(msg); // ein Wiederholungsversuch
    }
    const out = {};
    for (const [id, list] of Object.entries(res || {})) out[id] = normRows(list);
    return out;
  }

  function mergeParts(parts, chunks) {
    const rows = [];
    let prevOk = true;
    parts.forEach((p, ci) => {
      if (!p) {
        prevOk = false;
        return;
      }
      p.forEach((r, ri) => {
        // Synthetische Start-Zeile des Folge-Chunks ist ein Duplikat der letzten Zeile
        if (ci > 0 && prevOk && ri === 0 && r.t <= chunks[ci][0] + 50) return;
        rows.push(r);
      });
      prevOk = true;
    });
    return rows;
  }

  /** Lädt Verläufe für viele Entitäten in Batches x Zeit-Chunks. */
  async function fetchSeries(hass, ids, chunks, batchSize, flags, concurrency, onProgress) {
    const batches = [];
    for (let i = 0; i < ids.length; i += batchSize) batches.push(ids.slice(i, i + batchSize));
    const jobs = [];
    batches.forEach((b) => chunks.forEach((c, ci) => jobs.push({ b, c, ci })));
    const results = await pool(
      jobs.map((j) => () => historyCall(hass, j.b, j.c[0], j.c[1], flags)),
      concurrency,
      onProgress
    );
    const parts = {};
    ids.forEach((id) => (parts[id] = new Array(chunks.length).fill(null)));
    let failed = 0;
    results.forEach((r, k) => {
      if (!r || r.__error) {
        failed++;
        return;
      }
      const ci = jobs[k].ci;
      jobs[k].b.forEach((id) => (parts[id][ci] = r[id] || []));
    });
    const series = {};
    let firstT = Infinity;
    ids.forEach((id) => {
      const rows = mergeParts(parts[id], chunks);
      series[id] = rows;
      if (rows.length) firstT = Math.min(firstT, rows[0].t);
    });
    return { series, firstT: Number.isFinite(firstT) ? firstT : null, failed, jobs: jobs.length };
  }

  /* ------------------------------------------------------------------ */
  /* Auswertung: Lichter & Schalter                                     */
  /* ------------------------------------------------------------------ */

  /** Kurze "unavailable"-Lücken (z. B. Neustart) zwischen gleichen Zuständen überbrücken. */
  function cleanRows(rows, bridgeMs = 15 * MIN) {
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (BAD.has(r.s) && i > 0 && i < rows.length - 1) {
        const prev = out[out.length - 1];
        const next = rows[i + 1];
        if (prev && !BAD.has(prev.s) && prev.s === next.s && next.t - r.t < bridgeMs) continue;
      }
      out.push(r);
    }
    const res = [];
    for (const r of out) {
      const l = res[res.length - 1];
      if (l && l.s === r.s) continue;
      res.push(r);
    }
    return res;
  }

  function addInterval(o, t0, t1) {
    let t = t0;
    while (t < t1) {
      const d = new Date(t);
      let nh = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
      if (!(nh > t)) nh = t + HOUR;
      const seg = Math.min(nh, t1) - t;
      o.onMs += seg;
      o.hour[d.getHours()] += seg;
      o.dow[dowOf(d)] += seg;
      o.month[d.getMonth()] += seg;
      t += seg;
    }
  }

  function analyzeOnOff(rawRows, startMs, endMs) {
    const rows = cleanRows(rawRows);
    const o = {
      onMs: 0, ons: 0, offs: 0, longestMs: 0, longestAt: 0,
      hour: z(24), dow: z(7), month: z(12),
      evHour: z(24), evDow: z(7), evMonth: z(12), days: {},
    };
    let lastKnown = null;
    let cur = 0;
    let curStart = 0;
    const ev = (kind, t) => {
      const d = new Date(t);
      if (kind === "on") o.ons++;
      else o.offs++;
      o.evHour[d.getHours()]++;
      o.evDow[dowOf(d)]++;
      o.evMonth[d.getMonth()]++;
      const k = dayKey(t);
      o.days[k] = (o.days[k] || 0) + 1;
    };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const t0 = Math.max(r.t, startMs);
      const t1 = Math.min(i + 1 < rows.length ? rows[i + 1].t : endMs, endMs);
      const isOn = r.s === "on";
      const isOff = r.s === "off";
      if (i > 0 && t0 < endMs) {
        if (isOn && lastKnown === "off") ev("on", t0);
        else if (isOff && lastKnown === "on") ev("off", t0);
      }
      if (isOn || isOff) lastKnown = r.s;
      if (isOn && t1 > t0) {
        addInterval(o, t0, t1);
        if (cur === 0) curStart = t0;
        cur += t1 - t0;
        if (cur > o.longestMs) {
          o.longestMs = cur;
          o.longestAt = curStart;
        }
      } else {
        cur = 0;
      }
    }
    return o;
  }

  function aggregateOnOff(items, topN = 6) {
    const A = {
      count: items.length, active: 0, idle: 0, onMs: 0, ons: 0, offs: 0,
      hour: z(24), dow: z(7), month: z(12), evHour: z(24), evDow: z(7), evMonth: z(12),
      _days: {},
    };
    const areas = {};
    for (const it of items) {
      const s = it.st;
      A.onMs += s.onMs;
      A.ons += s.ons;
      A.offs += s.offs;
      addInto(A.hour, s.hour); addInto(A.dow, s.dow); addInto(A.month, s.month);
      addInto(A.evHour, s.evHour); addInto(A.evDow, s.evDow); addInto(A.evMonth, s.evMonth);
      for (const [k, c] of Object.entries(s.days)) A._days[k] = (A._days[k] || 0) + c;
      if (s.onMs > 0) A.active++;
      if (!s.onMs && !s.ons) A.idle++;
      if (it.area && s.onMs) areas[it.area] = (areas[it.area] || 0) + s.onMs;
    }
    const slim = (i) => ({ id: i.id, name: i.name, ms: i.st.onMs, ons: i.st.ons });
    A.top = [...items].filter((i) => i.st.onMs > 0).sort((a, b) => b.st.onMs - a.st.onMs).slice(0, topN).map(slim);
    A.topOns = [...items].filter((i) => i.st.ons > 0).sort((a, b) => b.st.ons - a.st.ons).slice(0, topN).map(slim);
    const lg = items.reduce((m, i) => (i.st.longestMs > (m ? m.st.longestMs : 0) ? i : m), null);
    A.longest = lg ? { id: lg.id, name: lg.name, ms: lg.st.longestMs, at: lg.st.longestAt } : null;
    A.areas = Object.entries(areas).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, ms]) => ({ name, ms }));
    return A;
  }

  function busiestOf(days) {
    let k = null;
    let n = 0;
    for (const [d, c] of Object.entries(days)) if (c > n) { k = d; n = c; }
    return k ? { key: k, n } : null;
  }

  function combineAgg(a, b) {
    const C = { count: a.count + b.count, ons: a.ons + b.ons, offs: a.offs + b.offs, onMs: a.onMs + b.onMs,
      evHour: z(24), evDow: z(7), evMonth: z(12), _days: {} };
    [a, b].forEach((x) => {
      addInto(C.evHour, x.evHour); addInto(C.evDow, x.evDow); addInto(C.evMonth, x.evMonth);
      for (const [k, c] of Object.entries(x._days)) C._days[k] = (C._days[k] || 0) + c;
    });
    return C;
  }

  function stripAgg(A) {
    A.busiestDay = busiestOf(A._days);
    delete A._days;
    return A;
  }

  /* ------------------------------------------------------------------ */
  /* Auswertung: Automationen                                           */
  /* ------------------------------------------------------------------ */

  function triggersFromHistory(series, startMs, endMs) {
    const out = {};
    for (const [id, rows] of Object.entries(series)) {
      const set = new Set();
      for (const r of rows) {
        const lt = r.a && r.a.last_triggered;
        if (!lt) continue;
        const ms = Date.parse(lt);
        if (ms >= startMs && ms < endMs) set.add(ms);
      }
      out[id] = [...set];
    }
    return out;
  }

  function analyzeAutomations(triggersById, nameOf) {
    const hour = z(24), dow = z(7), month = z(12), days = {};
    const per = [];
    let first = null;
    let last = null;
    let total = 0;
    for (const [id, list] of Object.entries(triggersById)) {
      for (const ms of list) {
        const d = new Date(ms);
        hour[d.getHours()]++; dow[dowOf(d)]++; month[d.getMonth()]++;
        const k = dayKey(ms);
        days[k] = (days[k] || 0) + 1;
        if (!first || ms < first.t) first = { t: ms, id, name: nameOf(id) };
        if (!last || ms > last.t) last = { t: ms, id, name: nameOf(id) };
      }
      total += list.length;
      per.push({ id, name: nameOf(id), n: list.length });
    }
    per.sort((a, b) => b.n - a.n);
    return {
      total,
      count: per.length,
      neverRan: per.filter((p) => p.n === 0).length,
      top: per.filter((p) => p.n > 0).slice(0, 6),
      hour, dow, month,
      busiestDay: busiestOf(days),
      first, last,
    };
  }

  async function logbookTriggers(hass, ids, chunks, concurrency) {
    const out = {};
    ids.forEach((id) => (out[id] = []));
    const idSet = new Set(ids);
    const batches = [];
    for (let i = 0; i < ids.length; i += 25) batches.push(ids.slice(i, i + 25));
    const jobs = [];
    batches.forEach((b) => chunks.forEach((c) => jobs.push(() =>
      hass.callWS({ type: "logbook/get_events", start_time: new Date(c[0]).toISOString(), end_time: new Date(c[1]).toISOString(), entity_ids: b })
    )));
    const res = await pool(jobs, concurrency);
    for (const list of res) {
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        if (!idSet.has(e.entity_id) || !/^trigger/i.test(e.message || "")) continue;
        const ms = typeof e.when === "number" ? e.when * (e.when < 1e12 ? 1000 : 1) : Date.parse(e.when);
        if (Number.isFinite(ms)) out[e.entity_id].push(ms);
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Auswertung: Backups                                                */
  /* ------------------------------------------------------------------ */

  function analyzeBackups(info, eventRows, startMs, endMs) {
    const list = Array.isArray(info && info.backups) ? info.backups : [];
    const items = list
      .map((b) => {
        const t = Date.parse(b.date);
        let bytes = 0;
        if (b.agents && typeof b.agents === "object") {
          bytes = Math.max(0, ...Object.values(b.agents).map((a) => Number(a && a.size) || 0));
        } else if (Number(b.size)) {
          bytes = Number(b.size) * 1048576; // alte API: MB
        }
        const agentIds = b.agents ? Object.keys(b.agents) : b.location ? [String(b.location)] : ["local"];
        const protectedBackup = b.agents
          ? Object.values(b.agents).some((a) => a && a.protected)
          : !!b.protected;
        const auto =
          b.with_automatic_settings === true ||
          (b.with_automatic_settings === undefined && /^(automatic|automatisch)/i.test(b.name || ""));
        return { t, name: b.name || "", bytes, agentIds, protectedBackup, auto };
      })
      .filter((b) => Number.isFinite(b.t));

    const inYear = items.filter((b) => b.t >= startMs && b.t <= endMs).sort((a, b) => a.t - b.t);
    const agentLabel = (id) => {
      if (/cloud/i.test(id)) return "Home Assistant Cloud";
      if (/local|hassio\.local|backup\.local/i.test(id)) return "lokal";
      return id.split(".").pop();
    };
    const locations = {};
    inYear.forEach((b) => b.agentIds.forEach((id) => { const l = agentLabel(id); locations[l] = (locations[l] || 0) + 1; }));

    let maxGap = null;
    const points = inYear.map((b) => b.t);
    for (let i = 1; i < points.length; i++) {
      const g = points[i] - points[i - 1];
      if (!maxGap || g > maxGap.ms) maxGap = { ms: g, from: points[i - 1], to: points[i] };
    }
    const dow = z(7), hour = z(24);
    inYear.forEach((b) => { const d = new Date(b.t); dow[dowOf(d)]++; hour[d.getHours()]++; });
    const biggest = inYear.reduce((m, b) => (!m || b.bytes > m.bytes ? b : m), null);
    const totalBytes = sum(inYear.map((b) => b.bytes));

    let completed = 0;
    let failed = 0;
    if (eventRows) {
      const seen = new Set();
      for (const r of eventRows) {
        const et = r.a && r.a.event_type;
        const ts = Date.parse(r.s);
        if (!et || !Number.isFinite(ts) || ts < startMs || ts > endMs || seen.has(r.s)) continue;
        seen.add(r.s);
        if (et === "completed") completed++;
        else if (et === "failed") failed++;
      }
    }
    const lastT = inYear.length ? inYear[inYear.length - 1].t : null;
    return {
      stored: items.length,
      count: inYear.length,
      auto: inYear.filter((b) => b.auto).length,
      manual: inYear.filter((b) => !b.auto).length,
      encrypted: inYear.filter((b) => b.protectedBackup).length,
      totalBytes,
      avgBytes: inYear.length ? totalBytes / inYear.length : 0,
      biggest: biggest ? { name: biggest.name, t: biggest.t, bytes: biggest.bytes } : null,
      maxGap,
      lastT,
      firstT: inYear.length ? inYear[0].t : null,
      lastAgeMs: lastT ? endMs - lastT : null,
      dow, hour,
      locations: Object.entries(locations).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })),
      eventsAvailable: !!eventRows,
      completed, failed,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Auswertung: Uptime                                                 */
  /* ------------------------------------------------------------------ */

  function analyzeUptime(rows, startMs, endMs, downtimeMin) {
    const boots = [...new Set(rows.map((r) => Date.parse(r.s)).filter((v) => Number.isFinite(v) && v <= endMs))].sort((a, b) => a - b);
    if (!boots.length) return null;
    const dt = downtimeMin * MIN;
    const winStart = Math.max(startMs, boots[0]);
    const sessions = boots
      .map((b, i) => {
        const n = boots[i + 1];
        const to = n != null ? Math.max(b, n - dt) : endMs;
        return { from: Math.max(b, winStart), to: Math.min(to, endMs), current: n == null };
      })
      .filter((s) => s.to > s.from)
      .map((s) => ({ ...s, ms: s.to - s.from }));
    const restartsList = boots.filter((b) => b >= startMs);
    const month = z(12);
    restartsList.forEach((b) => month[new Date(b).getMonth()]++);
    const finished = sessions.filter((s) => !s.current);
    const longest = sessions.reduce((m, s) => (!m || s.ms > m.ms ? s : m), null);
    const total = Math.max(1, endMs - winStart);
    const downtime = boots.filter((b) => b > winStart).length * dt;
    const cur = sessions.find((s) => s.current);
    return {
      restarts: restartsList.length,
      winStart,
      longestMs: longest ? longest.ms : 0,
      longestFrom: longest ? longest.from : null,
      longestIsCurrent: !!(longest && longest.current),
      avgMs: finished.length ? sum(finished.map((s) => s.ms)) / finished.length : null,
      currentMs: cur ? cur.ms : null,
      quota: clamp(1 - downtime / total, 0, 1),
      month,
      busiestMonth: restartsList.length ? argmax(month) : null,
      lastBoot: boots[boots.length - 1],
      downtimeAssumedMin: downtimeMin,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Auswertung: Updates                                                */
  /* ------------------------------------------------------------------ */

  function analyzeUpdateEntity(rows, startMs, endMs) {
    const installs = [];
    const firstSeen = {};
    const anyInst = rows.some((r) => r.a && r.a.installed_version != null);
    let prev = null;
    let onSince;
    let isOn = false;
    rows.forEach((r, i) => {
      const a = r.a || {};
      const inst = a.installed_version != null ? a.installed_version : null;
      const lat = a.latest_version != null ? a.latest_version : null;
      const base = i === 0 && r.t <= startMs + 50;
      if (r.s === "on" && lat != null && !(lat in firstSeen)) firstSeen[lat] = base ? null : r.t;
      if (prev && anyInst) {
        const pInst = prev.a && prev.a.installed_version != null ? prev.a.installed_version : null;
        if (inst != null && pInst != null && String(inst) !== String(pInst) && r.t >= startMs && r.t <= endMs) {
          const avail = firstSeen[inst];
          let wait = avail != null ? r.t - avail : null;
          if (wait != null && wait < 0) wait = null;
          installs.push({ at: r.t, version: String(inst), from: String(pInst), waitMs: wait });
        }
      } else if (!anyInst) {
        // Fallback ohne installed_version: Übergang on -> off gilt als Installation
        if (r.s === "on" && !isOn) { onSince = base ? null : r.t; isOn = true; }
        else if (r.s === "off" && isOn) {
          isOn = false;
          if (r.t >= startMs && r.t <= endMs) {
            installs.push({ at: r.t, version: lat != null ? String(lat) : "", from: "", waitMs: onSince != null ? r.t - onSince : null });
          }
        }
      }
      prev = r;
    });
    return { installs, firstSeen };
  }

  function aggregateUpdates(perEntity, pending) {
    const all = [];
    perEntity.forEach((p) => p.installs.forEach((i) => all.push({ ...i, id: p.id, name: p.name })));
    all.sort((a, b) => a.at - b.at);
    const waits = all.filter((i) => i.waitMs != null);
    const wMs = waits.map((i) => i.waitMs);
    const month = z(12);
    all.forEach((i) => month[new Date(i.at).getMonth()]++);
    const byEnt = perEntity
      .filter((p) => p.installs.length)
      .map((p) => ({ id: p.id, name: p.name, n: p.installs.length }))
      .sort((a, b) => b.n - a.n);
    const slim = (i) => (i ? { name: i.name, version: i.version, waitMs: i.waitMs, at: i.at } : null);
    return {
      count: all.length,
      entities: byEnt.length,
      measured: waits.length,
      avgMs: wMs.length ? sum(wMs) / wMs.length : null,
      medianMs: median(wMs),
      sameDay: waits.filter((i) => i.waitMs < DAY).length,
      instant: waits.filter((i) => i.waitMs < HOUR).length,
      fastest: slim(waits.reduce((m, i) => (!m || i.waitMs < m.waitMs ? i : m), null)),
      slowest: slim(waits.reduce((m, i) => (!m || i.waitMs > m.waitMs ? i : m), null)),
      month,
      busiestMonth: all.length ? argmax(month) : null,
      top: byEnt.slice(0, 5),
      pending,
    };
  }


  /* ------------------------------------------------------------------ */
  /* Auswertung: Energie (Energie-Dashboard + Langzeitstatistik)         */
  /* ------------------------------------------------------------------ */

  function energyStatIds(prefs) {
    const ids = new Set();
    const add = (x) => x && ids.add(x);
    ((prefs && prefs.energy_sources) || []).forEach((s) => {
      if (s.type === "grid") {
        (s.flow_from || []).forEach((f) => { add(f.stat_energy_from); add(f.stat_cost); });
        (s.flow_to || []).forEach((f) => { add(f.stat_energy_to); add(f.stat_compensation); });
      } else {
        add(s.stat_energy_from); add(s.stat_energy_to); add(s.stat_cost);
      }
    });
    ((prefs && prefs.device_consumption) || []).forEach((d) => add(d.stat_consumption));
    return [...ids];
  }

  function normStatRows(list, wantChange = true) {
    const num = (v) => (v == null ? NaN : Number(v));
    return (list || [])
      .map((r) => {
        let t = r.start;
        if (typeof t === "string") t = Date.parse(t);
        else if (t < 1e12) t *= 1000;
        return { t, change: num(r.change), min: num(r.min), max: num(r.max), mean: num(r.mean) };
      })
      .filter((r) => Number.isFinite(r.t) && (!wantChange || Number.isFinite(r.change)));
  }

  async function fetchStatistics(hass, ids, startMs, endMs, concurrency, onProgress, opts = {}) {
    const types = opts.types || ["change"];
    const batches = [];
    for (let i = 0; i < ids.length; i += 40) batches.push(ids.slice(i, i + 40));
    const results = await pool(
      batches.map((b) => async () => {
        const msg = {
          type: "recorder/statistics_during_period",
          start_time: new Date(startMs).toISOString(),
          end_time: new Date(endMs).toISOString(),
          statistic_ids: b,
          period: opts.period || "day",
          types,
          units: opts.units || { energy: "kWh", volume: "m³" },
        };
        try {
          return await hass.callWS(msg);
        } catch (e) {
          delete msg.units;
          return hass.callWS(msg);
        }
      }),
      concurrency,
      onProgress
    );
    const stats = {};
    let failed = 0;
    results.forEach((r) => {
      if (!r || r.__error) { failed++; return; }
      for (const [id, rows] of Object.entries(r)) stats[id] = normStatRows(rows, types.includes("change"));
    });
    return { stats, failed, jobs: batches.length };
  }

  async function energyUnits(hass, prefs) {
    const out = { gas: "m³", water: "m³" };
    const gas = ((prefs && prefs.energy_sources) || []).find((s) => s.type === "gas");
    if (!gas || !gas.stat_energy_from) return out;
    try {
      const meta = await hass.callWS({ type: "recorder/get_statistics_metadata", statistic_ids: [gas.stat_energy_from] });
      const m = Array.isArray(meta) ? meta[0] : null;
      if (m && (m.unit_class === "energy" || /^k?wh$/i.test(m.statistics_unit_of_measurement || ""))) out.gas = "kWh";
    } catch (e) { /* Standard */ }
    return out;
  }

  /**
   * prefs = Ergebnis von energy/get_prefs, stats = { statistic_id: [{t, change}] }.
   * info: { nameOf(id), priceOf(entity_id) -> Zahl|null, fallbackPrice, currency, units, startMs, endMs }
   */
  function analyzeEnergy(prefs, stats, info) {
    const rowsOf = (id) => (id && stats[id]) || [];
    const sumOf = (id) => rowsOf(id).reduce((a, r) => a + r.change, 0);
    const hasStat = (id) => rowsOf(id).length > 0;
    const days = {};
    const month = z(12);
    const E = { imp: 0, exp: 0, solar: 0, battIn: 0, battOut: 0, cost: null, comp: null, gas: null, water: null, currency: info.currency || "EUR" };
    const costOf = (f, kwh, costKey) => {
      if (f[costKey] && hasStat(f[costKey])) return sumOf(f[costKey]);
      const p = f.number_energy_price != null ? Number(f.number_energy_price) : info.priceOf(f.entity_energy_price);
      const price = p != null && Number.isFinite(p) ? p : info.fallbackPrice;
      return price != null ? kwh * price : null;
    };
    const addCost = (cur, v) => (v == null ? cur : (cur == null ? 0 : cur) + v);
    for (const s of (prefs && prefs.energy_sources) || []) {
      if (s.type === "grid") {
        (s.flow_from || []).forEach((f) => {
          const kwh = sumOf(f.stat_energy_from);
          E.imp += kwh;
          rowsOf(f.stat_energy_from).forEach((r) => {
            const k = dayKey(r.t);
            days[k] = (days[k] || 0) + r.change;
            month[new Date(r.t).getMonth()] += r.change;
          });
          E.cost = addCost(E.cost, costOf(f, kwh, "stat_cost"));
        });
        (s.flow_to || []).forEach((f) => {
          const kwh = sumOf(f.stat_energy_to);
          E.exp += kwh;
          E.comp = addCost(E.comp, costOf(f, kwh, "stat_compensation"));
        });
      } else if (s.type === "solar") {
        E.solar += sumOf(s.stat_energy_from);
      } else if (s.type === "battery") {
        E.battOut += sumOf(s.stat_energy_from);
        E.battIn += sumOf(s.stat_energy_to);
      } else if (s.type === "gas" || s.type === "water") {
        const amount = sumOf(s.stat_energy_from);
        const cost = costOf(s, amount, "stat_cost");
        const prev = E[s.type] || { amount: 0, cost: null, unit: s.type === "gas" ? info.units.gas : info.units.water };
        E[s.type] = { amount: prev.amount + amount, cost: addCost(prev.cost, cost), unit: prev.unit };
      }
    }
    E.home = Math.max(0, E.imp + E.solar - E.exp + E.battOut - E.battIn);
    E.autarky = E.home > 0 ? clamp(1 - E.imp / E.home, 0, 1) : null;
    E.selfUse = E.solar > 0 ? clamp((E.solar - E.exp) / E.solar, 0, 1) : null;
    E.days = Math.max(1, (info.endMs - info.startMs) / DAY);
    E.month = month;
    E.busiestMonth = E.imp > 0 ? argmax(month) : null;
    const pk = Object.entries(days).reduce((m, [k, v]) => (!m || v > m.kwh ? { key: k, kwh: v } : m), null);
    E.peakDay = pk && pk.kwh > 0 ? pk : null;
    const devs = ((prefs && prefs.device_consumption) || []).map((d) => ({
      id: d.stat_consumption,
      name: d.name || info.nameOf(d.stat_consumption),
      parent: d.included_in_stat || null,
      kwh: sumOf(d.stat_consumption),
    }));
    const idSet = new Set(devs.map((d) => d.id));
    const topLevel = devs.filter((d) => !d.parent || !idSet.has(d.parent));
    E.tracked = sum(topLevel.map((d) => d.kwh));
    E.untracked = Math.max(0, (E.home || E.tracked) - E.tracked);
    E.avgPrice = E.cost != null && E.imp > 0 ? E.cost / E.imp : null;
    E.devices = devs
      .filter((d) => d.kwh > 0)
      .sort((a, b) => b.kwh - a.kwh)
      .slice(0, 8)
      .map((d) => ({ name: d.name, kwh: d.kwh, child: !!(d.parent && idSet.has(d.parent)) }));
    E.deviceCount = devs.length;
    const has = E.imp > 0 || E.solar > 0 || E.devices.length || E.gas || E.water;
    return has ? E : null;
  }


  /* ------------------------------------------------------------------ */
  /* Auswertung: Temperatur-Extreme (Langzeitstatistik, stündlich)       */
  /* ------------------------------------------------------------------ */

  /** Wertet EINE Gruppe von Thermometern aus (innen, außen oder alle). */
  function analyzeTemperature(stats, info) {
    const toC = (v) => (info.unit === "°F" ? ((v - 32) * 5) / 9 : v);
    const ok = (v) => Number.isFinite(v) && toC(v) >= info.validMin && toC(v) <= info.validMax;
    const sensors = [];
    const days = {};
    let msum = 0;
    let mcnt = 0;
    for (const id of info.ids) {
      let mn = null;
      let mx = null;
      for (const r of stats[id] || []) {
        const vmin = ok(r.min) ? r.min : null;
        const vmax = ok(r.max) ? r.max : null;
        if (vmin != null && (!mn || vmin < mn.v)) mn = { v: vmin, t: r.t };
        if (vmax != null && (!mx || vmax > mx.v)) mx = { v: vmax, t: r.t };
        if (ok(r.mean)) { msum += r.mean; mcnt++; }
        const k = dayKey(r.t);
        const d = days[k] || (days[k] = { min: Infinity, max: -Infinity });
        if (vmin != null) d.min = Math.min(d.min, vmin);
        if (vmax != null) d.max = Math.max(d.max, vmax);
      }
      if (mn || mx) sensors.push({ id, name: info.nameOf(id), min: mn, max: mx });
    }
    if (!sensors.length) return null;
    let hot = 0, summer = 0, frost = 0, ice = 0, n = 0;
    for (const d of Object.values(days)) {
      n++;
      const dmax = d.max === -Infinity ? null : toC(d.max);
      const dmin = d.min === Infinity ? null : toC(d.min);
      if (dmax != null) { if (dmax >= 30) hot++; if (dmax >= 25) summer++; if (dmax < 0) ice++; }
      if (dmin != null && dmin < 0) frost++;
    }
    const pick = (key, better) => sensors.filter((x) => x[key]).reduce((m, x) => (!m || better(x[key].v, m[key].v) ? x : m), null);
    const h = pick("max", (a, c) => a > c);
    const c = pick("min", (a, c2) => a < c2);
    return {
      unit: info.unit,
      sensors: sensors.map((x) => ({ id: x.id, name: x.name })),
      hottest: h ? { name: h.name, v: h.max.v, t: h.max.t } : null,
      coldest: c ? { name: c.name, v: c.min.v, t: c.min.t } : null,
      mean: mcnt ? msum / mcnt : null,
      hot, summer, frost, ice, days: n,
    };
  }

  /** Wandelt Räume (Bereichs-ID oder Name) in Bereichs-IDs um. */
  async function resolveAreaIds(hass, wanted) {
    const ids = new Set();
    const missing = [];
    if (!wanted.length) return { ids, missing };
    let regs = hass.areas;
    if (!regs || !Object.keys(regs).length) {
      try { regs = await hass.callWS({ type: "config/area_registry/list" }); } catch (e) { regs = null; }
    }
    const list = regs
      ? Array.isArray(regs) ? regs.map((a) => ({ id: a.area_id, name: a.name })) : Object.entries(regs).map(([k, a]) => ({ id: a.area_id || k, name: a.name }))
      : [];
    for (const w of wanted) {
      const key = String(w).trim().toLowerCase();
      const hit = list.filter((a) => String(a.id).toLowerCase() === key || String(a.name || "").toLowerCase() === key);
      if (hit.length) hit.forEach((a) => ids.add(a.id));
      else if (list.length) missing.push(w);
      else ids.add(String(w));
    }
    return { ids, missing };
  }

  function areaIdOf(hass, id) {
    const e = hass.entities && hass.entities[id];
    if (!e) return null;
    return e.area_id || (e.device_id && hass.devices && hass.devices[e.device_id] ? hass.devices[e.device_id].area_id : null) || null;
  }

  /** Alle Temperatur-Sensoren, die in den angegebenen Räumen stehen. */
  function tempSensorsIn(hass, cfg, areaIds) {
    if (!areaIds.size) return [];
    return Object.keys(hass.states).filter((id) => {
      if (!id.startsWith("sensor.") || hass.states[id].attributes.device_class !== "temperature") return false;
      const reg = hass.entities && hass.entities[id];
      if (reg && !cfg.include_hidden && (reg.hidden || reg.entity_category)) return false;
      const a = areaIdOf(hass, id);
      return !!a && areaIds.has(a);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Report-Aufbau                                                      */
  /* ------------------------------------------------------------------ */

  /** Wandelt konfigurierte Labels (ID oder Name) in Label-IDs um. */
  async function resolveLabelIds(hass, wanted) {
    const ids = new Set();
    const missing = [];
    if (!wanted.length) return { ids, missing };
    let regs = hass.labels;
    if (!regs) {
      try { regs = await hass.callWS({ type: "config/label_registry/list" }); } catch (e) { regs = null; }
    }
    const list = regs ? (Array.isArray(regs) ? regs : Object.values(regs)) : [];
    for (const w of wanted) {
      const key = String(w).trim().toLowerCase();
      const hit = list.filter((l) => String(l.label_id).toLowerCase() === key || String(l.name || "").toLowerCase() === key);
      if (hit.length) hit.forEach((l) => ids.add(l.label_id));
      else if (list.length) missing.push(w);
      else ids.add(String(w)); // Registry nicht lesbar: Eintrag als ID behandeln
    }
    return { ids, missing };
  }

  function hasExcludedLabel(hass, id, labelIds) {
    if (!labelIds || !labelIds.size) return false;
    const reg = hass.entities && hass.entities[id];
    if (!reg) return false;
    const own = reg.labels || [];
    const dev = reg.device_id && hass.devices && hass.devices[reg.device_id] ? hass.devices[reg.device_id].labels || [] : [];
    return own.some((l) => labelIds.has(l)) || dev.some((l) => labelIds.has(l));
  }

  function pickEntities(hass, cfg, domain, useInclude) {
    const inc = useInclude && cfg.include_entities.length ? makeMatcher(cfg.include_entities) : null;
    const exc = makeMatcher(cfg.exclude_entities);
    const out = [];
    for (const [id, st] of Object.entries(hass.states)) {
      if (!id.startsWith(domain + ".")) continue;
      if (inc && !inc(id)) continue;
      if (exc(id)) continue;
      const reg = hass.entities && hass.entities[id];
      if (reg && !cfg.include_hidden && (reg.hidden || reg.entity_category)) continue;
      if (hasExcludedLabel(hass, id, cfg._labelIds)) continue;
      if (cfg.exclude_groups && (domain === "light" || domain === "switch") && Array.isArray(st.attributes && st.attributes.entity_id)) continue;
      out.push(id);
    }
    return out;
  }

  const friendly = (hass, id) => (hass.states[id] && hass.states[id].attributes && hass.states[id].attributes.friendly_name) || id;

  function areaOf(hass, id) {
    const e = hass.entities && hass.entities[id];
    let a = e && e.area_id;
    if (!a && e && e.device_id) a = hass.devices && hass.devices[e.device_id] && hass.devices[e.device_id].area_id;
    return a ? (hass.areas && hass.areas[a] && hass.areas[a].name) || a : null;
  }

  function findUptimeEntity(hass, cfg) {
    if (cfg.uptime_entity && hass.states[cfg.uptime_entity]) return cfg.uptime_entity;
    if (hass.states["sensor.uptime"]) return "sensor.uptime";
    return (
      Object.keys(hass.states).find(
        (id) => id.startsWith("sensor.") && hass.states[id].attributes.device_class === "timestamp" && /uptime|last_boot/.test(id)
      ) || null
    );
  }

  async function buildReport(hass, cfg, progress) {
    const now = Date.now();
    const startMs = new Date(cfg.year, 0, 1).getTime();
    const fullEnd = new Date(cfg.year + 1, 0, 1).getTime();
    if (startMs > now) throw new Error("year_in_future");
    const endMs = Math.min(now, fullEnd);
    const chunks = monthChunks(startMs, endMs);
    const R = { year: cfg.year, startMs, endMs, partial: now < fullEnd, generatedAt: now, warnings: [], coverageStart: startMs, version: VERSION };
    const lab = await resolveLabelIds(hass, cfg.exclude_labels || []);
    lab.missing.forEach((l) => R.warnings.push({ k: "label_missing", label: l }));
    cfg = { ...cfg, _labelIds: lab.ids };
    const want = new Set(cfg.sections);
    const phases = [];
    if (want.has("lights") || want.has("switches")) phases.push(["onoff", "Lichter & Schalter", "Lights & switches"]);
    if (want.has("energy")) phases.push(["energy", "Energie", "Energy"]);
    if (want.has("temperature") && (cfg.temperature_rooms_indoor.length || cfg.temperature_rooms_outdoor.length)) phases.push(["temperature", "Temperaturen", "Temperatures"]);
    if (want.has("automations")) phases.push(["automations", "Automationen", "Automations"]);
    if (want.has("updates")) phases.push(["updates", "Updates", "Updates"]);
    if (want.has("uptime")) phases.push(["uptime", "Uptime", "Uptime"]);
    if (want.has("backups")) phases.push(["backups", "Backups", "Backups"]);
    let pi = 0;
    const prog = (idx) => (done, total) => progress && progress(phases[idx], (idx + done / Math.max(total, 1)) / phases.length);

    for (const ph of phases) {
      progress && progress(ph, pi / phases.length);
      try {
        if (ph[0] === "onoff") {
          const doms = [];
          if (want.has("lights")) doms.push("light");
          if (want.has("switches")) doms.push("switch");
          const ids = [];
          doms.forEach((d) => ids.push(...pickEntities(hass, cfg, d, true)));
          if (ids.length) {
            const { series, firstT, failed, jobs } = await fetchSeries(
              hass, ids, chunks, 40, { significant: true, minimal: true, noAttributes: true }, cfg.concurrency, prog(pi)
            );
            if (failed) R.warnings.push({ k: "failed", n: failed, of: jobs, what: "onoff" });
            if (firstT != null) R.coverageStart = clamp(firstT, startMs, endMs);
            const parts = { light: [], switch: [] };
            ids.forEach((id) => {
              const dom = id.split(".")[0];
              parts[dom].push({ id, name: friendly(hass, id), area: areaOf(hass, id), st: analyzeOnOff(series[id], startMs, endMs) });
            });
            const L = aggregateOnOff(parts.light);
            const S = aggregateOnOff(parts.switch);
            const C = stripAgg(combineAgg(L, S));
            R.lights = want.has("lights") && parts.light.length ? stripAgg(L) : null;
            R.switches = want.has("switches") && parts.switch.length ? stripAgg(S) : null;
            R.combined = C;
          }
        } else if (ph[0] === "energy") {
          let prefs = null;
          try {
            prefs = await hass.callWS({ type: "energy/get_prefs" });
          } catch (e) { /* nicht konfiguriert */ }
          const ids = energyStatIds(prefs);
          if (!ids.length) {
            R.warnings.push({ k: "no_energy" });
          } else {
            const { stats, failed, jobs } = await fetchStatistics(hass, ids, startMs, endMs, cfg.concurrency, prog(pi));
            if (failed) R.warnings.push({ k: "failed", n: failed, of: jobs, what: "energy" });
            const units = await energyUnits(hass, prefs);
            R.energy = analyzeEnergy(prefs, stats, {
              nameOf: (id) => (hass.states[id] && hass.states[id].attributes.friendly_name) || id,
              priceOf: (eid) => {
                const v = eid && hass.states[eid] ? parseFloat(hass.states[eid].state) : NaN;
                return Number.isFinite(v) ? v : null;
              },
              fallbackPrice: cfg.energy_price_per_kwh != null ? Number(cfg.energy_price_per_kwh) : null,
              currency: (hass.config && hass.config.currency) || "EUR",
              units, startMs, endMs,
            });
          }
        } else if (ph[0] === "temperature") {
          const unit = (hass.config && hass.config.unit_system && hass.config.unit_system.temperature) || "°C";
          const rin = await resolveAreaIds(hass, cfg.temperature_rooms_indoor);
          const rout = await resolveAreaIds(hass, cfg.temperature_rooms_outdoor);
          [...rin.missing, ...rout.missing].forEach((r) => R.warnings.push({ k: "area_missing", label: r }));
          const inIds = tempSensorsIn(hass, cfg, rin.ids);
          const outIds = tempSensorsIn(hass, cfg, rout.ids).filter((id) => !inIds.includes(id));
          const allIds = [...inIds, ...outIds];
          if (!allIds.length) {
            R.warnings.push({ k: "no_temp_sensors" });
          } else {
            const { stats, failed, jobs } = await fetchStatistics(hass, allIds, startMs, endMs, cfg.concurrency, prog(pi), {
              period: "hour", types: ["min", "max", "mean"], units: { temperature: unit },
            });
            if (failed) R.warnings.push({ k: "failed", n: failed, of: jobs, what: "temperature" });
            const noStats = allIds.filter((id) => !(stats[id] && stats[id].length));
            if (noStats.length) R.warnings.push({ k: "no_temp_stats", ids: noStats });
            const base = {
              unit,
              nameOf: (id) => (hass.states[id] && hass.states[id].attributes.friendly_name) || id,
              validMin: Number(cfg.temperature_valid_min), validMax: Number(cfg.temperature_valid_max),
            };
            const group = (ids) => (ids.length ? analyzeTemperature(stats, { ...base, ids }) : null);
            const indoor = group(inIds);
            const outdoor = group(outIds);
            R.temperature = indoor || outdoor
              ? { unit, indoor, outdoor, total: indoor && outdoor ? group(allIds) : null }
              : null;
          }
        } else if (ph[0] === "automations") {
          const ids = pickEntities(hass, cfg, "automation", false);
          if (ids.length) {
            const { series, failed, jobs } = await fetchSeries(
              hass, ids, chunks, 15, { significant: false, minimal: false, noAttributes: false }, cfg.concurrency, prog(pi)
            );
            if (failed) R.warnings.push({ k: "failed", n: failed, of: jobs, what: "automations" });
            let trig = triggersFromHistory(series, startMs, endMs);
            const histTotal = sum(Object.values(trig).map((l) => l.length));
            const hintsInYear = ids.some((id) => {
              const lt = hass.states[id].attributes.last_triggered;
              return lt && Date.parse(lt) >= startMs;
            });
            if (histTotal === 0 && hintsInYear) {
              try { trig = await logbookTriggers(hass, ids, chunks, cfg.concurrency); } catch (e) { /* ignorieren */ }
            }
            R.automations = analyzeAutomations(trig, (id) => friendly(hass, id));
          }
        } else if (ph[0] === "updates") {
          const ids = pickEntities(hass, cfg, "update", false);
          if (ids.length) {
            const { series, failed, jobs } = await fetchSeries(
              hass, ids, [[startMs, endMs]], 10, { significant: false, minimal: false, noAttributes: false }, cfg.concurrency, prog(pi)
            );
            if (failed) R.warnings.push({ k: "failed", n: failed, of: jobs, what: "updates" });
            const clean = (n) => n.replace(/\s+(update|aktualisierung)$/i, "");
            const per = [];
            const pending = [];
            ids.forEach((id) => {
              const a = analyzeUpdateEntity(series[id], startMs, endMs);
              const name = clean(friendly(hass, id));
              per.push({ id, name, installs: a.installs });
              const st = hass.states[id];
              if (st && st.state === "on") {
                const lat = st.attributes.latest_version;
                const since = lat != null && lat in a.firstSeen ? a.firstSeen[lat] : null;
                pending.push({ name, version: lat != null ? String(lat) : "", since });
              }
            });
            pending.sort((x, y) => (x.since ?? Infinity) - (y.since ?? Infinity));
            R.updates = aggregateUpdates(per, pending.slice(0, 8));
            R.updates.entityCount = ids.length;
          }
        } else if (ph[0] === "uptime") {
          const id = findUptimeEntity(hass, cfg);
          if (id) {
            const { series } = await fetchSeries(hass, [id], [[startMs, endMs]], 1, { significant: false, minimal: true, noAttributes: true }, 1, prog(pi));
            R.uptime = analyzeUptime(series[id], startMs, endMs, cfg.restart_downtime_minutes);
          } else {
            R.warnings.push({ k: "no_uptime" });
          }
        } else if (ph[0] === "backups") {
          let info = null;
          try {
            info = await hass.callWS({ type: "backup/info" });
          } catch (e) {
            R.warnings.push({ k: "no_backup" });
          }
          if (info) {
            let ev = null;
            const eid = cfg.backup_event_entity;
            if (eid && hass.states[eid]) {
              try {
                const { series } = await fetchSeries(hass, [eid], [[startMs, endMs]], 1, { significant: false, minimal: false, noAttributes: false }, 1);
                ev = series[eid];
              } catch (e) { /* optional */ }
            }
            R.backups = analyzeBackups(info, ev, startMs, endMs);
          }
        }
      } catch (e) {
        console.warn("[aeb-ha-wrapped]", ph[0], e);
        R.warnings.push({ k: "error", what: ph[0], msg: String((e && e.message) || e) });
      }
      pi++;
    }
    progress && progress(null, 1);
    return R;
  }

  /* ------------------------------------------------------------------ */
  /* Texte, Formatierung, Slides                                        */
  /* ------------------------------------------------------------------ */

  function makeCtx(hass, cfg) {
    let lang = cfg.language === "auto" ? (hass && (hass.locale && hass.locale.language || hass.language)) || "en" : cfg.language;
    lang = String(lang).slice(0, 2) === "de" ? "de" : "en";
    const locale = lang === "de" ? "de-DE" : (hass && hass.locale && hass.locale.language) || "en";
    const tr = (de, en) => (lang === "de" ? de : en);
    // Alle Zahlen werden ohne Nachkommastellen angezeigt (ein zweites Argument wird bewusst ignoriert).
    const nf0 = new Intl.NumberFormat(locale, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    const num = (n) => nf0.format(Math.round(n) || 0);
    const F = {
      n: (v, d = 0) => num(v, d),
      date: (ms, o = { day: "numeric", month: "long" }) => new Date(ms).toLocaleDateString(locale, o),
      dateY: (ms) => new Date(ms).toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" }),
      time: (ms) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
      month: (i) => new Date(2021, i, 1).toLocaleDateString(locale, { month: "long" }),
      dow: (i) => new Date(2021, 0, 4 + i).toLocaleDateString(locale, { weekday: "long" }),
      hr: (h) => (lang === "de" ? `${h} Uhr` : new Date(2021, 0, 1, h).toLocaleTimeString(locale, { hour: "numeric" })),
      dur: (ms, whole = false) => {
        if (ms < 90 * MIN) return `${num(Math.max(1, Math.round(ms / MIN)))} ${tr("Min.", "min")}`;
        if (ms < 48 * HOUR) return `${num(ms / HOUR, !whole && ms < 10 * HOUR ? 1 : 0)} ${tr("Std.", "h")}`;
        return `${num(ms / DAY, !whole && ms < 10 * DAY ? 1 : 0)} ${tr("Tage", "days")}`;
      },
      dateNum: (ms) => new Date(ms).toLocaleDateString(locale, { day: "2-digit", month: "2-digit", year: "numeric" }),
      money: (v, cur) => {
        try { return new Intl.NumberFormat(locale, { style: "currency", currency: cur || "EUR", minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(v); }
        catch (e) { return `${num(v)} ${cur || ""}`; }
      },
      monthN: (i) => new Date(2021, i, 1).toLocaleDateString(locale, { month: "narrow" }),
      bytes: (b) => {
        if (b >= 1073741824) return `${num(b / 1073741824, 1)} GB`;
        return `${num(b / 1048576, b >= 104857600 ? 0 : 1)} MB`;
      },
    };
    return { lang, locale, tr, F };
  }

  function awards(R, tr) {
    const out = [];
    const L = R.lights;
    if (L && L.onMs > 0) {
      const night = (sum(L.hour.slice(22)) + sum(L.hour.slice(0, 5))) / L.onMs;
      const early = sum(L.hour.slice(5, 9)) / L.onMs;
      const eve = sum(L.hour.slice(18, 22)) / L.onMs;
      if (night >= 0.3) out.push(["🦉", tr("Nachteule", "Night owl")]);
      else if (early >= 0.22) out.push(["🐦", tr("Frühaufsteher", "Early bird")]);
      else if (eve >= 0.4) out.push(["🌇", tr("Abendlicht-Fan", "Evening glow fan")]);
    }
    if (R.energy && R.energy.autarky != null && R.energy.solar > 0 && R.energy.autarky >= 0.5) out.push(["☀️", tr("Sonnenkönig", "Solar champion")]);
    const A = R.automations;
    if (A) {
      const per = A.total / Math.max(1, (R.endMs - R.startMs) / DAY);
      if (per >= 20) out.push(["🤖", tr("Automatisierungs-Profi", "Automation pro")]);
      else if (per < 1) out.push(["🧘", tr("Minimalist", "Minimalist")]);
    }
    const U = R.updates;
    if (U && U.medianMs != null) {
      if (U.medianMs < DAY) out.push(["⚡", tr("Update-Blitz", "Update lightning")]);
      else if (U.medianMs >= 7 * DAY) out.push(["🐢", tr("Update-Langschläfer", "Update slowpoke")]);
      else out.push(["☕", tr("Gelassener Updater", "Relaxed updater")]);
    }
    const B = R.backups;
    if (B) {
      if (B.count >= 50) out.push(["🛡️", tr("Backup-Held", "Backup hero")]);
      else if (B.count === 0) out.push(["🎲", tr("Risikofreudig", "Living dangerously")]);
    }
    const Up = R.uptime;
    if (Up && Up.restarts <= 6 && Up.quota >= 0.999) out.push(["🪨", tr("Fels in der Brandung", "Rock solid")]);
    else if (Up && Up.restarts >= 40) out.push(["🔄", tr("Dauer-Rebooter", "Reboot enthusiast")]);
    return out;
  }

  function buildSlides(R, ctx, cfg) {
    const { tr, F } = ctx;
    const slides = [];
    const yearScope = { from: R.startMs, to: R.endMs, trunc: false };
    const histScope = { from: Math.max(R.startMs, R.coverageStart), to: R.endMs, trunc: R.coverageStart > R.startMs + 7 * DAY };
    let scope = yearScope;
    const push = (theme, html, extra) => slides.push({ theme, html, scope, ...(extra || {}) });
    const dataDays = Math.max(1, (R.endMs - Math.max(R.startMs, R.coverageStart)) / DAY);

    const P = () => {
      const sc = scope;
      if (!sc.trunc) return R.partial ? tr("seit Jahresbeginn", "since the start of the year") : tr(`im Jahr ${R.year}`, `in ${R.year}`);
      const d = Math.max(1, Math.round((sc.to - sc.from) / DAY));
      if (d < 14) return d === 1 ? tr("am vergangenen Tag", "over the past day") : tr(`in den vergangenen ${F.n(d)} Tagen`, `over the past ${F.n(d)} days`);
      const w = Math.round(d / 7);
      if (d < 70) return tr(`in den vergangenen ${F.n(w)} Wochen`, `over the past ${F.n(w)} weeks`);
      const m = Math.max(2, Math.round(d / 30.44));
      return tr(`in den vergangenen ${F.n(m)} Monaten`, `over the past ${F.n(m)} months`);
    };
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    const perLine = () => {
      const sc = scope;
      const days = Math.max(1, Math.round((sc.to - sc.from) / DAY));
      return `<div class="kper rise" style="--i:0">📅 ${esc(F.dateNum(sc.from))} – ${esc(F.dateNum(sc.to))} · ${esc(F.n(days))} ${esc(tr("Tage", "days"))}${
        sc.trunc ? ` · ⚠ ${esc(tr("Aufzeichnung beginnt später", "recording starts later"))}` : ""
      }</div>`;
    };
    const kick = (t, noPer) => `<div class="kick rise" style="--i:0">${esc(t)}</div>${noPer ? "" : perLine()}`;
    const line = (html, i = 1, cls = "") => `<p class="line rise ${cls}" style="--i:${i}">${html}</p>`;
    const big = (v, d, unit, i = 2) =>
      `<div class="big rise" style="--i:${i}"><span class="count" data-v="${Math.round(v) || 0}" data-d="0">0</span>${unit ? `<span class="unit">${esc(unit)}</span>` : ""}</div>`;
    const b = (x) => `<b>${esc(x)}</b>`;
    const one = (n) => n === 1;
    const list = (items, fmt, i0 = 4) => {
      const max = Math.max(...items.map((x) => x.v), 1);
      return `<ol class="rank">${items
        .map(
          (x, k) =>
            `<li class="rise" style="--i:${i0 + k}"><span class="rn">${k + 1}</span><span class="nm">${esc(x.name)}</span><span class="vl">${esc(fmt(x))}</span><i style="--w:${((x.v / max) * 100).toFixed(1)}%"></i></li>`
        )
        .join("")}</ol>`;
    };
    const barsChart = (arr, labels, i = 4) => {
      const max = Math.max(...arr, 1e-9);
      const pk = argmax(arr);
      return `<div class="hours rise" style="--i:${i}">${arr
        .map((v, h) => `<span class="${h === pk ? "pk" : ""}" style="--h:${((v / max) * 100).toFixed(1)}%;--k:${h}"></span>`)
        .join("")}</div><div class="hlab rise" style="--i:${i}">${labels.map((l) => `<span>${esc(l)}</span>`).join("")}</div>`;
    };
    const hoursChart = (arr, i = 4) => barsChart(arr, ["0", "6", "12", "18", "23"], i);
    const tiles = (arr, i0 = 3) =>
      `<div class="tiles">${arr
        .map(
          (t, k) =>
            `<div class="tile rise" style="--i:${i0 + k}"><div class="tv"${String(t[0]).length > 8 ? ' style="font-size:16px"' : ""}>${esc(t[0])}</div><div class="tl">${esc(t[1])}</div></div>`
        )
        .join("")}</div>`;

    /* 1 Intro */
    const covWarn = R.coverageStart > R.startMs + 7 * DAY;
    push(
      0,
      `${kick(cfg.title || tr("Dein Smart Home", "Your smart home"), true)}
       <div class="year rise" style="--i:1">${R.year}</div>
       ${line(tr("Dein Jahr in Lichtern, Schaltern &amp; Automationen", "Your year in lights, switches &amp; automations"), 2)}
       ${R.partial ? line(`${tr("Stand", "As of")} ${esc(F.dateY(R.endMs))}`, 3, "dim") : ""}
       ${covWarn ? line(`⚠ ${tr("Verlaufsdaten gibt es erst seit", "History data only available since")} ${esc(F.dateY(R.coverageStart))}`, 4, "dim warn") : ""}
       ${line(tr("Tippe, um weiterzugehen →", "Tap to continue →"), 5, "dim hint")}`
    );

    /* Lichter & Schalter */
    scope = histScope;
    const onOffSlides = (A, kind) => {
      if (!A || !A.count) return;
      const isL = kind === "light";
      const hours = Math.round(A.onMs / HOUR);
      const avgPerDay = A.onMs / A.count / dataDays / HOUR;
      push(
        isL ? 1 : 4,
        `${kick(isL ? tr("Licht an!", "Lights on!") : tr("Schalt-Zentrale", "Switch central"))}
         ${line(
           isL
             ? tr(`Dein${one(A.count) ? "" : "e"} ${b(F.n(A.count) + (one(A.count) ? " Licht" : " Lichter"))} ${one(A.count) ? "hat" : "haben"} ${P()} zusammen geleuchtet:`, `Your ${b(F.n(A.count) + (one(A.count) ? " light" : " lights"))} shone ${P()} for a total of:`)
             : tr(`Dein${one(A.count) ? "" : "e"} ${b(F.n(A.count) + (one(A.count) ? " Schalter" : " Schalter"))} ${one(A.count) ? "war" : "waren"} ${P()} zusammen an:`, `Your ${b(F.n(A.count) + (one(A.count) ? " switch" : " switches"))} ${one(A.count) ? "was" : "were"} on ${P()} for a total of:`),
           1
         )}
         ${big(hours, 0, tr("Stunden", "hours"))}
         ${line(
           tr(
             `Das sind ${b(F.n(A.onMs / DAY, A.onMs / DAY < 10 ? 1 : 0) + " Tage")} am Stück. Im Schnitt war ${isL ? "jede Lampe" : "jeder Schalter"} ${b(F.n(avgPerDay, 1) + " Std.")} pro Tag an.`,
             `That's ${b(F.n(A.onMs / DAY, A.onMs / DAY < 10 ? 1 : 0) + " days")} non-stop. On average each ${isL ? "light" : "switch"} was on ${b(F.n(avgPerDay, 1) + " h")} per day.`
           ),
           3
         )}
         ${line(tr(`${b(F.n(A.ons))} Mal eingeschaltet · ${b(F.n(A.offs))} Mal ausgeschaltet`, `Turned on ${b(F.n(A.ons))} times · off ${b(F.n(A.offs))} times`), 4, "dim")}`
      );
      if (A.top.length) {
        const top = A.top[0];
        const topOns = A.topOns[0];
        push(
          isL ? 2 : 7,
          `${kick(isL ? tr("Dein Lieblingslicht", "Your favourite light") : tr("Dein Lieblingsschalter", "Your favourite switch"))}
           ${line(`${b(top.name)}`, 1, "hero")}
           ${line(tr(`${b(F.dur(top.ms))} Laufzeit, ${b(F.n(top.ons))} Mal eingeschaltet`, `${b(F.dur(top.ms))} on-time, switched on ${b(F.n(top.ons))} times`), 2, "dim")}
           ${list(A.top.slice(0, 5).map((x) => ({ name: x.name, v: x.ms })), (x) => F.dur(x.v), 3)}
           ${topOns && topOns.id !== top.id ? line(tr(`🕹️ Schaltkönig: ${b(topOns.name)} (${F.n(topOns.ons)}×)`, `🕹️ Switch king: ${b(topOns.name)} (${F.n(topOns.ons)}×)`), 9, "dim") : ""}`
        );
      }
      if (isL && A.onMs > 0) {
        const pk = argmax(A.hour);
        push(
          3,
          `${kick(tr("Dein Licht-Rhythmus", "Your light rhythm"))}
           ${line(tr(`${cap(P())} war bei dir um ${b(F.hr(pk))} am meisten Licht an.`, `Most lights were on around ${b(F.hr(pk))} ${P()}.`), 1)}
           ${hoursChart(A.hour, 2)}
           ${A.areas.length ? line(tr(`🏠 Hellster Raum: ${b(A.areas[0].name)} (${F.dur(A.areas[0].ms)})`, `🏠 Brightest room: ${b(A.areas[0].name)} (${F.dur(A.areas[0].ms)})`), 5, "dim") : ""}
           ${A.longest && A.longest.ms > 0 ? line(tr(`⏱️ Längste Dauer am Stück: ${b(A.longest.name)} mit ${b(F.dur(A.longest.ms))}`, `⏱️ Longest streak: ${b(A.longest.name)} at ${b(F.dur(A.longest.ms))}`), 6, "dim") : ""}
           ${A.idle ? line(tr(`🕸️ ${b(F.n(A.idle))} ${one(A.idle) ? "Licht wurde" : "Lichter wurden"} gar nicht benutzt.`, `🕸️ ${b(F.n(A.idle))} ${one(A.idle) ? "light was" : "lights were"} never used.`), 7, "dim") : ""}`
        );
      }
    };
    onOffSlides(R.lights, "light");
    onOffSlides(R.switches, "switch");

    /* Schalt-Rekorde */
    const C = R.combined;
    if (C && C.ons + C.offs > 0) {
      const events = C.ons + C.offs;
      const pkH = argmax(C.evHour);
      const pkD = argmax(C.evDow);
      const pkM = argmax(C.evMonth);
      push(
        5,
        `${kick(tr("Dein Schalt-Rekord", "Your switching record"))}
         ${line(tr(`${cap(P())} wurden Lichter und Schalter`, `Lights and switches were toggled ${P()}`), 1)}
         ${big(events, 0, tr("mal geschaltet", "times"))}
         ${C.busiestDay ? line(tr(`🔥 Wildester Tag: ${b(F.date(Date.parse(C.busiestDay.key + "T12:00:00")))} mit ${b(F.n(C.busiestDay.n))} Schaltvorgängen`, `🔥 Wildest day: ${b(F.date(Date.parse(C.busiestDay.key + "T12:00:00")))} with ${b(F.n(C.busiestDay.n))} switch events`), 3) : ""}
         ${tiles([
           [F.hr(pkH), tr("Lieblingsstunde", "Favourite hour")],
           [F.dow(pkD), tr("Aktivster Wochentag", "Busiest weekday")],
           [F.month(pkM), tr("Aktivster Monat", "Busiest month")],
         ], 4)}`
      );
    }

    /* Energie */
    scope = yearScope;
    const E = R.energy;
    if (E) {
      const mny = (v) => F.money(v, E.currency);
      const dkey = (k) => F.date(Date.parse(k + "T12:00:00"));
      if (E.imp > 0) {
        push(
          9,
          `${kick(tr("Dein Stromverbrauch", "Your electricity"))}
           ${line(tr(`Aus dem Netz hast du ${P()} bezogen:`, `You drew from the grid ${P()}:`), 1)}
           ${big(Math.round(E.imp), 0, "kWh")}
           ${line(
             E.cost != null
               ? tr(`Das kostete ${b(mny(E.cost))} – im Schnitt ${b(F.n(E.imp / E.days, 1) + " kWh")} bzw. ${b(mny(E.cost / E.days))} pro Tag.`, `That cost ${b(mny(E.cost))} – on average ${b(F.n(E.imp / E.days, 1) + " kWh")} or ${b(mny(E.cost / E.days))} per day.`)
               : tr(`Im Schnitt ${b(F.n(E.imp / E.days, 1) + " kWh")} pro Tag.`, `On average ${b(F.n(E.imp / E.days, 1) + " kWh")} per day.`),
             3
           )}
           ${E.peakDay ? line(tr(`🔌 Stromreichster Tag: ${b(dkey(E.peakDay.key))} mit ${b(F.n(E.peakDay.kwh, 1) + " kWh")}`, `🔌 Peak day: ${b(dkey(E.peakDay.key))} with ${b(F.n(E.peakDay.kwh, 1) + " kWh")}`), 4, "dim") : ""}
           ${E.busiestMonth != null ? line(tr(`📅 Verbrauchsstärkster Monat: ${b(F.month(E.busiestMonth))} (${F.n(E.month[E.busiestMonth])} kWh)`, `📅 Highest month: ${b(F.month(E.busiestMonth))} (${F.n(E.month[E.busiestMonth])} kWh)`), 5, "dim") : ""}
           ${E.exp > 0 && E.solar <= 0 ? line(tr(`↩️ Eingespeist: ${b(F.n(E.exp) + " kWh")}`, `↩️ Fed in: ${b(F.n(E.exp) + " kWh")}`), 6, "dim") : ""}`
        );
      }
      if (E.solar > 0) {
        push(
          1,
          `${kick(tr("Sonnenernte", "Solar harvest"))}
           ${line(tr(`Deine Anlage hat ${P()} erzeugt:`, `Your solar system produced ${P()}:`), 1)}
           ${big(Math.round(E.solar), 0, "kWh")}
           ${tiles([
             [E.autarky != null ? `${F.n(E.autarky * 100)} %` : "–", tr("Autarkie", "Self-sufficiency")],
             [E.selfUse != null ? `${F.n(E.selfUse * 100)} %` : "–", tr("Eigenverbrauch", "Self-consumption")],
             [`${F.n(E.exp)} kWh`, tr("eingespeist", "fed in")],
           ], 3)}
           ${E.comp != null && E.comp > 0 ? line(tr(`💶 Einspeisevergütung: ${b(mny(E.comp))}`, `💶 Feed-in revenue: ${b(mny(E.comp))}`), 6, "dim") : ""}`
        );
      }
      if (E.devices.length) {
        const top = E.devices[0];
        const share = (kwh) => (E.home > 0 ? ` (${F.n((kwh / E.home) * 100)} %)` : "");
        push(
          4,
          `${kick(tr("Die Stromfresser", "Energy hogs"))}
           ${line(b(top.name), 1, "hero")}
           ${line(tr(`${b(F.n(top.kwh) + " kWh")}${share(top.kwh)}${E.avgPrice != null ? ` – ca. ${b(mny(top.kwh * E.avgPrice))}` : ""}`, `${b(F.n(top.kwh) + " kWh")}${share(top.kwh)}${E.avgPrice != null ? ` – approx. ${b(mny(top.kwh * E.avgPrice))}` : ""}`), 2, "dim")}
           ${list(E.devices.slice(0, 5).map((x) => ({ name: (x.child ? "↳ " : "") + x.name, v: x.kwh, kwh: x.kwh })), (x) => `${F.n(x.kwh)} kWh`, 3)}
           ${E.home > 0 && E.untracked > 0 ? line(tr(`🕵️ Nicht zugeordnet: ${b(F.n(E.untracked) + " kWh")} (${F.n((E.untracked / E.home) * 100)} %)`, `🕵️ Untracked: ${b(F.n(E.untracked) + " kWh")} (${F.n((E.untracked / E.home) * 100)} %)`), 9, "dim") : ""}`
        );
      }
      if (E.imp > 0 && sum(E.month) > 0) {
        push(
          2,
          `${kick(tr("Dein Stromjahr", "Your electricity year"))}
           ${line(tr(`Am meisten Strom hast du ${P()} im ${b(F.month(argmax(E.month)))} bezogen.`, `You drew the most power ${P()} in ${b(F.month(argmax(E.month)))}.`), 1)}
           ${barsChart(E.month, Array.from({ length: 12 }, (_, i) => F.monthN(i)), 2)}
           ${E.home > 0 ? line(tr(`🏠 Gesamter Hausverbrauch: ${b(F.n(E.home) + " kWh")}`, `🏠 Total home consumption: ${b(F.n(E.home) + " kWh")}`), 5, "dim") : ""}`
        );
      }
      if ((E.gas && E.gas.amount > 0) || (E.water && E.water.amount > 0)) {
        const t = [];
        if (E.gas && E.gas.amount > 0) t.push([`${F.n(E.gas.amount)} ${E.gas.unit}`, tr("Gas", "Gas") + (E.gas.cost != null ? ` · ${mny(E.gas.cost)}` : "")]);
        if (E.water && E.water.amount > 0) t.push([`${F.n(E.water.amount, 1)} ${E.water.unit}`, tr("Wasser", "Water") + (E.water.cost != null ? ` · ${mny(E.water.cost)}` : "")]);
        push(
          7,
          `${kick(tr("Gas & Wasser", "Gas & water"))}
           ${line(tr(`Das hast du ${P()} außerdem verbraucht:`, `You also used ${P()}:`), 1)}
           ${tiles(t, 2)}`
        );
      }
    }

    /* Temperatur: max. 3 Karten (innen, außen, gesamt) */
    const T = R.temperature;
    if (T) {
      scope = yearScope;
      const unit = T.unit;
      const dkey = (t) => `${F.date(t)}, ${F.time(t)}`;
      const deg = (v) => `${F.n(v)} ${unit}`;
      const names = (G) => {
        const n = G.sensors.map((x) => x.name);
        return n.length > 4 ? `${n.slice(0, 4).join(", ")} +${n.length - 4}` : n.join(", ");
      };
      const duo = (G) => `<div class="duo rise" style="--i:2">
          <div class="d"><div class="dl">🔥 ${esc(tr("Höchstwert", "High"))}</div>
            <div class="dv"><span class="count" data-v="${Math.round(G.hottest.v) || 0}" data-d="0">0</span><small>${esc(unit)}</small></div>
            <div class="ds">${esc(G.hottest.name)}<br>${esc(dkey(G.hottest.t))}</div></div>
          <div class="d"><div class="dl">🧊 ${esc(tr("Tiefstwert", "Low"))}</div>
            <div class="dv"><span class="count" data-v="${Math.round(G.coldest.v) || 0}" data-d="0">0</span><small>${esc(unit)}</small></div>
            <div class="ds">${esc(G.coldest.name)}<br>${esc(dkey(G.coldest.t))}</div></div>
        </div>`;
      const card = (theme, title, G, tileList) => {
        if (!G || !G.hottest || !G.coldest) return;
        push(
          theme,
          `${kick(`${tr("Temperatur", "Temperature")} · ${title}`)}
           ${line(tr(`Extremwerte ${P()} · ${b(F.n(G.sensors.length) + " Thermometer")}: ${esc(names(G))}`, `Extremes ${P()} · ${b(F.n(G.sensors.length) + (G.sensors.length === 1 ? " thermometer" : " thermometers"))}: ${esc(names(G))}`), 1, "dim")}
           ${duo(G)}
           ${tiles(tileList, 3)}`
        );
      };
      const meanTile = (G) => [G.mean != null ? deg(G.mean) : "–", tr("Durchschnitt", "Average")];
      card(6, tr("Innen", "Indoors"), T.indoor, T.indoor ? [
        meanTile(T.indoor),
        [deg(T.indoor.hottest.v - T.indoor.coldest.v), tr("Spannweite", "Range")],
      ] : []);
      card(5, tr("Außen", "Outdoors"), T.outdoor, T.outdoor ? [
        meanTile(T.outdoor),
        [F.n(T.outdoor.summer), tr("Sommertage (≥ 25 °C)", "Summer days (≥ 25 °C)")],
        [F.n(T.outdoor.hot), tr("Hitzetage (≥ 30 °C)", "Hot days (≥ 30 °C)")],
        [F.n(T.outdoor.frost), tr("Frosttage (< 0 °C)", "Frost days (< 0 °C)")],
        [F.n(T.outdoor.ice), tr("Eistage (max. < 0 °C)", "Ice days (max < 0 °C)")],
      ] : []);
      if (T.total && T.indoor && T.outdoor) {
        card(2, tr("Gesamt", "Overall"), T.total, [
          [T.indoor.mean != null ? deg(T.indoor.mean) : "–", tr("Ø innen", "Avg. indoors")],
          [T.outdoor.mean != null ? deg(T.outdoor.mean) : "–", tr("Ø außen", "Avg. outdoors")],
          [deg(T.total.hottest.v - T.total.coldest.v), tr("Spannweite gesamt", "Total range")],
        ]);
      }
    }

    /* Automationen */
    scope = histScope;
    const A = R.automations;
    if (A && A.count) {
      const perDay = A.total / Math.max(1, (R.endMs - R.startMs) / DAY);
      const saved = (A.total * (cfg.automation_seconds_saved || 10) * 1000) / HOUR;
      push(
        6,
        `${kick(tr("Deine Automationen", "Your automations"))}
         ${line(tr(`${b(F.n(A.count) + (one(A.count) ? " Automation hat" : " Automationen haben"))} ${P()} für dich gearbeitet:`, `${b(F.n(A.count) + (one(A.count) ? " automation" : " automations"))} worked for you ${P()}:`), 1)}
         ${big(A.total, 0, tr("Auslösungen", "runs"))}
         ${line(tr(`Das sind ${b(F.n(perDay, perDay < 10 ? 1 : 0))} pro Tag.`, `That's ${b(F.n(perDay, perDay < 10 ? 1 : 0))} per day.`), 3)}
         ${A.total ? line(tr(`Hättest du jede Auslösung selbst erledigt (à ${cfg.automation_seconds_saved || 10} Sek.), wären das ${b(F.n(saved, saved < 10 ? 1 : 0) + " Stunden")} Handarbeit gewesen.`, `Doing every run yourself (${cfg.automation_seconds_saved || 10} s each) would have taken ${b(F.n(saved, saved < 10 ? 1 : 0) + " hours")}.`), 4, "dim") : ""}`
      );
      if (A.top.length) {
        const pk = argmax(A.hour);
        push(
          7,
          `${kick(tr("Fleißigste Helfer", "Hardest workers"))}
           ${line(b(A.top[0].name), 1, "hero")}
           ${line(tr(`${b(F.n(A.top[0].n))} Auslösungen ${P()} – dein Automations-MVP`, `${b(F.n(A.top[0].n))} runs ${P()} – your automation MVP`), 2, "dim")}
           ${list(A.top.slice(0, 5).map((x) => ({ name: x.name, v: x.n })), (x) => F.n(x.v) + "×", 3)}
           ${line(tr(`⏰ Meiste Aktivität: ${b(F.hr(pk))}${A.busiestDay ? ` · Rekordtag: ${b(F.date(Date.parse(A.busiestDay.key + "T12:00:00")))} (${F.n(A.busiestDay.n)}×)` : ""}`, `⏰ Peak hour: ${b(F.hr(pk))}${A.busiestDay ? ` · Record day: ${b(F.date(Date.parse(A.busiestDay.key + "T12:00:00")))} (${F.n(A.busiestDay.n)}×)` : ""}`), 9, "dim")}
           ${A.first ? line(tr(`🎆 Erste Auslösung des Jahres: ${b(A.first.name)} am ${F.date(A.first.t)}, ${F.time(A.first.t)}`, `🎆 First run of the year: ${b(A.first.name)} on ${F.date(A.first.t)}, ${F.time(A.first.t)}`), 10, "dim") : ""}
           ${A.neverRan ? line(tr(`😴 ${b(F.n(A.neverRan))} ${one(A.neverRan) ? "Automation ist" : "Automationen sind"} nie angesprungen.`, `😴 ${b(F.n(A.neverRan))} ${one(A.neverRan) ? "automation" : "automations"} never ran.`), 11, "dim") : ""}`
        );
      }
    }

    /* Backups */
    scope = yearScope;
    const B = R.backups;
    if (B) {
      if (B.count > 0) {
        push(
          8,
          `${kick(tr("Sicher ist sicher", "Better safe than sorry"))}
           ${line(tr(`${cap(P())} liegen aktuell`, `Currently stored ${P()}:`), 1)}
           ${big(B.count, 0, B.count === 1 ? tr("Backup", "backup") : tr("Backups", "backups"))}
           ${line(tr(`${b(F.n(B.auto))} automatisch · ${b(F.n(B.manual))} manuell · zusammen ${b(F.bytes(B.totalBytes))}`, `${b(F.n(B.auto))} automatic · ${b(F.n(B.manual))} manual · ${b(F.bytes(B.totalBytes))} in total`), 3)}
           ${tiles([
             [F.bytes(B.avgBytes), tr("Ø Größe", "Avg. size")],
             [B.maxGap ? F.dur(B.maxGap.ms) : "–", tr("Längste Pause", "Longest gap")],
             [B.encrypted ? `${F.n((B.encrypted / B.count) * 100)} %` : "0 %", tr("verschlüsselt", "encrypted")],
           ], 4)}
           ${B.biggest && B.biggest.bytes ? line(tr(`📦 Größtes Backup: ${b(F.bytes(B.biggest.bytes))} am ${F.date(B.biggest.t)}`, `📦 Biggest backup: ${b(F.bytes(B.biggest.bytes))} on ${F.date(B.biggest.t)}`), 7, "dim") : ""}
           ${B.eventsAvailable && (B.completed || B.failed) ? line(tr(`✅ ${b(F.n(B.completed))} automatische Läufe erfolgreich · ❌ ${b(F.n(B.failed))} fehlgeschlagen`, `✅ ${b(F.n(B.completed))} automatic runs succeeded · ❌ ${b(F.n(B.failed))} failed`), 8, "dim") : ""}
           ${B.lastAgeMs != null && R.partial ? line(tr(`🕒 Letztes Backup: vor ${b(F.dur(B.lastAgeMs))}`, `🕒 Last backup: ${b(F.dur(B.lastAgeMs))} ago`), 9, "dim") : ""}
           ${line(tr("Ältere Backups werden von der Aufbewahrungsregel gelöscht und fehlen hier.", "Backups removed by your retention rule are not included."), 10, "dim fine")}`
        );
      } else {
        push(
          8,
          `${kick(tr("Sicher ist sicher", "Better safe than sorry"))}
           ${line(tr(`${cap(P())} wurden`, `${cap(P())} there were`), 1)}
           ${big(0, 0, tr("Backups gefunden", "backups found"))}
           ${line(tr("Vielleicht ein guter Vorsatz fürs neue Jahr? 🙂", "Maybe a good resolution for next year? 🙂"), 3, "dim")}`
        );
      }
    }

    /* Uptime */
    const U = R.uptime;
    scope = U ? { from: U.winStart, to: R.endMs, trunc: U.winStart > R.startMs + 7 * DAY } : yearScope;
    if (U) {
      push(
        9,
        `${kick(tr("Dauerläufer", "Long-distance runner"))}
         ${line(tr(`Dein Home Assistant war ${P()} grob zu`, `Home Assistant was up roughly (${P()})`), 1)}
         ${big(Math.floor(U.quota * 100), 0, "%")}
         ${line(tr("verfügbar", "of the time"), 3, "dim")}
         ${tiles([
           [F.n(U.restarts), U.restarts === 1 ? tr("Neustart", "restart") : tr("Neustarts", "restarts")],
           [F.dur(U.longestMs, true), tr("Längste Laufzeit", "Longest run")],
           [U.avgMs != null ? F.dur(U.avgMs, true) : "–", tr("Ø zwischen Neustarts", "Avg. between restarts")],
         ], 4)}
         ${U.busiestMonth != null && U.restarts > 1 ? line(tr(`🔄 Die meisten Neustarts: ${b(F.month(U.busiestMonth))} (${F.n(U.month[U.busiestMonth])}×)`, `🔄 Most restarts: ${b(F.month(U.busiestMonth))} (${F.n(U.month[U.busiestMonth])}×)`), 7, "dim") : ""}
         ${R.partial && U.currentMs != null ? line(tr(`🟢 Aktuell läuft er seit ${b(F.dur(U.currentMs, true))}`, `🟢 Currently running for ${b(F.dur(U.currentMs, true))}`), 8, "dim") : ""}
         ${line(tr(`Verfügbarkeit geschätzt: ${U.downtimeAssumedMin} Min. Ausfall pro Neustart.`, `Availability estimated: ${U.downtimeAssumedMin} min downtime per restart.`), 9, "dim fine")}`
      );
    }

    /* Updates */
    scope = histScope;
    const Up = R.updates;
    if (Up && Up.entityCount) {
      push(
        2,
        `${kick(tr("Immer aktuell?", "Always up to date?"))}
         ${line(tr(`Du hast ${P()}`, `You installed ${P()}`), 1)}
         ${big(Up.count, 0, Up.count === 1 ? tr("Update installiert", "update") : tr("Updates installiert", "updates"))}
         ${Up.avgMs != null
           ? line(tr(`Im Schnitt hast du ${b(F.dur(Up.avgMs))} nach Veröffentlichung zugegriffen (Median: ${b(F.dur(Up.medianMs))}).`, `On average you installed ${b(F.dur(Up.avgMs))} after release (median: ${b(F.dur(Up.medianMs))}).`), 3)
           : line(tr("Für die Wartezeit lagen keine auswertbaren Daten vor.", "No measurable waiting times available."), 3, "dim")}
         ${Up.measured ? line(tr(`⚡ ${b(F.n(Up.sameDay))} von ${F.n(Up.measured)} noch am selben Tag · ${b(F.n(Up.instant))} innerhalb einer Stunde`, `⚡ ${b(F.n(Up.sameDay))} of ${F.n(Up.measured)} on the same day · ${b(F.n(Up.instant))} within an hour`), 4, "dim") : ""}
         ${Up.entities ? line(tr(`📦 ${b(F.n(Up.entities))} verschiedene Komponenten aktualisiert`, `📦 ${b(F.n(Up.entities))} different components updated`), 5, "dim") : ""}`
      );
      if (Up.fastest || Up.top.length || Up.pending.length) {
        push(
          7,
          `${kick(tr("Update-Details", "Update details"))}
           ${Up.fastest ? line(tr(`🏎️ Schnellste: ${b(Up.fastest.name)} ${esc(Up.fastest.version)} nach ${b(F.dur(Up.fastest.waitMs))}`, `🏎️ Fastest: ${b(Up.fastest.name)} ${esc(Up.fastest.version)} after ${b(F.dur(Up.fastest.waitMs))}`), 1) : ""}
           ${Up.slowest && Up.slowest.waitMs > DAY ? line(tr(`🐌 Längstes Warten: ${b(Up.slowest.name)} ${esc(Up.slowest.version)} – ${b(F.dur(Up.slowest.waitMs))}`, `🐌 Longest wait: ${b(Up.slowest.name)} ${esc(Up.slowest.version)} – ${b(F.dur(Up.slowest.waitMs))}`), 2) : ""}
           ${Up.top.length ? `<div class="sub rise" style="--i:3">${tr("Am häufigsten aktualisiert", "Most updated")}</div>${list(Up.top.slice(0, 4).map((x) => ({ name: x.name, v: x.n })), (x) => F.n(x.v) + "×", 4)}` : ""}
           ${Up.pending.length && R.partial ? line(tr(`⏳ Noch offen: ${b(F.n(Up.pending.length))} ${Up.pending.length === 1 ? "Update" : "Updates"}${Up.pending[0].since ? ` (ältestes seit ${F.dur(R.endMs - Up.pending[0].since)})` : ""}`, `⏳ Still pending: ${b(F.n(Up.pending.length))} update${Up.pending.length === 1 ? "" : "s"}${Up.pending[0].since ? ` (oldest for ${F.dur(R.endMs - Up.pending[0].since)})` : ""}`), 9, "dim") : ""}`
        );
      }
    }

    /* Finale */
    scope = yearScope;
    const aw = awards(R, tr);
    const tl = [];
    if (R.lights && R.lights.onMs) tl.push([F.n(Math.round(R.lights.onMs / HOUR)), tr("Licht-Stunden", "Light hours")]);
    if (C && C.ons + C.offs) tl.push([F.n(C.ons + C.offs), tr("Schaltvorgänge", "Switch events")]);
    if (E && E.imp > 0) tl.push([`${F.n(E.imp)} kWh`, E.cost != null ? `${tr("Strom", "Power")} · ${F.money(E.cost, E.currency)}` : tr("Strom", "Power")]);
    if (A && A.total) tl.push([F.n(A.total), tr("Automations-Läufe", "Automation runs")]);
    if (B) tl.push([F.n(B.count), "Backups"]);
    if (U) tl.push([`${F.n(Math.floor(U.quota * 100))} %`, "Uptime"]);
    if (Up && Up.entityCount) tl.push([F.n(Up.count), "Updates"]);
    const warnTxt = R.warnings
      .map((w) => {
        if (w.k === "no_backup") return tr("Backups: keine Berechtigung oder Backup-Integration fehlt.", "Backups: no permission or backup integration missing.");
        if (w.k === "label_missing") return tr(`Label „${w.label}“ wurde nicht gefunden – es wird nichts ausgeschlossen.`, `Label “${w.label}” not found – nothing is excluded.`);
        if (w.k === "area_missing") return tr(`Raum „${w.label}“ wurde nicht gefunden.`, `Room “${w.label}” not found.`);
        if (w.k === "no_temp_sensors") return tr("Temperatur: In den gewählten Räumen wurden keine Temperatursensoren gefunden.", "Temperature: no temperature sensors found in the selected rooms.");
        if (w.k === "no_temp_stats") return tr(`Temperatur: keine Langzeitstatistik für ${w.ids.join(", ")} (Sensor braucht state_class: measurement).`, `Temperature: no long-term statistics for ${w.ids.join(", ")} (sensor needs state_class: measurement).`);
        if (w.k === "no_energy") return tr("Energie: Energie-Dashboard ist nicht konfiguriert.", "Energy: Energy dashboard is not configured.");
        if (w.k === "no_uptime") return tr("Uptime: keine Uptime-Entität gefunden (Integration „Uptime“ hinzufügen).", "Uptime: no uptime entity found (add the “Uptime” integration).");
        if (w.k === "failed") return tr(`${w.n} von ${w.of} Abfragen (${w.what}) sind fehlgeschlagen – Zahlen können zu niedrig sein.`, `${w.n} of ${w.of} queries (${w.what}) failed – numbers may be too low.`);
        return tr(`Fehler bei ${w.what}.`, `Error in ${w.what}.`);
      })
      .map((t) => `<li>${esc(t)}</li>`)
      .join("");
    push(
      0,
      `${kick(`${R.year} ${tr("im Überblick", "at a glance")}`)}
       ${aw.length ? `<div class="chips rise" style="--i:1">${aw.map((a) => `<span class="chip">${a[0]} ${esc(a[1])}</span>`).join("")}</div>` : ""}
       ${tl.length ? tiles(tl, 2) : ""}
       ${warnTxt ? `<ul class="warns rise" style="--i:9">${warnTxt}</ul>` : ""}
       <div class="actions rise" style="--i:10">
         <button data-act="replay">↺ ${tr("Nochmal", "Replay")}</button>
         <button data-act="refresh">⟳ ${tr("Neu berechnen", "Recalculate")}</button>
         <button data-act="close">✕ ${tr("Schließen", "Close")}</button>
       </div>`,
      { final: true }
    );
    return slides;
  }

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */

  const THEMES = [
    ["#6d28d9", "#be185d", "#f0abfc"], ["#b45309", "#9f1239", "#fde68a"], ["#0369a1", "#4338ca", "#7dd3fc"],
    ["#0f172a", "#5b21b6", "#c4b5fd"], ["#047857", "#0369a1", "#6ee7b7"], ["#be123c", "#b45309", "#fecdd3"],
    ["#6d28d9", "#0e7490", "#a5f3fc"], ["#4d7c0f", "#047857", "#d9f99d"], ["#be185d", "#c2410c", "#fed7aa"],
    ["#0f766e", "#1d4ed8", "#99f6e4"],
  ];

  const STYLE = `
:host{display:block}
*{box-sizing:border-box}
ha-card.teaser{display:block;position:relative;overflow:hidden;cursor:pointer;min-height:170px;height:100%;color:#fff;border:0;
  background:linear-gradient(135deg,#6d28d9,#be185d 60%,#c2410c);transition:transform .2s}
ha-card.teaser:hover{transform:translateY(-1px)}
ha-card.teaser:focus-visible{outline:3px solid #fff;outline-offset:-3px}
.teaser::before,.teaser::after{content:"";position:absolute;border-radius:50%;filter:blur(30px);opacity:.35;animation:drift 12s ease-in-out infinite alternate}
.teaser::before{width:200px;height:200px;background:#f0abfc;top:-60px;right:-40px}
.teaser::after{width:180px;height:180px;background:#fdba74;bottom:-70px;left:-30px;animation-delay:-6s}
.teaser .in{position:relative;z-index:1;padding:20px;height:100%;min-height:170px;display:flex;flex-direction:column;justify-content:flex-end;gap:2px}
.teaser .k{font-size:12px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;opacity:.9}
.teaser .yr{font-size:48px;font-weight:900;line-height:1;letter-spacing:-.04em}
.teaser .go{margin-top:8px;display:inline-flex;align-self:flex-start;align-items:center;gap:6px;background:#fff;color:#4c1d95;
  font-weight:800;border-radius:999px;padding:8px 16px;font-size:14px}
dialog.story{border:0;padding:0;margin:auto;width:min(100vw,440px);height:min(100dvh,820px);max-width:100vw;max-height:100dvh;
  border-radius:24px;background:#000;color:#fff;overflow:hidden;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
dialog.story::backdrop{background:rgba(0,0,0,.8);backdrop-filter:blur(8px)}
@media (max-width:520px){dialog.story{width:100vw;height:100dvh;border-radius:0}}
.stage{position:absolute;inset:0;user-select:none;-webkit-user-select:none;touch-action:manipulation}
.bars{position:absolute;top:14px;left:14px;right:56px;display:flex;gap:4px;z-index:6}
.seg{flex:1;height:3px;background:rgba(255,255,255,.3);border-radius:2px;overflow:hidden}
.seg i{display:block;height:100%;background:#fff;transform:scaleX(0);transform-origin:left}
.x{position:absolute;top:6px;right:8px;z-index:7;background:rgba(0,0,0,.25);color:#fff;border:0;width:36px;height:36px;border-radius:50%;font-size:18px;cursor:pointer}
.x:focus-visible,.actions button:focus-visible{outline:2px solid #fff;outline-offset:2px}
.slide{position:absolute;inset:0;opacity:0;visibility:hidden;transition:opacity .35s,visibility .35s;overflow:hidden;
  background:linear-gradient(160deg,var(--a),var(--b))}
.sc{position:relative;z-index:1;height:100%;padding:72px 28px 84px;display:flex;flex-direction:column;justify-content:safe center;gap:14px;
  overflow-y:auto;overflow-x:hidden;scrollbar-width:none}
.sc::-webkit-scrollbar{display:none}
.slide.active{opacity:1;visibility:visible}
.slide::before,.slide::after{content:"";position:absolute;width:75%;aspect-ratio:1;border-radius:50%;filter:blur(44px);opacity:.28;z-index:0;animation:drift 14s ease-in-out infinite alternate;pointer-events:none}
.slide::before{background:var(--hi);top:-18%;right:-28%}
.slide::after{background:var(--a);bottom:-22%;left:-28%;animation-delay:-7s;filter:blur(50px);opacity:.6}
.kper{font-size:12px;font-weight:600;opacity:.9;margin-top:6px;letter-spacing:.02em}
.kick{font-size:13px;letter-spacing:.16em;text-transform:uppercase;font-weight:800;opacity:.85}
.line{font-size:20px;line-height:1.35;margin:0;font-weight:600}
.line b{color:var(--hi)}
.line.hero{font-size:34px;line-height:1.1;font-weight:900;letter-spacing:-.02em;word-break:break-word}
.line.hero b{color:#fff}
.dim{font-size:16px;font-weight:500;opacity:.88}
.dim.fine{font-size:12px;opacity:.65}
.dim.hint{opacity:.7;margin-top:12px}
.dim.warn{color:#fef3c7}
.big{font-size:clamp(56px,17vw,92px);font-weight:900;line-height:1;letter-spacing:-.04em;display:flex;align-items:baseline;flex-wrap:wrap;gap:.1em;font-variant-numeric:tabular-nums}
.big .unit{font-size:.3em;font-weight:800;color:var(--hi);letter-spacing:0}
.year{font-size:clamp(90px,30vw,150px);font-weight:900;line-height:.9;letter-spacing:-.06em;
  background:linear-gradient(90deg,#fff,var(--hi));-webkit-background-clip:text;background-clip:text;color:transparent}
.sub{font-size:13px;letter-spacing:.1em;text-transform:uppercase;font-weight:700;opacity:.8;margin-top:6px}
.rank{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:12px}
.rank li{display:grid;grid-template-columns:1.8em 1fr auto;align-items:baseline;gap:0 4px;font-size:16px;font-weight:700}
.rank .rn{color:var(--hi);font-weight:900}
.rank .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rank .vl{font-variant-numeric:tabular-nums;opacity:.9}
.rank i{grid-column:1/-1;display:block;height:6px;border-radius:3px;background:rgba(255,255,255,.9);width:var(--w);margin-top:4px;transform:scaleX(0);transform-origin:left}
.hours{display:flex;align-items:flex-end;gap:3px;height:140px;margin-top:8px}
.hours span{flex:1;height:var(--h);min-height:3px;border-radius:3px 3px 0 0;background:rgba(255,255,255,.55);transform:scaleY(0);transform-origin:bottom}
.hours span.pk{background:var(--hi)}
.hlab{display:flex;justify-content:space-between;font-size:11px;opacity:.7;margin-top:-6px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:10px;margin-top:6px}
.tile{background:rgba(255,255,255,.14);border-radius:16px;padding:12px;backdrop-filter:blur(4px)}
.tv{font-size:22px;font-weight:900;line-height:1.1;overflow-wrap:break-word}
.tl{font-size:12px;opacity:.8;margin-top:4px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{background:#fff;color:#1f2937;font-weight:800;font-size:15px;border-radius:999px;padding:7px 14px}
.warns{margin:0;padding-left:18px;font-size:12px;opacity:.8}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.actions button{background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.4);border-radius:999px;padding:8px 14px;font-weight:700;font-size:14px;cursor:pointer}
.actions button:hover{background:rgba(255,255,255,.3)}
.per{position:absolute;left:20px;right:20px;bottom:16px;z-index:3;display:flex;flex-direction:column;align-items:flex-start;gap:4px;pointer-events:none}
.per b{background:rgba(0,0,0,.32);backdrop-filter:blur(4px);border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:6px 12px;font-size:13px;font-weight:800}
.per small{font-size:11px;opacity:.9;padding-left:4px}
.duo{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.duo .d{background:rgba(255,255,255,.14);border-radius:16px;padding:12px}
.duo .dl{font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;opacity:.85}
.duo .dv{font-size:46px;font-weight:900;line-height:1.1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.duo .dv small{font-size:16px;font-weight:800;color:var(--hi);margin-left:3px;letter-spacing:0}
.duo .ds{font-size:12px;line-height:1.35;opacity:.9;overflow-wrap:anywhere}
.rise{opacity:0;transform:translateY(16px)}
.slide.active .rise{animation:rise .6s cubic-bezier(.2,.8,.2,1) forwards;animation-delay:calc(var(--i,0)*.12s + .1s)}
.slide.active .rank i{transform:scaleX(1);transition:transform 1s cubic-bezier(.2,.8,.2,1) calc(var(--i,0)*.12s + .4s)}
.slide.active .hours span{transform:scaleY(1);transition:transform .7s cubic-bezier(.2,.8,.2,1) calc(var(--k,0)*28ms + .5s)}
.loader{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:32px;text-align:center;
  background:linear-gradient(160deg,#6d28d9,#be185d);z-index:8}
.loader .spin{width:56px;height:56px;border-radius:50%;border:5px solid rgba(255,255,255,.3);border-top-color:#fff;animation:spin 1s linear infinite}
.loader .pct{font-size:44px;font-weight:900}
.loader .lb{font-size:16px;opacity:.9}
.loader button{margin-top:8px;background:#fff;color:#4c1d95;border:0;border-radius:999px;padding:10px 20px;font-weight:800;cursor:pointer}
.hidden{display:none!important}
@keyframes rise{to{opacity:1;transform:none}}
@keyframes drift{from{transform:translate(0,0) scale(1)}to{transform:translate(-6%,8%) scale(1.15)}}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){
  .rise{opacity:1;transform:none}.slide.active .rise{animation:none}
  .slide::before,.slide::after,.teaser::before,.teaser::after{animation:none}
  .rank i,.hours span{transform:none!important;transition:none!important}
}
${THEMES.map((t, i) => `.t${i}{--a:${t[0]};--b:${t[1]};--hi:${t[2]}}`).join("\n")}
`;

  class AebHaWrappedCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._idx = 0;
      this._slides = [];
      this._playing = false;
      this._paused = false;
    }

    static getConfigForm() {
      const de = (navigator.language || "en").startsWith("de");
      const L = {
        title: de ? "Titel" : "Title",
        year: de ? "Jahr" : "Year",
        sections: de ? "Bereiche" : "Sections",
        exclude_entities: de ? "Ignorieren: einzelne Entitäten" : "Ignore: single entities",
        exclude_labels: de ? "Ignorieren: Geräte mit diesen Labels" : "Ignore: devices with these labels",
        uptime_entity: de ? "Uptime-Entität" : "Uptime entity",
        temperature_rooms_indoor: de ? "Temperatur: Innenräume" : "Temperature: indoor rooms",
        temperature_rooms_outdoor: de ? "Temperatur: Außenbereiche" : "Temperature: outdoor areas",
        slide_duration: de ? "Sekunden pro Slide" : "Seconds per slide",
        language: de ? "Sprache" : "Language",
      };
      const opt = (v, d, e) => ({ value: v, label: de ? d : e });
      const ignoreHelp = de
        ? "Ignorierte Geräte zählen NICHT bei Schaltvorgängen und Einschaltdauer (Lichter/Schalter) sowie bei Automationen und Updates. Der Energieverbrauch bleibt unverändert."
        : "Ignored devices are NOT counted for switch events and on-time (lights/switches), automations and updates. Energy consumption is not affected.";
      const H = {
        exclude_entities: ignoreHelp,
        exclude_labels: ignoreHelp,
        temperature_rooms_indoor: de ? "Alle Thermometer in diesen Räumen bilden die Karte „Innen“." : "All thermometers in these rooms form the “Indoors” card.",
        temperature_rooms_outdoor: de ? "Alle Thermometer in diesen Räumen bilden die Karte „Außen“. Gibt es beides, kommt eine Karte „Gesamt“ dazu." : "All thermometers in these rooms form the “Outdoors” card. If both exist, an “Overall” card is added.",
      };
      return {
        schema: [
          { name: "title", selector: { text: {} } },
          { name: "year", selector: { number: { min: 2000, max: 2100, mode: "box" } } },
          {
            name: "sections",
            selector: {
              select: {
                multiple: true, mode: "list",
                options: [
                  opt("lights", "Lichter", "Lights"), opt("switches", "Schalter", "Switches"), opt("energy", "Energie", "Energy"), opt("temperature", "Temperaturen", "Temperatures"),
                  opt("automations", "Automationen", "Automations"), opt("backups", "Backups", "Backups"),
                  opt("uptime", "Uptime", "Uptime"), opt("updates", "Updates", "Updates"),
                ],
              },
            },
          },
          { name: "exclude_entities", selector: { entity: { multiple: true, filter: [{ domain: ["light", "switch", "automation", "update"] }] } } },
          { name: "exclude_labels", selector: { label: { multiple: true } } },
          { name: "temperature_rooms_indoor", selector: { area: { multiple: true } } },
          { name: "temperature_rooms_outdoor", selector: { area: { multiple: true } } },
          { name: "uptime_entity", selector: { entity: { filter: [{ domain: "sensor" }] } } },
          { name: "slide_duration", selector: { number: { min: 2, max: 60, step: 1, mode: "slider", unit_of_measurement: "s" } } },
          {
            name: "language",
            selector: { select: { mode: "dropdown", options: [opt("auto", "Automatisch", "Automatic"), { value: "de", label: "Deutsch" }, { value: "en", label: "English" }] } },
          },
        ],
        computeLabel: (s) => L[s.name] || s.name,
        computeHelper: (s) => H[s.name] || "",
      };
    }

    static getStubConfig() {
      return {};
    }

    setConfig(config) {
      const c = { ...DEFAULTS, ...(config || {}) };
      c.year = Number(c.year) || new Date().getFullYear();
      c.sections = (Array.isArray(c.sections) ? c.sections : SECTIONS).filter((s) => SECTIONS.includes(s));
      ["include_entities", "exclude_entities", "exclude_labels", "temperature_rooms_indoor", "temperature_rooms_outdoor"].forEach((k) => (c[k] = Array.isArray(c[k]) ? c[k] : c[k] ? [c[k]] : []));
      c.slide_duration = clamp(Number(c.slide_duration) || 5, 2, 60);
      c.concurrency = clamp(Number(c.concurrency) || 3, 1, 8);
      this._cfg = c;
      this._R = null;
      if (this._hass) this._renderTeaser();
    }

    set hass(hass) {
      const first = !this._hass;
      this._hass = hass;
      if (first && this._cfg) this._renderTeaser();
    }

    getCardSize() {
      return 3;
    }

    getGridOptions() {
      return { columns: 6, rows: 3, min_columns: 3, min_rows: 2 };
    }

    disconnectedCallback() {
      this._stop();
    }

    /* ---------------- Teaser ---------------- */
    _renderTeaser() {
      const ctx = makeCtx(this._hass, this._cfg);
      this._ctx = ctx;
      const { tr } = ctx;
      this.shadowRoot.innerHTML = `
        <style>${STYLE}</style>
        <ha-card class="teaser" tabindex="0" role="button" aria-label="${esc(tr("Jahresrückblick starten", "Start year in review"))}">
          <div class="in">
            <div class="k">${esc(this._cfg.title || tr("Dein Smart Home", "Your smart home"))}</div>
            <div class="yr">${this._cfg.year} Wrapped</div>
            <span class="go">▶ ${esc(tr("Rückblick starten", "Start your recap"))}</span>
          </div>
        </ha-card>
        <dialog class="story" aria-label="${esc(tr("Jahresrückblick", "Year in review"))}">
          <div class="stage">
            <div class="bars"></div>
            <button class="x" data-act="close" aria-label="${esc(tr("Schließen", "Close"))}">✕</button>
            <div class="slides"></div>
            <div class="loader hidden"><div class="spin"></div><div class="pct">0 %</div><div class="lb"></div><button class="retry hidden" data-act="refresh"></button></div>
          </div>
        </dialog>`;
      const sr = this.shadowRoot;
      this._dlg = sr.querySelector("dialog");
      this._stageEl = sr.querySelector(".stage");
      const card = sr.querySelector("ha-card");
      const open = () => this._open();
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open()));
      this._dlg.addEventListener("close", () => this._stop());
      this._dlg.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); this._next(); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); this._prev(); }
      });
      this._dlg.addEventListener("click", (e) => {
        const btn = e.target.closest && e.target.closest("[data-act]");
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "close") this._dlg.close();
        else if (act === "replay") this._play(0);
        else if (act === "refresh") this._open(true);
      });
      this._bindStage();
    }

    _bindStage() {
      const st = this._stageEl;
      let hold = null;
      let held = false;
      st.addEventListener("pointerdown", (e) => {
        if (e.target.closest("button")) return;
        held = false;
        hold = setTimeout(() => { held = true; this._paused = true; }, 220);
      });
      const up = (e) => {
        clearTimeout(hold);
        if (e.target.closest && e.target.closest("button")) return;
        if (held) { this._paused = false; held = false; return; }
        if (!this._slides.length || e.type === "pointercancel") return;
        const r = st.getBoundingClientRect();
        if (e.clientX - r.left < r.width * 0.3) this._prev();
        else this._next();
      };
      st.addEventListener("pointerup", up);
      st.addEventListener("pointercancel", () => { clearTimeout(hold); this._paused = false; held = false; });
    }

    /* ---------------- Laden ---------------- */
    _cacheKey() {
      const c = this._cfg;
      const sig = JSON.stringify([c.year, c.sections, c.include_entities, c.exclude_entities, c.exclude_labels, c.temperature_rooms_indoor, c.temperature_rooms_outdoor, c.temperature_valid_min, c.temperature_valid_max, c.exclude_groups, c.include_hidden, c.uptime_entity, c.backup_event_entity, c.restart_downtime_minutes]);
      let h = 0;
      for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
      return `aeb-ha-wrapped:${VERSION}:${(this._hass.user && this._hass.user.id) || ""}:${h}`;
    }

    _setLoader(show, pct, label, err) {
      const l = this.shadowRoot.querySelector(".loader");
      l.classList.toggle("hidden", !show);
      if (!show) return;
      l.querySelector(".pct").textContent = err ? "😕" : `${Math.round(pct * 100)} %`;
      l.querySelector(".spin").classList.toggle("hidden", !!err);
      l.querySelector(".lb").textContent = label || "";
      const rb = l.querySelector(".retry");
      rb.classList.toggle("hidden", !err);
      rb.textContent = this._ctx.tr("Erneut versuchen", "Try again");
    }

    async _open(force) {
      if (!this._dlg.open) this._dlg.showModal();
      this._stop();
      const { tr } = this._ctx;
      try {
        let R = null;
        const key = this._cacheKey();
        if (!force) {
          try {
            const raw = JSON.parse(localStorage.getItem(key) || "null");
            if (raw && Date.now() - raw.generatedAt < this._cfg.cache_minutes * 60000) R = raw;
          } catch (e) { /* kein Cache */ }
        }
        if (!R) {
          this._setLoader(true, 0, tr("Daten werden gesammelt …", "Collecting data …"));
          const token = (this._token = {});
          R = await buildReport(this._hass, this._cfg, (ph, frac) => {
            if (token !== this._token) return;
            this._setLoader(true, frac, ph ? tr(`${ph[1]} werden ausgewertet …`, `Analysing ${ph[2].toLowerCase()} …`) : tr("Fast fertig …", "Almost done …"));
          });
          try { localStorage.setItem(key, JSON.stringify(R)); } catch (e) { /* Quota */ }
        }
        this._R = R;
        this._startStory(R);
      } catch (e) {
        console.error("[aeb-ha-wrapped]", e);
        const msg = e && e.message === "year_in_future"
          ? tr("Dieses Jahr liegt in der Zukunft.", "That year is in the future.")
          : tr("Die Auswertung ist fehlgeschlagen: ", "Analysis failed: ") + ((e && e.message) || e);
        this._setLoader(true, 0, msg, true);
      }
    }

    /* ---------------- Story ---------------- */
    _startStory(R) {
      this._slides = buildSlides(R, this._ctx, this._cfg);
      const bars = this.shadowRoot.querySelector(".bars");
      const host = this.shadowRoot.querySelector(".slides");
      bars.innerHTML = this._slides.map(() => `<div class="seg"><i></i></div>`).join("");
      host.innerHTML = this._slides.map((s) => `<section class="slide t${s.theme}"><div class="sc">${s.html}</div></section>`).join("");
      this._segs = [...bars.querySelectorAll(".seg i")];
      this._els = [...host.querySelectorAll(".slide")];
      this._setLoader(false);
      this._play(0);
    }

    _play(i) {
      this._idx = clamp(i, 0, this._slides.length - 1);
      this._els.forEach((el, j) => el.classList.toggle("active", j === this._idx));
      this._segs.forEach((s, j) => (s.style.transform = `scaleX(${j < this._idx ? 1 : 0})`));
      this._elapsed = 0;
      this._last = null;
      this._countUp(this._els[this._idx]);
      { const sc = this._els[this._idx].querySelector(".sc"); if (sc) sc.scrollTop = 0; }
      cancelAnimationFrame(this._raf);
      this._playing = true;
      const loop = (ts) => {
        if (!this._playing) return;
        const dt = this._last == null ? 0 : ts - this._last;
        this._last = ts;
        if (!this._paused && !document.hidden) this._elapsed += dt;
        const last = this._idx === this._slides.length - 1 || this._slides[this._idx].final;
        const p = last ? 1 : Math.min(1, this._elapsed / (this._cfg.slide_duration * 1000));
        this._segs[this._idx].style.transform = `scaleX(${p})`;
        if (p >= 1 && !last) this._next();
        else this._raf = requestAnimationFrame(loop);
      };
      this._raf = requestAnimationFrame(loop);
    }

    _next() {
      if (this._idx < this._slides.length - 1) this._play(this._idx + 1);
    }

    _prev() {
      this._play(this._idx > 0 ? this._idx - 1 : 0);
    }

    _stop() {
      this._playing = false;
      this._paused = false;
      cancelAnimationFrame(this._raf);
      this._token = null;
    }

    _countUp(root) {
      const reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      const fmt = (v, d) => new Intl.NumberFormat(this._ctx.locale, { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
      root.querySelectorAll(".count").forEach((el) => {
        const v = parseFloat(el.dataset.v);
        const d = parseInt(el.dataset.d, 10) || 0;
        if (reduce || !Number.isFinite(v)) { el.textContent = fmt(v, d); return; }
        const t0 = performance.now();
        const dur = 1300;
        const step = (now) => {
          const p = Math.min(1, (now - t0) / dur);
          el.textContent = fmt(v * (1 - Math.pow(1 - p, 3)), d);
          if (p < 1 && this._playing) requestAnimationFrame(step);
          else el.textContent = fmt(v, d);
        };
        requestAnimationFrame(step);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Registrierung & Exporte                                            */
  /* ------------------------------------------------------------------ */

  if (typeof customElements !== "undefined" && !customElements.get("aeb-ha-wrapped-card")) {
    customElements.define("aeb-ha-wrapped-card", AebHaWrappedCard);
    // Alter Kartentyp (custom:year-wrapped-card) bleibt als Alias lauffähig.
    if (!customElements.get("year-wrapped-card")) customElements.define("year-wrapped-card", class extends AebHaWrappedCard {});
  }
  if (typeof window !== "undefined") {
    window.customCards = window.customCards || [];
    window.customCards.push({
      type: "aeb-ha-wrapped-card",
      name: "AEB HA Wrapped",
      description: "Jahresrückblick im Wrapped-Stil: Lichter, Schalter, Automationen, Backups, Uptime & Updates.",
      preview: false,
    });
    console.info(`%c AEB HA WRAPPED %c v${VERSION} `, "background:#be185d;color:#fff;font-weight:700", "background:#222;color:#fff");
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      DEFAULTS, makeCtx, buildReport, buildSlides, awards, cleanRows, analyzeOnOff, aggregateOnOff, analyzeAutomations,
      analyzeBackups, analyzeEnergy, analyzeTemperature, resolveLabelIds, hasExcludedLabel, resolveAreaIds, tempSensorsIn, energyStatIds, analyzeUptime, analyzeUpdateEntity, aggregateUpdates, mergeParts, normRows, monthChunks, pickEntities, globToRegExp,
    };
  }
})();
