'use strict';
/*
 * Reader for AiM Solo / Solo DL raw logger dumps (.dat): what RaceStudio2 saves straight from the logger,
 * and what Lapline's USB download produces. Unlike the .drk it carries the raw u-blox GPS fixes, so laps get
 * real positions. Produces the same file object as DRK.parse. Layout notes are in FORMAT.md.
 */
const DAT = (() => {
  const SENTINEL = -12290;          // 0xCFFE: "no value" (e.g. ECU not answering)
  const DATA_START = 0x10000;
  const GPS_LATENCY_TICKS = 3.75;   // fixes arrive ~375 ms after their epoch (matches RaceStudio2's GPS timing)

  function cstr(u8, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) { const c = u8[off + i]; if (!c) break; s += String.fromCharCode(c); }
    return s.trim();
  }

  // a fix's four 11-byte bodies concatenated: u-blox NAV-SOL from `week` on
  function navSol(tick, iTOW, parts) {
    const p = new Uint8Array(44);
    parts.forEach((b, k) => p.set(b, k * 11));
    const pv = new DataView(p.buffer);
    return {
      tick, iTOW, week: pv.getUint16(0, true), fix: p[2],
      X: pv.getInt32(4, true) / 100, Y: pv.getInt32(8, true) / 100, Z: pv.getInt32(12, true) / 100,
      pAcc: pv.getUint32(16, true) / 100,
      vx: pv.getInt32(20, true) / 100, vy: pv.getInt32(24, true) / 100, vz: pv.getInt32(28, true) / 100,
      nsv: p[39],
    };
  }
  // GPS time is 18 leap seconds behind UTC
  const fixDate = f => f && f.week ? new Date(Date.UTC(1980, 0, 6) + f.week * 604800000 + f.iTOW - 18000) : null;

  // First good GPS fix in the leading bytes of a session, without decoding samples: { date, lat, lon } or null.
  // Scans every byte offset for the fix records, so a fix's position is checked to be on the Earth's surface.
  function peek(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let hdr = null;
    for (let i = 0; i + 16 <= u8.length; i++) {
      if (u8[i + 1] !== 0xd3 || u8[i + 15] !== 0xd3) continue;
      if (u8[i] === 0x1e) { hdr = { iTOW: dv.getUint32(i + 6, true), parts: [] }; i += 15; continue; }
      if (u8[i] !== 0x1f || !hdr || u8[i + 2] > 3) continue;
      hdr.parts[u8[i + 2]] = u8.subarray(i + 3, i + 14);
      i += 15;
      if (![0, 1, 2, 3].every(k => hdr.parts[k])) continue;
      const f = navSol(0, hdr.iTOW, hdr.parts), r = Math.hypot(f.X, f.Y, f.Z);
      hdr = null;
      if (f.fix < 2 || r < 6.3e6 || r > 6.4e6 || f.iTOW >= 604800000) continue;
      const [la, lo] = XRK.ecefToLla(f.X, f.Y, f.Z);
      return { date: fixDate(f), lat: la * 180 / Math.PI, lon: lo * 180 / Math.PI };
    }
    return null;
  }

  function parse(buffer, fileName = '') {
    const u8 = new Uint8Array(buffer), dv = new DataView(buffer), n = u8.length;
    if (n < DATA_START + 64) throw new Error('This .dat file is too short to be an AiM logger download.');

    // --- configuration: per-id channel slots and the 10-tick sampling schedule ---
    const slotCache = new Map();
    function slot(id) {
      if (slotCache.has(id)) return slotCache.get(id);
      const o = id < 0x20 ? 0x1800 + id * 0x3c : 0x4000 + (id - 0x20) * 0x3c;
      let empty = true, ff = true;
      for (let k = 0; k < 0x3c; k++) { if (u8[o + k]) empty = false; if (u8[o + k] !== 0xff) ff = false; }
      const s = empty || ff ? null : {
        id, name: cstr(u8, o + 5, 0x0f), code: cstr(u8, o + 0x15, 5), typ: dv.getUint16(o + 0x1e, true),
        lo: dv.getFloat32(o + 0x20, true), hi: dv.getFloat32(o + 0x24, true),
        zero: dv.getFloat32(o + 0x28, true), k2: dv.getFloat32(o + 0x2c, true),
      };
      slotCache.set(id, s);
      return s;
    }
    const sched = [];
    for (let k = 0; k < 10; k++) {
      const list = [];
      for (let o = 200 + 500 * k; u8[o] !== 0xff && list.length < 255; o++) if (slot(u8[o])) list.push(u8[o]);
      sched.push(list);
    }
    if (!sched[0].length) throw new Error('No channel configuration was found in this .dat file.');

    // channel definitions in first-appearance order of the schedule
    const defs = new Map();
    for (const list of sched) for (const id of list) if (!defs.has(id)) {
      const s = slot(id);
      const ch = { ...s, unit: DRK.unitFor(s.code), decimals: Math.min(3, +s.code.slice(4, 5) || 0), label: DRK.PRETTY[s.name] || s.name };
      ch.conv = DRK.converter(ch);
      ch.t = []; ch.v = [];
      defs.set(id, ch);
    }

    // --- sample stream ---
    const sessions = [];              // { startTick, ticks, laps: [{tick, lapNo, timeMs}], fixes: [] }
    let sess = { startTick: 0, ticks: 0, laps: [], fixes: [] };
    let tick = 0, gBase = 0, gps = null, resyncs = 0;
    const resyncAt = [];
    const isPkt = i => i + 16 <= n && u8[i + 1] === 0xd3 && u8[i + 15] === 0xd3 && (u8[i] === 0x1e || u8[i] === 0x1f);
    // lap record: [chk D2][lap u16][lap time ms u32][flag u16: 3 or 0 seen][u16]. Check plausibility, so a
    // session-end marker (D5 D2) followed by sample data is not mistaken for one.
    const isLap = i => {
      if (i + 12 > n || u8[i + 1] !== 0xd2 || u8[i + 9] !== 0 || u8[i + 8] > 0x0f) return false;
      const lap = dv.getUint16(i + 2, true), ms = dv.getUint32(i + 4, true);
      return lap >= 1 && lap <= 500 && ms >= 1000 && ms <= 7200000;
    };
    const erased = i => i + 4 > n || (u8[i] === 0xff && u8[i + 1] === 0xff && u8[i + 2] === 0xff && u8[i + 3] === 0xff);

    function skip(i) {
      for (;;) {
        if (isPkt(i)) {
          if (u8[i] === 0x1e) gps = { tick: gBase + tick, iTOW: dv.getUint32(i + 6, true), parts: [] };
          else if (gps) {
            gps.parts[u8[i + 2]] = u8.subarray(i + 3, i + 14);
            if ([0, 1, 2, 3].every(k => gps.parts[k])) {
              sess.fixes.push(navSol(gps.tick, gps.iTOW, gps.parts));
              gps = null;
            }
          }
          i += 16; continue;
        }
        if (isLap(i)) {
          sess.laps.push({ tick: gBase + tick, lapNo: dv.getUint16(i + 2, true), timeMs: dv.getUint32(i + 4, true) });
          i += 12; continue;
        }
        return i;
      }
    }

    let i = DATA_START;
    outer:
    for (;;) {
      if (erased(i)) {
        // blank flash (e.g. a session that held no data): continue after the next session boundary, if any
        let j = i;
        while (j + 4 <= n && !(u8[j] === 0xd5 && u8[j + 1] === 0xd2 && !erased(j + 2))) j++;
        if (j + 4 > n) break;
        if (tick > 0) { sess.ticks = tick; sessions.push(sess); gBase += Math.ceil(tick / 10) * 10; sess = { startTick: gBase, ticks: 0, laps: [], fixes: [] }; }
        tick = 0; i = j + 2;
        continue;
      }
      for (const id of sched[tick % 10]) {
        i = skip(i);
        if (erased(i) || i + 2 > n) break outer;
        const ch = defs.get(id), r = dv.getInt16(i, true);
        ch.t.push((gBase + tick) * 100);
        ch.v.push(r === SENTINEL ? NaN : ch.conv(r));
        i += 2;
      }
      tick++;
      i = skip(i);
      if (u8[i] === 0xd5 && u8[i + 1] === 0xd2) {                 // end of session
        sess.ticks = tick; sessions.push(sess);
        gBase += Math.ceil(tick / 10) * 10;                       // keep 1 Hz / 2 Hz channels on whole seconds
        sess = { startTick: gBase, ticks: 0, laps: [], fixes: [] };
        tick = 0; i += 2;
        continue;
      }
      if (tick % 10 === 0) {
        if (u8[i + 1] === 0xd0) { i += 2; continue; }             // one-second marker
        // lost sync: look ahead for the next one-second marker
        let j = i, found = false;
        for (; j < Math.min(n - 2, i + 8192); j += 2) if (u8[j + 1] === 0xd0 && !isPkt(j)) { found = true; break; }
        if (!found) break;
        resyncs++; resyncAt.push([i, j, sessions.length + 1, tick]); i = j + 2;
      }
    }
    if (tick > 0) { sess.ticks = tick; sessions.push(sess); gBase += Math.ceil(tick / 10) * 10; }
    const durationMs = Math.max(1, gBase * 100);
    if (!sessions.length) throw new Error('No logged data was found in this .dat file.');

    // --- channels ---
    const channels = [];
    const add = (def, t, v, rate) => {
      const r = DRK.resample(t, v, 0, durationMs, rate);
      channels.push({ id: channels.length, slot: def.id, name: def.name, label: def.label || def.name, code: def.code || '', unit: def.unit,
        decimals: def.decimals, typ: def.typ || 0, count: r.count, rate: r.rate, data: r.data, valid: r.valid, lo: 0, hi: 0 });
    };
    for (const ch of defs.values()) {
      const perSecond = sched.reduce((a, l) => a + l.filter(x => x === ch.id).length, 0);
      add(ch, ch.t, ch.v, perSecond || 10);
    }

    // GPS: fix time = its GPS time-of-week mapped onto the tick timeline of its session, minus the delivery latency
    const G = { T: [], lat: [], lon: [], alt: [], spd: [], hdg: [], nsv: [], pacc: [] };
    let firstFix = null;
    for (const s of sessions) {
      const ok = s.fixes.filter(f => f.fix >= 2 && (f.X || f.Y || f.Z));
      if (!ok.length) continue;
      s.firstFix = ok[0];
      const off = ok.map(f => f.tick - f.iTOW / 100).sort((a, b) => a - b);
      const base = off[off.length >> 1] - GPS_LATENCY_TICKS;
      for (const f of ok) {
        const [la, lo, h] = XRK.ecefToLla(f.X, f.Y, f.Z);
        const ve = -Math.sin(lo) * f.vx + Math.cos(lo) * f.vy;
        const vn = -Math.sin(la) * Math.cos(lo) * f.vx - Math.sin(la) * Math.sin(lo) * f.vy + Math.cos(la) * f.vz;
        G.T.push((base + f.iTOW / 100) * 100);
        G.lat.push(la * 180 / Math.PI); G.lon.push(lo * 180 / Math.PI); G.alt.push(h);
        G.spd.push(Math.hypot(ve, vn) * 3.6); G.hdg.push(Math.atan2(ve, vn) * 180 / Math.PI);
        G.nsv.push(f.nsv); G.pacc.push(f.pAcc);
        if (!firstFix) firstFix = f;
      }
    }
    if (G.T.length > 1) {
      const order = G.T.map((_, k) => k).sort((a, b) => G.T[a] - G.T[b]);
      for (const key of Object.keys(G)) G[key] = order.map(k => G[key][k]);
      const steps = []; for (let k = 1; k < G.T.length; k++) steps.push(G.T[k] - G.T[k - 1]);
      steps.sort((a, b) => a - b);
      const rate = 1000 / Math.max(20, steps[steps.length >> 1] || 250);
      const hdg = G.hdg.slice();
      for (let k = 1; k < hdg.length; k++) hdg[k] -= Math.round((hdg[k] - hdg[k - 1]) / 360) * 360;   // unwrap
      const latG = [], lonG = [], slope = [], gyro = [];
      for (let k = 0; k < G.T.length; k++) {
        const a = Math.max(0, k - 1), b = Math.min(G.T.length - 1, k + 1), dt = (G.T[b] - G.T[a]) / 1000;
        if (dt <= 0 || dt > 1) { latG.push(NaN); lonG.push(NaN); slope.push(NaN); gyro.push(NaN); continue; }
        lonG.push((G.spd[b] - G.spd[a]) / 3.6 / dt / 9.81);
        latG.push(G.spd[k] / 3.6 * (hdg[b] - hdg[a]) * Math.PI / 180 / dt / 9.81);
        gyro.push((hdg[b] - hdg[a]) / dt);
        const run = G.spd[k] / 3.6 * dt;     // the .drk's GPS_Slope and GPS_Gyro, which a .dat doesn't carry
        slope.push(run > 1 ? Math.atan2(G.alt[b] - G.alt[a], run) * 180 / Math.PI : 0);
      }
      const smooth = arr => arr.map((_, k) => {
        let s = 0, c = 0;
        for (let q = Math.max(0, k - 2); q <= Math.min(arr.length - 1, k + 2); q++) if (!isNaN(arr[q])) { s += arr[q]; c++; }
        return c ? s / c : NaN;
      });
      const gdef = (name, unit, decimals, typ) => ({ name, unit, decimals, typ, code: 'GPS' });
      add(gdef('GPS Speed', 'km/h', 1, 3001), G.T, G.spd, rate);
      add(gdef('GPS Heading', 'deg', 1, 3006), G.T, hdg, rate);
      const hc = channels[channels.length - 1];
      for (let k = 0; k < hc.data.length; k++) if (!isNaN(hc.data[k])) hc.data[k] = (((hc.data[k] + 180) % 360) + 360) % 360 - 180;
      add(gdef('GPS LatAcc', 'g', 2, 3003), G.T, smooth(latG), rate);
      add(gdef('GPS LonAcc', 'g', 2, 3004), G.T, smooth(lonG), rate);
      add(gdef('GPS Slope', 'deg', 2, 3005), G.T, smooth(slope), rate);
      add(gdef('GPS Gyro', 'deg/s', 1, 3007), G.T, smooth(gyro), rate);
      add(gdef('GPS Latitude', 'deg', 6, 3010), G.T, G.lat, rate);
      add(gdef('GPS Longitude', 'deg', 6, 3011), G.T, G.lon, rate);
      add(gdef('GPS Altitude', 'm', 0, 0), G.T, G.alt, rate);
      add(gdef('GPS Nsat', '#', 0, 0), G.T, G.nsv, rate);
      add(gdef('GPS PosAccuracy', 'm', 2, 0), G.T, G.pacc, rate);
    }

    // --- sessions and laps: lap records mark each line crossing; their times are the precise lap times ---
    const allLaps = [], outSessions = [];
    sessions.forEach((s, si) => {
      const no = si + 1, laps = [];
      let start = s.startTick * 100;
      s.laps.forEach((r, k) => {
        const end = Math.max(start + 1, r.tick * 100);
        laps.push({ idx: 0, startMs: start, spanMs: end - start, timeMs: r.timeMs, lapNo: r.lapNo || k + 1, session: no,
          kind: k === 0 ? 'out' : k === s.laps.length - 1 ? 'in' : 'lap' });
        start = end;
      });
      if (!laps.length) laps.push({ idx: 0, startMs: start, spanMs: s.ticks * 100, timeMs: s.ticks * 100, lapNo: 1, session: no, kind: 'out' });
      DRK.alignCrossings(laps);
      const first = laps[0], last = laps[laps.length - 1];
      const span = last.startMs + last.spanMs - first.startMs;
      const timed = laps.filter(l => l.kind === 'lap');
      outSessions.push({ no, laps, best: timed.length ? timed.reduce((a, b) => (b.timeMs < a.timeMs ? b : a)) : null,
        whole: { idx: -no, startMs: first.startMs, spanMs: span, timeMs: span, lapNo: 0, session: no, kind: 'session' } });
      allLaps.push(...laps);
    });
    allLaps.forEach((l, k) => (l.idx = k));
    const timed = allLaps.filter(l => l.kind === 'lap');
    const best = timed.length ? timed.reduce((a, b) => (b.timeMs < a.timeMs ? b : a)) : null;

    // dates from GPS fixes
    const date = fixDate(firstFix);
    sessions.forEach((s, si) => (outSessions[si].date = fixDate(s.firstFix)));

    const file = {
      fileName, format: 'dat', date, durationMs, channels, laps: allLaps, sessions: outSessions, best,
      truncated: false, resyncs, resyncAt,
      meta: { vehicle: '', track: '', driver: '', name: '' },
      masterRate: Math.min(50, Math.max(...channels.map(c => c.rate), 1)),
    };
    file.byName = new Map(channels.map(c => [c.name, c]));
    file.speedCh = channels.find(c => c.typ === 3001) || channels.find(c => c.unit === 'km/h' && c.valid);
    file.headingCh = channels.find(c => c.typ === 3006);
    file.latCh = channels.find(c => c.typ === 3010);
    file.lonCh = channels.find(c => c.typ === 3011);
    if (G.T.length > 1) file.fixes = { t: G.T, lat: G.lat, lon: G.lon, alt: G.alt };
    return file;
  }

  return { parse, peek };
})();
