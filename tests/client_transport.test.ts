// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { test } from "node:test";
import assert from "node:assert/strict";
import { SignedHttpClient } from "../src/client/httpClient.ts";
import { BrowserStreamMux } from "../src/client/streamMux.ts";
import { MemoryBlobSink, type FileSink } from "../src/client/fileSink.ts";
import { WsFileReceiver, WsFileSender } from "../src/client/wsFileXfer.ts";
import {
  NodeConnection,
  PWD_MARKER,
  PwdStreamFilter,
  RemoteExecHandle,
} from "../src/client/nodeConnection.ts";
import {
  ErrorCode,
  FLAG_EOF,
  FLAG_ERR,
  MAX_FRAME_PAYLOAD,
  OpsletError,
  parseEnvelope,
  StreamKind,
  utf8Encode,
} from "../src/proto/protocol.ts";
import {
  genNonceHex,
  sha256BytesHex,
  signHttpResp,
  wallMs,
} from "../src/proto/sec.ts";

test("RemoteExecHandle cross-frame Chinese UTF-8 + PwdStreamFilter & HTTP ring overflow", async () => {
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

test("parseNodeInfo reload fields and normalizeReloadOptions validation", async () => {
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

test("NodeConnection.restart RPC contract and default >=30s timeout", async () => {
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

test("NodeConnection disconnect() synchronously clears connectingPromise for immediate reconnect", async () => {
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

test("NodeConnection auto-reconnect advances connectEpoch and ignores stale heartbeat/recoverSession failures", async () => {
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

test("NodeConnection external connect() during in-flight auto-reconnect joins connectingPromise", async () => {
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

test("NodeConnection auto mode stream putFile/getFile fast-fail without spinning after HTTP fallback", async () => {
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

test("RemoteExecHandle wait timeout preservation, post-exit disconnect, and serialized writeStdin", async () => {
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

test("SignedHttpClient abortInFlight gaps, non-seekable ranged download, and putSegXhr sync throw cleanup", async () => {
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

test("BrowserStreamMux: closed streams drop late frames/events with bounded FIFO and reuse/failAll reset", async () => {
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

test("BrowserStreamMux: flushEarly stops immediately when stream closes mid-flush without re-queuing", async () => {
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

test("BrowserStreamMux: early frame/event overflow warns once and fails stream explicitly on flushEarly", async () => {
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

test("BrowserStreamMux: failAll isolates throwing callbacks and leaves no stale tombstones", async () => {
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

test("NodeConnection.rpc() signal abort, listener cleanup, late reply isolation, and custom timeoutMs", async () => {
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

test("putFileStream & getFileStream forward timeoutMs and signal to init RPC", async () => {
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

test("WsFileReceiver.onChunk() rejects post-EOF chunks (post-write, empty, and same-tick queued)", async () => {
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
