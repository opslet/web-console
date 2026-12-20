// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

/**
 * Pure TypeScript AK/SK (HMAC-SHA256) bidirectional signing & WS outer security record layer.
 * Zero external dependencies and zero reliance on `crypto.subtle`, so it works in
 * plain `http://` LAN origins and `file://` contexts.
 */

import { bytesToHex, Sha256, sha256Hex } from "./sha256.ts";

export const SEC_MAGIC_0 = 0x4f; // 'O'
export const SEC_MAGIC_1 = 0x53; // 'S'
export const SEC_VER_ALG = 0x11;
export const SEC_HDR_SIZE = 20;
export const SEC_MAC_SIZE = 16;
export const SEC_OVERHEAD = SEC_HDR_SIZE + SEC_MAC_SIZE; // 36
export const SEC_NONCE_SIZE = 16;
export const SEC_MAX_NODE_ID_LEN = 127;

export const EMPTY_SHA256_HEX =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const HTTP_SCHEME = "OPSLET-HMAC-SHA256";
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const REKEY_SEQ = 1n << 63n;

export const RecType = {
  AUTH_INIT: 0x01,
  AUTH_RESP: 0x02,
  AUTH_RESET: 0x03,
  DATA_CTRL: 0x04,
  DATA_FRAME: 0x05,
} as const;
export type RecType = (typeof RecType)[keyof typeof RecType];

const utf8Encoder = new TextEncoder();
const U64_MASK = 0xffffffffffffffffn;

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === "string" ? utf8Encoder.encode(input) : input;
}

export function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("CSPRNG (crypto.getRandomValues) is unavailable");
  }
  c.getRandomValues(out);
  return out;
}

export function wallMs(): number {
  return Date.now();
}

export function monoMs(): number {
  const perf = globalThis.performance;
  if (perf && typeof perf.now === "function") {
    return Math.floor(perf.now());
  }
  return Date.now();
}

export function adjustedWallMs(clockOffsetMs: number): number {
  const val = wallMs() + Math.trunc(clockOffsetMs);
  return val > 0 ? val : 0;
}

export function ctEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const ba = toBytes(a);
  const bb = toBytes(b);
  if (ba.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export function hmacSha256(key: Uint8Array | string, msg: Uint8Array | string): Uint8Array {
  const rawKey = toBytes(key);
  const keyBlock = new Uint8Array(64);
  if (rawKey.byteLength > 64) {
    keyBlock.set(new Sha256().update(rawKey).digest(), 0);
  } else {
    keyBlock.set(rawKey, 0);
  }

  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }

  const inner = new Sha256().update(ipad).update(toBytes(msg)).digest();
  return new Sha256().update(opad).update(inner).digest();
}

export function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  const effSalt = salt.byteLength > 0 ? salt : new Uint8Array(32);
  return hmacSha256(effSalt, ikm);
}

export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (length < 0 || length > 255 * 32) {
    throw new Error("invalid HKDF output length");
  }
  const out = new Uint8Array(length);
  let offset = 0;
  let t: Uint8Array = new Uint8Array(0);
  let counter = 1;
  while (offset < length) {
    const input = new Uint8Array(t.byteLength + info.byteLength + 1);
    input.set(t, 0);
    input.set(info, t.byteLength);
    input[t.byteLength + info.byteLength] = counter;
    t = hmacSha256(prk, input);
    const take = Math.min(t.byteLength, length - offset);
    out.set(t.subarray(0, take), offset);
    offset += take;
    counter += 1;
  }
  return out;
}

function readU64BE(buf: Uint8Array, off: number): bigint {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  const hi = BigInt(dv.getUint32(0, false));
  const lo = BigInt(dv.getUint32(4, false));
  return (hi << 32n) | lo;
}

function writeU64BE(buf: Uint8Array, off: number, val: bigint): void {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  dv.setUint32(0, Number((val >> 32n) & 0xffffffffn), false);
  dv.setUint32(4, Number(val & 0xffffffffn), false);
}

