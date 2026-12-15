'use strict';
/*
 * Download sessions straight from an AiM Solo / Solo DL over WebUSB (Chrome / Edge). Every request is a read,
 * replayed from a RaceStudio2 download; nothing is erased or written. Protocol notes are in FORMAT.md.
 * The result is assembled into the same layout as RaceStudio2's .dat and opened with DAT.parse.
 */
const SoloUSB = (() => {
  const FILTER = { vendorId: 0x11cc, productId: 0x0101 };
  const BULK_IN = 2;               // endpoint 0x82
  const FLASH = 0x1000000;         // 16 MiB circular flash
  const ADDR_OFFSET = 0x30000;     // session-table addresses are flash address + 0x30000
  // recipient/wIndex forms to try for the commands (0x0D/0x0E) and for "expect N bytes" (0x0C) / finish (0x0F)
  const CMD_FORMS = [
    { recipient: 'endpoint', index: 0x0000 }, { recipient: 'device', index: 0x0000 }, { recipient: 'interface', index: 0x0000 },
    { recipient: 'other', index: 0x0000 }, { recipient: 'endpoint', index: 0x0001 },
  ];
  const EXPECT_FORMS = [
    { recipient: 'endpoint', index: 0x0471 }, { recipient: 'device', index: 0x0471 }, { recipient: 'other', index: 0x0471 },
    { recipient: 'endpoint', index: 0x0401 }, { recipient: 'interface', index: 0x0400 },
  ];

  const supported = () => !!(navigator.usb && navigator.usb.requestDevice);

  class Solo {
    constructor(device) { this.dev = device; this.form = null; this.diag = []; this.sectors = new Map(); }

    async open() {
      await this.dev.open();
      if (!this.dev.configuration) await this.dev.selectConfiguration(1);
      await this.dev.claimInterface(0);
    }

    async out(request, setup, bytes) {
      const r = await this.dev.controlTransferOut(
        { requestType: 'vendor', recipient: setup.recipient, request, value: 0, index: setup.index }, new Uint8Array(bytes));
      if (r.status !== 'ok') throw new Error(`status ${r.status}`);
    }
    // RaceStudio2 sends these as vendor requests to "endpoint" recipients (wIndex 0 and 0x0471). Browsers and
    // operating systems check that recipient (Chrome rejects endpoint 0; macOS may reject the non-existent 0x71),
    // while the logger most likely ignores it, so use whichever form gets an answer to the info request.
    cmd(request, bytes) { return this.out(request, this.form.cmd, bytes); }
    expect(len) { return this.out(0x0c, this.form.expect, [0, 0, 0, len & 0xff, len >> 8, 1]); }
    async read(len, timeoutMs = 0) {
      const t = this.dev.transferIn(BULK_IN, len).then(r => {
        if (r.status !== 'ok') throw new Error(`USB read failed (${r.status})`);
        return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      });
      if (!timeoutMs) return t;
      return Promise.race([t, new Promise((_, rej) => setTimeout(() => rej(new Error('no reply (timeout)')), timeoutMs))]);
    }
    // a read left waiting would swallow the next reply: close and reopen to cancel it
    async recover() {
      try { await this.dev.close(); } catch { /* ignore */ }
      await this.open();
    }
    log(line) { this.diag.push(line); }

    async info() {
      if (this.form) {
        await this.cmd(0x0e, [7, 0, 0, 0, 0, 0]); await this.expect(128);
        return this.read(128, 5000);
      }
      const fmt = f => `${f.recipient}@0x${f.index.toString(16).padStart(4, '0')}`;
      for (const cmd of CMD_FORMS) {
        let cmdOk = false;
        for (const expect of EXPECT_FORMS) {
          this.form = { cmd, expect };
          const tag = `info: 0x0E ${fmt(cmd)}, 0x0C ${fmt(expect)}`;
          try { await this.cmd(0x0e, [7, 0, 0, 0, 0, 0]); cmdOk = true; }
          catch (e) { this.log(`${tag}: 0x0E refused (${e.name}: ${e.message})`); break; }
          try { await this.expect(128); }
          catch (e) { this.log(`${tag}: 0x0C refused (${e.name}: ${e.message})`); continue; }
          try {
            const b = await this.read(128, 2500);
            this.log(`${tag}: reply ${b.length} bytes`);
            if (b.length === 128) return b;
          } catch (e) {
            this.log(`${tag}: ${e.message}`);
            try { await this.recover(); } catch (r) { this.log(`reopen failed (${r.message})`); throw r; }
          }
        }
        if (!cmdOk) continue;
      }
      this.form = null;
      throw new Error('The logger did not answer the info request');
    }

    async page(cmd9) { await this.cmd(0x0d, cmd9); await this.expect(256); return this.read(256); }

    async config(progress) {
      const cfg = new Uint8Array(0x8000);
      for (let p = 0; p < 128; p++) {
        cfg.set(await this.page([0x0d, 0, p, 0, 0, 0, 1, 2, 0]), p * 256);
        progress && progress(p / 128);
      }
      return cfg;
    }

    async sessions() {
      const list = [];
      for (let r = 0; r < 255; r++) {
        const b = await this.page([0x1d, 0x12, 0, r, 0, 0, 0, 0, 0]);
        const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const id = v.getUint16(0, true);
        if (id === 0xffff) break;
        const count = v.getUint32(8, true), st = v.getUint32(0x80, true), en = v.getUint32(0x84, true);
        if (st === 0xffffffff) break;
        const start = (st - ADDR_OFFSET + FLASH) % FLASH, end = (en - ADDR_OFFSET + FLASH) % FLASH;
        list.push({ record: r, id, count, start, end, bytes: (end - start + FLASH) % FLASH });
      }
      // the flash is circular: an older session whose range a newer one has written over is gone
      const inside = (a, s) => (a - s.start + FLASH) % FLASH < s.bytes;
      list.forEach((s, k) => {
        s.overwritten = list.slice(k + 1).some(t => inside(t.start, s) || inside(s.start, t));
      });
      return list;
    }

    async sector(s) { await this.cmd(0x0d, [0x1d, 0x14, 0, 0, 0, s, 0, 0, 0]); return this.read(0x10000); }
    // sectors are kept, so the ones read to preview the session list aren't read again by the download
    async cachedSector(s) {
      if (!this.sectors.has(s)) this.sectors.set(s, await this.sector(s));
      return this.sectors.get(s);
    }

    // the first `len` bytes of a session (at most its size); `len` up to one sector
    async head(s, len = 0x10000) {
      const n = Math.min(len, s.bytes), sec = s.start >> 16, o = s.start & 0xffff;
      const a = await this.cachedSector(sec);
      if (o + n <= 0x10000) return a.subarray(o, o + n);
      const b = await this.cachedSector((sec + 1) % (FLASH >> 16)), out = new Uint8Array(n);
      out.set(a.subarray(o), 0);
      out.set(b.subarray(0, n - (0x10000 - o)), 0x10000 - o);
      return out;
    }

    async finish() {
      if (this.form) { try { await this.info(); await this.out(0x0f, this.form.expect, [0x0f, 0, 0, 0, 0, 0]); } catch { /* best effort */ } }
      try { await this.dev.releaseInterface(0); await this.dev.close(); } catch { /* already gone */ }
    }
  }

  async function connect() {
    if (!supported()) throw new Error('Downloading from the logger needs Chrome or Edge (WebUSB).');
    let dev;
    try { dev = await navigator.usb.requestDevice({ filters: [FILTER] }); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
    const solo = new Solo(dev);
    solo.log(`browser: ${navigator.userAgent}`);
    solo.log(`device: ${dev.vendorId.toString(16)}:${dev.productId.toString(16)} "${dev.productName || ''}" usb ${dev.usbVersionMajor}.${dev.usbVersionMinor} class ${dev.deviceClass}`);
    try { await solo.open(); }
    catch (e) {
      solo.log(`open failed: ${e.name}: ${e.message}`);
      const err = new Error(/Windows/i.test(navigator.userAgent)
        ? 'Windows will not let the browser open the logger while AiM\'s USB driver owns it. Use RaceStudio2 here, or Chrome on a Mac.'
        : `Could not open the logger (${e.message}). Close RaceStudio or any other app using it and try again.`);
      err.diag = solo.diag;
      throw err;
    }
    try {
      const alt = dev.configuration.interfaces[0].alternate;
      solo.log(`interface 0: class ${alt.interfaceClass}, endpoints ${alt.endpoints.map(e => `${e.direction} ${e.endpointNumber} ${e.type} ${e.packetSize}`).join(', ')}`);
    } catch { /* informational only */ }
    return solo;
  }

  // Read the chosen sessions and assemble a RaceStudio2-style .dat: config, info block, session data.
  async function download(solo, cfg, info, chosen, progress) {
    const need = new Set();
    for (const s of chosen) {
      for (let off = 0; off < s.bytes; off += 0x10000 - ((s.start + off) & 0xffff)) {
        const sec = ((s.start + off) % FLASH) >> 16;
        if (!solo.sectors.has(sec)) need.add(sec);
      }
    }
    const total = need.size;
    let done = 0;
    const parts = [];
    for (const s of chosen) {
      const buf = new Uint8Array(s.bytes);
      for (let off = 0; off < s.bytes;) {
        const a = (s.start + off) % FLASH, sec = a >> 16, o = a & 0xffff;
        if (!solo.sectors.has(sec)) { await solo.cachedSector(sec); progress && progress(++done / total); }
        const data = solo.sectors.get(sec), n = Math.min(0x10000 - o, s.bytes - off);
        buf.set(data.subarray(o, o + n), off);
        off += n;
      }
      parts.push(buf);
    }
    const size = 0x10000 + parts.reduce((a, p) => a + p.length + 2, 0);
    const out = new Uint8Array(size);
    out.set(cfg, 0);
    out.set(info, 0x8000);
    let pos = 0x10000;
    parts.forEach((p, k) => {
      out.set(p, pos); pos += p.length;
      if (k < parts.length - 1) { out[pos++] = 0xd5; out[pos++] = 0xd2; }   // session boundary
    });
    return out.subarray(0, pos).slice().buffer;
  }

  return { supported, connect, download };
})();
