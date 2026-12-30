// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

/**
 * Pure TypeScript MQTT 3.1.1 over WebSocket protocol layer.
 * Zero external dependencies and browser/Node 22 compatible.
 */

import { bytesToHex } from "./sha256.ts";
import { randomBytes } from "./sec.ts";
import { ErrorCode, OpsletError } from "./protocol.ts";

export const MQTT_MAX_RX_BUFFER_BYTES = Math.floor(2.5 * 1024 * 1024);
export const MQTT_WS_OPEN = 1;
export const MQTT_WS_CLOSED = 3;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeMqttUtf8(bytes: Uint8Array, label: string): string {
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    throw new Error(`invalid UTF-8 in MQTT ${label}`);
  }
  if (text.includes("\u0000")) {
    throw new Error(`MQTT ${label} contains forbidden NUL character`);
  }
  return text;
}

/* =========================================================================
 * Identifier / endpoint helpers
 * ========================================================================= */

export function isValidCtrlId(id: string): boolean {
  if (typeof id !== "string" || id.length < 1 || id.length > 64) return false;
  for (let i = 0; i < id.length; i += 1) {
    const c = id.charCodeAt(i);
    const ok =
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2e ||
      c === 0x5f ||
      c === 0x2d;
    if (!ok) return false;
  }
  return true;
}

export function isValidNodeId(id: string): boolean {
  if (typeof id !== "string" || id.length < 1 || id.length > 127) return false;
  for (let i = 0; i < id.length; i += 1) {
    const c = id.charCodeAt(i);
    const ok =
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2e ||
      c === 0x5f ||
      c === 0x2d ||
      c === 0x3a;
    if (!ok) return false;
  }
  return true;
}

export function isValidMqttPrefix(prefix: string): boolean {
  if (typeof prefix !== "string" || prefix.length < 1 || prefix.length > 127) return false;
  if (prefix.startsWith("/") || prefix.endsWith("/")) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const c = prefix.charCodeAt(i);
    if (c < 0x21 || c > 0x7e || c === 0x2b || c === 0x23) return false;
    if (c === 0x2f && i + 1 < prefix.length && prefix.charCodeAt(i + 1) === 0x2f) return false;
  }
  return true;
}

export function generateCtrlId(): string {
  return `c-${bytesToHex(randomBytes(12))}`;
}

export function buildMqttWsUrl(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new Error("MQTT broker URL is required");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `ws://${trimmed}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error(`invalid MQTT broker WebSocket URL: ${endpoint}`);
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    throw new Error(`unsupported MQTT WebSocket scheme: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error("MQTT broker URL must not contain embedded credentials");
  }
  if (u.hash || trimmed.includes("#")) {
    throw new Error("MQTT broker URL must not contain URL fragment");
  }
  if (!u.hostname) {
    throw new Error("MQTT broker URL is missing host");
  }
  if (!u.pathname) {
    u.pathname = "/";
  }
  return u.toString();
}

export function isValidMqttEndpoint(endpoint: string): boolean {
  try {
    buildMqttWsUrl(endpoint);
    return true;
  } catch {
    return false;
  }
}

/* =========================================================================
 * MQTT 3.1.1 packet encoders
 * ========================================================================= */

function encodeUtf8(str: string): Uint8Array {
  if (str.includes("\u0000")) {
    throw new Error("MQTT UTF-8 string must not contain NUL character");
  }
  const bytes = utf8Encoder.encode(str);
  if (bytes.byteLength > 0xffff) {
    throw new Error("MQTT UTF-8 string exceeds 65535 bytes");
  }
  return bytes;
}

function encodeUtf8WithLength(out: number[], str: string): void {
  const bytes = encodeUtf8(str);
  out.push((bytes.byteLength >>> 8) & 0xff, bytes.byteLength & 0xff);
  for (let i = 0; i < bytes.byteLength; i += 1) out.push(bytes[i]);
}