export function deriveSessionKeys(
  sk: string | Uint8Array,
  nonceInit: Uint8Array,
  nonceResp: Uint8Array,
  channelId: string,
): { sid: bigint; kC2a: Uint8Array; kA2c: Uint8Array } {
  if (nonceInit.byteLength !== SEC_NONCE_SIZE || nonceResp.byteLength !== SEC_NONCE_SIZE) {
    throw new Error("invalid handshake nonce length");
  }
  const skBytes = toBytes(sk);
  if (skBytes.byteLength === 0) {
    throw new Error("empty secret key");
  }
  const salt = new Uint8Array(SEC_NONCE_SIZE * 2);
  salt.set(nonceInit, 0);
  salt.set(nonceResp, SEC_NONCE_SIZE);
  const prk = hkdfExtract(salt, skBytes);
  const info = utf8Encoder.encode(`opslet-sec-v1|${channelId}`);
  const okm = hkdfExpand(prk, info, 72);
  let sid = readU64BE(okm, 0);
  if (sid === 0n) sid = 1n;
  return {
    sid,
    kC2a: okm.slice(8, 40),
    kA2c: okm.slice(40, 72),
  };
}

export function isLowerHex(s: string, expectedLen: number): boolean {
  if (s.length !== expectedLen) return false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export function parseU64Strict(s: string | null | undefined): number | null {
  if (!s || s.length > 20) return null;
  if (s.length > 1 && s.charCodeAt(0) === 48) return null;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  const big = BigInt(s);
  if (big < 0n || big > 0xffffffffffffffffn) return null;
  const num = Number(big);
  return Number.isSafeInteger(num) ? num : null;
}

export function parseAuthSig(hdrVal: string | null | undefined): string | null {
  if (!hdrVal) return null;
  const prefix = `${HTTP_SCHEME} `;
  if (!hdrVal.startsWith(prefix)) return null;
  const sig = hdrVal.slice(prefix.length);
  return isLowerHex(sig, 64) ? sig : null;
}

export function genNonceHex(): string {
  return bytesToHex(randomBytes(SEC_NONCE_SIZE));
}

export function sha256BytesHex(data: Uint8Array | string): string {
  if (typeof data === "string") {
    return data.length === 0 ? EMPTY_SHA256_HEX : sha256Hex(data);
  }
  return data.byteLength === 0 ? EMPTY_SHA256_HEX : sha256Hex(data);
}

// =========================================================================
// HTTP Bidirectional Signing & Verification
// =========================================================================

function assertCanonicalField(name: string, val: string): void {
  if (/[\r\n\0]/.test(val)) {
    throw new Error(`invalid ${name}: contains CR/LF/NUL`);
  }
}

export function signHttpReq(
  sk: string | Uint8Array,
  method: string,
  path: string,
  rawQuery: string,
  nodeId: string,
  reqTs: number,
  reqNonceHex: string,
  contentSha256Hex: string,
): string {
  const skBytes = toBytes(sk);
  if (skBytes.byteLength === 0) {
    throw new Error("sk must be non-empty");
  }
  if (!method) {
    throw new Error("method must be non-empty");
  }
  if (!path) {
    throw new Error("path must be non-empty");
  }
  assertCanonicalField("method", method);
  assertCanonicalField("path", path);
  assertCanonicalField("rawQuery", rawQuery);
  assertCanonicalField("nodeId", nodeId);
  if (!Number.isFinite(reqTs) || reqTs < 0 || !Number.isSafeInteger(Math.trunc(reqTs))) {
    throw new Error("invalid reqTs");
  }
  if (!isLowerHex(reqNonceHex, 32)) {
    throw new Error("invalid reqNonceHex: expected 32 lowercase hex chars");
  }
  if (!isLowerHex(contentSha256Hex, 64)) {
    throw new Error("invalid contentSha256Hex: expected 64 lowercase hex chars");
  }
  const canonical = [
    "opslet-http-req-v1",
    method.toUpperCase(),
    path,
    rawQuery,
    nodeId,
    String(Math.trunc(reqTs)),
    reqNonceHex,
    contentSha256Hex,
  ].join("\n");
  return bytesToHex(hmacSha256(skBytes, canonical));
}

export function signHttpResp(
  sk: string | Uint8Array,
  httpStatus: number,
  method: string,
  path: string,
  rawQuery: string,
  nodeId: string,
  reqNonceHex: string,
  respTs: number,
  respNonceHex: string,
  contentSha256Hex: string,
): string {
  const skBytes = toBytes(sk);
  if (skBytes.byteLength === 0) {
    throw new Error("sk must be non-empty");
  }
  if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 999) {
    throw new Error("httpStatus must be an integer between 100 and 999");
  }
  if (!method) {
    throw new Error("method must be non-empty");
  }
  if (!path) {
    throw new Error("path must be non-empty");
  }
  assertCanonicalField("method", method);
  assertCanonicalField("path", path);
  assertCanonicalField("rawQuery", rawQuery);
  assertCanonicalField("nodeId", nodeId);
  if (!isLowerHex(reqNonceHex, 32)) {
    throw new Error("invalid reqNonceHex: expected 32 lowercase hex chars");
  }
  if (!Number.isFinite(respTs) || respTs < 0 || !Number.isSafeInteger(Math.trunc(respTs))) {
    throw new Error("invalid respTs");
  }
  if (!isLowerHex(respNonceHex, 32)) {
    throw new Error("invalid respNonceHex: expected 32 lowercase hex chars");
  }
  if (!isLowerHex(contentSha256Hex, 64)) {
    throw new Error("invalid contentSha256Hex: expected 64 lowercase hex chars");
  }
  const canonical = [
    "opslet-http-resp-v1",
    String(Math.trunc(httpStatus)),
    method.toUpperCase(),
    path,
    rawQuery,
    nodeId,
    reqNonceHex,
    String(Math.trunc(respTs)),
    respNonceHex,
    contentSha256Hex,
  ].join("\n");
  return bytesToHex(hmacSha256(skBytes, canonical));
}

