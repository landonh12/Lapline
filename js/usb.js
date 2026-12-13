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

  const supported = () => !!(navigator.usb && navigator.usb.requestDevice);

  class Solo {
    constructor(device) { this.dev = device; this.addr = null; }

    async open() {
      await this.dev.open();
      if (!this.dev.configuration) await this.dev.selectConfiguration(1);
      await this.dev.claimInterface(0);
    }

    async out(request, index, bytes, recipient = 'endpoint') {
      const r = await this.dev.controlTransferOut({ requestType: 'vendor', recipient, request, value: 0, index }, new Uint8Array(bytes));
      if (r.status !== 'ok') throw new Error(`Logger refused request 0x${request.toString(16)} (${r.status})`);
    }
    // 0x0D / 0x0E go to wIndex 0 in RaceStudio2; WebUSB may not allow that exact form, so use the variant
    // that worked for the info request.
    cmd(request, bytes) { return this.out(request, this.addr.index, bytes, this.addr.recipient); }
    expect(len) { return this.out(0x0c, 0x0471, [0, 0, 0, len & 0xff, len >> 8, 1]); }
    async read(len) {
      const r = await this.dev.transferIn(BULK_IN, len);
      if (r.status !== 'ok') throw new Error(`USB read failed (${r.status})`);
      return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    }

    async info() {
      const attempts = this.addr ? [this.addr] : [
        { recipient: 'endpoint', index: 0 }, { recipient: 'device', index: 0 }, { recipient: 'endpoint', index: 0x02 },
      ];
      let lastErr = null;
      for (const a of attempts) {
        try {
          this.addr = a;
          await this.cmd(0x0e, [7, 0, 0, 0, 0, 0]);
          await this.expect(128);
          const b = await Promise.race([this.read(128), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))]);
          if (b.length === 128) return b;
        } catch (e) { lastErr = e; }
      }
      this.addr = null;
      throw new Error('The logger did not answer the info request' + (lastErr ? ` (${lastErr.message})` : ''));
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

    async finish() {
      try { await this.info(); await this.out(0x0f, 0x0471, [0x0f, 0, 0, 0, 0, 0]); } catch { /* best effort */ }
      try { await this.dev.releaseInterface(0); await this.dev.close(); } catch { /* already gone */ }
    }
  }

  async function connect() {
    if (!supported()) throw new Error('Downloading from the logger needs Chrome or Edge (WebUSB).');
    let dev;
    try { dev = await navigator.usb.requestDevice({ filters: [FILTER] }); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
    const solo = new Solo(dev);
    try { await solo.open(); }
    catch (e) {
      throw new Error(/Windows/i.test(navigator.userAgent)
        ? 'Windows will not let the browser open the logger while AiM\'s USB driver owns it. Use RaceStudio2 here, or Chrome on a Mac.'
        : `Could not open the logger (${e.message}). Close RaceStudio or any other app using it and try again.`);
    }
    return solo;
  }

  // Read the chosen sessions and assemble a RaceStudio2-style .dat: config, info block, session data.
  async function download(solo, cfg, info, chosen, progress) {
    const sectors = new Map();
    let total = 0, done = 0;
    for (const s of chosen) total += Math.ceil((s.bytes + (s.start & 0xffff)) / 0x10000);
    const parts = [];
    for (const s of chosen) {
      const buf = new Uint8Array(s.bytes);
      for (let off = 0; off < s.bytes;) {
        const a = (s.start + off) % FLASH, sec = a >> 16, o = a & 0xffff;
        if (!sectors.has(sec)) { sectors.set(sec, await solo.sector(sec)); progress && progress(++done / total); }
        const data = sectors.get(sec), n = Math.min(0x10000 - o, s.bytes - off);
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