function encodeRemainingLength(len: number): number[] {
  if (!Number.isInteger(len) || len < 0 || len > 268435455) {
    throw new Error("invalid MQTT remaining length");
  }
  const out: number[] = [];
  let value = len;
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    out.push(byte);
  } while (value > 0 && out.length < 4);
  if (value > 0) {
    throw new Error("invalid MQTT remaining length");
  }
  return out;
}

function packet(header: number, body: number[]): Uint8Array {
  const rem = encodeRemainingLength(body.length);
  const out = new Uint8Array(1 + rem.length + body.length);
  out[0] = header;
  out.set(rem, 1);
  out.set(body, 1 + rem.length);
  return out;
}

function validPacketId(packetId: number): void {
  if (!Number.isInteger(packetId) || packetId < 1 || packetId > 0xffff) {
    throw new Error("invalid MQTT packet id");
  }
}

export interface MqttConnectOptions {
  clientId: string;
  keepaliveSec?: number;
  username?: string;
  password?: string;
  cleanSession?: boolean;
}

export function encodeConnect(opts: MqttConnectOptions): Uint8Array {
  const keepalive = opts.keepaliveSec ?? 30;
  if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 0xffff) {
    throw new Error("invalid MQTT keepalive");
  }
  if (opts.password !== undefined && (!opts.username || opts.username.length === 0)) {
    throw new Error("MQTT password requires a non-empty username");
  }
  const body: number[] = [];
  encodeUtf8WithLength(body, "MQTT");
  body.push(4);
  let flags = 0;
  if (opts.cleanSession !== false) flags |= 0x02;
  if (opts.username !== undefined) flags |= 0x80;
  if (opts.password !== undefined) flags |= 0x40;
  body.push(flags);
  body.push((keepalive >>> 8) & 0xff, keepalive & 0xff);
  encodeUtf8WithLength(body, opts.clientId);
  if (opts.username !== undefined) encodeUtf8WithLength(body, opts.username);
  if (opts.password !== undefined) encodeUtf8WithLength(body, opts.password);
  return packet(0x10, body);
}

export interface MqttSubscription {
  topic: string;
  qos: 0 | 1;
}

export function encodeSubscribe(packetId: number, subscriptions: MqttSubscription[]): Uint8Array {
  validPacketId(packetId);
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    throw new Error("MQTT subscribe requires at least one topic");
  }
  const body: number[] = [(packetId >>> 8) & 0xff, packetId & 0xff];
  for (const sub of subscriptions) {
    if (!sub || typeof sub.topic !== "string" || sub.topic.length === 0) {
      throw new Error("invalid MQTT subscription topic");
    }
    if (sub.qos !== 0 && sub.qos !== 1) {
      throw new Error("unsupported MQTT subscription QoS");
    }
    encodeUtf8WithLength(body, sub.topic);
    body.push(sub.qos);
  }
  return packet(0x82, body);
}

export interface MqttPublishOptions {
  topic: string;
  payload: Uint8Array;
  qos: 0 | 1;
  packetId?: number;
  retain?: boolean;
}

export function encodePublish(opts: MqttPublishOptions): Uint8Array {
  if (!opts || typeof opts.topic !== "string" || opts.topic.length === 0) {
    throw new Error("invalid MQTT publish topic");
  }
  if (opts.topic.includes("+") || opts.topic.includes("#")) {
    throw new Error("MQTT publish topic must not contain wildcards");
  }
  if (opts.qos !== 0 && opts.qos !== 1) {
    throw new Error("unsupported MQTT publish QoS");
  }
  const payload = opts.payload instanceof Uint8Array ? opts.payload : new Uint8Array(0);
  const header = 0x30 | ((opts.qos & 3) << 1) | (opts.retain ? 1 : 0);
  const body: number[] = [];
  encodeUtf8WithLength(body, opts.topic);
  if (opts.qos > 0) {
    if (opts.packetId === undefined) {
      throw new Error("QoS 1 PUBLISH requires a packet id");
    }
    validPacketId(opts.packetId);
    body.push((opts.packetId >>> 8) & 0xff, opts.packetId & 0xff);
  }
  const bodyBytes = new Uint8Array(body.length + payload.byteLength);
  bodyBytes.set(body, 0);
  bodyBytes.set(payload, body.length);
  const rem = encodeRemainingLength(bodyBytes.length);
  const out = new Uint8Array(1 + rem.length + bodyBytes.length);
  out[0] = header;
  out.set(rem, 1);
  out.set(bodyBytes, 1 + rem.length);
  return out;
}