export function buildHttpReqHeaders(
  sk: string,
  method: string,
  path: string,
  rawQuery: string,
  nodeId: string,
  contentSha256Hex: string,
  reqTs: number,
  reqNonceHex?: string,
): { headers: Record<string, string>; nonce: string } {
  const nonce = reqNonceHex ?? genNonceHex();
  const sig = signHttpReq(sk, method, path, rawQuery, nodeId, reqTs, nonce, contentSha256Hex);
  const headers: Record<string, string> = {
    Authorization: `${HTTP_SCHEME} ${sig}`,
    "X-Opslet-Ts": String(Math.trunc(reqTs)),
    "X-Opslet-Nonce": nonce,
    "X-Opslet-Content-Sha256": contentSha256Hex,
  };
  if (nodeId) {
    headers["X-Node-Id"] = nodeId;
  }
  return { headers, nonce };
}

export function verifyHttpResp(
  sk: string,
  httpStatus: number,
  method: string,
  path: string,
  rawQuery: string,
  nodeId: string,
  reqNonceHex: string,
  hdrSig: string | null | undefined,
  hdrTs: string | null | undefined,
  hdrNonce: string | null | undefined,
  hdrContentSha256: string | null | undefined,
  actualBodySha256Hex?: string,
): { ok: boolean; respTs: number | null; contentSha256: string | null; reason?: string } {
  const providedSig = parseAuthSig(hdrSig);
  const respTs = parseU64Strict(hdrTs);
  if (
    !sk ||
    providedSig === null ||
    respTs === null ||
    !hdrNonce ||
    !isLowerHex(hdrNonce, 32) ||
    !hdrContentSha256 ||
    !isLowerHex(hdrContentSha256, 64)
  ) {
    return { ok: false, respTs: null, contentSha256: null };
  }

  let expectedSig: string;
  try {
    expectedSig = signHttpResp(
      sk,
      httpStatus,
      method,
      path,
      rawQuery,
      nodeId,
      reqNonceHex,
      respTs,
      hdrNonce,
      hdrContentSha256,
    );
  } catch {
    return { ok: false, respTs: null, contentSha256: null, reason: "invalid_params" };
  }
  if (!ctEqual(providedSig, expectedSig)) {
    return { ok: false, respTs: null, contentSha256: null };
  }

  if (actualBodySha256Hex !== undefined) {
    if (!isLowerHex(actualBodySha256Hex, 64) || !ctEqual(actualBodySha256Hex, hdrContentSha256)) {
      return { ok: false, respTs: null, contentSha256: null };
    }
  }

  return { ok: true, respTs, contentSha256: hdrContentSha256 };
}

