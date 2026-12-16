'use strict';
/*
 * Optional cloud storage ("My sessions") on Supabase: sign in with Google, save log files, list and open them again.
 * Files are gzipped into the private "logs" bucket under <user id>/<file id>/<part>.gz and indexed by the files,
 * sessions and laps tables (supabase/schema.sql). Stays off unless js/cloud-config.js names a project.
 */
const Cloud = (() => {
  const cfg = window.LAPLINE_CLOUD || {};
  const enabled = !!(cfg.url && cfg.key) && /^https?:$/.test(location.protocol);
  const LIB = cfg.lib || 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';   // cfg.lib: a stand-in, for tests
  let sb = null, user = null, ready = null;
  const listeners = new Set();

  function init() {
    if (!enabled) return Promise.resolve(null);
    ready = ready || import(LIB).then(async m => {
      sb = m.createClient(cfg.url, cfg.key, { auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true } });
      // Supabase advises against calling it from inside this callback, so tell the app on the next turn.
      sb.auth.onAuthStateChange((_event, session) => {
        const u = session?.user || null;
        if (u?.id === user?.id) return;
        user = u;
        setTimeout(() => listeners.forEach(f => f(user)));
      });
      const { data } = await sb.auth.getSession();
      user = data.session?.user || null;
      // drop the sign-in code (or error) Google sent back from the address bar
      const q = new URLSearchParams(location.search);
      if (['code', 'error', 'error_description'].some(k => q.has(k))) {
        ['code', 'error', 'error_code', 'error_description', 'state'].forEach(k => q.delete(k));
        history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
      }
      return sb;
    }).catch(e => { ready = null; console.error(e); throw new Error('couldn\'t load the sign-in library (offline?)'); });
    return ready;
  }

  async function signIn() {
    await init();
    const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } });
    if (error) throw error;
  }
  async function signOut() { await init(); await sb.auth.signOut(); }

  const check = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
  const gzip = buf => new Response(new Blob([buf]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const gunzip = blob => new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  async function sha256(bufs) {
    const all = new Uint8Array(bufs.reduce((n, b) => n + b.byteLength, 0));
    let o = 0;
    for (const b of bufs) { all.set(new Uint8Array(b), o); o += b.byteLength; }
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', all))].map(x => x.toString(16).padStart(2, '0')).join('');
  }

  // The signed-in user's saved files, newest first, each with its sessions.
  async function listFiles() {
    await init();
    return check(await sb.from('files')
      .select('id, name, format, sha256, bytes, parts, created_at, sessions(id, session_no, started_at, track, track_config, car_year, car_make, car_model, air_temp_c, lap_count, best_lap_ms)')
      .order('created_at', { ascending: false }));
  }

  /*
   * Save a log: parts [{ name, buf, store? }] in load order (store: smaller bytes to upload in place of buf), plus its
   * sessions [{ session_no, ...metadata, laps: [...] }]. A file this user already saved (same bytes) isn't stored twice.
   */
  async function saveFile({ name, format, parts, sessions }, progress = () => {}) {
    await init();
    const sha = await sha256(parts.map(p => p.buf));
    const dup = check(await sb.from('files').select('id').eq('sha256', sha).maybeSingle());
    if (dup) return { id: dup.id, existed: true };
    const id = crypto.randomUUID(), uploaded = [];
    try {
      const stored = [];
      for (let k = 0; k < parts.length; k++) {
        progress(`Uploading ${parts[k].name}…`);
        const path = `${user.id}/${id}/${k}.gz`;
        check(await sb.storage.from('logs').upload(path, await gzip(parts[k].store || parts[k].buf), { contentType: 'application/gzip' }));
        uploaded.push(path);
        stored.push({ name: parts[k].name, path, bytes: parts[k].buf.byteLength });
      }
      progress('Saving sessions…');
      check(await sb.from('files').insert({ id, name, format, sha256: sha, bytes: stored.reduce((n, p) => n + p.bytes, 0), parts: stored }));
      const rows = sessions.map(({ laps, ...s }) => ({ ...s, id: crypto.randomUUID(), file_id: id }));
      if (rows.length) check(await sb.from('sessions').insert(rows));
      const laps = sessions.flatMap((s, k) => s.laps.map(l => ({ ...l, session_id: rows[k].id })));
      if (laps.length) check(await sb.from('laps').insert(laps));
      return { id, existed: false };
    } catch (e) {
      await sb.from('files').delete().eq('id', id);                          // sessions and laps go with it
      if (uploaded.length) await sb.storage.from('logs').remove(uploaded);
      throw /quota|row-level security/i.test(e.message) && uploaded.length < parts.length
        ? new Error('your cloud storage is full (100 MB per account); delete some saved files first') : e;
    }
  }

  // Change the metadata of a saved file's sessions (same fields for all of them).
  async function updateSessions(fileId, fields) {
    await init();
    check(await sb.from('sessions').update(fields).eq('file_id', fileId));
  }

  // A saved file's parts as [{ name, buf }], in load order.
  async function openFile(row, progress = () => {}) {
    await init();
    const out = [];
    for (const p of row.parts) {
      progress(`Downloading ${p.name}…`);
      out.push({ name: p.name, buf: await gunzip(check(await sb.storage.from('logs').download(p.path))) });
    }
    return out;
  }

  async function deleteFile(row) {
    await init();
    // shared copies of its laps first: deleting the file deletes the lap rows that point at them
    const shared = check(await sb.from('laps').select('data_path, sessions!inner(file_id)')
      .eq('sessions.file_id', row.id).eq('owner', user.id).not('data_path', 'is', null));
    if (shared.length) check(await sb.storage.from('shared-laps').remove(shared.map(l => l.data_path)));
    check(await sb.storage.from('logs').remove(row.parts.map(p => p.path)));
    check(await sb.from('files').delete().eq('id', row.id));
  }

  /* ---------- shared laps ---------- */

  // The name shown on your shared laps, or null before you first share one.
  async function profile() {
    await init();
    return check(await sb.from('profiles').select('display_name').eq('id', user.id).maybeSingle())?.display_name || null;
  }
  async function setProfile(name) {
    await init();
    check(await sb.from('profiles').upsert({ id: user.id, display_name: name, updated_at: new Date().toISOString() }));
  }

  // The lap rows of one of your saved files: [{ id, lap_index, kind, shared, data_path, sessions: { session_no } }].
  async function lapsOf(fileId) {
    await init();
    return check(await sb.from('laps').select('id, lap_index, kind, shared, data_path, sessions!inner(session_no, file_id)')
      .eq('sessions.file_id', fileId).eq('owner', user.id));
  }

  // Publish a compact copy of one lap (LapFile.encode) and mark it shared.
  async function shareLap(lapId, buf) {
    await init();
    const path = `${user.id}/${lapId}.lap.gz`;
    await sb.storage.from('shared-laps').remove([path]);   // a copy left over from an earlier share
    check(await sb.storage.from('shared-laps').upload(path, await gzip(buf), { contentType: 'application/gzip' }));
    try {
      check(await sb.from('laps').update({ shared: true, shared_at: new Date().toISOString(), data_path: path }).eq('id', lapId));
    } catch (e) { await sb.storage.from('shared-laps').remove([path]); throw e; }
    return path;
  }
  async function unshareLap(lapId, path) {
    await init();
    check(await sb.from('laps').update({ shared: false, shared_at: null, data_path: null }).eq('id', lapId));
    if (path) await sb.storage.from('shared-laps').remove([path]);
  }

  /*
   * Shared laps (anyone's, yours included) recorded near a place (within ~3 km) or at a track of that name, fastest first.
   * Each row: { id, owner, lap_no, lap_ms, started_at, data_path, session: {...}, driver }.
   */
  async function findShared({ lat, lon, track }) {
    await init();
    const near = isFinite(lat) && isFinite(lon)
      ? `and(lat.gte.${(lat - 0.03).toFixed(4)},lat.lte.${(lat + 0.03).toFixed(4)},lon.gte.${(lon - 0.04).toFixed(4)},lon.lte.${(lon + 0.04).toFixed(4)})` : '';
    const name = (track || '').replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().replace(/\s+/g, '*');
    const where = [near, name ? `track.ilike.*${name}*` : ''].filter(Boolean).join(',');
    if (!where) return [];
    const rows = check(await sb.from('laps')
      .select('id, owner, lap_no, lap_ms, started_at, data_path, sessions!inner(track, track_config, car_year, car_make, car_model, air_temp_c, started_at)')
      .eq('shared', true).or(where, { referencedTable: 'sessions' }).order('lap_ms').limit(300));
    const owners = [...new Set(rows.map(r => r.owner))];
    const names = owners.length ? check(await sb.from('profiles').select('id, display_name').in('id', owners)) : [];
    const byId = new Map(names.map(p => [p.id, p.display_name]));
    return rows.map(({ sessions: session, ...r }) => ({ ...r, session, driver: byId.get(r.owner) || 'A driver', mine: r.owner === user.id }));
  }
  async function openShared(row) {
    await init();
    return gunzip(check(await sb.storage.from('shared-laps').download(row.data_path)));
  }

  /*
   * Outside air temperature (°C) at a place and time, from Open-Meteo's historical weather (free for non-commercial
   * use; credit it where shown). Their archive lags ~5 days, so recent dates come from the forecast service's past data.
   */
  async function airTemp(lat, lon, date) {
    if (!isFinite(lat) || !isFinite(lon) || !date) return null;
    const day = date.toISOString().slice(0, 10);
    const recent = Date.now() - date.getTime() < 10 * 86400000;
    const host = recent ? 'https://api.open-meteo.com/v1/forecast' : 'https://archive-api.open-meteo.com/v1/archive';
    try {
      const r = await fetch(`${host}?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&start_date=${day}&end_date=${day}&hourly=temperature_2m&timezone=GMT`);
      if (!r.ok) return null;
      const { hourly } = await r.json();
      const h = date.getUTCHours() + date.getUTCMinutes() / 60, k = Math.min(22, Math.floor(h));
      const a = hourly?.temperature_2m?.[k], b = hourly?.temperature_2m?.[k + 1];
      if (a == null) return null;
      return b == null ? a : a + (b - a) * (h - k);
    } catch { return null; }
  }

  return {
    enabled, init, signIn, signOut, listFiles, saveFile, updateSessions, openFile, deleteFile, airTemp, sha256,
    profile, setProfile, lapsOf, shareLap, unshareLap, findShared, openShared,
    get user() { return user; },
    onUser(f) { listeners.add(f); },
  };
})();
