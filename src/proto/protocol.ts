// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

/**
 * Opslet wire protocol codec for browser & Node.js (zero Node built-ins).
 * Strictly matches opslet docs/reference/protocol.md and
 * sdk-js/src/protocol.ts (16-byte Big-Endian binary stream frame + JSON control envelope).
 */

const PROTO_VER = 1;
const FRAME_MAGIC = 0x4f;
const FRAME_HDR_SIZE = 16;
export const MAX_FRAME_PAYLOAD = 65536;

const MAX_ID_LEN = 63;
const MAX_OP_LEN = 31;

export const FLAG_EOF = 0x01;
export const FLAG_ACK = 0x02;
export const FLAG_ERR = 0x04;
const FLAG_MASK = FLAG_EOF | FLAG_ACK | FLAG_ERR;

export const StreamKind = {
  STDOUT: 0x01,
  STDERR: 0x02,
  STDIN: 0x03,
  FILE_CHUNK: 0x04,
  FILE_ACK: 0x05,
} as const;

type StreamKindValue = (typeof StreamKind)[keyof typeof StreamKind];

export const ErrorCode = {
  OK: 0,
  BAD_REQUEST: 4000,
  UNAUTHORIZED: 4001,
  FORBIDDEN: 4003,
  NOT_FOUND: 4004,
  TIMEOUT: 4008,
  CONFLICT: 4009,
  BUSY: 4029,
  CHECKSUM_MISMATCH: 4220,
  INTERNAL_ERROR: 5000,
  NOT_SUPPORTED: 5001,
} as const;

const ERROR_NAMES: Record<number, string> = {
  [ErrorCode.OK]: "OK",
  [ErrorCode.BAD_REQUEST]: "BAD_REQUEST",
  [ErrorCode.UNAUTHORIZED]: "UNAUTHORIZED",
  [ErrorCode.FORBIDDEN]: "FORBIDDEN",
  [ErrorCode.NOT_FOUND]: "NOT_FOUND",
  [ErrorCode.TIMEOUT]: "TIMEOUT",
  [ErrorCode.CONFLICT]: "CONFLICT",
  [ErrorCode.BUSY]: "BUSY",
  [ErrorCode.CHECKSUM_MISMATCH]: "CHECKSUM_MISMATCH",
  [ErrorCode.INTERNAL_ERROR]: "INTERNAL_ERROR",
  [ErrorCode.NOT_SUPPORTED]: "NOT_SUPPORTED",
};

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8Encode(text: string): Uint8Array {
  return utf8Encoder.encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

function errorName(code: number): string {
  return ERROR_NAMES[code] ?? "UNKNOWN";
}

export class OpsletError extends Error {
  readonly code: number;
  readonly msg: string;
  readonly op?: string;
  readonly errorName: string;

  constructor(code: number, msg: string, op?: string) {
    const ename = errorName(code);
    const detail = op ? `${op}: [${code} ${ename}] ${msg}` : `[${code} ${ename}] ${msg}`;
    super(detail);
    this.name = "OpsletError";
    this.code = code;
    this.msg = msg;
    this.op = op;
    this.errorName = ename;
  }
}

export class ProtocolError extends OpsletError {
  constructor(msg: string, code: number = ErrorCode.BAD_REQUEST) {
    super(code, msg);
    this.name = "ProtocolError";
  }
}

let msgSeq = 0;

function randomHex4(): string {
  const g = globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } };
  if (g.crypto && typeof g.crypto.getRandomValues === "function") {
    const buf = new Uint8Array(4);
    g.crypto.getRandomValues(buf);
    let hex = "";
    for (let i = 0; i < 4; i += 1) {
      hex += buf[i].toString(16).padStart(2, "0");
    }
    return hex;
  }
  return Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
}

function newMsgId(prefix = "web"): string {
  msgSeq += 1;
  return `${prefix}-${randomHex4()}-${msgSeq}`;
}

function isValidId(id: string): boolean {
  if (typeof id !== "string" || id.length < 1 || id.length > MAX_ID_LEN) {
    return false;
  }
  for (let i = 0; i < id.length; i += 1) {
    const c = id.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) {
      return false;
    }
  }
  return true;
}