// =========================================================================
// WS Outer Security Record Layer, 2-Step Handshake & 64-bit Sliding Window
// =========================================================================

export class ReplayWindow {
  maxSeq = 0n;
  bitmap = 0n;

  check(seq: bigint): boolean {
    if (seq <= 0n) return false;
    if (this.maxSeq === 0n || seq > this.maxSeq) return true;
    const diff = this.maxSeq - seq;
    if (diff >= 64n) return false;
    return (this.bitmap & (1n << diff)) === 0n;
  }

  accept(seq: bigint): void {
    if (seq <= 0n) return;
    if (this.maxSeq === 0n) {
      this.maxSeq = seq;
      this.bitmap = 1n;
    } else if (seq > this.maxSeq) {
      const shift = seq - this.maxSeq;
      if (shift >= 64n) {
        this.bitmap = 1n;
      } else {
        this.bitmap = ((this.bitmap << shift) | 1n) & U64_MASK;
      }
      this.maxSeq = seq;
    } else {
      const diff = this.maxSeq - seq;
      if (diff < 64n) {
        this.bitmap |= 1n << diff;
      }
    }
  }
}

export interface SecRecord {
  flags: number;
  sid: bigint;
  seq: bigint;
  payload: Uint8Array;
}

export function peekRecord(data: Uint8Array): SecRecord | null {
  if (data.byteLength < SEC_OVERHEAD) return null;
  if (data[0] !== SEC_MAGIC_0 || data[1] !== SEC_MAGIC_1 || data[2] !== SEC_VER_ALG) {
    return null;
  }
  const flags = data[3];
  if ((flags & 0xf8) !== 0 || flags < RecType.AUTH_INIT || flags > RecType.DATA_FRAME) {
    return null;
  }
  return {
    flags,
    sid: readU64BE(data, 4),
    seq: readU64BE(data, 12),
    payload: data.subarray(SEC_HDR_SIZE, data.byteLength - SEC_MAC_SIZE),
  };
}

function computeRecMac(key: Uint8Array, aad: string | Uint8Array, hdrAndPayload: Uint8Array): Uint8Array {
  const aadBytes = toBytes(aad);
  if (aadBytes.byteLength > 0xffff) {
    throw new Error("AAD exceeds 65535 bytes");
  }
  const macInput = new Uint8Array(2 + aadBytes.byteLength + hdrAndPayload.byteLength);
  macInput[0] = (aadBytes.byteLength >>> 8) & 0xff;
  macInput[1] = aadBytes.byteLength & 0xff;
  macInput.set(aadBytes, 2);
  macInput.set(hdrAndPayload, 2 + aadBytes.byteLength);
  return hmacSha256(key, macInput).subarray(0, SEC_MAC_SIZE);
}

export function sealRecord(
  flags: number,
  sid: bigint,
  seq: bigint,
  key: Uint8Array,
  aad: string | Uint8Array,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(SEC_HDR_SIZE + payload.byteLength + SEC_MAC_SIZE);
  out[0] = SEC_MAGIC_0;
  out[1] = SEC_MAGIC_1;
  out[2] = SEC_VER_ALG;
  out[3] = flags & 0xff;
  writeU64BE(out, 4, sid);
  writeU64BE(out, 12, seq);
  if (payload.byteLength > 0) {
    out.set(payload, SEC_HDR_SIZE);
  }
  const mac = computeRecMac(key, aad, out.subarray(0, SEC_HDR_SIZE + payload.byteLength));
  out.set(mac, SEC_HDR_SIZE + payload.byteLength);
  return out;
}

