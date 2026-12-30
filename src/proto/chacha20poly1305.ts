// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

/**
 * Pure TypeScript RFC 8439 ChaCha20, Poly1305, and ChaCha20-Poly1305 AEAD.
 * Zero external dependencies and zero reliance on `crypto.subtle`, so it works
 * in plain `http://` LAN origins and `file://` contexts.
 *
 * Poly1305 uses 10 x 13-bit limbs in JS Number (exact within 53-bit integer
 * precision, max intermediate sum < 2^33) with zero per-block BigInt allocations.
 */

const CHACHA_CONST0 = 0x61707865;
const CHACHA_CONST1 = 0x3320646e;
const CHACHA_CONST2 = 0x79622d32;
const CHACHA_CONST3 = 0x6b206574;

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off] |
      (buf[off + 1] << 8) |
      (buf[off + 2] << 16) |
      (buf[off + 3] << 24)) >>>
    0
  );
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function chacha20Block(state: Uint32Array, work: Uint32Array, out: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) {
    work[i] = state[i];
  }

  for (let i = 0; i < 10; i += 1) {
    // Column rounds
    qr(work, 0, 4, 8, 12);
    qr(work, 1, 5, 9, 13);
    qr(work, 2, 6, 10, 14);
    qr(work, 3, 7, 11, 15);
    // Diagonal rounds
    qr(work, 0, 5, 10, 15);
    qr(work, 1, 6, 11, 12);
    qr(work, 2, 7, 8, 13);
    qr(work, 3, 4, 9, 14);
  }

  for (let i = 0; i < 16; i += 1) {
    writeU32LE(out, i * 4, (work[i] + state[i]) >>> 0);
  }
}

function qr(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  let xa = x[a];
  let xb = x[b];
  let xc = x[c];
  let xd = x[d];

  xa = (xa + xb) >>> 0;
  xd ^= xa;
  xd = ((xd << 16) | (xd >>> 16)) >>> 0;

  xc = (xc + xd) >>> 0;
  xb ^= xc;
  xb = ((xb << 12) | (xb >>> 20)) >>> 0;

  xa = (xa + xb) >>> 0;
  xd ^= xa;
  xd = ((xd << 8) | (xd >>> 24)) >>> 0;

  xc = (xc + xd) >>> 0;
  xb ^= xc;
  xb = ((xb << 7) | (xb >>> 25)) >>> 0;

  x[a] = xa;
  x[b] = xb;
  x[c] = xc;
  x[d] = xd;
}

export class ChaCha20Stream {
  private readonly state = new Uint32Array(16);
  private readonly work = new Uint32Array(16);
  private readonly block = new Uint8Array(64);
  private blockOffset = 64;
  private readonly maxBytes: number;
  private processedBytes = 0;
  private wiped = false;

  constructor(key: Uint8Array, nonce12: Uint8Array, initialCounter = 0) {
    if (key.byteLength !== 32) {
      throw new Error("ChaCha20 key must be 32 bytes");
    }
    if (nonce12.byteLength !== 12) {
      throw new Error("ChaCha20 nonce must be 12 bytes");
    }
    if (!Number.isInteger(initialCounter) || initialCounter < 0 || initialCounter > 0xffffffff) {
      throw new Error("ChaCha20 initial counter out of uint32 range");
    }
    this.state[0] = CHACHA_CONST0;
    this.state[1] = CHACHA_CONST1;
    this.state[2] = CHACHA_CONST2;
    this.state[3] = CHACHA_CONST3;
    for (let i = 0; i < 8; i += 1) {
      this.state[4 + i] = readU32LE(key, i * 4);
    }
    this.state[12] = initialCounter >>> 0;
    this.state[13] = readU32LE(nonce12, 0);
    this.state[14] = readU32LE(nonce12, 4);
    this.state[15] = readU32LE(nonce12, 8);
    this.maxBytes = (0x100000000 - initialCounter) * 64;
  }

  process(input: Uint8Array, out?: Uint8Array): Uint8Array {
    if (this.wiped) {
      throw new Error("ChaCha20Stream has been wiped");
    }
    const len = input.byteLength;
    const dst = out ?? new Uint8Array(len);
    if (dst.byteLength < len) {
      throw new Error("ChaCha20 output buffer too small");
    }
    if (len === 0) return dst;
    if (this.processedBytes + len > this.maxBytes) {
      throw new Error("ChaCha20 32-bit block counter overflow");
    }
    this.processedBytes += len;

    let pos = 0;
    while (pos < len) {
      if (this.blockOffset >= 64) {
        chacha20Block(this.state, this.work, this.block);
        this.state[12] = (this.state[12] + 1) >>> 0;
        this.blockOffset = 0;
      }
      const take = Math.min(64 - this.blockOffset, len - pos);
      for (let i = 0; i < take; i += 1) {
        dst[pos + i] = input[pos + i] ^ this.block[this.blockOffset + i];
      }
      this.blockOffset += take;
      pos += take;
    }
    return dst;
  }

