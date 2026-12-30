// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { encodePublish, type MqttWebSocketLike } from "../src/proto/mqtt.ts";

export function abFromBytes(bytes: Uint8Array): ArrayBuffer {
  const copy = bytes.slice();
  return copy.buffer as ArrayBuffer;
}

function mqttSkipRemainingLen(pkt: Uint8Array): number {
  let off = 1;
  while (off < pkt.length && (pkt[off] & 0x80) !== 0) off += 1;
  return off + 1;
}

export function mqttPacketIdAfterHeader(pkt: Uint8Array): number {
  const off = mqttSkipRemainingLen(pkt);
  return ((pkt[off] << 8) | pkt[off + 1]) & 0xffff;
}

export function mqttPublishPacketId(pkt: Uint8Array): number {
  let off = mqttSkipRemainingLen(pkt);
  const tlen = (pkt[off] << 8) | pkt[off + 1];
  off += 2 + tlen;
  return ((pkt[off] << 8) | pkt[off + 1]) & 0xffff;
}

export class FakeMqttSocket implements MqttWebSocketLike {
  binaryType = "";
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  closed = false;

  send(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0)));
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  fireOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  fireMessage(bytes: Uint8Array): void {
    this.onmessage?.({ data: abFromBytes(bytes) });
  }

  fireClose(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

export function mqttServerPublish(topic: string, payload: Uint8Array, qos: 0 | 1, packetId?: number): Uint8Array {
  return encodePublish({ topic, payload, qos, packetId });
}