export function verifyRecordMac(data: Uint8Array, key: Uint8Array, aad: string | Uint8Array): boolean {
  if (data.byteLength < SEC_OVERHEAD) return false;
  const expected = computeRecMac(key, aad, data.subarray(0, data.byteLength - SEC_MAC_SIZE));
  return ctEqual(expected, data.subarray(data.byteLength - SEC_MAC_SIZE));
}

interface SessionKeys {
  sid: bigint;
  kC2a: Uint8Array;
  kA2c: Uint8Array;
  txSeq: bigint;
  rxWin: ReplayWindow;
}

const U64_MAX = 0xffffffffffffffffn;
const PREV_GRACE_MS = 15000;

export class SecSession {
  private active: SessionKeys | null = null;
  private prev: SessionKeys | null = null;
  private prevExpiresMs = 0;
  private hsInFlight = false;
  private hsStartedMs = 0;
  private hsNonceInit: Uint8Array = new Uint8Array(0);

  get isReady(): boolean {
    return this.active !== null;
  }

  get activeSid(): bigint {
    return this.active !== null ? this.active.sid : 0n;
  }

  get isHandshakeInFlight(): boolean {
    if (this.hsInFlight && monoMs() - this.hsStartedMs >= HANDSHAKE_TIMEOUT_MS) {
      this.hsInFlight = false;
      this.hsStartedMs = 0;
      this.hsNonceInit = new Uint8Array(0);
    }
    return this.hsInFlight;
  }

  cancelHandshake(): void {
    this.hsInFlight = false;
    this.hsStartedMs = 0;
    this.hsNonceInit = new Uint8Array(0);
  }

  reset(): void {
    this.active = null;
    this.prev = null;
    this.prevExpiresMs = 0;
    this.hsInFlight = false;
    this.hsStartedMs = 0;
    this.hsNonceInit = new Uint8Array(0);
  }

  buildInit(sk: string | Uint8Array, txAad: string, nodeId = ""): Uint8Array {
    const skBytes = toBytes(sk);
    if (skBytes.byteLength === 0) {
      throw new Error("sk must be non-empty");
    }
    const nidBytes = utf8Encoder.encode(nodeId);
    if (nidBytes.byteLength > SEC_MAX_NODE_ID_LEN) {
      throw new Error("node_id too long");
    }
    const nonceInit = randomBytes(SEC_NONCE_SIZE);
    const payload = new Uint8Array(SEC_NONCE_SIZE + 1 + nidBytes.byteLength);
    payload.set(nonceInit, 0);
    payload[SEC_NONCE_SIZE] = nidBytes.byteLength;
    payload.set(nidBytes, SEC_NONCE_SIZE + 1);
    const pkt = sealRecord(RecType.AUTH_INIT, 0n, 0n, skBytes, txAad, payload);
    this.hsInFlight = true;
    this.hsStartedMs = monoMs();
    this.hsNonceInit = nonceInit;
    return pkt;
  }

  handleResp(sk: string | Uint8Array, rxAad: string, channelId: string, pkt: Uint8Array): boolean {
    if (!this.hsInFlight) return false;
    const skBytes = toBytes(sk);
    if (skBytes.byteLength === 0) return false;
    const rec = peekRecord(pkt);
    if (!rec || rec.flags !== RecType.AUTH_RESP || rec.sid === 0n || rec.seq !== 0n) {
      return false;
    }
    if (rec.payload.byteLength !== SEC_NONCE_SIZE * 2) return false;
    if (!verifyRecordMac(pkt, skBytes, rxAad)) return false;

    const nonceInit = rec.payload.subarray(0, SEC_NONCE_SIZE);
    const nonceResp = rec.payload.subarray(SEC_NONCE_SIZE);
    if (!ctEqual(nonceInit, this.hsNonceInit)) return false;

    const { sid, kC2a, kA2c } = deriveSessionKeys(skBytes, nonceInit, nonceResp, channelId);
    if (sid !== rec.sid) return false;

    if (this.active) {
      this.prev = this.active;
      this.prevExpiresMs = monoMs() + PREV_GRACE_MS;
    } else {
      this.prev = null;
      this.prevExpiresMs = 0;
    }
    this.active = {
      sid,
      kC2a,
      kA2c,
      txSeq: 0n,
      rxWin: new ReplayWindow(),
    };
    this.hsInFlight = false;
    this.hsStartedMs = 0;
    this.hsNonceInit = new Uint8Array(0);
    return true;
  }