export function encodePuback(packetId: number): Uint8Array {
  validPacketId(packetId);
  return new Uint8Array([0x40, 0x02, (packetId >>> 8) & 0xff, packetId & 0xff]);
}

export function encodePingreq(): Uint8Array {
  return new Uint8Array([0xc0, 0x00]);
}

export function encodeDisconnect(): Uint8Array {
  return new Uint8Array([0xe0, 0x00]);
}

/* =========================================================================
 * Streaming packet decoder
 * ========================================================================= */

export type MqttDecodedPacket =
  | { type: "connack"; sessionPresent: boolean; returnCode: number }
  | { type: "suback"; packetId: number; returnCodes: number[] }
  | {
      type: "publish";
      topic: string;
      payload: Uint8Array;
      qos: number;
      packetId?: number;
      retain: boolean;
      dup: boolean;
    }
  | { type: "puback"; packetId: number }
  | { type: "pingresp" };

export class MqttPacketDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  feed(chunk: Uint8Array): MqttDecodedPacket[] {
    if (!(chunk instanceof Uint8Array)) {
      throw new Error("MQTT decoder feed requires Uint8Array");
    }
    if (chunk.byteLength === 0) return [];
    if (this.buffer.byteLength + chunk.byteLength > MQTT_MAX_RX_BUFFER_BYTES) {
      throw new Error("MQTT receive buffer limit exceeded");
    }
    let buf: Uint8Array;
    if (this.buffer.byteLength === 0) {
      buf = chunk;
    } else {
      buf = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      buf.set(this.buffer, 0);
      buf.set(chunk, this.buffer.byteLength);
    }

    const totalLen = buf.byteLength;
    const packets: MqttDecodedPacket[] = [];
    let cursor = 0;

    try {
      for (;;) {
        if (totalLen - cursor < 2) break;
        const header = buf[cursor];
        let offset = cursor + 1;
        let remaining = 0;
        let multiplier = 1;
        let completeLen = false;
        for (let i = 0; i < 4; i += 1) {
          if (offset >= totalLen) {
            break;
          }
          const b = buf[offset];
          offset += 1;
          remaining += (b & 0x7f) * multiplier;
          multiplier *= 128;
          if ((b & 0x80) === 0) {
            completeLen = true;
            break;
          }
          if (i === 3) {
            throw new Error("malformed MQTT remaining length");
          }
        }
        if (!completeLen) break;
        const headerLen = offset - cursor;
        if (remaining > MQTT_MAX_RX_BUFFER_BYTES ||
            headerLen + remaining > MQTT_MAX_RX_BUFFER_BYTES) {
          throw new Error("MQTT packet exceeds receive buffer limit");
        }
        const packetEnd = offset + remaining;
        if (packetEnd > totalLen) break;
        const body = buf.subarray(offset, packetEnd);
        const parsed = this.parsePacket(header, body, remaining);
        packets.push(parsed);
        cursor = packetEnd;
      }
    } catch (err) {
      this.buffer = new Uint8Array(0);
      throw err;
    }

    if (cursor === totalLen) {
      this.buffer = new Uint8Array(0);
    } else if (cursor > 0 || buf === chunk) {
      this.buffer = buf.slice(cursor);
    } else {
      this.buffer = buf;
    }