  wipe(): void {
    this.state.fill(0);
    this.work.fill(0);
    this.block.fill(0);
    this.blockOffset = 64;
    this.processedBytes = this.maxBytes;
    this.wiped = true;
  }
}

export function chacha20Xor(
  key: Uint8Array,
  nonce12: Uint8Array,
  data: Uint8Array,
  initialCounter = 0,
): Uint8Array {
  const stream = new ChaCha20Stream(key, nonce12, initialCounter);
  try {
    if (data.byteLength === 0) return new Uint8Array(0);
    return stream.process(data);
  } finally {
    stream.wipe();
  }
}

// =========================================================================
// RFC 8439 Poly1305 (10 x 13-bit limbs in JS Number, zero BigInt)
// =========================================================================

class Poly1305 {
  private readonly r = new Float64Array(10);
  private readonly s = new Float64Array(10);
  private readonly h = new Float64Array(10);
  private readonly pad = new Uint32Array(4);
  private readonly buf = new Uint8Array(16);
  private bufLen = 0;

  constructor(key32: Uint8Array) {
    // Clamp r (first 16 bytes) per RFC 8439 Section 2.5
    const t0 = readU32LE(key32, 0) & 0x0fffffff;
    const t1 = readU32LE(key32, 4) & 0x0ffffffc;
    const t2 = readU32LE(key32, 8) & 0x0ffffffc;
    const t3 = readU32LE(key32, 12) & 0x0ffffffc;

    // Split 128-bit r into 10 x 13-bit limbs
    this.r[0] = t0 & 0x1fff;
    this.r[1] = (t0 >>> 13) & 0x1fff;
    this.r[2] = ((t0 >>> 26) | (t1 << 6)) & 0x1fff;
    this.r[3] = (t1 >>> 7) & 0x1fff;
    this.r[4] = ((t1 >>> 20) | (t2 << 12)) & 0x1fff;
    this.r[5] = (t2 >>> 1) & 0x1fff;
    this.r[6] = (t2 >>> 14) & 0x1fff;
    this.r[7] = ((t2 >>> 27) | (t3 << 5)) & 0x1fff;
    this.r[8] = (t3 >>> 8) & 0x1fff;
    this.r[9] = (t3 >>> 21) & 0x1fff;

    for (let i = 1; i < 10; i += 1) {
      this.s[i] = this.r[i] * 5;
    }

    this.pad[0] = readU32LE(key32, 16);
    this.pad[1] = readU32LE(key32, 20);
    this.pad[2] = readU32LE(key32, 24);
    this.pad[3] = readU32LE(key32, 28);
  }

