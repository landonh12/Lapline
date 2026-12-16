'use strict';
const App = (() => {
  const LAP_COLORS = ['#3b82f6', '#f97316', '#22c55e', '#e11d48', '#a855f7', '#eab308', '#06b6d4', '#ec4899'];
  const CH_COLORS = ['#3b82f6', '#f97316', '#22c55e', '#e11d48', '#a855f7', '#eab308'];
  const DASHES = [[], [6, 3], [2, 3], [8, 3, 2, 3]];
  const $ = s => document.querySelector(s);

  const store = {
    get(k, d) { try { const v = localStorage.getItem('lapline.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('lapline.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };

  const S = {
    files: [],
    sel: [],                 // [{file, lap, color}] — first entry is the reference lap
    xMode: store.get('xMode', 'dist'),
    units: store.get('units', 'imperial'),
    tab: 'analysis',
    view: null,              // [x0, x1] visible range, null = full
    cursor: null,
    panes: store.get('panes', null),
    trackSat: store.get('trackSat', true),   // satellite imagery under the Track card
    showPedals: store.get('pedals', false),  // braking / on-throttle points on the Track card
    traces: [],
    full: [0, 1],
  };

  /* ---------- units ---------- */
  const IMPERIAL = {
    'km/h': ['mph', v => v * 0.621371], '°C': ['°F', v => v * 9 / 5 + 32], 'm': ['ft', v => v * 3.28084],
    'l': ['gal', v => v * 0.264172], 'Nm': ['lb·ft', v => v * 0.737562],
  };
  function unitOf(ch) { return S.units === 'imperial' && IMPERIAL[ch.unit] ? IMPERIAL[ch.unit][0] : ch.unit; }
  function cvt(ch) { return S.units === 'imperial' && IMPERIAL[ch.unit] ? IMPERIAL[ch.unit][1] : null; }
  function fmtVal(ch, v) { if (v == null || isNaN(v)) return '–'; const f = cvt(ch); return (f ? f(v) : v).toFixed(ch.decimals); }
  const speedFmt = v => S.units === 'imperial' ? (v * 0.621371).toFixed(0) + ' mph' : v.toFixed(0) + ' km/h';
  const distFmt = m => S.units === 'imperial' ? Math.round(m * 3.28084) + ' ft' : Math.round(m) + ' m';
  function xFmt(v) {
    if (S.xMode === 'time') return v >= 60 ? `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, '0')}` : v.toFixed(v < 10 ? 1 : 0) + 's';
    const d = S.units === 'imperial' ? v * 3.28084 : v;
    return d >= 1000 ? (d / 1000).toFixed(d % 1000 ? 1 : 0) + 'k' : Math.round(d) + '';
  }

  function lapTime(ms) {
    if (ms == null) return '–';
    const m = Math.floor(ms / 60000), s = (ms % 60000) / 1000;
    return `${m}:${s.toFixed(3).padStart(6, '0')}`;
  }
  function lapName(s) {
    if (s.file.format === 'shared') return `${s.file.meta.driver} · ${s.file.meta.vehicle}`;
    if (s.lap.kind === 'session') return `S${s.lap.session} full`;
    return `S${s.lap.session} L${s.lap.lapNo}` + (S.files.length > 1 ? ` · ${shortDate(s.file)}` : '');
  }
  function shortDate(f) { return f.date ? f.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : f.fileName; }

  /* ---------- loading ---------- */
  const baseName = n => n.replace(/\.[^.]+$/, '').toLowerCase();
  const pendingGpk = new Map();   // .gpk opened before its .drk, keyed by base name: { gpk, buf, name }

  async function openFiles(list) {
    // logs first, so a .gpk dropped together with its .drk finds it
    const files = [...list].sort((a, b) => /\.gpk$/i.test(a.name) - /\.gpk$/i.test(b.name));
    for (const f of files) {
      if (!/\.(drk|dat|xrk|gpk|vbo|rcz)$/i.test(f.name)) { toast(`${f.name}: only AiM .drk/.dat/.xrk/.gpk, Racelogic .vbo and RaceChrono .rcz files are supported`); continue; }
      try { await loadBuffer(await f.arrayBuffer(), f.name); } catch (e) { toast(`${f.name}: ${e.message}`); console.error(e); }
    }
  }

  // Raw logger downloads carry no track name: borrow it from a file recorded at the same place, open now or before.
  const KNOWN_TRACKS = { MotorSportRanch: [32.523, -97.616], Hallett: [36.221, -96.592], 'Circuit of the Americas': [30.134, -97.637] };
  function firstPos(f) {
    if (!f.latCh) return null;
    const la = f.latCh.data, lo = f.lonCh.data;
    for (let k = 0; k < la.length; k++) if (!isNaN(la[k]) && !isNaN(lo[k])) return [la[k], lo[k]];
    return null;
  }
  function trackAt(p) {
    const km = q => Math.hypot((q[0] - p[0]) * 111, (q[1] - p[1]) * 111 * Math.cos(p[0] * Math.PI / 180));
    for (const f of S.files) {
      const q = f.meta.track && firstPos(f);
      if (q && km(q) < 3) return f.meta.track;
    }
    for (const [name, q] of Object.entries({ ...store.get('tracks', {}), ...KNOWN_TRACKS })) if (km(q) < 3) return name;
    return '';
  }
  function guessTrack(file) { const p = firstPos(file); return p ? trackAt(p) : ''; }
  // remember where named tracks are, so later logger downloads (and the logger's session list) can be named too
  function rememberTrack(file) {
    const p = file.meta.track && firstPos(file);
    if (!p || KNOWN_TRACKS[file.meta.track]) return;
    store.set('tracks', { ...store.get('tracks', {}), [file.meta.track]: p.map(v => +v.toFixed(4)) });
  }

  function loadGpk(buf, name) {
    const gpk = DRK.parseGpk(buf);
    const file = S.files.find(f => f.format === 'drk' && baseName(f.fileName) === baseName(name));
    if (!file) { pendingGpk.set(baseName(name), { gpk, buf, name }); toast(`${name}: GPS track loaded; open the matching .drk to use it`, 'info'); return; }
    DRK.attachGps(file, gpk);
    applyStd(file);
    file.src = [file.src[0], { name, buf }];
    file.sha = null;
    rememberTrack(file);
    renderAll();
    markSaved();
  }

  async function loadBuffer(buf, name) {
    if (/\.gpk$/i.test(name)) return loadGpk(buf, name);
    // .vbo (Racelogic) is text; .xrk (RaceStudio3) starts with a "<h" message, .rcz (RaceChrono) is a ZIP ("PK"), .drk (RaceStudio2) "RD"
    const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    const file = /\.vbo$/i.test(name) ? VBO.parse(buf, name)
      : /\.dat$/i.test(name) ? DAT.parse(buf, name)
      : head[0] === 0x3c && head[1] === 0x68 ? XRK.parse(buf, name)
      : head[0] === 0x50 && head[1] === 0x4b ? await RCZ.parse(buf, name) : DRK.parse(buf, name);
    const named = !!file.meta.track;
    if (!named) file.meta.track = guessTrack(file);
    const open = S.files.find(f => f.fileName === name && f.durationMs === file.durationMs);
    if (open) { toast(`${name} is already open`); return open; }
    file.src = [{ name, buf }];   // the original bytes, for saving to My sessions
    const gpk = pendingGpk.get(baseName(name));
    if (gpk && file.format === 'drk') { DRK.attachGps(file, gpk.gpk); file.src.push({ name: gpk.name, buf: gpk.buf }); pendingGpk.delete(baseName(name)); }
    applyStd(file);
    if (named) rememberTrack(file);
    S.files.push(file);
    if (file.truncated) toast(`${name}: file looks truncated, some data is missing`);
    if (file.syncNote) toast(`${name}: ${file.syncNote}`, 'info');
    if (file.resyncs) toast(`${name}: ${file.resyncs} damaged spot${file.resyncs > 1 ? 's' : ''} in the data were skipped`, 'info');
    const best = file.best || file.laps[0];
    if (S.sel.length && S.sel[0].file.meta.track !== file.meta.track) S.sel = [];
    addSel(file, best);
    S.view = null;
    if (!S.panes) S.panes = defaultPanes(file);
    renderAll();
    markSaved();
    return file;
  }

  /* ---------- sample logs (samples/ folder; open one with the start screen, the sidebar or ?sample=<id>) ---------- */
  const SAMPLES = [
    { id: 'msr', track: 'MotorSport Ranch', vehicle: 'BMW', laps: 27, best: '1:25.8', fmt: '.dat',
      note: 'Raw AiM Solo DL download with CAN data: pedal, brake switch, steering, wheel speeds', files: ['Solo 2026-12-12 S24-31.dat'] },
  ];
  function renderSamples(el) {
    el.innerHTML = SAMPLES.map(s => `<button class="sample-card" data-id="${s.id}">
      <span class="sc-top"><b>${esc(s.track)}</b><span class="muted">${esc(s.vehicle)}</span></span>
      <span class="sc-note">${esc(s.note)}</span>
      <span class="sc-foot muted">${s.laps} laps · best <span class="mono">${s.best}</span> · ${esc(s.fmt)}</span></button>`).join('');
    el.querySelectorAll('.sample-card').forEach(b => b.onclick = () => openSample(b.dataset.id));
  }
  let sampleBusy = false;
  async function openSample(id) {
    const s = SAMPLES.find(x => x.id === id);
    if (!s || sampleBusy) return;
    if (S.files.some(f => f.fileName === s.files[0])) { $('#sampleModal').hidden = true; toast(`The ${s.track} sample is already open`, 'info'); return; }
    sampleBusy = true;
    const cards = document.querySelectorAll(`.sample-card[data-id="${id}"]`);
    cards.forEach(c => c.classList.add('busy'));
    try {
      const bufs = await Promise.all(s.files.map(async n => {
        const r = await fetch('samples/' + encodeURIComponent(n));
        if (!r.ok) throw new Error(`couldn't fetch ${n} (${r.status})`);
        return r.arrayBuffer();
      }));
      for (let k = 0; k < s.files.length; k++) await loadBuffer(bufs[k], s.files[k]);   // log first, then its .gpk
      $('#sampleModal').hidden = true;
      S.tab = 'analysis';
      renderAll();
    } catch (e) {
      console.error(e);
      toast(location.protocol === 'file:'
        ? 'Samples can\'t be read from a page opened as a file; use https://landonh12.github.io/Lapline/ or serve this folder over http'
        : `Sample ${s.track}: ${e.message}`);
    } finally {
      sampleBusy = false;
      cards.forEach(c => c.classList.remove('busy'));
    }
  }

  // the first charts: from the standard channels, so they read the same for any logger
  function defaultPanes(f) {
    const has = id => !!stdCh(f, id), panes = [];
    const group = ids => { const chs = ids.filter(has).map(id => 'std:' + id); if (chs.length) panes.push({ chs }); };
    group(['speed']);
    panes.push({ chs: ['__delta'], short: true });
    group(['throttle', 'brake']);
    group(['rpm']);
    group(['lat_g', 'lon_g']);
    group(['steering']);
    return panes;
  }

  /* ---------- standard channels (Setup tab) ----------
   * Loggers name and scale the same quantity differently (BRAKE_SWITCH 0/1, a brake position 0..100, a pressure in
   * psi). Each open file gets "std:<id>" channels for the fields below: a source channel times scale plus offset.
   * The choice is automatic unless the user picks one in the Setup tab; picks are remembered per log format and
   * channel name (store 'std': { field: [{ fmt, ch, scale, offset } | { fmt, ch: null }] }, newest first).
   */
  const STD = [
    { id: 'speed', label: 'Speed', unit: 'km/h', note: 'distance and lap length come from this' },
    { id: 'throttle', label: 'Throttle', unit: '%', pct: true },
    { id: 'brake', label: 'Brake', unit: '%', pct: true, note: 'a switch, position or pressure, as 0–100 %' },
    { id: 'brake_press', label: 'Brake pressure', unit: 'bar' },
    { id: 'clutch', label: 'Clutch', unit: '%', pct: true },
    { id: 'steering', label: 'Steering', unit: 'deg', note: 'flip with × −1 if left turns read positive' },
    { id: 'rpm', label: 'RPM', unit: 'rpm' },
    { id: 'gear', label: 'Gear', unit: '#' },
    { id: 'lat_g', label: 'Lateral G', unit: 'g' },
    { id: 'lon_g', label: 'Longitudinal G', unit: 'g' },
    { id: 'water', label: 'Water temp', unit: '°C' },
    { id: 'oil_temp', label: 'Oil temp', unit: '°C' },
    { id: 'oil_press', label: 'Oil pressure', unit: 'bar' },
  ];
  // source unit -> [scale, offset] into the field's unit
  const UNIT_TO = {
    bar: { psi: [0.0689476, 0], kPa: [0.01, 0], mbar: [0.001, 0] },
    'km/h': { mph: [1.609344, 0], 'm/s': [3.6, 0] },
    '°C': { '°F': [5 / 9, -160 / 9], F: [5 / 9, -160 / 9] },
    g: { 'm/s²': [1 / 9.80665, 0], 'm/s2': [1 / 9.80665, 0] },
  };

  function chRange(c) {
    if (c._range) return c._range;
    let lo = Infinity, hi = -Infinity, binary = true;
    for (const v of c.data) {
      if (isNaN(v)) continue;
      if (v < lo) lo = v; if (v > hi) hi = v;
      if (binary && v !== 0 && v !== 1) binary = false;
    }
    return (c._range = { lo, hi, moves: hi > lo, binary: binary && hi === 1 });
  }
  function autoSource(f, id, raw) {
    const live = raw.filter(c => c.valid && chRange(c).moves);
    const find = (re, not, pred) => live.find(c => re.test(c.name) && !(not && not.test(c.name)) && (!pred || pred(c)));
    switch (id) {
      case 'speed': return f.rawSpeedCh;
      case 'throttle': return find(/PEDAL|PPS|THROTTLE|GAS|ACCEL.*POS/i, /BRAKE|CLUTCH/i) || find(/TPS/i);
      case 'brake': return find(/BR(AKE|K).*PRES/i) || find(/BR(AKE|K).*POS/i) || find(/BRAKE|BRK/i, /TEMP|TMP|WEAR|BIAS/i);
      case 'brake_press': return find(/BR(AKE|K).*PRES/i);
      case 'clutch': return find(/CLUTCH/i);
      case 'steering': return find(/STEER/i, null, c => c.unit === 'deg') || find(/STEER/i, /ANG2/i);
      case 'rpm': return find(/RPM/i, /TURBO|WHEEL|WH_/i, c => c.unit === 'rpm') || live.find(c => c.unit === 'rpm');
      case 'gear': return find(/GEAR/i, /OIL|TEMP|TMP/i);
      case 'lat_g': return live.find(c => c.typ === 3003);
      case 'lon_g': return live.find(c => c.typ === 3004);
      case 'water': return find(/WATER|COOLANT|ECT\b|CLT\b/i, /PRES/i);
      case 'oil_temp': return find(/OIL.?T|EOT\b/i, /GEAR|BOX|DIFF|PRES/i);
      case 'oil_press': return find(/OIL.*PRES|EOP\b/i);
    }
    return null;
  }
  // Calibration that makes a source channel read in the field's terms.
  function autoCal(fd, c) {
    if (fd.pct) {
      const r = chRange(c);
      if (r.binary) return { scale: 100, offset: 0 };
      const r0 = c.unit === '%' ? Math.min(0, r.lo) : r.lo, r100 = r.hi;
      const k = r100 > r0 ? 100 / (r100 - r0) : 1;
      return { scale: k, offset: -r0 * k };
    }
    const [scale, offset] = UNIT_TO[fd.unit]?.[c.unit] || [1, 0];
    return { scale, offset };
  }
  function stdRules() { return store.get('std', {}); }
  // Setup choices apply to your own logs of one format, or to one driver's shared laps of one format.
  const setupKey = f => f.format === 'shared' ? `${f.srcFormat}@${f.ownerId || 'unknown'}` : f.format;
  function resolveStd(f, fd, raw) {
    const key = setupKey(f);
    for (const r of stdRules()[fd.id] || []) {
      if (r.fmt !== key) continue;
      if (r.ch === null) return { src: null, rule: true };
      const c = raw.find(x => x.name === r.ch);
      if (c) return { src: c, scale: r.scale, offset: r.offset, rule: true };
    }
    const shared = raw.find(c => c.fromStd === fd.id);   // a shared lap: as the sharer set it up
    if (shared) return { src: shared, scale: 1, offset: 0, rule: false, sharer: true };
    const c = autoSource(f, fd.id, raw);
    return c ? { src: c, ...autoCal(fd, c), rule: false } : { src: null, rule: false };
  }

  // (Re)build a file's std:* channels from its own channels.
  function applyStd(f) {
    const raw = f.channels.filter(c => !c.std);
    if (!f.rawSpeedCh || !raw.includes(f.rawSpeedCh)) f.rawSpeedCh = raw.includes(f.speedCh) ? f.speedCh : raw.find(c => c.typ === 3001);
    const out = [];
    f.stdMap = {};
    for (const fd of STD) {
      const m = (f.stdMap[fd.id] = resolveStd(f, fd, raw));
      if (!m.src) continue;
      const s = m.src, same = m.scale === 1 && m.offset === 0;
      out.push({ name: 'std:' + fd.id, label: fd.label, code: 'std ← ' + s.name, unit: fd.unit, std: fd.id,
        decimals: fd.pct ? 1 : fd.unit === 'g' ? 2 : s.decimals, typ: 0, count: s.count, rate: s.rate, valid: s.valid, lo: 0, hi: 0,
        data: same ? s.data : Float32Array.from(s.data, v => v * m.scale + m.offset) });
    }
    f.channels = raw.concat(out);
    f.channels.forEach((c, i) => (c.id = i));
    f.byName = new Map(f.channels.map(c => [c.name, c]));
    f.speedCh = f.byName.get('std:speed') || f.rawSpeedCh;
    delete f._pedals; delete f.pedalMax;
    for (const l of [...f.laps, ...f.sessions.map(s => s.whole)]) { delete l._d; delete l._stats; delete l._aligned; }
  }
  const stdCh = (f, id) => f.byName.get('std:' + id);
  // a file's channels with data, standard ones first
  const listChannels = f => { const v = f.channels.filter(c => c.valid); return [...v.filter(c => c.name.startsWith('std:')), ...v.filter(c => !c.name.startsWith('std:'))]; };

  // Remember a pick (channel name, or null for none) and the calibration for files of this format.
  function setStdRule(f, id, ch, cal) {
    const key = setupKey(f), all = stdRules(), list = (all[id] || []).filter(r => r.fmt !== key || (ch !== null && r.ch !== null && r.ch !== ch));
    list.unshift(ch === null ? { fmt: key, ch: null } : { fmt: key, ch, scale: cal.scale, offset: cal.offset });
    all[id] = list;
    store.set('std', all);
    restd(key);
  }
  function resetStdRule(f, id) {
    const key = setupKey(f), all = stdRules();
    all[id] = (all[id] || []).filter(r => r.fmt !== key);
    store.set('std', all);
    restd(key);
  }
  function restd(key) {
    S.files.filter(f => setupKey(f) === key).forEach(applyStd);
    S.view = null;
    renderAll();
  }

  /* ---------- selection ---------- */
  function nextColor() { return LAP_COLORS.find(c => !S.sel.some(s => s.color === c)) || LAP_COLORS[S.sel.length % LAP_COLORS.length]; }
  function addSel(file, lap) { S.sel.push({ file, lap, color: nextColor() }); }
  function toggleLap(file, lap, additive) {
    const i = S.sel.findIndex(s => s.file === file && s.lap === lap);
    if (!additive) {
      if (i >= 0 && S.sel.length === 1) return;
      S.sel = [{ file, lap, color: S.sel[i]?.color || LAP_COLORS[0] }];
    } else if (i >= 0) {
      if (S.sel.length > 1) S.sel.splice(i, 1);
    } else addSel(file, lap);
    S.view = null;
    renderAll();
  }
  function makeRef(i) { const [s] = S.sel.splice(i, 1); S.sel.unshift(s); S.view = null; renderAll(); }

  /* ---------- derived traces ---------- */
  // Different loggers put the start/finish line in different places, which phase-shifts their laps.
  // Re-cut a compared lap between its crossings of the reference lap's start line (needs real GPS).
  function startGate(file, lap, fallback = true) {
    if (!file.latCh || lap.kind === 'session') return null;
    const d = DRK.lapData(file, lap), la = d.series(file.latCh), lo = d.series(file.lonCh);
    let i0 = 0;
    while (i0 < d.n && (isNaN(la[i0]) || isNaN(lo[i0]))) i0++;
    if (i0 * d.dt > 0.3 && fallback) {
      // GPS dropout at the line: every lap starts at the same line, so borrow a lap that has a fix there
      for (const other of file.laps) {
        if (other === lap || other.kind !== 'lap') continue;
        const g = startGate(file, other, false);
        if (g && g.clean) return g;
      }
    }
    let i1 = i0;
    while (i1 < d.n - 1 && (d.dist[i1] - d.dist[i0] < 15 || isNaN(la[i1]))) i1++;
    if (i0 >= d.n || i1 === i0) return null;
    const lat0 = la[i0], lon0 = lo[i0], kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    const ue = (lo[i1] - lon0) * kx, un = (la[i1] - lat0) * ky, ul = Math.hypot(ue, un);
    if (!ul) return null;
    return { lat0, lon0, kx, ky, ue: ue / ul, un: un / ul, clean: i0 * d.dt <= 0.3 };   // point on the line + direction of travel
  }

  function gateCrossing(file, g, tSec, win = 40) {
    // crossing of the gate by this file's GPS track nearest to tSec (within ±win s), in seconds
    const la = file.latCh.data, lo = file.lonCh.data, r = file.latCh.rate;
    const k0 = Math.max(1, Math.floor((tSec - win) * r)), k1 = Math.min(la.length - 1, Math.ceil((tSec + win) * r));
    let best = null, prevS = NaN;
    for (let k = k0 - 1; k <= k1; k++) {
      const e = (lo[k] - g.lon0) * g.kx, n = (la[k] - g.lat0) * g.ky;
      const s = e * g.ue + n * g.un, c = -e * g.un + n * g.ue;   // along-track / cross-track metres
      if (prevS < 0 && s >= 0 && Math.abs(c) < 25) {
        const t = (k - 1 + prevS / (prevS - s)) / r;
        if (!best || Math.abs(t - tSec) < Math.abs(best - tSec)) best = t;
      }
      prevS = s;
    }
    return best;
  }

  function alignedLap(refSel, sel) {
    const { file, lap } = sel;
    if (lap.kind === 'session' || !file.latCh) return null;
    const g = startGate(refSel.file, refSel.lap), own = startGate(file, lap);
    if (!g || !own) return null;
    const off = Math.hypot((own.lon0 - g.lon0) * g.kx, (own.lat0 - g.lat0) * g.ky);
    if (off < 5) return null;                                       // same start line already
    const key = refSel.file.fileName + '#' + refSel.lap.idx;
    if (lap._aligned && lap._aligned.key === key) return lap._aligned.lap;
    // the reference line can be anywhere up to half a lap from this logger's line (a long lap: 60 s and more)
    const win = lap.spanMs / 2000 + 5;
    const a = gateCrossing(file, g, lap.startMs / 1000, win), b = gateCrossing(file, g, (lap.startMs + lap.spanMs) / 1000, win);
    const syn = a != null && b != null && b - a > lap.spanMs / 2000 && b - a < lap.spanMs / 500
      ? { ...lap, _d: undefined, _stats: undefined, startMs: a * 1000, spanMs: (b - a) * 1000, timeMs: (b - a) * 1000, offsetM: off }
      : lap.kind === 'lap' ? stitchedLap(file, lap, g, off) : null;
    lap._aligned = { key, lap: syn };
    return syn;
  }

  // Without data across the reference line before or after the lap (a shared lap that carries only a few seconds either
  // side of it), turn the lap itself to start there: from the reference line to its own end, then from its own start
  // back to the reference line. Same lap time; one seam, at its own start/finish line. Returns a lap of a stand-in file
  // ({ ...lap, file }) holding the rearranged samples.
  function stitchedLap(file, lap, g, off) {
    const t0 = lap.startMs / 1000, t1 = t0 + lap.spanMs / 1000;
    const tg = gateCrossing(file, g, (t0 + t1) / 2, (t1 - t0) / 2);
    if (tg == null || tg - t0 < 1 || t1 - tg < 1) return null;
    const channels = file.channels.map(c => {
      const r = c.rate, at = t => Math.ceil(t * r - 1e-6);
      const i0 = at(t0), ig = at(tg), i1 = at(t1), data = new Float32Array(Math.max(0, i1 - i0)).fill(NaN);
      const A = c.data.subarray(Math.min(ig, c.data.length), Math.min(i1, c.data.length));
      data.set(A);
      data.set(c.data.subarray(Math.min(i0, c.data.length), Math.min(ig, c.data.length)), i1 - ig);
      return { ...c, data, count: data.length };
    });
    const byName = new Map(channels.map(c => [c.name, c])), pick = c => c && byName.get(c.name);
    const syn = { ...lap, _d: undefined, _stats: undefined, startMs: 0, offsetM: off, stitched: true, seamMs: (t1 - tg) * 1000 };
    syn.file = { ...file, channels, byName, durationMs: lap.spanMs, laps: [syn],
      speedCh: pick(file.speedCh), headingCh: pick(file.headingCh), latCh: pick(file.latCh), lonCh: pick(file.lonCh) };
    return syn;
  }
  // A trace's lap data. A stitched lap reads its own copy of the samples, whichever file's channel it's asked for.
  function traceData(sel, al) {
    if (!al?.file) return DRK.lapData(sel.file, al || sel.lap);
    const d = DRK.lapData(al.file, al), f = al.file;
    if (!d.stitched) {
      const inner = d.series;
      d.series = (ch, circ) => inner(ch ? f.byName.get(ch.name) || null : null, circ);
      d.stitched = true;
    }
    return d;
  }

  function buildTraces() {
    S.traces = S.sel.map((s, i) => {
      const al = i > 0 ? alignedLap(S.sel[0], s) : null;
      return { sel: s, aligned: al, d: traceData(s, al) };
    });
    const ref = S.traces[0];
    if (!ref) return;
    for (const tr of S.traces) {
      const k = tr !== ref && tr.sel.lap.kind !== 'session' && ref.sel.lap.kind !== 'session' &&
        Math.abs(tr.d.len / ref.d.len - 1) < 0.06 ? ref.d.len / tr.d.len : 1;
      tr.ndist = k === 1 ? tr.d.dist : tr.d.dist.map(v => v * k);   // distance normalised to the reference lap
      tr.xs = S.xMode === 'time' ? tr.d.t : tr.ndist;
    }
    // time delta vs reference, sampled on the reference lap
    for (const tr of S.traces) {
      const n = ref.d.n, out = new Float32Array(n);
      if (tr === ref) { out.fill(0); tr.delta = out; continue; }
      for (let i = 0; i < n; i++) out[i] = Charts.valueAt(tr.ndist, tr.d.t, ref.d.dist[i]) - ref.d.t[i];
      tr.delta = out;
    }
    let hi = 0;
    for (const tr of S.traces) hi = Math.max(hi, tr.xs[tr.xs.length - 1]);
    S.full = [0, hi || 1];
  }

  // Match a channel by name across files from different loggers/formats: exact name, then the same
  // GPS-derived quantity (type id >= 3000), then a punctuation-insensitive name (RS2 truncates to 14 chars).
  const normName = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  function findChannel(file, name) {
    const exact = file.byName.get(name);
    if (exact) return exact;
    let tmpl = null;
    for (const f of S.files) if ((tmpl = f.byName.get(name))) break;
    if (tmpl && tmpl.typ >= 3000) { const c = file.channels.find(c => c.typ === tmpl.typ); if (c) return c; }
    const k = normName(name);
    return file.channels.find(c => {
      const m = normName(c.name);
      return m === k || (Math.min(m.length, k.length) >= 10 && (m.startsWith(k) || k.startsWith(m)));
    }) || null;
  }
  function chFor(tr, name) { return findChannel(tr.sel.file, name); }
  function seriesFor(tr, name) {
    if (name === '__delta') return tr.delta;
    const ch = chFor(tr, name);
    if (!ch) return null;
    const key = name + '|' + S.units;
    tr.conv = tr.conv || {};
    if (tr.conv[key]) return tr.conv[key];
    const raw = tr.d.series(ch), f = cvt(ch);
    return (tr.conv[key] = f ? raw.map(f) : raw);
  }
  const DELTA_CH = { name: '__delta', label: 'Time delta', unit: 's', decimals: 3 };
  function chMeta(name) { if (name === '__delta') return DELTA_CH; return S.sel[0] ? findChannel(S.sel[0].file, name) : null; }

  /* ---------- rendering ---------- */
  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawAll(); }); }

  function renderAll() {
    const has = S.files.length > 0;
    $('#dropzone').hidden = has;
    $('#sideEmpty').hidden = has;
    $('#sampleBtn').hidden = !has;
    for (const t of ['analysis', 'laps', 'setup', 'channels']) $('#view-' + t).hidden = !has || S.tab !== t;
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === S.tab));
    document.querySelectorAll('#xmode button').forEach(b => b.classList.toggle('active', b.dataset.v === S.xMode));
    document.querySelectorAll('#units button').forEach(b => b.classList.toggle('active', b.dataset.v === S.units));
    renderSidebar();
    if (!has) return;
    buildTraces();
    if (S.tab === 'analysis') { renderLegend($('#lapLegend')); renderPanes($('#panes'), S.panes); buildReadout(); renderTrackSat(); renderPedalBtn(); renderTurns(); schedule(); }
    if (S.tab === 'laps') renderLaps();
    if (S.tab === 'setup') renderSetup();
    if (S.tab === 'channels') renderChannels();
  }

  function renderSidebar() {
    const el = $('#fileList');
    el.innerHTML = '';
    $('#sharedBtn').hidden = !sharedBtnVisible();
    if (S.files.length > 1) {
      const allCollapsed = S.files.every(f => f.collapsed);
      const bar = document.createElement('div');
      bar.className = 'side-bar';
      bar.innerHTML = `<span>${S.files.length} files</span><button class="link-btn">${allCollapsed ? 'Expand all' : 'Collapse all'}</button>`;
      bar.querySelector('button').onclick = () => { S.files.forEach(f => { f.collapsed = !allCollapsed; }); renderSidebar(); };
      el.appendChild(bar);
    }
    S.files.forEach((f, fi) => {
      const card = document.createElement('div');
      card.className = 'file-card' + (f.collapsed ? ' collapsed' : '');
      const date = f.date ? f.date.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }) : '';
      card.innerHTML = `<div class="file-head" role="button" tabindex="0" aria-expanded="${!f.collapsed}" title="${f.collapsed ? 'Show' : 'Hide'} laps">
        <div class="track"><span class="chev" aria-hidden="true"></span>${esc(f.meta.track || 'Unknown track')}</div>
        <div class="sub">${esc(f.meta.vehicle)}${f.meta.driver ? ' · ' + esc(f.meta.driver) : ''}</div>
        <div class="sub">${esc(date)}${f.best ? ` · best <b class="mono">${lapTime(f.best.timeMs)}</b>` : ''}</div>
        ${f.latCh || f.format !== 'drk' ? '' : '<div class="sub" title="Open the .gpk with the same name from RaceStudio2\'s DATA folder for real GPS positions">No GPS track · add its .gpk</div>'}
        ${Cloud.user && f.cloudId ? '<div class="sub saved">Saved in My sessions</div>' : ''}
        ${f.sharedInfo ? `<div class="sub saved">Shared lap${f.sharedInfo.config ? ' · ' + esc(f.sharedInfo.config) : ''}${f.sharedInfo.temp != null ? ' · ' + (S.units === 'imperial' ? Math.round(f.sharedInfo.temp * 9 / 5 + 32) + '°F' : Math.round(f.sharedInfo.temp) + '°C') : ''}</div>` : ''}
        ${Cloud.user && f.src && !f.cloudId ? `<button class="icon-btn cloud-save" title="Save to My sessions">${CLOUD_ICON}</button>` : ''}
        <button class="icon-btn close" title="Close file">×</button></div>`;
      card.querySelector('.close').onclick = e => { e.stopPropagation(); closeFile(fi); };
      const save = card.querySelector('.cloud-save');
      if (save) save.onclick = e => { e.stopPropagation(); openSaveForm({ file: f }); };
      const head = card.querySelector('.file-head');
      const toggle = () => { f.collapsed = !f.collapsed; renderSidebar(); };
      head.onclick = toggle;
      head.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === head) { e.preventDefault(); toggle(); } };
      if (f.collapsed) {
        // Keep this file's selections visible (and clickable) while its lap list is hidden.
        const picked = S.sel.map((s, si) => ({ s, si })).filter(({ s }) => s.file === f);
        if (picked.length) {
          const chips = document.createElement('div');
          chips.className = 'sel-chips';
          for (const { s, si } of picked) {
            const c = document.createElement('span');
            c.className = 'chip';
            c.title = 'Click to view · Ctrl/⌘-click to remove from the comparison';
            c.innerHTML = `<span class="dot" style="background:${s.color}"></span>${f.format === 'shared' ? esc(f.meta.driver) : s.lap.kind === 'session' ? `S${s.lap.session} full` : `S${s.lap.session} L${s.lap.lapNo}`}
              <span class="mono muted">${lapTime(s.lap.timeMs)}</span>${si === 0 && S.sel.length > 1 ? '<span class="tag ref">REF</span>' : ''}`;
            c.onclick = e => toggleLap(f, s.lap, e.ctrlKey || e.metaKey || e.shiftKey);
            chips.appendChild(c);
          }
          card.appendChild(chips);
        }
        el.appendChild(card);
        return;
      }
      for (const s of f.sessions) {
        const selW = S.sel.find(x => x.file === f && x.lap === s.whole);
        if (f.format !== 'shared') {
          const sh = document.createElement('div');
          sh.className = 'session-h' + (selW ? ' sel' : '');
          sh.title = 'Click to view the whole session (Ctrl/⌘-click to add)';
          sh.innerHTML = `<span>Session ${s.no}</span><span>· ${s.laps.length} laps</span>
            <span class="sw" style="${selW ? `background:${selW.color};border-color:${selW.color}` : ''}"></span>`;
          sh.onclick = e => toggleLap(f, s.whole, e.ctrlKey || e.metaKey || e.shiftKey);
          card.appendChild(sh);
        }
        for (const l of s.laps) {
          const si = S.sel.findIndex(x => x.file === f && x.lap === l), sel = S.sel[si];
          const row = document.createElement('div');
          const isBest = f.best === l;
          const share = l.kind === 'lap' && f.cloudLaps?.get(lapKey(f, l));
          row.className = 'lap-row' + (sel ? ' sel' : '') + (l.kind !== 'lap' ? ' dim' : '') + (isBest ? ' best' : '') + (f.cloudLaps ? ' can-share' : '');
          const d = l.kind === 'lap' && f.best ? l.timeMs - f.best.timeMs : null;
          row.innerHTML = `<span class="sw" style="${sel ? `background:${sel.color};border-color:${sel.color}` : ''}"></span>
            <span class="no">L${l.lapNo}</span>
            <span><span class="time mono">${lapTime(l.timeMs)}</span>${l.kind === 'out' ? '<span class="tag">OUT</span>' : l.kind === 'in' ? '<span class="tag">IN</span>' : ''}${isBest ? '<span class="tag best">BEST</span>' : ''}${si === 0 && S.sel.length > 1 ? '<span class="tag ref">REF</span>' : ''}</span>
            <span class="delta mono">${d ? '+' + (d / 1000).toFixed(3) : ''}</span>${!f.cloudLaps ? '' : !share ? '<span></span>'
              : `<button class="lap-share${share.shared ? ' on' : ''}${share.busy ? ' busy' : ''}" title="${share.shared ? 'Shared with other drivers. Click to stop sharing.' : 'Share this lap so other drivers can compare with it'}">${SHARE_ICON}</button>`}`;
          row.title = 'Click to view · Ctrl/⌘-click or click the swatch to compare · Right-click a compared lap to make it the reference';
          row.onclick = e => toggleLap(f, l, e.ctrlKey || e.metaKey || e.shiftKey || e.target.classList.contains('sw'));
          row.oncontextmenu = e => { if (si > 0) { e.preventDefault(); makeRef(si); } };
          const sb = row.querySelector('.lap-share');
          if (sb) sb.onclick = e => { e.stopPropagation(); toggleShare(f, l); };
          card.appendChild(row);
        }
      }
      el.appendChild(card);
    });
  }

  function closeFile(fi) {
    const f = S.files[fi];
    S.files.splice(fi, 1);
    S.sel = S.sel.filter(s => s.file !== f);
    if (!S.sel.length && S.files.length) addSel(S.files[0], S.files[0].best || S.files[0].laps[0]);
    S.view = null;
    renderAll();
  }

  function renderLegend(el) {
    el.innerHTML = S.sel.map((s, i) => {
      const al = S.traces[i]?.aligned;
      const tag = !al ? '' : al.stitched
        ? `<span class="tag" title="This logger's start/finish line is ${Math.round(al.offsetM)} m from the reference lap's. The copy of this lap doesn't reach the reference line before or after the lap, so it's shown from the reference line to its own end, joined to its own start up to the reference line. Same lap time, with a seam at ${lapTime(Math.round(al.seamMs))} where its own line is. Laps shared from now on carry enough of the laps either side to avoid the seam.">ALIGNED*</span>`
        : `<span class="tag" title="This logger's start/finish line is ${Math.round(al.offsetM)} m from the reference lap's, so this lap is re-cut at the reference line for comparison (${lapTime(Math.round(al.timeMs))} between those crossings).">ALIGNED</span>`;
      return `<span class="item"><span class="dot" style="background:${s.color}"></span>${esc(lapName(s))} <span class="muted mono">${lapTime(s.lap.timeMs)}</span>${i === 0 && S.sel.length > 1 ? '<span class="tag ref">REF</span>' : ''}${tag}</span>`;
    }).join('');
  }

  /* ---------- chart panes ---------- */
  const paneEls = [];
  function renderPanes(host, panes) {
    host.innerHTML = '';
    paneEls.length = 0;
    const ref = S.sel[0]?.file;
    panes.forEach((p, pi) => {
      const el = document.createElement('div');
      el.className = 'pane' + (p.short ? ' short' : '');
      const head = document.createElement('div');
      head.className = 'pane-h';
      const chips = p.chs.map((name, ci) => {
        const m = chMeta(name);
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.innerHTML = `<span class="key" style="border-color:${S.sel.length > 1 ? 'var(--muted)' : CH_COLORS[ci % CH_COLORS.length]};border-top-style:${ci ? 'dashed' : 'solid'}"></span>
          <span>${esc(m ? m.label : name)}</span><span class="vals"></span><button title="Remove channel">×</button>`;
        chip.querySelector('button').onclick = () => { p.chs.splice(ci, 1); if (!p.chs.length) S.panes.splice(pi, 1); savePanes(); renderAll(); };
        head.appendChild(chip);
        return chip.querySelector('.vals');
      });
      const add = document.createElement('select');
      add.innerHTML = `<option value="">+ channel</option><option value="__delta">Time delta</option>` +
        (ref ? (() => {
          const opt = c => `<option value="${esc(c.name)}">${esc(c.label)} (${esc(unitOf(c))})</option>`, all = listChannels(ref);
          const std = all.filter(c => c.name.startsWith('std:')), rest = all.filter(c => !c.name.startsWith('std:'));
          return std.length ? `<optgroup label="Standard">${std.map(opt).join('')}</optgroup><optgroup label="All channels">${rest.map(opt).join('')}</optgroup>` : rest.map(opt).join('');
        })() : '');
      add.onchange = () => { if (add.value) { p.chs.push(add.value); savePanes(); renderAll(); } };
      head.appendChild(add);
      const x = document.createElement('button');
      x.className = 'icon-btn pane-x'; x.title = 'Remove chart'; x.textContent = '×';
      x.onclick = () => { S.panes.splice(pi, 1); savePanes(); renderAll(); };
      head.appendChild(x);
      const cv = document.createElement('canvas');
      el.append(head, cv);
      host.appendChild(el);
      wireCanvas(cv);
      paneEls.push({ p, cv, chips });
    });
  }
  function savePanes() { store.set('panes', S.panes); }

  function viewRange() { return S.view || S.full; }

  function drawPanes() {
    const multi = S.traces.length > 1;
    const view = viewRange();
    for (const { p, cv, chips } of paneEls) {
      const axes = [], series = [];
      p.chs.forEach((name, ci) => {
        const list = [];
        S.traces.forEach((tr, li) => {
          const ys = seriesFor(tr, name);
          if (!ys) return;
          const xs = name === '__delta' ? S.traces[0].xs : tr.xs;
          if (name === '__delta' && li === 0 && multi) return;
          list.push({ xs, ys });
          series.push({ xs, ys, axis: Math.min(ci, 1), color: multi ? tr.sel.color : CH_COLORS[ci % CH_COLORS.length], dash: multi ? DASHES[ci % DASHES.length] : [] });
        });
        if (ci < 2) axes.push({ list, color: CH_COLORS[ci % CH_COLORS.length] });
        else if (axes[1]) axes[1].list.push(...list);
        // header values at cursor
        const m = chMeta(name);
        if (chips[ci]) {
          chips[ci].innerHTML = S.cursor == null ? '' : S.traces.map((tr, li) => {
            if (name === '__delta' && li === 0 && multi) return '';
            const ys = seriesFor(tr, name);
            const xs = name === '__delta' ? S.traces[0].xs : tr.xs;
            const v = ys ? Charts.valueAt(xs, ys, S.cursor) : NaN;
            const txt = isNaN(v) ? '–' : (name === '__delta' ? (v >= 0 ? '+' : '') + v.toFixed(3) : v.toFixed(m ? m.decimals : 2));
            return `<b style="color:${multi ? tr.sel.color : 'inherit'}">${txt}</b>`;
          }).filter(Boolean).join(' ') + ` ${esc(name === '__delta' ? 's' : m ? unitOf(m) : '')}`;
        }
      });
      if (!axes.length) axes.push({ list: [] });
      const geom = Charts.drawPane(cv, {
        view, cursor: S.cursor, sel: drag ? [drag.x0, drag.x1] : null,
        xFmt, xScale: S.xMode === 'dist' && S.units === 'imperial' ? 3.28084 : 1, axes, series, zeroLine: p.chs.includes('__delta'),
      });
      cv._geom = geom;
      if (p.chs.length === 1 && p.chs[0] === '__delta' && !multi) {
        const ctx = cv.getContext('2d');
        ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--muted');
        ctx.font = '12px system-ui'; ctx.textAlign = 'center';
        ctx.fillText('Ctrl/⌘-click another lap in the sidebar to compare and see the time delta', cv.clientWidth / 2, cv.clientHeight / 2 - 6);
      }
    }
  }

  let drag = null;
  function pxToX(cv, clientX) {
    const g = cv._geom; if (!g) return null;
    const r = cv.getBoundingClientRect();
    const f = (clientX - r.left - g.padL) / g.pw;
    return g.x0 + Math.max(0, Math.min(1, f)) * (g.x1 - g.x0);
  }
  function wireCanvas(cv) {
    cv.addEventListener('mousemove', e => {
      const x = pxToX(cv, e.clientX); if (x == null) return;
      S.cursor = x;
      if (drag) drag.x1 = x;
      schedule();
    });
    cv.addEventListener('mousedown', e => { if (e.button !== 0) return; const x = pxToX(cv, e.clientX); drag = { cv, x0: x, x1: x }; });
    cv.addEventListener('dblclick', () => { S.view = null; schedule(); });
    // Plain wheel scrolls the page. Ctrl/⌘+wheel zooms (a trackpad pinch arrives as ctrl+wheel); shift+wheel or a
    // sideways swipe pans.
    const zoomAt = (x, k) => { const [a, b] = viewRange(); setView(x - (x - a) * k, x + (b - x) * k); };
    cv.addEventListener('wheel', e => {
      const [a, b] = viewRange(), span = b - a;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAt(pxToX(cv, e.clientX), Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0015)));
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const d = (e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) / 600 * span;
        setView(a + d, b + d);
      }
    }, { passive: false });
    // Safari reports a trackpad pinch as gesture events rather than ctrl+wheel
    let pinch = null;
    cv.addEventListener('gesturestart', e => { e.preventDefault(); pinch = { x: pxToX(cv, e.clientX) ?? S.cursor, scale: 1 }; });
    cv.addEventListener('gesturechange', e => {
      e.preventDefault();
      if (!pinch || pinch.x == null || !e.scale) return;
      zoomAt(pinch.x, pinch.scale / e.scale);
      pinch.scale = e.scale;
    });
    cv.addEventListener('gestureend', e => { e.preventDefault(); pinch = null; });
  }
  window.addEventListener('mouseup', () => {
    if (!drag) return;
    const [a, b] = [Math.min(drag.x0, drag.x1), Math.max(drag.x0, drag.x1)];
    const [v0, v1] = viewRange();
    drag = null;
    if (b - a > (v1 - v0) * 0.01) setView(a, b); else schedule();
  });
  function setView(a, b) {
    const [f0, f1] = S.full, minSpan = (f1 - f0) / 500;
    let span = Math.max(minSpan, b - a);
    if (span >= f1 - f0) { S.view = null; schedule(); return; }
    a = Math.max(f0, Math.min(a, f1 - span));
    S.view = [a, a + span];
    schedule();
  }

  /* ---------- map / G-G / readout ---------- */
  let mapGeom = null;
  // the Track card: on the satellite map (longitude/latitude) when it's showing, else the lap shape fitted to the card
  function drawTrack() {
    const ref = S.traces[0];
    if (!ref || S.tab !== 'analysis') return;
    const onSat = satActive();
    if (onSat) {
      const vkey = (S.view ? S.view.join() : 'full') + '|' + S.xMode;
      if (vkey !== sat.viewKey) { sat.viewKey = vkey; fitSat(S.view); }   // zooming a chart zooms the map to that section
    }
    const pos = t => onSat ? gpsOf(t) : t.d.x ? { x: t.d.x, y: t.d.y } : null;
    const rp = pos(ref) || {}, spd = ref.sel.file.speedCh;
    mapGeom = Charts.drawMap($('#mapCanvas'), {
      ref: { x: rp.x, y: rp.y, v: spd ? ref.d.series(spd) : null, xs: ref.xs },
      others: S.traces.slice(1).filter(t => t.sel.lap.kind !== 'session').map(t => ({ ...pos(t), color: t.sel.color })),
      view: viewRange(), full: S.full, fmtV: speedFmt, sat: onSat,
      marks: pedalMarks(pos),
      markNames: (({ thr }) => ({ brake: 'Brake', throttle: thr ? 'Throttle' : 'Accel' }))(pedalChannels(ref.sel.file)),
      labels: refTurns().map(t => {
        const s = ref.d.dist[t.apex], at = m => Math.min(ref.d.n - 1, Charts.lowerBound(ref.d.dist, m));
        return { i: t.apex, i0: at(s - 15), i1: at(s + 15), text: String(t.no), dir: t.dir };
      }),
      project: onSat ? (lon, lat) => { const p = sat.map.latLngToContainerPoint([lat, lon]); return [p.x, p.y]; } : null,
      cursors: S.cursor == null ? [] : S.traces.map(t => {
        const p = pos(t);
        if (!p) return {};
        return { x: Charts.valueAt(t.xs, p.x, S.cursor), y: Charts.valueAt(t.xs, p.y, S.cursor), color: t.sel.color };
      }),
    });
  }

  function drawMapGG() {
    drawTrack();
    const view = viewRange();
    Charts.drawGG($('#ggCanvas'), {
      view, cursor: S.cursor,
      sets: S.traces.map(t => {
        const f = t.sel.file;
        const lat = f.channels.find(c => c.typ === 3003) || f.channels.find(c => /lat.*acc/i.test(c.name));
        const lon = f.channels.find(c => c.typ === 3004) || f.channels.find(c => /lon.*acc/i.test(c.name));
        return { lat: t.d.series(lat), lon: t.d.series(lon), xs: t.xs, color: t.sel.color };
      }),
    });
  }

  let readoutCells = [];
  function buildReadout() {
    const ref = S.sel[0];
    if (!ref) return;
    const cols = S.traces.slice(0, 4);
    const chs = listChannels(ref.file);
    let html = '<table><thead><tr><th style="text-align:left">Channel</th>' +
      cols.map(t => `<th style="color:${t.sel.color}">${esc(t.sel.file.format === 'shared' ? t.sel.file.meta.driver.split(' ')[0] : t.sel.lap.kind === 'session' ? 'S' + t.sel.lap.session : 'L' + t.sel.lap.lapNo)}</th>`).join('') + '<th></th></tr></thead><tbody>';
    html += `<tr><td>Lap time</td>${cols.map(() => '<td class="v"></td>').join('')}<td class="u">s</td></tr>`;
    html += `<tr><td>Distance</td>${cols.map(() => '<td class="v"></td>').join('')}<td class="u">${S.units === 'imperial' ? 'ft' : 'm'}</td></tr>`;
    for (const c of chs) html += `<tr class="pick" data-ch="${esc(c.name)}" title="Click to add as a chart"><td>${esc(c.label)}</td>${cols.map(() => '<td class="v"></td>').join('')}<td class="u">${esc(unitOf(c))}</td></tr>`;
    html += '</tbody></table>';
    const el = $('#readout');
    el.innerHTML = html;
    el.querySelectorAll('tr.pick').forEach(tr => tr.onclick = () => { S.panes.push({ chs: [tr.dataset.ch] }); savePanes(); renderAll(); });
    const rows = [...el.querySelectorAll('tbody tr')];
    readoutCells = rows.map((r, i) => ({ ch: i < 2 ? i : chs[i - 2], cells: [...r.querySelectorAll('td.v')] }));
  }
  function updateReadout() {
    const cols = S.traces.slice(0, 4);
    const x = S.cursor;
    $('#cursorPos').textContent = x == null ? '' : S.xMode === 'time' ? xFmt(x) : distFmt(x);
    for (const { ch, cells } of readoutCells) {
      cols.forEach((t, k) => {
        let txt = '–';
        if (x != null) {
          if (ch === 0) { const v = Charts.valueAt(t.xs, t.d.t, x); txt = isNaN(v) ? '–' : v.toFixed(2); }
          else if (ch === 1) { const v = Charts.valueAt(t.xs, t.d.dist, x); txt = isNaN(v) ? '–' : (S.units === 'imperial' ? v * 3.28084 : v).toFixed(0); }
          else { const c = findChannel(t.sel.file, ch.name); txt = c ? fmtVal(c, Charts.valueAt(t.xs, t.d.series(c), x)) : '–'; }
        }
        if (cells[k].textContent !== txt) cells[k].textContent = txt;
      });
    }
  }

  function drawAll() {
    if (!S.files.length) return;
    if (S.tab === 'analysis') { drawPanes(); drawMapGG(); updateReadout(); updateTurns(); }
  }

  /* ---------- track card: satellite imagery ---------- */
  let sat = null;   // { map, selKey, viewKey }
  function ensureSat() {
    if (sat) return sat;
    const map = L.map('trackSat', { zoomSnap: 0.25, zoomAnimation: false, scrollWheelZoom: false, doubleClickZoom: false });
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxNativeZoom: 19, maxZoom: 21,
      attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    }).addTo(map);
    // the track is drawn on the canvas above the map, so redraw it whenever the map moves
    let raf2 = 0;
    map.on('move zoom resize', () => { if (!raf2) raf2 = requestAnimationFrame(() => { raf2 = 0; drawTrack(); }); });
    sat = { map, selKey: '', viewKey: '' };
    // when the card changes size, fit the laps again
    new ResizeObserver(() => { map.invalidateSize(); sat.viewKey = ''; schedule(); }).observe($('#trackSat'));
    return sat;
  }
  function satActive() { return !!(sat && !$('#trackSat').hidden); }

  // a trace's GPS positions as { x: lon, y: lat }, NaN where the logger had no real fix, so dropouts show as gaps
  // rather than chords across corners
  function gpsOf(tr) {
    const f = tr.aligned?.file || tr.sel.file;
    if (!f.latCh) return null;
    if (tr.d.gps) return tr.d.gps;
    const x = Float32Array.from(tr.d.series(f.lonCh)), y = Float32Array.from(tr.d.series(f.latCh));
    const raw = f.latCh.data, r = f.latCh.rate, lapStart = (tr.aligned || tr.sel.lap).startMs / 1000;
    for (let i = 0; i < x.length; i++) if (isNaN(raw[Math.round((lapStart + tr.d.t[i]) * r)])) x[i] = y[i] = NaN;
    return (tr.d.gps = { x, y });
  }

  /* ---------- turns ---------- */
  // Corners of a lap from the curvature of its path, numbered from the start/finish line:
  // [{ no, dir: 'L'|'R', apex (sample index), vmin, from, to }], from/to in metres along the lap and spanning the
  // braking zone (back to the last speed peak before the turn) to the exit.
  function findTurns(d, spd) {
    if (d.turns) return d.turns;
    d.turns = [];
    if (!d.x || d.len < 300) return d.turns;
    const STEP = 5, n = Math.floor(d.len / STEP) + 1;
    const px = new Float64Array(n), py = new Float64Array(n), sv = new Float64Array(n), idx = new Int32Array(n);
    for (let k = 0, j = 0; k < n; k++) {   // path resampled every 5 m
      const s = k * STEP;
      while (j < d.n - 2 && d.dist[j + 1] < s) j++;
      const f = Math.max(0, Math.min(1, (s - d.dist[j]) / ((d.dist[j + 1] - d.dist[j]) || 1)));
      px[k] = d.x[j] + (d.x[j + 1] - d.x[j]) * f; py[k] = d.y[j] + (d.y[j + 1] - d.y[j]) * f;
      sv[k] = spd ? spd[j] + (spd[j + 1] - spd[j]) * f : NaN;
      idx[k] = f < 0.5 ? j : j + 1;
    }
    // heading over a 20 m chord (x east, y north; increasing = turning right), unwrapped, then curvature in rad/m
    const W = 2, hd = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const a = Math.max(0, k - W), b = Math.min(n - 1, k + W);
      hd[k] = Math.atan2(px[b] - px[a], py[b] - py[a]);
      if (k) hd[k] -= Math.round((hd[k] - hd[k - 1]) / (2 * Math.PI)) * 2 * Math.PI;
    }
    const kap = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      let s = 0, c = 0;
      for (let q = Math.max(1, k - 3); q <= Math.min(n - 2, k + 3); q++) { s += (hd[q + 1] - hd[q - 1]) / (2 * STEP); c++; }
      kap[k] = c ? s / c : 0;
    }
    // runs tighter than a 400 m radius, merging same-direction runs less than 40 m apart
    const K = 1 / 400, runs = [];
    for (let k = 0; k < n; k++) {
      if (Math.abs(kap[k]) < K) continue;
      const sign = Math.sign(kap[k]), last = runs[runs.length - 1];
      if (last && last.sign === sign && k - last.k1 <= 40 / STEP) last.k1 = k;
      else runs.push({ sign, k0: k, k1: k });
    }
    const turns = runs.filter(r => Math.abs(hd[Math.min(n - 1, r.k1 + 1)] - hd[Math.max(0, r.k0 - 1)]) >= 25 * Math.PI / 180);
    turns.forEach((r, t) => {
      let ka = r.k0;   // apex: slowest point (or tightest without a speed channel)
      for (let k = r.k0; k <= r.k1; k++) if (spd ? sv[k] < sv[ka] : Math.abs(kap[k]) > Math.abs(kap[ka])) ka = k;
      // back through the braking zone to the fastest point in the 350 m before the turn (the latest one on a flat
      // top speed), but not past the previous apex
      const floor = t ? turns[t - 1].ka : 0;
      let k0 = Math.max(floor, r.k0 - 16);
      if (spd) {
        for (let k = r.k0, top = -Infinity; k >= Math.max(floor, r.k0 - 350 / STEP); k--) if (sv[k] > top + 0.5) { top = sv[k]; k0 = k; }
        k0 = Math.max(floor, k0 - 2);
      }
      r.ka = ka;
      d.turns.push({ no: t + 1, dir: r.sign > 0 ? 'R' : 'L', apex: idx[ka], vmin: sv[ka],
        from: k0 * STEP, to: Math.min(d.len, (r.k1 + 12) * STEP) });
    });
    return d.turns;
  }
  // the reference lap's turns (only for a timed lap: out/in laps include the pit lane)
  function refTurns() {
    const ref = S.traces[0];
    if (!ref || ref.sel.lap.kind !== 'lap') return [];
    const spd = ref.sel.file.speedCh;
    return findTurns(ref.d, spd ? ref.d.series(spd) : null);
  }
  // The view for turn k: from TURN_LEAD metres before whichever compared lap brakes first (its braking point, or the
  // reference lap's speed peak) to the exit, but never back past the previous apex.
  const TURN_LEAD = 40;
  function turnRange(turns, k) {
    const ref = S.traces[0], t = turns[k];
    const prev = k ? ref.d.dist[turns[k - 1].apex] : 0, apex = ref.d.dist[t.apex];
    let a = Charts.valueAt(ref.d.dist, ref.xs, Math.max(prev, t.from - TURN_LEAD));
    for (const tr of S.traces) {
      if (tr.sel.lap.kind !== 'lap') continue;   // out/in laps aren't aligned to the lap's distance
      for (const i of pedalPoints(tr).brake) {
        const p = tr.ndist[i];
        if (!(p > prev && p < apex)) continue;
        const x = Charts.valueAt(tr.ndist, tr.xs, Math.max(prev, p - TURN_LEAD));
        if (x < a) a = x;
      }
    }
    return [Math.max(S.full[0], a), Charts.valueAt(ref.d.dist, ref.xs, t.to)];
  }
  function renderTurns() {
    const bar = $('#turnBar'), turns = refTurns();
    bar.hidden = !turns.length;
    if (!turns.length) return;
    bar.innerHTML = '<span class="muted small">Turn</span>' + turns.map((t, k) =>
      `<button class="turn-btn" data-k="${k}" title="Turn ${t.no} · ${t.dir === 'R' ? 'right' : 'left'}${isNaN(t.vmin) ? '' : ' · min ' + speedFmt(t.vmin)}">${t.no}</button>`).join('') +
      '<button class="turn-btn all" data-k="-1" title="Whole lap">All</button>';
    bar.querySelectorAll('button').forEach(b => b.onclick = () => {
      const k = +b.dataset.k;
      if (k < 0 || b.classList.contains('active')) { S.view = null; schedule(); return; }   // clicking the active turn zooms out
      const [a, c] = turnRange(turns, k);
      setView(a, c);
    });
  }
  function updateTurns() {
    const bar = $('#turnBar');
    if (bar.hidden || !S.traces[0]) return;
    const turns = refTurns(), [v0, v1] = viewRange(), tol = (S.full[1] - S.full[0]) * 1e-4;
    bar.querySelectorAll('button').forEach(b => {
      const k = +b.dataset.k;
      const on = k < 0 ? !S.view : !!S.view && turns[k] && (([a, c]) => Math.abs(a - v0) < tol + 1e-6 && Math.abs(c - v1) < tol + 1e-6)(turnRange(turns, k));
      b.classList.toggle('active', on);
    });
  }

  /* ---------- braking and on-throttle points ---------- */
  // the driver's pedal channels, by name: throttle prefers the pedal/grip position over the throttle body (TPS)
  function pedalChannels(f) {
    return f._pedals || (f._pedals = { thr: stdCh(f, 'throttle'), brk: stdCh(f, 'brake') });
  }
  const rangeOf = a => { let lo = Infinity, hi = -Infinity; for (const x of a) { if (x < lo) lo = x; if (x > hi) hi = x; } return [lo, hi]; };

  // Braking zones come from the speed trace (sustained deceleration beyond 0.3 g that loses 8 km/h or more). In each:
  // the braking point is where the brake channel rises (a zone where it doesn't is a lift, and gets no marker) or,
  // without one, where the deceleration starts; the on-throttle point is where the throttle comes back on after it
  // or, without a throttle channel, where the speed starts rising again. Sample indexes into the lap.
  function pedalPoints(tr) {
    const d = tr.d;
    if (d.pedals) return d.pedals;
    const f = tr.sel.file, out = (d.pedals = { brake: [], throttle: [] });
    const v = f.speedCh && d.series(f.speedCh);
    if (!v) return out;
    const { thr, brk } = pedalChannels(f), n = d.n, t = d.t;
    const level = ch => {   // the channel on this lap, scaled 0..1 between its lap min and max (null if it doesn't move)
      if (!ch) return null;
      const a = d.series(ch), [lo, hi] = rangeOf(a);
      return hi - lo > 1e-6 ? Array.from(a, x => (x - lo) / (hi - lo)) : null;
    };
    const B = level(brk), T = level(thr);
    const w = Math.max(1, Math.round(0.2 / d.dt)), acc = new Float32Array(n);   // longitudinal g from speed, over 0.4 s
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - w), b = Math.min(n - 1, i + w); acc[i] = (v[b] - v[a]) / 3.6 / ((t[b] - t[a]) || 1) / 9.81; }
    const zones = [];
    for (let i = 0; i < n; i++) {
      if (!(acc[i] < -0.3)) continue;
      let j = i, o = i, vmin = v[i];
      while (j + 1 < n && acc[j + 1] < -0.15) { j++; if (v[j] < vmin) vmin = v[j]; }
      while (o > 0 && acc[o - 1] < -0.05 && t[i] - t[o - 1] < 1.5) o--;   // back to where the slowing starts
      if (t[j] - t[i] >= 0.4 && v[o] - vmin >= 8) zones.push({ o, j });
      i = j;
    }
    zones.forEach((z, k) => {
      const end = k + 1 < zones.length ? zones[k + 1].o : n - 1;
      let bp = z.o;
      if (B) {
        bp = -1;
        for (let i = Math.max(0, Math.round(z.o - 1 / d.dt)); i <= z.j; i++) if (B[i] >= 0.1 && !(B[i - 1] >= 0.1)) { bp = i; break; }
        if (bp < 0) return;   // no brake: a lift
      }
      out.brake.push(bp);
      // Back on the throttle: held open for 0.3 s, so downshift blips under braking don't count, and looked for only
      // once the brake is released (or, without a brake channel, from shortly before the deceleration ends).
      let tp = -1;
      const hold = Math.max(1, Math.round(0.3 / d.dt));
      const held = (i, ok) => { for (let q = i; q < Math.min(n, i + hold); q++) if (!ok(q)) return false; return true; };
      let from = Math.max(bp, z.j - Math.round(0.5 / d.dt));
      if (B) { from = bp; while (from < end && !(B[from] < 0.05)) from++; }
      if (T) {
        let low = false, kmin = from;
        for (let i = bp; i < from; i++) if (T[i] <= 0.1) low = true;
        for (let i = from; i < end; i++) {
          if (T[i] < T[kmin]) kmin = i;
          if (T[i] <= 0.1) low = true;
          else if (low && T[i] >= 0.2 && held(i, q => T[q] >= 0.2)) { tp = i; break; }
        }
        if (tp < 0 && !low) for (let i = kmin; i < end; i++) if (held(i, q => T[q] >= T[kmin] + 0.1)) { tp = i; break; }   // part lift
      } else {
        for (let i = Math.max(from, z.j); i < end - hold; i++) if (acc[i] > 0.05 && held(i, q => acc[q] > 0)) { tp = i; break; }
      }
      if (tp >= 0) out.throttle.push(tp);
    });
    return out;
  }
  // markers for the Track card: every compared lap, in its lap color (▼ braking, ▲ back on throttle)
  function pedalMarks(pos) {
    if (!S.showPedals) return [];
    const laps = S.traces.filter(t => t.sel.lap.kind !== 'session'), marks = [];
    for (const tr of laps) {
      const p = pos(tr);
      if (!p) continue;
      const pp = pedalPoints(tr), color = tr.sel.color;
      for (const i of pp.brake) marks.push({ x: p.x[i], y: p.y[i], at: tr.xs[i], kind: 'brake', color });
      for (const i of pp.throttle) marks.push({ x: p.x[i], y: p.y[i], at: tr.xs[i], kind: 'throttle', color });
    }
    return marks;
  }
  function renderPedalBtn() {
    const btn = $('#pedalBtn'), f = S.sel[0]?.file;
    btn.classList.toggle('active', S.showPedals);
    btn.setAttribute('aria-pressed', S.showPedals);
    if (!f) return;
    const { thr, brk } = pedalChannels(f);
    btn.title = 'Show braking (▼) and on-throttle (▲) points on the track\n' +
      `Braking: ${brk ? `where ${brk.label} rises` : 'where the car starts slowing (no brake channel)'}\n` +
      `Throttle: ${thr ? `where ${thr.label} comes back on` : 'where the speed starts rising again (no throttle channel)'}`;
  }

  // satellite under the Track card when the reference lap has positions, the map library loaded and the toggle is on
  function renderTrackSat() {
    const ref = S.traces[0];
    if (!ref) return;
    const f = ref.sel.file, hasGps = !!f.latCh, online = typeof L !== 'undefined', on = hasGps && online && S.trackSat;
    $('#mapMode').hidden = !hasGps;
    document.querySelectorAll('#mapMode button').forEach(b => b.classList.toggle('active', (b.dataset.v === 'sat') === S.trackSat));
    $('#trackSat').hidden = !on;
    $('#mapBox').classList.toggle('sat', on);
    const noGps = S.traces.filter(t => !t.sel.file.latCh).length;
    $('#mapHint').textContent =
      !hasGps ? (f.format === 'drk' ? 'colored by speed · open the .gpk for satellite' : 'colored by speed')
      : S.trackSat && !online ? 'satellite needs an internet connection'
      : on && noGps ? `${noGps} lap${noGps > 1 ? 's' : ''} without GPS positions not shown`
      : 'colored by speed';
    $('#mapHint').title = $('#mapHint').textContent +
      (on ? '\nDrag to pan · Ctrl+wheel or pinch to zoom · double-click to fit · zooming a chart zooms the map to that section' : '');
    if (!on) return;
    const s = ensureSat();
    s.map.invalidateSize();
    const key = S.sel.map(x => x.file.fileName + '#' + x.lap.idx).join('|');
    if (key !== s.selKey) { s.selKey = key; s.viewKey = ''; }
  }

  // fit the map to the visible range of every lap (all of it when not zoomed)
  function fitSat(view) {
    let b = null;
    for (const tr of S.traces) {
      const g = gpsOf(tr);
      if (!g) continue;
      for (let i = 0; i < g.x.length; i++) {
        if (isNaN(g.x[i]) || (view && (tr.xs[i] < view[0] || tr.xs[i] > view[1]))) continue;
        const ll = L.latLng(g.y[i], g.x[i]);
        b ? b.extend(ll) : (b = L.latLngBounds(ll, ll));
      }
    }
    if (b) sat.map.fitBounds(b, { padding: [18, 18], maxZoom: 20, animate: false });
  }

  /* ---------- laps tab ---------- */
  function lapStats(file, lap) {
    if (lap._stats) return lap._stats;
    const d = DRK.lapData(file, lap);
    const find = id => stdCh(file, id);
    const get = c => c ? d.series(c) : null;
    const max = a => { let m = -Infinity; if (a) for (const v of a) if (v > m) m = v; return isFinite(m) ? m : NaN; };
    const min = a => { let m = Infinity; if (a) for (const v of a) if (v < m) m = v; return isFinite(m) ? m : NaN; };
    const lat = get(find('lat_g')), lon = get(find('lon_g'));
    const thrCh = find('throttle'), thr = get(thrCh);
    if (thrCh && file.pedalMax == null) { file.pedalMax = 0; for (const v of thrCh.data) if (v > file.pedalMax && v <= 100) file.pedalMax = v; }
    const s = {
      vmax: max(get(file.speedCh)),
      latG: lat ? Math.max(max(lat), -min(lat)) : NaN,
      brakeG: lon ? -min(lon) : NaN,
      rpm: max(get(find('rpm'))),
      wot: thr ? thr.filter(v => v >= 0.95 * file.pedalMax).length / thr.length * 100 : NaN,
      water: max(get(find('water'))),
      oil: max(get(find('oil_temp'))),
      len: d.len,
    };
    return (lap._stats = s);
  }

  // Theoretical best: split the lap into equal-distance segments and sum the best of each.
  function theoretical(file, laps, nSeg = 12) {
    const timed = laps.filter(l => l.kind === 'lap');
    if (timed.length < 2) return null;
    const best = new Array(nSeg).fill(Infinity);
    for (const l of timed) {
      const d = DRK.lapData(file, l);
      let prev = 0;
      for (let k = 1; k <= nSeg; k++) {
        const t = k === nSeg ? d.t[d.n - 1] : Charts.valueAt(d.dist, d.t, d.len * k / nSeg);
        best[k - 1] = Math.min(best[k - 1], t - prev);
        prev = t;
      }
    }
    return best.reduce((a, b) => a + b, 0) * 1000;
  }

  function renderLaps() {
    const el = $('#lapsView');
    const cF = v => (S.units === 'imperial' ? v * 9 / 5 + 32 : v);
    let html = '';
    for (const f of S.files) {
      const all = f.laps.filter(l => l.kind === 'lap');
      const theo = theoretical(f, f.laps);
      ensureCloudLaps(f);
      const sharing = !!(Cloud.user && f.cloudId);
      const vmax = Math.max(...f.laps.map(l => lapStats(f, l).vmax).filter(isFinite));
      html += `<h2>${esc(f.meta.track)} · ${esc(f.meta.vehicle)} · ${esc(f.date ? f.date.toLocaleDateString() : '')}</h2>
      <div class="stats-row">
        <div class="stat"><div class="k">Best lap</div><div class="v mono">${lapTime(f.best?.timeMs)}</div><div class="s">${f.best ? `Session ${f.best.session}, lap ${f.best.lapNo}` : ''}</div></div>
        <div class="stat"><div class="k">Theoretical best</div><div class="v mono">${theo ? lapTime(Math.round(theo)) : '–'}</div><div class="s">best of 12 track segments</div></div>
        <div class="stat"><div class="k">Top speed</div><div class="v">${isFinite(vmax) ? speedFmt(vmax) : '–'}</div><div class="s">GPS</div></div>
        <div class="stat"><div class="k">Timed laps</div><div class="v">${all.length}</div><div class="s">${f.sessions.length} session${f.sessions.length > 1 ? 's' : ''} · ${Math.round(f.durationMs / 60000)} min on track</div></div>
      </div>`;
      const fast = f.best ? f.best.timeMs : 0, slow = fast * 1.06;   // bars cover best .. +6 %
      html += `<div class="tbl-wrap"><table class="data"><thead><tr><th class="l">Lap</th><th>Time</th><th>Δ best</th><th class="l bar-cell">pace</th><th>Top speed</th><th>Max lat G</th><th>Max brake G</th><th>Full throttle</th><th>Max RPM</th><th>Water</th><th>Oil</th>${sharing ? '<th title="Shared laps can be compared by other drivers">Share</th>' : ''}</tr></thead><tbody>`;
      for (const l of f.laps) {
        const st = lapStats(f, l), isSel = S.sel.some(s => s.file === f && s.lap === l);
        const w = l.kind === 'lap' && fast ? 4 + 96 * Math.max(0, 1 - (l.timeMs - fast) / (slow - fast)) : 0;
        html += `<tr class="click ${l.kind !== 'lap' ? 'dim' : ''} ${f.best === l ? 'best' : ''} ${isSel ? 'sel' : ''}" data-f="${S.files.indexOf(f)}" data-l="${f.laps.indexOf(l)}">
          <td>S${l.session} · L${l.lapNo}${l.kind !== 'lap' ? ` <span class="tag">${l.kind.toUpperCase()}</span>` : ''}</td>
          <td class="mono">${lapTime(l.timeMs)}</td>
          <td class="mono">${l.kind === 'lap' && f.best ? '+' + ((l.timeMs - f.best.timeMs) / 1000).toFixed(3) : ''}</td>
          <td class="l bar-cell">${w ? `<div class="bar" style="width:${w.toFixed(0)}%"></div>` : ''}</td>
          <td>${isFinite(st.vmax) ? speedFmt(st.vmax) : '–'}</td>
          <td>${isFinite(st.latG) ? st.latG.toFixed(2) : '–'}</td>
          <td>${isFinite(st.brakeG) ? st.brakeG.toFixed(2) : '–'}</td>
          <td>${isFinite(st.wot) ? st.wot.toFixed(0) + '%' : '–'}</td>
          <td>${isFinite(st.rpm) ? Math.round(st.rpm) : '–'}</td>
          <td>${isFinite(st.water) ? cF(st.water).toFixed(0) + '°' : '–'}</td>
          <td>${isFinite(st.oil) ? cF(st.oil).toFixed(0) + '°' : '–'}</td>${sharing ? `<td>${shareCell(f, l)}</td>` : ''}</tr>`;
      }
      html += '</tbody></table></div>';
      if (Cloud.user && f.src && !f.cloudId) html += '<p class="muted small">Save this file to My sessions (the cloud button on its card) to share its laps with other drivers.</p>';
    }
    html += `<p class="muted small">Click a lap to open it in Analysis; Ctrl/⌘-click to add it to the comparison. Lap times are the logger's precise line-crossing times, the same ones RaceStudio2 shows.</p>
      <div class="export-row">
        <button class="btn" id="exportCsv">Export selected laps to CSV</button>
        <button class="btn" id="exportAim" title="One file per selected lap, in RaceStudio2's CSV export format (10 Hz, metric), from a .drk or a logger download (.dat). For a .drk, open the matching .gpk too so it includes GPS positions.">Export for RaceRender (AiM CSV)</button>
      </div>`;
    el.innerHTML = html;
    el.querySelectorAll('.share-btn').forEach(b => b.onclick = e => {
      e.stopPropagation();
      const tr = b.closest('tr'), f = S.files[+tr.dataset.f];
      toggleShare(f, f.laps[+tr.dataset.l]);
    });
    el.querySelectorAll('tr.click').forEach(tr => tr.onclick = e => {
      const f = S.files[+tr.dataset.f], l = f.laps[+tr.dataset.l];
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      toggleLap(f, l, additive);
      if (!additive) { S.tab = 'analysis'; renderAll(); }
    });
    $('#exportCsv').onclick = exportCsv;
    $('#exportAim').onclick = exportAim;
  }

  function shareCell(f, l) {
    if (l.kind !== 'lap') return '';
    if (!f.cloudLaps) return '<span class="muted">…</span>';
    const row = f.cloudLaps.get(lapKey(f, l));
    if (!row) return '';
    if (row.busy) return '<span class="muted small">Sharing…</span>';
    return `<button class="share-btn${row.shared ? ' on' : ''}" title="${row.shared ? 'Shared with other drivers. Click to stop sharing.' : 'Let other drivers compare with this lap'}">${row.shared ? 'Shared' : 'Share'}</button>`;
  }

  /* ---------- setup tab: which channel feeds each standard field, and how it's scaled ---------- */
  let setupFile = null;
  function renderSetup() {
    const el = $('#setupView'), own = S.files;
    if (!own.length) { el.innerHTML = '<p class="muted">Open a log to set up its channels.</p>'; return; }
    if (!own.includes(setupFile)) setupFile = own.includes(S.sel[0]?.file) ? S.sel[0].file : own[0];
    const f = setupFile, raw = f.channels.filter(c => !c.std && c.valid);
    const num = v => (Math.abs(v) < 1e-4 ? 0 : +(+v).toPrecision(6));   // no float noise like -0.0000034 in the boxes
    const isShared = f.format === 'shared', fmt = isShared ? f.srcFormat : f.format;
    const fileLabel = x => x.format === 'shared' ? `${x.meta.driver}'s lap (shared)` : x.fileName;
    const pick = own.length > 1 ? `<div class="seg setup-files">${own.map((x, i) => `<button data-i="${i}" class="${x === f ? 'active' : ''}">${esc(fileLabel(x))}</button>`).join('')}</div>` : '';
    const scope = isShared
      ? `your choices are remembered for all of <b>${esc(f.meta.driver)}</b>'s shared laps${fmt !== 'unknown' ? ` from <b>.${esc(fmt)}</b> logs` : ''}.
         It starts from ${esc(f.meta.driver)}'s own setup where the lap carries one (the "as shared" channels).`
      : `your choices are remembered for every <b>.${esc(fmt)}</b> file of yours with the same channel.`;
    let html = `<h2>Setup · ${esc(fileLabel(f))}</h2>${pick}
      <p class="muted small">Standard channels let laps from different loggers and different drivers line up: pick the channel that measures
      each one and how to scale it. Lapline suggests one automatically; ${scope}
      Standard channels appear first in each chart's <i>+ channel</i> list, and the brake/throttle markers and lap stats use them.</p>
      <div class="tbl-wrap"><table class="data setup"><thead><tr><th class="l">Standard channel</th><th class="l">From</th><th class="l">Scaling</th><th class="l">Result on this log</th></tr></thead><tbody>`;
    for (const fd of STD) {
      const m = f.stdMap?.[fd.id] || {}, c = m.src, out = stdCh(f, fd.id);
      const opts = `<option value="">— none —</option>` + raw.map(x => {
        const r = chRange(x);
        return `<option value="${esc(x.name)}"${x === c ? ' selected' : ''}>${esc(x.label)}${x.unit ? ` (${esc(x.unit)})` : ''}${r.moves ? '' : ' · constant'}</option>`;
      }).join('');
      let cal = '';
      if (c && fd.pct) {
        const r0 = -m.offset / m.scale, r100 = r0 + 100 / m.scale;
        const u = c.unit && c.unit !== '#' ? ` <span class="muted">${esc(c.unit)}</span>` : '';
        cal = `<span class="cal"><span>0 % at <input data-k="r0" value="${num(r0)}">${u}</span><span>100 % at <input data-k="r100" value="${num(r100)}">${u}</span></span>`;
      } else if (c) {
        cal = `<span class="cal"><span>× <input data-k="scale" value="${num(m.scale)}"></span><span>+ <input data-k="offset" value="${num(m.offset)}"></span></span>`;
      }
      const res = out ? (() => { const r = chRange(out); return r.lo <= r.hi ? `${fmtVal(out, r.lo)} … ${fmtVal(out, r.hi)} ${esc(unitOf(out))}` : '–'; })() : '';
      html += `<tr data-id="${fd.id}"><td><b>${esc(fd.label)}</b>${fd.note ? `<div class="muted small">${esc(fd.note)}</div>` : ''}
          ${m.rule ? '<div class="small">Your choice · <button class="link-btn small setup-reset" title="Go back to what Lapline picks automatically">use automatic</button></div>'
            : m.sharer ? `<div class="muted small">as ${esc(f.meta.driver)} set it up</div>` : ''}</td>
        <td class="l"><select class="setup-src">${opts}</select></td><td class="l">${cal}</td><td class="l mono small">${res}</td></tr>`;
    }
    const usesStd = S.panes?.some(p => p.chs.some(n => n.startsWith('std:')));
    html += `</tbody></table></div>
      <p class="muted small">${usesStd ? 'Your charts use standard channels.' : 'Your charts show this logger\'s own channels, so laps from other loggers may not appear in them.'}
      <button class="link-btn small" id="stdPanes">Reset the Analysis charts to standard channels</button></p>`;
    el.innerHTML = html;
    $('#stdPanes').onclick = () => { S.panes = defaultPanes(f); savePanes(); S.tab = 'analysis'; renderAll(); };
    el.querySelectorAll('.setup-files button').forEach(b => b.onclick = () => { setupFile = own[+b.dataset.i]; renderSetup(); });
    el.querySelectorAll('tr[data-id]').forEach(tr => {
      const fd = STD.find(x => x.id === tr.dataset.id), m = f.stdMap?.[fd.id] || {};
      tr.querySelector('.setup-src').onchange = e => {
        const c = raw.find(x => x.name === e.target.value);
        setStdRule(f, fd.id, c ? c.name : null, c ? autoCal(fd, c) : null);
      };
      const reset = tr.querySelector('.setup-reset');
      if (reset) reset.onclick = () => resetStdRule(f, fd.id);
      tr.querySelectorAll('input').forEach(inp => inp.onchange = () => {
        const v = k => parseFloat(tr.querySelector(`input[data-k="${k}"]`).value);
        let cal;
        if (fd.pct) {
          const r0 = v('r0'), r100 = v('r100');
          if (!isFinite(r0) || !isFinite(r100) || r0 === r100) { toast('Enter two different numbers for 0 % and 100 %'); renderSetup(); return; }
          cal = { scale: 100 / (r100 - r0), offset: -r0 * 100 / (r100 - r0) };
        } else {
          cal = { scale: v('scale'), offset: v('offset') };
          if (!isFinite(cal.scale) || !isFinite(cal.offset) || !cal.scale) { toast('Enter a number to multiply by (not 0) and one to add'); renderSetup(); return; }
        }
        setStdRule(f, fd.id, m.src.name, cal);
      });
    });
  }

  /* ---------- channels tab ---------- */
  function renderChannels() {
    const f = S.sel[0]?.file || S.files[0];
    let html = `<h2>Channels · ${esc(f.fileName)}</h2><div class="tbl-wrap"><table class="data"><thead><tr>
      <th class="l">Channel</th><th class="l">Unit</th><th>Rate</th><th>Samples</th><th>Valid</th><th>Min</th><th>Mean</th><th>Max</th><th class="l">Raw id</th></tr></thead><tbody>`;
    for (const c of f.channels) {
      let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
      for (const v of c.data) if (!isNaN(v)) { if (v < lo) lo = v; if (v > hi) hi = v; sum += v; n++; }
      const pct = c.count ? n / c.count * 100 : 0;
      html += `<tr class="${n ? '' : 'dim'}"><td>${esc(c.label)}</td><td class="l">${esc(unitOf(c))}</td><td>${c.rate.toFixed(c.rate < 1 ? 2 : 0)} Hz</td><td>${c.count.toLocaleString()}</td>
        <td class="${pct < 90 && n ? 'warn' : ''}">${pct.toFixed(pct > 99.5 || pct < 0.5 ? 0 : 1)}%</td>
        <td>${n ? fmtVal(c, lo) : '–'}</td><td>${n ? fmtVal(c, sum / n) : '–'}</td><td>${n ? fmtVal(c, hi) : '–'}</td>
        <td class="l muted mono small">${esc(c.code)} / ${c.typ}</td></tr>`;
    }
    html += `</tbody></table></div><p class="muted small">Channels with 0% valid data are configured on the logger but the ECU never sent values.</p>`;
    if (f.syncNote) html += `<p class="muted small">${esc(f.syncNote)}.</p>`;
    $('#channelsView').innerHTML = html;
  }

  /* ---------- export ---------- */
  function exportCsv() {
    const lines = [];
    for (const s of S.sel) {
      const d = DRK.lapData(s.file, s.lap);
      const chs = s.file.channels.filter(c => c.valid);
      if (!lines.length) lines.push(['Lap', 'Time (s)', `Distance (${S.units === 'imperial' ? 'ft' : 'm'})`, ...chs.map(c => `${c.label} (${unitOf(c)})`)].map(csvq).join(','));
      const cols = chs.map(c => { const a = d.series(c), f = cvt(c); return f ? a.map(f) : a; });
      // a whole session gets the number of the lap each row falls in
      const laps = s.lap.kind === 'session' ? s.file.sessions.find(x => x.no === s.lap.session).laps : null;
      let j = 0;
      for (let i = 0; i < d.n; i++) {
        let lap = lapName(s);
        if (laps) {
          const ms = s.lap.startMs + d.t[i] * 1000;
          while (j < laps.length - 1 && ms >= laps[j + 1].startMs) j++;
          lap = laps[j].lapNo;
        }
        lines.push([lap, d.t[i].toFixed(3), (S.units === 'imperial' ? d.dist[i] * 3.28084 : d.dist[i]).toFixed(1),
          ...cols.map((a, k) => isNaN(a[i]) ? '' : a[i].toFixed(chs[k].decimals + 1))].map(csvq).join(','));
      }
    }
    download(lines.join('\r\n'), (S.sel[0]?.file.fileName || 'laps').replace(/\.(drk|dat|xrk|vbo|rcz)$/i, '') + '_laps.csv');
  }
  const csvq = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);

  // One RaceStudio2-style CSV per selected lap, for RaceRender's AiM import.
  function exportAim() {
    const sel = S.sel.filter(s => s.file.format === 'drk' || s.file.format === 'dat'), notes = [];
    if (sel.length < S.sel.length) notes.push('AiM CSV export is for AiM .drk and .dat logs, so laps from other formats were skipped.');
    const noGps = [...new Set(sel.filter(s => !s.file.fixes).map(s => s.file.fileName))];
    if (noGps.length) notes.push(`${noGps.join(', ')}: no GPS positions${noGps.some(n => /\.drk$/i.test(n)) ? ' (open the matching .gpk)' : ''}, so the CSV has none.`);
    if (notes.length) toast(notes.join(' '));
    sel.forEach((s, i) => {
      const name = s.file.fileName.replace(/\.(drk|dat)$/i, '') + (s.lap.kind === 'session' ? ` S${s.lap.session}` : ` S${s.lap.session} L${s.lap.lapNo}`) + '.csv';
      setTimeout(() => download(DRK.aimCsv(s.file, s.lap), name), i * 400);   // browsers drop rapid-fire downloads
    });
  }

  function download(data, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'text/csv' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* ---------- download from the logger (WebUSB) ---------- */
  let usb = null;   // { solo, cfg, info, list, buf, name }
  function usbProgress(f) {
    const bar = $('#usbProgress');
    bar.hidden = f == null;
    if (f != null) bar.firstElementChild.style.width = (100 * Math.max(0, Math.min(1, f))).toFixed(1) + '%';
  }
  function usbStatus(t) { $('#usbStatus').textContent = t; }
  function usbDiag(lines) {
    const show = !!(lines && lines.length);
    $('#usbDiag').hidden = $('#usbCopy').hidden = !show;
    $('#usbDiag').textContent = show ? lines.join('\n') : '';
  }

  // bytes the logger writes per second with this configuration (for duration estimates)
  function bytesPerSecond(cfg) {
    let words = 0;
    for (let k = 0; k < 10; k++) for (let o = 200 + 500 * k; cfg[o] !== 0xff && o < 200 + 500 * k + 255; o++) {
      const id = cfg[o], so = id < 0x20 ? 0x1800 + id * 0x3c : 0x4000 + (id - 0x20) * 0x3c;
      if (cfg.subarray(so, so + 0x3c).some(b => b !== 0 && b !== 0xff)) words++;
    }
    return words * 2 + 4 * 80 + 2;   // samples + ~4 GPS fixes + markers
  }

  async function openLogger() {
    $('#usbModal').hidden = false; $('#usbList').innerHTML = ''; $('#usbGo').hidden = $('#usbSave').hidden = true; usbDiag(null);
    usbStatus('Choose your Solo in the browser\'s device list…'); usbProgress(null);
    try {
      const solo = await SoloUSB.connect();
      if (!solo) { closeLogger(); return; }
      usb = { solo };
      usbStatus('Reading the logger\'s setup…'); usbProgress(0);
      usb.info = await solo.info();
      usb.cfg = await solo.config(f => usbProgress(f * 0.8));
      usbStatus('Reading the session list…');
      usb.list = await solo.sessions();
      usbProgress(null);
      renderLoggerList();
    } catch (e) {
      console.error(e); usbProgress(null);
      usbStatus(e.message + '. Please copy the details below and send them over.');
      usbDiag(usb?.solo?.diag || e.diag || [String(e)]);
    }
  }

  function renderLoggerList() {
    const bps = bytesPerSecond(usb.cfg), list = usb.list;
    if (!list.length) { usbStatus('The logger has no recorded sessions.'); return; }
    usbStatus(`${list.length} sessions on the logger, newest first. Short ones without laps are unticked.`);
    // pre-select the newest sessions that recorded laps
    const pre = new Set(list.filter(s => s.count > 0 && !s.overwritten).slice(-6).map(s => s.record));
    $('#usbList').innerHTML = list.slice().reverse().map(s => {
      const min = s.bytes / bps / 60;
      const tag = s.overwritten ? ' <span class="tag">OVERWRITTEN</span>' : s.count ? '' : ' <span class="tag">NO LAPS</span>';
      return `<label class="usb-row ${s.count && !s.overwritten ? '' : 'dim'}"><input type="checkbox" data-r="${s.record}" ${pre.has(s.record) ? 'checked' : ''} ${s.overwritten ? 'disabled' : ''}>
        <span class="usb-main"><span>Session ${s.record + 1}${tag}</span>${s.overwritten ? '' : `<span class="usb-meta small muted" data-meta="${s.record}">${sessionMeta(s)}</span>`}</span>
        <span class="mono small">${min < 1 ? '<1' : '≈' + Math.round(min)} min</span>
        <span class="mono small muted">${(s.bytes / 1048576).toFixed(1)} MB</span></label>`;
    }).join('');
    $('#usbGo').hidden = false;
    usb.peeking = peekSessions(usb);
  }

  // when and where a session was recorded, from the first GPS fix in its first sector: { date, lat, lon }, null if none
  function sessionMeta(s) {
    if (s.peek === undefined) return '';
    if (!s.peek) return 'No GPS fix at the start';
    const { date: d, lat, lon } = s.peek;
    const when = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const pos = `${Math.abs(lat).toFixed(3)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(3)}°${lon < 0 ? 'W' : 'E'}`;
    const track = trackAt([lat, lon]);
    return `${esc(when)} · <span title="${pos}">${esc(track || pos)}</span>`;
  }

  // Newest first. Pauses while a download runs and stops when the dialog closes (one transfer at a time on the logger).
  async function peekSessions(u) {
    const pending = u.list.slice().reverse().filter(s => !s.overwritten && s.bytes && s.peek === undefined);
    const show = (s, html) => {
      const el = document.querySelector(`#usbList [data-meta="${s.record}"]`);
      if (el && usb === u) el.innerHTML = html;
    };
    u.list.forEach(s => s.peek !== undefined && show(s, sessionMeta(s)));   // a file opened since may name the track
    pending.forEach(s => show(s, 'Reading date and place…'));
    try {
      for (const s of pending) {
        if (u.stop) return;
        try { s.peek = DAT.peek(await u.solo.head(s)); }
        catch (e) {
          u.solo.log(`peek session ${s.record + 1}: ${e.name}: ${e.message}`);
          try { await u.solo.recover(); } catch { /* the download will report it */ }
          return;
        }
        show(s, sessionMeta(s));
      }
    } finally {
      pending.forEach(s => s.peek === undefined && show(s, ''));
    }
  }
  async function stopPeeking(u) {
    if (!u?.peeking) return;
    u.stop = true;
    await u.peeking;
    u.peeking = null; u.stop = false;
  }

  async function downloadLogger() {
    const picked = [...document.querySelectorAll('#usbList input:checked')].map(i => +i.dataset.r);
    const chosen = usb.list.filter(s => picked.includes(s.record));   // keep chronological order
    if (!chosen.length) { usbStatus('Tick at least one session.'); return; }
    $('#usbGo').hidden = true;
    try {
      await stopPeeking(usb);
      usbStatus(`Downloading ${chosen.length} session${chosen.length > 1 ? 's' : ''}…`); usbProgress(0);
      const buf = await SoloUSB.download(usb.solo, usb.cfg, usb.info, chosen, usbProgress);
      const probe = DAT.parse(buf, 'logger.dat');
      const d = probe.date || new Date();
      const name = `Solo ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` +
        ` S${chosen[0].record + 1}-${chosen[chosen.length - 1].record + 1}.dat`;
      usb.buf = buf; usb.name = name;
      await loadBuffer(buf, name);
      usbProgress(null);
      usbStatus(`Downloaded ${(buf.byteLength / 1048576).toFixed(1)} MB and opened it. You can save the raw .dat to keep it${Cloud.user ? ', or save it to My sessions' : ''}.`);
      $('#usbSave').hidden = false; $('#usbGo').hidden = false;
      renderCloudBtn();
    } catch (e) {
      console.error(e); usbProgress(null); usbStatus('Download failed: ' + e.message); $('#usbGo').hidden = false;
      usbDiag([...(usb.solo.diag || []), `download: ${e.name}: ${e.message}`]);
    }
    if (usb) usb.peeking = peekSessions(usb);
  }

  function saveLoggerDat() {
    if (!usb?.buf) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([usb.buf], { type: 'application/octet-stream' }));
    a.download = usb.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function closeLogger() {
    $('#usbModal').hidden = true;
    $('#usbCloud').hidden = true;
    const u = usb;
    usb = null;
    await stopPeeking(u);
    if (u?.solo) await u.solo.finish();
  }

  /* ---------- My sessions: optional cloud storage (js/cloud.js) ---------- */
  const CLOUD_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.2 4.5 4.5 0 0 0 7 18Zm5-8v6m-2.5-2.5L12 16l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  let cloudFiles = null;   // the signed-in user's saved files (Cloud.listFiles rows), newest first
  let saveTarget = null;   // { file } to save an open file, or { row } to edit a saved one

  function renderCloudBtn() {
    const b = $('#cloudBtn');
    b.hidden = !Cloud.enabled;
    b.innerHTML = `${CLOUD_ICON}<span class="lbl">${Cloud.user ? 'My sessions' : 'Sign in'}</span>`;
    b.title = Cloud.user ? 'My sessions: your saved logs' : 'Sign in with Google to save sessions to your account';
    $('#usbCloud').hidden = !(Cloud.user && usb?.buf);
  }

  async function refreshCloud() {
    cloudFiles = Cloud.user ? await Cloud.listFiles().catch(e => { toast('My sessions: ' + e.message); return null; }) : null;
    await markSaved();
    if (!$('#cloudModal').hidden) renderCloudList();
  }

  // Which open files are already saved: same bytes as a saved file.
  async function markSaved() {
    if (!Cloud.user) return;
    let changed = false;
    for (const f of S.files) {
      if (!f.src) continue;
      // a file opened from My sessions already has its hash (its stored .gpk is slimmed, so it would hash differently)
      if (!f.sha) { const h = await Cloud.sha256(f.src.map(p => p.buf)); f.sha = f.sha || h; }
      const id = cloudFiles?.find(r => r.sha256 === f.sha)?.id || null;
      if (id !== (f.cloudId || null)) { f.cloudId = id; f.cloudLaps = undefined; changed = true; }
      ensureCloudLaps(f);
    }
    if (changed) { renderSidebar(); if (S.tab === 'laps') renderLaps(); }
  }

  async function cloudButton() {
    if (Cloud.user) { openCloudList(); return; }
    try { await Cloud.signIn(); }   // leaves for Google and comes back signed in
    catch (e) { toast('Sign in: ' + e.message); }
  }

  // When a session started: its own GPS date (.dat), the .gpk's GPS time (.drk), else the file's date.
  function sessionStart(f, s) {
    if (s.date) return s.date;
    const t = s.whole.startMs, fx = f.fixes;
    if (fx?.utc) {
      let k = fx.t.findIndex(x => x >= t);
      if (k < 0) k = fx.t.length - 1;
      return new Date(fx.utc[k] + t - fx.t[k]);
    }
    if (!f.date) return null;
    // a .drk without its .gpk joins sessions back to back, so only the file's start is known
    return f.format === 'drk' ? f.date : new Date(f.date.getTime() + t);
  }
  function posAt(f, ms) {
    if (!f.latCh) return null;
    const la = f.latCh.data, lo = f.lonCh.data;
    for (let k = Math.max(0, Math.floor(ms / 1000 * f.latCh.rate)); k < la.length; k++) if (!isNaN(la[k]) && !isNaN(lo[k])) return [la[k], lo[k]];
    return null;
  }
  // The logger's vehicle name ("BMW 330Ci") split into make and model; the year from the last car saved like it.
  function guessCar(f) {
    const last = store.get('car', null), m = (f.meta.vehicle || '').trim().match(/^(?:(\d{4})\s+)?(\S+)\s*(.*)$/);
    if (!m) return last || {};
    const car = { year: m[1] || '', make: m[2], model: m[3] };
    if (!car.year && last && last.make === car.make && last.model === car.model) car.year = last.year;
    return car;
  }

  function fillList(id, values) {
    $('#' + id).innerHTML = [...new Set(values.filter(Boolean))].sort().map(v => `<option value="${esc(v)}">`).join('');
  }
  function openSaveForm(target) {
    saveTarget = target;
    const all = (cloudFiles || []).flatMap(r => r.sessions);
    fillList('dlTracks', [...all.map(s => s.track), ...S.files.map(f => f.meta.track)]);
    fillList('dlMakes', all.map(s => s.car_make));
    fillList('dlModels', all.map(s => s.car_model));
    let v;
    if (target.row) {
      const s = target.row.sessions[0] || {};
      v = { track: s.track, config: s.track_config, year: s.car_year, make: s.car_make, model: s.car_model };
      $('#saveTitle').textContent = 'Edit saved file';
      $('#saveSummary').textContent = `${target.row.name} · ${target.row.sessions.length} session${target.row.sessions.length === 1 ? '' : 's'}. Changes apply to all of them.`;
    } else {
      const f = target.file, car = guessCar(f);
      const same = all.find(s => s.track === f.meta.track);
      v = { track: f.meta.track, config: same?.track_config, ...car };
      const laps = f.laps.filter(l => l.kind === 'lap').length;
      $('#saveTitle').textContent = 'Save to My sessions';
      $('#saveSummary').textContent = `${f.fileName}: ${f.sessions.length} session${f.sessions.length === 1 ? '' : 's'}, ${laps} timed lap${laps === 1 ? '' : 's'}.` +
        (f.format === 'drk' && !f.fixes ? ' Open its .gpk first to save GPS positions too.' : '');
    }
    $('#fTrack').value = v.track || ''; $('#fConfig').value = v.config || '';
    $('#fYear').value = v.year || ''; $('#fMake').value = v.make || ''; $('#fModel').value = v.model || '';
    updateConfigList();
    $('#saveStatus').textContent = '';
    $('#saveGo').disabled = false;
    $('#saveModal').hidden = false;
    $(v.track ? (v.year ? '#fConfig' : '#fYear') : '#fTrack').focus();
  }
  function updateConfigList() {
    const t = $('#fTrack').value.trim();
    fillList('dlConfigs', (cloudFiles || []).flatMap(r => r.sessions).filter(s => s.track === t).map(s => s.track_config));
  }

  async function saveToCloud() {
    const year = $('#fYear').value.trim();
    if (year && !/^(19|20)\d\d$/.test(year)) { $('#saveStatus').textContent = 'Enter the year as 4 digits.'; return; }
    const meta = {
      track: $('#fTrack').value.trim() || null, track_config: $('#fConfig').value.trim() || null,
      car_year: year ? +year : null, car_make: $('#fMake').value.trim() || null, car_model: $('#fModel').value.trim() || null,
    };
    store.set('car', { year, make: meta.car_make || '', model: meta.car_model || '' });
    const status = t => ($('#saveStatus').textContent = t);
    $('#saveGo').disabled = true;
    try {
      if (saveTarget.row) {
        status('Saving…');
        await Cloud.updateSessions(saveTarget.row.id, meta);
        $('#saveModal').hidden = true;
        await refreshCloud();
        return;
      }
      const f = saveTarget.file;
      if (meta.track && meta.track !== f.meta.track) { f.meta.track = meta.track; rememberTrack(f); renderSidebar(); }
      status('Looking up the outside air temperature…');
      const sessions = await Promise.all(f.sessions.map(async s => {
        const start = sessionStart(f, s), pos = posAt(f, s.whole.startMs);
        const mid = start && new Date(start.getTime() + s.whole.spanMs / 2);
        const at = l => (start ? new Date(start.getTime() + l.startMs - s.whole.startMs).toISOString() : null);
        return {
          session_no: s.no, started_at: start ? start.toISOString() : null, ...meta,
          lat: pos ? +pos[0].toFixed(4) : null, lon: pos ? +pos[1].toFixed(4) : null,
          air_temp_c: pos && mid ? await Cloud.airTemp(pos[0], pos[1], mid) : null,
          lap_count: s.laps.filter(l => l.kind === 'lap').length, best_lap_ms: s.best ? Math.round(s.best.timeMs) : null,
          laps: s.laps.map((l, i) => ({ lap_index: i, lap_no: l.lapNo, kind: l.kind, lap_ms: Math.round(l.timeMs ?? l.spanMs), started_at: at(l) })),
        };
      }));
      const parts = f.src.map(p => /\.gpk$/i.test(p.name) ? { ...p, store: DRK.slimGpk(p.buf) } : p);
      const r = await Cloud.saveFile({ name: f.fileName, format: f.format, parts, sessions }, status);
      f.cloudId = r.id; f.cloudLaps = undefined;
      $('#saveModal').hidden = true;
      toast(r.existed ? `${f.fileName} was already in My sessions` : `Saved ${f.fileName} to My sessions`, 'info');
      await refreshCloud();
      renderSidebar(); renderCloudBtn();
      if (S.tab === 'laps') renderLaps();
    } catch (e) {
      console.error(e);
      status('Couldn\'t save: ' + e.message);
    } finally {
      $('#saveGo').disabled = false;
    }
  }

  function openCloudList() {
    renderCloudWho();
    if (myName === undefined) Cloud.profile().then(n => { myName = n; renderCloudWho(); }).catch(() => {});
    $('#cloudModal').hidden = false;
    renderCloudList();
    refreshCloud();
  }
  function renderCloudList() {
    const el = $('#cloudList');
    if (!cloudFiles) { el.innerHTML = '<p class="muted small">Loading…</p>'; return; }
    if (!cloudFiles.length) {
      el.innerHTML = '<p class="muted small">Nothing saved yet. Open a log (or download one from the logger) and press the cloud button on its card in the sidebar.</p>';
      return;
    }
    const temp = c => c == null ? '' : S.units === 'imperial' ? `${Math.round(c * 9 / 5 + 32)}°F` : `${Math.round(c)}°C`;
    const when = d => d ? new Date(d).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Unknown date';
    el.innerHTML = cloudFiles.map((r, fi) => {
      const ss = r.sessions.slice().sort((a, b) => a.session_no - b.session_no);
      const car = s => [s.car_year, s.car_make, s.car_model].filter(Boolean).join(' ');
      return `<div class="cf"><div class="cf-h"><span class="cf-name" title="${esc(r.name)}">${esc(r.name)}</span>
          <span class="muted small">${(r.bytes / 1048576).toFixed(1)} MB</span>
          <button class="link-btn" data-edit="${fi}">Edit</button><button class="link-btn danger" data-del="${fi}">Delete</button></div>
        ${ss.map(s => `<button class="cs-row" data-open="${fi}" data-s="${s.session_no}" title="Open this session">
          <span>${esc(when(s.started_at))}</span>
          <span>${esc(s.track || 'Unknown track')}${s.track_config ? ` <span class="muted">· ${esc(s.track_config)}</span>` : ''}</span>
          <span class="muted">${esc(car(s))}</span>
          <span class="mono">${s.lap_count} lap${s.lap_count === 1 ? '' : 's'}${s.best_lap_ms ? ' · ' + lapTime(s.best_lap_ms) : ''}</span>
          <span class="muted">${temp(s.air_temp_c)}</span></button>`).join('')}</div>`;
    }).join('');
    el.querySelectorAll('[data-open]').forEach(b => b.onclick = () => openFromCloud(cloudFiles[+b.dataset.open], +b.dataset.s));
    el.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openSaveForm({ row: cloudFiles[+b.dataset.edit] }));
    el.querySelectorAll('[data-del]').forEach(b => b.onclick = () => deleteFromCloud(cloudFiles[+b.dataset.del]));
  }

  async function openFromCloud(row, sessionNo) {
    const status = t => ($('#cloudStatus').textContent = t);
    try {
      let f = S.files.find(x => x.cloudId === row.id || x.sha === row.sha256);
      if (!f) {
        const parts = await Cloud.openFile(row, status);
        for (const p of parts) f = (await loadBuffer(p.buf, p.name)) || f;   // the log, then its .gpk
        if (!f) throw new Error('the file could not be opened');
        f.cloudId = row.id; f.sha = row.sha256;
      }
      const s = f.sessions.find(x => x.no === sessionNo) || f.sessions[0];
      if (s) toggleLap(f, s.best || s.laps[0], false);
      status('');
      $('#cloudModal').hidden = true;
      S.tab = 'analysis';
      renderAll();
    } catch (e) {
      console.error(e);
      status(`Couldn't open ${row.name}: ${e.message}`);
    }
  }

  async function deleteFromCloud(row) {
    const n = row.sessions.length;
    if (!confirm(`Delete ${row.name} and its ${n} session${n === 1 ? '' : 's'} from My sessions? This can't be undone. Files open in Lapline stay open.`)) return;
    try {
      await Cloud.deleteFile(row);
      S.files.forEach(f => { if (f.cloudId === row.id) { f.cloudId = null; f.cloudLaps = undefined; } });
      await refreshCloud();
      renderSidebar();
      if (S.tab === 'laps') renderLaps();
    } catch (e) {
      $('#cloudStatus').textContent = `Couldn't delete ${row.name}: ${e.message}`;
    }
  }

  function initCloud() {
    if (!Cloud.enabled) return;
    renderCloudBtn();
    $('#cloudBtn').onclick = cloudButton;
    $('#signOutBtn').onclick = async () => { $('#cloudModal').hidden = true; await Cloud.signOut(); };
    $('#cloudClose').onclick = () => { $('#cloudModal').hidden = true; };
    $('#saveClose').onclick = () => { $('#saveModal').hidden = true; };
    $('#saveGo').onclick = saveToCloud;
    $('#fTrack').oninput = updateConfigList;
    $('#saveModal').onkeydown = e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') saveToCloud(); };
    $('#usbCloud').onclick = () => {
      const f = S.files.find(x => x.fileName === usb?.name);
      if (f) openSaveForm({ file: f });
    };
    for (const id of ['cloudModal', 'saveModal']) $('#' + id).onclick = e => { if (e.target.id === id) e.target.hidden = true; };
    window.addEventListener('keydown', e => { if (e.key === 'Escape') { $('#cloudModal').hidden = true; $('#saveModal').hidden = true; } });
    // With one popup over another, Escape closes only the top one (runs before the handlers that close them all).
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      const open = [...document.querySelectorAll('.modal:not([hidden])')];
      if (open.length < 2) return;
      const top = open.reduce((a, b) => (+getComputedStyle(b).zIndex >= +getComputedStyle(a).zIndex ? b : a));
      top.hidden = true;
      if (top.id === 'shareModal') pendingShare = null;
      e.stopImmediatePropagation();
    }, true);
    initSharing();
    Cloud.onUser(() => {
      myName = undefined;
      S.files.forEach(f => { f.cloudLaps = undefined; });
      renderCloudBtn(); renderSidebar(); refreshCloud();
    });
    Cloud.init().then(() => { renderCloudBtn(); if (Cloud.user) { renderSidebar(); refreshCloud(); } })
      .catch(e => { $('#cloudBtn').hidden = true; console.warn('My sessions unavailable:', e.message); });
  }

  /* ---------- shared laps: share your laps, compare with other drivers' ---------- */
  let myName;              // the name on your shared laps: undefined until asked, null if not set yet
  let sharedRows = null;   // the last search's results
  let pendingShare = null; // the lap waiting for the share dialog

  const SHARE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4" fill="none"/></svg>';
  const lapKey = (f, l) => `${l.session}:${f.sessions.find(s => s.no === l.session).laps.indexOf(l)}`;
  const carName = s => [s.car_year, s.car_make, s.car_model].filter(Boolean).join(' ');

  // Which laps of a saved file are shared: f.cloudLaps maps lapKey -> its laps row (null while loading).
  function ensureCloudLaps(f) {
    if (!Cloud.user || !f.cloudId || f.cloudLaps !== undefined) return;
    f.cloudLaps = null;
    Cloud.lapsOf(f.cloudId).then(rows => {
      f.cloudLaps = new Map(rows.map(r => [`${r.sessions.session_no}:${r.lap_index}`, r]));
      renderSidebar();
      if (S.tab === 'laps') renderLaps();
    }).catch(e => { f.cloudLaps = undefined; toast('Shared laps: ' + e.message); });
  }
  const isShared = (f, l) => !!f.cloudLaps?.get(lapKey(f, l))?.shared;
  // The copy of a lap that gets shared: the lap plus up to half a lap of the driving either side (within its session),
  // so it can be re-cut at the start/finish line of whoever compares against it, wherever their logger puts it.
  function shareCopy(f, l) {
    const w = f.sessions.find(s => s.no === l.session)?.whole;
    return LapFile.encode(f, l, l.spanMs / 2 + 5000, w ? [w.startMs, w.startMs + w.spanMs] : undefined);
  }

  async function toggleShare(f, l) {
    const row = f.cloudLaps?.get(lapKey(f, l));
    if (!row) return;
    try {
      if (row.shared) {
        await Cloud.unshareLap(row.id, row.data_path);
        Object.assign(row, { shared: false, data_path: null });
        toast(`S${l.session} L${l.lapNo} is no longer shared`, 'info');
      } else {
        if (myName === undefined) myName = await Cloud.profile();
        if (!myName) { pendingShare = { f, l }; openShareDialog(); return; }
        row.busy = true; renderSidebar(); if (S.tab === 'laps') renderLaps();
        const path = await Cloud.shareLap(row.id, shareCopy(f, l));
        Object.assign(row, { shared: true, data_path: path });
        toast(`Shared S${l.session} L${l.lapNo} (${lapTime(l.timeMs)}) as ${myName}`, 'info');
      }
    } catch (e) {
      console.error(e);
      toast(/quota|row-level security/i.test(e.message) ? 'Couldn\'t share: your cloud storage is full (100 MB per account)' : 'Couldn\'t share: ' + e.message);
    } finally {
      delete row.busy;
      renderSidebar();
      if (S.tab === 'laps') renderLaps();
    }
  }

  // Asks for the name shown on shared laps, explaining what sharing shows. Also used to change the name.
  function openShareDialog() {
    const meta = Cloud.user?.user_metadata || {};
    const parts = (meta.full_name || meta.name || '').trim().split(/\s+/).filter(Boolean);
    const suggestion = parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0] || '';
    $('#shareName').value = myName || suggestion;
    $('#shareGo').textContent = pendingShare ? 'Share lap' : 'Save name';
    $('#shareStatus').textContent = '';
    $('#shareModal').hidden = false;
    $('#shareName').focus();
  }
  async function confirmShareDialog() {
    const name = $('#shareName').value.trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40) { $('#shareStatus').textContent = 'Enter a name of up to 40 characters.'; return; }
    $('#shareGo').disabled = true;
    try {
      await Cloud.setProfile(name);
      myName = name;
      $('#shareModal').hidden = true;
      renderCloudWho();
      const p = pendingShare; pendingShare = null;
      if (p) await toggleShare(p.f, p.l);
    } catch (e) {
      $('#shareStatus').textContent = 'Couldn\'t save the name: ' + e.message;
    } finally {
      $('#shareGo').disabled = false;
    }
  }
  function renderCloudWho() {
    $('#cloudWho').innerHTML = esc(Cloud.user?.email || '') + (myName ? ` · shared laps show <b>${esc(myName)}</b> <button class="link-btn small" id="renameBtn">Change</button>` : '');
    const b = $('#renameBtn');
    if (b) b.onclick = () => { pendingShare = null; openShareDialog(); };
  }

  function sharedBtnVisible() { return !!(Cloud.user && S.files.length); }
  async function openSharedList() {
    const ref = S.sel[0]?.file || S.files[0];
    if (!ref) return;
    const pos = firstPos(ref), track = ref.meta.track;
    $('#sharedWhere').textContent = track ? `at ${track}` : pos ? 'near this log' : '';
    $('#sharedFilter').value = '';
    $('#sharedModal').hidden = false;
    sharedRows = null;
    renderSharedList();
    try {
      sharedRows = await Cloud.findShared({ lat: pos?.[0], lon: pos?.[1], track: track || '' });
      if (myName === undefined) myName = await Cloud.profile().catch(() => undefined);
    } catch (e) {
      sharedRows = [];
      $('#sharedStatus').textContent = 'Couldn\'t search shared laps: ' + e.message;
    }
    renderSharedList();
  }
  function renderSharedList() {
    const el = $('#sharedList');
    $('#sharedStatus').textContent = sharedRows ? '' : 'Searching…';
    if (!sharedRows) { el.innerHTML = ''; return; }
    const q = $('#sharedFilter').value.trim().toLowerCase();
    const rows = sharedRows.filter(r => !q || [r.driver, carName(r.session), r.session.track, r.session.track_config].join(' ').toLowerCase().includes(q));
    if (!sharedRows.length) {
      el.innerHTML = '<p class="muted small">No one has shared a lap here yet. Share your own from the Laps tab: open a lap file saved in My sessions and press Share next to a lap.</p>';
      return;
    }
    const ref = S.sel[0]?.lap?.kind === 'lap' ? S.sel[0].lap.timeMs : null;
    const temp = c => c == null ? '' : S.units === 'imperial' ? `${Math.round(c * 9 / 5 + 32)}°F` : `${Math.round(c)}°C`;
    el.innerHTML = rows.map(r => {
      const open = S.files.find(f => f.sharedId === r.id), d = ref ? (r.lap_ms - ref) / 1000 : null;
      const when = r.started_at || r.session.started_at;
      return `<button class="sh-row${open ? ' open' : ''}" data-id="${r.id}" title="${open ? 'Already open' : 'Compare with this lap'}">
        <span class="mono"><b>${lapTime(r.lap_ms)}</b>${d != null ? ` <span class="muted">${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(3)}</span>` : ''}</span>
        <span>${esc(r.driver)}${r.mine ? ' <span class="tag">YOU</span>' : ''}</span>
        <span class="muted">${esc(carName(r.session) || 'Unknown car')}</span>
        <span class="muted">${esc(r.session.track_config || '')}</span>
        <span class="muted">${when ? new Date(when).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''}</span>
        <span class="muted">${temp(r.session.air_temp_c)}</span></button>`;
    }).join('') || '<p class="muted small">No shared laps match the filter.</p>';
    el.querySelectorAll('.sh-row').forEach(b => b.onclick = () => compareShared(sharedRows.find(r => r.id === b.dataset.id)));
  }

  async function compareShared(row) {
    let f = S.files.find(x => x.sharedId === row.id);
    try {
      if (!f) {
        $('#sharedStatus').textContent = 'Downloading the lap…';
        const buf = await Cloud.openShared(row);
        f = LapFile.decode(buf, {
          name: `${row.driver} · ${lapTime(row.lap_ms)}`,
          meta: { track: row.session.track || '', vehicle: carName(row.session) || 'Unknown car', driver: row.driver },
          date: new Date(row.started_at || row.session.started_at || Date.now()), lapNo: row.lap_no,
        });
        Object.assign(f, { sharedId: row.id, ownerId: row.owner, sharedInfo: { config: row.session.track_config, temp: row.session.air_temp_c, mine: row.mine } });
        applyStd(f);
        S.files.push(f);
      }
      if (!S.sel.some(s => s.file === f)) addSel(f, f.best);
      $('#sharedModal').hidden = true;
      S.view = null;
      S.tab = 'analysis';
      renderAll();
    } catch (e) {
      console.error(e);
      $('#sharedStatus').textContent = 'Couldn\'t open the lap: ' + e.message;
    }
  }

  function initSharing() {
    $('#sharedBtn').onclick = openSharedList;
    $('#sharedClose').onclick = () => { $('#sharedModal').hidden = true; };
    $('#sharedFilter').oninput = renderSharedList;
    $('#shareGo').onclick = confirmShareDialog;
    $('#shareCancel').onclick = () => { $('#shareModal').hidden = true; pendingShare = null; };
    $('#shareName').onkeydown = e => { if (e.key === 'Enter') confirmShareDialog(); };
    for (const id of ['sharedModal', 'shareModal']) $('#' + id).onclick = e => { if (e.target.id === id) { e.target.hidden = true; pendingShare = null; } };
    window.addEventListener('keydown', e => { if (e.key === 'Escape') { $('#sharedModal').hidden = true; $('#shareModal').hidden = true; pendingShare = null; } });
  }

  /* ---------- misc ---------- */
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  let toastTimer = 0;
  function toast(msg, kind) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false; t.classList.toggle('info', kind === 'info');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 6000);
  }

  // Drag handle under the Track / G-G / At cursor row: sets the height of that row (of each row, when the cards wrap).
  function initTopSplit() {
    const row = $('.top-row'), bar = $('#topSplit');
    const MIN = 160, max = () => Math.max(MIN, Math.round(innerHeight * 0.85));
    const setH = h => {
      if (h == null) row.style.removeProperty('--top-h');
      else row.style.setProperty('--top-h', Math.round(Math.min(max(), Math.max(MIN, h))) + 'px');
    };
    const cardH = () => $('.map-card').getBoundingClientRect().height;
    // the cards wrap onto 2–3 rows on narrow screens, and each row grows with the drag
    const rows = () => new Set([...row.children].map(c => c.offsetTop)).size || 1;
    setH(store.get('topH', null));
    let drag = null;
    bar.addEventListener('pointerdown', e => {
      if (e.button) return;
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, h: cardH(), rows: rows() };
      bar.classList.add('dragging'); document.body.classList.add('row-resizing');
    });
    bar.addEventListener('pointermove', e => { if (drag) setH(drag.h + (e.clientY - drag.y) / drag.rows); });
    const end = () => {
      if (!drag) return;
      drag = null;
      bar.classList.remove('dragging'); document.body.classList.remove('row-resizing');
      store.set('topH', Math.round(cardH()));
    };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
    bar.addEventListener('dblclick', () => { setH(null); store.set('topH', null); });
    bar.addEventListener('keydown', e => {
      const d = { ArrowUp: -20, ArrowDown: 20 }[e.key];
      if (!d) return;
      e.preventDefault();
      setH(cardH() + d * (e.shiftKey ? 3 : 1));
      store.set('topH', Math.round(cardH()));
    });
  }

  function applyTheme(t) {
    if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  }

  function init() {
    const theme = store.get('theme', null) || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    applyTheme(theme);
    $('#themeBtn').onclick = () => {
      const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      applyTheme(t); store.set('theme', t); schedule();
    };
    if (SoloUSB.supported()) $('#usbBtn').hidden = false;
    $('#usbBtn').onclick = openLogger;
    $('#usbGo').onclick = downloadLogger;
    $('#usbSave').onclick = saveLoggerDat;
    $('#usbClose').onclick = closeLogger;
    $('#usbCopy').onclick = async () => {
      try { await navigator.clipboard.writeText($('#usbDiag').textContent); $('#usbCopy').textContent = 'Copied'; }
      catch { const r = document.createRange(); r.selectNodeContents($('#usbDiag')); getSelection().removeAllRanges(); getSelection().addRange(r); }
      setTimeout(() => ($('#usbCopy').textContent = 'Copy details'), 2000);
    };
    const pick = () => $('#fileInput').click();
    $('#openBtn').onclick = pick; $('#openBtn2').onclick = pick;
    $('#fileInput').onchange = e => { openFiles([...e.target.files]); e.target.value = ''; };
    document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { S.tab = b.dataset.tab; renderAll(); });
    document.querySelectorAll('#xmode button').forEach(b => b.onclick = () => { S.xMode = b.dataset.v; store.set('xMode', S.xMode); S.view = null; S.cursor = null; renderAll(); });
    document.querySelectorAll('#units button').forEach(b => b.onclick = () => { S.units = b.dataset.v; store.set('units', S.units); renderAll(); });
    $('#resetZoom').onclick = () => { S.view = null; schedule(); };
    $('#addPane').onclick = () => { const f = S.sel[0]?.file; S.panes.push({ chs: [f?.speedCh?.name || f?.channels[0].name] }); savePanes(); renderAll(); };

    let depth = 0;
    window.addEventListener('dragenter', e => { e.preventDefault(); depth++; $('#dragOverlay').hidden = false; });
    window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('#dragOverlay').hidden = true; } });
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => { e.preventDefault(); depth = 0; $('#dragOverlay').hidden = true; openFiles([...e.dataTransfer.files]); });

    // Track card. Listen on the box: with the satellite on, the canvas lets the mouse through to the map.
    const box = $('#mapBox');
    box.addEventListener('mousemove', e => {
      if (!mapGeom || !S.traces[0]) return;
      const r = box.getBoundingClientRect(), i = mapGeom.nearest(e.clientX - r.left, e.clientY - r.top);
      if (i >= 0) { S.cursor = S.traces[0].xs[i]; schedule(); }
    });
    // like the charts: plain wheel scrolls the page, Ctrl/⌘+wheel (or a pinch) zooms the map
    box.addEventListener('wheel', e => {
      if (!satActive() || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const m = sat.map, dz = -e.deltaY * (e.deltaMode ? 0.08 : 0.004);
      m.setZoomAround(m.mouseEventToContainerPoint(e), Math.max(m.getMinZoom(), Math.min(m.getMaxZoom(), m.getZoom() + dz)), { animate: false });
    }, { passive: false });
    let pinch = null;   // Safari's trackpad pinch
    box.addEventListener('gesturestart', e => { if (!satActive()) return; e.preventDefault(); pinch = { z: sat.map.getZoom(), at: sat.map.mouseEventToContainerPoint(e) }; });
    box.addEventListener('gesturechange', e => {
      if (!pinch || !satActive()) return;
      e.preventDefault();
      sat.map.setZoomAround(pinch.at, pinch.z + Math.log2(e.scale || 1), { animate: false });
    });
    box.addEventListener('gestureend', () => { pinch = null; });
    box.addEventListener('dblclick', () => { if (satActive()) { sat.viewKey = ''; schedule(); } });   // fit again
    $('#pedalBtn').onclick = () => { S.showPedals = !S.showPedals; store.set('pedals', S.showPedals); renderPedalBtn(); schedule(); };
    document.querySelectorAll('#mapMode button').forEach(b => b.onclick = () => {
      S.trackSat = b.dataset.v === 'sat'; store.set('trackSat', S.trackSat);
      renderTrackSat(); schedule();
    });
    initTopSplit();
    initCloud();
    // redraw whenever any canvas container changes size, not just the main column
    const ro = new ResizeObserver(schedule);
    ro.observe($('.main'));
    document.querySelectorAll('.canvas-box').forEach(el => ro.observe(el));
    ro.observe($('#panes'));
    window.addEventListener('keydown', e => {
      if (e.target.tagName === 'SELECT' || S.cursor == null || !S.traces[0]) return;
      const step = (S.xMode === 'time' ? 0.1 : 5) * (e.shiftKey ? 10 : 1);
      if (e.key === 'ArrowRight') { S.cursor += step; schedule(); }
      if (e.key === 'ArrowLeft') { S.cursor -= step; schedule(); }
    });
    renderAll();
    renderSamples($('#sampleGrid')); renderSamples($('#sampleGrid2'));
    $('#sampleBtn').onclick = () => { $('#sampleModal').hidden = false; };
    $('#sampleClose').onclick = () => { $('#sampleModal').hidden = true; };
    $('#sampleModal').onclick = e => { if (e.target.id === 'sampleModal') e.target.hidden = true; };
    window.addEventListener('keydown', e => { if (e.key === 'Escape') $('#sampleModal').hidden = true; });
    const want = new URLSearchParams(location.search).get('sample');
    if (want) openSample(want.toLowerCase());
  }

  init();
  return { loadBuffer, state: S };
})();