    return packets;
  }

  private parsePacket(header: number, body: Uint8Array, remaining: number): MqttDecodedPacket {
    const type = header >> 4;
    switch (type) {
      case 2: {
        if (header !== 0x20 || remaining !== 2) {
          throw new Error("invalid CONNACK packet length");
        }
        if ((body[0] & 0xfe) !== 0) {
          throw new Error("invalid CONNACK acknowledge flags");
        }
        return {
          type: "connack",
          sessionPresent: (body[0] & 0x01) !== 0,
          returnCode: body[1],
        };
      }
      case 4: {
        if (header !== 0x40 || remaining !== 2) {
          throw new Error("invalid PUBACK packet length");
        }
        const packetId = (body[0] << 8) | body[1];
        if (packetId === 0) {
          throw new Error("invalid PUBACK packet id 0");
        }
        return { type: "puback", packetId };
      }
      case 9: {
        if (header !== 0x90 || remaining < 3) {
          throw new Error("invalid SUBACK packet length");
        }
        const packetId = (body[0] << 8) | body[1];
        if (packetId === 0) {
          throw new Error("invalid SUBACK packet id 0");
        }
        const returnCodes: number[] = [];
        for (let i = 2; i < body.byteLength; i += 1) returnCodes.push(body[i]);
        return { type: "suback", packetId, returnCodes };
      }
      case 3: {
        const qos = (header >> 1) & 3;
        if (qos >= 2) throw new Error(`unsupported PUBLISH QoS ${qos}`);
        const dup = (header & 0x08) !== 0;
        if (dup && qos === 0) {
          throw new Error("invalid PUBLISH flags: DUP must be 0 for QoS 0");
        }
        const retain = (header & 0x01) !== 0;
        if (body.byteLength < 2) throw new Error("truncated PUBLISH topic length");
        const topicLen = (body[0] << 8) | body[1];
        if (topicLen === 0) throw new Error("empty PUBLISH topic");
        if (body.byteLength < 2 + topicLen) throw new Error("truncated PUBLISH topic");
        const topic = decodeMqttUtf8(body.subarray(2, 2 + topicLen), "PUBLISH topic");
        let pos = 2 + topicLen;
        let packetId: number | undefined;
        if (qos > 0) {
          if (body.byteLength < pos + 2) throw new Error("PUBLISH missing packet id");
          packetId = (body[pos] << 8) | body[pos + 1];
          if (packetId === 0) throw new Error("invalid PUBLISH packet id 0");
          pos += 2;
        }
        return {
          type: "publish",
          topic,
          payload: body.slice(pos),
          qos,
          packetId,
          retain,
          dup,
        };
      }
      case 13: {
        if (header !== 0xd0 || remaining !== 0) {
          throw new Error("invalid PINGRESP packet length");
        }
        return { type: "pingresp" };
      }
      default:
        if (type === 0 || type === 15) {
          throw new Error(`reserved MQTT packet type ${type}`);
        }
        throw new Error(`unsupported or invalid server MQTT packet type ${type}`);
    }
  }
}

/* =========================================================================
 * MQTT 3.1.1 over WebSocket client
 * ========================================================================= */

export interface MqttWebSocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface MqttWsClientOptions {
  url: string;
  clientId: string;
  username?: string;
  password?: string;
  keepaliveSec?: number;
  onMessage?: (topic: string, payload: Uint8Array) => void;
  onClose?: (reason: string) => void;
  socketFactory?: (url: string, protocol: string) => MqttWebSocketLike;
  heartbeatIntervalMs?: number;
  pingTimeoutMs?: number;
  publishHighWaterBytes?: number;
}

