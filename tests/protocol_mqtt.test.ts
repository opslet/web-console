// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { test } from "node:test";
import assert from "node:assert/strict";
import { MqttChannel, type MqttChannelHost } from "../src/client/mqttChannel.ts";
import { NodeConnection } from "../src/client/nodeConnection.ts";
import {
  decodeFrameOne,
  encodeFrame,
  encodeFrameHeader,
  ErrorCode,
  FLAG_ACK,
  FLAG_EOF,
  FLAG_ERR,
  FrameDecoder,
  makeReqEnvelope,
  MAX_FRAME_PAYLOAD,
  OpsletError,
  parseEnvelope,
  ProtocolError,
  serializeEnvelope,
  StreamKind,
  utf8Encode,
} from "../src/proto/protocol.ts";
import { bytesToHex } from "../src/proto/sha256.ts";
import {
  deriveSessionKeys,
  peekRecord,
  RecType,
  sealRecord,
  SEC_VER_ALG_AEAD,
  SecSession,
} from "../src/proto/sec.ts";
import {
  buildMqttWsUrl,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePuback,
  encodePublish,
  encodeSubscribe,
  generateCtrlId,
  isValidCtrlId,
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId as isValidMqttNodeId,
  MQTT_MAX_RX_BUFFER_BYTES,
  MqttPacketDecoder,
  MqttWsClient,
} from "../src/proto/mqtt.ts";
import { abFromBytes, mqttPacketIdAfterHeader, mqttPublishPacketId, FakeMqttSocket, mqttServerPublish } from "./_mqtt_helpers.ts";

test("protocol 16B golden test vector & FrameDecoder sticky/split packets", () => {
  const payload = utf8Encode("hello");
  const hdr = encodeFrameHeader({
    ver: 1,
    flags: FLAG_EOF,
    kind: StreamKind.FILE_CHUNK,
    streamId: 0x000007d1,
    seq: 3,
    payload,
  });
  assert.equal(bytesToHex(hdr).toUpperCase(), "4F110400000007D10000000300000005");

  const full = encodeFrame({
    ver: 1,
    flags: FLAG_EOF,
    kind: StreamKind.FILE_CHUNK,
    streamId: 0x000007d1,
    seq: 3,
    payload,
  });
  const decoded = decodeFrameOne(full);
  assert.equal(decoded.ver, 1);
  assert.equal(decoded.flags, FLAG_EOF);
  assert.equal(decoded.kind, StreamKind.FILE_CHUNK);
  assert.equal(decoded.streamId, 0x000007d1);
  assert.equal(decoded.seq, 3);
  assert.equal(Buffer.from(decoded.payload).toString("utf8"), "hello");

  // Sticky packets fed 1 byte at a time
  const ackFrame = encodeFrame({
    kind: StreamKind.FILE_ACK,
    flags: FLAG_ACK,
    streamId: 0x000007d1,
    seq: 3,
  });
  const combined = new Uint8Array(full.length + ackFrame.length);
  combined.set(full, 0);
  combined.set(ackFrame, full.length);

  const dec = new FrameDecoder();
  const out = [];
  for (let i = 0; i < combined.length; i += 1) {
    out.push(...dec.feed(combined.subarray(i, i + 1)));
  }
  assert.equal(dec.pendingBytes, 0);
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, StreamKind.FILE_CHUNK);
  assert.equal(out[1].kind, StreamKind.FILE_ACK);
  assert.equal(out[1].payload.byteLength, 0);
});

