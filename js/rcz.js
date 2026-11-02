'use strict';
/*
 * Reader for RaceChrono session exports (.rcz): a ZIP of session.json (laps, track) plus binary channel files.
 * Produces the same file object as DRK.parse. Layout notes are in FORMAT.md.
 */
const RCZ = (() => {
  // ---- minimal ZIP reader (central directory + raw deflate via DecompressionStream) ----
  function zipEntries(u8, dv) {
    let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('This .rcz is not a valid ZIP archive.');
    const count = dv.getUint16(e + 10, true), entries = new Map();
    let p = dv.getUint32(e + 16, true);
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
      entries.set(name, { method, csize, local });
      p += 46 + nl + xl + cl;
    }
    return entries;
  }
  async function readEntry(u8, dv, ent) {
    const o = ent.local, data = u8.subarray(o + 30 + dv.getUint16(o + 26, true) + dv.getUint16(o + 28, true));
    const raw = data.subarray(0, ent.csize);
    if (ent.method === 0) return raw;
    if (ent.method !== 8) throw new Error('Unsupported compression in .rcz');
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // RaceChrono channel type ids seen in exports -> [name, unit, scale, decimals]. CAN ids were identified
  // from value ranges and vehicle dynamics in a BMW E46 session (wheel instances: 3 RR, 4 RL, 5 FR, 6 FL).
  const TYPES = {
    4: ['Speed', 'km/h', 3.6, 1], 1001: ['Steering Angle', 'deg', 1, 1], 1002: ['Brake', '%', 1, 0], 1003: ['Clutch', '%', 1, 0],
    1010: ['Odometer', 'km', 0.001, 1], 1020: ['Outside Temp', '°C', 1, 0], 10024: ['RPM', 'rpm', 1, 0],
    10025: ['Throttle', '%', 1, 1], 10026: ['Coolant Temp', '°C', 1, 1], 10031: ['Intake Temp', '°C', 1, 0],
    10066: ['Oil Temp', '°C', 1, 1],
  };
  const WHEELS = { 3: 'RR', 4: 'RL', 5: 'FR', 6: 'FL' };
  function typeInfo(id) {
    if ((id & 0x7fff) === 1015) return ['Wheel Speed ' + (WHEELS[id >> 15] || id >> 15), 'km/h', 3.6, 1];
    return TYPES[id] || ['Channel ' + id, '', 1, 2];
  }

  function interp(t, v, x) {
    let lo = 0, hi = t.length - 1;
    if (x <= t[0]) return v[0];
    if (x >= t[hi]) return v[hi];
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= x) lo = m; else hi = m; }
    return v[lo] + (v[hi] - v[lo]) * (x - t[lo]) / (t[hi] - t[lo] || 1);
  }

  // Bluetooth CAN/OBD readers can deliver data seconds late. Estimate the lag against GPS speed in
  // overlapping windows; returns lag(t) in ms (CAN value at GPS time g sits at CAN time g + lag), or null.
  function estimateLag(gT, gV, cT, cRaw) {
    // CAN speed on a uniform 20 ms grid, so each lookup is O(1)
    const G0 = cT[0], n = Math.floor((cT[cT.length - 1] - G0) / 20) + 1, U = new Float64Array(n);
    for (let k = 0, j = 0; k < n; k++) {
      const x = G0 + k * 20;
      while (j < cT.length - 2 && cT[j + 1] <= x) j++;
      U[k] = cRaw[j] + (cRaw[j + 1] - cRaw[j]) * Math.min(1, Math.max(0, (x - cT[j]) / (cT[j + 1] - cT[j] || 1)));
    }
    const at = x => U[Math.min(n - 1, Math.max(0, Math.round((x - G0) / 20)))];
    const err = (idx, lag) => { let e = 0; for (const i of idx) e += Math.abs(at(gT[i] + lag) - gV[i]); return e / idx.length; };
    const pts = [];
    for (let c = gT[0]; c < gT[gT.length - 1]; c += 15000) {
      let idx = [];
      for (let i = 0; i < gT.length; i++) if (Math.abs(gT[i] - c) <= 20000 && gV[i] > 3) idx.push(i);
      if (idx.length < 40) continue;
      if (idx.length > 120) { const step = idx.length / 120; idx = Array.from({ length: 120 }, (_, k) => idx[Math.floor(k * step)]); }
      let best = null;
      for (let lag = -15000; lag <= 15000; lag += 500) { const e = err(idx, lag); if (!best || e < best.e) best = { e, lag }; }
      for (let lag = best.lag - 500; lag <= best.lag + 500; lag += 50) { const e = err(idx, lag); if (e < best.e) best = { e, lag }; }
      if (best.e < 0.5 * err(idx, 0)) pts.push([c, best.lag]);
    }
    if (pts.length < 3) return null;
    const lags = pts.map(p => p[1]).sort((a, b) => a - b), median = lags[lags.length >> 1];
    if (Math.abs(median) < 300) return null;
    const sm = pts.map((p, k) => {   // 3-point median against outliers
      const w = pts.slice(Math.max(0, k - 1), k + 2).map(q => q[1]).sort((a, b) => a - b);
      return [p[0], w[w.length >> 1]];
    });
    return { median, at: t => interp(sm.map(p => p[0]), sm.map(p => p[1]), t) };
  }

  async function parse(buffer, fileName = '') {
    const u8 = new Uint8Array(buffer), dv = new DataView(buffer);
    const entries = zipEntries(u8, dv);
    if (!entries.has('session.json')) throw new Error('This .rcz has no session.json.');
    const read = async n => entries.has(n) ? readEntry(u8, dv, entries.get(n)) : null;
    const json = async n => { const b = await read(n); return b ? JSON.parse(new TextDecoder().decode(b)) : null; };
    const session = await json('session.json');
    const t0 = session.firstTimestamp, durationMs = Math.max(1, session.latestTimestamp - t0);
    const i64 = b => { const d = new DataView(b.buffer, b.byteOffset, b.byteLength), out = new Float64Array(b.byteLength >> 3); for (let k = 0; k < out.length; k++) out[k] = Number(d.getBigInt64(8 * k, true)) - t0; return out; };
    const i32 = b => new Int32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const f64 = b => new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const medianStep = t => { const d = []; for (let k = 1; k < t.length; k++) d.push(t[k] - t[k - 1]); d.sort((a, b) => a - b); return d[d.length >> 1] || 100; };

    // group channel files: channel_<devType>_<devId>_<sensor>_<field>_<n> / channel2_<devType>_<devId>_<sensor>_<type>_3
    const sensors = new Map();
    for (const name of entries.keys()) {
      const m = name.match(/^channel(2?)_(\d+)_(\d+)_(\d+)_(\d+)_(\d+)$/);
      if (!m) continue;
      const key = `${m[2]}_${m[3]}_${m[4]}`;
      let s = sensors.get(key);
      if (!s) sensors.set(key, s = { devType: +m[2], devId: +m[3], sensor: +m[4], fields: new Map(), values: [] });
      if (m[1]) s.values.push({ name, type: +m[5] }); else s.fields.set(+m[5], name);
    }

    const channels = [];
    const add = (name, unit, decimals, t, v, extra = {}) => {
      const r = DRK.resample(t, v, 0, durationMs, 1000 / medianStep(t));
      channels.push({ id: channels.length, name, label: name, code: extra.code || '', unit, decimals, typ: extra.typ || 0,
        count: r.count, rate: r.rate, data: r.data, valid: r.valid, lo: 0, hi: 0 });
      return channels[channels.length - 1];
    };

    // GPS device (type 1): ints; position = lat/lon pairs in degrees * 6e6, speed mm/s, altitude mm, bearing deg*1000
    let gps = null;
    for (const s of sensors.values()) {
      if (s.devType !== 1 || !s.fields.has(1) || !s.fields.has(3)) continue;
      const T = i64(await read(s.fields.get(1))), pos = i32(await read(s.fields.get(3)));
      const field = async k => s.fields.has(k) ? i32(await read(s.fields.get(k))) : null;
      const spd = await field(4), alt = await field(5), brg = await field(6), sats = await field(30002);
      const lat = [], lon = [];
      for (let k = 0; k < T.length; k++) { lat.push(pos[2 * k] / 6e6); lon.push(pos[2 * k + 1] / 6e6); }
      gps = { T: Array.from(T), V: spd ? Array.from(spd, x => x / 1000) : null };
      if (spd) add('GPS Speed', 'km/h', 1, gps.T, gps.V.map(x => x * 3.6), { typ: 3001, code: 'GPS' });
      if (brg) {
        const h = Array.from(brg, x => x / 1000);
        for (let k = 1; k < h.length; k++) h[k] -= Math.round((h[k] - h[k - 1]) / 360) * 360;   // unwrap
        const hc = add('GPS Heading', 'deg', 1, gps.T, h, { typ: 3006, code: 'GPS' });
        for (let k = 0; k < hc.data.length; k++) if (!isNaN(hc.data[k])) hc.data[k] = (((hc.data[k] + 180) % 360) + 360) % 360 - 180;
        if (spd) {   // GPS-derived accelerations for the G-G (+ right turn, + accelerating); skip across dropouts
          const latG = [], lonG = [];
          for (let k = 0; k < T.length; k++) {
            const a = Math.max(0, k - 1), b = Math.min(T.length - 1, k + 1), dt = (T[b] - T[a]) / 1000;
            if (dt <= 0 || dt > 0.5) { latG.push(NaN); lonG.push(NaN); continue; }
            lonG.push((gps.V[b] - gps.V[a]) / dt / 9.81);
            latG.push(gps.V[k] * (h[b] - h[a]) * Math.PI / 180 / dt / 9.81);
          }
          add('GPS LatAcc', 'g', 2, gps.T, latG, { typ: 3003, code: 'GPS' });
          add('GPS LonAcc', 'g', 2, gps.T, lonG, { typ: 3004, code: 'GPS' });
        }
      }
      add('GPS Latitude', 'deg', 6, gps.T, lat, { typ: 3010, code: 'GPS' });
      add('GPS Longitude', 'deg', 6, gps.T, lon, { typ: 3011, code: 'GPS' });
      if (alt) add('GPS Altitude', 'm', 0, gps.T, Array.from(alt, x => x / 1000), { code: 'GPS' });
      if (sats) add('GPS Satellites', '#', 0, gps.T, Array.from(sats), { code: 'GPS' });
      break;
    }

    // other devices (CAN/OBD...): int64 timestamps + float64 values per channel type
    const devs = new Map();
    for (const s of sensors.values()) {
      if (s.devType === 1 || !s.fields.has(1) || !s.values.length) continue;
      const T = i64(await read(s.fields.get(1)));
      for (const v of s.values) {
        const V = f64(await read(v.name));
        if (!devs.has(s.devId)) devs.set(s.devId, []);
        devs.get(s.devId).push({ type: v.type, T: Array.from(T.subarray(0, V.length)), V: Array.from(V) });
      }
    }
    let syncNote = '';
    for (const [devId, list] of devs) {
      const speed = list.find(c => c.type === 4);
      const lag = gps && gps.V && speed ? estimateLag(gps.T, gps.V, speed.T, speed.V) : null;
      if (lag) syncNote = `CAN/OBD data arrived ${(-lag.median / 1000).toFixed(1)} s ${lag.median < 0 ? 'late' : 'early'}; shifted to match GPS`;
      for (const c of list.sort((a, b) => a.type - b.type)) {
        let T = c.T;
        if (lag) { let prev = -Infinity; T = T.map(t => (prev = Math.max(prev, t - lag.at(t)))); }
        const [name, unit, scale, dec] = typeInfo(c.type);
        add(name, unit, dec, T, scale === 1 ? c.V : c.V.map(x => x * scale), { code: `dev ${devId} / type ${c.type}` });
      }
    }
    if (!channels.length) throw new Error('No channels were found in this .rcz file.');

    // laps: RaceChrono lists start/finish timestamps; the last one is usually open (driving into the pits)
    const laps = [];
    const rl = (session.laps || []).slice().sort((a, b) => a.number - b.number);
    if (rl.length && rl[0].startTimestamp - t0 > 2000)
      laps.push({ idx: 0, startMs: 0, spanMs: rl[0].startTimestamp - t0, lapNo: 0, session: 1, kind: 'out' });
    for (const l of rl) {
      const start = l.startTimestamp - t0, end = (l.finishTimestamp || session.latestTimestamp) - t0;
      if (end <= start) continue;
      laps.push({ idx: laps.length, startMs: start, spanMs: end - start, lapNo: l.number, session: 1,
        kind: l.finishTimestamp && !l.isInvalid ? 'lap' : 'in' });
    }
    laps.forEach(l => (l.timeMs = l.spanMs));
    if (!laps.length) laps.push({ idx: 0, startMs: 0, spanMs: durationMs, timeMs: durationMs, lapNo: 1, session: 1, kind: 'lap' });
    const timed = laps.filter(l => l.kind === 'lap');
    const best = timed.length ? timed.reduce((a, b) => (b.timeMs < a.timeMs ? b : a)) : null;
    const last = laps[laps.length - 1];
    const whole = { idx: -1, startMs: laps[0].startMs, spanMs: last.startMs + last.spanMs - laps[0].startMs, lapNo: 0, session: 1, kind: 'session' };
    whole.timeMs = whole.spanMs;

    const file = {
      fileName, format: 'rcz', date: new Date(session.timeCreated || t0), durationMs, channels, laps,
      sessions: [{ no: 1, laps, whole, best }], best, truncated: false, syncNote,
      meta: { vehicle: 'RaceChrono', track: session.trackName || '', driver: '', name: '' },
      masterRate: Math.min(50, Math.max(...channels.map(c => c.rate), 1)),
    };
    file.byName = new Map(channels.map(c => [c.name, c]));
    // distance comes from the speed channel: prefer GPS unless it has dropouts and a CAN speed exists
    const gpsSpeed = channels.find(c => c.typ === 3001), canSpeed = file.byName.get('Speed');
    file.speedCh = gpsSpeed && (!canSpeed || gpsSpeed.valid > 0.9 * gpsSpeed.count) ? gpsSpeed : canSpeed || gpsSpeed;
    file.headingCh = channels.find(c => c.typ === 3006);
    file.latCh = channels.find(c => c.typ === 3010);
    file.lonCh = channels.find(c => c.typ === 3011);
    return file;
  }

  return { parse };
})();