function isValidOp(op: string): boolean {
  if (typeof op !== "string" || op.length < 3 || op.length > MAX_OP_LEN) {
    return false;
  }
  let hasDot = false;
  let prevDot = true;
  for (let i = 0; i < op.length; i += 1) {
    const c = op.charCodeAt(i);
    if (c === 0x2e) {
      if (prevDot || i + 1 === op.length) {
        return false;
      }
      hasDot = true;
      prevDot = true;
    } else if (
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x5f ||
      c === 0x2d
    ) {
      prevDot = false;
    } else {
      return false;
    }
  }
  return hasDot;
}

export interface Frame {
  ver: number;
  flags: number;
  kind: StreamKindValue;
  streamId: number;
  seq: number;
  payload: Uint8Array;
}

export interface FrameInput {
  ver?: number;
  flags?: number;
  kind: StreamKindValue;
  streamId: number;
  seq: number;
  payload?: Uint8Array;
}

function validateFrameFields(
  ver: number,
  flags: number,
  kind: number,
  streamId: number,
  seq: number,
  len: number,
): void {
  if (ver !== PROTO_VER) {
    throw new ProtocolError(`unsupported frame version: ${ver}`);
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > FLAG_MASK || (flags & ~FLAG_MASK) !== 0) {
    throw new ProtocolError(`unknown frame flags: 0x${flags.toString(16)}`);
  }
  if (!Number.isInteger(kind) || kind < StreamKind.STDOUT || kind > StreamKind.FILE_ACK) {
    throw new ProtocolError(`invalid stream frame kind: 0x${kind.toString(16)}`);
  }
  if (!Number.isInteger(streamId) || streamId <= 0 || streamId > 0xffffffff) {
    throw new ProtocolError(`invalid stream_id: ${streamId}`);
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new ProtocolError(`invalid seq: ${seq}`);
  }
  if (!Number.isInteger(len) || len < 0 || len > MAX_FRAME_PAYLOAD) {
    throw new ProtocolError(`frame payload length out of range: ${len}`);
  }
  if (kind === StreamKind.FILE_ACK && len !== 0) {
    throw new ProtocolError(`FILE_ACK frame must have len == 0, got ${len}`);
  }
}

export function encodeFrameHeader(frame: FrameInput): Uint8Array {
  const ver = frame.ver ?? PROTO_VER;
  const flags = frame.flags ?? 0;
  const payloadLen = frame.payload ? frame.payload.byteLength : 0;
  validateFrameFields(ver, flags, frame.kind, frame.streamId, frame.seq, payloadLen);

  const out = new Uint8Array(FRAME_HDR_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, FRAME_HDR_SIZE);
  view.setUint8(0, FRAME_MAGIC);
  view.setUint8(1, ((ver & 0x0f) << 4) | (flags & 0x0f));
  view.setUint8(2, frame.kind & 0xff);
  view.setUint8(3, 0x00);
  view.setUint32(4, frame.streamId >>> 0, false);
  view.setUint32(8, frame.seq >>> 0, false);
  view.setUint32(12, payloadLen >>> 0, false);
  return out;
}

export function encodeFrame(frame: FrameInput): Uint8Array {
  const payload = frame.payload;
  const payloadLen = payload ? payload.byteLength : 0;
  const ver = frame.ver ?? PROTO_VER;
  const flags = frame.flags ?? 0;
  validateFrameFields(ver, flags, frame.kind, frame.streamId, frame.seq, payloadLen);

  const out = new Uint8Array(FRAME_HDR_SIZE + payloadLen);
  const view = new DataView(out.buffer, out.byteOffset, FRAME_HDR_SIZE);
  view.setUint8(0, FRAME_MAGIC);
  view.setUint8(1, ((ver & 0x0f) << 4) | (flags & 0x0f));
  view.setUint8(2, frame.kind & 0xff);
  view.setUint8(3, 0x00);
  view.setUint32(4, frame.streamId >>> 0, false);
  view.setUint32(8, frame.seq >>> 0, false);
  view.setUint32(12, payloadLen >>> 0, false);
  if (payload && payloadLen > 0) {
    out.set(payload, FRAME_HDR_SIZE);
  }
  return out;
}