  verifyReset(sk: string | Uint8Array, rxAad: string, pkt: Uint8Array): boolean {
    if (!this.active) return false;
    if (!(pkt instanceof Uint8Array)) return false;
    if (pkt.byteLength !== SEC_OVERHEAD + SEC_NONCE_SIZE) return false;
    const skBytes = toBytes(sk);
    if (skBytes.byteLength === 0) return false;
    const rec = peekRecord(pkt);
    if (!rec) return false;
    if (rec.flags !== RecType.AUTH_RESET) return false;
    if (rec.seq !== 0n) return false;
    if (rec.sid !== this.active.sid) return false;
    if (rec.payload.byteLength !== SEC_NONCE_SIZE) return false;
    return verifyRecordMac(pkt, skBytes, rxAad);
  }

  wrapData(recType: RecType, txAad: string, payload: Uint8Array): { pkt: Uint8Array; needRekey: boolean } {
    if (!this.active) {
      throw new Error("security session is not active");
    }
    if (recType !== RecType.DATA_CTRL && recType !== RecType.DATA_FRAME) {
      throw new Error("invalid data record type");
    }
    if (this.active.txSeq >= U64_MAX) {
      throw new Error("security session sequence exhausted");
    }
    const nextSeq = this.active.txSeq + 1n;
    const pkt = sealRecord(recType, this.active.sid, nextSeq, this.active.kC2a, txAad, payload);
    this.active.txSeq = nextSeq;
    return { pkt, needRekey: nextSeq >= REKEY_SEQ };
  }

  unwrapData(
    rxAad: string,
    pkt: Uint8Array,
  ): { ok: boolean; flags: number; payload: Uint8Array } {
    if (!this.active) return { ok: false, flags: 0, payload: new Uint8Array(0) };
    const rec = peekRecord(pkt);
    if (!rec || (rec.flags !== RecType.DATA_CTRL && rec.flags !== RecType.DATA_FRAME)) {
      return { ok: false, flags: 0, payload: new Uint8Array(0) };
    }
    if (rec.seq === 0n) {
      return { ok: false, flags: 0, payload: new Uint8Array(0) };
    }
    if (this.prev && monoMs() >= this.prevExpiresMs) {
      this.prev = null;
      this.prevExpiresMs = 0;
    }
    if (rec.sid === this.active.sid) {
      if (!this.active.rxWin.check(rec.seq)) {
        return { ok: false, flags: 0, payload: new Uint8Array(0) };
      }
      if (!verifyRecordMac(pkt, this.active.kA2c, rxAad)) {
        return { ok: false, flags: 0, payload: new Uint8Array(0) };
      }
      this.active.rxWin.accept(rec.seq);
      if (this.prev) {
        this.prev = null;
        this.prevExpiresMs = 0;
      }
      return { ok: true, flags: rec.flags, payload: rec.payload };
    }
    if (this.prev && rec.sid === this.prev.sid) {
      if (!this.prev.rxWin.check(rec.seq)) {
        return { ok: false, flags: 0, payload: new Uint8Array(0) };
      }
      if (!verifyRecordMac(pkt, this.prev.kA2c, rxAad)) {
        return { ok: false, flags: 0, payload: new Uint8Array(0) };
      }
      this.prev.rxWin.accept(rec.seq);
      return { ok: true, flags: rec.flags, payload: rec.payload };
    }
    return { ok: false, flags: 0, payload: new Uint8Array(0) };
  }
}