test("protocol malformed frame & envelope rejection", () => {
  const badMagic = new Uint8Array(16);
  badMagic[0] = 0x50;
  assert.throws(() => decodeFrameOne(badMagic), ProtocolError);

  assert.throws(
    () =>
      encodeFrame({
        kind: StreamKind.FILE_ACK,
        flags: FLAG_ACK,
        streamId: 1,
        seq: 0,
        payload: new Uint8Array([1]),
      }),
    ProtocolError,
  );

  assert.throws(
    () =>
      encodeFrame({
        kind: StreamKind.STDOUT,
        streamId: 0,
        seq: 0,
        payload: new Uint8Array(0),
      }),
    ProtocolError,
  );

  const env = makeReqEnvelope("sys.info", {});
  const parsed = parseEnvelope(serializeEnvelope(env));
  assert.equal(parsed.v, 1);
  assert.equal(parsed.type, "req");
  assert.equal(parsed.op, "sys.info");
  assert.throws(() => parseEnvelope('{"v":2,"id":"x","type":"req","op":"sys.info"}'), ProtocolError);

  // Unknown flags (bit 3 = 0x08), non-integer flags, len > 65536
  assert.throws(
    () =>
      encodeFrame({
        kind: StreamKind.STDOUT,
        flags: 0x08,
        streamId: 1,
        seq: 0,
        payload: new Uint8Array(0),
      }),
    ProtocolError,
  );
  assert.throws(
    () =>
      encodeFrame({
        kind: StreamKind.STDOUT,
        flags: 1.5,
        streamId: 1,
        seq: 0,
        payload: new Uint8Array(0),
      }),
    ProtocolError,
  );
  assert.throws(
    () =>
      encodeFrame({
        kind: StreamKind.FILE_CHUNK,
        streamId: 1,
        seq: 0,
        payload: new Uint8Array(MAX_FRAME_PAYLOAD + 1),
      }),
    ProtocolError,
  );

  // Non-zero byteOffset decodeFrameOne, FrameDecoder, and encodeFrame payload
  const frameBytes = encodeFrame({
    kind: StreamKind.STDOUT,
    flags: FLAG_EOF,
    streamId: 42,
    seq: 9,
    payload: utf8Encode("偏移测试"),
  });
  const padded = new Uint8Array(frameBytes.length + 11).fill(0xff);
  padded.set(frameBytes, 7);
  const sub = padded.subarray(7, 7 + frameBytes.length);
  assert.equal(sub.byteOffset, 7);
  const dec1 = decodeFrameOne(sub);
  assert.equal(dec1.streamId, 42);
  assert.equal(dec1.seq, 9);
  assert.equal(Buffer.from(dec1.payload).toString("utf8"), "偏移测试");

  const fdec = new FrameDecoder();
  const list = fdec.feed(sub);
  assert.equal(list.length, 1);
  assert.equal(Buffer.from(list[0].payload).toString("utf8"), "偏移测试");

  // Resp envelope mutual exclusion (data + err), err.code int32 bound, and ts: null normalization
  assert.throws(
    () =>
      parseEnvelope(
        '{"v":1,"id":"r1","type":"resp","op":"sys.info","data":{"ok":true},"err":{"code":4000,"msg":"bad"}}',
      ),
    ProtocolError,
  );
  assert.throws(
    () =>
      serializeEnvelope({
        v: 1,
        id: "r1",
        type: "resp",
        op: "sys.info",
        data: { ok: true },
        err: { code: 4000, msg: "bad" },
      }),
    ProtocolError,
  );
  const respWithNullData = parseEnvelope(
    '{"v":1,"id":"r2","type":"resp","op":"sys.info","data":null,"err":{"code":2147483647,"msg":"max"}}',
  );
  assert.equal(respWithNullData.data, undefined);
  assert.deepEqual(respWithNullData.err, { code: 0x7fffffff, msg: "max" });
  const respWithNullErr = parseEnvelope(
    '{"v":1,"id":"r3","type":"resp","op":"sys.info","data":{"ok":1},"err":null,"ts":null}',
  );
  assert.equal(respWithNullErr.err, undefined);
  assert.equal(respWithNullErr.ts, undefined);
  assert.deepEqual(respWithNullErr.data, { ok: 1 });
  assert.equal(
    serializeEnvelope({
      v: 1,
      id: "r3",
      type: "resp",
      op: "sys.info",
      ts: null as unknown as number,
      data: { ok: 1 },
    }),
    '{"v":1,"id":"r3","type":"resp","op":"sys.info","data":{"ok":1}}',
  );
  assert.throws(
    () =>
      parseEnvelope(
        '{"v":1,"id":"r4","type":"resp","op":"sys.info","err":{"code":2147483648,"msg":"overflow"}}',
      ),
    ProtocolError,
  );
  assert.throws(
    () =>
      serializeEnvelope({
        v: 1,
        id: "r4",
        type: "resp",
        op: "sys.info",
        err: { code: 0x80000000, msg: "overflow" },
      }),
    ProtocolError,
  );

  // Frame flags upper-bound & negative/overflow rejection (JS 32-bit bitwise truncation guard)
  const flagMask = FLAG_EOF | FLAG_ACK | FLAG_ERR;
  for (const badFlags of [0x100000001, 0x100000000, -1, flagMask + 1]) {
    assert.throws(
      () =>
        encodeFrame({
          kind: StreamKind.STDOUT,
          flags: badFlags,
          streamId: 1,
          seq: 0,
          payload: new Uint8Array(0),
        }),
      ProtocolError,
    );
    assert.throws(
      () =>
        encodeFrameHeader({
          kind: StreamKind.STDOUT,
          flags: badFlags,
          streamId: 1,
          seq: 0,
        }),
      ProtocolError,
    );
  }
  const maxFlagFrame = decodeFrameOne(
    encodeFrame({
      kind: StreamKind.STDOUT,
      flags: flagMask,
      streamId: 1,
      seq: 0,
    }),
  );
  assert.equal(maxFlagFrame.flags, flagMask);
});

test("mqtt validators, endpoint URL builder and ctrl id generation", () => {
  assert.equal(isValidCtrlId("c-4f8a9c01e2b37d6510aa98ef"), true);
  assert.equal(isValidCtrlId("bad/id"), false);
  assert.equal(isValidCtrlId("bad:id"), false);
  assert.equal(isValidCtrlId("a".repeat(65)), false);
  assert.equal(isValidCtrlId("a+b"), false);
  assert.equal(isValidCtrlId(""), false);
  assert.equal(isValidMqttNodeId("node-1_a.b:c"), true);
  assert.equal(isValidMqttNodeId("bad/id"), false);
  assert.equal(isValidMqttNodeId("a".repeat(128)), false);
  assert.equal(isValidMqttPrefix("opslet"), true);
  assert.equal(isValidMqttPrefix("corp/opslet"), true);
  assert.equal(isValidMqttPrefix("/bad"), false);
  assert.equal(isValidMqttPrefix("bad/"), false);
  assert.equal(isValidMqttPrefix("a//b"), false);
  assert.equal(isValidMqttPrefix("a+b"), false);
  assert.equal(isValidMqttPrefix("a#b"), false);
  assert.equal(isValidMqttPrefix(""), false);
  assert.ok(/^c-[0-9a-f]{24}$/.test(generateCtrlId()));

  assert.equal(buildMqttWsUrl("127.0.0.1:9001/mqtt"), "ws://127.0.0.1:9001/mqtt");
  assert.equal(
    buildMqttWsUrl("wss://broker.example.com:8084/mqtt"),
    "wss://broker.example.com:8084/mqtt",
  );
  assert.equal(buildMqttWsUrl("ws://127.0.0.1:9001"), "ws://127.0.0.1:9001/");
  assert.equal(isValidMqttEndpoint("ws://127.0.0.1:9001/mqtt"), true);
  assert.equal(isValidMqttEndpoint("http://127.0.0.1:8380"), false);
  assert.equal(isValidMqttEndpoint("not a url"), false);
  assert.equal(isValidMqttEndpoint("ws://user:pass@127.0.0.1:9001/mqtt"), false);
  assert.equal(isValidMqttEndpoint("ws://user@127.0.0.1:9001/mqtt"), false);
  assert.equal(isValidMqttEndpoint("ws://127.0.0.1:9001/mqtt#frag"), false);
  assert.equal(isValidMqttEndpoint("ws://127.0.0.1:9001/mqtt#"), false);
  assert.throws(() => buildMqttWsUrl("ws://user:pass@127.0.0.1:9001/mqtt"), /credentials/);
  assert.throws(() => buildMqttWsUrl("ws://127.0.0.1:9001/mqtt#frag"), /fragment/);

  // CONNECT encoding sanity (UTF-8 username/password length prefixes)
  const connectPkt = encodeConnect({
    clientId: "opslet-web-test",
    username: "user",
    password: "pass",
  });
  assert.equal(connectPkt[0], 0x10);
  assert.equal(encodeConnect({ clientId: "x" })[0], 0x10);
  assert.throws(
    () => encodeConnect({ clientId: "x", password: "secret" }),
    /username/,
  );
  assert.throws(
    () => encodeConnect({ clientId: "x", username: "", password: "secret" }),
    /username/,
  );
  assert.equal(encodeDisconnect()[0], 0xe0);
  assert.equal(encodePingreq()[0], 0xc0);
  assert.equal(encodePuback(7)[0], 0x40);
});