export function decodeFrameOne(input: Uint8Array | ArrayBuffer): Frame {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < FRAME_HDR_SIZE) {
    throw new ProtocolError(`truncated frame header: ${bytes.byteLength} bytes`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint8(0);
  if (magic !== FRAME_MAGIC) {
    throw new ProtocolError(`invalid frame magic: 0x${magic.toString(16)}`);
  }
  const verFlags = view.getUint8(1);
  const ver = (verFlags >> 4) & 0x0f;
  const flags = verFlags & 0x0f;
  const kind = view.getUint8(2);
  const streamId = view.getUint32(4, false);
  const seq = view.getUint32(8, false);
  const len = view.getUint32(12, false);
  validateFrameFields(ver, flags, kind, streamId, seq, len);

  const bodyLen = bytes.byteLength - FRAME_HDR_SIZE;
  if (bodyLen < len) {
    throw new ProtocolError(`truncated frame payload: expected ${len} bytes, got ${bodyLen}`);
  }
  if (bodyLen > len) {
    throw new ProtocolError(`unexpected trailing bytes after frame: ${bodyLen - len} bytes`);
  }

  const payload =
    len > 0 ? bytes.slice(FRAME_HDR_SIZE, FRAME_HDR_SIZE + len) : new Uint8Array(0);
  return {
    ver,
    flags,
    kind: kind as StreamKindValue,
    streamId,
    seq,
    payload,
  };
}

export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0);

  get pendingBytes(): number {
    return this.buf.byteLength;
  }

  reset(): void {
    this.buf = new Uint8Array(0);
  }

  feed(chunk: Uint8Array | ArrayBuffer): Frame[] {
    const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (incoming.byteLength > 0) {
      if (this.buf.byteLength === 0) {
        this.buf = incoming.slice();
      } else {
        const merged = new Uint8Array(this.buf.byteLength + incoming.byteLength);
        merged.set(this.buf, 0);
        merged.set(incoming, this.buf.byteLength);
        this.buf = merged;
      }
    }

    const frames: Frame[] = [];
    const total = this.buf.byteLength;
    const view = new DataView(this.buf.buffer, this.buf.byteOffset, total);
    let offset = 0;

    while (total - offset >= FRAME_HDR_SIZE) {
      const magic = view.getUint8(offset);
      if (magic !== FRAME_MAGIC) {
        this.buf = new Uint8Array(0);
        throw new ProtocolError(`invalid frame magic: 0x${magic.toString(16)}`);
      }
      const verFlags = view.getUint8(offset + 1);
      const ver = (verFlags >> 4) & 0x0f;
      const flags = verFlags & 0x0f;
      const kind = view.getUint8(offset + 2);
      const streamId = view.getUint32(offset + 4, false);
      const seq = view.getUint32(offset + 8, false);
      const len = view.getUint32(offset + 12, false);

      try {
        validateFrameFields(ver, flags, kind, streamId, seq, len);
      } catch (err) {
        this.buf = new Uint8Array(0);
        throw err;
      }

      const frameEnd = offset + FRAME_HDR_SIZE + len;
      if (frameEnd > total) {
        break;
      }

      const payload =
        len > 0 ? this.buf.slice(offset + FRAME_HDR_SIZE, frameEnd) : new Uint8Array(0);
      frames.push({
        ver,
        flags,
        kind: kind as StreamKindValue,
        streamId,
        seq,
        payload,
      });
      offset = frameEnd;
    }

    if (offset > 0) {
      this.buf = offset === total ? new Uint8Array(0) : this.buf.slice(offset);
    }

    return frames;
  }
}

type EnvelopeType = "req" | "resp" | "event";

interface EnvelopeError {
  code: number;
  msg: string;
}

export interface Envelope {
  v: number;
  id: string;
  type: EnvelopeType;
  op: string;
  ts?: number;
  data?: Record<string, unknown>;
  err?: EnvelopeError | null;
}

