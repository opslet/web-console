// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SignedHttpClient } from "../src/client/httpClient.ts";
import { MqttChannel, type MqttChannelHost } from "../src/client/mqttChannel.ts";
import { BrowserStreamMux } from "../src/client/streamMux.ts";
import { MemoryBlobSink, type FileSink } from "../src/client/fileSink.ts";
import { WsFileReceiver, WsFileSender } from "../src/client/wsFileXfer.ts";
import {
  buildHttpBase,
  buildWsUrl,
  type ConfirmReloadResult,
  extractRemoteFileName,
  getRemoteParentDir,
  isExplicitRemoteDirPath,
  joinRemotePath,
  NodeConnection,
  type NodeInfo,
  normalizeRemotePath,
  parseLocalEnvCommand,
  parseOctalMode,
  PWD_MARKER,
  PwdStreamFilter,
  type ReloadResult,
  RemoteExecHandle,
  type RestartResult,
  wrapScriptWithPwdTrap,
} from "../src/client/nodeConnection.ts";
import {
  applyUploadPickedPath,
  resolveBatchUploadTargetPath,
  resolveSingleNodeUploadPath,
  syncUploadPathForFiles,
  type UploadPathState,
} from "../src/utils/uploadPath.ts";
import { en, type MessageKey } from "../src/i18n/en.ts";
import {
  detectBrowserLocale,
  isSimplifiedChineseTag,
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  setLocale,
  t,
  toggleLocale,
  useI18n,
} from "../src/i18n/index.ts";
import { zhCN } from "../src/i18n/zh-CN.ts";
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
  genNonceHex,
  HANDSHAKE_TIMEOUT_MS,
  hkdfExpand,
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
  sha256BytesHex,
  signHttpReq,
  signHttpResp,
  verifyRecordMac,
  wallMs,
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
  type MqttWebSocketLike,
} from "../src/proto/mqtt.ts";
import {
  addSnippet,
  hasLineBreak,
  importSnippetsData,
  parseStoredSnippets,
  removeSnippet,
  resolveSnippetIsScript,
  updateSnippet,
  useSnippetStore,
} from "../src/stores/snippetStore.ts";
import {
  dismissToast,
  pushEscapeHandler,
  requestConfirm,
  requestTokenPrompt,
  resolveConfirm,
  resolveTokenPrompt,
  showToast,
  useUiStore,
} from "../src/stores/uiStore.ts";
import { computed, toRaw, watch } from "vue";
import {
  batchRecords,
  batchTransfers,
  batchUploadFiles,
  connectingPromises,
  connections,
  deleteFullLog,
  ensureRuntime,
  fullLogs,
  transferAborters,
} from "../src/stores/nodeState.ts";
import {
  MAX_BATCH_RECORDS,
  MAX_BATCH_TRANSFERS,
} from "../src/stores/nodeTypes.ts";
import {
  abortTransfer,
  addNode,
  appendSegment,
  clearCompletedTransfers,
  confirmNodeReload,
  connectNode,
  connectNodeInteractive,
  disconnectNode,
  downloadFileFromNode,
  exportNodesJson,
  findDuplicateNode,
  getFullExecLog,
  getNodeCommandHistory,
  getNodeRecentPaths,
  getNodeRuntime,
  getNodeTargetKey,
  hasBatchUploadFile,
  hasUploadFileRef,
  importNodesJson,
  isValidNodeId,
  MAX_DISPLAY_BYTES,
  previewImportNodesJson,
  pushNodeCommandHistory,
  recordNodeRecentPath,
  refreshNodeInfo,
  reloadNode,
  removeNode,
  restartNode,
  retryBatchTransferNode,
  runBatchCommand,
  runSessionCommand,
  selectNode,
  setNodeEnv,
  updateNode,
  uploadFileToMultipleNodes,
  uploadFileToNode,
  useNodeStore,
  type ExecHistoryRecord,
} from "../src/stores/nodeStore.ts";
import { parseAnsiText, stripAnsi } from "../src/utils/ansi.ts";
import { formatBytes, formatEta, formatNodeStatus, formatTime } from "../src/utils/format.ts";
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
    const { nodes, selectedNodeId } = useNodeStore();
    const prevSelectedId = selectedNodeId.value;
    try {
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
    } finally {
      deleteFullLog(rec.id);
      for (const existing of [...nodes.value]) {
        removeNode(existing.id);
      }
      selectedNodeId.value = prevSelectedId;
    }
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

  await test("shellUtils path normalization and local env parsing edge cases", () => {
    // POSIX filenames with backslashes, colons, and leading/trailing spaces
    assert.equal(normalizeRemotePath("/tmp", "a\\b.txt"), "/tmp/a\\b.txt");
    assert.equal(normalizeRemotePath("/tmp", "a\\..\\b"), "/tmp/a\\..\\b");
    assert.equal(normalizeRemotePath("/tmp", "/var/a\\b.txt"), "/var/a\\b.txt");
    assert.equal(normalizeRemotePath("/tmp", "a:b.txt"), "/tmp/a:b.txt");
    assert.equal(normalizeRemotePath("/tmp", "C:foo.txt"), "/tmp/C:foo.txt");
    assert.equal(normalizeRemotePath("/tmp", " lead.txt"), "/tmp/ lead.txt");
    assert.equal(normalizeRemotePath("/tmp", "trail.txt "), "/tmp/trail.txt ");
    assert.equal(normalizeRemotePath("/tmp/dir ", " file.txt "), "/tmp/dir / file.txt ");
    assert.equal(normalizeRemotePath("/tmp", " "), "/tmp/ ");
    assert.equal(normalizeRemotePath("/tmp", ""), "/tmp");
    assert.equal(normalizeRemotePath("", ""), "/");
    assert.equal(normalizeRemotePath(" ", ""), " ");
    assert.equal(normalizeRemotePath("/tmp", "\\\\foo"), "/tmp/\\\\foo");

    // Windows drive baseCwd with root-relative, relative, and drive-relative paths
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "/Windows"), "C:\\Windows");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "\\Windows"), "C:\\Windows");
    assert.equal(normalizeRemotePath("C:/Users/alice", "/Windows"), "C:/Windows");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "C:foo.txt"), "C:\\Users\\alice\\foo.txt");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "c:..\\bob\\f.txt"), "C:\\Users\\bob\\f.txt");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "C:"), "C:\\Users\\alice");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:foo.txt"), "D:foo.txt");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:a\\..\\b.txt"), "D:b.txt");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:..\\b.txt"), "D:..\\b.txt");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:"), "D:");
    assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:\\Work\\..\\App"), "D:\\App");
    assert.equal(normalizeRemotePath("/tmp", "C:\\Users\\..\\Win"), "C:\\Win");

    // Windows UNC paths
    assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "/Windows"), "\\\\server\\share\\Windows");
    assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "\\Windows"), "\\\\server\\share\\Windows");
    assert.equal(normalizeRemotePath("\\\\server\\share\\dir", ".."), "\\\\server\\share");
    assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "sub/a.txt"), "\\\\server\\share\\dir\\sub\\a.txt");
    assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "D:foo.txt"), "D:foo.txt");
    assert.equal(normalizeRemotePath("/tmp", "\\\\server\\share\\a\\..\\b"), "\\\\server\\share\\b");

    // Local env parser: defer unquoted tilde expansion and trailing unescaped backslash
    assert.equal(parseLocalEnvCommand("export DIR=~/work"), null);
    assert.equal(parseLocalEnvCommand("export DIR=~"), null);
    assert.equal(parseLocalEnvCommand("export DIR=~alice/work"), null);
    assert.equal(parseLocalEnvCommand("export PATH=/usr/bin:~/bin"), null);
    assert.equal(parseLocalEnvCommand("export ~/work"), null);
    assert.equal(parseLocalEnvCommand("export A=1\\"), null);
    assert.equal(parseLocalEnvCommand("export A=1\\\\\\"), null);
    assert.equal(parseLocalEnvCommand("export A=1\\   "), null);

    // Local env parser: allow quoted/escaped tilde, mid-word tilde, and escaped backslash
    assert.deepEqual(parseLocalEnvCommand("export DIR='~/work'"), {
      kind: "export",
      pairs: [{ key: "DIR", value: "~/work" }],
    });
    assert.deepEqual(parseLocalEnvCommand('export DIR="~/work"'), {
      kind: "export",
      pairs: [{ key: "DIR", value: "~/work" }],
    });
    assert.deepEqual(parseLocalEnvCommand("export DIR=\\~/work"), {
      kind: "export",
      pairs: [{ key: "DIR", value: "~/work" }],
    });
    assert.deepEqual(parseLocalEnvCommand("export A=1\\\\"), {
      kind: "export",
      pairs: [{ key: "A", value: "1\\" }],
    });
    assert.deepEqual(parseLocalEnvCommand("export NAME=foo~bar X=a~1"), {
      kind: "export",
      pairs: [
        { key: "NAME", value: "foo~bar" },
        { key: "X", value: "a~1" },
      ],
    });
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

  await test("mqtt packet decoder linear-time batch decode, payload detachment and trailing partial reassembly", () => {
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
    const prevLocale = useI18n().locale.value;
    const { nodes, selectedNodeId } = useNodeStore();
    const prevSelectedId = selectedNodeId.value;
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
    let createdId: string | null = null;
    try {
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
      createdId = created.id;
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
    } finally {
      removeNode("imp-mqtt-1");
      if (createdId) {
        removeNode(createdId);
      }
      selectedNodeId.value = prevSelectedId;
      setLocale(prevLocale, false);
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

  await test("RemoteExecHandle wait timeout preservation, post-exit disconnect, and serialized writeStdin", async () => {
    // 1a) Stream transport: wait(timeoutMs) rejects with TIMEOUT without running cleanup; later output & wait() succeed
    let streamCleaned = false;
    const streamHandle = new RemoteExecHandle({
      taskId: "t-wait-to-stream",
      streamId: 91,
      transport: "ws",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onCleanup: () => {
        streamCleaned = true;
      },
    });
    await assert.rejects(
      () => streamHandle.wait(30),
      (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.TIMEOUT,
    );
    assert.equal(streamCleaned, false, "timeout must not run cleanup while task is still running");
    streamHandle.onFrame({
      ver: 1,
      flags: 0,
      kind: StreamKind.STDOUT,
      streamId: 91,
      seq: 0,
      payload: utf8Encode("after-timeout"),
    });
    streamHandle.onFrame({
      ver: 1,
      flags: FLAG_EOF,
      kind: StreamKind.STDOUT,
      streamId: 91,
      seq: 1,
      payload: new Uint8Array(0),
    });
    streamHandle.onExit({ task_id: "t-wait-to-stream", stream_id: 91, exit_code: 0, reason: "ok", duration_ms: 42 });
    const streamRes = await streamHandle.wait();
    assert.equal(streamRes.exitCode, 0);
    assert.equal(streamRes.stdout, "after-timeout");
    assert.equal(streamCleaned, true);

    // 1b) HTTP transport: wait(timeoutMs) does not abort/stop HTTP log poller or cleanup
    let httpCleaned = false;
    let pollStep = 0;
    let sawAborted = false;
    let releaseSecondPoll!: () => void;
    const secondPollGate = new Promise<void>((r) => {
      releaseSecondPoll = r;
    });
    const httpHandle = new RemoteExecHandle({
      taskId: "t-wait-to-http",
      streamId: 0,
      transport: "http",
      rpcFn: async () => ({ reason: "ok", exit_code: 0 }),
      expectEofFrame: false,
      onCleanup: () => {
        httpCleaned = true;
      },
    });
    httpHandle.startHttpLogPoller(async (_id, off, _lim, signal) => {
      pollStep += 1;
      if (signal.aborted) sawAborted = true;
      if (pollStep === 1) {
        return {
          task_id: "t-wait-to-http",
          offset: off,
          next_offset: 6,
          eof: false,
          status: "running",
          data: "part1-",
        };
      }
      await secondPollGate;
      if (signal.aborted) sawAborted = true;
      return {
        task_id: "t-wait-to-http",
        offset: off,
        next_offset: 11,
        eof: true,
        status: "exited",
        exit_code: 0,
        data: "part2",
      };
    }, 10);
    await assert.rejects(
      () => httpHandle.wait(30),
      (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.TIMEOUT,
    );
    assert.equal(httpCleaned, false, "HTTP wait timeout must not invoke cleanup");
    assert.equal(sawAborted, false, "HTTP wait timeout must not abort log poller");
    releaseSecondPoll();
    const httpRes = await httpHandle.wait();
    assert.equal(httpRes.exitCode, 0);
    assert.equal(httpRes.stdout, "part1-part2");
    assert.equal(httpCleaned, true);

    // 2) onExit followed by onDisconnect (without FLAG_EOF) settles wait() immediately instead of 2000ms
    let discCleaned = false;
    const discHandle = new RemoteExecHandle({
      taskId: "t-exit-disc",
      streamId: 92,
      transport: "mqtt",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onCleanup: () => {
        discCleaned = true;
      },
    });
    discHandle.onFrame({
      ver: 1,
      flags: 0,
      kind: StreamKind.STDOUT,
      streamId: 92,
      seq: 0,
      payload: utf8Encode("done-no-eof"),
    });
    discHandle.onExit({ task_id: "t-exit-disc", stream_id: 92, exit_code: 7, reason: "ok", duration_ms: 15 });
    const t0 = Date.now();
    const waitPromise = discHandle.wait();
    discHandle.onDisconnect("mqtt broker closed");
    const discRes = await waitPromise;
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `expected immediate settle on disconnect after exit, took ${elapsedMs}ms`);
    assert.equal(discRes.exitCode, 7);
    assert.equal(discRes.stdout, "done-no-eof");
    assert.equal(discCleaned, true);

    // 3a) Concurrent writeStdin() with >64 KiB binary payloads emit chunks strictly in order without interleaving
    const bufA = new Uint8Array(MAX_FRAME_PAYLOAD * 2 + 17);
    bufA.fill(0x41);
    bufA[0] = 0x00;
    const bufB = new Uint8Array(MAX_FRAME_PAYLOAD * 2 + 23);
    bufB.fill(0x42);
    bufB[0] = 0x00;

    const sentFrames: Array<{ seq: number; flags: number; payload: Uint8Array }> = [];
    const stdinHandle = new RemoteExecHandle({
      taskId: "t-stdin-order",
      streamId: 93,
      transport: "ws",
      rpcFn: async () => ({}),
      sendStdinFrameFn: async (frame) => {
        await new Promise((r) => setTimeout(r, 2));
        sentFrames.push({
          seq: frame.seq,
          flags: frame.flags ?? 0,
          payload: new Uint8Array(frame.payload ?? new Uint8Array(0)),
        });
      },
      expectEofFrame: true,
    });
    await Promise.all([stdinHandle.writeStdin(bufA, false), stdinHandle.writeStdin(bufB, true)]);
    assert.equal(sentFrames.length, 6);
    assert.deepEqual(
      sentFrames.map((f) => f.seq),
      [0, 1, 2, 3, 4, 5],
    );
    const concat = (items: Uint8Array[]): Uint8Array => {
      const total = items.reduce((n, a) => n + a.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const a of items) {
        out.set(a, off);
        off += a.byteLength;
      }
      return out;
    };
    assert.deepEqual(concat(sentFrames.slice(0, 3).map((f) => f.payload)), bufA);
    assert.deepEqual(
      sentFrames.slice(0, 3).map((f) => f.flags),
      [0, 0, 0],
    );
    assert.deepEqual(concat(sentFrames.slice(3, 6).map((f) => f.payload)), bufB);
    assert.deepEqual(
      sentFrames.slice(3, 6).map((f) => f.flags),
      [0, 0, FLAG_EOF],
    );

    // 3b) Error isolation & mixed RPC/binary serialization in writeStdin()
    const events: string[] = [];
    let failFirstRpc = true;
    const isoHandle = new RemoteExecHandle({
      taskId: "t-stdin-iso",
      streamId: 94,
      transport: "ws",
      rpcFn: async (_op, data) => {
        const text = String(data.data ?? "");
        events.push(`rpc-start:${text}`);
        await new Promise((r) => setTimeout(r, 5));
        if (failFirstRpc) {
          failFirstRpc = false;
          events.push(`rpc-fail:${text}`);
          throw new OpsletError(ErrorCode.BUSY, "stdin queue full");
        }
        events.push(`rpc-end:${text}`);
        return { ok: true };
      },
      sendStdinFrameFn: async (frame) => {
        events.push(`frame:${frame.seq}:${frame.payload?.byteLength ?? 0}`);
      },
      expectEofFrame: true,
    });
    const pFail = isoHandle.writeStdin("first", false);
    const pBin = isoHandle.writeStdin(new Uint8Array([0x00, 0x01]), false);
    const pText = isoHandle.writeStdin("second", true);
    await assert.rejects(
      () => pFail,
      (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.BUSY,
    );
    await Promise.all([pBin, pText]);
    assert.deepEqual(events, [
      "rpc-start:first",
      "rpc-fail:first",
      "frame:0:2",
      "rpc-start:second",
      "rpc-end:second",
    ]);
  });

  await test("SignedHttpClient abortInFlight gaps, non-seekable ranged download, and putSegXhr sync throw cleanup", async () => {
    const token = "http-test-secret-token";
    const baseUrl = "http://127.0.0.1:18399";
    const origFetch = globalThis.fetch;
    const origXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

    const getHeaderVal = (headers: HeadersInit | undefined, name: string): string => {
      if (!headers) return "";
      if (headers instanceof Headers) return headers.get(name) ?? "";
      if (Array.isArray(headers)) {
        const hit = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
        return hit ? hit[1] : "";
      }
      const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
      return key ? String((headers as Record<string, string>)[key]) : "";
    };

    const makeSignedResp = (
      status: number,
      urlStr: string,
      method: string,
      reqHeaders: HeadersInit | undefined,
      body: Uint8Array | string,
      extraHeaders: Record<string, string> = {},
      bodyShaOverride?: string,
    ): Response => {
      const u = new URL(urlStr);
      const reqPath = u.pathname || "/";
      const rawQuery = u.search ? u.search.slice(1) : "";
      const reqNonce = getHeaderVal(reqHeaders, "X-Opslet-Nonce");
      const bodyBytes = typeof body === "string" ? utf8Encode(body) : body;
      const contentSha = bodyShaOverride ?? sha256BytesHex(bodyBytes);
      const respNonce = genNonceHex();
      const respTs = wallMs();
      const sig = signHttpResp(
        token,
        status,
        method,
        reqPath,
        rawQuery,
        "",
        reqNonce,
        respTs,
        respNonce,
        contentSha,
        false,
      );
      return new Response(bodyBytes.byteLength > 0 ? new Uint8Array(bodyBytes) : null, {
        status,
        headers: {
          "X-Opslet-Sig": `OPSLET-HMAC-SHA256 ${sig}`,
          "X-Opslet-Ts": String(respTs),
          "X-Opslet-Nonce": respNonce,
          "X-Opslet-Content-Sha256": contentSha,
          ...extraHeaders,
        },
      });
    };

    try {
      // Ensure putSegFetch path is used for sub-test 1
      delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

      // 1a) abortInFlight() during upload retry backoff aborts immediately with no retry or DELETE
      const client = new SignedHttpClient(token, 5000, () => baseUrl, false);
      const calls1a: string[] = [];
      let scheduleAbortTimer: ReturnType<typeof setTimeout> | undefined;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        calls1a.push(`${method} ${new URL(urlStr).pathname}`);
        if (method === "POST" && urlStr.endsWith("/v1/file/upload/init")) {
          return makeSignedResp(
            200,
            urlStr,
            method,
            init?.headers,
            JSON.stringify({ upload_id: "u-backoff", offset: 0, segment_size: 65536 }),
          );
        }
        if (method === "PUT") {
          scheduleAbortTimer = setTimeout(() => client.abortInFlight(), 20);
          return makeSignedResp(
            500,
            urlStr,
            method,
            init?.headers,
            JSON.stringify({ err: { code: ErrorCode.INTERNAL_ERROR, msg: "transient error" } }),
          );
        }
        throw new Error(`unexpected fetch in 1a: ${method} ${urlStr}`);
      }) as typeof fetch;

      const t0 = Date.now();
      await assert.rejects(
        () => client.putFileHttp(new Blob([new Uint8Array(128)]), { remotePath: "/tmp/a.bin" }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.INTERNAL_ERROR &&
          err.msg.toLowerCase().includes("cancelled"),
      );
      if (scheduleAbortTimer) clearTimeout(scheduleAbortTimer);
      const elapsed1a = Date.now() - t0;
      assert.ok(elapsed1a < 350, `expected backoff abort well before 500ms, took ${elapsed1a}ms`);
      assert.deepEqual(calls1a, ["POST /v1/file/upload/init", "PUT /v1/file/upload/u-backoff"]);

      // 1b) abortInFlight() during inter-segment slice/read gap stops 2nd segment & commit
      const calls1b: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        calls1b.push(`${method} ${new URL(urlStr).pathname}${new URL(urlStr).search}`);
        if (method === "POST" && urlStr.endsWith("/v1/file/upload/init")) {
          return makeSignedResp(
            200,
            urlStr,
            method,
            init?.headers,
            JSON.stringify({ upload_id: "u-gap", offset: 0, segment_size: 65536 }),
          );
        }
        if (method === "PUT") {
          return makeSignedResp(200, urlStr, method, init?.headers, JSON.stringify({ offset: 65536 }));
        }
        throw new Error(`unexpected fetch in 1b: ${method} ${urlStr}`);
      }) as typeof fetch;

      const total1b = 65536 + 64;
      const fakeBlob = {
        size: total1b,
        slice(start = 0, end = total1b) {
          return {
            async arrayBuffer() {
              if (start > 0) {
                client.abortInFlight();
              }
              return new Uint8Array(end - start).buffer;
            },
          };
        },
      } as unknown as Blob;

      await assert.rejects(
        () => client.putFileHttp(fakeBlob, { remotePath: "/tmp/b.bin" }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.INTERNAL_ERROR &&
          err.msg.toLowerCase().includes("cancelled"),
      );
      assert.deepEqual(calls1b, [
        "POST /v1/file/upload/init",
        "PUT /v1/file/upload/u-gap?offset=0",
      ]);

      // 1c) Fresh request after abortInFlight() captures fresh session signal and succeeds
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const replyEnv = JSON.stringify({
          v: 1,
          type: "resp",
          id: "1",
          op: "sys.ping",
          data: { pong: true },
        });
        return makeSignedResp(200, urlStr, method, init?.headers, replyEnv);
      }) as typeof fetch;

      const pingRes = await client.httpRpc("sys.ping", {}, 5000);
      assert.equal(pingRes.pong, true);

      // 1d) NodeConnection.disconnect() clears httpBase
      const conn = new NodeConnection(baseUrl, token, "http", {}, 5000);
      (conn as unknown as { httpBase: string }).httpBase = baseUrl;
      conn.disconnect();
      assert.equal((conn as unknown as { httpBase: string }).httpBase, "");

      // 2) getFileHttpRanged() with isSeekable = false fails immediately after partial write without retry or truncateAndSeek()
      const calls2: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const rangeHdr = getHeaderVal(init?.headers, "Range");
        calls2.push(`${method} ${rangeHdr || "(full)"}`);
        if (!rangeHdr) {
          return makeSignedResp(
            413,
            urlStr,
            method,
            init?.headers,
            JSON.stringify({ err: { code: ErrorCode.BAD_REQUEST, msg: "use range" } }),
          );
        }
        // Return HTTP 206 claiming 10 bytes (0-9/10) but delivering only 4 bytes (truncated -> retryable CHECKSUM_MISMATCH)
        const expectedFull = utf8Encode("0123456789");
        const partial = utf8Encode("0123");
        return makeSignedResp(
          206,
          urlStr,
          method,
          init?.headers,
          partial,
          {
            "Content-Range": "bytes 0-9/10",
            "Content-Length": "10",
          },
          sha256BytesHex(expectedFull),
        );
      }) as typeof fetch;

      let written = 0;
      let truncateCalls = 0;
      let abortCalls = 0;
      const nonSeekableSink: FileSink = {
        isSeekable: false,
        get bytesWritten() {
          return written;
        },
        async write(chunk: Uint8Array) {
          written += chunk.byteLength;
        },
        async truncateAndSeek() {
          truncateCalls += 1;
          throw new Error("truncateAndSeek must not be called on non-seekable sink");
        },
        async close() {},
        async abort() {
          abortCalls += 1;
        },
      };

      await assert.rejects(
        () => client.getFileHttp({ remotePath: "/tmp/big.bin", sink: nonSeekableSink }),
        (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.CHECKSUM_MISMATCH,
      );
      assert.equal(written, 4);
      assert.equal(truncateCalls, 0);
      assert.equal(abortCalls, 1);
      assert.equal(calls2.length, 2, `expected no range retry for non-seekable sink, got ${calls2.join(", ")}`);

      // 3) putSegXhr() synchronous throw cleans up activeXhrs, abort listener, and idleTimer
      let xhrAbortCount = 0;
      let failInMethod: "open" | "send" = "send";
      class ThrowingMockXhr {
        responseType = "";
        status = 0;
        response: unknown = null;
        upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        ontimeout: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(): void {
          if (failInMethod === "open") {
            throw new OpsletError(ErrorCode.BAD_REQUEST, "sync xhr open failure", "file.put");
          }
        }
        setRequestHeader(): void {}
        getResponseHeader(): string | null {
          return null;
        }
        abort(): void {
          xhrAbortCount += 1;
        }
        send(): void {
          if (failInMethod === "send") {
            throw new OpsletError(ErrorCode.BAD_REQUEST, "sync xhr send failure", "file.put");
          }
        }
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = ThrowingMockXhr;

      const userAc = new AbortController();
      let activeListeners = 0;
      const origAdd = userAc.signal.addEventListener.bind(userAc.signal);
      const origRemove = userAc.signal.removeEventListener.bind(userAc.signal);
      userAc.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
        if (args[0] === "abort") activeListeners += 1;
        return origAdd(...args);
      }) as AbortSignal["addEventListener"];
      userAc.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
        if (args[0] === "abort") activeListeners -= 1;
        return origRemove(...args);
      }) as AbortSignal["removeEventListener"];

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        return makeSignedResp(
          200,
          urlStr,
          method,
          init?.headers,
          JSON.stringify({ upload_id: "u-xhr", offset: 0, segment_size: 65536 }),
        );
      }) as typeof fetch;

      failInMethod = "send";
      await assert.rejects(
        () =>
          client.putFileHttp(new Blob([new Uint8Array(32)]), {
            remotePath: "/tmp/xhr.bin",
            signal: userAc.signal,
            timeoutMs: 30,
          }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          err.msg === "sync xhr send failure",
      );
      const activeXhrs = (client as unknown as { activeXhrs: Set<unknown> }).activeXhrs;
      assert.equal(activeXhrs.size, 0, "activeXhrs must be empty after xhr.send() sync throw");
      assert.equal(activeListeners, 0, "abort listener must be removed after xhr.send() sync throw");

      // Also verify xhr.open() synchronous throw cleans up activeXhrs
      failInMethod = "open";
      await assert.rejects(
        () =>
          client.putFileHttp(new Blob([new Uint8Array(32)]), {
            remotePath: "/tmp/xhr-open.bin",
            signal: userAc.signal,
            timeoutMs: 30,
          }),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          err.msg === "sync xhr open failure",
      );
      assert.equal(activeXhrs.size, 0, "activeXhrs must be empty after xhr.open() sync throw");
      assert.equal(activeListeners, 0, "abort listener must remain 0 after xhr.open() sync throw");

      // Also verify putSegXhr() directly removes its own abort listener & idleTimer on xhr.send() sync throw
      failInMethod = "send";
      await assert.rejects(
        () =>
          (
            client as unknown as {
              putSegXhr: (
                url: string,
                segBytes: Uint8Array,
                segOffset: number,
                baseOffset: number,
                totalSize: number,
                startTs: number,
                headers: Record<string, string>,
                idleTimeoutMs: number,
                opts: { remotePath: string; signal?: AbortSignal },
                signal?: AbortSignal,
              ) => Promise<unknown>;
            }
          ).putSegXhr(
            `${baseUrl}/v1/file/upload/u-xhr?offset=0`,
            new Uint8Array(16),
            0,
            0,
            16,
            Date.now(),
            {},
            30,
            { remotePath: "/tmp/xhr-direct.bin", signal: userAc.signal },
            userAc.signal,
          ),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          err.msg === "sync xhr send failure",
      );
      assert.equal(activeXhrs.size, 0, "activeXhrs must be empty after direct putSegXhr() sync throw");
      assert.equal(activeListeners, 0, "putSegXhr() must remove its direct abort listener on sync throw");

      // Wait past idleTimeoutMs (30ms) and trigger userAc.abort() to confirm idleTimer & listener are gone
      await new Promise((r) => setTimeout(r, 60));
      userAc.abort();
      assert.equal(xhrAbortCount, 0, "idleTimer and abort listener must not invoke xhr.abort() after sync throw");
    } finally {
      globalThis.fetch = origFetch;
      if (origXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
      } else {
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = origXhr;
      }
    }
  });

  await test("isValidNodeId blocks all Object.prototype and Vue internal keys and store lookups never touch prototype", () => {
    const vueInternalIds = [
      "__v_raw",
      "__v_isReactive",
      "__v_isReadonly",
      "__v_isShallow",
      "__v_skip",
      "__v_isRef",
    ];
    const forbiddenIds = [
      "toLocaleString",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
      ...vueInternalIds,
    ];
    for (const badId of forbiddenIds) {
      assert.equal(isValidNodeId(badId), false, `expected isValidNodeId(${JSON.stringify(badId)}) to be false`);
    }
    assert.equal(isValidNodeId(""), false);
    assert.equal(isValidNodeId("a".repeat(129)), false);
    assert.equal(isValidNodeId("node-safe-1"), true);

    const { nodes, runtimes, commandHistoryMap, recentPathsMap } = useNodeStore();
    const savedNodeIds = nodes.value.map((n) => n.id);
    const createdIds: string[] = [];
    try {
      for (const badId of [
        "toLocaleString",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "__defineGetter__",
        "__proto__",
        "constructor",
        "prototype",
        ...vueInternalIds,
      ]) {
        const payload = JSON.stringify([{ id: badId, endpoint: "http://127.0.0.1:8380", name: "Bad" }]);
        assert.throws(() => previewImportNodesJson(payload, "merge"), `preview should reject id=${badId}`);
        assert.throws(() => importNodesJson(payload, "merge"), `import should reject id=${badId}`);
      }
      assert.deepEqual(
        nodes.value.map((n) => n.id),
        savedNodeIds,
        "failed imports must not alter existing nodes",
      );

      for (const badId of ["__proto__", "toLocaleString", "__v_raw", "__v_isReactive"]) {
        assert.throws(() => ensureRuntime(badId), `ensureRuntime should reject id=${badId}`);
      }
      assert.throws(() => setNodeEnv("__proto__", "K", "V"), "setNodeEnv should reject __proto__");
      assert.equal(Object.getPrototypeOf(toRaw(runtimes)), Object.prototype);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "__proto__"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "toLocaleString"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "__v_raw"), false);

      for (const protoKey of ["toLocaleString", "isPrototypeOf", "__proto__", "hasOwnProperty", "__v_raw", "__v_isReactive"]) {
        const hist = getNodeCommandHistory(protoKey);
        assert.ok(Array.isArray(hist), `getNodeCommandHistory(${protoKey}) must return array`);
        assert.equal(hist.length, 0);

        pushNodeCommandHistory(protoKey, "ls -la");
        assert.equal(Object.prototype.hasOwnProperty.call(commandHistoryMap, protoKey), false);
        assert.deepEqual(getNodeCommandHistory(protoKey), []);

        const paths = getNodeRecentPaths(protoKey);
        assert.ok(Array.isArray(paths), `getNodeRecentPaths(${protoKey}) must return array`);
        assert.equal(paths.length, 0);

        recordNodeRecentPath(protoKey, "/tmp");
        assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, protoKey), false);
        assert.deepEqual(getNodeRecentPaths(protoKey), []);

        assert.equal(getNodeRuntime(protoKey), undefined);
        disconnectNode(protoKey);
        removeNode(protoKey);
      }

      // Ensure Object.prototype methods were never mutated by disconnectNode/removeNode
      assert.equal("status" in Object.prototype.toLocaleString, false);
      assert.equal("status" in Object.prototype.isPrototypeOf, false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "toLocaleString"), false);

      // Verify getNodeRuntime preserves Vue 3 reactivity when runtime is added/mutated/removed
      const reactiveTestId = "node-reactive-check";
      const reactiveStatus = computed(() => getNodeRuntime(reactiveTestId)?.status ?? "missing");
      assert.equal(reactiveStatus.value, "missing");
      importNodesJson(
        JSON.stringify([{ id: reactiveTestId, name: "ReactiveCheck", endpoint: "http://127.0.0.1:18389" }]),
        "merge",
      );
      createdIds.push(reactiveTestId);
      assert.equal(reactiveStatus.value, "disconnected");
      runtimes[reactiveTestId].status = "connected";
      assert.equal(reactiveStatus.value, "connected");
      removeNode(reactiveTestId);
      assert.equal(reactiveStatus.value, "missing");
    } finally {
      for (const id of createdIds) {
        removeNode(id);
      }
    }
  });

  await test("updateNode disconnects when clearing MQTT fields via undefined and falls back empty name to nextEndpoint", () => {
    const { nodes, runtimes } = useNodeStore();
    const createdIds: string[] = [];
    const attachFakeConn = (nodeId: string): { calls: () => number } => {
      let disconnectCalls = 0;
      connections.set(nodeId, {
        disconnect() {
          disconnectCalls += 1;
        },
      } as unknown as NodeConnection);
      ensureRuntime(nodeId).status = "connected";
      return { calls: () => disconnectCalls };
    };

    try {
      const mqttNode = addNode({
        name: "MQTT-Clear",
        endpoint: "wss://broker.example.com/mqtt",
        token: "tok-mqtt",
        preferTransport: "mqtt",
        mqttNodeId: "node-1",
        mqttPrefix: "custom",
        mqttUsername: "alice",
        mqttPassword: "secret",
      });
      createdIds.push(mqttNode.id);

      // Non-endpoint update (rename only) must NOT disconnect an active connection
      let fake = attachFakeConn(mqttNode.id);
      updateNode(mqttNode.id, { name: "MQTT-Renamed" });
      assert.equal(fake.calls(), 0);
      assert.equal(connections.has(mqttNode.id), true);
      assert.equal(runtimes[mqttNode.id]?.status, "connected");
      assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.name, "MQTT-Renamed");

      // Clearing mqttPassword via undefined must disconnect
      updateNode(mqttNode.id, { mqttPassword: undefined });
      assert.equal(fake.calls(), 1);
      assert.equal(connections.has(mqttNode.id), false);
      assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
      assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttPassword, "");

      // Clearing mqttUsername via undefined (switching to anonymous) must disconnect even when password is already ""
      fake = attachFakeConn(mqttNode.id);
      updateNode(mqttNode.id, { mqttUsername: undefined, mqttPassword: "" });
      assert.equal(fake.calls(), 1);
      assert.equal(connections.has(mqttNode.id), false);
      assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
      assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttUsername, undefined);

      // Clearing mqttPrefix via undefined must disconnect
      fake = attachFakeConn(mqttNode.id);
      updateNode(mqttNode.id, { mqttPrefix: undefined });
      assert.equal(fake.calls(), 1);
      assert.equal(connections.has(mqttNode.id), false);
      assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
      assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttPrefix, undefined);

      // Re-clearing an already undefined mqttPrefix must NOT disconnect
      fake = attachFakeConn(mqttNode.id);
      updateNode(mqttNode.id, { mqttPrefix: undefined });
      assert.equal(fake.calls(), 0);
      assert.equal(connections.has(mqttNode.id), true);
      assert.equal(runtimes[mqttNode.id]?.status, "connected");

      // Clearing mqttNodeId via undefined must disconnect
      updateNode(mqttNode.id, { mqttNodeId: undefined });
      assert.equal(fake.calls(), 1);
      assert.equal(connections.has(mqttNode.id), false);
      assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
      assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttNodeId, undefined);

      // Empty name with updated endpoint must fall back to the new endpoint, not the old one
      const directNode = addNode({
        name: "Direct-Old",
        endpoint: "https://old-host",
        token: "tok-direct",
        preferTransport: "auto",
      });
      createdIds.push(directNode.id);

      fake = attachFakeConn(directNode.id);
      updateNode(directNode.id, { name: "", endpoint: "https://new-host" });
      assert.equal(fake.calls(), 1);
      assert.equal(connections.has(directNode.id), false);
      assert.equal(runtimes[directNode.id]?.status, "disconnected");
      const updatedDirect = nodes.value.find((n) => n.id === directNode.id);
      assert.equal(updatedDirect?.endpoint, "https://new-host");
      assert.equal(updatedDirect?.name, "https://new-host");

      // Whitespace-only name with trimmed new endpoint also falls back to trimmed new endpoint
      updateNode(directNode.id, { name: "   ", endpoint: "  https://next-host  " });
      assert.equal(updatedDirect?.endpoint, "https://next-host");
      assert.equal(updatedDirect?.name, "https://next-host");
    } finally {
      for (const id of createdIds) {
        connections.delete(id);
        removeNode(id);
      }
    }
  });

  await test("nodeConn: connectNode rejects and disconnects when cancelled, superseded, or removed while pending", async () => {
    const createdIds: string[] = [];
    const origConnect = NodeConnection.prototype.connect;
    const origDisconnect = NodeConnection.prototype.disconnect;

    const makeInfo = (hostname: string, cwd: string): NodeInfo => ({
      node_id: hostname,
      hostname,
      os: "linux",
      arch: "amd64",
      version: "1.0.0",
      caps: [],
      limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
      uptime_sec: 100,
      cwd,
      active_tasks: 0,
      active_xfers: 0,
    });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (v: T) => void;
      reject: (e: unknown) => void;
    }
    const defer = <T>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const connectQueue: Array<{ conn: NodeConnection; d: Deferred<NodeInfo> }> = [];
    const disconnectCounts = new Map<NodeConnection, number>();

    NodeConnection.prototype.connect = function (this: NodeConnection): Promise<NodeInfo> {
      const d = defer<NodeInfo>();
      connectQueue.push({ conn: this, d });
      return d.promise;
    };
    NodeConnection.prototype.disconnect = function (this: NodeConnection): void {
      disconnectCounts.set(this, (disconnectCounts.get(this) ?? 0) + 1);
    };

    try {
      // Case 1: disconnectNode while activeConn.connect() is pending -> rejects with err.cancelled and calls disconnect()
      const n1 = addNode({
        name: "Conn-Cancel",
        endpoint: "http://127.0.0.1:18401",
        token: "tok-1",
        preferTransport: "auto",
      });
      createdIds.push(n1.id);

      const p1 = connectNode(n1.id);
      assert.equal(connectQueue.length, 1);
      const firstAttempt = connectQueue.shift()!;
      disconnectNode(n1.id);
      assert.equal(disconnectCounts.get(firstAttempt.conn), 1);

      firstAttempt.d.resolve(makeInfo("stale-host", "/stale"));
      await assert.rejects(
        p1,
        (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
      );
      assert.equal(disconnectCounts.get(firstAttempt.conn), 2);
      const rt1 = getNodeRuntime(n1.id);
      assert.ok(rt1);
      assert.equal(rt1.status, "disconnected");
      assert.equal(rt1.error, undefined);
      assert.equal(rt1.cwdInitialized, false);
      assert.equal(rt1.cwd, "/");

      // Case 2: superseded by a second connectNode while first connect() is pending -> first rejects, second stays intact
      const pOld = connectNode(n1.id);
      const oldAttempt = connectQueue.shift()!;
      disconnectNode(n1.id);
      const pNew = connectNode(n1.id);
      const newAttempt = connectQueue.shift()!;

      newAttempt.d.resolve(makeInfo("new-host", "/new-cwd"));
      const newInfo = await pNew;
      assert.equal(newInfo.hostname, "new-host");
      assert.equal(connections.get(n1.id), newAttempt.conn);
      assert.equal(rt1.cwd, "/new-cwd");

      oldAttempt.d.resolve(makeInfo("old-host", "/old-cwd"));
      await assert.rejects(
        pOld,
        (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
      );
      assert.equal(disconnectCounts.get(oldAttempt.conn), 2);
      assert.equal(disconnectCounts.get(newAttempt.conn) ?? 0, 0);
      assert.equal(connections.get(n1.id), newAttempt.conn);
      assert.equal(rt1.cwd, "/new-cwd");
      assert.equal(rt1.error, undefined);

      // Case 3: removeNode while activeConn.connect() is pending -> rejects and does not resurrect zombie runtime
      const n2 = addNode({
        name: "Conn-Remove",
        endpoint: "http://127.0.0.1:18402",
        token: "tok-2",
        preferTransport: "auto",
      });
      createdIds.push(n2.id);

      const pRemoved = connectNode(n2.id);
      const removedAttempt = connectQueue.shift()!;
      removeNode(n2.id);
      removedAttempt.d.resolve(makeInfo("removed-host", "/removed"));
      await assert.rejects(
        pRemoved,
        (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
      );
      assert.equal(disconnectCounts.get(removedAttempt.conn), 2);
      assert.equal(getNodeRuntime(n2.id), undefined);
    } finally {
      NodeConnection.prototype.connect = origConnect;
      NodeConnection.prototype.disconnect = origDisconnect;
      for (const id of createdIds) {
        connectingPromises.delete(id);
        connections.delete(id);
        removeNode(id);
      }
    }
  });

  await test("nodeConn: refreshNodeInfo/reloadNode/confirmNodeReload guard existence and post-await settlement identity", async () => {
    const createdIds: string[] = [];
    const { runtimes } = useNodeStore();

    const makeInfo = (hostname: string): NodeInfo => ({
      node_id: hostname,
      hostname,
      os: "linux",
      arch: "amd64",
      version: "1.0.0",
      caps: [],
      limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
      uptime_sec: 42,
      cwd: "/srv",
      active_tasks: 0,
      active_xfers: 0,
    });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (v: T) => void;
      reject: (e: unknown) => void;
    }
    const defer = <T>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    try {
      const node = addNode({
        name: "Async-Guard",
        endpoint: "http://127.0.0.1:18403",
        token: "tok-guard",
        preferTransport: "auto",
      });
      createdIds.push(node.id);
      const rt = getNodeRuntime(node.id)!;

      // 1a) refreshNodeInfo interrupted by disconnectNode must NOT write "disconnected by user" to rt.error
      const fetchAbortD = defer<NodeInfo>();
      const connAbort = {
        status: "connected",
        fetchInfo: () => fetchAbortD.promise,
        disconnect: () => {
          fetchAbortD.reject(new Error("disconnected by user"));
        },
      } as unknown as NodeConnection;
      connections.set(node.id, connAbort);
      rt.status = "connected";
      rt.error = undefined;

      const refreshAbortP = refreshNodeInfo(node.id);
      disconnectNode(node.id);
      await assert.rejects(refreshAbortP, /disconnected by user/);
      assert.equal(rt.status, "disconnected");
      assert.equal(rt.error, undefined);

      // 1b) Stale refreshNodeInfo resolving after reconnect must NOT clobber new connection's rt.info/rt.rttMs
      const staleFetchD = defer<NodeInfo>();
      const connOldRefresh = {
        status: "connected",
        fetchInfo: () => staleFetchD.promise,
        disconnect: () => {},
      } as unknown as NodeConnection;
      const connNewRefresh = {
        status: "connected",
        fetchInfo: async () => makeInfo("new-info"),
        disconnect: () => {},
      } as unknown as NodeConnection;
      connections.set(node.id, connOldRefresh);
      rt.status = "connected";

      const staleRefreshP = refreshNodeInfo(node.id);
      connections.set(node.id, connNewRefresh);
      rt.info = makeInfo("new-info");
      rt.rttMs = 17;
      rt.error = undefined;

      staleFetchD.resolve(makeInfo("stale-info"));
      await staleRefreshP;
      assert.equal(rt.info?.hostname, "new-info");
      assert.equal(rt.rttMs, 17);
      assert.equal(rt.error, undefined);

      // 2a) Stale reloadNode settling after reconnect must NOT disconnect new conn or overwrite reload state
      const staleReloadD = defer<ReloadResult>();
      const connOldReload = {
        status: "connected",
        reload: () => staleReloadD.promise,
        disconnect: () => {},
      } as unknown as NodeConnection;
      let newConnDisconnects = 0;
      const connNewReload = {
        status: "connected",
        disconnect: () => {
          newConnDisconnects += 1;
        },
      } as unknown as NodeConnection;
      connections.set(node.id, connOldReload);
      rt.status = "connected";
      rt.reloadConfigPath = "/etc/current.json";
      rt.reloadConfirmDeadlineMs = undefined;

      const staleReloadP = reloadNode(node.id, { confirmTimeoutSec: 30 });
      connections.set(node.id, connNewReload);

      staleReloadD.resolve({
        ok: true,
        reloading: true,
        config_path: "/etc/stale.json",
        confirm_timeout_sec: 30,
        forced: false,
        active_tasks: 0,
        active_xfers: 0,
      });
      const reloadRes = await staleReloadP;
      assert.equal(reloadRes.config_path, "/etc/stale.json");
      assert.equal(newConnDisconnects, 0);
      assert.equal(connections.get(node.id), connNewReload);
      assert.equal(rt.reloadConfigPath, "/etc/current.json");
      assert.equal(rt.reloadConfirmDeadlineMs, undefined);

      // 2b) Stale confirmNodeReload settling after reconnect must NOT clear new reloadConfirmDeadlineMs
      const staleConfirmD = defer<ConfirmReloadResult>();
      const connOldConfirm = {
        status: "connected",
        confirmReload: () => staleConfirmD.promise,
        disconnect: () => {},
      } as unknown as NodeConnection;
      const connNewConfirm = {
        status: "connected",
        disconnect: () => {},
      } as unknown as NodeConnection;
      connections.set(node.id, connOldConfirm);
      const nextDeadline = Date.now() + 60_000;

      const staleConfirmP = confirmNodeReload(node.id);
      connections.set(node.id, connNewConfirm);
      rt.reloadConfirmDeadlineMs = nextDeadline;

      staleConfirmD.resolve({ ok: true, confirmed: true, reload_count: 1 });
      const confirmRes = await staleConfirmP;
      assert.equal(confirmRes.confirmed, true);
      assert.equal(rt.reloadConfirmDeadlineMs, nextDeadline);

      // 3) Settling after removeNode & calling APIs on deleted node must NOT create zombie runtimes[id]
      const rmNode = addNode({
        name: "Removed-Midflight",
        endpoint: "http://127.0.0.1:18404",
        token: "tok-rm",
        preferTransport: "auto",
      });
      createdIds.push(rmNode.id);
      const rmReloadD = defer<ReloadResult>();
      const rmConfirmD = defer<ConfirmReloadResult>();
      const rmConn = {
        status: "connected",
        reload: () => rmReloadD.promise,
        confirmReload: () => rmConfirmD.promise,
        disconnect: () => {},
      } as unknown as NodeConnection;
      connections.set(rmNode.id, rmConn);
      getNodeRuntime(rmNode.id)!.status = "connected";

      const rmReloadP = reloadNode(rmNode.id, { confirmTimeoutSec: 15 });
      const rmConfirmP = confirmNodeReload(rmNode.id);
      removeNode(rmNode.id);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, rmNode.id), false);

      rmReloadD.resolve({
        ok: true,
        reloading: true,
        config_path: "/etc/deleted.json",
        confirm_timeout_sec: 15,
        forced: false,
        active_tasks: 0,
        active_xfers: 0,
      });
      rmConfirmD.resolve({ ok: true, confirmed: true, reload_count: 2 });
      await rmReloadP;
      await rmConfirmP;
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, rmNode.id), false);

      // Direct calls on deleted node even with a stale connected entry in connections must reject without creating runtime
      const deletedId = "deleted-node-zombie-check";
      connections.set(deletedId, {
        status: "connected",
        fetchInfo: async () => makeInfo("zombie"),
        reload: async () => ({
          ok: true,
          reloading: true,
          config_path: "",
          confirm_timeout_sec: 0,
          forced: false,
          active_tasks: 0,
          active_xfers: 0,
        }),
        confirmReload: async () => ({ ok: true, confirmed: false, reload_count: 0 }),
        disconnect: () => {},
      } as unknown as NodeConnection);
      try {
        await assert.rejects(refreshNodeInfo(deletedId), /node not found/);
        await assert.rejects(reloadNode(deletedId), /node not found/);
        await assert.rejects(confirmNodeReload(deletedId), /node not found/);
        assert.equal(Object.prototype.hasOwnProperty.call(runtimes, deletedId), false);
      } finally {
        connections.delete(deletedId);
      }
    } finally {
      for (const id of createdIds) {
        connectingPromises.delete(id);
        connections.delete(id);
        removeNode(id);
      }
    }
  });

  await test("MqttWsClient mixed Blob/ArrayBuffer ordering, keepalive heartbeat derivation, protocol compliance, and reconnect backpressure guard", async () => {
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

  await test("sec.ts zeroizes handleResp sid-mismatch keys, hsNonceInit transitions, and HMAC/HKDF intermediates", () => {
    const sk = "zeroize-test-sk-0123456789abcdef";
    const skBytes = utf8Encode(sk);
    const channelId = "mqtt:opslet/node1/c/c-zeroizetest00000000000000";
    const aadDown = "mqtt:c2a:opslet/node1/c/c-zeroizetest00000000000000/ctrl/down";
    const aadUp = "mqtt:a2c:opslet/node1/c/c-zeroizetest00000000000000/ctrl/up";

    const origFill = Uint8Array.prototype.fill;
    const captureZeroWipes = <T>(fn: () => T): { result: T; wiped: Map<number, string[]> } => {
      const wiped = new Map<number, string[]>();
      Uint8Array.prototype.fill = function (
        this: Uint8Array,
        value: number,
        start?: number,
        end?: number,
      ): Uint8Array {
        if (value === 0 && start === undefined && end === undefined && this.byteLength > 0) {
          const list = wiped.get(this.byteLength) ?? [];
          list.push(bytesToHex(this));
          wiped.set(this.byteLength, list);
        }
        return origFill.call(this, value, start, end);
      };
      try {
        return { result: fn(), wiped };
      } finally {
        Uint8Array.prototype.fill = origFill;
      }
    };

    // 1) handleResp() wipes freshly derived kC2a/kA2c when rec.sid does not match derived sid
    const sessMismatch = new SecSession({ encrypt: true });
    const initPkt = sessMismatch.buildInit(sk, aadDown, "node1");
    const initRec = peekRecord(initPkt);
    assert.ok(initRec);
    const nonceInit = initRec.payload.subarray(0, 16);
    const nonceResp = new Uint8Array(16).fill(0x5a);
    const expectedKeys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, true);
    const wrongSid = expectedKeys.sid === 1n ? 2n : expectedKeys.sid + 1n;
    const respPayload = new Uint8Array(32);
    respPayload.set(nonceInit, 0);
    respPayload.set(nonceResp, 16);
    const badSidResp = sealRecord(
      RecType.AUTH_RESP,
      wrongSid,
      0n,
      skBytes,
      aadUp,
      respPayload,
      SEC_VER_ALG_AEAD,
    );
    const mismatchRun = captureZeroWipes(() =>
      sessMismatch.handleResp(sk, aadUp, channelId, badSidResp),
    );
    assert.equal(mismatchRun.result, false);
    assert.equal(sessMismatch.isReady, false);
    assert.equal(sessMismatch.isHandshakeInFlight, true);
    const wiped32 = mismatchRun.wiped.get(32) ?? [];
    assert.ok(wiped32.includes(bytesToHex(expectedKeys.kC2a)));
    assert.ok(wiped32.includes(bytesToHex(expectedKeys.kA2c)));
    sessMismatch.reset();

    // 2) hsNonceInit is zeroed on overwrite (buildInit), cancelHandshake(), timeout, and completion
    const origNowDesc = Object.getOwnPropertyDescriptor(globalThis.performance, "now");
    let fakeNow = 200_000;
    Object.defineProperty(globalThis.performance, "now", {
      value: () => fakeNow,
      configurable: true,
      writable: true,
    });
    try {
      const sess = new SecSession();
      const readHsNonce = (): Uint8Array =>
        (sess as unknown as { hsNonceInit: Uint8Array }).hsNonceInit;

      sess.buildInit(sk, aadDown, "node1");
      const n1 = readHsNonce();
      assert.equal(n1.byteLength, 16);
      assert.ok(n1.some((b) => b !== 0));

      // Overwrite on second buildInit
      sess.buildInit(sk, aadDown, "node1");
      assert.equal(n1.every((b) => b === 0), true);
      const n2 = readHsNonce();
      assert.ok(n2 !== n1);
      assert.ok(n2.some((b) => b !== 0));

      // Explicit cancelHandshake()
      sess.cancelHandshake();
      assert.equal(n2.every((b) => b === 0), true);
      assert.equal(sess.isHandshakeInFlight, false);

      // Timeout expiry in isHandshakeInFlight getter
      sess.buildInit(sk, aadDown, "node1");
      const n3 = readHsNonce();
      assert.ok(n3.some((b) => b !== 0));
      fakeNow += HANDSHAKE_TIMEOUT_MS;
      assert.equal(sess.isHandshakeInFlight, false);
      assert.equal(n3.every((b) => b === 0), true);

      // Completion in handleResp()
      const okInit = sess.buildInit(sk, aadDown, "node1");
      const n4 = readHsNonce();
      assert.ok(n4.some((b) => b !== 0));
      const okInitRec = peekRecord(okInit);
      assert.ok(okInitRec);
      const okNonceInit = okInitRec.payload.subarray(0, 16);
      const okNonceResp = new Uint8Array(16).fill(0x7c);
      const okKeys = deriveSessionKeys(sk, okNonceInit, okNonceResp, channelId, false);
      const okRespPayload = new Uint8Array(32);
      okRespPayload.set(okNonceInit, 0);
      okRespPayload.set(okNonceResp, 16);
      const okRespPkt = sealRecord(
        RecType.AUTH_RESP,
        okKeys.sid,
        0n,
        skBytes,
        aadUp,
        okRespPayload,
        SEC_VER_ALG,
      );
      assert.equal(sess.handleResp(sk, aadUp, channelId, okRespPkt), true);
      assert.equal(sess.isHandshakeInFlight, false);
      assert.equal(n4.every((b) => b === 0), true);
      sess.reset();
    } finally {
      if (origNowDesc) {
        Object.defineProperty(globalThis.performance, "now", origNowDesc);
      } else {
        delete (globalThis.performance as { now?: unknown }).now;
      }
    }

    // 3) hmacSha256 & hkdfExpand preserve caller inputs, match node:crypto, and wipe intermediates
    const shortKey = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const shortKeyCopy = shortKey.slice();
    const longKey = new Uint8Array(100).map((_, i) => (i * 13 + 7) & 0xff);
    const longKeyCopy = longKey.slice();
    const msg = utf8Encode("zeroize-hmac-message");
    const msgCopy = msg.slice();

    const hmacShort = captureZeroWipes(() => hmacSha256(shortKey, msg));
    assert.equal(
      bytesToHex(hmacShort.result),
      crypto.createHmac("sha256", shortKeyCopy).update(msgCopy).digest("hex"),
    );
    assert.deepEqual(shortKey, shortKeyCopy);
    assert.deepEqual(msg, msgCopy);
    assert.ok((hmacShort.wiped.get(64)?.length ?? 0) >= 3);
    assert.ok((hmacShort.wiped.get(32)?.length ?? 0) >= 1);

    const hmacLong = captureZeroWipes(() => hmacSha256(longKey, msg));
    assert.equal(
      bytesToHex(hmacLong.result),
      crypto.createHmac("sha256", longKeyCopy).update(msgCopy).digest("hex"),
    );
    assert.deepEqual(longKey, longKeyCopy);
    assert.ok((hmacLong.wiped.get(32)?.length ?? 0) >= 2);

    assert.equal(
      bytesToHex(hmacSha256("string-key", "string-msg")),
      crypto.createHmac("sha256", "string-key").update("string-msg").digest("hex"),
    );

    const prk = new Uint8Array(32).map((_, i) => (i + 1) & 0xff);
    const prkCopy = prk.slice();
    const info = utf8Encode("opslet-hkdf-info-v1");
    const infoCopy = info.slice();
    const hkdfRun = captureZeroWipes(() => hkdfExpand(prk, info, 72));
    assert.deepEqual(prk, prkCopy);
    assert.deepEqual(info, infoCopy);
    // Parity check against manual RFC 5869 blocks using node:crypto
    const t1 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([infoCopy, Buffer.from([1])])).digest();
    const t2 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([t1, infoCopy, Buffer.from([2])])).digest();
    const t3 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([t2, infoCopy, Buffer.from([3])])).digest();
    const expectedOkm = Buffer.concat([t1, t2, t3]).subarray(0, 72);
    assert.equal(bytesToHex(hkdfRun.result), bytesToHex(expectedOkm));
    const hkdfWiped32 = hkdfRun.wiped.get(32) ?? [];
    assert.ok(hkdfWiped32.includes(bytesToHex(t1)));
    assert.ok(hkdfWiped32.includes(bytesToHex(t2)));
    assert.ok(hkdfWiped32.includes(bytesToHex(t3)));
    assert.equal(hkdfExpand(prk, info, 0).byteLength, 0);
  });

  await test("MqttChannel resets SecSession before clearing or replacing in cleanup, performHandshake, and handleClosed", async () => {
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

  await test("BrowserStreamMux: closed streams drop late frames/events with bounded FIFO and reuse/failAll reset", async () => {
    const mux = new BrowserStreamMux();
    const makeFrame = (streamId: number, seq: number, text = "chunk", flags = 0) => ({
      ver: 1,
      kind: StreamKind.STDOUT,
      streamId,
      seq,
      flags,
      payload: utf8Encode(text),
    });
    const makeExit = (streamId: number) => ({
      v: 1,
      type: "event" as const,
      id: `ev-${streamId}`,
      op: "exec.exit",
      ts: Date.now(),
      data: { stream_id: streamId, exit_code: 0, timed_out: false },
    });

    // 1) Closing a stream drops subsequent late frames and events instead of leaking into early buffers.
    const outputs: string[] = [];
    const task = new RemoteExecHandle({
      taskId: "t-close",
      streamId: 1001,
      transport: "ws",
      rpcFn: async () => ({}),
      onStdout: (text) => outputs.push(text),
      expectEofFrame: true,
      onCleanup: () => mux.closeStream(1001),
    });
    mux.registerTask(1001, task);
    mux.closeStream(1001);
    assert.equal(mux.closedStreams.has(1001), true);
    mux.dispatchFrame(makeFrame(1001, 0, "late-frame"));
    mux.dispatchEvent(makeExit(1001));
    assert.equal(mux.earlyFrames.size, 0);
    assert.equal(mux.earlyEvents.size, 0);
    assert.equal(outputs.length, 0);

    // 2) Re-registering the same stream ID clears its tombstone and accepts live frames.
    const task2 = new RemoteExecHandle({
      taskId: "t-reuse",
      streamId: 1001,
      transport: "ws",
      rpcFn: async () => ({}),
      onStdout: (text) => outputs.push(text),
      expectEofFrame: true,
      onCleanup: () => mux.closeStream(1001),
    });
    mux.registerTask(1001, task2);
    assert.equal(mux.closedStreams.has(1001), false);
    mux.dispatchFrame(makeFrame(1001, 0, "reused-ok"));
    assert.deepEqual(outputs, ["reused-ok"]);
    mux.closeStream(1001);

    // 3) Bounded FIFO capacity (256): oldest tombstones are evicted when closing > 256 streams.
    for (let sid = 1; sid <= 260; sid += 1) {
      mux.closeStream(sid);
    }
    assert.equal(mux.closedStreams.size, 256);
    assert.equal(mux.closedStreams.has(1), false);
    assert.equal(mux.closedStreams.has(4), false);
    assert.equal(mux.closedStreams.has(5), true);
    assert.equal(mux.closedStreams.has(260), true);
    mux.dispatchFrame(makeFrame(260, 0, "still-closed"));
    assert.equal(mux.earlyFrames.has(260), false);
    mux.dispatchFrame(makeFrame(1, 0, "evicted-tombstone"));
    assert.equal(mux.earlyFrames.get(1)?.length, 1);

    // 4) failAll() clears closedStreams and earlyOverflowed so reused IDs after reconnect work cleanly.
    mux.failAll("transport reset");
    assert.equal(mux.closedStreams.size, 0);
    assert.equal(mux.earlyOverflowed.size, 0);
    assert.equal(mux.earlyFrames.size, 0);
    mux.dispatchFrame(makeFrame(260, 0, "after-reconnect"));
    assert.equal(mux.earlyFrames.get(260)?.length, 1);
  });

  await test("BrowserStreamMux: flushEarly stops immediately when stream closes mid-flush without re-queuing", async () => {
    const mux = new BrowserStreamMux();
    const sid1 = 2001;
    // Queue an error frame followed by a normal stdout frame and an exit event.
    mux.dispatchFrame({
      ver: 1,
      kind: StreamKind.STDOUT,
      streamId: sid1,
      seq: 0,
      flags: FLAG_ERR,
      payload: utf8Encode("boom"),
    });
    mux.dispatchFrame({
      ver: 1,
      kind: StreamKind.STDOUT,
      streamId: sid1,
      seq: 1,
      flags: 0,
      payload: utf8Encode("trailing-stdout"),
    });
    mux.dispatchEvent({
      v: 1,
      type: "event",
      id: "ev-2001",
      op: "exec.exit",
      ts: Date.now(),
      data: { stream_id: sid1, exit_code: 1, timed_out: false },
    });

    const seen: string[] = [];
    const task1 = new RemoteExecHandle({
      taskId: "t-flush-err",
      streamId: sid1,
      transport: "ws",
      rpcFn: async () => ({}),
      onStdout: (text) => seen.push(text),
      expectEofFrame: true,
      onCleanup: () => mux.closeStream(sid1),
    });
    mux.registerTask(sid1, task1);
    mux.flushEarly(sid1);

    await assert.rejects(task1.wait(), /boom/);
    assert.deepEqual(seen, []);
    assert.equal(mux.streamTasks.has(sid1), false);
    assert.equal(mux.earlyFrames.size, 0);
    assert.equal(mux.earlyEvents.size, 0);
    assert.equal(mux.closedStreams.has(sid1), true);

    // Also test mid-event termination during flushEarly (EOF frame + exit event + trailing duplicate event).
    const sid2 = 2002;
    mux.dispatchFrame({
      ver: 1,
      kind: StreamKind.STDOUT,
      streamId: sid2,
      seq: 0,
      flags: FLAG_EOF,
      payload: utf8Encode("done"),
    });
    mux.dispatchEvent({
      v: 1,
      type: "event",
      id: "ev-2002-a",
      op: "exec.exit",
      ts: Date.now(),
      data: { stream_id: sid2, exit_code: 0, timed_out: false },
    });
    mux.dispatchEvent({
      v: 1,
      type: "event",
      id: "ev-2002-b",
      op: "exec.exit",
      ts: Date.now(),
      data: { stream_id: sid2, exit_code: 0, timed_out: false },
    });

    const task2 = new RemoteExecHandle({
      taskId: "t-flush-exit",
      streamId: sid2,
      transport: "ws",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onCleanup: () => mux.closeStream(sid2),
    });
    mux.registerTask(sid2, task2);
    mux.flushEarly(sid2);

    const res2 = await task2.wait();
    assert.equal(res2.stdout, "done");
    assert.equal(res2.exitCode, 0);
    assert.equal(mux.earlyFrames.size, 0);
    assert.equal(mux.earlyEvents.size, 0);
    assert.equal(mux.closedStreams.has(sid2), true);
  });

  await test("BrowserStreamMux: early frame/event overflow warns once and fails stream explicitly on flushEarly", async () => {
    const mux = new BrowserStreamMux();
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      // 1) Frame buffer overflow (>64 frames) warns once and fails registered task on flushEarly.
      const sidFrames = 3001;
      for (let i = 0; i < 70; i += 1) {
        mux.dispatchFrame({
          ver: 1,
          kind: StreamKind.STDOUT,
          streamId: sidFrames,
          seq: i,
          flags: 0,
          payload: utf8Encode(`f${i}`),
        });
      }
      assert.equal(mux.earlyFrames.get(sidFrames)?.length, 64);
      assert.equal(mux.earlyOverflowed.has(sidFrames), true);
      assert.equal(warnings.length, 1);
      assert.ok(/early frames buffer overflow.*3001/.test(warnings[0]));

      // Already-overflowed stream drops early events on the other channel without allocating.
      mux.dispatchEvent({
        v: 1,
        type: "event",
        id: "ev-cross-3001",
        op: "exec.exit",
        ts: Date.now(),
        data: { stream_id: sidFrames, exit_code: 0, timed_out: false },
      });
      assert.equal(mux.earlyEvents.has(sidFrames), false);

      // Calling flushEarly without a registered consumer is a no-op and preserves state.
      mux.flushEarly(sidFrames);
      assert.equal(mux.earlyOverflowed.has(sidFrames), true);
      assert.equal(mux.earlyFrames.get(sidFrames)?.length, 64);

      const received: string[] = [];
      const task = new RemoteExecHandle({
        taskId: "t-overflow",
        streamId: sidFrames,
        transport: "ws",
        rpcFn: async () => ({}),
        onStdout: (text) => received.push(text),
        expectEofFrame: true,
        onCleanup: () => mux.closeStream(sidFrames),
      });
      mux.registerTask(sidFrames, task);
      mux.flushEarly(sidFrames);
      assert.equal(mux.earlyOverflowed.has(sidFrames), false);
      assert.equal(mux.earlyFrames.has(sidFrames), false);
      assert.equal(mux.streamTasks.has(sidFrames), false);
      assert.equal(mux.closedStreams.has(sidFrames), true);
      assert.deepEqual(received, []);
      await assert.rejects(task.wait(), /early stream buffer overflow/);

      // 2) Event buffer overflow (>32 events) warns once, drops cross-channel frames, and closes/fails receiver on flushEarly.
      const sidEvents = 3002;
      for (let i = 0; i < 35; i += 1) {
        mux.dispatchEvent({
          v: 1,
          type: "event",
          id: `ev-ov-${i}`,
          op: "file.seg.hash",
          ts: Date.now(),
          data: { stream_id: sidEvents, seg_idx: i },
        });
      }
      assert.equal(mux.earlyEvents.get(sidEvents)?.length, 32);
      assert.equal(mux.earlyOverflowed.has(sidEvents), true);
      assert.equal(warnings.length, 2);
      assert.ok(/early events buffer overflow.*3002/.test(warnings[1]));

      mux.dispatchFrame({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: sidEvents,
        seq: 0,
        flags: 0,
        payload: utf8Encode("drop-me"),
      });
      assert.equal(mux.earlyFrames.has(sidEvents), false);

      const receiver = new WsFileReceiver({
        streamId: sidEvents,
        xferId: "x-overflow",
        sink: new MemoryBlobSink(1024),
        sendAck: () => {},
        sendEvent: () => {},
        idleTimeoutMs: 5000,
      });
      mux.registerReceiver(sidEvents, receiver);
      mux.flushEarly(sidEvents);
      assert.equal(mux.earlyOverflowed.has(sidEvents), false);
      assert.equal(mux.earlyEvents.has(sidEvents), false);
      assert.equal(mux.streamReceivers.has(sidEvents), false);
      assert.equal(mux.closedStreams.has(sidEvents), true);
      await assert.rejects(receiver.wait(), /early stream buffer overflow/);

      // Late frames/events after overflow closeStream must be dropped rather than re-buffered.
      mux.dispatchFrame({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: sidEvents,
        seq: 1,
        flags: 0,
        payload: utf8Encode("late"),
      });
      mux.dispatchEvent({
        v: 1,
        type: "event",
        id: "ev-late-3002",
        op: "file.done",
        ts: Date.now(),
        data: { stream_id: sidEvents, size: 0 },
      });
      assert.equal(mux.earlyFrames.has(sidEvents), false);
      assert.equal(mux.earlyEvents.has(sidEvents), false);

      // 3) Evicting an overflowed unregistered stream also cleans up earlyOverflowed.
      const sidEvict = 4000;
      for (let i = 0; i < 66; i += 1) {
        mux.dispatchFrame({
          ver: 1,
          kind: StreamKind.STDOUT,
          streamId: sidEvict,
          seq: i,
          flags: 0,
          payload: utf8Encode("x"),
        });
      }
      assert.equal(mux.earlyOverflowed.has(sidEvict), true);
      for (let sid = 4001; sid <= 4064; sid += 1) {
        mux.dispatchFrame({
          ver: 1,
          kind: StreamKind.STDOUT,
          streamId: sid,
          seq: 0,
          flags: 0,
          payload: utf8Encode("y"),
        });
      }
      assert.equal(mux.earlyFrames.has(sidEvict), false);
      assert.equal(mux.earlyOverflowed.has(sidEvict), false);
    } finally {
      console.warn = origWarn;
    }
  });

  await test("BrowserStreamMux: failAll isolates throwing callbacks and leaves no stale tombstones", async () => {
    const mux = new BrowserStreamMux();
    const calls: string[] = [];

    mux.pendingRpcs.set("rpc-throw", {
      resolve: () => {},
      reject: () => {
        calls.push("rpc-throw");
        throw new Error("rpc reject failed");
      },
    });
    mux.pendingRpcs.set("rpc-ok", {
      resolve: () => {},
      reject: (err) => {
        calls.push(`rpc-ok:${err.message}`);
      },
    });

    const throwingTask = new RemoteExecHandle({
      taskId: "t-throw",
      streamId: 5001,
      transport: "ws",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onCleanup: () => {
        mux.closeStream(5001);
        throw new Error("task cleanup failed");
      },
    });
    const okTask = new RemoteExecHandle({
      taskId: "t-ok",
      streamId: 5002,
      transport: "ws",
      rpcFn: async () => ({}),
      expectEofFrame: true,
      onCleanup: () => {
        mux.closeStream(5002);
        calls.push("task-ok-cleanup");
      },
    });
    const sender = new WsFileSender({
      streamId: 5003,
      xferId: "x-send",
      chunkSize: 1024,
      window: 4,
      sendEvent: () => {},
    });
    const receiver = new WsFileReceiver({
      streamId: 5004,
      xferId: "x-recv",
      sink: new MemoryBlobSink(1024),
      sendAck: () => {},
      sendEvent: () => {},
      idleTimeoutMs: 5000,
    });

    mux.registerTask(5001, throwingTask);
    mux.registerTask(5002, okTask);
    mux.registerSender(5003, sender);
    mux.registerReceiver(5004, receiver);
    mux.closeStream(5099);

    mux.failAll("link dropped");

    assert.ok(calls.includes("rpc-throw"));
    assert.ok(calls.some((c) => c.startsWith("rpc-ok:") && c.includes("link dropped")));
    assert.ok(calls.includes("task-ok-cleanup"));
    await assert.rejects(okTask.wait(), /link dropped/);
    await assert.rejects(
      sender.sendBlob(new Blob([new Uint8Array(4)]), () => {}),
      /link dropped/,
    );
    await assert.rejects(receiver.wait(), /link dropped/);

    assert.equal(mux.pendingRpcs.size, 0);
    assert.equal(mux.streamTasks.size, 0);
    assert.equal(mux.streamSenders.size, 0);
    assert.equal(mux.streamReceivers.size, 0);
    assert.equal(mux.earlyFrames.size, 0);
    assert.equal(mux.earlyEvents.size, 0);
    assert.equal(mux.earlyOverflowed.size, 0);
    assert.equal(mux.closedStreams.size, 0);
  });

  await test("nodeTransfer: guard deleted nodes at entry and post-connect abort/delete races", async () => {
    const createdIds: string[] = [];
    const { runtimes, recentPathsMap } = useNodeStore();
    const origConnect = NodeConnection.prototype.connect;
    const origDisconnect = NodeConnection.prototype.disconnect;
    const origPutFile = NodeConnection.prototype.putFile;
    const origGetFile = NodeConnection.prototype.getFile;

    const makeInfo = (hostname: string): NodeInfo => ({
      node_id: hostname,
      hostname,
      os: "linux",
      arch: "amd64",
      version: "1.0.0",
      caps: ["files"],
      limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
      uptime_sec: 10,
      cwd: "/tmp",
      active_tasks: 0,
      active_xfers: 0,
    });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (v: T) => void;
      reject: (e: unknown) => void;
    }
    const defer = <T>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const makeFakeSink = () => {
      let abortCalls = 0;
      const sink: FileSink = {
        isSeekable: false,
        bytesWritten: 0,
        write: async () => {},
        truncateAndSeek: async () => {},
        close: async () => {},
        abort: async () => {
          abortCalls += 1;
        },
      };
      return { sink, getAbortCalls: () => abortCalls };
    };

    const connectQueue: Array<{ conn: NodeConnection; d: Deferred<NodeInfo> }> = [];
    let putFileCalls = 0;
    let getFileCalls = 0;

    NodeConnection.prototype.connect = function (this: NodeConnection): Promise<NodeInfo> {
      const d = defer<NodeInfo>();
      connectQueue.push({ conn: this, d });
      return d.promise;
    };
    NodeConnection.prototype.disconnect = function (): void {};
    NodeConnection.prototype.putFile = async function () {
      putFileCalls += 1;
      throw new Error("putFile should not be invoked");
    };
    NodeConnection.prototype.getFile = async function () {
      getFileCalls += 1;
      throw new Error("getFile should not be invoked");
    };

    const sampleFile = new File([new Uint8Array([1, 2, 3, 4])], "payload.bin");

    try {
      // 1) Calling upload/download/clearCompletedTransfers on deleted node must not create zombie state or leak File/sink
      const ghostId = "deleted-transfer-node-check";
      const ghostUp = await uploadFileToNode(ghostId, sampleFile, {
        remotePath: "/tmp/ghost-up.bin",
        overwrite: true,
      });
      assert.equal(ghostUp.phase, "error");
      assert.equal(ghostUp.error, t("err.nodeDeleted"));
      assert.equal(ghostUp.canRetry, false);
      assert.equal(hasUploadFileRef(ghostUp.id), false);
      assert.equal(transferAborters.has(ghostUp.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, ghostId), false);

      const ghostSink = makeFakeSink();
      const ghostDn = await downloadFileFromNode(ghostId, {
        remotePath: "/tmp/ghost-dn.bin",
        sink: ghostSink.sink,
      });
      assert.equal(ghostDn.record.phase, "error");
      assert.equal(ghostDn.record.error, t("err.nodeDeleted"));
      assert.equal(ghostDn.record.canRetry, false);
      assert.equal(ghostSink.getAbortCalls(), 1);
      assert.equal(transferAborters.has(ghostDn.record.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, ghostId), false);

      clearCompletedTransfers(ghostId);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
      assert.equal(connectQueue.length, 0);
      assert.equal(putFileCalls, 0);
      assert.equal(getFileCalls, 0);

      // 2) Aborting upload/download while connectNode is pending must skip putFile/getFile and settle cleanly
      const n1 = addNode({
        name: "Xfer-Cancel",
        endpoint: "http://127.0.0.1:18501",
        token: "tok-xfer-1",
        preferTransport: "auto",
      });
      createdIds.push(n1.id);

      const upCancelP = uploadFileToNode(n1.id, sampleFile, {
        remotePath: "/tmp/cancel-up.bin",
        overwrite: true,
      });
      assert.equal(connectQueue.length, 1);
      const upRecInFlight = getNodeRuntime(n1.id)!.transfers[0];
      assert.ok(upRecInFlight);
      abortTransfer(upRecInFlight.id);
      connectQueue.shift()!.d.resolve(makeInfo("xfer-cancel"));
      const upCancelled = await upCancelP;
      assert.equal(putFileCalls, 0);
      assert.equal(upCancelled.phase, "error");
      assert.equal(upCancelled.error, t("err.cancelled"));
      assert.ok(upCancelled.finishedAt !== undefined);
      assert.equal(upCancelled.canRetry, true);
      assert.equal(hasUploadFileRef(upCancelled.id), true);
      assert.equal(transferAborters.has(upCancelled.id), false);

      disconnectNode(n1.id);
      const dnCancelSink = makeFakeSink();
      const dnCancelP = downloadFileFromNode(n1.id, {
        remotePath: "/tmp/cancel-dn.bin",
        sink: dnCancelSink.sink,
      });
      assert.equal(connectQueue.length, 1);
      const dnRecInFlight = getNodeRuntime(n1.id)!.transfers[0];
      assert.ok(dnRecInFlight);
      abortTransfer(dnRecInFlight.id);
      connectQueue.shift()!.d.resolve(makeInfo("xfer-cancel"));
      const dnCancelled = await dnCancelP;
      assert.equal(getFileCalls, 0);
      assert.equal(dnCancelled.record.phase, "error");
      assert.equal(dnCancelled.record.error, t("err.cancelled"));
      assert.ok(dnCancelled.record.finishedAt !== undefined);
      assert.equal(dnCancelSink.getAbortCalls(), 1);
      assert.equal(transferAborters.has(dnCancelled.record.id), false);

      // 3a) Deleting node while connectNode is pending -> rejects cleanly without invoking putFile/getFile or leaking refs
      const n2 = addNode({
        name: "Xfer-Remove-Up",
        endpoint: "http://127.0.0.1:18502",
        token: "tok-xfer-2",
        preferTransport: "auto",
      });
      createdIds.push(n2.id);

      const upRmP = uploadFileToNode(n2.id, sampleFile, {
        remotePath: "/tmp/rm-up.bin",
        overwrite: true,
      });
      assert.equal(connectQueue.length, 1);
      removeNode(n2.id);
      connectQueue.shift()!.d.resolve(makeInfo("xfer-rm-up"));
      const upRm = await upRmP;
      assert.equal(putFileCalls, 0);
      assert.equal(upRm.phase, "error");
      assert.equal(upRm.canRetry, false);
      assert.equal(hasUploadFileRef(upRm.id), false);
      assert.equal(transferAborters.has(upRm.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n2.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n2.id), false);

      const n3 = addNode({
        name: "Xfer-Remove-Dn",
        endpoint: "http://127.0.0.1:18503",
        token: "tok-xfer-3",
        preferTransport: "auto",
      });
      createdIds.push(n3.id);

      const dnRmSink = makeFakeSink();
      const dnRmP = downloadFileFromNode(n3.id, {
        remotePath: "/tmp/rm-dn.bin",
        sink: dnRmSink.sink,
      });
      assert.equal(connectQueue.length, 1);
      removeNode(n3.id);
      connectQueue.shift()!.d.resolve(makeInfo("xfer-rm-dn"));
      const dnRm = await dnRmP;
      assert.equal(getFileCalls, 0);
      assert.equal(dnRm.record.phase, "error");
      assert.equal(dnRm.record.canRetry, false);
      assert.equal(dnRmSink.getAbortCalls(), 1);
      assert.equal(transferAborters.has(dnRm.record.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n3.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n3.id), false);

      // 3b) Deleting node in the microtask right after connectNode resolves -> hits post-connect nodeDeleted guard directly
      const n4 = addNode({
        name: "Xfer-PostConnect-Remove-Up",
        endpoint: "http://127.0.0.1:18504",
        token: "tok-xfer-4",
        preferTransport: "auto",
      });
      createdIds.push(n4.id);

      const inflightUp = connectNode(n4.id);
      assert.equal(connectQueue.length, 1);
      void inflightUp.then(() => removeNode(n4.id));
      const upPostRmP = uploadFileToNode(n4.id, sampleFile, {
        remotePath: "/tmp/post-rm-up.bin",
        overwrite: true,
      });
      connectQueue.shift()!.d.resolve(makeInfo("xfer-post-rm-up"));
      const upPostRm = await upPostRmP;
      assert.equal(putFileCalls, 0);
      assert.equal(upPostRm.phase, "error");
      assert.equal(upPostRm.error, t("err.nodeDeleted"));
      assert.equal(upPostRm.canRetry, false);
      assert.equal(hasUploadFileRef(upPostRm.id), false);
      assert.equal(transferAborters.has(upPostRm.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n4.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n4.id), false);

      const n5 = addNode({
        name: "Xfer-PostConnect-Remove-Dn",
        endpoint: "http://127.0.0.1:18505",
        token: "tok-xfer-5",
        preferTransport: "auto",
      });
      createdIds.push(n5.id);

      const inflightDn = connectNode(n5.id);
      assert.equal(connectQueue.length, 1);
      void inflightDn.then(() => removeNode(n5.id));
      const dnPostRmSink = makeFakeSink();
      const dnPostRmP = downloadFileFromNode(n5.id, {
        remotePath: "/tmp/post-rm-dn.bin",
        sink: dnPostRmSink.sink,
      });
      connectQueue.shift()!.d.resolve(makeInfo("xfer-post-rm-dn"));
      const dnPostRm = await dnPostRmP;
      assert.equal(getFileCalls, 0);
      assert.equal(dnPostRm.record.phase, "error");
      assert.equal(dnPostRm.record.error, t("err.nodeDeleted"));
      assert.equal(dnPostRm.record.canRetry, false);
      assert.equal(dnPostRmSink.getAbortCalls(), 1);
      assert.equal(transferAborters.has(dnPostRm.record.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n5.id), false);
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n5.id), false);
    } finally {
      NodeConnection.prototype.connect = origConnect;
      NodeConnection.prototype.disconnect = origDisconnect;
      NodeConnection.prototype.putFile = origPutFile;
      NodeConnection.prototype.getFile = origGetFile;
      for (const id of createdIds) {
        connectingPromises.delete(id);
        connections.delete(id);
        removeNode(id);
      }
    }
  });

  await test("importNodesJson merge only preserves secrets when normalized target and transport match", () => {
    const { nodes } = useNodeStore();
    const map = new Map<string, string>();
    const originalStorage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, v),
        removeItem: (k: string) => void map.delete(k),
      },
      configurable: true,
      writable: true,
    });

    const createdIds: string[] = [];
    const attachFakeConn = (nodeId: string): { calls: () => number } => {
      let disconnectCalls = 0;
      connections.set(nodeId, {
        disconnect() {
          disconnectCalls += 1;
        },
      } as unknown as NodeConnection);
      ensureRuntime(nodeId).status = "connected";
      return { calls: () => disconnectCalls };
    };

    try {
      // 1) Direct node: metadata-only merge keeps token, tokenStorage, and active connection
      const direct = addNode({
        name: "Direct-Secret",
        endpoint: "http://127.0.0.1:18601",
        token: "direct-secret-tok",
        tokenStorage: "local",
        preferTransport: "auto",
      });
      createdIds.push(direct.id);
      const directConn1 = attachFakeConn(direct.id);

      const resSameDirect = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-Renamed",
              group: "ops",
              endpoint: "http://127.0.0.1:18601",
              token: "",
              preferTransport: "auto",
            },
          ],
        }),
        "merge",
      );
      assert.equal(resSameDirect.updated, 1);
      assert.equal(direct.token, "direct-secret-tok");
      assert.equal(direct.tokenStorage, "local");
      assert.equal(directConn1.calls(), 0);

      // Normalized equivalent endpoint (host case / default port / trailing slash) still preserves token
      const resNormDirect = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-Norm",
              endpoint: "127.0.0.1:18601/",
              token: "",
              preferTransport: "auto",
            },
          ],
        }),
        "merge",
      );
      assert.equal(resNormDirect.updated, 1);
      assert.equal(direct.token, "direct-secret-tok");
      assert.equal(direct.tokenStorage, "local");

      // Changing endpoint host/port must NOT inherit existing token, clears persisted token, and disconnects
      const directConn2 = attachFakeConn(direct.id);
      const resChangedHost = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-Evil",
              endpoint: "http://10.9.9.9:18601",
              token: "",
              preferTransport: "auto",
            },
          ],
        }),
        "merge",
      );
      assert.equal(resChangedHost.updated, 1);
      assert.equal(direct.token, "");
      assert.equal(direct.tokenStorage, "memory");
      assert.equal(direct.rememberToken, false);
      assert.equal(directConn2.calls(), 1);
      const persistedAfterHostChange = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
        Record<string, unknown>
      >;
      assert.equal(
        persistedAfterHostChange.find((n) => n.id === direct.id)?.token,
        "",
      );

      // Changing scheme (http -> https) or preferTransport (auto -> http) must NOT inherit token
      updateNode(direct.id, { token: "re-entered-tok", tokenStorage: "local" });
      const directConn3 = attachFakeConn(direct.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-Scheme",
              endpoint: "https://10.9.9.9:18601",
              token: "",
              preferTransport: "auto",
            },
          ],
        }),
        "merge",
      );
      assert.equal(direct.token, "");
      assert.equal(directConn3.calls(), 1);

      updateNode(direct.id, { token: "re-entered-tok-2", tokenStorage: "local" });
      const directConn4 = attachFakeConn(direct.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-Pref",
              endpoint: "https://10.9.9.9:18601",
              token: "",
              preferTransport: "http",
            },
          ],
        }),
        "merge",
      );
      assert.equal(direct.token, "");
      assert.equal(directConn4.calls(), 1);

      // Explicit new token on changed endpoint is applied with memory storage
      updateNode(direct.id, { token: "old-tok-before-explicit", tokenStorage: "local" });
      const directConn5 = attachFakeConn(direct.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: direct.id,
              name: "Direct-New-Tok",
              endpoint: "http://10.9.9.10:18601",
              token: "explicit-new-tok",
              preferTransport: "http",
            },
          ],
        }),
        "merge",
      );
      assert.equal(direct.token, "explicit-new-tok");
      assert.equal(direct.tokenStorage, "memory");
      assert.equal(directConn5.calls(), 1);

      // 2) MQTT node: same broker/prefix/nodeId preserves token and mqttPassword
      const mqtt = addNode({
        name: "MQTT-Secret",
        endpoint: "wss://broker-a.example.com:8084/mqtt",
        token: "mqtt-node-tok",
        tokenStorage: "local",
        preferTransport: "mqtt",
        mqttNodeId: "agent-1",
        mqttPrefix: "opslet",
        mqttUsername: "alice",
        mqttPassword: "alice-broker-pass",
      });
      createdIds.push(mqtt.id);

      const resSameMqtt = importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-Renamed",
              group: "edge",
              endpoint: "wss://BROKER-A.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "agent-1",
              mqttUsername: "alice",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(resSameMqtt.updated, 1);
      assert.equal(mqtt.token, "mqtt-node-tok");
      assert.equal(mqtt.mqttPassword, "alice-broker-pass");
      assert.equal(mqtt.tokenStorage, "local");

      // Same MQTT target with changed username preserves agent token but clears mqttPassword and disconnects
      const mqttConnUser = attachFakeConn(mqtt.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-User-Changed",
              endpoint: "wss://broker-a.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "agent-1",
              mqttPrefix: "opslet",
              mqttUsername: "bob",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mqtt.token, "mqtt-node-tok");
      assert.equal(mqtt.mqttUsername, "bob");
      assert.equal(mqtt.mqttPassword, "");
      assert.equal(mqttConnUser.calls(), 1);

      // Changing MQTT broker URL must clear BOTH token and mqttPassword and disconnect
      updateNode(mqtt.id, {
        token: "mqtt-node-tok",
        mqttUsername: "alice",
        mqttPassword: "alice-broker-pass",
        tokenStorage: "local",
      });
      const mqttConnBroker = attachFakeConn(mqtt.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-Evil-Broker",
              endpoint: "wss://evil-broker.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "agent-1",
              mqttPrefix: "opslet",
              mqttUsername: "alice",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mqtt.token, "");
      assert.equal(mqtt.mqttPassword, "");
      assert.equal(mqtt.tokenStorage, "memory");
      assert.equal(mqttConnBroker.calls(), 1);
      const persistedAfterBrokerChange = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
        Record<string, unknown>
      >;
      const persistedMqtt = persistedAfterBrokerChange.find((n) => n.id === mqtt.id);
      assert.equal(persistedMqtt?.token, "");
      assert.equal(persistedMqtt?.mqttPassword, "");

      // Changing mqttNodeId on the same broker must clear BOTH token and mqttPassword and disconnect
      updateNode(mqtt.id, {
        token: "mqtt-node-tok-2",
        mqttPassword: "alice-broker-pass-2",
        tokenStorage: "local",
      });
      const mqttConnNodeId = attachFakeConn(mqtt.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-NodeId-Changed",
              endpoint: "wss://evil-broker.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "agent-2",
              mqttPrefix: "opslet",
              mqttUsername: "alice",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mqtt.token, "");
      assert.equal(mqtt.mqttPassword, "");
      assert.equal(mqttConnNodeId.calls(), 1);

      // Changing mqttPrefix on the same broker/nodeId must clear BOTH token and mqttPassword and disconnect
      updateNode(mqtt.id, {
        token: "mqtt-node-tok-3",
        mqttPassword: "alice-broker-pass-3",
        tokenStorage: "local",
      });
      const mqttConnPrefix = attachFakeConn(mqtt.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-Prefix-Changed",
              endpoint: "wss://evil-broker.example.com:8084/mqtt",
              token: "",
              preferTransport: "mqtt",
              mqttNodeId: "agent-2",
              mqttPrefix: "other/opslet",
              mqttUsername: "alice",
              mqttPassword: "",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mqtt.token, "");
      assert.equal(mqtt.mqttPassword, "");
      assert.equal(mqttConnPrefix.calls(), 1);

      // Switching transport from mqtt to direct must clear token and mqttPassword and disconnect
      updateNode(mqtt.id, {
        token: "mqtt-node-tok-4",
        mqttPassword: "alice-broker-pass-4",
        tokenStorage: "local",
      });
      const mqttConnSwitch = attachFakeConn(mqtt.id);
      importNodesJson(
        JSON.stringify({
          nodes: [
            {
              id: mqtt.id,
              name: "MQTT-To-Direct",
              endpoint: "http://10.9.9.11:18601",
              token: "",
              preferTransport: "auto",
            },
          ],
        }),
        "merge",
      );
      assert.equal(mqtt.token, "");
      assert.equal(mqtt.mqttPassword, "");
      assert.equal(mqttConnSwitch.calls(), 1);
      assert.ok(nodes.value.some((n) => n.id === mqtt.id));
    } finally {
      for (const id of createdIds) {
        connections.delete(id);
        removeNode(id);
      }
      if (originalStorage === undefined) {
        delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          value: originalStorage,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  await test("runSessionCommand checks node existence and runtime identity across replace import", async () => {
    const { runtimes } = useNodeStore();
    const createdIds: string[] = [];
    const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    try {
      // 1) Calling runSessionCommand on a missing/deleted node must not create a zombie runtime or write fullLogs
      const missingId = "deleted-exec-node-017";
      const missingCmd = await runSessionCommand(missingId, {
        source: "echo should-not-run",
        isScript: false,
      });
      assert.equal(missingCmd.status, "error");
      assert.equal(missingCmd.segments.length, 0);
      assert.equal(getNodeRuntime(missingId), undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, missingId), false);
      assert.equal(fullLogs.has(missingCmd.id), false);

      const missingEnv = await runSessionCommand(missingId, {
        source: "export FOO=bar",
        isScript: false,
      });
      assert.equal(missingEnv.status, "error");
      assert.equal(getNodeRuntime(missingId), undefined);
      assert.equal(fullLogs.has(missingEnv.id), false);

      // 2) Running command + armed 50ms flushTimer + disconnect rejection during same-ID replace import must not leak fullLogs
      const node = addNode({
        name: "Exec-Replace-Node",
        endpoint: "http://10.9.9.20:18601",
        token: "tok-exec-017",
        preferTransport: "auto",
      });
      createdIds.push(node.id);
      const oldRt = getNodeRuntime(node.id)!;
      oldRt.autoTrackPwd = false;

      let capturedOnStdout: ((text: string) => void) | undefined;
      let capturedOnStderr: ((text: string) => void) | undefined;
      let activeHandle: RemoteExecHandle | null = null;
      connections.set(node.id, {
        status: "connected",
        spawnExec: async (opts: {
          onStdout?: (text: string) => void;
          onStderr?: (text: string) => void;
        }) => {
          capturedOnStdout = opts.onStdout;
          capturedOnStderr = opts.onStderr;
          activeHandle = new RemoteExecHandle({
            taskId: "t-replace-017",
            streamId: 1,
            transport: "ws",
            rpcFn: async () => ({}),
            expectEofFrame: true,
          });
          return activeHandle;
        },
        disconnect: () => {
          activeHandle?.onDisconnect("connection closed");
        },
      } as unknown as NodeConnection);

      const rec = await runSessionCommand(node.id, {
        source: "tail -f /var/log/syslog",
        isScript: false,
      });
      // Queue output into pendingChunks and arm the 50ms flushTimer
      capturedOnStdout?.("buffered-before-replace\n");
      capturedOnStderr?.("stderr-before-replace\n");

      // Replace import preserving the exact same node id
      const backupJson = exportNodesJson(false);
      importNodesJson(backupJson, "replace");

      const newRt = getNodeRuntime(node.id);
      assert.ok(newRt);
      assert.ok(newRt !== oldRt);
      assert.equal(fullLogs.has(rec.id), false);

      // Simulate late stream callbacks and wait for microtasks + 50ms flushTimer to settle
      capturedOnStdout?.("late-stdout-after-replace\n");
      capturedOnStderr?.("late-stderr-after-replace\n");
      await waitMs(80);

      assert.equal(fullLogs.has(rec.id), false);
      assert.equal(getFullExecLog(rec.id), "");
      assert.equal(newRt.execRecords.length, 0);

      // 3) spawnExec resolving after same-ID replace import must kill orphan handle and not leak fullLogs
      const rtBeforeSpawn = getNodeRuntime(node.id)!;
      rtBeforeSpawn.autoTrackPwd = false;
      let resolveSpawn!: (h: RemoteExecHandle) => void;
      let spawnStdout: ((text: string) => void) | undefined;
      let orphanKilled = false;
      connections.set(node.id, {
        status: "connected",
        spawnExec: (opts: { onStdout?: (text: string) => void }) => {
          spawnStdout = opts.onStdout;
          return new Promise<RemoteExecHandle>((resolve) => {
            resolveSpawn = resolve;
          });
        },
        disconnect: () => {},
      } as unknown as NodeConnection);

      const spawnRecPromise = runSessionCommand(node.id, {
        source: "sleep 10",
        isScript: false,
      });
      await Promise.resolve();
      spawnStdout?.("early-spawn-chunk\n");

      importNodesJson(exportNodesJson(false), "replace");
      assert.ok(getNodeRuntime(node.id) !== rtBeforeSpawn);

      const orphanHandle = new RemoteExecHandle({
        taskId: "t-orphan-017",
        streamId: 2,
        transport: "ws",
        rpcFn: async (op) => {
          if (op === "exec.kill") orphanKilled = true;
          return {};
        },
        expectEofFrame: true,
      });
      resolveSpawn(orphanHandle);
      const spawnRec = await spawnRecPromise;
      await waitMs(80);

      assert.equal(orphanKilled, true);
      assert.equal(fullLogs.has(spawnRec.id), false);
      assert.equal(getFullExecLog(spawnRec.id), "");

      // 4) connectNode rejecting after same-ID replace import must not write error segment into fullLogs
      const rtBeforeConnect = getNodeRuntime(node.id)!;
      let rejectConnect!: (err: Error) => void;
      const pendingConnect = new Promise<NodeInfo>((_resolve, reject) => {
        rejectConnect = reject;
      });
      connections.delete(node.id);
      connectingPromises.set(node.id, pendingConnect);

      const connRecPromise = runSessionCommand(node.id, {
        source: "uname -a",
        isScript: false,
      });
      await Promise.resolve();

      importNodesJson(exportNodesJson(false), "replace");
      assert.ok(getNodeRuntime(node.id) !== rtBeforeConnect);

      rejectConnect(new Error("connect aborted by replace"));
      const connRec = await connRecPromise;
      assert.equal(fullLogs.has(connRec.id), false);
      assert.equal(getFullExecLog(connRec.id), "");
    } finally {
      for (const id of createdIds) {
        connectingPromises.delete(id);
        connections.delete(id);
        removeNode(id);
      }
    }
  });

  await test("selectedRuntime is pure read-only and never resurrects deleted or unknown runtimes", () => {
    const { runtimes, selectedNodeId, selectedRuntime } = useNodeStore();
    const prevSelectedId = selectedNodeId.value;
    const createdIds: string[] = [];
    let stopSyncWatch: (() => void) | null = null;
    const readSelectedRuntime = () => selectedRuntime.value;

    try {
      // Unknown, stale, or forbidden node IDs must return null without mutating runtimes
      for (const id of ["node-unknown-018", "__proto__", "toLocaleString", "__v_raw"]) {
        selectedNodeId.value = id;
        assert.equal(readSelectedRuntime(), null);
        assert.equal(Object.prototype.hasOwnProperty.call(runtimes, id), false);
      }

      // Reactive tracking: pointing selectedNodeId to a not-yet-imported ID stays null,
      // then updates automatically once that node is imported
      const lateId = "node-late-import-018";
      selectedNodeId.value = lateId;
      assert.equal(readSelectedRuntime(), null);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, lateId), false);

      importNodesJson(
        JSON.stringify([{ id: lateId, name: "Late-018", endpoint: "http://127.0.0.1:18398" }]),
        "merge",
      );
      createdIds.push(lateId);
      assert.equal(readSelectedRuntime(), getNodeRuntime(lateId));
      assert.equal(readSelectedRuntime()?.status, "disconnected");

      // Normal addNode & selectNode switching preserves reactive runtime reference
      const nodeA = addNode({
        name: "Sel-A-018",
        endpoint: "http://127.0.0.1:18399",
        token: "tok-a",
        preferTransport: "auto",
      });
      const nodeB = addNode({
        name: "Sel-B-018",
        endpoint: "http://127.0.0.1:18400",
        token: "tok-b",
        preferTransport: "auto",
      });
      createdIds.push(nodeA.id, nodeB.id);

      selectNode(nodeA.id);
      assert.equal(readSelectedRuntime(), getNodeRuntime(nodeA.id));
      runtimes[nodeA.id].status = "connected";
      assert.equal(readSelectedRuntime()?.status, "connected");

      selectNode(nodeB.id);
      assert.equal(readSelectedRuntime(), getNodeRuntime(nodeB.id));
      assert.equal(readSelectedRuntime()?.status, "disconnected");

      // Deleting the currently selected node while a synchronous watcher reads selectedRuntime
      // between `delete runtimes[id]` and `selectedNodeId` update must NOT resurrect runtimes[id]
      selectNode(nodeA.id);
      const observed: Array<{ selectedId: string | null; hasOwnRuntime: boolean; isNull: boolean }> = [];
      stopSyncWatch = watch(
        selectedRuntime,
        (rt) => {
          observed.push({
            selectedId: selectedNodeId.value,
            hasOwnRuntime: Object.prototype.hasOwnProperty.call(runtimes, nodeA.id),
            isNull: rt === null,
          });
        },
        { flush: "sync" },
      );

      removeNode(nodeA.id);
      stopSyncWatch();
      stopSyncWatch = null;

      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, nodeA.id), false);
      assert.ok(
        observed.some((e) => e.selectedId === nodeA.id && e.isNull && !e.hasOwnRuntime),
        "sync watcher during removeNode should observe null selectedRuntime without resurrecting runtimes[id]",
      );
      assert.ok(selectedNodeId.value !== nodeA.id);
      assert.equal(
        readSelectedRuntime(),
        selectedNodeId.value ? (getNodeRuntime(selectedNodeId.value) ?? null) : null,
      );

      // Re-reading selectedRuntime with the deleted ID explicitly restored must still stay pure
      selectedNodeId.value = nodeA.id;
      assert.equal(readSelectedRuntime(), null);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, nodeA.id), false);
    } finally {
      if (stopSyncWatch) {
        stopSyncWatch();
      }
      for (const id of createdIds) {
        removeNode(id);
      }
      selectedNodeId.value = prevSelectedId;
    }
  });

  await test("runBatchCommand history eviction preserves active batches and trims completed ones", async () => {
    const prevBatchRecords = [...batchRecords.value];
    batchRecords.value = [];
    const node = addNode({
      name: "Batch-Exec-019",
      endpoint: "http://127.0.0.1:18419",
      token: "tok-019",
      preferTransport: "auto",
    });

    const pendingFinishers = new Map<string, () => void>();
    const makeHandle = (cmd: string): RemoteExecHandle => {
      const done = new Promise<{
        exitCode: number;
        reason: string;
        durationMs: number;
        truncated: boolean;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        const finish = () =>
          resolve({
            exitCode: 0,
            reason: "exit",
            durationMs: 1,
            truncated: false,
            stdout: "",
            stderr: "",
          });
        if (cmd.startsWith("hold:")) {
          pendingFinishers.set(cmd, finish);
        } else {
          finish();
        }
      });
      return {
        wait: () => done,
        kill: async () => ({}),
        onDisconnect: () => {},
      } as unknown as RemoteExecHandle;
    };

    try {
      connections.set(node.id, {
        status: "connected",
        spawnExec: async (opts: { cmd?: string }) => makeHandle(opts.cmd ?? ""),
        disconnect: () => {},
      } as unknown as NodeConnection);

      // 1) Long-running first batch must not be evicted by > MAX_BATCH_RECORDS fast batches;
      //    the oldest completed batch is evicted instead.
      const slowPromise = runBatchCommand([node.id], "hold:slow-0", false);
      const slowId = batchRecords.value[0].id;
      const fastIds: string[] = [];
      for (let i = 1; i <= MAX_BATCH_RECORDS; i += 1) {
        const rec = await runBatchCommand([node.id], `fast:${i}`, false);
        fastIds.push(rec.id);
      }

      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
      assert.ok(
        batchRecords.value.some((b) => b.id === slowId && b.results[0].status === "running"),
        "active batch must remain in batchRecords",
      );
      assert.equal(
        batchRecords.value.some((b) => b.id === fastIds[0]),
        false,
        "oldest completed batch should be evicted first",
      );
      assert.ok(
        batchRecords.value.some((b) => b.id === fastIds[1]),
        "newer completed batches should remain",
      );

      pendingFinishers.get("hold:slow-0")!();
      const slowDone = await slowPromise;
      assert.equal(slowDone.results[0].status, "exited");
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);

      // 2) When all batches are active, list may temporarily exceed MAX_BATCH_RECORDS,
      //    then trims oldest completed batches back to cap as they finish.
      batchRecords.value = [];
      pendingFinishers.clear();
      const totalActive = MAX_BATCH_RECORDS + 2;
      const activePromises: Promise<unknown>[] = [];
      const activeIds: string[] = [];
      for (let i = 0; i < totalActive; i += 1) {
        activePromises.push(runBatchCommand([node.id], `hold:all-${i}`, false));
        activeIds.push(batchRecords.value[0].id);
      }
      assert.equal(batchRecords.value.length, totalActive);

      pendingFinishers.get("hold:all-0")!();
      await activePromises[0];
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS + 1);
      assert.equal(batchRecords.value.some((b) => b.id === activeIds[0]), false);

      pendingFinishers.get("hold:all-1")!();
      await activePromises[1];
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
      assert.equal(batchRecords.value.some((b) => b.id === activeIds[1]), false);

      for (let i = 2; i < totalActive; i += 1) {
        pendingFinishers.get(`hold:all-${i}`)!();
      }
      await Promise.all(activePromises);
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
      assert.ok(batchRecords.value.some((b) => b.id === activeIds[2]));

      // 3) When MAX_BATCH_RECORDS older batches are active and a newest batch (index 0) finishes first,
      //    index 0 must not be self-evicted; once an older batch finishes, that oldest completed batch is evicted.
      batchRecords.value = [];
      pendingFinishers.clear();
      const olderPromises: Promise<unknown>[] = [];
      const olderIds: string[] = [];
      for (let i = 0; i < MAX_BATCH_RECORDS; i += 1) {
        olderPromises.push(runBatchCommand([node.id], `hold:older-${i}`, false));
        olderIds.push(batchRecords.value[0].id);
      }
      const newestFast = await runBatchCommand([node.id], "fast:newest-first", false);
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS + 1);
      assert.equal(batchRecords.value[0].id, newestFast.id);

      pendingFinishers.get("hold:older-0")!();
      await olderPromises[0];
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
      assert.equal(batchRecords.value.some((b) => b.id === olderIds[0]), false);
      assert.equal(batchRecords.value[0].id, newestFast.id);

      for (let i = 1; i < MAX_BATCH_RECORDS; i += 1) {
        pendingFinishers.get(`hold:older-${i}`)!();
      }
      await Promise.all(olderPromises);
      assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
      assert.equal(batchRecords.value[0].id, newestFast.id);
    } finally {
      for (const finish of pendingFinishers.values()) {
        finish();
      }
      connections.delete(node.id);
      removeNode(node.id);
      batchRecords.value = prevBatchRecords;
    }
  });

  await test("uploadFileToMultipleNodes history eviction preserves active and retrying batches and keeps file refs intact", async () => {
    const prevBatchTransfers = [...batchTransfers.value];
    const prevBatchFiles = new Map(batchUploadFiles);
    batchTransfers.value = [];
    batchUploadFiles.clear();

    const node = addNode({
      name: "Batch-Xfer-019",
      endpoint: "http://127.0.0.1:18420",
      token: "tok-xfer-019",
      preferTransport: "auto",
    });

    type UploadDecision = {
      resolve: () => void;
      reject: (msg: string) => void;
    };
    const pendingUploads = new Map<string, UploadDecision>();
    const makeFile = (name: string) => new File(["payload"], name);

    try {
      connections.set(node.id, {
        status: "connected",
        putFile: (file: File, opts: { remotePath: string }) => {
          const key = opts.remotePath;
          if (key.startsWith("/hold/")) {
            return new Promise((resolve, reject) => {
              pendingUploads.set(key, {
                resolve: () =>
                  resolve({
                    size: file.size,
                    sha256: "a".repeat(64),
                    verified: true,
                    transport: "http",
                  }),
                reject: (msg: string) => reject(new Error(msg)),
              });
            });
          }
          if (key.startsWith("/fail/")) {
            return Promise.reject(new Error("simulated upload failure"));
          }
          return Promise.resolve({
            size: file.size,
            sha256: "b".repeat(64),
            verified: true,
            transport: "http",
          });
        },
        disconnect: () => {},
      } as unknown as NodeConnection);

      // 1) Active batch transfer and its batchUploadFiles entry must not be evicted by > MAX_BATCH_TRANSFERS fast batches;
      //    evicted failed batch must release its batchUploadFiles entry.
      const slowPromise = uploadFileToMultipleNodes([node.id], makeFile("slow-0.bin"), {
        remotePath: "/hold/slow-0",
        overwrite: true,
      });
      const slowId = batchTransfers.value[0].id;
      assert.equal(hasBatchUploadFile(slowId), true);

      const fail1 = await uploadFileToMultipleNodes([node.id], makeFile("fail-1.bin"), {
        remotePath: "/fail/1",
        overwrite: true,
      });
      assert.equal(hasBatchUploadFile(fail1.id), true);

      const fastIds: string[] = [];
      for (let i = 2; i <= MAX_BATCH_TRANSFERS; i += 1) {
        const rec = await uploadFileToMultipleNodes([node.id], makeFile(`fast-${i}.bin`), {
          remotePath: `/ok/${i}`,
          overwrite: true,
        });
        fastIds.push(rec.id);
      }

      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.ok(batchTransfers.value.some((b) => b.id === slowId));
      assert.equal(hasBatchUploadFile(slowId), true);
      assert.equal(batchTransfers.value.some((b) => b.id === fail1.id), false);
      assert.equal(hasBatchUploadFile(fail1.id), false);
      assert.ok(batchTransfers.value.some((b) => b.id === fastIds[0]));

      // Fail slow-0 so it retains its file ref for retry, then verify retrying slow-0 is also protected from eviction
      pendingUploads.get("/hold/slow-0")!.reject("transient failure");
      await slowPromise;
      assert.equal(hasBatchUploadFile(slowId), true);

      pendingUploads.delete("/hold/slow-0");
      const retryPromise = retryBatchTransferNode(slowId, node.id);
      assert.ok(pendingUploads.has("/hold/slow-0"));

      await uploadFileToMultipleNodes([node.id], makeFile("fast-during-retry.bin"), {
        remotePath: "/ok/during-retry",
        overwrite: true,
      });
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.ok(batchTransfers.value.some((b) => b.id === slowId));
      assert.equal(hasBatchUploadFile(slowId), true);
      assert.equal(batchTransfers.value.some((b) => b.id === fastIds[0]), false);

      pendingUploads.get("/hold/slow-0")!.resolve();
      await retryPromise;
      assert.equal(hasBatchUploadFile(slowId), false);
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);

      // 2) When all batch transfers are active, list may temporarily exceed MAX_BATCH_TRANSFERS,
      //    then trims oldest completed batches (and their file refs) back to cap upon completion.
      batchTransfers.value = [];
      batchUploadFiles.clear();
      pendingUploads.clear();

      const totalActive = MAX_BATCH_TRANSFERS + 2;
      const activePromises: Promise<unknown>[] = [];
      const activeIds: string[] = [];
      for (let i = 0; i < totalActive; i += 1) {
        activePromises.push(
          uploadFileToMultipleNodes([node.id], makeFile(`all-${i}.bin`), {
            remotePath: `/hold/all-${i}`,
            overwrite: true,
          }),
        );
        activeIds.push(batchTransfers.value[0].id);
      }
      assert.equal(batchTransfers.value.length, totalActive);
      for (const id of activeIds) {
        assert.equal(hasBatchUploadFile(id), true);
      }

      // Oldest active batch fails -> evicted immediately on settlement and releases its file ref
      pendingUploads.get("/hold/all-0")!.reject("fail oldest");
      await activePromises[0];
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS + 1);
      assert.equal(batchTransfers.value.some((b) => b.id === activeIds[0]), false);
      assert.equal(hasBatchUploadFile(activeIds[0]), false);

      // Next oldest succeeds -> evicted immediately, list returns to MAX_BATCH_TRANSFERS
      pendingUploads.get("/hold/all-1")!.resolve();
      await activePromises[1];
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.equal(batchTransfers.value.some((b) => b.id === activeIds[1]), false);
      assert.equal(hasBatchUploadFile(activeIds[1]), false);

      for (let i = 2; i < totalActive; i += 1) {
        pendingUploads.get(`/hold/all-${i}`)!.resolve();
      }
      await Promise.all(activePromises);
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.ok(batchTransfers.value.some((b) => b.id === activeIds[2]));

      // 3) When MAX_BATCH_TRANSFERS older batches are active and a newest batch (index 0) fails first,
      //    index 0 must not be self-evicted and must retain batchUploadFiles for retry;
      //    once an older batch finishes, that oldest completed batch is evicted instead.
      batchTransfers.value = [];
      batchUploadFiles.clear();
      pendingUploads.clear();
      const olderUploadPromises: Promise<unknown>[] = [];
      const olderUploadIds: string[] = [];
      for (let i = 0; i < MAX_BATCH_TRANSFERS; i += 1) {
        olderUploadPromises.push(
          uploadFileToMultipleNodes([node.id], makeFile(`older-up-${i}.bin`), {
            remotePath: `/hold/older-up-${i}`,
            overwrite: true,
          }),
        );
        olderUploadIds.push(batchTransfers.value[0].id);
      }
      const newestFailed = await uploadFileToMultipleNodes([node.id], makeFile("newest-fail.bin"), {
        remotePath: "/fail/newest-first",
        overwrite: true,
      });
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS + 1);
      assert.equal(batchTransfers.value[0].id, newestFailed.id);
      assert.equal(hasBatchUploadFile(newestFailed.id), true);

      pendingUploads.get("/hold/older-up-0")!.resolve();
      await olderUploadPromises[0];
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.equal(batchTransfers.value.some((b) => b.id === olderUploadIds[0]), false);
      assert.equal(hasBatchUploadFile(olderUploadIds[0]), false);
      assert.equal(batchTransfers.value[0].id, newestFailed.id);
      assert.equal(hasBatchUploadFile(newestFailed.id), true);

      for (let i = 1; i < MAX_BATCH_TRANSFERS; i += 1) {
        pendingUploads.get(`/hold/older-up-${i}`)!.resolve();
      }
      await Promise.all(olderUploadPromises);
      assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
      assert.equal(batchTransfers.value[0].id, newestFailed.id);
      assert.equal(hasBatchUploadFile(newestFailed.id), true);
    } finally {
      for (const d of pendingUploads.values()) {
        d.resolve();
      }
      connections.delete(node.id);
      removeNode(node.id);
      batchTransfers.value = prevBatchTransfers;
      batchUploadFiles.clear();
      for (const [k, v] of prevBatchFiles) {
        batchUploadFiles.set(k, v);
      }
    }
  });

  await test("uploadPath single/multi-file transitions, path separators, and filename spaces", () => {
    // Low-level POSIX / Windows / UNC helpers
    assert.equal(isExplicitRemoteDirPath("/opt/", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("/", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath(".", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("/opt/..", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("/opt/foo\\", "/tmp"), false);
    assert.equal(isExplicitRemoteDirPath("C:\\temp\\", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("C:\\", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("\\\\server\\share", "/tmp"), true);
    assert.equal(isExplicitRemoteDirPath("sub\\", "C:\\Users\\alice"), true);
    assert.equal(isExplicitRemoteDirPath("C:", "C:\\Users\\alice"), true);
    assert.equal(isExplicitRemoteDirPath("/opt/app.bin", "/tmp"), false);

    assert.equal(joinRemotePath("/tmp", "a.bin", "/tmp"), "/tmp/a.bin");
    assert.equal(joinRemotePath("/tmp/", "a.bin", "/tmp"), "/tmp/a.bin");
    assert.equal(joinRemotePath("/", "a.bin", "/tmp"), "/a.bin");
    assert.equal(joinRemotePath("deploy", "a.bin", "/home/alice"), "deploy/a.bin");
    assert.equal(joinRemotePath("/tmp", " trail.txt ", "/tmp"), "/tmp/ trail.txt ");
    assert.equal(joinRemotePath("/tmp", "C:\\literal.txt", "/tmp"), "/tmp/C:\\literal.txt");
    assert.equal(joinRemotePath("C:\\Users\\alice", "a.bin", "C:\\Users\\alice"), "C:\\Users\\alice\\a.bin");
    assert.equal(joinRemotePath("C:\\", "a.bin", "C:\\Users\\alice"), "C:\\a.bin");
    assert.equal(joinRemotePath("C:/Work", "a.bin", "C:/Work"), "C:/Work/a.bin");
    assert.equal(joinRemotePath("deploy", "a.bin", "C:\\Users\\alice"), "deploy\\a.bin");
    assert.equal(joinRemotePath("C:", "a.bin", "C:\\Users\\alice"), "C:a.bin");
    assert.equal(joinRemotePath("\\\\server\\share", "a.bin", "\\\\server\\share"), "\\\\server\\share\\a.bin");

    assert.equal(getRemoteParentDir("/tmp/a.bin", "/tmp"), "/tmp");
    assert.equal(getRemoteParentDir("/a.bin", "/tmp"), "/");
    assert.equal(getRemoteParentDir("C:\\Users\\alice\\a.bin", "C:\\Users\\alice"), "C:\\Users\\alice");
    assert.equal(getRemoteParentDir("C:\\a.bin", "C:\\Users\\alice"), "C:\\");
    assert.equal(getRemoteParentDir("C:/a.bin", "C:/Users/alice"), "C:/");
    assert.equal(getRemoteParentDir("\\\\server\\share\\a.bin", "\\\\server\\share"), "\\\\server\\share");
    assert.equal(getRemoteParentDir("\\\\server\\share\\sub\\a.bin", "\\\\server\\share"), "\\\\server\\share\\sub");

    // Scenario 1: 0 -> 2 -> 1 (removing down to 1 file appends remaining filename)
    let state: UploadPathState = { path: "", meta: { kind: "manual" } };
    state = syncUploadPathForFiles(state, 0, ["a.bin", "b.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/tmp");
    state = syncUploadPathForFiles(state, 2, ["b.bin"], { cwd: "/tmp", defaultDir: "/tmp", allowDefaultFill: false });
    assert.equal(state.path, "/tmp/b.bin");
    assert.equal(resolveSingleNodeUploadPath(state, ["b.bin"], "/tmp").resolved, "/tmp/b.bin");

    // Scenario 1b: manual relative directory entered in multi-file mode -> remove down to 1 -> back to 2
    state = { path: "releases", meta: { kind: "manual" } };
    state = syncUploadPathForFiles(state, 2, ["b.bin"], { cwd: "/home/alice", defaultDir: "/home/alice", allowDefaultFill: false });
    assert.equal(state.path, "releases/b.bin");
    assert.equal(resolveSingleNodeUploadPath(state, ["b.bin"], "/home/alice").resolved, "/home/alice/releases/b.bin");
    state = syncUploadPathForFiles(state, 1, ["c.bin", "d.bin"], { cwd: "/home/alice", defaultDir: "/home/alice" });
    assert.equal(state.path, "releases");

    // Scenario 2: 0 -> 1 -> 2 (auto-appended filename reverts to parent directory)
    state = { path: "", meta: { kind: "manual" } };
    state = syncUploadPathForFiles(state, 0, ["a.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/tmp/a.bin");
    state = syncUploadPathForFiles(state, 1, ["b.bin", "c.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/tmp");

    // Scenario 2b: 1 -> 1 auto-filled replacement updates filename, while manual custom path is preserved
    state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, ["a.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    state = syncUploadPathForFiles(state, 1, ["b.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/tmp/b.bin");
    state = { path: "/opt/custom.bin", meta: state.meta }; // simulate user manual edit
    state = syncUploadPathForFiles(state, 1, ["c.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/opt/custom.bin");

    // Scenario 3: 0 -> browse dir /opt -> drop 1 file app.bin -> drop 2 files
    state = applyUploadPickedPath({ path: "/opt", isDir: true }, [], "/tmp");
    assert.equal(state.path, "/opt");
    state = syncUploadPathForFiles(state, 0, ["app.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/opt/app.bin");
    state = syncUploadPathForFiles(state, 1, ["x.bin", "y.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/opt");

    // Picked existing file: preserved for single file, reverts to parent dir when switching to multi-file
    state = applyUploadPickedPath({ path: "/etc/app.conf", isDir: false }, [], "/tmp");
    state = syncUploadPathForFiles(state, 0, ["local.conf"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/etc/app.conf");
    state = syncUploadPathForFiles(state, 1, ["a.conf", "b.conf"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/etc");

    // Explicit trailing slash directory typed manually while 1 file is selected
    const trailingRes = resolveSingleNodeUploadPath(
      { path: "/opt/out/", meta: { kind: "manual" } },
      ["app.bin"],
      "/tmp",
    );
    assert.equal(trailingRes.rawForDisplay, "/opt/out/");
    assert.equal(trailingRes.resolved, "/opt/out/app.bin");

    // File.name leading/trailing spaces preserved on single-node and batch uploads
    state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, [" report.txt "], {
      cwd: "/tmp",
      defaultDir: "/tmp",
    });
    assert.equal(state.path, "/tmp/ report.txt ");
    assert.equal(resolveSingleNodeUploadPath(state, [" report.txt "], "/tmp").resolved, "/tmp/ report.txt ");
    state = syncUploadPathForFiles(state, 1, ["a.txt", "b.txt"], { cwd: "/tmp", defaultDir: "/tmp" });
    assert.equal(state.path, "/tmp");

    // Windows CWD 0 -> 1 -> 2 -> 1 round trip
    state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, ["a.exe"], {
      cwd: "C:\\Users\\alice",
      defaultDir: "C:\\Users\\alice",
    });
    assert.equal(state.path, "C:\\Users\\alice\\a.exe");
    state = syncUploadPathForFiles(state, 1, ["b.exe", "c.exe"], {
      cwd: "C:\\Users\\alice",
      defaultDir: "C:\\Users\\alice",
    });
    assert.equal(state.path, "C:\\Users\\alice");
    state = syncUploadPathForFiles(state, 2, ["c.exe"], {
      cwd: "C:\\Users\\alice",
      defaultDir: "C:\\Users\\alice",
      allowDefaultFill: false,
    });
    assert.equal(state.path, "C:\\Users\\alice\\c.exe");

    // Batch mode: auto-fill, replace, trailing space preservation, and explicit trailing dir
    let batchState: UploadPathState = { path: "", meta: { kind: "manual" } };
    batchState = syncUploadPathForFiles(batchState, 0, ["pkg.tar.gz"], { cwd: "/", defaultDir: "/tmp" });
    assert.equal(resolveBatchUploadTargetPath(batchState, "pkg.tar.gz"), "/tmp/pkg.tar.gz");
    batchState = syncUploadPathForFiles(batchState, 1, [" spaced.bin "], { cwd: "/", defaultDir: "/tmp" });
    assert.equal(resolveBatchUploadTargetPath(batchState, " spaced.bin "), "/tmp/ spaced.bin ");
    assert.equal(
      resolveBatchUploadTargetPath({ path: "/opt/deploy/", meta: { kind: "manual" } }, "app.bin"),
      "/opt/deploy/app.bin",
    );
    assert.equal(
      resolveBatchUploadTargetPath({ path: "C:\\deploy\\", meta: { kind: "manual" } }, "app.bin"),
      "C:\\deploy\\app.bin",
    );
  });

  await test("snippetStore enforces script mode for multi-line snippets across load, CRUD, and import", () => {
    assert.equal(hasLineBreak("uname -a"), false);
    assert.equal(hasLineBreak("cd /tmp\nrm -rf foo"), true);
    assert.equal(hasLineBreak("cd /tmp\r\nrm -rf foo"), true);
    assert.equal(hasLineBreak("cd /tmp\rrm -rf foo"), true);

    assert.equal(resolveSnippetIsScript("uname -a", false), false);
    assert.equal(resolveSnippetIsScript("uname -a", true), true);
    assert.equal(resolveSnippetIsScript("cd /tmp\nrm -rf foo", false), true);
    assert.equal(resolveSnippetIsScript("cd /tmp\r\nrm -rf foo", false), true);
    assert.equal(resolveSnippetIsScript("cd /tmp\rrm -rf foo", false), true);

    // Legacy localStorage payloads with multi-line commands and isScript: false are promoted
    const parsedLegacy = parseStoredSnippets(
      JSON.stringify([
        { id: "s-line", name: "Line", command: "uptime", isScript: false },
        { id: "s-lf", name: "Multi LF", command: "cd /tmp\nls -la", isScript: false },
        { id: "s-crlf", name: "Multi CRLF", command: "echo 1\r\necho 2", isScript: false },
        { id: "s-cr", name: "Multi CR", command: "echo 1\recho 2", isScript: false },
      ]),
    );
    assert.deepEqual(
      parsedLegacy.map((s) => ({ id: s.id, isScript: s.isScript, command: s.command })),
      [
        { id: "s-line", isScript: false, command: "uptime" },
        { id: "s-lf", isScript: true, command: "cd /tmp\nls -la" },
        { id: "s-crlf", isScript: true, command: "echo 1\r\necho 2" },
        { id: "s-cr", isScript: true, command: "echo 1\recho 2" },
      ],
    );

    const { snippets } = useSnippetStore();
    try {
      for (const existing of [...snippets.value]) {
        removeSnippet(existing.id);
      }

      const single = addSnippet({ name: "Single", command: "uptime", isScript: false });
      assert.equal(single.isScript, false);

      const singleScript = addSnippet({ name: "Single Script", command: "uptime", isScript: true });
      assert.equal(singleScript.isScript, true);

      const multiAuto = addSnippet({
        name: "Multi Non-Script",
        command: "cd /tmp\nrm -rf foo",
        isScript: false,
      });
      assert.equal(multiAuto.isScript, true);
      assert.equal(multiAuto.command, "cd /tmp\nrm -rf foo");

      // Updating a single-line snippet to multi-line promotes isScript even when isScript is omitted or false
      updateSnippet(single.id, { command: "cd /tmp\npwd" });
      assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, true);

      // Attempting to clear isScript on a multi-line snippet keeps isScript true
      updateSnippet(single.id, { isScript: false });
      assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, true);

      // Invalid command patch throws before mutating name
      assert.throws(() => updateSnippet(single.id, { name: "ShouldNotApply", command: "   " }));
      assert.equal(snippets.value.find((s) => s.id === single.id)?.name, "Single");

      // Shortening back to single-line with isScript: false allows reverting to single-line mode
      updateSnippet(single.id, { command: "pwd", isScript: false });
      assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, false);

      // Import in replace and merge modes normalizes multi-line non-script entries
      const replaced = importSnippetsData(
        [
          { id: "imp-1", name: "Imp Single", command: "df -h", isScript: false },
          { id: "imp-2", name: "Imp Multi", command: "cd /var\ndu -sh *", isScript: false },
        ],
        "replace",
      );
      assert.equal(replaced, 2);
      assert.equal(snippets.value.find((s) => s.id === "imp-1")?.isScript, false);
      assert.equal(snippets.value.find((s) => s.id === "imp-2")?.isScript, true);

      const merged = importSnippetsData(
        [{ id: "imp-1", name: "Imp Single", command: "df -h\r\nfree -m", isScript: false }],
        "merge",
      );
      assert.equal(merged, 1);
      assert.equal(snippets.value.find((s) => s.id === "imp-1")?.isScript, true);
    } finally {
      for (const existing of [...snippets.value]) {
        removeSnippet(existing.id);
      }
    }
  });

  await test("crypto layer fail-closed edge cases (handleResp timeout, peekRecord STATUS, inactive unwrapData verMismatch, ChaCha20Stream wipe)", () => {
    const sk = "crypto-edge-sk-0123456789";
    const skBytes = utf8Encode(sk);
    const channelId = "ws-dir";
    const aadC2a = "ws-dir:c2a";
    const aadA2c = "ws-dir:a2c";

    const origNow = globalThis.performance.now.bind(globalThis.performance);
    let fakeNow = 200_000;
    globalThis.performance.now = () => fakeNow;
    try {
      const buildRespForInit = (
        initPkt: Uint8Array,
        encrypt: boolean,
      ): Uint8Array => {
        const initRec = peekRecord(initPkt);
        assert.ok(initRec);
        const nonceInit = initRec.payload.subarray(0, 16);
        const nonceResp = new Uint8Array(16).fill(0x7b);
        const keys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, encrypt);
        const respPayload = new Uint8Array(32);
        respPayload.set(nonceInit, 0);
        respPayload.set(nonceResp, 16);
        return sealRecord(
          RecType.AUTH_RESP,
          keys.sid,
          0n,
          skBytes,
          aadA2c,
          respPayload,
          encrypt ? SEC_VER_ALG_AEAD : SEC_VER_ALG,
        );
      };

      // 1. Direct handleResp() after HANDSHAKE_TIMEOUT_MS must reject without prior isHandshakeInFlight poll
      fakeNow = 200_000;
      const expiredSess = new SecSession({ encrypt: true });
      const initExpired = expiredSess.buildInit(sk, aadC2a, "");
      const expiredResp = buildRespForInit(initExpired, true);
      fakeNow = 200_000 + HANDSHAKE_TIMEOUT_MS;
      assert.equal(expiredSess.handleResp(sk, aadA2c, channelId, expiredResp), false);
      assert.equal(expiredSess.isReady, false);
      assert.equal(expiredSess.isHandshakeInFlight, false);

      // Response arriving just before HANDSHAKE_TIMEOUT_MS is still accepted
      fakeNow = 300_000;
      const validSess = new SecSession({ encrypt: true });
      const initValid = validSess.buildInit(sk, aadC2a, "");
      const validResp = buildRespForInit(initValid, true);
      fakeNow = 300_000 + HANDSHAKE_TIMEOUT_MS - 1;
      assert.equal(validSess.handleResp(sk, aadA2c, channelId, validResp), true);
      assert.equal(validSess.isReady, true);
    } finally {
      globalThis.performance.now = origNow;
    }

    // 2a. peekRecord() accepts AEAD RecType.STATUS (0x06), rejects plaintext STATUS and out-of-range flags
    const statusPkt = sealMqttStatus(sk, "opslet/n1/status", '{"online":true}');
    const peekedStatus = peekRecord(statusPkt);
    assert.ok(peekedStatus !== null);
    assert.equal(peekedStatus.verAlg, SEC_VER_ALG_AEAD);
    assert.equal(peekedStatus.flags, RecType.STATUS);
    const plainStatusPkt = statusPkt.slice();
    plainStatusPkt[2] = SEC_VER_ALG;
    assert.equal(peekRecord(plainStatusPkt), null);
    const badFlagPkt = statusPkt.slice();
    badFlagPkt[3] = 0x07;
    assert.equal(peekRecord(badFlagPkt), null);

    // 2b. Inactive unwrapData() reports verMismatch for mismatched data packets, and ignores malformed headers
    const dummyKey = new Uint8Array(32).fill(0x33);
    const plainDataPkt = sealRecord(RecType.DATA_CTRL, 42n, 1n, dummyKey, aadA2c, utf8Encode("{}"), SEC_VER_ALG);
    const aeadDataPkt = sealRecordAead(RecType.DATA_FRAME, 42n, 1n, dummyKey, aadA2c, utf8Encode("x"));
    const unknownVerDataPkt = plainDataPkt.slice();
    unknownVerDataPkt[2] = 0x13;

    const inactiveEnc = new SecSession({ encrypt: true });
    assert.deepEqual(inactiveEnc.unwrapData(aadA2c, plainDataPkt), {
      ok: false,
      verMismatch: true,
      flags: RecType.DATA_CTRL,
      payload: new Uint8Array(0),
    });
    assert.equal(inactiveEnc.unwrapData(aadA2c, unknownVerDataPkt).verMismatch, true);
    // Matching ver_alg on inactive session returns plain failure without verMismatch
    const inactiveMatch = inactiveEnc.unwrapData(aadA2c, aeadDataPkt);
    assert.equal(inactiveMatch.ok, false);
    assert.equal(inactiveMatch.verMismatch, undefined);

    const inactivePlain = new SecSession({ encrypt: false });
    assert.equal(inactivePlain.unwrapData(aadA2c, aeadDataPkt).verMismatch, true);
    assert.equal(inactivePlain.unwrapData(aadA2c, plainDataPkt).verMismatch, undefined);

    // Malformed "OS" packets (non-data flags, zero sid, zero seq) must not falsely report verMismatch
    assert.equal(inactivePlain.unwrapData(aadA2c, statusPkt).verMismatch, undefined);
    const zeroSidPkt = plainDataPkt.slice();
    zeroSidPkt.fill(0, 4, 12);
    assert.equal(inactiveEnc.unwrapData(aadA2c, zeroSidPkt).verMismatch, undefined);
    const zeroSeqPkt = plainDataPkt.slice();
    zeroSeqPkt.fill(0, 12, 20);
    assert.equal(inactiveEnc.unwrapData(aadA2c, zeroSeqPkt).verMismatch, undefined);

    // 3. ChaCha20Stream.wipe() enforces fail-closed on subsequent process() calls
    const stream = new ChaCha20Stream(new Uint8Array(32).fill(1), new Uint8Array(12).fill(2), 0);
    assert.equal(stream.process(new Uint8Array(8)).byteLength, 8);
    stream.wipe();
    assert.throws(() => stream.process(new Uint8Array(1)), /wiped/);
    assert.throws(() => stream.process(new Uint8Array(0)), /wiped/);
    // Idempotent wipe stays fail-closed
    stream.wipe();
    assert.throws(() => stream.process(new Uint8Array(4)), /wiped/);
  });

  await test("NodeConnection.rpc() signal abort, listener cleanup, late reply isolation, and custom timeoutMs", async () => {
    const conn = new NodeConnection("http://127.0.0.1:18380", "tok", "ws", {}, 15000);
    const internal = conn as unknown as {
      _status: string;
      _activeTransport?: string;
      mux: BrowserStreamMux;
      sendCtrlText: (text: string) => void;
    };
    internal._status = "connected";
    internal._activeTransport = "ws";

    const sentEnvs: Array<{ id: string; op: string }> = [];
    internal.sendCtrlText = (text: string) => {
      const parsed = parseEnvelope(text);
      sentEnvs.push({ id: parsed.id, op: parsed.op });
    };

    const trackAbortController = () => {
      const ac = new AbortController();
      let activeListeners = 0;
      const origAdd = ac.signal.addEventListener.bind(ac.signal);
      const origRemove = ac.signal.removeEventListener.bind(ac.signal);
      ac.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === "abort") activeListeners += 1;
        return origAdd(type, listener, opts);
      }) as typeof ac.signal.addEventListener;
      ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
        if (type === "abort") activeListeners = Math.max(0, activeListeners - 1);
        return origRemove(type, listener, opts);
      }) as typeof ac.signal.removeEventListener;
      return { ac, getActiveListeners: () => activeListeners };
    };

    // 1) Pre-aborted signal rejects immediately without sending or queuing pending RPC
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => conn.rpc("file.put.init", { path: "/tmp/a" }, { signal: preAc.signal }),
      (err: unknown) =>
        err instanceof OpsletError &&
        err.code === ErrorCode.INTERNAL_ERROR &&
        err.op === "file.put.init" &&
        /cancelled/.test(err.msg),
    );
    assert.equal(sentEnvs.length, 0);
    assert.equal(internal.mux.pendingRpcs.size, 0);

    // 2) In-flight abort rejects immediately, clears pendingRpcs + listener, and ignores late reply
    const inflight = trackAbortController();
    let lateOnReplyCalled = false;
    const rpcPromise = conn.rpc(
      "file.get.init",
      { path: "/tmp/b" },
      {
        signal: inflight.ac.signal,
        onReply: () => {
          lateOnReplyCalled = true;
        },
      },
    );
    assert.equal(sentEnvs.length, 1);
    assert.equal(internal.mux.pendingRpcs.size, 1);
    assert.equal(inflight.getActiveListeners(), 1);
    const abortedReqId = sentEnvs[0]!.id;

    inflight.ac.abort();
    await assert.rejects(
      () => rpcPromise,
      (err: unknown) =>
        err instanceof OpsletError &&
        err.code === ErrorCode.INTERNAL_ERROR &&
        err.op === "file.get.init" &&
        /cancelled/.test(err.msg),
    );
    assert.equal(internal.mux.pendingRpcs.size, 0);
    assert.equal(inflight.getActiveListeners(), 0);

    // Late wire reply after abort must not invoke onReply
    internal.mux.handleEnvelope({
      v: 1,
      type: "resp",
      id: abortedReqId,
      op: "file.get.init",
      ts: Date.now(),
      data: { stream_id: 77, xfer_id: "late-xfer" },
    });
    assert.equal(lateOnReplyCalled, false);

    // 3) Normal resolution cleans up abort listener
    const okTracked = trackAbortController();
    const okPromise = conn.rpc("sys.ping", {}, { signal: okTracked.ac.signal });
    const okReqId = sentEnvs[1]!.id;
    assert.equal(okTracked.getActiveListeners(), 1);
    internal.mux.handleEnvelope({
      v: 1,
      type: "resp",
      id: okReqId,
      op: "sys.ping",
      ts: Date.now(),
      data: { pong: true },
    });
    const okRes = await okPromise;
    assert.deepEqual(okRes, { pong: true });
    assert.equal(okTracked.getActiveListeners(), 0);

    // 4) Custom short timeoutMs triggers TIMEOUT and cleans up abort listener
    const toTracked = trackAbortController();
    const t0 = Date.now();
    await assert.rejects(
      () => conn.rpc("file.put.init", {}, { timeoutMs: 40, signal: toTracked.ac.signal }),
      (err: unknown) =>
        err instanceof OpsletError &&
        err.code === ErrorCode.TIMEOUT &&
        err.op === "file.put.init",
    );
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(internal.mux.pendingRpcs.size, 0);
    assert.equal(toTracked.getActiveListeners(), 0);

    // 5) Disconnect (mux.failAll) cleans up abort listener
    const dcTracked = trackAbortController();
    const dcPromise = conn.rpc("file.get.init", {}, { signal: dcTracked.ac.signal });
    assert.equal(dcTracked.getActiveListeners(), 1);
    internal.mux.failAll("connection dropped");
    await assert.rejects(() => dcPromise, /connection dropped/);
    assert.equal(dcTracked.getActiveListeners(), 0);
  });

  await test("putFileStream & getFileStream forward timeoutMs and signal to init RPC", async () => {
    const setupWsConn = () => {
      const conn = new NodeConnection("http://127.0.0.1:18380", "tok", "ws", {}, 15000);
      const internal = conn as unknown as {
        _status: string;
        _activeTransport?: string;
        ws?: { readyState: number; close: () => void };
        wsSec?: { isReady: boolean; reset: () => void };
        mux: BrowserStreamMux;
        sendCtrlText: (text: string) => void;
      };
      internal._status = "connected";
      internal._activeTransport = "ws";
      internal.ws = { readyState: WebSocket.OPEN, close: () => {} };
      internal.wsSec = { isReady: true, reset: () => {} };
      const sent: Array<{ id: string; op: string }> = [];
      internal.sendCtrlText = (text: string) => {
        const parsed = parseEnvelope(text);
        sent.push({ id: parsed.id, op: parsed.op });
      };
      return { conn, internal, sent };
    };

    // 1) putFile: abort during hanging file.put.init immediately cancels and late reply does not register sender
    {
      const { conn, internal, sent } = setupWsConn();
      const ac = new AbortController();
      const t0 = Date.now();
      const p = conn.putFile(new Blob(["hello"]), {
        remotePath: "/tmp/upload.bin",
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.op, "file.put.init");
      ac.abort();
      await assert.rejects(
        () => p,
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.INTERNAL_ERROR &&
          /cancelled/.test(err.msg),
      );
      assert.ok(Date.now() - t0 < 2000);
      internal.mux.handleEnvelope({
        v: 1,
        type: "resp",
        id: sent[0]!.id,
        op: "file.put.init",
        ts: Date.now(),
        data: { stream_id: 101, xfer_id: "late-put", offset: 0, chunk_size: 64, segment_size: 4096, window: 4 },
      });
      assert.equal(internal.mux.streamSenders.size, 0);
    }

    // 2) getFile: abort during hanging file.get.init immediately cancels, aborts sink, and ignores late reply
    {
      const { conn, internal, sent } = setupWsConn();
      const ac = new AbortController();
      let sinkAborted = false;
      const customSink: FileSink = {
        isSeekable: false,
        bytesWritten: 0,
        async write() {},
        async truncateAndSeek() {},
        async close() {},
        async abort() {
          sinkAborted = true;
        },
      };
      const t0 = Date.now();
      const p = conn.getFile({
        remotePath: "/tmp/download.bin",
        sink: customSink,
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.op, "file.get.init");
      ac.abort();
      await assert.rejects(
        () => p,
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.INTERNAL_ERROR &&
          /cancelled/.test(err.msg),
      );
      assert.ok(Date.now() - t0 < 2000);
      assert.equal(sinkAborted, true);
      internal.mux.handleEnvelope({
        v: 1,
        type: "resp",
        id: sent[0]!.id,
        op: "file.get.init",
        ts: Date.now(),
        data: { stream_id: 102, xfer_id: "late-get", offset: 0, size: 5, segment_size: 4096, ack_interval: 1 },
      });
      assert.equal(internal.mux.streamReceivers.size, 0);
    }

    // 3) Custom timeoutMs propagates to file.put.init and file.get.init
    {
      const { conn } = setupWsConn();
      const t0 = Date.now();
      await assert.rejects(
        () =>
          conn.putFile(new Blob(["abc"]), {
            remotePath: "/tmp/timeout-put.bin",
            timeoutMs: 40,
          }),
        (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.TIMEOUT,
      );
      assert.ok(Date.now() - t0 < 2000);

      const t1 = Date.now();
      await assert.rejects(
        () =>
          conn.getFile({
            remotePath: "/tmp/timeout-get.bin",
            sink: {
              isSeekable: false,
              bytesWritten: 0,
              async write() {},
              async truncateAndSeek() {},
              async close() {},
              async abort() {},
            },
            timeoutMs: 40,
          }),
        (err: unknown) => err instanceof OpsletError && err.code === ErrorCode.TIMEOUT,
      );
      assert.ok(Date.now() - t1 < 2000);
    }
  });

  await test("WsFileReceiver.onChunk() rejects post-EOF chunks (post-write, empty, and same-tick queued)", async () => {
    const payload = utf8Encode("hello");
    const payloadSha = sha256BytesHex(payload);

    // 1) Post-write non-empty chunk after FLAG_EOF is rejected and never written to sink
    {
      let sinkAborted = false;
      const baseSink = new MemoryBlobSink();
      const wrappedSink: FileSink = {
        isSeekable: true,
        get bytesWritten() {
          return baseSink.bytesWritten;
        },
        write: (c) => baseSink.write(c),
        truncateAndSeek: (o) => baseSink.truncateAndSeek(o),
        close: () => baseSink.close(),
        abort: async () => {
          sinkAborted = true;
          await baseSink.abort();
        },
      };
      const receiver = new WsFileReceiver({
        streamId: 6001,
        xferId: "x-post-eof-data",
        sink: wrappedSink,
        expectedSize: payload.byteLength,
        segmentSize: 4096,
        ackInterval: 1,
        sendAck: () => {},
        sendEvent: () => {},
        idleTimeoutMs: 5000,
      });

      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: 6001,
        seq: 0,
        flags: FLAG_EOF,
        payload,
      });
      await receiver.drain();
      assert.equal(wrappedSink.bytesWritten, 5);

      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: 6001,
        seq: 1,
        flags: 0,
        payload: utf8Encode("extra"),
      });
      // Subsequent seg hash / done must not complete after rejection
      receiver.onSegHash({
        seg_idx: 0,
        offset: 0,
        len: 5,
        sha256: payloadSha,
        eof: true,
      });
      receiver.onDone({ size: 5 });

      await assert.rejects(
        () => receiver.wait(),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          /unexpected chunk after EOF/.test(err.msg),
      );
      await receiver.drain();
      assert.equal(sinkAborted, true);
      assert.equal(wrappedSink.bytesWritten, 0);
    }

    // 2) Post-write empty duplicate FLAG_EOF chunk after FLAG_EOF is also rejected
    {
      const sink = new MemoryBlobSink();
      const receiver = new WsFileReceiver({
        streamId: 6002,
        xferId: "x-post-eof-empty",
        sink,
        expectedSize: payload.byteLength,
        segmentSize: 4096,
        ackInterval: 1,
        sendAck: () => {},
        sendEvent: () => {},
        idleTimeoutMs: 5000,
      });

      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: 6002,
        seq: 0,
        flags: FLAG_EOF,
        payload,
      });
      await receiver.drain();

      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: 6002,
        seq: 1,
        flags: FLAG_EOF,
        payload: new Uint8Array(0),
      });

      await assert.rejects(
        () => receiver.wait(),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          /unexpected chunk after EOF/.test(err.msg),
      );
    }

    // 3) Same-tick and in-flight sink.write() post-EOF chunks must both reject synchronously
    //    and prevent tryComplete() from resolving as success
    for (const awaitWriteStart of [false, true]) {
      let releaseWrite!: () => void;
      let notifyWriteStarted!: () => void;
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const writeStarted = new Promise<void>((resolve) => {
        notifyWriteStarted = resolve;
      });
      let writeCalls = 0;
      let closeCalls = 0;
      let slowWritten = 0;
      const slowSink: FileSink = {
        isSeekable: true,
        get bytesWritten() {
          return slowWritten;
        },
        async write(chunk: Uint8Array) {
          writeCalls += 1;
          notifyWriteStarted();
          await writeGate;
          slowWritten += chunk.byteLength;
        },
        async truncateAndSeek() {},
        async close() {
          closeCalls += 1;
        },
        async abort() {},
      };
      const receiver = new WsFileReceiver({
        streamId: awaitWriteStart ? 6004 : 6003,
        xferId: awaitWriteStart ? "x-post-eof-inflight" : "x-post-eof-sametick",
        sink: slowSink,
        expectedSize: payload.byteLength,
        segmentSize: 4096,
        ackInterval: 1,
        sendAck: () => {},
        sendEvent: () => {},
        idleTimeoutMs: 5000,
      });

      // Pre-deliver seg.hash and file.done so EOF chunk would otherwise finish immediately
      receiver.onSegHash({
        seg_idx: 0,
        offset: 0,
        len: 5,
        sha256: payloadSha,
        eof: true,
      });
      receiver.onDone({ size: 5 });

      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: awaitWriteStart ? 6004 : 6003,
        seq: 0,
        flags: FLAG_EOF,
        payload,
      });
      if (awaitWriteStart) {
        await writeStarted;
        assert.equal(writeCalls, 1);
      }
      // Post-EOF chunk arrives before first sink.write() settles (eofReceived is still false)
      receiver.onChunk({
        ver: 1,
        kind: StreamKind.FILE_CHUNK,
        streamId: awaitWriteStart ? 6004 : 6003,
        seq: 1,
        flags: 0,
        payload: utf8Encode("tail"),
      });

      releaseWrite();
      await assert.rejects(
        () => receiver.wait(),
        (err: unknown) =>
          err instanceof OpsletError &&
          err.code === ErrorCode.BAD_REQUEST &&
          /unexpected chunk after EOF/.test(err.msg),
      );
      await receiver.drain();
      assert.equal(writeCalls, awaitWriteStart ? 1 : 0);
      assert.equal(closeCalls, 0);
    }
  });

  await test("snippetStore importSnippetsData merge prioritizes exact id match over earlier name collision", () => {
    const { snippets } = useSnippetStore();
    try {
      for (const existing of [...snippets.value]) {
        removeSnippet(existing.id);
      }

      // Existing list has an earlier entry sharing the incoming name and a later entry matching the exact id
      importSnippetsData(
        [
          { id: "s-first", name: "Deploy", command: "deploy-a", isScript: false },
          { id: "s-second", name: "Backup", command: "backup-b", isScript: false },
        ],
        "replace",
      );

      const merged = importSnippetsData(
        [{ id: "s-second", name: "Deploy", command: "deploy-b", isScript: false }],
        "merge",
      );
      assert.equal(merged, 1);
      assert.equal(snippets.value.length, 2);
      assert.deepEqual(snippets.value.find((s) => s.id === "s-first"), {
        id: "s-first",
        name: "Deploy",
        command: "deploy-a",
        isScript: false,
      });
      assert.deepEqual(snippets.value.find((s) => s.id === "s-second"), {
        id: "s-second",
        name: "Deploy",
        command: "deploy-b",
        isScript: false,
      });

      // Swapping names across two existing ids in a single merge payload updates each id accurately
      importSnippetsData(
        [
          { id: "id-1", name: "Alpha", command: "a1", isScript: false },
          { id: "id-2", name: "Beta", command: "b1", isScript: false },
        ],
        "replace",
      );
      const swapped = importSnippetsData(
        [
          { id: "id-2", name: "Alpha", command: "b2", isScript: false },
          { id: "id-1", name: "Beta", command: "a2", isScript: false },
        ],
        "merge",
      );
      assert.equal(swapped, 2);
      assert.equal(snippets.value.length, 2);
      assert.deepEqual(snippets.value.find((s) => s.id === "id-1"), {
        id: "id-1",
        name: "Beta",
        command: "a2",
        isScript: false,
      });
      assert.deepEqual(snippets.value.find((s) => s.id === "id-2"), {
        id: "id-2",
        name: "Alpha",
        command: "b2",
        isScript: false,
      });

      // Blank/missing id still falls back to matching by name
      const byName = importSnippetsData(
        [{ id: "   ", name: "Alpha", command: "b3", isScript: false }],
        "merge",
      );
      assert.equal(byName, 1);
      assert.equal(snippets.value.length, 2);
      assert.equal(snippets.value.find((s) => s.id === "id-2")?.command, "b3");
    } finally {
      for (const existing of [...snippets.value]) {
        removeSnippet(existing.id);
      }
    }
  });

  await test("uiStore showToast and dismissToast clean up timers on early dismiss, eviction, expiry, and non-positive duration", () => {
    const { toasts } = useUiStore();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    const activeTimers = new Map<number, { fn: () => void; delay: number }>();
    const clearedTimerIds: number[] = [];
    let nextHandle = 1;

    globalThis.setTimeout = ((fn: () => void, delay?: number) => {
      const handle = nextHandle++;
      activeTimers.set(handle, { fn, delay: Number(delay ?? 0) });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      const handle = id as unknown as number;
      if (activeTimers.delete(handle)) {
        clearedTimerIds.push(handle);
      }
    }) as typeof clearTimeout;

    try {
      for (const item of [...toasts.value]) {
        dismissToast(item.id);
      }
      clearedTimerIds.length = 0;

      // 1) Early dismiss cancels the pending timer
      showToast("early", "info", 5000);
      assert.equal(toasts.value.length, 1);
      assert.equal(activeTimers.size, 1);
      const earlyId = toasts.value[0]!.id;
      const earlyHandle = [...activeTimers.keys()][0]!;
      dismissToast(earlyId);
      assert.equal(toasts.value.length, 0);
      assert.equal(activeTimers.size, 0);
      assert.deepEqual(clearedTimerIds, [earlyHandle]);
      // Repeated dismiss is a no-op
      dismissToast(earlyId);
      assert.equal(clearedTimerIds.length, 1);

      // 2) Natural expiry removes toast and clears map entry without redundant clearTimeout
      clearedTimerIds.length = 0;
      showToast("auto", "success", 1200);
      assert.equal(toasts.value.length, 1);
      assert.equal(activeTimers.size, 1);
      const [autoHandle, autoEntry] = [...activeTimers.entries()][0]!;
      assert.equal(autoEntry.delay, 1200);
      activeTimers.delete(autoHandle);
      autoEntry.fn();
      assert.equal(toasts.value.length, 0);
      assert.equal(activeTimers.size, 0);
      assert.deepEqual(clearedTimerIds, []);

      // 3) Eviction beyond 5 toasts clears timers of evicted items
      clearedTimerIds.length = 0;
      const handlesByMsg = new Map<string, number>();
      for (let i = 1; i <= 7; i += 1) {
        const before = new Set(activeTimers.keys());
        showToast(`msg-${i}`, "info", 10000);
        const added = [...activeTimers.keys()].find((k) => !before.has(k));
        assert.ok(added !== undefined);
        handlesByMsg.set(`msg-${i}`, added);
      }
      assert.deepEqual(
        toasts.value.map((item) => item.message),
        ["msg-3", "msg-4", "msg-5", "msg-6", "msg-7"],
      );
      assert.equal(activeTimers.size, 5);
      assert.deepEqual(clearedTimerIds, [
        handlesByMsg.get("msg-1")!,
        handlesByMsg.get("msg-2")!,
      ]);

      // 4) Non-positive or non-finite durationMs skips scheduling a timer while still evicting old items
      clearedTimerIds.length = 0;
      showToast("sticky-zero", "warn", 0);
      showToast("sticky-neg", "warn", -50);
      showToast("sticky-inf", "warn", Number.POSITIVE_INFINITY);
      showToast("sticky-nan", "warn", Number.NaN);
      assert.deepEqual(
        toasts.value.map((item) => item.message),
        ["msg-7", "sticky-zero", "sticky-neg", "sticky-inf", "sticky-nan"],
      );
      assert.equal(activeTimers.size, 1);
      assert.equal(activeTimers.has(handlesByMsg.get("msg-7")!), true);
      assert.deepEqual(clearedTimerIds, [
        handlesByMsg.get("msg-3")!,
        handlesByMsg.get("msg-4")!,
        handlesByMsg.get("msg-5")!,
        handlesByMsg.get("msg-6")!,
      ]);

      // Dismiss remaining toasts and confirm zero dangling timers
      for (const item of [...toasts.value]) {
        dismissToast(item.id);
      }
      assert.equal(toasts.value.length, 0);
      assert.equal(activeTimers.size, 0);
    } finally {
      for (const item of [...toasts.value]) {
        dismissToast(item.id);
      }
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  await test("i18n en/zh-CN key & placeholder parity, t() interpolation, and locale detection", () => {
    const enKeys = Object.keys(en).sort() as MessageKey[];
    const zhKeys = Object.keys(zhCN).sort() as MessageKey[];
    assert.deepEqual(zhKeys, enKeys, "en and zh-CN must have identical key sets");

    const extractPlaceholders = (tmpl: string): string[] =>
      [...new Set([...tmpl.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

    for (const key of enKeys) {
      assert.ok(en[key].trim().length > 0, `empty en value for ${key}`);
      assert.ok(zhCN[key].trim().length > 0, `empty zh-CN value for ${key}`);
      assert.deepEqual(
        extractPlaceholders(zhCN[key]),
        extractPlaceholders(en[key]),
        `placeholder mismatch for i18n key ${key}`,
      );
    }

    const { locale } = useI18n();
    const prevLocale = locale.value;
    const g = globalThis as unknown as {
      localStorage?: unknown;
      window?: unknown;
      navigator?: unknown;
    };
    const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
      },
      configurable: true,
      writable: true,
    });

    try {
      setLocale("en", false);
      assert.equal(t("eta.minSec", { m: 0, s: "05" }), "0m 05s left");
      // Missing param keeps placeholder literal; inherited prototype keys are ignored
      assert.equal(t("eta.minSec", { m: 3 }), "3m {s}s left");
      assert.equal(
        t("eta.sec", Object.create({ s: "leaked" }) as Record<string, string | number>),
        "{s}s left",
      );
      assert.equal(t("snippets.errLimit", { max: 200 }), en["snippets.errLimit"].replace("{max}", "200"));
      assert.equal(store.has(LOCALE_STORAGE_KEY), false);

      toggleLocale();
      assert.equal(locale.value, "zh-CN");
      assert.equal(store.get(LOCALE_STORAGE_KEY), "zh-CN");
      assert.equal(t("common.online"), zhCN["common.online"]);

      toggleLocale();
      assert.equal(locale.value, "en");
      assert.equal(store.get(LOCALE_STORAGE_KEY), "en");

      // Tag & browser locale detection
      assert.equal(isSimplifiedChineseTag("zh-CN"), true);
      assert.equal(isSimplifiedChineseTag("zh_sg"), true);
      assert.equal(isSimplifiedChineseTag("zh-Hans-CN"), true);
      assert.equal(isSimplifiedChineseTag("zh-TW"), false);
      assert.equal(isSimplifiedChineseTag("en-US"), false);

      assert.equal(detectBrowserLocale(["fr-FR", "zh-Hans", "en-US"]), "zh-CN");
      assert.equal(detectBrowserLocale(["en-GB", "zh-CN"]), "en");
      assert.equal(detectBrowserLocale(["ja-JP"], "zh_CN"), "zh-CN");
      assert.equal(detectBrowserLocale(["de-DE"], "fr-FR"), "en");

      // resolveInitialLocale: saved localStorage wins over navigator; invalid saved falls back
      store.set(LOCALE_STORAGE_KEY, "zh-CN");
      assert.equal(resolveInitialLocale(), "zh-CN");
      store.set(LOCALE_STORAGE_KEY, "invalid-locale");
      Object.defineProperty(globalThis, "window", {
        value: {},
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "navigator", {
        value: { languages: ["zh-SG"], language: "en-US" },
        configurable: true,
        writable: true,
      });
      assert.equal(resolveInitialLocale(), "zh-CN");
      store.set(LOCALE_STORAGE_KEY, "en");
      assert.equal(resolveInitialLocale(), "en");
    } finally {
      setLocale(prevLocale, false);
      if (origStorageDesc) {
        Object.defineProperty(globalThis, "localStorage", origStorageDesc);
      } else {
        delete g.localStorage;
      }
      if (origWindowDesc) {
        Object.defineProperty(globalThis, "window", origWindowDesc);
      } else {
        delete g.window;
      }
      if (origNavigatorDesc) {
        Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
      } else {
        delete g.navigator;
      }
    }
  });

  await test("shellUtils extractRemoteFileName and Windows path normalization edge cases", () => {
    // extractRemoteFileName: POSIX, Windows drive, UNC, and root/empty fallbacks
    assert.equal(extractRemoteFileName("/var/log/app.tar.gz"), "app.tar.gz");
    assert.equal(extractRemoteFileName("/var/log/dir/"), "dir");
    assert.equal(extractRemoteFileName("plain.bin"), "plain.bin");
    assert.equal(extractRemoteFileName("/"), "download.bin");
    assert.equal(extractRemoteFileName("   "), "download.bin");
    assert.equal(extractRemoteFileName("C:\\Users\\alice\\report.pdf"), "report.pdf");
    assert.equal(extractRemoteFileName("C:/Users/alice/report.pdf"), "report.pdf");
    assert.equal(extractRemoteFileName("C:\\Users\\alice\\"), "alice");
    assert.equal(extractRemoteFileName("C:"), "download.bin");
    assert.equal(extractRemoteFileName("C:\\"), "download.bin");
    assert.equal(extractRemoteFileName("C:/"), "download.bin");
    assert.equal(extractRemoteFileName("\\\\server\\share\\dir\\pkg.zip"), "pkg.zip");
    assert.equal(extractRemoteFileName("\\\\server\\share\\dir\\"), "dir");
    assert.equal(extractRemoteFileName("\\\\server\\share"), "share");

    // normalizeRemotePath: mixed separators, trailing slashes, root clamping, lowercase drives, UNC
    assert.equal(
      normalizeRemotePath("/tmp", "C:/Users\\alice\\../bob/./a.txt"),
      "C:\\Users\\bob\\a.txt",
    );
    assert.equal(
      normalizeRemotePath("/tmp", "C:\\Users/alice/a.txt"),
      "C:\\Users\\alice\\a.txt",
    );
    assert.equal(normalizeRemotePath("/tmp", "C:\\Users\\alice\\\\\\"), "C:\\Users\\alice");
    assert.equal(normalizeRemotePath("/tmp", "C:\\..\\..\\win"), "C:\\win");
    assert.equal(normalizeRemotePath("/tmp", "C:/"), "C:/");
    assert.equal(normalizeRemotePath("/tmp", "c:\\a\\..\\b"), "c:\\b");
    assert.equal(normalizeRemotePath("C:", "work\\a.txt"), "C:\\work\\a.txt");
    assert.equal(normalizeRemotePath("C:", "work/a.txt"), "C:/work/a.txt");
    assert.equal(
      normalizeRemotePath("/tmp", "\\\\server\\share\\dir\\"),
      "\\\\server\\share\\dir",
    );
    assert.equal(
      normalizeRemotePath("/tmp", "\\\\server/share/a/../b/"),
      "\\\\server\\share\\b",
    );
    assert.equal(
      normalizeRemotePath("/tmp", "\\\\server\\share\\..\\..\\x"),
      "\\\\server\\share\\x",
    );
    assert.equal(normalizeRemotePath("/tmp", "\\\\server\\share\\"), "\\\\server\\share");
  });

  await test("utils/ansi SGR parsing/stripping and utils/format helpers", () => {
    // stripAnsi: plain text, SGR, CSI cursor/erase, OSC BEL and OSC ST
    assert.equal(stripAnsi("plain text"), "plain text");
    assert.equal(stripAnsi("\x1b[31merr\x1b[0m \x1b[2K\x1b[?25lok"), "err ok");
    assert.equal(stripAnsi("\x1b]0;my-title\x07hello\x1b]2;other\x1b\\world"), "helloworld");

    // parseAnsiText: empty, plain, colors, styles, selective resets, 256/truecolor skip, non-SGR preservation
    assert.deepEqual(parseAnsiText(""), []);
    assert.deepEqual(parseAnsiText("plain"), [{ text: "plain", classes: [] }]);
    assert.deepEqual(
      parseAnsiText(
        "\x1b[1;31;44mred\x1b[22;39;92;100mbright\x1b[2;4;7mfx\x1b[24;27;49mbase\x1b[mclear",
      ),
      [
        { text: "red", classes: ["ansi-fg-31", "ansi-bg-44", "ansi-bold"] },
        { text: "bright", classes: ["ansi-fg-92", "ansi-bg-100"] },
        {
          text: "fx",
          classes: ["ansi-fg-92", "ansi-bg-100", "ansi-dim", "ansi-underline", "ansi-inverse"],
        },
        { text: "base", classes: ["ansi-fg-92", "ansi-dim"] },
        { text: "clear", classes: [] },
      ],
    );
    assert.deepEqual(
      parseAnsiText("\x1b[38;5;196;1mbold\x1b[48;2;10;20;30;32mgreen\x1b[2K\x1b]0;t\x07keep\x1b[0m"),
      [
        { text: "bold", classes: ["ansi-bold"] },
        { text: "green", classes: ["ansi-fg-32", "ansi-bold"] },
        { text: "keep", classes: ["ansi-fg-32", "ansi-bold"] },
      ],
    );

    // formatBytes & formatTime
    assert.equal(formatBytes(undefined), "-");
    assert.equal(formatBytes(Number.NaN), "-");
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1.0 KB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(1024 * 1024), "1.00 MB");
    assert.equal(formatBytes(2 * 1024 * 1024 * 1024), "2.00 GB");

    const sampleTs = Date.UTC(2026, 0, 1, 9, 5, 3);
    const formattedTime = formatTime(sampleTs);
    assert.ok(/^\d{2}:\d{2}:\d{2}$/.test(formattedTime));
    assert.equal(formattedTime, new Date(sampleTs).toTimeString().slice(0, 8));

    // formatEta & formatNodeStatus across locales
    const prevLocale = useI18n().locale.value;
    try {
      for (const loc of ["en", "zh-CN"] as const) {
        setLocale(loc, false);
        assert.equal(formatEta(0, undefined, 100), "");
        assert.equal(formatEta(0, 0, 100), "");
        assert.equal(formatEta(0, 100, 0), "");
        assert.equal(formatEta(100, 100, 10), t("eta.almostDone"));
        assert.equal(formatEta(150, 100, 10), t("eta.almostDone"));
        assert.equal(formatEta(0, 45, 1), t("eta.sec", { s: 45 }));
        assert.equal(formatEta(0, 125, 1), t("eta.minSec", { m: 2, s: "05" }));
        assert.equal(formatEta(0, 3660, 1), t("eta.hourMin", { h: 1, m: "01" }));

        assert.equal(formatNodeStatus("connected"), t("common.online"));
        assert.equal(formatNodeStatus("connecting"), t("common.connecting"));
        assert.equal(formatNodeStatus("error"), t("common.error"));
        assert.equal(formatNodeStatus("disconnected"), t("common.offline"));
        assert.equal(formatNodeStatus(undefined), t("common.offline"));
      }
    } finally {
      setLocale(prevLocale, false);
    }
  });

  await test("uiStore LIFO Escape stack and concurrent confirm/token prompts", async () => {
    const { confirmState, tokenPromptState } = useUiStore();
    const g = globalThis as unknown as { window?: unknown };
    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");

    type KeyHandler = (ev: KeyboardEvent) => void;
    const keydownListeners: KeyHandler[] = [];
    const fakeWindow = {
      addEventListener(type: string, fn: KeyHandler) {
        if (type === "keydown") keydownListeners.push(fn);
      },
      removeEventListener(type: string, fn: KeyHandler) {
        if (type !== "keydown") return;
        const idx = keydownListeners.indexOf(fn);
        if (idx !== -1) keydownListeners.splice(idx, 1);
      },
    };
    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });

    const fireKey = (key: string): { prevented: boolean } => {
      let prevented = false;
      const ev = {
        key,
        preventDefault() {
          prevented = true;
        },
      } as unknown as KeyboardEvent;
      for (const fn of [...keydownListeners]) {
        fn(ev);
      }
      return { prevented };
    };

    const pops: Array<() => void> = [];
    try {
      // 1) LIFO Escape stack: topmost wins, non-Escape ignored, re-push promotes without duplicate, unbinds when empty
      const fired: string[] = [];
      const h1 = () => fired.push("h1");
      const h2 = () => fired.push("h2");
      const pop1 = pushEscapeHandler(h1);
      pops.push(pop1);
      assert.equal(keydownListeners.length, 1);
      const pop2 = pushEscapeHandler(h2);
      pops.push(pop2);
      assert.equal(keydownListeners.length, 1);

      assert.equal(fireKey("Enter").prevented, false);
      assert.deepEqual(fired, []);

      assert.equal(fireKey("Escape").prevented, true);
      assert.deepEqual(fired, ["h2"]);

      // Re-pushing h1 promotes it above h2 without duplicating
      const pop1Again = pushEscapeHandler(h1);
      pops.push(pop1Again);
      assert.equal(fireKey("Escape").prevented, true);
      assert.deepEqual(fired, ["h2", "h1"]);

      pop1Again();
      assert.equal(keydownListeners.length, 1);
      assert.equal(fireKey("Escape").prevented, true);
      assert.deepEqual(fired, ["h2", "h1", "h2"]);

      pop2();
      assert.equal(keydownListeners.length, 0);
      assert.equal(fireKey("Escape").prevented, false);
      assert.deepEqual(fired, ["h2", "h1", "h2"]);

      // 2) requestConfirm / resolveConfirm normal and concurrent superseding
      const readConfirm = () => confirmState.value;
      resolveConfirm(true); // idle no-op
      assert.equal(readConfirm(), null);

      const c1 = requestConfirm({ message: "Delete node?" });
      assert.equal(readConfirm()?.message, "Delete node?");
      assert.equal(readConfirm()?.danger, false);
      const c2 = requestConfirm({
        title: "Dangerous",
        message: "Purge all?",
        confirmLabel: "Purge",
        danger: true,
      });
      assert.equal(await c1, false);
      assert.equal(readConfirm()?.title, "Dangerous");
      assert.equal(readConfirm()?.danger, true);
      resolveConfirm(true);
      assert.equal(readConfirm(), null);
      assert.equal(await c2, true);

      // 3) requestTokenPrompt / resolveTokenPrompt normal and concurrent superseding
      const readTokenPrompt = () => tokenPromptState.value;
      resolveTokenPrompt(null); // idle no-op
      assert.equal(readTokenPrompt(), null);

      const tp1 = requestTokenPrompt({ nodeName: "A", endpoint: "http://a" });
      assert.equal(readTokenPrompt()?.needToken, true);
      assert.equal(readTokenPrompt()?.showMqttPassword, false);
      assert.equal(readTokenPrompt()?.defaultStorageMode, "memory");

      const tp2 = requestTokenPrompt({
        nodeName: "B",
        endpoint: "wss://b/mqtt",
        needToken: true,
        showMqttPassword: true,
        mqttUsername: "u",
        defaultStorageMode: "local",
      });
      assert.equal(await tp1, null);
      assert.equal(readTokenPrompt()?.nodeName, "B");
      resolveTokenPrompt({ token: "tok-b", mqttPassword: "pw-b", storageMode: "local" });
      assert.equal(readTokenPrompt(), null);
      assert.deepEqual(await tp2, { token: "tok-b", mqttPassword: "pw-b", storageMode: "local" });
    } finally {
      for (const pop of pops) {
        pop();
      }
      resolveConfirm(false);
      resolveTokenPrompt(null);
      if (origWindowDesc) {
        Object.defineProperty(globalThis, "window", origWindowDesc);
      } else {
        delete g.window;
      }
    }
  });

  await test("nodeConn reloadNode, confirmNodeReload, connectNodeInteractive, and restartNode HTTP polling", async () => {
    const { nodes, selectedNodeId } = useNodeStore();
    const { tokenPromptState } = useUiStore();
    const prevSelectedId = selectedNodeId.value;
    const origConnect = NodeConnection.prototype.connect;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    const createdIds: string[] = [];
    const activeTimers = new Map<number, { fn: () => void; delay: number }>();
    const clearedTimers: number[] = [];
    let nextTimerId = 1;

    globalThis.setTimeout = ((fn: () => void, delay?: number) => {
      const handle = nextTimerId++;
      activeTimers.set(handle, { fn, delay: Number(delay ?? 0) });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      const handle = id as unknown as number;
      if (activeTimers.delete(handle)) {
        clearedTimers.push(handle);
      }
    }) as typeof clearTimeout;

    const makeInfo = (hostname: string, version = "1.0.0"): NodeInfo => ({
      node_id: hostname,
      hostname,
      os: "linux",
      arch: "amd64",
      version,
      caps: [],
      limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
      uptime_sec: 12,
      cwd: "/srv",
      active_tasks: 0,
      active_xfers: 0,
    });

    try {
      // 1) reloadNode & confirmNodeReload: disconnected guard, confirm_timeout_sec=0 vs >0, and RPC errors
      const n1 = addNode({
        name: "Reload-Node",
        endpoint: "http://127.0.0.1:18501",
        token: "tok-rl",
        preferTransport: "auto",
      });
      createdIds.push(n1.id);
      const rt1 = getNodeRuntime(n1.id)!;

      await assert.rejects(
        reloadNode(n1.id),
        (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
      );
      await assert.rejects(
        confirmNodeReload(n1.id),
        (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
      );

      let disconnectCalls = 0;
      let reloadResp: ReloadResult = {
        ok: true,
        reloading: true,
        config_path: "/etc/opslet-live.json",
        confirm_timeout_sec: 0,
        forced: false,
        active_tasks: 0,
        active_xfers: 0,
      };
      let reloadError: Error | null = null;
      let confirmError: Error | null = null;
      const fakeReloadConn = {
        status: "connected",
        reload: async () => {
          if (reloadError) throw reloadError;
          return reloadResp;
        },
        confirmReload: async (): Promise<ConfirmReloadResult> => {
          if (confirmError) throw confirmError;
          return { ok: true, confirmed: true, reload_count: 3 };
        },
        disconnect: () => {
          disconnectCalls += 1;
        },
      } as unknown as NodeConnection;
      connections.set(n1.id, fakeReloadConn);
      rt1.status = "connected";

      // confirm_timeout_sec === 0 keeps connection open and leaves deadline unset
      const resImmediate = await reloadNode(n1.id);
      assert.equal(resImmediate.config_path, "/etc/opslet-live.json");
      assert.equal(rt1.reloadConfigPath, "/etc/opslet-live.json");
      assert.equal(rt1.reloadConfirmDeadlineMs, undefined);
      assert.equal(disconnectCalls, 0);
      assert.equal(connections.get(n1.id), fakeReloadConn);

      // RPC failure propagates without disconnecting or overwriting state
      reloadError = new Error("reload failed");
      await assert.rejects(reloadNode(n1.id), /reload failed/);
      assert.equal(disconnectCalls, 0);
      assert.equal(rt1.reloadConfigPath, "/etc/opslet-live.json");
      reloadError = null;

      // confirm_timeout_sec > 0 records deadline and disconnects
      reloadResp = {
        ok: true,
        reloading: true,
        config_path: "/etc/opslet-next.json",
        confirm_timeout_sec: 45,
        forced: false,
        active_tasks: 0,
        active_xfers: 0,
      };
      const beforeReload = Date.now();
      const resPending = await reloadNode(n1.id, { confirmTimeoutSec: 45 });
      const afterReload = Date.now();
      assert.equal(resPending.confirm_timeout_sec, 45);
      assert.equal(rt1.reloadConfigPath, "/etc/opslet-next.json");
      assert.ok(
        rt1.reloadConfirmDeadlineMs !== undefined &&
          rt1.reloadConfirmDeadlineMs >= beforeReload + 45_000 &&
          rt1.reloadConfirmDeadlineMs <= afterReload + 45_000,
      );
      assert.equal(disconnectCalls, 1);
      assert.equal(connections.has(n1.id), false);
      assert.equal(rt1.status, "disconnected");

      // Reconnect -> confirmNodeReload RPC error keeps deadline; success clears it
      connections.set(n1.id, fakeReloadConn);
      rt1.status = "connected";
      const deadlineBeforeConfirm = rt1.reloadConfirmDeadlineMs;
      confirmError = new Error("confirm rejected");
      await assert.rejects(confirmNodeReload(n1.id), /confirm rejected/);
      assert.equal(rt1.reloadConfirmDeadlineMs, deadlineBeforeConfirm);
      confirmError = null;

      const confirmOk = await confirmNodeReload(n1.id);
      assert.equal(confirmOk.confirmed, true);
      assert.equal(confirmOk.reload_count, 3);
      assert.equal(rt1.reloadConfirmDeadlineMs, undefined);

      // 2) connectNodeInteractive: missing node, cancel prompt, MQTT credential submit, and node deleted mid-prompt
      let connectCalls = 0;
      NodeConnection.prototype.connect = async function (this: NodeConnection): Promise<NodeInfo> {
        connectCalls += 1;
        return makeInfo("interactive-host");
      };

      assert.equal(await connectNodeInteractive("non-existent-id"), null);

      const mqttMissing = addNode({
        name: "MQTT-Interactive",
        endpoint: "wss://broker.example.com:8084/mqtt",
        token: "",
        preferTransport: "mqtt",
        mqttNodeId: "dev-1",
        mqttUsername: "ops",
        mqttPassword: "",
      });
      createdIds.push(mqttMissing.id);

      // Cancel prompt -> returns null without connecting
      const cancelP = connectNodeInteractive(mqttMissing.id);
      assert.equal(tokenPromptState.value?.needToken, true);
      assert.equal(tokenPromptState.value?.showMqttPassword, true);
      resolveTokenPrompt(null);
      assert.equal(await cancelP, null);
      assert.equal(connectCalls, 0);

      // Accept prompt -> updates token/mqttPassword/storageMode and connects
      const acceptP = connectNodeInteractive(mqttMissing.id);
      assert.equal(tokenPromptState.value?.nodeName, "MQTT-Interactive");
      resolveTokenPrompt({ token: "prompted-tok", mqttPassword: "prompted-pw", storageMode: "local" });
      const info = await acceptP;
      assert.equal(info?.hostname, "interactive-host");
      assert.equal(connectCalls, 1);
      const savedMqtt = nodes.value.find((n) => n.id === mqttMissing.id)!;
      assert.equal(savedMqtt.token, "prompted-tok");
      assert.equal(savedMqtt.mqttPassword, "prompted-pw");
      assert.equal(savedMqtt.tokenStorage, "local");
      assert.equal(savedMqtt.rememberToken, true);

      // Node deleted while prompt is open -> returns null and does not connect
      const doomed = addNode({
        name: "Doomed-Interactive",
        endpoint: "http://127.0.0.1:18502",
        token: "",
        preferTransport: "auto",
      });
      createdIds.push(doomed.id);
      const doomedP = connectNodeInteractive(doomed.id);
      assert.equal(tokenPromptState.value?.nodeName, "Doomed-Interactive");
      removeNode(doomed.id);
      resolveTokenPrompt({ token: "late-tok", storageMode: "memory" });
      assert.equal(await doomedP, null);
      assert.equal(connectCalls, 1);
      assert.equal(getNodeRuntime(doomed.id), undefined);

      // 3) restartNode: guards + HTTP post-restart refresh poll retry, success, and disconnect cancellation
      await assert.rejects(restartNode("missing-node"), /node not found/);
      disconnectNode(n1.id);
      await assert.rejects(
        restartNode(n1.id),
        (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
      );

      let fetchAttempt = 0;
      const httpRestartConn = {
        status: "connected",
        activeTransport: "http",
        restart: async (): Promise<RestartResult> => ({
          ok: true,
          restarting: true,
          mode: "exec",
          executable: "/usr/local/bin/opslet",
          active_tasks: 0,
          active_xfers: 0,
          forced: false,
        }),
        fetchInfo: async (): Promise<NodeInfo> => {
          fetchAttempt += 1;
          if (fetchAttempt === 1) {
            throw new Error("still restarting");
          }
          return makeInfo("restarted-host", "2.0.0");
        },
        disconnect: () => {},
      } as unknown as NodeConnection;
      connections.set(n1.id, httpRestartConn);
      rt1.status = "connected";
      rt1.error = "old-error";

      activeTimers.clear();
      clearedTimers.length = 0;
      const restartRes = await restartNode(n1.id, { force: true });
      assert.equal(restartRes.restarting, true);
      assert.equal(activeTimers.size, 1);
      const [hPoll1, poll1] = [...activeTimers.entries()][0]!;
      assert.equal(poll1.delay, 1500);

      // First poll fails -> schedules retry timer
      activeTimers.delete(hPoll1);
      poll1.fn();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(fetchAttempt, 1);
      assert.equal(activeTimers.size, 1);

      // Second poll succeeds -> updates rt.info, clears rt.error, and stops polling
      const [hPoll2, poll2] = [...activeTimers.entries()][0]!;
      activeTimers.delete(hPoll2);
      poll2.fn();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(fetchAttempt, 2);
      assert.equal(rt1.info?.version, "2.0.0");
      assert.equal(rt1.error, undefined);
      assert.equal(activeTimers.size, 0);

      // Trigger another restart and verify disconnectNode cancels the pending poll timer cleanly
      await restartNode(n1.id);
      assert.equal(activeTimers.size, 1);
      const [hCancel] = [...activeTimers.keys()];
      disconnectNode(n1.id);
      assert.equal(activeTimers.size, 0);
      assert.ok(clearedTimers.includes(hCancel!));
    } finally {
      NodeConnection.prototype.connect = origConnect;
      resolveTokenPrompt(null);
      for (const id of createdIds) {
        disconnectNode(id);
        connectingPromises.delete(id);
        connections.delete(id);
        removeNode(id);
      }
      selectedNodeId.value = prevSelectedId;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  console.log(`All ${passed} unit tests passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
