'use strict';
/*
 * One lap as a small standalone file, for sharing laps between drivers. Every channel's samples are kept, at its own
 * rate, from some time before the lap to some time after it (so a lap from another logger can still be re-cut at a
 * different start line; the app sends up to half a lap either side), quantised to a little finer than they are displayed, and delta-coded so they gzip well.
 * The copy starts on a sample of the slowest channel, where the samples of channels at multiples of its rate line up.
 *
 * Layout: "LAPL", u32 header length, JSON header, zero padding to a multiple of 4, then per channel n Int32 values
 * (little-endian): the change from the previous value in units of 10^-dec, or NAN for no data.
 */
const LapFile = (() => {
  const MAGIC = 0x4c50414c, NAN = -2147483648, PAD_MS = 5000;

  // Linear interpolation of a channel at time ts (s); a missing neighbour falls back to the other one.
  function at(ch, ts) {
    const f = ts * ch.rate, k = Math.floor(f), d = ch.data;
    if (k < 0 || k >= d.length) return NaN;
    const a = d[k], b = k + 1 < d.length ? d[k + 1] : NaN;
    if (isNaN(a)) return b;
    if (isNaN(b)) return a;
    if (ch.typ === 3006 && Math.abs(b - a) > 180) return f - k < 0.5 ? a : b;   // heading wraps at ±180°
    return a + (b - a) * (f - k);
  }

  // padMs of driving either side of the lap goes along too (from the laps before and after it), kept within [lo, hi]
  // ms (its session), so the copy can be re-cut at another logger's start/finish line.
  function encode(file, lap, padMs = PAD_MS, [lo, hi] = [0, file.durationMs]) {
    const rmin = Math.min(...file.channels.filter(c => c.valid).map(c => c.rate));
    const t0 = Math.max(0, Math.floor(Math.max(lo, lap.startMs - padMs) / 1000 * rmin) / rmin * 1000);
    const t1 = Math.min(file.durationMs, hi, lap.startMs + lap.spanMs + padMs);
    const heads = [], bodies = [];
    for (const c of file.channels) {
      if (!c.valid) continue;
      const n = Math.floor((t1 - t0) / 1000 * c.rate) + 1, v = new Float64Array(n);
      const f0 = t0 / 1000 * c.rate, k0 = Math.round(f0), exact = Math.abs(f0 - k0) < 1e-3;   // else interpolate
      let base = NaN, span = 0;
      for (let k = 0; k < n; k++) {
        v[k] = exact ? (k0 + k < c.data.length ? c.data[k0 + k] : NaN) : at(c, t0 / 1000 + k / c.rate);
        if (isFinite(v[k])) { if (isNaN(base)) base = v[k]; span = Math.max(span, Math.abs(v[k] - base)); }
      }
      if (isNaN(base)) continue;
      let dec = c.typ === 3010 || c.typ === 3011 ? 7 : Math.min(6, (c.decimals ?? 2) + 1);   // positions to ~1 cm
      while (dec > 0 && span * 10 ** dec > 1e9) dec--;
      const scale = 10 ** dec, q = new Int32Array(n);
      let prev = 0;
      for (let k = 0; k < n; k++) {
        if (!isFinite(v[k])) { q[k] = NAN; continue; }
        const r = Math.round((v[k] - base) * scale);
        q[k] = r - prev; prev = r;
      }
      heads.push({ name: c.name, label: c.label, code: c.code || '', unit: c.unit, decimals: c.decimals, typ: c.typ || 0, rate: c.rate, n, base, dec });
      bodies.push(q);
    }
    const head = {
      v: 1, startMs: lap.startMs - t0, spanMs: lap.spanMs, timeMs: lap.timeMs, durationMs: t1 - t0, channels: heads,
      speed: file.speedCh?.name, heading: file.headingCh?.name, lat: file.latCh?.name, lon: file.lonCh?.name, fmt: file.format,
    };
    const hb = new TextEncoder().encode(JSON.stringify(head)), o0 = (8 + hb.length + 3) & ~3;
    const out = new Uint8Array(o0 + bodies.reduce((s, q) => s + q.byteLength, 0)), dv = new DataView(out.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(4, hb.length, true); out.set(hb, 8);
    let o = o0;
    for (const q of bodies) {
      for (let k = 0; k < q.length; k++, o += 4) dv.setInt32(o, q[k], true);
    }
    return out.buffer;
  }

  /*
   * Rebuild a file object like the log readers make, with one session of one lap.
   * info: { name, meta: { track, vehicle, driver }, date, lapNo }
   */
  function decode(buf, info) {
    const dv = new DataView(buf);
    if (buf.byteLength < 8 || dv.getUint32(0, true) !== MAGIC) throw new Error('not a Lapline lap file');
    const hl = dv.getUint32(4, true), head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
    if (head.v !== 1) throw new Error('this shared lap needs a newer Lapline');
    let o = (8 + hl + 3) & ~3;
    // The sharer's standard channels ("std:x") arrive as ordinary channels named "shared:x": the receiving Lapline
    // builds its own standard channels, starting from these unless its Setup says otherwise.
    const rename = n => (n && n.startsWith('std:') ? 'shared:' + n.slice(4) : n);
    const channels = head.channels.map((c, id) => {
      const data = new Float32Array(c.n), scale = 10 ** c.dec;
      let prev = 0, valid = 0;
      for (let k = 0; k < c.n; k++, o += 4) {
        const d = dv.getInt32(o, true);
        if (d === NAN) { data[k] = NaN; continue; }
        prev += d; data[k] = c.base + prev / scale; valid++;
      }
      const from = c.name.startsWith('std:') ? c.name.slice(4) : undefined;
      return { id, name: rename(c.name), label: from ? `${c.label} (as shared)` : c.label, code: c.code, unit: c.unit, decimals: c.decimals, typ: c.typ,
        fromStd: from,
        count: c.n, rate: c.rate, data, valid, lo: 0, hi: 0 };
    });
    const lap = { idx: 0, startMs: head.startMs, spanMs: head.spanMs, timeMs: head.timeMs, lapNo: info.lapNo || 1, session: 1, kind: 'lap' };
    const whole = { idx: -1, startMs: lap.startMs, spanMs: lap.spanMs, timeMs: lap.spanMs, lapNo: 0, session: 1, kind: 'session' };
    const file = {
      fileName: info.name, format: 'shared', srcFormat: head.fmt || 'unknown', meta: info.meta, date: info.date || null, durationMs: head.durationMs,
      channels, laps: [lap], sessions: [{ no: 1, laps: [lap], whole, best: lap }], best: lap, truncated: false,
      masterRate: Math.min(50, Math.max(...channels.map(c => c.rate), 1)),
    };
    file.byName = new Map(channels.map(c => [c.name, c]));
    file.speedCh = file.byName.get(rename(head.speed)) || channels.find(c => c.typ === 3001) || channels.find(c => c.unit === 'km/h');
    file.headingCh = file.byName.get(rename(head.heading));
    file.latCh = file.byName.get(rename(head.lat));
    file.lonCh = file.byName.get(rename(head.lon));
    if (!file.latCh || !file.lonCh) file.latCh = file.lonCh = undefined;
    return file;
  }

  return { encode, decode };
})();