function validateEnvelope(env: unknown): Envelope {
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw new ProtocolError("envelope must be a JSON object");
  }
  const obj = env as Record<string, unknown>;
  if (typeof obj.v !== "number" || !Number.isInteger(obj.v) || obj.v !== PROTO_VER) {
    throw new ProtocolError(`unsupported envelope version: ${String(obj.v)}`);
  }
  if (typeof obj.id !== "string" || !isValidId(obj.id)) {
    throw new ProtocolError(`invalid envelope id: ${String(obj.id)}`);
  }
  if (obj.type !== "req" && obj.type !== "resp" && obj.type !== "event") {
    throw new ProtocolError(`invalid envelope type: ${String(obj.type)}`);
  }
  if (typeof obj.op !== "string" || !isValidOp(obj.op)) {
    throw new ProtocolError(`invalid envelope op: ${String(obj.op)}`);
  }
  if (
    obj.ts !== undefined &&
    obj.ts !== null &&
    (typeof obj.ts !== "number" || !Number.isInteger(obj.ts))
  ) {
    throw new ProtocolError("envelope.ts must be an integer");
  }
  if (
    obj.data !== undefined &&
    obj.data !== null &&
    (typeof obj.data !== "object" || Array.isArray(obj.data))
  ) {
    throw new ProtocolError("envelope.data must be a JSON object");
  }
  if (obj.err !== undefined && obj.err !== null) {
    if (obj.type !== "resp") {
      throw new ProtocolError("envelope.err is only allowed on resp envelopes");
    }
    if (obj.data !== undefined && obj.data !== null) {
      throw new ProtocolError("envelope.data and envelope.err are mutually exclusive");
    }
    if (typeof obj.err !== "object" || Array.isArray(obj.err)) {
      throw new ProtocolError("envelope.err must be a JSON object");
    }
    const errObj = obj.err as Record<string, unknown>;
    if (
      typeof errObj.code !== "number" ||
      !Number.isInteger(errObj.code) ||
      errObj.code <= 0 ||
      errObj.code > 0x7fffffff
    ) {
      throw new ProtocolError("envelope.err.code must be a positive 32-bit integer");
    }
    if (typeof errObj.msg !== "string") {
      throw new ProtocolError("envelope.err.msg must be a string");
    }
  }
  return {
    v: obj.v,
    id: obj.id,
    type: obj.type,
    op: obj.op,
    ts: (obj.ts ?? undefined) as number | undefined,
    data: (obj.data ?? undefined) as Record<string, unknown> | undefined,
    err: (obj.err ?? undefined) as EnvelopeError | undefined,
  };
}

export function parseEnvelope(raw: string | Uint8Array): Envelope {
  const text = typeof raw === "string" ? raw : utf8Decode(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ProtocolError(`malformed JSON envelope: ${(err as Error).message}`);
  }
  return validateEnvelope(parsed);
}

export function serializeEnvelope(env: Envelope): string {
  const checked = validateEnvelope(env);
  const out: Record<string, unknown> = {
    v: checked.v,
    id: checked.id,
    type: checked.type,
    op: checked.op,
  };
  if (checked.ts !== undefined) {
    out.ts = checked.ts;
  }
  if (checked.data !== undefined) {
    out.data = checked.data;
  }
  if (checked.err !== undefined && checked.err !== null) {
    out.err = checked.err;
  }
  return JSON.stringify(out);
}

export function makeReqEnvelope(
  op: string,
  data: Record<string, unknown> = {},
  id?: string,
): Envelope {
  return validateEnvelope({
    v: PROTO_VER,
    id: id ?? newMsgId(),
    type: "req",
    op,
    ts: Date.now(),
    data,
  });
}

export function makeEventEnvelope(
  op: string,
  data: Record<string, unknown> = {},
  id?: string,
): Envelope {
  return validateEnvelope({
    v: PROTO_VER,
    id: id ?? newMsgId(),
    type: "event",
    op,
    ts: Date.now(),
    data,
  });
}