  private block(msg: Uint8Array, off: number, isFinalPartial: boolean): void {
    const h = this.h;
    const r = this.r;
    const s = this.s;

    const t0 = readU32LE(msg, off);
    const t1 = readU32LE(msg, off + 4);
    const t2 = readU32LE(msg, off + 8);
    const t3 = readU32LE(msg, off + 12);

    h[0] += t0 & 0x1fff;
    h[1] += (t0 >>> 13) & 0x1fff;
    h[2] += ((t0 >>> 26) | (t1 << 6)) & 0x1fff;
    h[3] += (t1 >>> 7) & 0x1fff;
    h[4] += ((t1 >>> 20) | (t2 << 12)) & 0x1fff;
    h[5] += (t2 >>> 1) & 0x1fff;
    h[6] += (t2 >>> 14) & 0x1fff;
    h[7] += ((t2 >>> 27) | (t3 << 5)) & 0x1fff;
    h[8] += (t3 >>> 8) & 0x1fff;
    h[9] += ((t3 >>> 21) & 0x1fff) + (isFinalPartial ? 0 : 1 << 11);

    const h0 = h[0], h1 = h[1], h2 = h[2], h3 = h[3], h4 = h[4];
    const h5 = h[5], h6 = h[6], h7 = h[7], h8 = h[8], h9 = h[9];

    const r0 = r[0], r1 = r[1], r2 = r[2], r3 = r[3], r4 = r[4];
    const r5 = r[5], r6 = r[6], r7 = r[7], r8 = r[8], r9 = r[9];
    const s1 = s[1], s2 = s[2], s3 = s[3], s4 = s[4];
    const s5 = s[5], s6 = s[6], s7 = s[7], s8 = s[8], s9 = s[9];

    let d0 = h0 * r0 + h1 * s9 + h2 * s8 + h3 * s7 + h4 * s6 + h5 * s5 + h6 * s4 + h7 * s3 + h8 * s2 + h9 * s1;
    let d1 = h0 * r1 + h1 * r0 + h2 * s9 + h3 * s8 + h4 * s7 + h5 * s6 + h6 * s5 + h7 * s4 + h8 * s3 + h9 * s2;
    let d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s9 + h4 * s8 + h5 * s7 + h6 * s6 + h7 * s5 + h8 * s4 + h9 * s3;
    let d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s9 + h5 * s8 + h6 * s7 + h7 * s6 + h8 * s5 + h9 * s4;
    let d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * s9 + h6 * s8 + h7 * s7 + h8 * s6 + h9 * s5;
    let d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0 + h6 * s9 + h7 * s8 + h8 * s7 + h9 * s6;
    let d6 = h0 * r6 + h1 * r5 + h2 * r4 + h3 * r3 + h4 * r2 + h5 * r1 + h6 * r0 + h7 * s9 + h8 * s8 + h9 * s7;
    let d7 = h0 * r7 + h1 * r6 + h2 * r5 + h3 * r4 + h4 * r3 + h5 * r2 + h6 * r1 + h7 * r0 + h8 * s9 + h9 * s8;
    let d8 = h0 * r8 + h1 * r7 + h2 * r6 + h3 * r5 + h4 * r4 + h5 * r3 + h6 * r2 + h7 * r1 + h8 * r0 + h9 * s9;
    let d9 = h0 * r9 + h1 * r8 + h2 * r7 + h3 * r6 + h4 * r5 + h5 * r4 + h6 * r3 + h7 * r2 + h8 * r1 + h9 * r0;

    let c = Math.floor(d0 / 8192); h[0] = d0 - c * 8192; d1 += c;
    c = Math.floor(d1 / 8192); h[1] = d1 - c * 8192; d2 += c;
    c = Math.floor(d2 / 8192); h[2] = d2 - c * 8192; d3 += c;
    c = Math.floor(d3 / 8192); h[3] = d3 - c * 8192; d4 += c;
    c = Math.floor(d4 / 8192); h[4] = d4 - c * 8192; d5 += c;
    c = Math.floor(d5 / 8192); h[5] = d5 - c * 8192; d6 += c;
    c = Math.floor(d6 / 8192); h[6] = d6 - c * 8192; d7 += c;
    c = Math.floor(d7 / 8192); h[7] = d7 - c * 8192; d8 += c;
    c = Math.floor(d8 / 8192); h[8] = d8 - c * 8192; d9 += c;
    c = Math.floor(d9 / 8192); h[9] = d9 - c * 8192;

    h[0] += c * 5;
    c = Math.floor(h[0] / 8192);
    h[0] -= c * 8192;
    h[1] += c;
  }

  update(data: Uint8Array): void {
    let off = 0;
    let rem = data.byteLength;
    if (this.bufLen > 0) {
      const want = Math.min(16 - this.bufLen, rem);
      this.buf.set(data.subarray(0, want), this.bufLen);
      this.bufLen += want;
      off += want;
      rem -= want;
      if (this.bufLen === 16) {
        this.block(this.buf, 0, false);
        this.bufLen = 0;
      }
    }
    while (rem >= 16) {
      this.block(data, off, false);
      off += 16;
      rem -= 16;
    }
    if (rem > 0) {
      this.buf.set(data.subarray(off, off + rem), 0);
      this.bufLen = rem;
    }
  }

  updateZeroPad(): void {
    if (this.bufLen > 0) {
      this.buf.fill(0, this.bufLen, 16);
      this.block(this.buf, 0, false);
      this.bufLen = 0;
    }
  }