test("mqtt packet decoder sticky packets, byte-by-byte large PUBLISH and malformed guards", () => {
  const decoder = new MqttPacketDecoder();
  const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
  const suback = new Uint8Array([0x90, 0x03, 0x00, 0x05, 0x01]);
  const puback = encodePuback(0x1234);
  const pingresp = new Uint8Array([0xd0, 0x00]);
  const publish = mqttServerPublish("a/b", new Uint8Array([1, 2, 3, 4]), 0);

  const sticky = new Uint8Array(
    connack.length + suback.length + publish.length + puback.length + pingresp.length,
  );
  let p = 0;
  for (const part of [connack, suback, publish, puback, pingresp]) {
    sticky.set(part, p);
    p += part.length;
  }
  const packets = decoder.feed(sticky);
  assert.equal(packets.length, 5);
  assert.deepEqual(packets[0], { type: "connack", sessionPresent: false, returnCode: 0 });
  assert.deepEqual(packets[1], { type: "suback", packetId: 5, returnCodes: [1] });
  assert.equal(packets[2].type, "publish");
  if (packets[2].type === "publish") {
    assert.equal(packets[2].topic, "a/b");
    assert.deepEqual(Array.from(packets[2].payload), [1, 2, 3, 4]);
  }
  assert.deepEqual(packets[3], { type: "puback", packetId: 0x1234 });
  assert.deepEqual(packets[4], { type: "pingresp" });

  // Large multi-byte remaining-length PUBLISH fed byte-by-byte.
  const bigPayload = new Uint8Array(70_000);
  for (let i = 0; i < bigPayload.length; i += 1) bigPayload[i] = i & 0xff;
  const bigPublish = encodePublish({
    topic: "big/topic",
    payload: bigPayload,
    qos: 1,
    packetId: 0x0102,
  });
  const decodeBig = new MqttPacketDecoder();
  let got: ReturnType<MqttPacketDecoder["feed"]> = [];
  for (let i = 0; i < bigPublish.length; i += 1) {
    got = decodeBig.feed(bigPublish.subarray(i, i + 1));
    if (i < bigPublish.length - 1) assert.equal(got.length, 0);
  }
  assert.equal(got.length, 1);
  assert.equal(got[0].type, "publish");
  if (got[0].type === "publish") {
    assert.equal(got[0].topic, "big/topic");
    assert.equal(got[0].packetId, 0x0102);
    assert.equal(got[0].payload.byteLength, bigPayload.byteLength);
    assert.equal(got[0].payload[0], 0);
    assert.equal(got[0].payload[bigPayload.length - 1], (bigPayload.length - 1) & 0xff);
  }

  // Split across odd chunk boundaries (including 3-byte header boundary).
  const splitDecoder = new MqttPacketDecoder();
  let fed = 0;
  for (const cut of [3, 4, 17, 500, 4000, 7777, bigPublish.length]) {
    const end = Math.min(cut, bigPublish.length);
    if (end <= fed) continue;
    const res = splitDecoder.feed(bigPublish.subarray(fed, end));
    fed = end;
    if (fed < bigPublish.length) {
      assert.equal(res.length, 0);
    } else {
      assert.equal(res.length, 1);
    }
  }

  // Malformed varint (> 4 bytes) and declared/buffered > 2.5 MiB guards.
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80, 0x00])),
    /remaining length/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f])),
    /receive buffer limit/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array(MQTT_MAX_RX_BUFFER_BYTES + 1)),
    /receive buffer limit/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x20, 0x03, 0, 0, 0])),
    /CONNACK/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x40, 0x03, 0, 1, 0])),
    /PUBACK/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x90, 0x02, 0, 1])),
    /SUBACK/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x32, 0x03, 0, 1, 0x61])),
    /packet id/,
  );
  // packetId === 0, empty topic, QoS 2, invalid UTF-8 and NUL in topic
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x40, 0x02, 0, 0])),
    /packet id 0/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x90, 0x03, 0, 0, 0x01])),
    /packet id 0/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x32, 0x05, 0, 1, 0x61, 0, 0])),
    /packet id 0/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x30, 0x02, 0, 0])),
    /empty PUBLISH topic/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x34, 0x05, 0, 1, 0x61, 0, 1])),
    /QoS 2/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x30, 0x04, 0, 2, 0xff, 0xfe])),
    /UTF-8/,
  );
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x30, 0x05, 0, 3, 0x61, 0x00, 0x62])),
    /NUL/,
  );
});

