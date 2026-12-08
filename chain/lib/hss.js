// Wardlatch HSS / LMS signer (RFC 8554, SHA-256, n = m = 32). Works in Node and in the browser.
// The vault key is two levels of LMS_SHA256_M32_H10 with LMOTS_SHA256_N32_W4: 2^20 owner commands.
//
// Usage (Node):  const hss = require('./hss'); const key = hss.fromSeed(seed32, id16);
// Usage (browser): <script src="hss.js"></script> then window.WardHSS (needs a sync sha256: pass one in
//                  with WardHSS.setSha256(fn) or let it use the built-in pure-JS SHA-256).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WardHSS = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- SHA-256 (pure JS, sync). Node uses crypto when available. ----------
  let sha256 = null;
  try {
    // eslint-disable-next-line no-undef
    const c = typeof require === 'function' ? require('crypto') : null;
    if (c && c.createHash) sha256 = (b) => new Uint8Array(c.createHash('sha256').update(b).digest());
  } catch (_) { /* browser */ }
  if (!sha256) sha256 = jsSha256;

  function jsSha256(msg) {
    const K = jsSha256.K || (jsSha256.K = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
      0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
      0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]));
    const W = jsSha256.W || (jsSha256.W = new Uint32Array(64));
    const len = msg.length;
    const total = ((len + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(msg);
    buf[len] = 0x80;
    const bits = len * 8;
    buf[total - 4] = bits >>> 24; buf[total - 3] = bits >>> 16; buf[total - 2] = bits >>> 8; buf[total - 1] = bits;
    buf[total - 5] = Math.floor(bits / 0x100000000);
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    for (let off = 0; off < total; off += 64) {
      for (let t = 0; t < 16; t++) {
        const o = off + t * 4;
        W[t] = (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
      }
      for (let t = 16; t < 64; t++) {
        const a = W[t - 15], b = W[t - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[t] + W[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const mj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + mj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    const out = new Uint8Array(32);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => { out[i * 4] = v >>> 24; out[i * 4 + 1] = v >>> 16; out[i * 4 + 2] = v >>> 8; out[i * 4 + 3] = v; });
    return out;
  }

  // ---------- helpers ----------
  const u32 = (v) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
  const u16 = (v) => new Uint8Array([(v >>> 8) & 255, v & 255]);
  function cat(...parts) {
    let n = 0; for (const p of parts) n += p.length;
    const o = new Uint8Array(n); let k = 0;
    for (const p of parts) { o.set(p, k); k += p.length; }
    return o;
  }
  const hex = (b) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  function fromHex(h) {
    h = h.replace(/^0x/, '');
    const o = new Uint8Array(h.length / 2);
    for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(i * 2, 2), 16);
    return o;
  }
  const readU32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

  const D_PBLC = 0x8080, D_MESG = 0x8181, D_LEAF = 0x8282, D_INTR = 0x8383;
  const OTS = { 1: { w: 1, p: 265, ls: 7 }, 2: { w: 2, p: 133, ls: 6 }, 3: { w: 4, p: 67, ls: 4 }, 4: { w: 8, p: 34, ls: 0 } };
  const LMS_H = { 5: 5, 6: 10, 7: 15, 8: 20, 9: 25 };

  function coef(S, i, w) {
    const bitPos = i * w;
    const byte = S[bitPos >> 3];
    const shift = 8 - (bitPos & 7) - w;
    return (byte >> shift) & ((1 << w) - 1);
  }
  function cksm(Q, otsType) {
    const { w, ls } = OTS[otsType];
    const mask = (1 << w) - 1;
    let sum = 0;
    for (let i = 0; i < (256 / w); i++) sum += mask - coef(Q, i, w);
    return (sum << ls) & 0xffff;
  }

  // ---------- one LMS tree ----------
  class LmsTree {
    constructor(lmsType, otsType, I, seed) {
      this.lmsType = lmsType; this.otsType = otsType; this.I = I; this.seed = seed;
      this.h = LMS_H[lmsType];
      this.nodes = null; // 1-indexed heap, lazy
    }
    x(q, i) { return sha256(cat(this.I, u32(q), u16(i), new Uint8Array([0xff]), this.seed)); }
    otsPub(q) {
      const { w, p } = OTS[this.otsType];
      const mask = (1 << w) - 1;
      const zs = [];
      const buf = new Uint8Array(55);
      buf.set(this.I, 0); buf.set(u32(q), 16);
      for (let i = 0; i < p; i++) {
        let tmp = this.x(q, i);
        buf[20] = (i >> 8) & 255; buf[21] = i & 255;
        for (let j = 0; j < mask; j++) { buf[22] = j; buf.set(tmp, 23); tmp = sha256(buf); }
        zs.push(tmp);
      }
      return sha256(cat(this.I, u32(q), u16(D_PBLC), ...zs));
    }
    build(onProgress) {
      if (this.nodes) return;
      const n = 1 << this.h;
      const nodes = new Array(2 * n);
      for (let q = 0; q < n; q++) {
        nodes[n + q] = sha256(cat(this.I, u32(n + q), u16(D_LEAF), this.otsPub(q)));
        if (onProgress && (q & 31) === 31) onProgress((q + 1) / n);
      }
      for (let r = n - 1; r >= 1; r--) nodes[r] = sha256(cat(this.I, u32(r), u16(D_INTR), nodes[2 * r], nodes[2 * r + 1]));
      this.nodes = nodes;
    }
    get root() { this.build(); return this.nodes[1]; }
    get pub() { return cat(u32(this.lmsType), u32(this.otsType), this.I, this.root); }
    sign(q, message) {
      this.build();
      const { w, p } = OTS[this.otsType];
      // C is derived from the seed and the message (it only needs to be unpredictable)
      const C = sha256(cat(this.I, u32(q), u16(0xfffc), new Uint8Array([0xff]), this.seed, sha256(message)));
      const Q = sha256(cat(this.I, u32(q), u16(D_MESG), C, message));
      const Qc = cat(Q, u16(cksm(Q, this.otsType)));
      const ys = [];
      const buf = new Uint8Array(55);
      buf.set(this.I, 0); buf.set(u32(q), 16);
      for (let i = 0; i < p; i++) {
        const a = coef(Qc, i, w);
        let tmp = this.x(q, i);
        buf[20] = (i >> 8) & 255; buf[21] = i & 255;
        for (let j = 0; j < a; j++) { buf[22] = j; buf.set(tmp, 23); tmp = sha256(buf); }
        ys.push(tmp);
      }
      const path = [];
      let node = (1 << this.h) + q;
      for (let i = 0; i < this.h; i++) { path.push(this.nodes[node ^ 1]); node >>= 1; }
      return cat(u32(q), u32(this.otsType), C, ...ys, u32(this.lmsType), ...path);
    }
  }

  // ---------- two-level HSS key ----------
  const CHILD_SEED = 0xfffd, CHILD_ID = 0xfffe;
  class HssKey {
    /// seed: 32 bytes, I: 16 bytes
    constructor(seed, I, opts = {}) {
      this.lmsType = opts.lmsType || 6;
      this.otsType = opts.otsType || 3;
      this.top = new LmsTree(this.lmsType, this.otsType, I, seed);
      this.children = new Map();
    }
    child(q0) {
      if (!this.children.has(q0)) {
        const t = this.top;
        const seed = sha256(cat(t.I, u32(q0), u16(CHILD_SEED), new Uint8Array([0xff]), t.seed));
        const id = sha256(cat(t.I, u32(q0), u16(CHILD_ID), new Uint8Array([0xff]), t.seed)).slice(0, 16);
        this.children.clear(); // keep memory small: one child tree at a time
        this.children.set(q0, new LmsTree(this.lmsType, this.otsType, id, seed));
      }
      return this.children.get(q0);
    }
    get id() { return this.top.I; }
    get root() { return this.top.root; }
    get h() { return LMS_H[this.lmsType]; }
    get capacity() { return 2 ** (2 * this.h); }
    /// HSS public key bytes (levels || LMS pub)
    get publicKey() { return cat(u32(2), this.top.pub); }
    build(onProgress) { this.top.build(onProgress); }
    /// Sign `message` (Uint8Array) with global index `index`.
    sign(index, message, onProgress) {
      const h = this.h;
      if (index < 0 || index >= this.capacity) throw new Error('index out of range');
      const q0 = Math.floor(index / (1 << h));
      const q1 = index % (1 << h);
      this.top.build(onProgress);
      const ch = this.child(q0);
      ch.build(onProgress);
      const childPub = ch.pub;
      const s0 = this.top.sign(q0, childPub);
      const s1 = ch.sign(q1, message);
      return cat(u32(1), s0, childPub, s1);
    }
  }

  // ---------- reference verifier (used by tests and the app to self-check) ----------
  function lmsSigLen(lmsType, otsType) { return 4 + (4 + 32 + 32 * OTS[otsType].p) + 4 + 32 * LMS_H[lmsType]; }
  function verifyLms(I, root, lmsType, otsType, message, sig) {
    const h = LMS_H[lmsType]; const ots = OTS[otsType];
    if (!h || !ots || sig.length !== lmsSigLen(lmsType, otsType)) return [false, 0];
    const q = readU32(sig, 0);
    if (q >= (1 << h) || readU32(sig, 4) !== otsType) return [false, 0];
    const C = sig.slice(8, 40);
    const Q = sha256(cat(I, u32(q), u16(D_MESG), C, message));
    const Qc = cat(Q, u16(cksm(Q, otsType)));
    const zs = [];
    const mask = (1 << ots.w) - 1;
    for (let i = 0; i < ots.p; i++) {
      const a = coef(Qc, i, ots.w);
      let tmp = sig.slice(40 + 32 * i, 72 + 32 * i);
      for (let j = a; j < mask; j++) tmp = sha256(cat(I, u32(q), u16(i), new Uint8Array([j]), tmp));
      zs.push(tmp);
    }
    const kc = sha256(cat(I, u32(q), u16(D_PBLC), ...zs));
    const otsLen = 4 + 32 + 32 * ots.p;
    if (readU32(sig, 4 + otsLen) !== lmsType) return [false, 0];
    let node = (1 << h) + q;
    let tmp = sha256(cat(I, u32(node), u16(D_LEAF), kc));
    let off = 4 + otsLen + 4;
    for (let i = 0; i < h; i++) {
      const sib = sig.slice(off + 32 * i, off + 32 * i + 32);
      tmp = node & 1 ? sha256(cat(I, u32(node >> 1), u16(D_INTR), sib, tmp)) : sha256(cat(I, u32(node >> 1), u16(D_INTR), tmp, sib));
      node >>= 1;
    }
    return [hex(tmp) === hex(root), q];
  }
  function verifyHss(pub, message, sig) {
    const levels = readU32(pub, 0);
    let lmsType = readU32(pub, 4), otsType = readU32(pub, 8);
    let I = pub.slice(12, 28), root = pub.slice(28, 60);
    const nspk = readU32(sig, 0);
    if (nspk + 1 !== levels) return [false, 0];
    let off = 4, index = 0;
    for (let i = 0; i < nspk; i++) {
      const len = lmsSigLen(lmsType, otsType);
      const s = sig.slice(off, off + len); off += len;
      const p = sig.slice(off, off + 56); off += 56;
      const [ok, q] = verifyLms(I, root, lmsType, otsType, p, s);
      if (!ok) return [false, 0];
      index = index * (1 << LMS_H[lmsType]) + q;
      lmsType = readU32(p, 0); otsType = readU32(p, 4); I = p.slice(8, 24); root = p.slice(24, 56);
    }
    const [ok, q] = verifyLms(I, root, lmsType, otsType, message, sig.slice(off));
    if (!ok || off + lmsSigLen(lmsType, otsType) !== sig.length) return [false, 0];
    return [true, index * (1 << LMS_H[lmsType]) + q];
  }

  /// Derive a vault key from a 24-word phrase (any normalized string). Phrase never leaves the caller.
  function fromPhrase(phrase, opts) {
    const norm = new TextEncoder().encode(phrase.trim().toLowerCase().split(/\s+/).join(' '));
    const seed = sha256(cat(new TextEncoder().encode('wardlatch/pq/seed/v1'), norm));
    const I = sha256(cat(new TextEncoder().encode('wardlatch/pq/id/v1'), norm)).slice(0, 16);
    return new HssKey(seed, I, opts);
  }
  function fromSeed(seed, I, opts) { return new HssKey(seed, I, opts); }

  return {
    LmsTree, HssKey, fromPhrase, fromSeed, verifyHss, verifyLms, lmsSigLen,
    hex, fromHex, cat, u32,
    setSha256(fn) { sha256 = fn; },
    get sha256() { return sha256; },
    jsSha256,
  };
});