interface PendingSuback {
  expected: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface PendingPuback {
  resolve: () => void;
  reject: (err: Error) => void;
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const ref = timer as unknown as { unref?: () => void };
  if (typeof ref.unref === "function") ref.unref();
}

function defaultSocketFactory(url: string, protocol: string): MqttWebSocketLike {
  const ctor = (globalThis as unknown as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!ctor) {
    throw new Error("WebSocket is unavailable in this environment");
  }
  return new ctor(url, protocol) as unknown as MqttWebSocketLike;
}

function bytesFromSocketData(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (data instanceof Uint8Array) return data;
  return null;
}

export class MqttWsClient {
  private readonly options: MqttWsClientOptions;
  private ws?: MqttWebSocketLike;
  private decoder = new MqttPacketDecoder();
  private closed = true;
  private connacked = false;
  private closingByUser = false;
  private nextPacketId = 1;
  private readonly pendingSubacks = new Map<number, PendingSuback>();
  private readonly pendingPubacks = new Map<number, PendingPuback>();
  private onConnectEvent?: (ev: MqttDecodedPacket | Error) => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private pingTimeoutTimer?: ReturnType<typeof setTimeout>;
  private pingPending = false;
  private readonly heartbeatIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly publishHighWaterBytes: number;

  constructor(options: MqttWsClientOptions) {
    this.options = options;
    const keepaliveSec = options.keepaliveSec ?? 30;
    const defaultPingTimeoutMs = 10_000;
    if (options.heartbeatIntervalMs !== undefined) {
      this.heartbeatIntervalMs = options.heartbeatIntervalMs;
      this.pingTimeoutMs = options.pingTimeoutMs ?? defaultPingTimeoutMs;
    } else if (keepaliveSec === 0) {
      this.heartbeatIntervalMs = 0;
      this.pingTimeoutMs = options.pingTimeoutMs ?? defaultPingTimeoutMs;
    } else if (keepaliveSec > 0) {
      const maxWindowMs = Math.floor(keepaliveSec * 1500);
      const derivedHeartbeatMs = Math.max(
        1000,
        Math.floor((keepaliveSec * 1000 * 2) / 3),
      );
      if (options.pingTimeoutMs === undefined) {
        this.heartbeatIntervalMs = derivedHeartbeatMs;
        this.pingTimeoutMs = Math.min(
          defaultPingTimeoutMs,
          Math.max(1, maxWindowMs - derivedHeartbeatMs),
        );
      } else {
        this.pingTimeoutMs = options.pingTimeoutMs;
        this.heartbeatIntervalMs = Math.max(
          1000,
          Math.min(derivedHeartbeatMs, maxWindowMs - this.pingTimeoutMs),
        );
      }
    } else {
      this.heartbeatIntervalMs = 0;
      this.pingTimeoutMs = options.pingTimeoutMs ?? defaultPingTimeoutMs;
    }
    this.publishHighWaterBytes = options.publishHighWaterBytes ?? 256 * 1024;
  }

  get isConnected(): boolean {
    return Boolean(
      this.ws &&
        this.ws.readyState === MQTT_WS_OPEN &&
        !this.closed &&
        this.connacked,
    );
  }

