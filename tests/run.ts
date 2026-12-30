// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  buildHttpBase,
  buildWsUrl,
  NodeConnection,
  normalizeRemotePath,
  parseLocalEnvCommand,
  parseOctalMode,
  PWD_MARKER,
  PwdStreamFilter,
  RemoteExecHandle,
  wrapScriptWithPwdTrap,
} from "../src/client/nodeConnection.ts";
import { setLocale } from "../src/i18n/index.ts";
import {
  decodeFrameOne,
  encodeFrame,
  encodeFrameHeader,
  ErrorCode,
  FLAG_ACK,
  FLAG_EOF,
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
import {
  bytesToHex,
  encodeSha256BitLength,
  hashBlobStreaming,
  Sha256,
  sha256Hex,
} from "../src/proto/sha256.ts";
import {
  aeadOpen,
  aeadSeal,
  ChaCha20Stream,
  chacha20Xor,
  deriveHttpReqKey,
  deriveHttpRespKey,
  deriveSessionKeys,
  EMPTY_SHA256_HEX,
  hmacSha256,
  openMqttStatus,
  peekRecord,
  RecType,
  ReplayWindow,
  sealMqttStatus,
  sealRecord,
  sealRecordAead,
  SEC_OVERHEAD,
  SEC_STATUS_MAX_SIZE,
  SEC_VER_ALG,
  SEC_VER_ALG_AEAD,
  signHttpReq,
  signHttpResp,
  verifyRecordMac,
  SecSession,
} from "../src/proto/sec.ts";
import {
  buildMqttWsUrl,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePuback,
  encodePublish,
  generateCtrlId,
  isValidCtrlId,
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId as isValidMqttNodeId,
  MQTT_MAX_RX_BUFFER_BYTES,
  MqttPacketDecoder,
  MqttWsClient,
  type MqttWebSocketLike,
} from "../src/proto/mqtt.ts";
import {
  addNode,
  appendSegment,
  exportNodesJson,
  findDuplicateNode,
  getFullExecLog,
  getNodeTargetKey,
  importNodesJson,
  MAX_DISPLAY_BYTES,
  previewImportNodesJson,
  removeNode,
  updateNode,
  useNodeStore,
  type ExecHistoryRecord,
} from "../src/stores/nodeStore.ts";
import { parseAddNodeHash } from "../src/utils/urlPrefill.ts";

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function abFromBytes(bytes: Uint8Array): ArrayBuffer {
  const copy = bytes.slice();
  return copy.buffer as ArrayBuffer;
}

function mqttSkipRemainingLen(pkt: Uint8Array): number {
  let off = 1;
  while (off < pkt.length && (pkt[off] & 0x80) !== 0) off += 1;
  return off + 1;
}

function mqttPacketIdAfterHeader(pkt: Uint8Array): number {
  const off = mqttSkipRemainingLen(pkt);
  return ((pkt[off] << 8) | pkt[off + 1]) & 0xffff;
}

function mqttPublishPacketId(pkt: Uint8Array): number {
  let off = mqttSkipRemainingLen(pkt);
  const tlen = (pkt[off] << 8) | pkt[off + 1];
  off += 2 + tlen;
  return ((pkt[off] << 8) | pkt[off + 1]) & 0xffff;
}

class FakeMqttSocket implements MqttWebSocketLike {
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

function mqttServerPublish(topic: string, payload: Uint8Array, qos: 0 | 1, packetId?: number): Uint8Array {
  return encodePublish({ topic, payload, qos, packetId });
}

async function main(): Promise<void> {
  console.log("Running Opslet Web Console unit tests...");

  await test("sha256 standard FIPS 180-4 vectors", () => {
    assert.equal(
      sha256Hex(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(
      sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assert.equal(
      sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    // 1,000,000 'a' characters (multi-chunk)
    const h = new Sha256();
    const block = new Uint8Array(1000).fill(0x61);
    for (let i = 0; i < 1000; i += 1) {
      h.update(block);
    }
    assert.equal(
      h.digestHex(),
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
    // Idempotent digest() call
    assert.equal(
      h.digestHex(),
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });

  await test("sha256 streaming multi-chunk & >1MB random buffer parity with node:crypto", async () => {
    const raw = crypto.randomBytes(1_234_567);
    const expected = crypto.createHash("sha256").update(raw).digest("hex");

    // Odd chunk sizes crossing 64B boundaries
    const h = new Sha256();
    const sizes = [1, 7, 55, 56, 63, 64, 65, 127, 4093, 65536];
    let pos = 0;
    let si = 0;
    while (pos < raw.length) {
      const step = sizes[si % sizes.length];
      si += 1;
      const end = Math.min(pos + step, raw.length);
      h.update(raw.subarray(pos, end));
      pos = end;
    }
    assert.equal(h.digestHex(), expected);

    // hashBlobStreaming on >1MB Blob and 0B Blob
    let progressCalls = 0;
    const blobRes = await hashBlobStreaming(new Blob([raw]), 65536, (loaded, total) => {
      progressCalls += 1;
      assert.ok(loaded <= total);
    });
    assert.equal(blobRes.size, raw.length);
    assert.equal(blobRes.sha256, expected);
    assert.ok(progressCalls > 10);

    const emptyRes = await hashBlobStreaming(new Blob([]));
    assert.equal(emptyRes.size, 0);
    assert.equal(
      emptyRes.sha256,
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  await test("sha256 >=512MB 64-bit bit-length encoding & non-zero byteOffset subarrays", () => {
    const cases: Array<[number, number, number]> = [
      [0, 0, 0],
      [0x1fffffff, 0, 0xfffffff8], // 512MB - 1
      [0x20000000, 1, 0], // exact 512MB
      [0x20000001, 1, 8], // 512MB + 1
      [0x40000000, 2, 0], // 1GB
      [0x100000000, 8, 0], // 4GB
      [0x20000007b, 16, 0x3d8], // 8GB + 123 bytes
    ];
    for (const [bytes, expHi, expLo] of cases) {
      const [hi, lo] = encodeSha256BitLength(bytes);
      assert.equal(hi, expHi, `hi mismatch for ${bytes}`);
      assert.equal(lo, expLo, `lo mismatch for ${bytes}`);
      const big = BigInt(bytes) * 8n;
      assert.equal(BigInt(hi), big >> 32n);
      assert.equal(BigInt(lo), big & 0xffffffffn);
    }

    // Non-zero byteOffset subarray with poisoned prefix/suffix bytes
    const backing = new Uint8Array(4096).fill(0xee);
    const inner = crypto.randomBytes(517);
    backing.set(inner, 13);
    const slice = backing.subarray(13, 13 + inner.length);
    assert.equal(slice.byteOffset, 13);
    const expected = crypto.createHash("sha256").update(inner).digest("hex");
    assert.equal(sha256Hex(slice), expected);

    // Streaming with non-zero byteOffset subarrays of odd sizes
    const h = new Sha256();
    h.update(backing.subarray(13, 13 + 19));
    h.update(backing.subarray(13 + 19, 13 + 19 + 193));
    h.update(backing.subarray(13 + 19 + 193, 13 + inner.length));
    assert.equal(h.digestHex(), expected);
  });

  await test("protocol 16B golden test vector & FrameDecoder sticky/split packets", () => {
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

  await test("protocol malformed frame & envelope rejection", () => {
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
  });

  await test("RemoteExecHandle cross-frame Chinese UTF-8 + PwdStreamFilter & HTTP ring overflow", async () => {
    // Split multi-byte UTF-8 (Chinese 3B + emoji 4B) and __OPSLET_PWD__ across 1-2B binary frames
    const text = `开始输出：中文测试🚀完成\n第二行无换行${PWD_MARKER}/tmp/中文 路径/测试\n`;
    const rawBytes = utf8Encode(text);

    let stripped = "";
    const pwdFilter = new PwdStreamFilter((t) => {
      stripped += t;
    });
    const handle = new RemoteExecHandle({
      taskId: "t-utf8",
      streamId: 77,
      transport: "ws",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onStdout: (t) => pwdFilter.feed(t),
    });

    // Feed 1 byte per binary frame (maximum UTF-8 boundary stress)
    let seq = 0;
    for (let i = 0; i < rawBytes.length; i += 1) {
      handle.onFrame({
        ver: 1,
        flags: 0,
        kind: StreamKind.STDOUT,
        streamId: 77,
        seq: seq++,
        payload: rawBytes.subarray(i, i + 1),
      });
    }
    handle.onFrame({
      ver: 1,
      flags: FLAG_EOF,
      kind: StreamKind.STDOUT,
      streamId: 77,
      seq: seq++,
      payload: new Uint8Array(0),
    });
    handle.onExit({ task_id: "t-utf8", stream_id: 77, exit_code: 0, reason: "ok", duration_ms: 5 });

    const res = await handle.wait();
    pwdFilter.flush();
    assert.equal(res.exitCode, 0);
    assert.equal(stripped, "开始输出：中文测试🚀完成\n第二行无换行");
    assert.ok(!stripped.includes("\ufffd"), "must not contain UTF-8 replacement char");
    assert.ok(!stripped.includes("__OPSLET_PWD__"), "must not leak pwd marker");
    assert.equal(pwdFilter.cwd, "/tmp/中文 路径/测试");

    // HTTP log poller ring-buffer overflow detection & disconnect cancellation
    let cleaned = false;
    let pollCalls = 0;
    const httpHandle = new RemoteExecHandle({
      taskId: "t-ring",
      streamId: 0,
      transport: "http",
      rpcFn: async () => ({ reason: "ok", exit_code: 0 }),
      expectEofFrame: false,
      onCleanup: () => {
        cleaned = true;
      },
    });
    httpHandle.startHttpLogPoller(async (_id, off) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        assert.equal(off, 0);
        // Simulate server ring buffer overflow: base jumped to 65536
        return {
          task_id: "t-ring",
          offset: 65536,
          next_offset: 65541,
          eof: true,
          status: "exited",
          exit_code: 0,
          data: "tail\n",
        };
      }
      throw new Error("should not poll again");
    }, 50);
    const httpRes = await httpHandle.wait();
    assert.equal(httpRes.stdout, "tail\n");
    assert.equal(httpRes.truncated, true);
    assert.equal(cleaned, true);

    // Verify disconnect immediately cancels sleeping HTTP log poller
    let cancelCleaned = false;
    const cancelHandle = new RemoteExecHandle({
      taskId: "t-cancel",
      streamId: 0,
      transport: "http",
      rpcFn: async () => ({}),
      expectEofFrame: false,
      onCleanup: () => {
        cancelCleaned = true;
      },
    });
    cancelHandle.startHttpLogPoller(async (_id, _off, _lim, sig) => {
      assert.equal(sig.aborted, false);
      return { task_id: "t-cancel", offset: 0, next_offset: 0, eof: false, status: "running", data: "" };
    }, 60000);
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    cancelHandle.onDisconnect("node disconnected");
    await assert.rejects(() => cancelHandle.wait(), /node disconnected/);
    assert.ok(Date.now() - t0 < 500, "disconnect must wake sleeping poller immediately");
    assert.equal(cancelCleaned, true);
  });

  await test("nodeStore 512KB UTF-8 window truncation & strict JSON import/export validation", () => {
    // 512KB window with 3-byte Chinese + 4-byte emoji (no lone surrogates, exact byte cap)
    const rec: ExecHistoryRecord = {
      id: "test-utf8-win",
      command: "yes 中文🚀",
      isScript: false,
      cwd: "/",
      startedAt: Date.now(),
      status: "running",
      stdinOpen: false,
      segments: [],
      displayBytes: 0,
      totalBytes: 0,
      truncated: false,
    };
    const unit = "中文测试🚀\n"; // 4*3 + 4 + 1 = 17 UTF-8 bytes
    const chunk = unit.repeat(1000); // 17,000 bytes
    for (let i = 0; i < 40; i += 1) {
      appendSegment(rec, "stdout", chunk);
    }
    assert.equal(rec.truncated, true);
    assert.equal(rec.totalBytes, 40 * 17000);
    assert.ok(rec.displayBytes <= MAX_DISPLAY_BYTES);
    const rendered = rec.segments.map((s) => s.text).join("");
    assert.equal(Buffer.byteLength(rendered, "utf8"), rec.displayBytes);
    // Ensure no unpaired UTF-16 surrogates introduced by trimming
    for (let i = 0; i < rendered.length; i += 1) {
      const code = rendered.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = rendered.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate");
        i += 1;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), "unpaired low surrogate");
      }
    }
    assert.equal(Buffer.byteLength(getFullExecLog(rec.id), "utf8"), 40 * 17000);

    // Export token stripping & strict import validation
    const { nodes } = useNodeStore();
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
    const n1 = addNode({
      name: "Node-A",
      group: "Edge",
      endpoint: "http://127.0.0.1:8380",
      token: "super-secret-token",
      preferTransport: "auto",
    });

    const exportedNoToken = JSON.parse(exportNodesJson(false));
    assert.equal(exportedNoToken.nodes.length, 1);
    assert.equal(exportedNoToken.nodes[0].token, "");

    const exportedWithToken = JSON.parse(exportNodesJson(true));
    assert.equal(exportedWithToken.nodes[0].token, "super-secret-token");

    // Malformed imports must throw and must NOT corrupt existing store state
    const badPayloads = [
      "null",
      "{}",
      '[{"endpoint":"http://127.0.0.1:8380","id":"__proto__"}]',
      '[{"endpoint":"http://127.0.0.1:8380","id":"constructor"}]',
      '[{"endpoint":"javascript:alert(1)"}]',
      '[{"endpoint":"ftp://127.0.0.1:21"}]',
      '[{"endpoint":"http://127.0.0.1:8380","token":123}]',
      '[{"endpoint":"http://127.0.0.1:8380","preferTransport":"mqtt"}]',
      '[[]]',
      '[{"id":"dup","endpoint":"http://127.0.0.1:8380"},{"id":"dup","endpoint":"http://127.0.0.1:8381"}]',
    ];
    for (const bad of badPayloads) {
      assert.throws(() => importNodesJson(bad, "replace"), `expected throw for ${bad}`);
    }
    assert.equal(nodes.value.length, 1);
    assert.equal(nodes.value[0].id, n1.id);
    assert.equal(nodes.value[0].token, "super-secret-token");

    removeNode(n1.id);
  });

  await test("PwdStreamFilter strips __OPSLET_PWD__ across arbitrary chunk boundaries", () => {
    const raw = `hello\n__OPSLET_FOO\n\n${PWD_MARKER.slice(1)}/var/log/opslet\nworld`;
    // Note: raw has `\n` before `__OPSLET_PWD__:/var/log/opslet\n`
    let collected = "";
    const filter = new PwdStreamFilter((t) => {
      collected += t;
    });
    // Feed 1 char at a time to stress-test every state transition
    for (let i = 0; i < raw.length; i += 1) {
      filter.feed(raw[i]);
    }
    filter.flush();
    assert.equal(filter.cwd, "/var/log/opslet");
    assert.equal(collected, "hello\n__OPSLET_FOO\nworld");
    assert.ok(!collected.includes("__OPSLET_PWD__"));

    // Verify EOF without trailing newline still captures absolute path
    let collected2 = "";
    const filter2 = new PwdStreamFilter((t) => {
      collected2 += t;
    });
    filter2.feed("ok\n__OPSLET_");
    filter2.feed("PWD__:/tmp/sub\r");
    filter2.flush();
    assert.equal(filter2.cwd, "/tmp/sub");
    assert.equal(collected2, "ok");

    // Verify wrapScriptWithPwdTrap format
    const wrapped = wrapScriptWithPwdTrap("cd /tmp", 7);
    assert.ok(wrapped.includes("trap '__opslet_ec=$?;"));
    assert.ok(wrapped.includes("(exit 7)\n"));
    assert.ok(wrapped.includes("cd /tmp\n"));
  });

  await test("local env parser, octal mode parser, path & URL builders", () => {
    const exp = parseLocalEnvCommand('export FOO=bar BAZ="hello world"');
    assert.deepEqual(exp, {
      kind: "export",
      pairs: [
        { key: "FOO", value: "bar" },
        { key: "BAZ", value: "hello world" },
      ],
    });
    assert.deepEqual(parseLocalEnvCommand("unset FOO BAZ"), {
      kind: "unset",
      keys: ["FOO", "BAZ"],
    });
    assert.equal(parseLocalEnvCommand("export A=1; echo hi"), null);

    assert.equal(parseOctalMode("0755"), 493);
    assert.equal(parseOctalMode("0644"), 420);
    assert.equal(parseOctalMode(""), undefined);
    assert.throws(() => parseOctalMode("0899"), (e: unknown) => {
      return e instanceof Error && (e as { code?: number }).code === ErrorCode.BAD_REQUEST;
    });

    assert.equal(normalizeRemotePath("/home/user", "../etc/hosts"), "/home/etc/hosts");
    assert.equal(normalizeRemotePath("/tmp", "a/./b.bin"), "/tmp/a/b.bin");
    assert.equal(normalizeRemotePath("/tmp", "/var/log/a"), "/var/log/a");

    assert.equal(
      buildWsUrl("http://192.168.1.1:8380", "sec+ret/1"),
      "ws://192.168.1.1:8380/v1/ws",
    );
    assert.equal(buildHttpBase("ws://192.168.1.1:8380/v1/ws"), "http://192.168.1.1:8380");
  });

  await test("pure-TS HMAC-SHA256, HKDF-SHA256, HTTP signing, record layer & 64-bit ReplayWindow parity with node:crypto", () => {
    const key = "test-secret-key-0123456789-abcdefghijklmnopqrstuvwxyz-long-key-over-64-bytes-check";
    const msg = "opslet-hmac-parity-test";
    const expectedHmac = crypto.createHmac("sha256", key).update(msg).digest("hex");
    assert.equal(bytesToHex(hmacSha256(key, msg)), expectedHmac);

    const nInit = new Uint8Array(16).fill(0x11);
    const nResp = new Uint8Array(16).fill(0x22);
    const derived = deriveSessionKeys("sk-demo", nInit, nResp, "ws-dir");
    const nodeOkm = Buffer.from(
      crypto.hkdfSync("sha256", Buffer.from("sk-demo"), Buffer.concat([nInit, nResp]), Buffer.from("opslet-sec-v1|ws-dir"), 72),
    );
    const expectedSid = nodeOkm.readBigUInt64BE(0) || 1n;
    assert.equal(derived.sid, expectedSid);
    assert.equal(bytesToHex(derived.kC2a), nodeOkm.subarray(8, 40).toString("hex"));
    assert.equal(bytesToHex(derived.kA2c), nodeOkm.subarray(40, 72).toString("hex"));

    const reqSig = signHttpReq(
      "sk-demo",
      "POST",
      "/v1/rpc",
      "",
      "",
      1700000000000,
      "00112233445566778899aabbccddeeff",
      EMPTY_SHA256_HEX,
    );
    const expReqSig = crypto
      .createHmac("sha256", "sk-demo")
      .update(
        `opslet-http-req-v1\nPOST\n/v1/rpc\n\n\n1700000000000\n00112233445566778899aabbccddeeff\n${EMPTY_SHA256_HEX}`,
      )
      .digest("hex");
    assert.equal(reqSig, expReqSig);

    const respSig = signHttpResp(
      "sk-demo",
      200,
      "POST",
      "/v1/rpc",
      "",
      "",
      "00112233445566778899aabbccddeeff",
      1700000000123,
      "ffeeddccbbaa99887766554433221100",
      EMPTY_SHA256_HEX,
    );
    const expRespSig = crypto
      .createHmac("sha256", "sk-demo")
      .update(
        `opslet-http-resp-v1\n200\nPOST\n/v1/rpc\n\n\n00112233445566778899aabbccddeeff\n1700000000123\nffeeddccbbaa99887766554433221100\n${EMPTY_SHA256_HEX}`,
      )
      .digest("hex");
    assert.equal(respSig, expRespSig);

    // 20B outer security record roundtrip & tamper rejection
    const sealed = sealRecord(
      RecType.DATA_CTRL,
      derived.sid,
      1n,
      derived.kC2a,
      "ws-dir:c2a",
      utf8Encode('{"v":1}'),
    );
    const rec = peekRecord(sealed);
    assert.ok(rec !== null);
    assert.equal(rec.flags, RecType.DATA_CTRL);
    assert.equal(rec.sid, derived.sid);
    assert.equal(rec.seq, 1n);
    assert.equal(verifyRecordMac(sealed, derived.kC2a, "ws-dir:c2a"), true);
    assert.equal(verifyRecordMac(sealed, derived.kC2a, "ws-dir:a2c"), false);
    const tampered = sealed.slice();
    tampered[20] ^= 0x01;
    assert.equal(verifyRecordMac(tampered, derived.kC2a, "ws-dir:c2a"), false);

    // 64-bit sliding replay window boundary tests
    const win = new ReplayWindow();
    assert.equal(win.check(0n), false);
    assert.equal(win.check(1n), true);
    win.accept(1n);
    assert.equal(win.check(1n), false);
    win.accept(65n);
    assert.equal(win.check(1n), false); // diff == 64 -> outside window
    assert.equal(win.check(2n), true); // diff == 63 -> inside window
    win.accept(2n);
    assert.equal(win.check(2n), false);
  });

  await test("mqtt validators, endpoint URL builder and ctrl id generation", () => {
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

  await test("mqtt packet decoder sticky packets, byte-by-byte large PUBLISH and malformed guards", () => {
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

  await test("MqttWsClient CONNACK/SUBACK/PUBACK/PUBLISH flows with injected fake socket", async () => {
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

  await test("MqttWsClient rejects CONNACK 0x04/0x05 and SUBACK 0x80", async () => {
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

  await test("MqttWsClient connect-phase protocol error suppresses onClose, Blob guards, and packetId skipping", async () => {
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

  await test("SecSession activeSid, verifyReset and cross-ctrl_id AAD isolation", () => {
    const sk = "mqtt-test-sk-0123456789";
    const keyBytes = utf8Encode(sk);
    const ctrlA = "c-aaaaaaaaaaaaaaaaaaaaaaaa";
    const ctrlB = "c-bbbbbbbbbbbbbbbbbbbbbbbb";
    const channelA = `mqtt:opslet/node1/c/${ctrlA}`;
    const aadDownA = `mqtt:c2a:opslet/node1/c/${ctrlA}/ctrl/down`;
    const aadUpA = `mqtt:a2c:opslet/node1/c/${ctrlA}/ctrl/up`;
    const aadUpB = `mqtt:a2c:opslet/node1/c/${ctrlB}/ctrl/up`;
    const aadDownB = `mqtt:c2a:opslet/node1/c/${ctrlB}/ctrl/down`;

    const secA = new SecSession();
    assert.equal(secA.activeSid, 0n);
    assert.equal(secA.isReady, false);
    const initPkt = secA.buildInit(sk, aadDownA, "node1");
    const initRec = peekRecord(initPkt);
    assert.ok(initRec);
    const nonceInit = initRec.payload.subarray(0, 16);
    const nonceResp = new Uint8Array(16).fill(0x42);
    const derived = deriveSessionKeys(sk, nonceInit, nonceResp, channelA);
    const respPayload = new Uint8Array(32);
    respPayload.set(nonceInit, 0);
    respPayload.set(nonceResp, 16);
    const respPkt = sealRecord(
      RecType.AUTH_RESP,
      derived.sid,
      0n,
      keyBytes,
      aadUpA,
      respPayload,
    );
    assert.equal(secA.handleResp(sk, aadUpA, channelA, respPkt), true);
    assert.equal(secA.activeSid, derived.sid);
    assert.equal(secA.isReady, true);

    const resetSeed = new Uint8Array(16).fill(0x55);
    const resetPkt = sealRecord(RecType.AUTH_RESET, derived.sid, 0n, keyBytes, aadUpA, resetSeed);
    assert.equal(resetPkt.byteLength, 52);
    assert.equal(secA.verifyReset(sk, aadUpA, resetPkt), true);
    assert.equal(secA.verifyReset(sk, aadUpB, resetPkt), false);
    assert.equal(secA.verifyReset("wrong-sk", aadUpA, resetPkt), false);

    const wrongSidPkt = sealRecord(
      RecType.AUTH_RESET,
      derived.sid + 1n,
      0n,
      keyBytes,
      aadUpA,
      resetSeed,
    );
    assert.equal(secA.verifyReset(sk, aadUpA, wrongSidPkt), false);

    const wrongFlagsPkt = sealRecord(
      RecType.DATA_CTRL,
      derived.sid,
      0n,
      keyBytes,
      aadUpA,
      resetSeed,
    );
    assert.equal(secA.verifyReset(sk, aadUpA, wrongFlagsPkt), false);
    assert.equal(secA.verifyReset(sk, aadUpA, resetPkt.slice(0, 51)), false);
    const longer = new Uint8Array(53);
    longer.set(resetPkt, 0);
    assert.equal(secA.verifyReset(sk, aadUpA, longer), false);

    // Cross ctrl_id isolation for DATA_CTRL AAD.
    const serverData = sealRecord(
      RecType.DATA_CTRL,
      derived.sid,
      1n,
      derived.kA2c,
      aadUpA,
      utf8Encode('{"type":"resp"}'),
    );
    assert.equal(secA.unwrapData(aadUpB, serverData).ok, false);
    assert.equal(secA.unwrapData(aadUpA, serverData).ok, true);

    // Wrap-side AAD mismatch check.
    const outbound = secA.wrapData(RecType.DATA_CTRL, aadDownA, utf8Encode("hi"));
    assert.equal(verifyRecordMac(outbound.pkt, derived.kC2a, aadDownA), true);
    assert.equal(verifyRecordMac(outbound.pkt, derived.kC2a, aadDownB), false);
  });

  await test("nodeStore mqtt credential redaction, export/import validation", () => {
    const g = globalThis as unknown as { localStorage?: unknown };
    const original = g.localStorage;
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, String(v));
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: fakeStorage,
      configurable: true,
      writable: true,
    });
    const created = addNode({
      name: "mqtt-node",
      endpoint: "ws://127.0.0.1:9001/mqtt",
      token: "secret-token",
      rememberToken: false,
      preferTransport: "mqtt",
      mqttNodeId: "router-01",
      mqttPrefix: "opslet",
      mqttUsername: "user1",
      mqttPassword: "secret-pass",
    });
    try {
      const rawPersisted = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
        Record<string, unknown>
      >;
      const persisted = rawPersisted.find((n) => n.id === created.id);
      assert.ok(persisted);
      assert.equal(persisted.token, "");
      assert.equal(persisted.mqttPassword, "");
      assert.equal(persisted.mqttNodeId, "router-01");
      assert.equal(persisted.preferTransport, "mqtt");

      const expFalse = JSON.parse(exportNodesJson(false)) as {
        nodes: Array<Record<string, unknown>>;
      };
      const nodeFalse = expFalse.nodes.find((n) => n.id === created.id);
      assert.equal(nodeFalse?.token, "");
      assert.equal(nodeFalse?.mqttPassword, "");

      const expTrue = JSON.parse(exportNodesJson(true)) as {
        nodes: Array<Record<string, unknown>>;
      };
      const nodeTrue = expTrue.nodes.find((n) => n.id === created.id);
      assert.equal(nodeTrue?.token, "secret-token");
      assert.equal(nodeTrue?.mqttPassword, "secret-pass");

      const importRes = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: "imp-mqtt-1",
              name: "Imported MQTT",
              endpoint: "wss://broker.example.com:8084/mqtt",
              token: "imp-token",
              preferTransport: "mqtt",
              mqttNodeId: "node-9",
              mqttPrefix: "corp/opslet",
              mqttUsername: "u",
              mqttPassword: "imp-pass",
            },
          ],
        }),
        "merge",
      );
      assert.equal(importRes.added, 1);
      const { nodes } = useNodeStore();
      const imported = nodes.value.find((n) => n.id === "imp-mqtt-1");
      assert.ok(imported);
      assert.equal(imported.rememberToken, false);
      assert.equal(imported.mqttPassword, "imp-pass");
      assert.equal(imported.mqttNodeId, "node-9");
      const rawAfterImport = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
        Record<string, unknown>
      >;
      const persistedImported = rawAfterImport.find((n) => n.id === "imp-mqtt-1");
      assert.equal(persistedImported?.mqttPassword, "");

      // Merge import with empty mqttPassword must preserve existing mqttPassword
      const mergeRes = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: "imp-mqtt-1",
              name: "Imported MQTT Updated",
              endpoint: "wss://broker.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "node-9",
              mqttPrefix: "corp/opslet",
              mqttUsername: "u",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mergeRes.updated, 1);
      const afterMerge = nodes.value.find((n) => n.id === "imp-mqtt-1");
      assert.equal(afterMerge?.token, "imp-token");
      assert.equal(afterMerge?.mqttPassword, "imp-pass");

      // Password without username must be rejected in addNode and importNodesJson
      setLocale("en", false);
      assert.throws(
        () =>
          addNode({
            name: "bad-pass-only",
            endpoint: "ws://127.0.0.1:9001/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "n1",
            mqttPassword: "secret",
          }),
        /username/i,
      );
      assert.throws(
        () =>
          importNodesJson(
            JSON.stringify({
              nodes: [
                {
                  id: "bad4",
                  name: "bad",
                  endpoint: "ws://127.0.0.1:9001/mqtt",
                  preferTransport: "mqtt",
                  mqttNodeId: "n1",
                  mqttPassword: "secret",
                },
              ],
            }),
            "merge",
          ),
        /mqttUsername/,
      );

      assert.throws(
        () =>
          importNodesJson(
            JSON.stringify({
              nodes: [
                {
                  id: "bad1",
                  name: "bad",
                  endpoint: "http://127.0.0.1:8380",
                  preferTransport: "mqtt",
                  mqttNodeId: "n1",
                },
              ],
            }),
            "merge",
          ),
        /endpoint/,
      );
      assert.throws(
        () =>
          importNodesJson(
            JSON.stringify({
              nodes: [
                {
                  id: "bad2",
                  name: "bad",
                  endpoint: "ws://127.0.0.1:9001/mqtt",
                  preferTransport: "mqtt",
                  mqttNodeId: "bad/id",
                },
              ],
            }),
            "merge",
          ),
        /mqttNodeId/,
      );
      assert.throws(
        () =>
          importNodesJson(
            JSON.stringify({
              nodes: [
                {
                  id: "bad3",
                  name: "bad",
                  endpoint: "ws://127.0.0.1:9001/mqtt",
                  preferTransport: "mqtt",
                  mqttNodeId: "n1",
                  mqttPrefix: "/bad",
                },
              ],
            }),
            "merge",
          ),
        /mqttPrefix/,
      );
      removeNode("imp-mqtt-1");
    } finally {
      removeNode(created.id);
      if (original === undefined) {
        delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          value: original,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  await test("duplicate node guard and import deduplication (direct, MQTT, merge/replace, legacy duplicates)", () => {
    const { nodes } = useNodeStore();
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }

    try {
      // Target key normalization: direct cross-transport, default port, trailing slash, /v1/ws, scheme distinction
      assert.equal(
        getNodeTargetKey({ endpoint: "http://Example.COM:80/", preferTransport: "auto" }),
        getNodeTargetKey({ endpoint: "ws://example.com/v1/ws", preferTransport: "ws" }),
      );
      assert.equal(
        getNodeTargetKey({ endpoint: "127.0.0.1:8380", preferTransport: "http" }),
        getNodeTargetKey({ endpoint: "http://127.0.0.1:8380/", preferTransport: "auto" }),
      );
      assert.ok(
        getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
          getNodeTargetKey({ endpoint: "https://127.0.0.1:8380", preferTransport: "auto" }),
      );

      // Target key normalization: MQTT triple, default prefix, no delimiter collision with '|'
      assert.equal(
        getNodeTargetKey({ endpoint: "127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "r1" }),
        getNodeTargetKey({
          endpoint: "ws://127.0.0.1:9001/mqtt",
          preferTransport: "mqtt",
          mqttNodeId: "r1",
          mqttPrefix: "opslet",
        }),
      );
      assert.ok(
        getNodeTargetKey({
          endpoint: "ws://127.0.0.1:9001/a",
          preferTransport: "mqtt",
          mqttPrefix: "b|c",
          mqttNodeId: "d",
        }) !==
          getNodeTargetKey({
            endpoint: "ws://127.0.0.1:9001/a|b",
            preferTransport: "mqtt",
            mqttPrefix: "c",
            mqttNodeId: "d",
          }),
      );

      // Group scoping: ungrouped vs grouped, different groups, case-sensitive group names
      assert.equal(
        getNodeTargetKey({ group: "  ", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
        getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
      );
      assert.ok(
        getNodeTargetKey({ group: "prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
          getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
      );
      assert.ok(
        getNodeTargetKey({ group: "prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
          getNodeTargetKey({ group: "Prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
      );

      // addNode / updateNode duplicate interception (scoped by group)
      const d1 = addNode({
        name: "Direct-1",
        endpoint: "http://127.0.0.1:8380/",
        token: "tok-1",
        preferTransport: "auto",
      });
      assert.throws(
        () =>
          addNode({
            name: "Direct-dup",
            endpoint: "ws://127.0.0.1:8380/v1/ws",
            token: "tok-2",
            preferTransport: "http",
          }),
        /Direct-1/,
      );
      // Same endpoint in a different group is allowed; duplicate within that same group is blocked
      const d1Prod = addNode({
        name: "Direct-1-prod",
        group: "prod",
        endpoint: "ws://127.0.0.1:8380/v1/ws",
        token: "tok-prod",
        preferTransport: "http",
      });
      assert.throws(
        () =>
          addNode({
            name: "Direct-1-prod-dup",
            group: "prod",
            endpoint: "http://127.0.0.1:8380",
            token: "tok-prod-2",
            preferTransport: "auto",
          }),
        /Direct-1-prod/,
      );
      // Moving a node into another group that already has the same target must be blocked
      assert.throws(() => updateNode(d1Prod.id, { group: "" }), /Direct-1/);
      assert.equal(nodes.value.find((n) => n.id === d1Prod.id)?.group, "prod");
      removeNode(d1Prod.id);

      // Direct and MQTT on different protocols do not collide
      addNode({
        name: "Mqtt-1",
        endpoint: "ws://127.0.0.1:9001/mqtt",
        token: "tok-m1",
        preferTransport: "mqtt",
        mqttNodeId: "node-1",
        mqttPrefix: "opslet",
      });
      assert.throws(
        () =>
          addNode({
            name: "Mqtt-dup",
            endpoint: "127.0.0.1:9001/mqtt",
            token: "tok-m2",
            preferTransport: "mqtt",
            mqttNodeId: "node-1",
          }),
        /Mqtt-1/,
      );
      const m2 = addNode({
        name: "Mqtt-2",
        endpoint: "ws://127.0.0.1:9001/mqtt",
        token: "tok-m2",
        preferTransport: "mqtt",
        mqttNodeId: "node-2",
        mqttPrefix: "opslet",
      });

      // Self update succeeds; colliding update fails without mutating target
      assert.equal(findDuplicateNode({ endpoint: "127.0.0.1:8380", preferTransport: "ws" }, d1.id), null);
      updateNode(m2.id, { name: "Mqtt-2-renamed" });
      assert.throws(() => updateNode(m2.id, { mqttNodeId: "node-1" }), /Mqtt-1/);
      assert.equal(nodes.value.find((n) => n.id === m2.id)?.mqttNodeId, "node-2");

      // Import preview + deduplicated merge (keep existing untouched, keep first internal; allow cross-group)
      const mergePayload = JSON.stringify({
        nodes: [
          { name: "ConflictDirect", endpoint: "127.0.0.1:8380", token: "override", preferTransport: "http" },
          { name: "CrossGroupDirect", group: "edge", endpoint: "127.0.0.1:8380", token: "t-edge", preferTransport: "http" },
          { name: "Fresh-1", endpoint: "http://10.0.0.1:8380", token: "t1", preferTransport: "auto" },
          { name: "Fresh-1-dup", endpoint: "ws://10.0.0.1:8380/v1/ws", token: "t2", preferTransport: "ws" },
          { name: "ConflictMqtt", endpoint: "ws://127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "node-1" },
          {
            id: m2.id,
            name: "Mqtt-2-updated",
            endpoint: "ws://127.0.0.1:9001/mqtt",
            preferTransport: "mqtt",
            mqttNodeId: "node-2",
            mqttPrefix: "opslet",
          },
          // Same id trying to collide with m1 must be flagged and skipped
          {
            id: d1.id,
            name: "Direct-to-Mqtt-conflict",
            endpoint: "ws://127.0.0.1:9001/mqtt",
            preferTransport: "mqtt",
            mqttNodeId: "node-1",
            mqttPrefix: "opslet",
          },
        ],
      });
      const mergePreview = previewImportNodesJson(mergePayload, "merge");
      assert.equal(mergePreview.toAdd, 2);
      assert.equal(mergePreview.toUpdate, 1);
      assert.equal(mergePreview.duplicates.length, 4);
      assert.equal(mergePreview.duplicates[0].reason, "existing");
      assert.equal(mergePreview.duplicates[1].reason, "internal");
      assert.equal(mergePreview.duplicates[2].reason, "existing");
      assert.equal(mergePreview.duplicates[3].reason, "existing");

      const mergeRes = importNodesJson(mergePayload, "merge");
      assert.deepEqual(mergeRes, { added: 2, updated: 1, skipped: 4, snippetsImported: 0 });
      assert.equal(nodes.value.find((n) => n.id === d1.id)?.name, "Direct-1");
      assert.equal(nodes.value.find((n) => n.id === d1.id)?.token, "tok-1");
      assert.equal(nodes.value.find((n) => n.id === m2.id)?.name, "Mqtt-2-updated");
      assert.ok(nodes.value.some((n) => n.name === "CrossGroupDirect" && n.group === "edge"));

      // Legacy duplicate data already in store: merge must neither throw mid-way nor allow new duplicate
      const legacyId = "legacy-dup-b";
      nodes.value.push({
        id: legacyId,
        name: "Direct-1-legacy-dup",
        endpoint: "http://127.0.0.1:8380",
        token: "tok-legacy",
        preferTransport: "auto",
      });
      // Case A: updating d1 at same target must detect conflict with legacyId instead of throwing in updateNode
      const legacySameTargetPayload = JSON.stringify({
        nodes: [
          { name: "Extra-ok", endpoint: "http://10.0.0.9:8380", preferTransport: "auto" },
          { id: d1.id, name: "Direct-1-edit", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" },
        ],
      });
      const legacyPreviewA = previewImportNodesJson(legacySameTargetPayload, "merge");
      assert.equal(legacyPreviewA.toAdd, 1);
      assert.equal(legacyPreviewA.toUpdate, 0);
      assert.equal(legacyPreviewA.duplicates.length, 1);
      assert.equal(legacyPreviewA.duplicates[0].conflictName, "Direct-1-legacy-dup");
      const legacyResA = importNodesJson(legacySameTargetPayload, "merge");
      assert.deepEqual(legacyResA, { added: 1, updated: 0, skipped: 1, snippetsImported: 0 });

      // Case B: migrating d1 away from 8380 while legacyId still occupies 8380 must still block new 8380 node
      const legacyMigratePayload = JSON.stringify({
        nodes: [
          { id: d1.id, name: "Direct-1-moved", endpoint: "http://10.0.0.2:8380", preferTransport: "auto" },
          { name: "Sneaky-dup", endpoint: "http://127.0.0.1:8380", preferTransport: "http" },
        ],
      });
      const legacyPreviewB = previewImportNodesJson(legacyMigratePayload, "merge");
      assert.equal(legacyPreviewB.toUpdate, 1);
      assert.equal(legacyPreviewB.toAdd, 0);
      assert.equal(legacyPreviewB.duplicates.length, 1);
      const legacyResB = importNodesJson(legacyMigratePayload, "merge");
      assert.deepEqual(legacyResB, { added: 0, updated: 1, skipped: 1, snippetsImported: 0 });

      // Replace mode: ignores previous nodes, only deduplicates internal duplicates
      const replacePayload = JSON.stringify({
        nodes: [
          { name: "R1", endpoint: "http://10.1.0.1:8380", preferTransport: "auto" },
          { name: "R1-dup", endpoint: "10.1.0.1:8380/", preferTransport: "http" },
          { name: "R2", endpoint: "ws://127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "n1" },
        ],
      });
      const replacePreview = previewImportNodesJson(replacePayload, "replace");
      assert.equal(replacePreview.toAdd, 2);
      assert.equal(replacePreview.duplicates.length, 1);
      assert.equal(replacePreview.duplicates[0].reason, "internal");
      const replaceRes = importNodesJson(replacePayload, "replace");
      assert.deepEqual(replaceRes, { added: 2, updated: 0, skipped: 1, snippetsImported: 0 });
      assert.equal(nodes.value.length, 2);
    } finally {
      for (const existing of [...nodes.value]) {
        removeNode(existing.id);
      }
    }
  });

  await test("URL hash #add? prefill parsing & validation", () => {
    // Non-#add? hashes are ignored
    for (const ignored of ["", "#", "#section", "#add", "#edit?endpoint=http://127.0.0.1:8380"]) {
      assert.deepEqual(parseAddNodeHash(ignored), { status: "none" });
    }

    // Full MQTT params (URL-encoded values, raw token/pass whitespace preserved, unknown params ignored)
    const fullMqtt = parseAddNodeHash(
      "#add?transport=MQTT&endpoint=wss%3A%2F%2Fbroker.emqx.io%3A8084%2Fmqtt&node=demo-01&prefix=opslet%2Fteam&user=alice&pass=%20p%40ss%20&token=%20tok%2B1%20&name=%20Edge%2001%20&group=edge&extra=ignored",
    );
    assert.deepEqual(fullMqtt, {
      status: "ok",
      prefill: {
        preferTransport: "mqtt",
        endpoint: "wss://broker.emqx.io:8084/mqtt",
        name: "Edge 01",
        group: "edge",
        token: " tok+1 ",
        mqttNodeId: "demo-01",
        mqttPrefix: "opslet/team",
        mqttUsername: "alice",
        mqttPassword: " p@ss ",
      },
    });

    // Infer mqtt when transport is omitted and node is provided; name stays undefined when omitted
    const inferredMqtt = parseAddNodeHash(
      "#add?endpoint=wss://broker.emqx.io:8084/mqtt&node=router-01",
    );
    assert.deepEqual(inferredMqtt, {
      status: "ok",
      prefill: {
        preferTransport: "mqtt",
        endpoint: "wss://broker.emqx.io:8084/mqtt",
        mqttNodeId: "router-01",
      },
    });

    // Infer auto when both transport and node are omitted; ignore MQTT-only params for direct mode
    const directAuto = parseAddNodeHash(
      "#add?endpoint=https://192.168.1.10:8380&prefix=ignored&user=ignored&pass=ignored",
    );
    assert.deepEqual(directAuto, {
      status: "ok",
      prefill: {
        preferTransport: "auto",
        endpoint: "https://192.168.1.10:8380",
      },
    });

    // Explicit non-mqtt ignores node/prefix/user/pass even if over MQTT length limits
    const directWs = parseAddNodeHash(
      `#add?transport=ws&endpoint=ws://10.0.0.2:8380&node=${"a".repeat(200)}&user=u&pass=p`,
    );
    assert.deepEqual(directWs, {
      status: "ok",
      prefill: {
        preferTransport: "ws",
        endpoint: "ws://10.0.0.2:8380",
      },
    });

    // Error cases
    assert.deepEqual(parseAddNodeHash("#add?"), { status: "error", code: "missing_endpoint" });
    assert.deepEqual(parseAddNodeHash("#add?name=test&transport=mqtt"), {
      status: "error",
      code: "missing_endpoint",
    });
    assert.deepEqual(
      parseAddNodeHash("#add?transport=ssh&endpoint=http://127.0.0.1:8380"),
      { status: "error", code: "invalid_transport" },
    );
    assert.deepEqual(
      parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&name=${"n".repeat(257)}`),
      { status: "error", code: "param_too_long" },
    );
    assert.deepEqual(
      parseAddNodeHash(`#add?transport=mqtt&endpoint=wss://b:8084/mqtt&node=${"x".repeat(128)}`),
      { status: "error", code: "param_too_long" },
    );
    assert.deepEqual(
      parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&token=${"t".repeat(4097)}`),
      { status: "error", code: "param_too_long" },
    );

    // Optional encrypt prefill parameter
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=1"), {
      status: "ok",
      prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: true },
    });
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=TRUE"), {
      status: "ok",
      prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: true },
    });
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=0"), {
      status: "ok",
      prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: false },
    });
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=false"), {
      status: "ok",
      prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: false },
    });
    // Empty encrypt param behaves as omitted
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt="), {
      status: "ok",
      prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380" },
    });
    // Invalid encrypt values & pre-trim > 16 length rejection
    assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=yes"), {
      status: "error",
      code: "invalid_encrypt",
    });
    assert.deepEqual(
      parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&encrypt=${"%20".repeat(16)}1`),
      { status: "error", code: "invalid_encrypt" },
    );
  });

  await test("pure-TS RFC 8439 ChaCha20, Poly1305 AEAD, overflow guard & node:crypto parity", () => {
    const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
    const pt = utf8Encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );

    // RFC 8439 Section 2.4.2 ChaCha20 vector
    const ccKey = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const ccNonce = hex("000000000000004a00000000");
    const expCc = hex(
      "6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0b" +
        "f91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d8" +
        "07ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab7793736" +
        "5af90bbf74a35be6b40b8eedf2785e42874d",
    );
    assert.equal(bytesToHex(chacha20Xor(ccKey, ccNonce, pt, 1)), bytesToHex(expCc));

    // Streaming odd chunks must match bit-for-bit
    const st = new ChaCha20Stream(ccKey, ccNonce, 1);
    const out = new Uint8Array(pt.byteLength);
    let off = 0;
    for (const step of [1, 7, 63, 1, 42]) {
      out.set(st.process(pt.subarray(off, off + step)), off);
      off += step;
    }
    st.wipe();
    assert.equal(bytesToHex(out), bytesToHex(expCc));

    // chacha20Xor validates key/nonce even on empty input
    assert.throws(() => chacha20Xor(new Uint8Array(31), ccNonce, new Uint8Array(0)));
    assert.throws(() => chacha20Xor(ccKey, new Uint8Array(11), new Uint8Array(0)));
    assert.equal(chacha20Xor(ccKey, ccNonce, new Uint8Array(0)).byteLength, 0);

    // 32-bit block counter overflow fail-closed guard
    const ov = new ChaCha20Stream(ccKey, ccNonce, 0xffffffff);
    assert.equal(ov.process(new Uint8Array(64)).byteLength, 64);
    assert.throws(() => ov.process(new Uint8Array(1)), /overflow/);
    ov.wipe();

    // RFC 8439 Section 2.8.2 ChaCha20-Poly1305 AEAD vector
    const aKey = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const aNonce = hex("070000004041424344454647");
    const aAad = hex("50515253c0c1c2c3c4c5c6c7");
    const expAeadCt = hex(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
        "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
        "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
        "3ff4def08e4b7a9de576d26586cec64b6116",
    );
    const expAeadTag = hex("1ae10b594f09e26a7e902ecbd0600691");
    const sealed = aeadSeal(aKey, aNonce, aAad, pt);
    assert.equal(bytesToHex(sealed.ciphertext), bytesToHex(expAeadCt));
    assert.equal(bytesToHex(sealed.tag), bytesToHex(expAeadTag));
    const opened = aeadOpen(aKey, aNonce, aAad, sealed.ciphertext, sealed.tag);
    assert.ok(opened !== null);
    assert.equal(bytesToHex(opened), bytesToHex(pt));

    // Tampered ct / tag / aad rejected
    const badCt = sealed.ciphertext.slice();
    badCt[0] ^= 0x01;
    assert.equal(aeadOpen(aKey, aNonce, aAad, badCt, sealed.tag), null);
    const badTag = sealed.tag.slice();
    badTag[15] ^= 0x80;
    assert.equal(aeadOpen(aKey, aNonce, aAad, sealed.ciphertext, badTag), null);
    const badAad = aAad.slice();
    badAad[0] ^= 0x01;
    assert.equal(aeadOpen(aKey, aNonce, badAad, sealed.ciphertext, sealed.tag), null);

    // Random parity against Node OpenSSL chacha20-poly1305 across varied sizes
    for (const sz of [0, 1, 15, 16, 17, 63, 64, 65, 255, 1024]) {
      const k = crypto.randomBytes(32);
      const n = crypto.randomBytes(12);
      const aad = crypto.randomBytes(sz % 23);
      const msg = crypto.randomBytes(sz);
      const cipher = crypto.createCipheriv("chacha20-poly1305", k, n, { authTagLength: 16 });
      cipher.setAAD(aad);
      const nodeCt = Buffer.concat([cipher.update(msg), cipher.final()]);
      const nodeTag = cipher.getAuthTag();
      const tsRes = aeadSeal(k, n, aad, msg);
      assert.equal(bytesToHex(tsRes.ciphertext), nodeCt.toString("hex"));
      assert.equal(bytesToHex(tsRes.tag), nodeTag.toString("hex"));
      const dec = aeadOpen(k, n, aad, tsRes.ciphertext, tsRes.tag);
      assert.ok(dec !== null && bytesToHex(dec) === bytesToHex(msg));
    }
  });

  await test("sec.ts optional payload encryption, AEAD session, HTTP ENC & MQTT encrypted status", () => {
    const sk = "test-sk-028-web";
    const reqNonce = "0123456789abcdef0123456789abcdef";
    const respNonce = "fedcba9876543210fedcba9876543210";

    // HTTP ENC HKDF key derivation parity with node:crypto
    const rk = deriveHttpReqKey(sk, reqNonce, "");
    const nodeRkOkm = Buffer.from(
      crypto.hkdfSync("sha256", Buffer.from(sk), Buffer.from(reqNonce, "hex"), Buffer.from("opslet-http-enc-req-v1|"), 44),
    );
    assert.equal(bytesToHex(rk.key), nodeRkOkm.subarray(0, 32).toString("hex"));
    assert.equal(bytesToHex(rk.nonce), nodeRkOkm.subarray(32, 44).toString("hex"));

    const rp = deriveHttpRespKey(sk, reqNonce, respNonce, "node-1");
    const nodeRpOkm = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(sk),
        Buffer.concat([Buffer.from(reqNonce, "hex"), Buffer.from(respNonce, "hex")]),
        Buffer.from("opslet-http-enc-resp-v1|node-1"),
        44,
      ),
    );
    assert.equal(bytesToHex(rp.key), nodeRpOkm.subarray(0, 32).toString("hex"));
    assert.equal(bytesToHex(rp.nonce), nodeRpOkm.subarray(32, 44).toString("hex"));

    // HTTP ENC signatures differ from plaintext signatures
    const plainReqSig = signHttpReq(sk, "POST", "/v1/rpc", "", "", 1700000000000, reqNonce, EMPTY_SHA256_HEX, false);
    const encReqSig = signHttpReq(sk, "POST", "/v1/rpc", "", "", 1700000000000, reqNonce, EMPTY_SHA256_HEX, true);
    assert.ok(plainReqSig !== encReqSig);
    const plainRespSig = signHttpResp(sk, 200, "POST", "/v1/rpc", "", "", reqNonce, 1700000000100, respNonce, EMPTY_SHA256_HEX, false);
    const encRespSig = signHttpResp(sk, 200, "POST", "/v1/rpc", "", "", reqNonce, 1700000000100, respNonce, EMPTY_SHA256_HEX, true);
    assert.ok(plainRespSig !== encRespSig);

    // AEAD SecSession handshake (0x12), DATA_CTRL/DATA_FRAME/0B round-trip, replay & verMismatch
    const sess = new SecSession({ encrypt: true });
    assert.equal(sess.expectedVerAlg, SEC_VER_ALG_AEAD);
    const initPkt = sess.buildInit(sk, "ws-dir:c2a", "");
    const initRec = peekRecord(initPkt);
    assert.ok(initRec !== null && initRec.verAlg === SEC_VER_ALG_AEAD);
    const nInit = initRec.payload.subarray(0, 16);
    const nResp = new Uint8Array(16).fill(0x5a);
    const keys = deriveSessionKeys(sk, nInit, nResp, "ws-dir", true);
    const respPayload = new Uint8Array(32);
    respPayload.set(nInit, 0);
    respPayload.set(nResp, 16);
    const skBytes = utf8Encode(sk);
    const plainRespPkt = sealRecord(RecType.AUTH_RESP, keys.sid, 0n, skBytes, "ws-dir:a2c", respPayload, SEC_VER_ALG);
    assert.equal(sess.handleResp(sk, "ws-dir:a2c", "ws-dir", plainRespPkt), false);
    const encRespPkt = sealRecord(RecType.AUTH_RESP, keys.sid, 0n, skBytes, "ws-dir:a2c", respPayload, SEC_VER_ALG_AEAD);
    assert.equal(sess.handleResp(sk, "ws-dir:a2c", "ws-dir", encRespPkt), true);

    const a2cPkt = sealRecordAead(RecType.DATA_CTRL, keys.sid, 1n, keys.kA2c, "ws-dir:a2c", utf8Encode('{"ok":true}'));
    const u1 = sess.unwrapData("ws-dir:a2c", a2cPkt);
    assert.equal(u1.ok, true);
    assert.equal(Buffer.from(u1.payload).toString("utf8"), '{"ok":true}');
    // Replay rejected
    assert.equal(sess.unwrapData("ws-dir:a2c", a2cPkt).ok, false);
    // 0-byte AEAD DATA_FRAME
    const emptyFramePkt = sealRecordAead(RecType.DATA_FRAME, keys.sid, 2n, keys.kA2c, "ws-dir:a2c", new Uint8Array(0));
    const u2 = sess.unwrapData("ws-dir:a2c", emptyFramePkt);
    assert.equal(u2.ok, true);
    assert.equal(u2.flags, RecType.DATA_FRAME);
    assert.equal(u2.payload.byteLength, 0);
    // Mismatched ver_alg (0x11 and unknown 0x13) report verMismatch
    const badVer11 = emptyFramePkt.slice();
    badVer11[2] = SEC_VER_ALG;
    assert.equal(sess.unwrapData("ws-dir:a2c", badVer11).verMismatch, true);
    const badVer13 = emptyFramePkt.slice();
    badVer13[2] = 0x13;
    assert.equal(sess.unwrapData("ws-dir:a2c", badVer13).verMismatch, true);
    // reset() preserves encrypt=true
    sess.reset();
    assert.equal(sess.encrypt, true);
    assert.equal(sess.expectedVerAlg, SEC_VER_ALG_AEAD);

    // MQTT encrypted status / LWT (flags=0x06)
    const topic = "opslet/n1/status";
    const statusJson = '{"node_id":"n1","online":true}';
    const statusPkt = sealMqttStatus(sk, topic, statusJson);
    assert.equal(statusPkt[2], SEC_VER_ALG_AEAD);
    assert.equal(statusPkt[3], RecType.STATUS);
    const statusPlain = openMqttStatus(sk, topic, statusPkt);
    assert.ok(statusPlain !== null && Buffer.from(statusPlain).toString("utf8") === statusJson);
    assert.equal(openMqttStatus(sk, "opslet/n2/status", statusPkt), null);
    assert.equal(openMqttStatus(sk, "", statusPkt), null);
    const badStatus = statusPkt.slice();
    badStatus[badStatus.length - 1] ^= 0x01;
    assert.equal(openMqttStatus(sk, topic, badStatus), null);
    assert.equal(openMqttStatus(sk, topic, statusPkt.subarray(0, SEC_OVERHEAD)), null);
    assert.throws(() => sealMqttStatus(sk, "", statusJson));
    assert.throws(() => sealMqttStatus(sk, topic, new Uint8Array(SEC_STATUS_MAX_SIZE - SEC_OVERHEAD + 1)));
  });

  await test("nodeConfig encrypt export/import validation and legacy merge preservation", () => {
    const { nodes } = useNodeStore();
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
    try {
      const n1 = addNode({
        name: "Enc-Node",
        endpoint: "http://127.0.0.1:8381",
        token: "tok-enc",
        preferTransport: "auto",
        encrypt: true,
      });
      const exported = JSON.parse(exportNodesJson(false));
      assert.equal(exported.nodes[0].encrypt, true);

      // Non-boolean encrypt in import JSON must throw
      assert.throws(
        () => importNodesJson('[{"endpoint":"http://127.0.0.1:8382","encrypt":"true"}]', "merge"),
        /encrypt/,
      );

      // Legacy JSON lacking encrypt field in merge mode preserves existing encrypt=true
      const legacyMerge = JSON.stringify({
        version: 1,
        nodes: [{ id: n1.id, name: "Enc-Node-Renamed", endpoint: "http://127.0.0.1:8381" }],
      });
      const r1 = importNodesJson(legacyMerge, "merge");
      assert.equal(r1.updated, 1);
      assert.equal(nodes.value.find((n) => n.id === n1.id)?.encrypt, true);
      assert.equal(nodes.value.find((n) => n.id === n1.id)?.name, "Enc-Node-Renamed");

      // Explicit encrypt: false in merge mode updates it to false
      const explicitOff = JSON.stringify({
        version: 1,
        nodes: [{ id: n1.id, name: "Enc-Node-Plain", endpoint: "http://127.0.0.1:8381", encrypt: false }],
      });
      const r2 = importNodesJson(explicitOff, "merge");
      assert.equal(r2.updated, 1);
      assert.equal(nodes.value.find((n) => n.id === n1.id)?.encrypt, false);
    } finally {
      for (const existing of [...nodes.value]) {
        removeNode(existing.id);
      }
    }
  });

  await test("parseNodeInfo reload fields and normalizeReloadOptions validation", async () => {
    const { parseNodeInfo, normalizeReloadOptions } = await import("../src/client/types.ts");
    const info = parseNodeInfo({
      node_id: "n-rl",
      hostname: "h",
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      caps: ["exec"],
      limits: { max_tasks: 4, max_xfers: 2, chunk_size: 65536, window: 16 },
      uptime_sec: 120,
      active_tasks: 0,
      active_xfers: 0,
      cwd: "/",
      reload_count: 2,
      last_reload_status: "pending_confirm",
      reload_pending_confirm: true,
      reload_rollback_in_sec: 45,
    });
    assert.equal(info.reload_count, 2);
    assert.equal(info.last_reload_status, "pending_confirm");
    assert.equal(info.reload_pending_confirm, true);
    assert.equal(info.reload_rollback_in_sec, 45);

    assert.deepEqual(normalizeReloadOptions(), {
      force: false,
      confirm_timeout_sec: 60,
      timeoutMs: undefined,
    });
    assert.deepEqual(normalizeReloadOptions({ force: true, confirmTimeoutSec: 0 }), {
      force: true,
      confirm_timeout_sec: 0,
      timeoutMs: undefined,
    });
    assert.throws(() => normalizeReloadOptions({ confirmTimeoutSec: -1 }));
    assert.throws(() => normalizeReloadOptions({ confirmTimeoutSec: 3601 }));
    assert.throws(() => normalizeReloadOptions({ confirmTimeoutSec: 1.5 }));
  });

  await test("NodeConnection.restart RPC contract and default >=30s timeout", async () => {
    const { NodeConnection } = await import("../src/client/nodeConnection.ts");
    const conn = new NodeConnection("http://127.0.0.1:18380", "tok", "auto", {}, 15000);
    const calls: Array<{ op: string; data: unknown; opts: unknown }> = [];
    (conn as unknown as { rpc: (op: string, data: unknown, opts: unknown) => Promise<unknown> }).rpc =
      async (op, data, opts) => {
        calls.push({ op, data, opts });
        return {
          ok: true,
          restarting: true,
          mode: "execv",
          executable: "/usr/local/bin/opslet",
          forced: Boolean((data as { force?: boolean }).force),
          active_tasks: 0,
          active_xfers: 0,
        };
      };

    const r1 = await conn.restart();
    assert.equal(r1.ok, true);
    assert.equal(r1.restarting, true);
    assert.equal(r1.mode, "execv");
    assert.equal(r1.executable, "/usr/local/bin/opslet");
    assert.deepEqual(calls[0], {
      op: "sys.restart",
      data: { force: false },
      opts: { timeoutMs: 30000 },
    });

    const r2 = await conn.restart({ force: true, timeoutMs: 45000 });
    assert.equal(r2.forced, true);
    assert.deepEqual(calls[1], {
      op: "sys.restart",
      data: { force: true },
      opts: { timeoutMs: 45000 },
    });
  });

  await test("SecSession keeps prev grace slot after active packet until PREV_GRACE_MS", () => {
    const sk = "rekey-grace-sk-0123456789";
    const skBytes = utf8Encode(sk);
    const channelId = "mqtt:opslet/node1/c/c-rekeytest0000000000000000";
    const aadCtrlDown = "mqtt:c2a:opslet/node1/c/c-rekeytest0000000000000000/ctrl/down";
    const aadCtrlUp = "mqtt:a2c:opslet/node1/c/c-rekeytest0000000000000000/ctrl/up";
    const aadStreamUp = "mqtt:a2c:opslet/node1/c/c-rekeytest0000000000000000/stream/up";

    const origNow = globalThis.performance.now.bind(globalThis.performance);
    let fakeNow = 100_000;
    globalThis.performance.now = () => fakeNow;
    try {
      for (const encrypt of [false, true]) {
        const verAlg = encrypt ? SEC_VER_ALG_AEAD : SEC_VER_ALG;
        const sealA2c = (
          recType: RecType,
          sid: bigint,
          seq: bigint,
          kA2c: Uint8Array,
          aad: string,
          payload: Uint8Array,
        ): Uint8Array =>
          encrypt
            ? sealRecordAead(recType, sid, seq, kA2c, aad, payload)
            : sealRecord(recType, sid, seq, kA2c, aad, payload, SEC_VER_ALG);

        const completeHandshake = (
          sess: SecSession,
          respSeed: number,
        ): ReturnType<typeof deriveSessionKeys> => {
          const initPkt = sess.buildInit(sk, aadCtrlDown, "node1");
          const initRec = peekRecord(initPkt);
          assert.ok(initRec);
          const nonceInit = initRec.payload.subarray(0, 16);
          const nonceResp = new Uint8Array(16).fill(respSeed);
          const keys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, encrypt);
          const respPayload = new Uint8Array(32);
          respPayload.set(nonceInit, 0);
          respPayload.set(nonceResp, 16);
          const respPkt = sealRecord(
            RecType.AUTH_RESP,
            keys.sid,
            0n,
            skBytes,
            aadCtrlUp,
            respPayload,
            verAlg,
          );
          assert.equal(sess.handleResp(sk, aadCtrlUp, channelId, respPkt), true);
          return keys;
        };

        fakeNow = 100_000;
        const sess = new SecSession({ encrypt });
        const k1 = completeHandshake(sess, 0x11);

        const s1Seq1 = sealA2c(RecType.DATA_FRAME, k1.sid, 1n, k1.kA2c, aadStreamUp, utf8Encode("s1-f1"));
        const u1 = sess.unwrapData(aadStreamUp, s1Seq1);
        assert.equal(u1.ok, true);
        assert.equal(Buffer.from(u1.payload).toString("utf8"), "s1-f1");

        // Rekey at fakeNow=101_000 -> k1 enters prev grace slot (expires at 116_000)
        fakeNow = 101_000;
        const k2 = completeHandshake(sess, 0x22);
        assert.ok(k2.sid !== k1.sid);

        const prevSlot = (
          sess as unknown as { prev: { kC2a: Uint8Array; kA2c: Uint8Array } | null }
        ).prev;
        assert.ok(prevSlot !== null);
        const prevKC2a = prevSlot.kC2a;
        const prevKA2c = prevSlot.kA2c;
        assert.ok(prevKC2a.some((b) => b !== 0) && prevKA2c.some((b) => b !== 0));

        // Active sid packet arrives first on ctrl/up (e.g. rekey sys.ping response)
        const s2Seq1 = sealA2c(RecType.DATA_CTRL, k2.sid, 1n, k2.kA2c, aadCtrlUp, utf8Encode('{"ok":true}'));
        const u2 = sess.unwrapData(aadCtrlUp, s2Seq1);
        assert.equal(u2.ok, true);
        assert.equal(Buffer.from(u2.payload).toString("utf8"), '{"ok":true}');

        // In-flight prev sid packet arriving on stream/up within grace window must still unwrap
        fakeNow = 115_999;
        const s1Seq2 = sealA2c(RecType.DATA_FRAME, k1.sid, 2n, k1.kA2c, aadStreamUp, utf8Encode("s1-f2"));
        const u3 = sess.unwrapData(aadStreamUp, s1Seq2);
        assert.equal(u3.ok, true);
        assert.equal(u3.flags, RecType.DATA_FRAME);
        assert.equal(Buffer.from(u3.payload).toString("utf8"), "s1-f2");

        // Replay protection holds independently on both active and prev slots
        assert.equal(sess.unwrapData(aadCtrlUp, s2Seq1).ok, false);
        assert.equal(sess.unwrapData(aadStreamUp, s1Seq1).ok, false);
        assert.equal(sess.unwrapData(aadStreamUp, s1Seq2).ok, false);

        // Interleaved active and prev packets continue working before expiry
        const s2Seq2 = sealA2c(RecType.DATA_CTRL, k2.sid, 2n, k2.kA2c, aadCtrlUp, utf8Encode('{"n":2}'));
        assert.equal(sess.unwrapData(aadCtrlUp, s2Seq2).ok, true);
        const s1Seq3 = sealA2c(RecType.DATA_FRAME, k1.sid, 3n, k1.kA2c, aadStreamUp, utf8Encode("s1-f3"));
        assert.equal(sess.unwrapData(aadStreamUp, s1Seq3).ok, true);

        // Once PREV_GRACE_MS expires, prev is rejected and its keys are zeroed
        fakeNow = 116_000;
        const s1Seq4 = sealA2c(RecType.DATA_FRAME, k1.sid, 4n, k1.kA2c, aadStreamUp, utf8Encode("s1-f4"));
        assert.equal(sess.unwrapData(aadStreamUp, s1Seq4).ok, false);
        assert.equal((sess as unknown as { prev: unknown }).prev, null);
        assert.equal(prevKC2a.every((b) => b === 0), true);
        assert.equal(prevKA2c.every((b) => b === 0), true);

        // Active session continues working after prev expiry
        const s2Seq3 = sealA2c(RecType.DATA_CTRL, k2.sid, 3n, k2.kA2c, aadCtrlUp, utf8Encode('{"n":3}'));
        assert.equal(sess.unwrapData(aadCtrlUp, s2Seq3).ok, true);
      }
    } finally {
      globalThis.performance.now = origNow;
    }
  });

  await test("NodeConnection disconnect() synchronously clears connectingPromise for immediate reconnect", async () => {
    const conn = new NodeConnection("http://127.0.0.1:18380", "tok", "http", {}, 5000);
    const makeInfo = (nodeId: string) => ({
      node_id: nodeId,
      hostname: nodeId,
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      caps: ["exec"],
      limits: { max_tasks: 4, max_xfers: 2, chunk_size: 65536, window: 16 },
      uptime_sec: 10,
      active_tasks: 0,
      active_xfers: 0,
      cwd: "/",
    });

    const waiters: Array<{
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
    }> = [];
    (conn as unknown as { rpc: (op: string) => Promise<Record<string, unknown>> }).rpc = () =>
      new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });

    try {
      const internal = conn as unknown as { connectingPromise?: Promise<unknown> };
      const p1 = conn.connect();
      const firstConnecting = internal.connectingPromise;
      assert.ok(firstConnecting !== undefined);
      assert.equal(waiters.length, 1);

      // Synchronous disconnect + immediate connect before p1's .finally() microtask runs
      conn.disconnect();
      assert.equal(internal.connectingPromise, undefined);
      const p2 = conn.connect();
      assert.ok(internal.connectingPromise !== undefined && internal.connectingPromise !== firstConnecting);
      assert.equal(waiters.length, 2);
      assert.equal(conn.status, "connecting");

      // Settling the stale attempt must reject p1 without disturbing p2
      waiters[0].resolve(makeInfo("stale-node"));
      await assert.rejects(p1, /connection cancelled/);
      assert.equal(conn.status, "connecting");

      waiters[1].resolve(makeInfo("fresh-node"));
      const info = await p2;
      assert.equal(info.node_id, "fresh-node");
      assert.equal(conn.status, "connected");
    } finally {
      conn.disconnect();
    }
  });

  await test("NodeConnection auto-reconnect advances connectEpoch and ignores stale heartbeat/recoverSession failures", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    const scheduledTimeouts = new Map<number, () => void>();
    const scheduledIntervals = new Map<number, () => void>();
    let nextTimerId = 1;

    globalThis.setTimeout = ((fn: () => void) => {
      const id = nextTimerId++;
      scheduledTimeouts.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      scheduledTimeouts.delete(id as unknown as number);
    }) as typeof clearTimeout;
    globalThis.setInterval = ((fn: () => void) => {
      const id = nextTimerId++;
      scheduledIntervals.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      scheduledIntervals.delete(id as unknown as number);
    }) as typeof clearInterval;

    const conn = new NodeConnection(
      "ws://127.0.0.1:18083/mqtt",
      "tok",
      "mqtt",
      {},
      5000,
      { nodeId: "node-m1" },
    );
    const makeInfo = () => ({
      node_id: "node-m1",
      hostname: "h1",
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      caps: ["exec"],
      limits: { max_tasks: 4, max_xfers: 2, chunk_size: 65536, window: 16 },
      uptime_sec: 10,
      active_tasks: 0,
      active_xfers: 0,
      cwd: "/",
    });

    type ConnInternal = {
      connectEpoch: number;
      heartbeatFailures: number;
      reconnectAttempts: number;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      mqtt: {
        _nodeId: string;
        client?: unknown;
        open: (epoch: number) => Promise<void>;
        performHandshake: (epoch: number, resetSession: boolean) => Promise<void>;
        recoverSession: () => Promise<void>;
        handleClosed: (reason: string) => void;
      };
      rpc: (op: string) => Promise<Record<string, unknown>>;
      ping: () => Promise<unknown>;
    };
    const internal = conn as unknown as ConnInternal;

    let openCount = 0;
    internal.mqtt.open = async () => {
      openCount += 1;
      internal.mqtt._nodeId = "node-m1";
      internal.mqtt.client = { id: openCount, disconnect: () => {} };
    };
    internal.rpc = async (op: string) => {
      assert.equal(op, "sys.info");
      return makeInfo();
    };

    let rejectStalePing!: (err: Error) => void;
    let rejectStaleRecover!: (err: Error) => void;
    internal.ping = () =>
      new Promise((_, reject) => {
        rejectStalePing = reject;
      });
    internal.mqtt.performHandshake = () =>
      new Promise((_, reject) => {
        rejectStaleRecover = reject;
      });

    try {
      await conn.connect();
      assert.equal(conn.status, "connected");
      assert.equal(openCount, 1);
      const epoch1 = internal.connectEpoch;

      // Start a heartbeat ping and an MQTT recoverSession in session 1
      const hbCallbacks = [...scheduledIntervals.values()];
      assert.equal(hbCallbacks.length, 1);
      hbCallbacks[0]();
      const recoverPromise = internal.mqtt.recoverSession();

      // Simulate session 1 closing -> scheduleReconnect runs
      internal.mqtt.handleClosed("broker dropped");
      assert.equal(conn.status, "connecting");
      assert.equal(internal.reconnectAttempts, 1);
      assert.ok(internal.connectEpoch > epoch1);

      // Even if stale recoverSession rejects before reconnect timer fires, reconnectAttempts stays 1
      rejectStaleRecover(new OpsletError(ErrorCode.TIMEOUT, "stale recover failed"));
      await recoverPromise;
      assert.equal(internal.reconnectAttempts, 1);

      // Fire the single scheduled reconnect timer to establish session 2
      assert.equal(scheduledTimeouts.size, 1);
      const [reconnectFn] = [...scheduledTimeouts.values()];
      scheduledTimeouts.clear();
      reconnectFn();
      // Let connectInternal(true) settle
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      assert.equal(conn.status, "connected");
      assert.equal(conn.activeTransport, "mqtt");
      assert.equal(openCount, 2);
      const epoch2 = internal.connectEpoch;
      assert.ok(epoch2 > epoch1);

      // Now reject session 1's stale heartbeat ping (even with UNAUTHORIZED)
      rejectStalePing(new OpsletError(ErrorCode.UNAUTHORIZED, "stale heartbeat auth fail"));
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      // Session 2 must remain healthy with zero heartbeat failures and no extra reconnect
      assert.equal(conn.status, "connected");
      assert.equal(conn.activeTransport, "mqtt");
      assert.equal(internal.heartbeatFailures, 0);
      assert.equal(internal.reconnectTimer, undefined);
      assert.equal(scheduledTimeouts.size, 0);
      assert.equal(openCount, 2);
    } finally {
      conn.disconnect();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  await test("NodeConnection external connect() during in-flight auto-reconnect joins connectingPromise", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;

    const scheduledTimeouts = new Map<number, () => void>();
    let nextTimerId = 1;

    globalThis.setTimeout = ((fn: () => void) => {
      const id = nextTimerId++;
      scheduledTimeouts.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      scheduledTimeouts.delete(id as unknown as number);
    }) as typeof clearTimeout;
    globalThis.setInterval = (() => {
      return nextTimerId++ as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;

    const conn = new NodeConnection("http://127.0.0.1:18380", "tok", "ws", {}, 5000);
    const makeInfo = (n: number) => ({
      node_id: `ws-node-${n}`,
      hostname: "h-ws",
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      caps: ["exec"],
      limits: { max_tasks: 4, max_xfers: 2, chunk_size: 65536, window: 16 },
      uptime_sec: n,
      active_tasks: 0,
      active_xfers: 0,
      cwd: "/",
    });

    type ConnInternal = {
      connectingPromise?: Promise<unknown>;
      reconnectAttempts: number;
      scheduleReconnect: (reason: string) => void;
      openWebSocket: (epoch: number) => Promise<void>;
      rpc: (op: string) => Promise<Record<string, unknown>>;
    };
    const internal = conn as unknown as ConnInternal;

    let wsOpenCalls = 0;
    let pendingWsOpen: { resolve: () => void; reject: (err: Error) => void } | undefined;
    internal.openWebSocket = async () => {
      wsOpenCalls += 1;
      if (wsOpenCalls === 1) return;
      await new Promise<void>((resolve, reject) => {
        pendingWsOpen = { resolve, reject };
      });
    };
    internal.rpc = async () => makeInfo(wsOpenCalls);

    try {
      const info1 = await conn.connect();
      assert.equal(info1.node_id, "ws-node-1");
      assert.equal(wsOpenCalls, 1);

      // Trigger auto-reconnect and fire timer so connectInternal(true) is in flight
      internal.scheduleReconnect("ws dropped");
      assert.equal(scheduledTimeouts.size, 1);
      const [fn1] = [...scheduledTimeouts.values()];
      scheduledTimeouts.clear();
      fn1();

      assert.equal(wsOpenCalls, 2);
      const autoPromise = internal.connectingPromise;
      assert.ok(autoPromise !== undefined);

      // External connect() calls must join the active auto-reconnect promise without opening a 3rd socket
      const ext1 = conn.connect();
      const ext2 = conn.connect();
      assert.equal(internal.connectingPromise, autoPromise);
      assert.equal(wsOpenCalls, 2);

      pendingWsOpen!.resolve();
      const [r1, r2, rAuto] = await Promise.all([ext1, ext2, autoPromise]);
      assert.equal(r1.node_id, "ws-node-2");
      assert.equal(r2.node_id, "ws-node-2");
      assert.equal((rAuto as { node_id: string }).node_id, "ws-node-2");
      assert.equal(conn.status, "connected");
      assert.equal(internal.connectingPromise, undefined);

      // Joining an auto-reconnect that fails must still preserve the background reconnect schedule
      internal.scheduleReconnect("ws dropped again");
      assert.equal(internal.reconnectAttempts, 1);
      const [fn2] = [...scheduledTimeouts.values()];
      scheduledTimeouts.clear();
      fn2();
      assert.equal(wsOpenCalls, 3);
      const autoFailPromise = internal.connectingPromise;
      assert.ok(autoFailPromise !== undefined);

      const extFail = conn.connect();
      assert.equal(internal.connectingPromise, autoFailPromise);
      assert.equal(wsOpenCalls, 3);
      pendingWsOpen!.reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "dial failed"));
      await assert.rejects(extFail, /dial failed/);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
      assert.equal(internal.connectingPromise, undefined);
      assert.equal(internal.reconnectAttempts, 2);
      assert.equal(scheduledTimeouts.size, 1);
    } finally {
      conn.disconnect();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  await test("NodeConnection auto mode stream putFile/getFile fast-fail without spinning after HTTP fallback", async () => {
    const makeInfo = () => ({
      node_id: "auto-node",
      hostname: "h-auto",
      os: "linux",
      arch: "amd64",
      version: "0.1.0",
      caps: ["exec", "file"],
      limits: { max_tasks: 4, max_xfers: 2, chunk_size: 65536, window: 16 },
      uptime_sec: 10,
      active_tasks: 0,
      active_xfers: 0,
      cwd: "/",
    });

    type StreamConnInternal = {
      ws?: { readyState: number; close: () => void };
      wsSec?: { reset: () => void };
      _status: string;
      _activeTransport?: string;
      setStatus: (s: string, err?: string) => void;
      openWebSocket: (epoch: number) => Promise<void>;
      failAllPending: (reason: string, code?: number) => void;
      sendStreamFrame: (frame: unknown) => void;
      sendControlEvent: (op: string, data: Record<string, unknown>) => void;
      rpc: (
        op: string,
        data?: Record<string, unknown>,
        opts?: { timeoutMs?: number; onReply?: (d: Record<string, unknown>) => void },
      ) => Promise<Record<string, unknown>>;
    };

    // 1) putFileStream: WS drops mid-upload, reconnect falls back to HTTP -> fast-fail with NOT_SUPPORTED
    const putConn = new NodeConnection("http://127.0.0.1:18380", "tok", "auto", {}, 5000);
    const putInt = putConn as unknown as StreamConnInternal;
    let putWsAttempts = 0;
    let putInitCalls = 0;
    let putConnectCalls = 0;
    const origPutConnect = putConn.connect.bind(putConn);
    putConn.connect = async () => {
      putConnectCalls += 1;
      return origPutConnect();
    };
    putInt.openWebSocket = async () => {
      putWsAttempts += 1;
      if (putWsAttempts === 1) {
        putInt.ws = { readyState: WebSocket.OPEN, close: () => {} };
        putInt.wsSec = { reset: () => {} };
        return;
      }
      throw new Error("ws upgrade blocked");
    };
    putInt.rpc = async (op, _data, opts) => {
      if (op === "sys.info") return makeInfo();
      if (op === "file.put.init") {
        putInitCalls += 1;
        const reply = {
          stream_id: 1,
          xfer_id: "xfer-put-1",
          resume_id: "resume-put-1",
          offset: 0,
          chunk_size: 64,
          segment_size: 128,
          window: 4,
        };
        opts?.onReply?.(reply);
        return reply;
      }
      throw new Error(`unexpected rpc ${op}`);
    };
    putInt.sendStreamFrame = () => {
      // Simulate WS disconnect on first chunk while reconnect has not completed yet
      putInt.ws = undefined;
      putInt.wsSec = undefined;
      putInt._activeTransport = undefined;
      putInt.setStatus("connecting");
      putInt.failAllPending("WebSocket closed (code=1006)");
    };
    putInt.sendControlEvent = () => {};

    try {
      await putConn.connect();
      assert.equal(putConn.activeTransport, "ws");
      putConnectCalls = 0;

      await assert.rejects(
        () =>
          putConn.putFile(new Blob([new Uint8Array(128)]), {
            remotePath: "/tmp/upload.bin",
            timeoutMs: 50,
          }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.NOT_SUPPORTED &&
          /HTTP transport/.test(err.msg),
      );
      assert.equal(putInitCalls, 1);
      assert.equal(putConnectCalls, 1);
      assert.equal(putWsAttempts, 2);
      assert.equal(putConn.status, "connected");
      assert.equal(putConn.activeTransport, "http");
    } finally {
      putConn.disconnect();
    }

    // 2) getFileStream: WS drops mid-download and auto-reconnect already fell back to HTTP -> immediate NOT_SUPPORTED (0 connect calls)
    const getConn = new NodeConnection("http://127.0.0.1:18380", "tok", "auto", {}, 5000);
    const getInt = getConn as unknown as StreamConnInternal;
    let getInitCalls = 0;
    let getConnectCalls = 0;
    const origGetConnect = getConn.connect.bind(getConn);
    getConn.connect = async () => {
      getConnectCalls += 1;
      return origGetConnect();
    };
    getInt.openWebSocket = async () => {
      getInt.ws = { readyState: WebSocket.OPEN, close: () => {} };
      getInt.wsSec = { reset: () => {} };
    };
    getInt.rpc = async (op, _data, opts) => {
      if (op === "sys.info") return makeInfo();
      if (op === "file.get.init") {
        getInitCalls += 1;
        const reply = {
          stream_id: 2,
          xfer_id: "xfer-get-1",
          offset: 0,
          size: 128,
          mtime_ms: 1000,
          segment_size: 128,
          ack_interval: 1,
        };
        opts?.onReply?.(reply);
        queueMicrotask(() => {
          // Simulate disconnect + completed HTTP fallback before resume loop waits
          getInt.ws = undefined;
          getInt.wsSec = undefined;
          getInt._activeTransport = "http";
          getInt._status = "connected";
          getInt.failAllPending("WebSocket closed (code=1006)");
        });
        return reply;
      }
      throw new Error(`unexpected rpc ${op}`);
    };
    getInt.sendStreamFrame = () => {};
    getInt.sendControlEvent = () => {};

    try {
      await getConn.connect();
      assert.equal(getConn.activeTransport, "ws");
      getConnectCalls = 0;

      const t0 = Date.now();
      await assert.rejects(
        () =>
          getConn.getFile({
            remotePath: "/tmp/download.bin",
            timeoutMs: 5000,
          }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.NOT_SUPPORTED &&
          /HTTP transport/.test(err.msg),
      );
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 500, `expected immediate fail-fast without backoff, took ${elapsedMs}ms`);
      assert.equal(getInitCalls, 1);
      assert.equal(getConnectCalls, 0);
      assert.equal(getConn.status, "connected");
      assert.equal(getConn.activeTransport, "http");
    } finally {
      getConn.disconnect();
    }
  });

  console.log(`All ${passed} unit tests passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