  digest(): Uint8Array {
    if (this.bufLen > 0) {
      this.buf[this.bufLen] = 1;
      this.buf.fill(0, this.bufLen + 1, 16);
      this.block(this.buf, 0, true);
      this.bufLen = 0;
    }

    const h = this.h;
    // Full carry chain
    let c = 0;
    for (let i = 0; i < 10; i += 1) {
      const v = h[i] + c;
      c = Math.floor(v / 8192);
      h[i] = v - c * 8192;
    }
    h[0] += c * 5;
    c = Math.floor(h[0] / 8192);
    h[0] -= c * 8192;
    for (let i = 1; i < 10; i += 1) {
      const v = h[i] + c;
      c = Math.floor(v / 8192);
      h[i] = v - c * 8192;
    }

    // Constant-time conditional subtraction of p = 2^130 - 5: compute g = h + 5
    const g = new Uint32Array(10);
    let gc = 5;
    for (let i = 0; i < 10; i += 1) {
      const v = (h[i] | 0) + gc;
      g[i] = v & 0x1fff;
      gc = v >>> 13;
    }
    // If gc === 1 then h >= 2^130 - 5, so select g; otherwise select h
    const mask = -gc;
    for (let i = 0; i < 10; i += 1) {
      h[i] = (((h[i] | 0) & ~mask) | (g[i] & mask)) >>> 0;
    }

    // Repack low 128 bits (h[0..9]) into 4 x 32-bit LE words
    const w0 = ((h[0] | (h[1] << 13) | (h[2] << 26)) >>> 0);
    const w1 = (((h[2] >>> 6) | (h[3] << 7) | (h[4] << 20)) >>> 0);
    const w2 = (((h[4] >>> 12) | (h[5] << 1) | (h[6] << 14) | (h[7] << 27)) >>> 0);
    const w3 = (((h[7] >>> 5) | (h[8] << 8) | (h[9] << 21)) >>> 0);

    // Add s (pad) mod 2^128
    let sum = w0 + this.pad[0];
    const out = new Uint8Array(16);
    writeU32LE(out, 0, sum >>> 0);
    sum = w1 + this.pad[1] + Math.floor(sum / 0x100000000);
    writeU32LE(out, 4, sum >>> 0);
    sum = w2 + this.pad[2] + Math.floor(sum / 0x100000000);
    writeU32LE(out, 8, sum >>> 0);
    sum = w3 + this.pad[3] + Math.floor(sum / 0x100000000);
    writeU32LE(out, 12, sum >>> 0);

    // Wipe state
    g.fill(0);
    this.r.fill(0);
    this.s.fill(0);
    this.h.fill(0);
    this.pad.fill(0);
    this.buf.fill(0);
    return out;
  }
}

function writeU64LE(buf: Uint8Array, off: number, len: number): void {
  const lo = len >>> 0;
  const hi = Math.floor(len / 0x100000000) >>> 0;
  writeU32LE(buf, off, lo);
  writeU32LE(buf, off + 4, hi);
}

function computeAeadTag(
  otk: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const poly = new Poly1305(otk);
  if (aad.byteLength > 0) {
    poly.update(aad);
    poly.updateZeroPad();
  }
  if (ciphertext.byteLength > 0) {
    poly.update(ciphertext);
    poly.updateZeroPad();
  }
  const lens = new Uint8Array(16);
  writeU64LE(lens, 0, aad.byteLength);
  writeU64LE(lens, 8, ciphertext.byteLength);
  poly.update(lens);
  return poly.digest();
}

function generatePoly1305Key(key32: Uint8Array, nonce12: Uint8Array): Uint8Array {
  const zeros = new Uint8Array(32);
  return chacha20Xor(key32, nonce12, zeros, 0);
}

export function aeadSeal(
  key32: Uint8Array,
  nonce12: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): { ciphertext: Uint8Array; tag: Uint8Array } {
  const otk = generatePoly1305Key(key32, nonce12);
  try {
    const ciphertext = chacha20Xor(key32, nonce12, plaintext, 1);
    const tag = computeAeadTag(otk, aad, ciphertext);
    return { ciphertext, tag };
  } finally {
    otk.fill(0);
  }
}

export function aeadOpen(
  key32: Uint8Array,
  nonce12: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
): Uint8Array | null {
  if (key32.byteLength !== 32 || nonce12.byteLength !== 12 || tag.byteLength !== 16) {
    return null;
  }
  const otk = generatePoly1305Key(key32, nonce12);
  try {
    const expected = computeAeadTag(otk, aad, ciphertext);
    let diff = 0;
    for (let i = 0; i < 16; i += 1) {
      diff |= expected[i] ^ tag[i];
    }
    if (diff !== 0) {
      return null;
    }
    return chacha20Xor(key32, nonce12, ciphertext, 1);
  } finally {
    otk.fill(0);
  }
}