  connect(timeoutMs = 10000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.ws) {
        reject(new Error("MQTT client is already connected"));
        return;
      }
      const factory = this.options.socketFactory ?? defaultSocketFactory;
      let sock: MqttWebSocketLike;
      try {
        sock = factory(this.options.url, "mqtt");
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.ws = sock;
      this.decoder = new MqttPacketDecoder();
      this.closed = false;
      this.connacked = false;
      this.closingByUser = false;
      this.pingPending = false;
      try {
        sock.binaryType = "arraybuffer";
      } catch {
        // ignore
      }

      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error("MQTT connect timed out"));
      }, timeoutMs);
      unrefTimer(timer);

      const detach = () => {
        sock.onopen = null;
        sock.onmessage = null;
        sock.onerror = null;
        sock.onclose = null;
        try {
          sock.close();
        } catch {
          // ignore
        }
      };

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.onConnectEvent = undefined;
        if (err) {
          this.closed = true;
          this.connacked = false;
          this.stopHeartbeat();
          if (this.ws === sock) this.ws = undefined;
          detach();
          this.failAllPending(err);
          reject(err);
          return;
        }
        this.connacked = true;
        resolve();
        this.startHeartbeat();
      };

      this.onConnectEvent = (ev) => {
        if (ev instanceof Error) {
          finish(ev);
          return;
        }
        if (ev.type !== "connack") return;
        if (ev.returnCode === 0) {
          finish();
        } else if (ev.returnCode === 4 || ev.returnCode === 5) {
          finish(
            new OpsletError(
              ErrorCode.UNAUTHORIZED,
              `MQTT connection rejected: authentication failed (code ${ev.returnCode})`,
            ),
          );
        } else {
          finish(
            new Error(`MQTT connection rejected (CONNACK code ${ev.returnCode})`),
          );
        }
      };

      let rxChain: Promise<void> = Promise.resolve();
      let pendingAsync = 0;

      const handleSocketData = (data: unknown): void => {
        if (this.ws !== sock || this.closed) return;
        if (typeof Blob !== "undefined" && data instanceof Blob) {
          const blob = data;
          pendingAsync += 1;
          rxChain = rxChain
            .then(() => {
              if (this.ws !== sock || this.closed) return;
              return blob.arrayBuffer().then((ab) => {
                if (this.ws !== sock || this.closed) return;
                this.processBytes(new Uint8Array(ab));
              });
            })
            .catch((err) => {
              if (this.ws !== sock || this.closed) return;
              this.handleProtocolFailure(err);
            })
            .finally(() => {
              pendingAsync -= 1;
            });
          return;
        }
        const bytes = bytesFromSocketData(data);
        if (!bytes) return;
        if (pendingAsync > 0) {
          pendingAsync += 1;
          rxChain = rxChain
            .then(() => {
              if (this.ws !== sock || this.closed) return;
              this.processBytes(bytes);
            })
            .catch((err) => {
              if (this.ws !== sock || this.closed) return;
              this.handleProtocolFailure(err);
            })
            .finally(() => {
              pendingAsync -= 1;
            });
          return;
        }
        this.processBytes(bytes);
      };

      sock.onopen = () => {
        if (settled || this.ws !== sock) return;
        try {
          sock.send(
            encodeConnect({
              clientId: this.options.clientId,
              keepaliveSec: this.options.keepaliveSec ?? 30,
              username: this.options.username,
              password: this.options.password,
              cleanSession: true,
            }),
          );
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };

      sock.onmessage = (ev) => {
        if (this.ws !== sock || this.closed) return;
        handleSocketData(ev.data);
      };

      sock.onerror = () => {
        if (this.ws !== sock) return;
        if (!settled) {
          finish(new Error("MQTT WebSocket error"));
        } else {
          this.handleSocketClosed("MQTT WebSocket error");
        }
      };

      sock.onclose = (ev) => {
        if (this.ws !== sock) return;
        const reason =
          ev.reason && ev.reason.length > 0
            ? ev.reason
            : `MQTT WebSocket closed (code=${ev.code ?? 0})`;
        if (!settled) {
          finish(new Error(reason));
          return;
        }
        this.handleSocketClosed(reason);
      };
    });
  }

  subscribe(topics: string[], timeoutMs = 10000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.isConnected) {
        reject(new Error("MQTT is not connected"));
        return;
      }
      if (!Array.isArray(topics) || topics.length === 0) {
        reject(new Error("MQTT subscribe requires at least one topic"));
        return;
      }
      const packetId = this.allocPacketId();
      const timer = setTimeout(() => {
        this.pendingSubacks.delete(packetId);
        reject(new Error("MQTT subscribe timed out"));
      }, timeoutMs);
      unrefTimer(timer);
      this.pendingSubacks.set(packetId, {
        expected: topics.length,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.sendRaw(
          encodeSubscribe(
            packetId,
            topics.map((topic) => ({ topic, qos: 1 as const })),
          ),
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingSubacks.delete(packetId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async publish(
    topic: string,
    payload: Uint8Array,
    qos: 0 | 1 = 1,
    timeoutMs = 10000,
  ): Promise<void> {
    if (qos !== 0 && qos !== 1) {
      throw new Error("unsupported MQTT publish QoS");
    }
    const deadline = Date.now() + timeoutMs;
    const sock = this.ws;
    if (!sock || !this.isConnected) {
      throw new Error("MQTT is not connected");
    }
    await this.waitForBackpressure(sock, deadline);
    if (this.ws !== sock || !this.isConnected) {
      throw new Error("MQTT is not connected");
    }
    if (qos === 0) {
      this.sendRaw(encodePublish({ topic, payload, qos: 0, retain: false }), sock);
      return;
    }
    const packetId = this.allocPacketId();
    const pkt = encodePublish({ topic, payload, qos: 1, packetId, retain: false });
    return new Promise<void>((resolve, reject) => {
      const remaining = Math.max(1, deadline - Date.now());
      const timer = setTimeout(() => {
        this.pendingPubacks.delete(packetId);
        reject(new Error("MQTT publish timed out waiting for PUBACK"));
      }, remaining);
      unrefTimer(timer);
      this.pendingPubacks.set(packetId, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.sendRaw(pkt, sock);
      } catch (err) {
        clearTimeout(timer);
        this.pendingPubacks.delete(packetId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  disconnect(): void {
    const wasConnacked = this.connacked;
    this.closingByUser = true;
    this.stopHeartbeat();
    const sock = this.ws;
    this.ws = undefined;
    this.closed = true;
    this.connacked = false;
    const err = new Error("MQTT client disconnected");
    const connectCb = this.onConnectEvent;
    this.onConnectEvent = undefined;
    this.failAllPending(err);
    if (connectCb) connectCb(err);
    if (sock) {
      if (wasConnacked && sock.readyState === MQTT_WS_OPEN) {
        try {
          sock.send(encodeDisconnect());
        } catch {
          // ignore
        }
      }
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
  }

  private allocPacketId(): number {
    for (let tried = 0; tried < 0xffff; tried += 1) {
      const id = this.nextPacketId;
      this.nextPacketId = id >= 0xffff ? 1 : id + 1;
      if (!this.pendingSubacks.has(id) && !this.pendingPubacks.has(id)) {
        return id;
      }
    }
    throw new Error("no available MQTT packet id");
  }

  private sendRaw(bytes: Uint8Array, expectedSock?: MqttWebSocketLike): void {
    if (
      !this.ws ||
      (expectedSock !== undefined && this.ws !== expectedSock) ||
      this.ws.readyState !== MQTT_WS_OPEN ||
      this.closed ||
      !this.connacked
    ) {
      throw new Error("MQTT is not connected");
    }
    this.ws.send(bytes);
  }

  private async waitForBackpressure(
    sock: MqttWebSocketLike,
    deadline: number,
  ): Promise<void> {
    while (
      this.ws === sock &&
      sock.readyState === MQTT_WS_OPEN &&
      !this.closed &&
      this.connacked
    ) {
      const buffered = sock.bufferedAmount ?? 0;
      if (buffered <= this.publishHighWaterBytes) return;
      if (Date.now() >= deadline) {
        throw new Error("MQTT send buffer backpressure timeout");
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10);
        unrefTimer(t);
      });
    }
    throw new Error("MQTT is not connected");
  }

  private processBytes(bytes: Uint8Array): void {
    let packets: MqttDecodedPacket[];
    try {
      packets = this.decoder.feed(bytes);
    } catch (err) {
      this.handleProtocolFailure(err);
      return;
    }
    for (const pkt of packets) {
      this.handlePacket(pkt);
      if (this.closed) break;
    }
  }

  private handleProtocolFailure(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const error = new Error(`MQTT protocol error: ${message}`);
    const connectCb = this.onConnectEvent;
    this.onConnectEvent = undefined;
    if (connectCb) {
      connectCb(error);
      return;
    }
    this.terminateWithError(error.message);
  }

  private terminateWithError(reason: string): void {
    this.stopHeartbeat();
    const sock = this.ws;
    this.ws = undefined;
    this.closed = true;
    this.connacked = false;
    const err = new Error(reason);
    this.failAllPending(err);
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1002, "protocol error");
      } catch {
        // ignore
      }
    }
    if (!this.closingByUser) {
      this.options.onClose?.(reason);
    }
  }

  private handleSocketClosed(reason: string): void {
    const sock = this.ws;
    this.ws = undefined;
    this.closed = true;
    this.connacked = false;
    this.stopHeartbeat();
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    const err = new Error(reason);
    this.failAllPending(err);
    if (!this.closingByUser) {
      this.options.onClose?.(reason);
    }
  }

  private handlePacket(pkt: MqttDecodedPacket): void {
    if (!this.connacked) {
      if (pkt.type !== "connack") {
        this.handleProtocolFailure(
          new Error(`unexpected MQTT ${pkt.type.toUpperCase()} before CONNACK`),
        );
        return;
      }
      const cb = this.onConnectEvent;
      if (!cb) {
        this.handleProtocolFailure(new Error("unexpected CONNACK packet"));
        return;
      }
      this.onConnectEvent = undefined;
      cb(pkt);
      return;
    }
    if (pkt.type === "connack") {
      this.handleProtocolFailure(new Error("duplicate CONNACK packet"));
      return;
    }
    if (pkt.type === "pingresp") {
      this.pingPending = false;
      if (this.pingTimeoutTimer) {
        clearTimeout(this.pingTimeoutTimer);
        this.pingTimeoutTimer = undefined;
      }
      return;
    }
    if (pkt.type === "suback") {
      const pending = this.pendingSubacks.get(pkt.packetId);
      if (!pending) return;
      this.pendingSubacks.delete(pkt.packetId);
      if (pkt.returnCodes.length !== pending.expected) {
        pending.reject(new Error("MQTT SUBACK return code count mismatch"));
        return;
      }
      if (pkt.returnCodes.some((code) => code === 0x80)) {
        pending.reject(
          new OpsletError(ErrorCode.UNAUTHORIZED, "MQTT subscription rejected by broker (0x80)"),
        );
        return;
      }
      if (pkt.returnCodes.some((code) => code > 0x02)) {
        pending.reject(new Error("MQTT subscription rejected by broker"));
        return;
      }
      pending.resolve();
      return;
    }
    if (pkt.type === "puback") {
      const pending = this.pendingPubacks.get(pkt.packetId);
      if (!pending) return;
      this.pendingPubacks.delete(pkt.packetId);
      pending.resolve();
      return;
    }
    if (pkt.type === "publish") {
      if (pkt.qos === 1 && pkt.packetId !== undefined) {
        try {
          this.sendRaw(encodePuback(pkt.packetId));
        } catch {
          // best-effort PUBACK; close/error path will handle connection loss
        }
      }
      this.options.onMessage?.(pkt.topic, pkt.payload);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeatPing();
    }, this.heartbeatIntervalMs);
    unrefTimer(this.heartbeatTimer);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.pingTimeoutTimer) {
      clearTimeout(this.pingTimeoutTimer);
      this.pingTimeoutTimer = undefined;
    }
    this.pingPending = false;
  }

  private sendHeartbeatPing(): void {
    if (this.pingPending || !this.isConnected) return;
    try {
      this.sendRaw(encodePingreq());
    } catch {
      this.terminateWithError("MQTT ping send failed");
      return;
    }
    this.pingPending = true;
    this.pingTimeoutTimer = setTimeout(() => {
      this.pingTimeoutTimer = undefined;
      this.pingPending = false;
      this.terminateWithError("MQTT PINGRESP timeout");
    }, this.pingTimeoutMs);
    unrefTimer(this.pingTimeoutTimer);
  }

  private failAllPending(err: Error): void {
    for (const pending of this.pendingSubacks.values()) pending.reject(err);
    this.pendingSubacks.clear();
    for (const pending of this.pendingPubacks.values()) pending.reject(err);
    this.pendingPubacks.clear();
  }
}