test("mqtt packet decoder linear-time batch decode, payload detachment and trailing partial reassembly", () => {
  const decoder = new MqttPacketDecoder();
  const pingCount = 40_000;
  const pub1 = encodePublish({
    topic: "t/one",
    payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    qos: 0,
  });
  const pubEmpty = encodePublish({
    topic: "t/empty",
    payload: new Uint8Array(0),
    qos: 1,
    packetId: 42,
  });
  const trailingPub = encodePublish({
    topic: "t/tail",
    payload: new Uint8Array([10, 20, 30, 40, 50, 60]),
    qos: 1,
    packetId: 99,
  });
  const splitAt = trailingPub.byteLength - 4;

  const batch = new Uint8Array(
    pingCount * 2 + pub1.byteLength + pubEmpty.byteLength + splitAt,
  );
  let pos = 0;
  for (let i = 0; i < pingCount; i += 1) {
    batch[pos] = 0xd0;
    batch[pos + 1] = 0x00;
    pos += 2;
  }
  batch.set(pub1, pos);
  pos += pub1.byteLength;
  batch.set(pubEmpty, pos);
  pos += pubEmpty.byteLength;
  batch.set(trailingPub.subarray(0, splitAt), pos);

  const t0 = performance.now();
  const packets = decoder.feed(batch);
  const elapsedMs = performance.now() - t0;

  // O(N) cursor scan finishes in milliseconds; O(N^2) slicing copies >1.6 GiB.
  assert.ok(elapsedMs < 1000, `expected linear-time decode (<1000ms), got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(packets.length, pingCount + 2);
  assert.equal(packets[0].type, "pingresp");
  assert.equal(packets[pingCount - 1].type, "pingresp");

  const decodedPub1 = packets[pingCount];
  assert.equal(decodedPub1.type, "publish");
  if (decodedPub1.type === "publish") {
    assert.equal(decodedPub1.topic, "t/one");
    assert.ok(decodedPub1.payload.buffer !== batch.buffer);
    assert.equal(decodedPub1.payload.buffer.byteLength, 4);
  }

  const decodedEmpty = packets[pingCount + 1];
  assert.equal(decodedEmpty.type, "publish");
  if (decodedEmpty.type === "publish") {
    assert.equal(decodedEmpty.topic, "t/empty");
    assert.equal(decodedEmpty.packetId, 42);
    assert.ok(decodedEmpty.payload.buffer !== batch.buffer);
    assert.equal(decodedEmpty.payload.buffer.byteLength, 0);
  }

  // Mutate original batch buffer to confirm decoded payloads and pending partial bytes are detached.
  batch.fill(0xff);
  if (decodedPub1.type === "publish") {
    assert.deepEqual(Array.from(decodedPub1.payload), [0xde, 0xad, 0xbe, 0xef]);
  }

  const tailPackets = decoder.feed(trailingPub.subarray(splitAt));
  assert.equal(tailPackets.length, 1);
  assert.equal(tailPackets[0].type, "publish");
  if (tailPackets[0].type === "publish") {
    assert.equal(tailPackets[0].topic, "t/tail");
    assert.equal(tailPackets[0].packetId, 99);
    assert.deepEqual(Array.from(tailPackets[0].payload), [10, 20, 30, 40, 50, 60]);
    assert.equal(tailPackets[0].payload.buffer.byteLength, 6);
  }

  // Error path clears buffered bytes so stale malformed data is not retained.
  assert.throws(
    () => decoder.feed(new Uint8Array([0xd0, 0x00, 0x20, 0x03, 0, 0, 0])),
    /CONNACK/,
  );
  const afterErr = decoder.feed(new Uint8Array([0xd0, 0x00]));
  assert.deepEqual(afterErr, [{ type: "pingresp" }]);
});

test("MqttWsClient CONNACK/SUBACK/PUBACK/PUBLISH flows with injected fake socket", async () => {
  const messages: Array<{ topic: string; payload: Uint8Array }> = [];
  let sock!: FakeMqttSocket;
  const client = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "opslet-web-test",
    username: "u",
    password: "p",
    socketFactory: (url, protocol) => {
      assert.equal(url, "ws://broker.example/mqtt");
      assert.equal(protocol, "mqtt");
      sock = new FakeMqttSocket();
      return sock;
    },
    onMessage: (topic, payload) => messages.push({ topic, payload }),
  });
  const connectPromise = client.connect(1000);
  assert.ok(sock);
  sock.fireOpen();
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.sent[0][0], 0x10);
  sock.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await connectPromise;
  assert.equal(client.isConnected, true);

  const subPromise = client.subscribe(["a/ctrl/up", "a/stream/up"], 1000);
  const subPkt = sock.sent[sock.sent.length - 1];
  assert.equal(subPkt[0], 0x82);
  const subId = mqttPacketIdAfterHeader(subPkt);
  sock.fireMessage(new Uint8Array([0x90, 0x04, subId >> 8, subId & 0xff, 0x01, 0x01]));
  await subPromise;

  // Outbound QoS1 wait for matching PUBACK only.
  let published = false;
  const pubPromise = client.publish("topic/out", utf8Encode("hello"), 1, 1000).then(() => {
    published = true;
  });
  await Promise.resolve();
  const pubPkt = sock.sent[sock.sent.length - 1];
  assert.equal(pubPkt[0] & 0xf0, 0x30);
  const pubId = mqttPublishPacketId(pubPkt);
  sock.fireMessage(encodePuback(pubId === 0xffff ? 1 : pubId + 1));
  await Promise.resolve();
  assert.equal(published, false);
  sock.fireMessage(encodePuback(pubId));
  await pubPromise;
  assert.equal(published, true);

  // Inbound QoS1 PUBLISH must emit PUBACK before callback delivery.
  const before = sock.sent.length;
  const inbound = mqttServerPublish("topic/in", utf8Encode("world"), 1, 0x2222);
  sock.fireMessage(inbound);
  assert.equal(sock.sent.length, before + 1);
  assert.deepEqual(Array.from(sock.sent[sock.sent.length - 1]), [
    0x40, 0x02, 0x22, 0x22,
  ]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].topic, "topic/in");
  assert.equal(new TextDecoder().decode(messages[0].payload), "world");

  // QoS 0 publish resolves without PUBACK.
  await client.publish("topic/q0", utf8Encode("x"), 0, 1000);
  client.disconnect();
  assert.equal(sock.closed, true);
});

test("MqttWsClient rejects CONNACK 0x04/0x05 and SUBACK 0x80", async () => {
  for (const code of [4, 5]) {
    let sock!: FakeMqttSocket;
    const client = new MqttWsClient({
      url: "ws://broker.example/mqtt",
      clientId: "c",
      socketFactory: () => {
        sock = new FakeMqttSocket();
        return sock;
      },
    });
    const p = client.connect(1000);
    sock.fireOpen();
    sock.fireMessage(new Uint8Array([0x20, 0x02, 0x00, code]));
    await assert.rejects(
      p,
      (err: unknown) =>
        err instanceof OpsletError &&
        err.code === ErrorCode.UNAUTHORIZED &&
        /authentication failed/.test(err.message),
    );
    assert.equal(client.isConnected, false);
  }

  let sock!: FakeMqttSocket;
  const client = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c",
    socketFactory: () => {
      sock = new FakeMqttSocket();
      return sock;
    },
  });
  const cp = client.connect(1000);
  sock.fireOpen();
  sock.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await cp;
  const sp = client.subscribe(["denied/topic"], 1000);
  const subId = mqttPacketIdAfterHeader(sock.sent[sock.sent.length - 1]);
  sock.fireMessage(new Uint8Array([0x90, 0x03, subId >> 8, subId & 0xff, 0x80]));
  await assert.rejects(
    sp,
    (err: unknown) =>
      err instanceof OpsletError &&
      err.code === ErrorCode.UNAUTHORIZED &&
      /rejected/.test(err.message),
  );
  client.disconnect();
});

test("MqttWsClient connect-phase protocol error suppresses onClose, Blob guards, and packetId skipping", async () => {
  // Protocol error during connect must reject connect() without invoking onClose
  let closeCalls = 0;
  let sock1!: FakeMqttSocket;
  const c1 = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c1",
    socketFactory: () => {
      sock1 = new FakeMqttSocket();
      return sock1;
    },
    onClose: () => {
      closeCalls += 1;
    },
  });
  const cp1 = c1.connect(1000);
  sock1.fireOpen();
  sock1.fireMessage(new Uint8Array([0x20, 0x03, 0, 0, 0])); // invalid CONNACK length
  await assert.rejects(cp1, /MQTT protocol error/);
  assert.equal(closeCalls, 0);

  // Late Blob after disconnect is ignored; failing Blob when connected triggers onClose
  let receivedCount = 0;
  let closedReason = "";
  let sock2!: FakeMqttSocket;
  const c2 = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c2",
    socketFactory: () => {
      sock2 = new FakeMqttSocket();
      return sock2;
    },
    onMessage: () => {
      receivedCount += 1;
    },
    onClose: (reason) => {
      closedReason = reason;
    },
  });
  const cp2 = c2.connect(1000);
  sock2.fireOpen();
  sock2.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await cp2;

  // Packet ID allocation skips in-flight packet IDs
  const p1 = c2.publish("t/1", utf8Encode("a"), 1, 1000);
  await Promise.resolve();
  const id1 = mqttPublishPacketId(sock2.sent[sock2.sent.length - 1]);
  // Force nextPacketId back to id1 to verify skip
  (c2 as unknown as { nextPacketId: number }).nextPacketId = id1;
  const p2 = c2.publish("t/2", utf8Encode("b"), 1, 1000);
  await Promise.resolve();
  const id2 = mqttPublishPacketId(sock2.sent[sock2.sent.length - 1]);
  assert.ok(id2 !== id1);
  sock2.fireMessage(encodePuback(id1));
  sock2.fireMessage(encodePuback(id2));
  await Promise.all([p1, p2]);

  // Blob arrayBuffer failure triggers protocol failure and onClose
  const failingBlob = new Blob([new Uint8Array([1, 2])]);
  Object.defineProperty(failingBlob, "arrayBuffer", {
    value: () => Promise.reject(new Error("blob read boom")),
  });
  sock2.onmessage?.({ data: failingBlob });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(/blob read boom/.test(closedReason));
  assert.equal(receivedCount, 0);

  // Late Blob resolving after disconnect must be ignored
  let lateMsg = 0;
  let lateClose = 0;
  let sock3!: FakeMqttSocket;
  const c3 = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c3",
    socketFactory: () => {
      sock3 = new FakeMqttSocket();
      return sock3;
    },
    onMessage: () => {
      lateMsg += 1;
    },
    onClose: () => {
      lateClose += 1;
    },
  });
  const cp3 = c3.connect(1000);
  sock3.fireOpen();
  sock3.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await cp3;
  let resolveBlob!: (ab: ArrayBuffer) => void;
  const lateBlob = new Blob([new Uint8Array([0])]);
  Object.defineProperty(lateBlob, "arrayBuffer", {
    value: () => new Promise<ArrayBuffer>((resolve) => { resolveBlob = resolve; }),
  });
  sock3.onmessage?.({ data: lateBlob });
  await Promise.resolve();
  c3.disconnect();
  resolveBlob(abFromBytes(mqttServerPublish("late/topic", utf8Encode("x"), 0)));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lateMsg, 0);
  assert.equal(lateClose, 0);

  // Non-MQTT NodeConnection rejects transport: "mqtt" with NOT_SUPPORTED
  const nonMqtt = new NodeConnection("http://127.0.0.1:8380", "test-token", "ws");
  (nonMqtt as unknown as { _status: string; _activeTransport: string })._status = "connected";
  (nonMqtt as unknown as { _status: string; _activeTransport: string })._activeTransport = "ws";
  await assert.rejects(
    () => nonMqtt.getFile({ remotePath: "/tmp/a", transport: "mqtt" }),
    (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.NOT_SUPPORTED,
  );
});

test("MqttWsClient mixed Blob/ArrayBuffer ordering, keepalive heartbeat derivation, protocol compliance, and reconnect backpressure guard", async () => {
  // 1) Mixed Blob + ArrayBuffer ordering fidelity:
  // Frame 1 (Blob) -> Frame 2 (ArrayBuffer queued behind Blob) -> Frame 3 (ArrayBuffer arriving
  // right after Blob's .finally() tick, before Frame 2's microtask executes).
  const orderReceived: string[] = [];
  let sockOrder!: FakeMqttSocket;
  const orderClient = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c-order",
    socketFactory: () => {
      sockOrder = new FakeMqttSocket();
      return sockOrder;
    },
    onMessage: (topic, payload) => {
      orderReceived.push(`${topic}:${new TextDecoder().decode(payload)}`);
      if (topic === "ord/1") {
        // Fire ArrayBuffer frames across successive microtask hops after Blob completes;
        // one of these lands right after Blob's .finally() decrements the counter and before
        // queued Frame 2 executes, reproducing the old pendingBlobs === 0 jump-ahead race.
        const fireAt = (hops: number, topicName: string, body: string): void => {
          let p: Promise<void> = Promise.resolve();
          for (let i = 0; i < hops; i += 1) p = p.then(() => undefined);
          void p.then(() => {
            sockOrder.fireMessage(mqttServerPublish(topicName, utf8Encode(body), 0));
          });
        };
        fireAt(2, "ord/3", "third");
        fireAt(3, "ord/4", "fourth");
        fireAt(4, "ord/5", "fifth");
      }
    },
  });
  const orderConnect = orderClient.connect(1000);
  sockOrder.fireOpen();
  sockOrder.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await orderConnect;

  let resolveBlob1!: (ab: ArrayBuffer) => void;
  const blob1 = new Blob([new Uint8Array([0])]);
  Object.defineProperty(blob1, "arrayBuffer", {
    value: () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveBlob1 = resolve;
      }),
  });
  sockOrder.onmessage?.({ data: blob1 });
  sockOrder.fireMessage(mqttServerPublish("ord/2", utf8Encode("second"), 0));
  await Promise.resolve();
  resolveBlob1(abFromBytes(mqttServerPublish("ord/1", utf8Encode("first"), 0)));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(orderReceived, [
    "ord/1:first",
    "ord/2:second",
    "ord/3:third",
    "ord/4:fourth",
    "ord/5:fifth",
  ]);
  orderClient.disconnect();

  // 2) Keepalive-derived heartbeatIntervalMs / pingTimeoutMs and keepaliveSec: 0
  const inspectTimers = (c: MqttWsClient) =>
    c as unknown as {
      heartbeatIntervalMs: number;
      pingTimeoutMs: number;
      heartbeatTimer?: ReturnType<typeof setInterval>;
    };

  const defaultKa = inspectTimers(
    new MqttWsClient({ url: "ws://broker.example/mqtt", clientId: "ka-def" }),
  );
  assert.equal(defaultKa.heartbeatIntervalMs, 20_000);
  assert.equal(defaultKa.pingTimeoutMs, 10_000);

  const ka10 = inspectTimers(
    new MqttWsClient({ url: "ws://broker.example/mqtt", clientId: "ka-10", keepaliveSec: 10 }),
  );
  assert.equal(ka10.heartbeatIntervalMs, 6666);
  assert.ok(ka10.heartbeatIntervalMs + ka10.pingTimeoutMs <= 15_000);

  const ka10ExplicitPing = inspectTimers(
    new MqttWsClient({
      url: "ws://broker.example/mqtt",
      clientId: "ka-10p",
      keepaliveSec: 10,
      pingTimeoutMs: 10_000,
    }),
  );
  assert.equal(ka10ExplicitPing.heartbeatIntervalMs, 5000);
  assert.ok(ka10ExplicitPing.heartbeatIntervalMs + ka10ExplicitPing.pingTimeoutMs <= 15_000);

  const ka1 = inspectTimers(
    new MqttWsClient({ url: "ws://broker.example/mqtt", clientId: "ka-1", keepaliveSec: 1 }),
  );
  assert.equal(ka1.heartbeatIntervalMs, 1000);
  assert.equal(ka1.pingTimeoutMs, 500);
  assert.ok(ka1.heartbeatIntervalMs + ka1.pingTimeoutMs <= 1500);

  let sockKa0!: FakeMqttSocket;
  const ka0Client = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "ka-0",
    keepaliveSec: 0,
    socketFactory: () => {
      sockKa0 = new FakeMqttSocket();
      return sockKa0;
    },
  });
  assert.equal(inspectTimers(ka0Client).heartbeatIntervalMs, 0);
  const ka0Conn = ka0Client.connect(1000);
  sockKa0.fireOpen();
  sockKa0.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await ka0Conn;
  assert.equal(inspectTimers(ka0Client).heartbeatTimer, undefined);
  ka0Client.disconnect();

  // 3) MQTT 3.1.1 state machine: CONNACK gating, pre-CONNACK packet rejection, duplicate CONNACK rejection
  let preConnackMsg = 0;
  let preConnackClose = 0;
  let sockPre!: FakeMqttSocket;
  const preClient = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c-pre",
    socketFactory: () => {
      sockPre = new FakeMqttSocket();
      return sockPre;
    },
    onMessage: () => {
      preConnackMsg += 1;
    },
    onClose: () => {
      preConnackClose += 1;
    },
  });
  const preConn = preClient.connect(1000);
  sockPre.fireOpen();
  // Before CONNACK, client must NOT report connected or allow subscribe/publish.
  assert.equal(preClient.isConnected, false);
  await assert.rejects(preClient.subscribe(["a/b"], 1000), /not connected/);
  await assert.rejects(preClient.publish("a/b", utf8Encode("x"), 0, 1000), /not connected/);
  // PUBLISH before CONNACK must fail-close and reject connect().
  sockPre.fireMessage(mqttServerPublish("early/topic", utf8Encode("bad"), 0));
  await assert.rejects(preConn, /before CONNACK/);
  assert.equal(preConnackMsg, 0);
  assert.equal(preConnackClose, 0);
  assert.equal(sockPre.closed, true);

  // Duplicate CONNACK after established connection must fail-close and notify onClose.
  let dupCloseReason = "";
  let sockDup!: FakeMqttSocket;
  const dupClient = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c-dup",
    socketFactory: () => {
      sockDup = new FakeMqttSocket();
      return sockDup;
    },
    onClose: (reason) => {
      dupCloseReason = reason;
    },
  });
  const dupConn = dupClient.connect(1000);
  sockDup.fireOpen();
  sockDup.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await dupConn;
  assert.equal(dupClient.isConnected, true);
  sockDup.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  assert.equal(dupClient.isConnected, false);
  assert.equal(sockDup.closed, true);
  assert.ok(/duplicate CONNACK/.test(dupCloseReason));

  // 4) Decoder & encoder strictness: reserved/illegal types, CONNACK flags, PUBLISH DUP=1 QoS=0, NUL & wildcards
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0x00, 0x00])), /reserved/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0xf0, 0x00])), /reserved/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0x10, 0x00])), /packet type 1/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0x82, 0x00])), /packet type 8/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0xc0, 0x00])), /packet type 12/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0xe0, 0x00])), /packet type 14/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0x20, 0x02, 0x02, 0x00])), /CONNACK/);
  assert.throws(() => new MqttPacketDecoder().feed(new Uint8Array([0x20, 0x02, 0x80, 0x00])), /CONNACK/);
  // PUBLISH DUP=1 & QoS=0 (0x38) rejected, while DUP=1 & QoS=1 (0x3a) allowed
  assert.throws(
    () => new MqttPacketDecoder().feed(new Uint8Array([0x38, 0x04, 0x00, 0x01, 0x61, 0x78])),
    /DUP/,
  );
  const dupQos1 = new MqttPacketDecoder().feed(
    new Uint8Array([0x3a, 0x06, 0x00, 0x01, 0x61, 0x00, 0x07, 0x78]),
  );
  assert.equal(dupQos1.length, 1);
  assert.equal(dupQos1[0].type, "publish");
  if (dupQos1[0].type === "publish") {
    assert.equal(dupQos1[0].dup, true);
    assert.equal(dupQos1[0].qos, 1);
    assert.equal(dupQos1[0].packetId, 7);
  }

  // Encoders reject NUL in UTF-8 strings and '+' / '#' wildcards in PUBLISH topics
  assert.throws(() => encodeConnect({ clientId: "bad\u0000id" }), /NUL/);
  assert.throws(() => encodeConnect({ clientId: "ok", username: "u\u0000" }), /NUL/);
  assert.throws(
    () => encodeSubscribe(1, [{ topic: "a/\u0000/b", qos: 1 }]),
    /NUL/,
  );
  assert.throws(
    () => encodePublish({ topic: "a/\u0000", payload: new Uint8Array(0), qos: 0 }),
    /NUL/,
  );
  assert.throws(
    () => encodePublish({ topic: "a/+/b", payload: new Uint8Array(0), qos: 0 }),
    /wildcards/,
  );
  assert.throws(
    () => encodePublish({ topic: "a/#", payload: new Uint8Array(0), qos: 0 }),
    /wildcards/,
  );
  // SUBSCRIBE topic filters must still allow '+' and '#'
  assert.equal(
    encodeSubscribe(1, [
      { topic: "opslet/+/c/#", qos: 1 },
    ])[0],
    0x82,
  );

  // 5) publish() backpressure wait must reject immediately if ws is replaced by reconnect
  const sockets: FakeMqttSocket[] = [];
  const bpClient = new MqttWsClient({
    url: "ws://broker.example/mqtt",
    clientId: "c-bp",
    publishHighWaterBytes: 16,
    socketFactory: () => {
      const s = new FakeMqttSocket();
      sockets.push(s);
      return s;
    },
  });
  const bpConn1 = bpClient.connect(1000);
  const bpSock1 = sockets[0];
  bpSock1.fireOpen();
  bpSock1.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await bpConn1;

  bpSock1.bufferedAmount = 1024;
  const stalePubQos1 = bpClient.publish("old/q1", utf8Encode("stale1"), 1, 1000);
  const stalePubQos0 = bpClient.publish("old/q0", utf8Encode("stale0"), 0, 1000);
  // Disconnect old socket and immediately reconnect on the same client instance
  bpSock1.fireClose(1006, "dropped");
  const bpConn2 = bpClient.connect(1000);
  const bpSock2 = sockets[1];
  bpSock2.fireOpen();
  bpSock2.fireMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
  await bpConn2;

  const keepAlive = setTimeout(() => {}, 200);
  try {
    await Promise.all([
      assert.rejects(stalePubQos1, /not connected/),
      assert.rejects(stalePubQos0, /not connected/),
    ]);
  } finally {
    clearTimeout(keepAlive);
  }
  // New socket must only have received CONNECT, never the stale publishes from sock1
  assert.equal(bpSock2.sent.length, 1);
  assert.equal(bpSock2.sent[0][0], 0x10);
  bpClient.disconnect();
});

test("MqttChannel resets SecSession before clearing or replacing in cleanup, performHandshake, and handleClosed", async () => {
  const sk = "mqtt-reset-sk-0123456789abcdef";
  const skBytes = utf8Encode(sk);
  const channelId = "mqtt:opslet/node1/c/c-mqttreset000000000000000";
  const aadDown = "mqtt:c2a:opslet/node1/c/c-mqttreset000000000000000/ctrl/down";
  const aadUp = "mqtt:a2c:opslet/node1/c/c-mqttreset000000000000000/ctrl/up";

  const makeReadySec = (): {
    sec: SecSession;
    kC2a: Uint8Array;
    kA2c: Uint8Array;
    resetCount: () => number;
  } => {
    const sec = new SecSession({ encrypt: true });
    const initPkt = sec.buildInit(sk, aadDown, "node1");
    const initRec = peekRecord(initPkt);
    assert.ok(initRec);
    const nonceInit = initRec.payload.subarray(0, 16);
    const nonceResp = new Uint8Array(16).fill(0x33);
    const keys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, true);
    const respPayload = new Uint8Array(32);
    respPayload.set(nonceInit, 0);
    respPayload.set(nonceResp, 16);
    const respPkt = sealRecord(
      RecType.AUTH_RESP,
      keys.sid,
      0n,
      skBytes,
      aadUp,
      respPayload,
      SEC_VER_ALG_AEAD,
    );
    assert.equal(sec.handleResp(sk, aadUp, channelId, respPkt), true);
    const active = (sec as unknown as { active: { kC2a: Uint8Array; kA2c: Uint8Array } | null })
      .active;
    assert.ok(active !== null);
    const kC2a = active.kC2a;
    const kA2c = active.kA2c;
    assert.ok(kC2a.some((b) => b !== 0) && kA2c.some((b) => b !== 0));
    let resets = 0;
    const origReset = sec.reset.bind(sec);
    sec.reset = () => {
      resets += 1;
      origReset();
    };
    return { sec, kC2a, kA2c, resetCount: () => resets };
  };

  const closedReasons: string[] = [];
  const host: MqttChannelHost = {
    endpoint: "mqtt://broker.example:1883",
    token: sk,
    timeoutMs: 5000,
    encrypt: true,
    getConnectEpoch: () => 1,
    isConnectStale: () => false,
    isManualClose: () => false,
    isActiveMqtt: () => true,
    onActivity: () => {},
    onEnvelope: () => {},
    onFrame: () => {},
    onResetPending: () => {},
    rpc: async () => ({}),
    onRecoveredInfo: () => {},
    onTransportFailed: () => {},
    onClosed: (reason) => {
      closedReasons.push(reason);
    },
  };

  const ch = new MqttChannel(host);
  type MqttChannelInternals = {
    client?: { isConnected: boolean; publish: () => Promise<void>; disconnect: () => void };
    sec?: SecSession;
    aadCtrlDown: string;
    topicCtrlDown: string;
    _nodeId: string;
    performHandshake(epoch: number, resetSession: boolean): Promise<void>;
    handleClosed(reason: string): void;
  };
  const internals = ch as unknown as MqttChannelInternals;
  internals.aadCtrlDown = aadDown;
  internals.topicCtrlDown = "opslet/node1/c/c-mqttreset000000000000000/ctrl/down";
  internals._nodeId = "node1";

  // 1) cleanup() resets active sec before clearing
  const s1 = makeReadySec();
  internals.sec = s1.sec;
  ch.cleanup();
  assert.equal(s1.resetCount(), 1);
  assert.equal(s1.kC2a.every((b) => b === 0), true);
  assert.equal(s1.kA2c.every((b) => b === 0), true);
  assert.equal(internals.sec, undefined);

  // 2) performHandshake(..., true) resets old sec before replacing it
  const s2 = makeReadySec();
  internals.sec = s2.sec;
  internals.client = {
    isConnected: true,
    publish: async () => {},
    disconnect: () => {},
  };
  const hsPromise = internals.performHandshake(1, true);
  assert.equal(s2.resetCount(), 1);
  assert.equal(s2.kC2a.every((b) => b === 0), true);
  assert.equal(s2.kA2c.every((b) => b === 0), true);
  assert.ok(internals.sec && internals.sec !== s2.sec);
  // Clean up timers & reject pending handshake waiter cleanly
  ch.cleanup();
  await assert.rejects(hsPromise, /closed/);

  // 3) handleClosed() resets active sec before clearing
  const s3 = makeReadySec();
  internals.sec = s3.sec;
  internals.handleClosed("broker dropped");
  assert.equal(s3.resetCount(), 1);
  assert.equal(s3.kC2a.every((b) => b === 0), true);
  assert.equal(s3.kA2c.every((b) => b === 0), true);
  assert.equal(internals.sec, undefined);
  assert.deepEqual(closedReasons, ["broker dropped"]);
});
