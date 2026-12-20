// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

/**
 * Pure TypeScript streaming SHA-256 (FIPS 180-4) implementation.
 * Zero external dependencies and zero reliance on `window.crypto.subtle`,
 * so it works identically in `file://` and plain `http://` LAN origins.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const HEX_CHARS = "0123456789abcdef";
const utf8Encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

export function encodeSha256BitLength(totalBytes: number): [number, number] {
  const bitHi = Math.floor(totalBytes / 0x20000000) >>> 0;
  const bitLo = ((totalBytes & 0x1fffffff) * 8) >>> 0;
  return [bitHi, bitLo];
}

export class Sha256 {
  private readonly state = new Uint32Array(8);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private finishedDigest: Uint8Array | null = null;

  constructor() {
    this.reset();
  }

  reset(): this {
    this.state[0] = 0x6a09e667;
    this.state[1] = 0xbb67ae85;
    this.state[2] = 0x3c6ef372;
    this.state[3] = 0xa54ff53a;
    this.state[4] = 0x510e527f;
    this.state[5] = 0x9b05688c;
    this.state[6] = 0x1f83d9ab;
    this.state[7] = 0x5be0cd19;
    this.blockLen = 0;
    this.totalBytes = 0;
    this.finishedDigest = null;
    return this;
  }

  update(input: Uint8Array | string): this {
    if (this.finishedDigest !== null) {
      throw new Error("Sha256 instance already finalized; call reset() before reusing");
    }
    const data = typeof input === "string" ? utf8Encoder.encode(input) : input;
    const len = data.byteLength;
    if (len === 0) {
      return this;
    }

    this.totalBytes += len;
    let offset = 0;

    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, len);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = len - offset;
    }

    return this;
  }

  private compress(buf: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const p = off + i * 4;
      w[i] =
        ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
    }

    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.state[0];
    let b = this.state[1];
    let c = this.state[2];
    let d = this.state[3];
    let e = this.state[4];
    let f = this.state[5];
    let g = this.state[6];
    let h = this.state[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }

  digest(): Uint8Array {
    if (this.finishedDigest !== null) {
      return this.finishedDigest.slice();
    }

    const [bitHi, bitLo] = encodeSha256BitLength(this.totalBytes);

    this.block[this.blockLen] = 0x80;
    this.blockLen += 1;

    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block, 0);
      this.blockLen = 0;
    }

    this.block.fill(0, this.blockLen, 56);
    const lenView = new DataView(this.block.buffer, this.block.byteOffset, 64);
    lenView.setUint32(56, bitHi, false);
    lenView.setUint32(60, bitLo, false);
    this.compress(this.block, 0);
    this.blockLen = 0;

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i += 1) {
      outView.setUint32(i * 4, this.state[i], false);
    }
    this.finishedDigest = out;
    return out.slice();
  }

  digestHex(): string {
    return bytesToHex(this.digest());
  }
}

export function sha256Hex(data: Uint8Array | string): string {
  return new Sha256().update(data).digestHex();
}

/**
 * Compute SHA-256 hex using native WebCrypto (`crypto.subtle.digest`) when available
 * in secure contexts, falling back cleanly to pure-TypeScript `Sha256` on plain HTTP/file origins.
 */
export async function sha256BufferHex(data: Uint8Array): Promise<string> {
  const g = globalThis as {
    crypto?: {
      subtle?: {
        digest?: (algorithm: string, buf: BufferSource) => Promise<ArrayBuffer>;
      };
    };
  };
  if (g.crypto?.subtle && typeof g.crypto.subtle.digest === "function") {
    try {
      const buf: ArrayBuffer =
        data.buffer instanceof ArrayBuffer &&
        data.byteOffset === 0 &&
        data.byteLength === data.buffer.byteLength
          ? data.buffer
          : new Uint8Array(data).buffer;
      const digest = await g.crypto.subtle.digest("SHA-256", buf);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // fall back to pure-TS implementation
    }
  }
  return sha256Hex(data);
}

export async function hashBlobStreaming(
  blob: Blob,
  chunkSize = 65536,
  onProgress?: (hashedBytes: number, totalBytes: number) => void,
  signal?: AbortSignal,
): Promise<{ size: number; sha256: string }> {
  const total = blob.size;
  const hasher = new Sha256();
  const step = Math.max(4096, Math.min(1024 * 1024, chunkSize));

  if (total === 0) {
    if (signal?.aborted) {
      throw new Error("hashing aborted");
    }
    onProgress?.(0, 0);
    return { size: 0, sha256: hasher.digestHex() };
  }

  let offset = 0;
  while (offset < total) {
    if (signal?.aborted) {
      throw new Error("hashing aborted");
    }
    const end = Math.min(offset + step, total);
    const buf = await blob.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buf));
    offset = end;
    onProgress?.(offset, total);
  }

  return { size: total, sha256: hasher.digestHex() };
}
