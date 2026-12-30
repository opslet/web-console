// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { t } from "../i18n/index.ts";
import {
  decodeFrameOne,
  encodeFrame,
  ErrorCode,
  type FrameInput,
  makeEventEnvelope,
  makeReqEnvelope,
  OpsletError,
  parseEnvelope,
  serializeEnvelope,
  utf8Decode,
  utf8Encode,
} from "../proto/protocol.ts";
import {
  HANDSHAKE_TIMEOUT_MS,
  peekRecord,
  RecType,
  SEC_MAGIC_0,
  SEC_MAGIC_1,
  SEC_OVERHEAD,
  SecSession,
} from "../proto/sec.ts";
import { RemoteExecHandle } from "./execHandle.ts";
import { SignedHttpClient } from "./httpClient.ts";
import { MqttChannel } from "./mqttChannel.ts";
import {
  getFileStream,
  putFileStream,
  type StreamFileTransferContext,
} from "./streamFileTransfer.ts";
import { BrowserStreamMux } from "./streamMux.ts";
import {
  type ActiveTransport,
  buildHttpBase,
  buildWsUrl,
  type ConfirmReloadResult,
  type ConnectionStatus,
  type ExecRunOptions,
  type GetFileOptions,
  type GetFileResult,
  type MqttConnectionOptions,
  type NodeConnectionCallbacks,
  type NodeInfo,
  normalizeReloadOptions,
  parseNodeInfo,
  type PingResult,
  type PutFileOptions,
  type PutFileResult,
  type ReloadOptions,
  type ReloadResult,
  type RestartOptions,
  type RestartResult,
  requirePositiveStreamId,
  type TransportPreference,
} from "./types.ts";

export {
  type ActiveTransport,
  buildHttpBase,
  buildWsUrl,
  type ConfirmReloadResult,
  type ConnectionStatus,
  type ExecResult,
  type ExecRunOptions,
  type FileProgressEvent,
  type FileTransferPhase,
  type GetFileOptions,
  type GetFileResult,
  type ReloadOptions,
  type ReloadResult,
  type RestartMode,
  type RestartOptions,
  type RestartResult,
  MAX_BROWSER_DOWNLOAD_BYTES,
  type MqttConnectionOptions,
  type NodeConnectionCallbacks,
  type NodeInfo,
  type NodeLimits,
  type PingResult,
  type PutFileOptions,
  type PutFileResult,
  type TransportPreference,
} from "./types.ts";
export {
  extractRemoteFileName,
  getRemoteParentDir,
  isExplicitRemoteDirPath,
  joinRemotePath,
  type LocalEnvCommand,
  normalizeRemotePath,
  parseLocalEnvCommand,
  parseOctalMode,
  PWD_MARKER,
  PwdStreamFilter,
  wrapScriptWithPwdTrap,
} from "./shellUtils.ts";
export { RemoteExecHandle } from "./execHandle.ts";
export {
  type FileSink,
  FileSystemSink,
  MemoryBlobSink,
  pickFileSystemSink,
  type SavePickerOutcome,
  supportsFileSystemAccess,
} from "./fileSink.ts";

/* =========================================================================
 * Single-Node Connection Manager
 * ========================================================================= */

const HEARTBEAT_MAX_FAILURES = 2;

export class NodeConnection {
  readonly endpoint: string;
  readonly token: string;
  readonly preferTransport: TransportPreference;
  readonly timeoutMs: number;
  readonly encrypt: boolean;
  private readonly callbacks: NodeConnectionCallbacks;
  private readonly mqttOptions?: MqttConnectionOptions;

  private _status: ConnectionStatus = "disconnected";
  private _activeTransport?: ActiveTransport;
  private _info?: NodeInfo;
  private httpBase = "";
  private ws?: WebSocket;
  private wsSec?: SecSession;
  private cancelConnectingWs?: () => void;
  private connectingPromise?: Promise<NodeInfo>;
  private connectEpoch = 0;
  private reconnectGen = 0;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatFailures = 0;
  private heartbeatInFlight = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private manualClose = false;

  private readonly mux = new BrowserStreamMux();
  private readonly httpClient: SignedHttpClient;
  private readonly mqtt: MqttChannel;
  private readonly activeHttpTasks = new Set<RemoteExecHandle>();
  private activeFileTransfers = 0;

  constructor(
    endpoint: string,
    token: string,
    preferTransport: TransportPreference = "auto",
    callbacks: NodeConnectionCallbacks = {},
    timeoutMs = 15000,
    mqttOptions?: MqttConnectionOptions,
    encrypt = false,
  ) {
    if (!token) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, "authentication token is required");
    }
    this.endpoint = endpoint;
    this.token = token;
    this.preferTransport = preferTransport;
    this.callbacks = callbacks;
    this.timeoutMs = timeoutMs;
    this.mqttOptions = mqttOptions;
    this.encrypt = Boolean(encrypt);
    this.httpClient = new SignedHttpClient(token, timeoutMs, () => this.httpBase, this.encrypt);
    this.mqtt = new MqttChannel({
      endpoint: this.endpoint,
      token: this.token,
      timeoutMs: this.timeoutMs,
      encrypt: this.encrypt,
      mqttOptions: this.mqttOptions,
      getConnectEpoch: () => this.connectEpoch,
      isConnectStale: (epoch) => this.isConnectStale(epoch),
      isManualClose: () => this.manualClose,
      isActiveMqtt: () => this._activeTransport === "mqtt",
      onActivity: () => {
        this.heartbeatFailures = 0;
      },
      onEnvelope: (env) => this.mux.handleEnvelope(env),
      onFrame: (frame) => this.mux.dispatchFrame(frame),
      onResetPending: (reason) => this.failAllPending(reason),
      rpc: (op, data) => this.rpc(op, data),
      onRecoveredInfo: (info) => {
        this._info = info;
        this.reconnectAttempts = 0;
        this.heartbeatFailures = 0;
        this.callbacks.onInfoUpdate?.(info);
        this.setStatus("connected");
      },
      onTransportFailed: (reason, isAuthErr) => {
        this.cleanupSocketOnly();
        this.stopHeartbeat();
        this._activeTransport = undefined;
        this.failAllPending(
          reason,
          isAuthErr ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR,
        );
        if (isAuthErr) {
          if (!this.manualClose) {
            this.setStatus("error", reason);
          }
        } else if (!this.manualClose && this._status === "connected") {
          this.scheduleReconnect(reason);
        }
      },
      onClosed: (reason) => {
        this.stopHeartbeat();
        const detail = this.manualClose ? "disconnected" : reason || "MQTT connection closed";
        this.failAllPending(detail);
        if (!this.manualClose && this._status === "connected") {
          this.scheduleReconnect(detail);
        }
      },
    });
  }

  get status(): ConnectionStatus {
    return this._status;
  }

  get activeTransport(): ActiveTransport | undefined {
    return this._activeTransport;
  }

  get info(): NodeInfo | undefined {
    return this._info;
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this._status = status;
    this.callbacks.onStatusChange?.(status, detail);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.heartbeatFailures = 0;
    this.heartbeatInFlight = false;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.manualClose) return;
    this.clearReconnectTimer();
    this.connectEpoch += 1;
    const maxAttempts = 8;
    if (this.reconnectAttempts >= maxAttempts) {
      this._activeTransport = undefined;
      this.setStatus("disconnected", t("conn.reconnectLimit", { reason }));
      return;
    }
    this.reconnectAttempts += 1;
    const attempt = this.reconnectAttempts;
    const baseDelay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    const delayMs = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
    const secText = (delayMs / 1000).toFixed(1).replace(/\.0$/, "");
    this._activeTransport = undefined;
    this.setStatus(
      "connecting",
      t("conn.reconnecting", { reason, sec: secText, attempt, max: maxAttempts }),
    );

    const gen = this.reconnectGen;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.manualClose || gen !== this.reconnectGen || this.connectingPromise) return;
      const p = this.connectInternal(true).finally(() => {
        if (this.connectingPromise === p) {
          this.connectingPromise = undefined;
        }
      });
      this.connectingPromise = p;
      void p.catch((err) => {
        if (this.manualClose || gen !== this.reconnectGen) return;
        if (err instanceof OpsletError && err.code === ErrorCode.UNAUTHORIZED) {
          this.reconnectAttempts = 0;
          return;
        }
        const msg = err instanceof Error && err.message ? err.message : String(err);
        this.scheduleReconnect(msg);
      });
    }, delayMs);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const epoch = this.connectEpoch;
    this.heartbeatTimer = setInterval(() => {
      if (this._status !== "connected" || this.heartbeatInFlight) return;
      // Suppress heartbeat probes while large file transfers are active to avoid
      // false disconnects when the link or broker is saturated by data frames.
      if (
        this.activeFileTransfers > 0 ||
        this.mux.streamSenders.size > 0 ||
        this.mux.streamReceivers.size > 0
      ) {
        this.heartbeatFailures = 0;
        return;
      }
      this.heartbeatInFlight = true;
      void this.ping()
        .catch((err) => {
          if (epoch !== this.connectEpoch || this._status !== "connected") return;
          const isAuthErr = err instanceof OpsletError && err.code === ErrorCode.UNAUTHORIZED;
          if (
            !isAuthErr &&
            (this.activeFileTransfers > 0 ||
              this.mux.streamSenders.size > 0 ||
              this.mux.streamReceivers.size > 0)
          ) {
            this.heartbeatFailures = 0;
            return;
          }
          this.heartbeatFailures += 1;
          if (!isAuthErr && this.heartbeatFailures < HEARTBEAT_MAX_FAILURES) return;
          const detail =
            err instanceof Error && err.message
              ? `heartbeat ping failed: ${err.message}`
              : "heartbeat ping failed";
          this.stopHeartbeat();
          if (this._activeTransport === "ws" || this._activeTransport === "mqtt") {
            this.cleanupSocketOnly();
            this.failAllPending(detail, isAuthErr ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR);
            this._activeTransport = undefined;
            if (isAuthErr) {
              this.setStatus("error", detail);
            } else {
              this.scheduleReconnect(detail);
            }
          } else if (this._activeTransport === "http") {
            this.abortInFlightHttp();
            this.failAllPending(detail, isAuthErr ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR);
            this._activeTransport = undefined;
            this.setStatus("error", detail);
          }
        })
        .finally(() => {
          if (epoch === this.connectEpoch) {
            this.heartbeatInFlight = false;
          }
        });
    }, 25000);
  }

  private isConnectStale(epoch: number): boolean {
    return this.manualClose || epoch !== this.connectEpoch;
  }

  async connect(): Promise<NodeInfo> {
    if (this._status === "connected" && this._info) {
      return this._info;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }
    this.reconnectGen += 1;
    this.reconnectAttempts = 0;
    const p = this.connectInternal(false).finally(() => {
      if (this.connectingPromise === p) {
        this.connectingPromise = undefined;
      }
    });
    this.connectingPromise = p;
    return p;
  }

  private async connectInternal(isAutoReconnect: boolean): Promise<NodeInfo> {
    const epoch = ++this.connectEpoch;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.cleanupSocketOnly();
    this.abortInFlightHttp();
    this._activeTransport = undefined;
    this.failAllPending("connection reset");
    this.manualClose = false;
    if (!isAutoReconnect) {
      this.setStatus("connecting");
    }
    this.httpBase = this.preferTransport === "mqtt" ? "" : buildHttpBase(this.endpoint);

    if (this.preferTransport === "mqtt") {
      try {
        await this.mqtt.open(epoch);
        if (this.isConnectStale(epoch)) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
        }
        this._activeTransport = "mqtt";
        const rawInfo = await this.rpc("sys.info", {});
        if (this.isConnectStale(epoch)) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
        }
        const info = parseNodeInfo(rawInfo);
        if (info.node_id !== this.mqtt.nodeId) {
          throw new OpsletError(
            ErrorCode.INTERNAL_ERROR,
            `node_id mismatch: expected ${this.mqtt.nodeId}, got ${info.node_id}`,
            "sys.info",
          );
        }
        this._info = info;
        this.reconnectAttempts = 0;
        this.callbacks.onInfoUpdate?.(info);
        this.setStatus("connected");
        this.startHeartbeat();
        return info;
      } catch (err) {
        if (this.isConnectStale(epoch)) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        this.cleanupSocketOnly();
        this.clearReconnectTimer();
        this._activeTransport = undefined;
        const finalErr = err instanceof Error ? err : new Error(String(err));
        const isAuthErr = finalErr instanceof OpsletError && finalErr.code === ErrorCode.UNAUTHORIZED;
        if (!isAutoReconnect || isAuthErr) {
          this.setStatus("error", finalErr.message);
        }
        throw finalErr;
      }
    }

    const tryWsFirst = this.preferTransport !== "http";

    let wsErr: Error | undefined;

    if (tryWsFirst) {
      try {
        await this.openWebSocket(epoch);
        if (this.isConnectStale(epoch)) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
        }
        this._activeTransport = "ws";
        const rawInfo = await this.rpc("sys.info", {});
        if (this.isConnectStale(epoch)) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
        }
        this._info = parseNodeInfo(rawInfo);
        this.reconnectAttempts = 0;
        this.callbacks.onInfoUpdate?.(this._info);
        this.setStatus("connected");
        this.startHeartbeat();
        return this._info;
      } catch (err) {
        if (this.isConnectStale(epoch)) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        wsErr = err instanceof Error ? err : new Error(String(err));
        this.cleanupSocketOnly();
        this.clearReconnectTimer();
        this._activeTransport = undefined;
        if (err instanceof OpsletError && err.code === ErrorCode.UNAUTHORIZED) {
          this.setStatus("error", err.message);
          throw err;
        }
      }
    }

    // Either preferTransport === "http", or WS handshake failed (auto fallback)
    if (this.preferTransport === "http" || this.preferTransport === "auto") {
      try {
        this._activeTransport = "http";
        const rawInfo = await this.rpc("sys.info", {});
        if (this.isConnectStale(epoch)) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
        }
        this._info = parseNodeInfo(rawInfo);
        this.reconnectAttempts = 0;
        this.callbacks.onInfoUpdate?.(this._info);
        this.setStatus("connected");
        this.startHeartbeat();
        return this._info;
      } catch (httpErr) {
        if (this.isConnectStale(epoch)) {
          throw httpErr instanceof Error ? httpErr : new Error(String(httpErr));
        }
        this._activeTransport = undefined;
        const finalErr =
          httpErr instanceof OpsletError && httpErr.code === ErrorCode.UNAUTHORIZED
            ? httpErr
            : httpErr instanceof Error
              ? httpErr
              : new Error(String(httpErr));
        const isAuthErr =
          finalErr instanceof OpsletError && finalErr.code === ErrorCode.UNAUTHORIZED;
        if (!isAutoReconnect || isAuthErr) {
          this.setStatus("error", finalErr.message);
        }
        throw finalErr;
      }
    }

    if (this.isConnectStale(epoch)) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
    }

    const finalErr = wsErr ?? new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket connect failed");
    const isAuthErr = finalErr instanceof OpsletError && finalErr.code === ErrorCode.UNAUTHORIZED;
    if (!isAutoReconnect || isAuthErr) {
      this.setStatus("error", finalErr.message);
    }
    throw finalErr;
  }

  private openWebSocket(epoch: number): Promise<void> {
    const wsUrl = buildWsUrl(this.endpoint);
    const handshakeTimeout = Math.min(this.timeoutMs, 8000);

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const sock = new WebSocket(wsUrl);
      sock.binaryType = "arraybuffer";

      const closeQuietly = () => {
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

      let timer = setTimeout(() => {
        failHandshake(new OpsletError(ErrorCode.TIMEOUT, "WebSocket handshake timed out"));
      }, handshakeTimeout);

      const failHandshake = (err: OpsletError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearConnecting();
        closeQuietly();
        reject(err);
      };

      const cancelHandshake = () => {
        failHandshake(new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled"));
      };

      const clearConnecting = () => {
        if (this.cancelConnectingWs === cancelHandshake) {
          this.cancelConnectingWs = undefined;
        }
      };

      this.cancelConnectingWs = cancelHandshake;

      const finishAuth = (sec: SecSession) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearConnecting();
        if (this.isConnectStale(epoch)) {
          closeQuietly();
          reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled"));
          return;
        }
        this.ws = sock;
        this.wsSec = sec;
        this.attachWsHandlers(sock);
        resolve();
      };

      sock.onopen = () => {
        if (settled) return;
        if (this.isConnectStale(epoch)) {
          failHandshake(new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled"));
          return;
        }
        const sec = new SecSession({ encrypt: this.encrypt });
        let initPkt: Uint8Array;
        try {
          initPkt = sec.buildInit(this.token, "ws-dir:c2a", "");
        } catch (err) {
          const detail = err instanceof Error && err.message ? err.message : String(err);
          failHandshake(
            new OpsletError(ErrorCode.INTERNAL_ERROR, `WebSocket auth init failed: ${detail}`),
          );
          return;
        }

        clearTimeout(timer);
        timer = setTimeout(() => {
          failHandshake(
            new OpsletError(ErrorCode.TIMEOUT, "WebSocket auth handshake timed out"),
          );
        }, Math.min(this.timeoutMs, HANDSHAKE_TIMEOUT_MS));
        const handleRespBytes = (bytes: Uint8Array) => {
          if (settled) return;
          if (
            bytes.byteLength >= SEC_OVERHEAD &&
            bytes[0] === SEC_MAGIC_0 &&
            bytes[1] === SEC_MAGIC_1 &&
            bytes[2] !== sec.expectedVerAlg
          ) {
            failHandshake(new OpsletError(ErrorCode.UNAUTHORIZED, "encryption mode mismatch"));
            return;
          }
          if (!sec.handleResp(this.token, "ws-dir:a2c", "ws-dir", bytes)) {
            failHandshake(
              new OpsletError(
                ErrorCode.UNAUTHORIZED,
                "unauthorized (check token and encrypt mode)",
              ),
            );
            return;
          }
          finishAuth(sec);
        };
        sock.onmessage = (ev: MessageEvent) => {
          if (settled) return;
          if (ev.data instanceof ArrayBuffer) {
            handleRespBytes(new Uint8Array(ev.data));
          } else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
            void ev.data
              .arrayBuffer()
              .then((ab) => handleRespBytes(new Uint8Array(ab)))
              .catch(() =>
                failHandshake(new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket blob read failed")),
              );
          } else {
            failHandshake(new OpsletError(ErrorCode.UNAUTHORIZED, "WS auth requires binary frames"));
          }
        };
        try {
          sock.send(initPkt);
        } catch {
          failHandshake(new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket auth send failed"));
        }
      };

      sock.onerror = () => {
        if (settled) return;
        failHandshake(new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket handshake failed"));
      };

      sock.onclose = (ev) => {
        if (settled) return;
        const isAuthFail = ev.code === 4401;
        failHandshake(
          new OpsletError(
            isAuthFail ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR,
            isAuthFail
              ? "unauthorized (check token and encrypt mode)"
              : `WebSocket closed during handshake (code=${ev.code})`,
          ),
        );
      };
    });
  }

  private attachWsHandlers(sock: WebSocket): void {
    let rxChain: Promise<void> = Promise.resolve();
    let pendingBlobs = 0;

    const closeAuthFailure = (reason: string) => {
      if (this.ws !== sock) return;
      this.ws = undefined;
      this.wsSec?.reset();
      this.wsSec = undefined;
      this.stopHeartbeat();
      try {
        sock.close(4401, reason);
      } catch {
        // ignore
      }
      this.failAllPending(reason, ErrorCode.UNAUTHORIZED);
      if (!this.manualClose) {
        this._activeTransport = undefined;
        this.setStatus("error", reason);
      }
    };

    const handleAuthedBytes = (bytes: Uint8Array) => {
      if (this.ws !== sock || !this.wsSec) return;
      if (
        bytes.byteLength >= SEC_OVERHEAD &&
        bytes[0] === SEC_MAGIC_0 &&
        bytes[1] === SEC_MAGIC_1 &&
        bytes[2] !== this.wsSec.expectedVerAlg
      ) {
        closeAuthFailure("encryption mode mismatch");
        return;
      }
      const rec = peekRecord(bytes);
      if (rec && rec.flags === RecType.AUTH_RESP && this.wsSec.isHandshakeInFlight) {
        if (!this.wsSec.handleResp(this.token, "ws-dir:a2c", "ws-dir", bytes)) {
          closeAuthFailure("rekey failed");
          return;
        }
        this.heartbeatFailures = 0;
        // Promote responder's pending rekey slot immediately with a seq=1 frame
        try {
          const pingEnv = makeReqEnvelope("sys.ping", {});
          const { pkt } = this.wsSec.wrapData(
            RecType.DATA_CTRL,
            "ws-dir:c2a",
            utf8Encode(serializeEnvelope(pingEnv)),
          );
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(pkt);
          }
        } catch {
          // best-effort promotion ping
        }
        return;
      }
      const unwrapped = this.wsSec.unwrapData("ws-dir:a2c", bytes);
      if (!unwrapped.ok) {
        return;
      }
      this.heartbeatFailures = 0;
      if (unwrapped.flags === RecType.DATA_CTRL) {
        try {
          const env = parseEnvelope(utf8Decode(unwrapped.payload));
          this.mux.handleEnvelope(env);
        } catch {
          // ignore malformed JSON envelope
        }
      } else if (unwrapped.flags === RecType.DATA_FRAME) {
        try {
          const frame = decodeFrameOne(unwrapped.payload);
          this.mux.dispatchFrame(frame);
        } catch {
          // ignore malformed binary frame
        }
      }
    };

    const dispatchDecoded = (data: string | ArrayBuffer) => {
      if (this.ws !== sock || !this.wsSec) return;
      if (data instanceof ArrayBuffer) {
        handleAuthedBytes(new Uint8Array(data));
      } else {
        closeAuthFailure("binary required");
      }
    };

    sock.onmessage = (ev: MessageEvent) => {
      if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
        const blob = ev.data;
        pendingBlobs += 1;
        rxChain = rxChain
          .then(() => blob.arrayBuffer())
          .then((ab) => dispatchDecoded(ab))
          .catch(() => {})
          .finally(() => {
            pendingBlobs -= 1;
          });
        return;
      }
      const payload = ev.data as string | ArrayBuffer;
      if (pendingBlobs > 0) {
        rxChain = rxChain
          .then(() => dispatchDecoded(payload))
          .catch(() => {});
      } else {
        dispatchDecoded(payload);
      }
    };

    sock.onclose = (ev: CloseEvent) => {
      if (this.ws !== sock) return;
      this.ws = undefined;
      this.wsSec?.reset();
      this.wsSec = undefined;
      this.stopHeartbeat();
      const reason = this.manualClose
        ? "disconnected"
        : ev.code === 4401
          ? "unauthorized (check token and encrypt mode)"
          : `WebSocket closed (code=${ev.code})`;
      this.failAllPending(
        reason,
        !this.manualClose && ev.code === 4401 ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR,
      );
      if (!this.manualClose) {
        if (ev.code === 4401) {
          this._activeTransport = undefined;
          this.setStatus("error", reason);
        } else if (this._status === "connected") {
          this.scheduleReconnect(reason);
        }
      }
    };

    sock.onerror = () => {
      // onclose will follow and clean up pending state
    };
  }

  private cleanupSocketOnly(): void {
    this.wsSec?.reset();
    this.wsSec = undefined;
    this.mqtt.cleanup();
    if (this.cancelConnectingWs) {
      const cancel = this.cancelConnectingWs;
      this.cancelConnectingWs = undefined;
      cancel();
    }
    if (this.ws) {
      const s = this.ws;
      this.ws = undefined;
      s.onopen = null;
      s.onmessage = null;
      s.onerror = null;
      s.onclose = null;
      try {
        s.close();
      } catch {
        // ignore
      }
    }
  }

  private abortInFlightHttp(): void {
    this.httpClient.abortInFlight();
  }

  disconnect(): void {
    this.manualClose = true;
    this.reconnectGen += 1;
    this.connectEpoch += 1;
    this.connectingPromise = undefined;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.cleanupSocketOnly();
    this.abortInFlightHttp();
    this.httpBase = "";
    this.failAllPending("disconnected by user");
    this._activeTransport = undefined;
    this.setStatus("disconnected");
  }

  private failAllPending(reason: string, code: number = ErrorCode.INTERNAL_ERROR): void {
    this.mux.failAll(reason, code);
    for (const task of [...this.activeHttpTasks]) {
      task.onDisconnect(reason);
    }
    this.activeHttpTasks.clear();
  }

  private isStreamReady(): boolean {
    if (this._activeTransport === "mqtt") {
      return this.mqtt.isReady;
    }
    return Boolean(this.ws && this.wsSec && this.ws.readyState === WebSocket.OPEN);
  }

  private sendCtrlText(text: string): void {
    if (this._activeTransport === "mqtt") {
      this.mqtt.sendCtrl(text);
      return;
    }
    if (!this.ws || !this.wsSec || this.ws.readyState !== WebSocket.OPEN) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket is not open");
    }
    const { pkt, needRekey } = this.wsSec.wrapData(
      RecType.DATA_CTRL,
      "ws-dir:c2a",
      utf8Encode(text),
    );
    this.ws.send(pkt);
    if (needRekey && !this.wsSec.isHandshakeInFlight && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(this.wsSec.buildInit(this.token, "ws-dir:c2a", ""));
      } catch {
        this.wsSec.cancelHandshake();
      }
    }
  }

  private sendStreamFrame(frame: FrameInput): void {
    if (this._activeTransport === "mqtt") {
      this.mqtt.sendFrame(frame);
      return;
    }
    if (!this.ws || !this.wsSec || this.ws.readyState !== WebSocket.OPEN) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "WebSocket is not open");
    }
    const { pkt, needRekey } = this.wsSec.wrapData(
      RecType.DATA_FRAME,
      "ws-dir:c2a",
      encodeFrame(frame),
    );
    this.ws.send(pkt);
    if (
      needRekey &&
      !this.wsSec.isHandshakeInFlight &&
      this.ws.readyState === WebSocket.OPEN
    ) {
      try {
        this.ws.send(this.wsSec.buildInit(this.token, "ws-dir:c2a", ""));
      } catch {
        this.wsSec.cancelHandshake();
      }
    }
  }

  private sendControlEvent(op: string, data: Record<string, unknown>): void {
    const env = makeEventEnvelope(op, data);
    this.sendCtrlText(serializeEnvelope(env));
  }

  async rpc(
    op: string,
    data: Record<string, unknown> = {},
    opts: {
      timeoutMs?: number;
      onReply?: (data: Record<string, unknown>) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<Record<string, unknown>> {
    if (opts.signal?.aborted) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, `RPC '${op}' cancelled`, op);
    }
    const effTimeout =
      opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : this.timeoutMs;
    if (this._activeTransport === "http") {
      return this.httpClient.httpRpc(op, data, effTimeout, opts.onReply, opts.signal);
    }
    if (this._activeTransport !== "ws" && this._activeTransport !== "mqtt") {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "node is not connected");
    }

    const env = makeReqEnvelope(op, data);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = (d: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(d);
      };
      const finishReject = (e: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      };
      const onAbort = () => {
        this.mux.pendingRpcs.delete(env.id);
        finishReject(new OpsletError(ErrorCode.INTERNAL_ERROR, `RPC '${op}' cancelled`, op));
      };
      const timer = setTimeout(() => {
        this.mux.pendingRpcs.delete(env.id);
        finishReject(new OpsletError(ErrorCode.TIMEOUT, `RPC '${op}' timed out`, op));
      }, effTimeout);

      opts.signal?.addEventListener("abort", onAbort, { once: true });

      this.mux.pendingRpcs.set(env.id, {
        resolve: finishResolve,
        reject: finishReject,
        onReply: opts.onReply,
      });

      try {
        this.sendCtrlText(serializeEnvelope(env));
      } catch (err) {
        this.mux.pendingRpcs.delete(env.id);
        finishReject(err);
      }
    });
  }

  async fetchInfo(): Promise<NodeInfo> {
    const raw = await this.rpc("sys.info", {});
    this._info = parseNodeInfo(raw);
    this.callbacks.onInfoUpdate?.(this._info);
    return this._info;
  }

  async ping(): Promise<PingResult> {
    const epoch = this.connectEpoch;
    const t0 = Date.now();
    const raw = await this.rpc("sys.ping", {}, { timeoutMs: 8000 });
    if (epoch === this.connectEpoch) {
      this.heartbeatFailures = 0;
    }
    const rttMs = Math.max(0, Date.now() - t0);
    const uptime_sec = typeof raw.uptime_sec === "number" ? raw.uptime_sec : 0;
    const active_tasks = typeof raw.active_tasks === "number" ? raw.active_tasks : 0;
    const active_xfers = typeof raw.active_xfers === "number" ? raw.active_xfers : 0;
    if (this._info) {
      this._info = {
        ...this._info,
        uptime_sec,
        active_tasks,
        active_xfers,
      };
    }
    this.callbacks.onRttUpdate?.(rttMs, active_tasks, active_xfers, uptime_sec);
    return { uptime_sec, active_tasks, active_xfers, rttMs };
  }

  async reload(options: ReloadOptions = {}): Promise<ReloadResult> {
    const norm = normalizeReloadOptions(options);
    const data = await this.rpc(
      "sys.reload",
      { force: norm.force, confirm_timeout_sec: norm.confirm_timeout_sec },
      norm.timeoutMs !== undefined ? { timeoutMs: norm.timeoutMs } : {},
    );
    const result: ReloadResult = {
      ok: Boolean(data.ok),
      reloading: Boolean(data.reloading),
      config_path: typeof data.config_path === "string" ? data.config_path : "",
      confirm_timeout_sec:
        typeof data.confirm_timeout_sec === "number"
          ? data.confirm_timeout_sec
          : norm.confirm_timeout_sec,
      forced: Boolean(data.forced),
      active_tasks: typeof data.active_tasks === "number" ? data.active_tasks : 0,
      active_xfers: typeof data.active_xfers === "number" ? data.active_xfers : 0,
    };
    if (result.confirm_timeout_sec > 0) {
      // Disconnect cleanly and pause auto-reconnect/heartbeat so credential/encrypt changes don't spam 401s
      this.disconnect();
    }
    return result;
  }

  async confirmReload(): Promise<ConfirmReloadResult> {
    const data = await this.rpc("sys.reload.confirm", {});
    const res: ConfirmReloadResult = {
      ok: Boolean(data.ok),
      confirmed: Boolean(data.confirmed),
      reload_count: typeof data.reload_count === "number" ? data.reload_count : 0,
    };
    if (res.confirmed) {
      if (this._info) {
        this._info = {
          ...this._info,
          reload_count: res.reload_count,
          last_reload_status: "ok",
          reload_pending_confirm: false,
          reload_rollback_in_sec: 0,
        };
        this.callbacks.onInfoUpdate?.(this._info);
      }
    } else {
      try {
        await this.fetchInfo();
      } catch {
        if (this._info) {
          this._info = {
            ...this._info,
            reload_count: res.reload_count,
            reload_pending_confirm: false,
            reload_rollback_in_sec: 0,
          };
          this.callbacks.onInfoUpdate?.(this._info);
        }
      }
    }
    return res;
  }

  async restart(options: RestartOptions = {}): Promise<RestartResult> {
    const force = Boolean(options.force ?? false);
    const timeoutMs = options.timeoutMs ?? Math.max(this.timeoutMs, 30000);
    const data = await this.rpc("sys.restart", { force }, { timeoutMs });
    return {
      ok: Boolean(data.ok),
      restarting: Boolean(data.restarting),
      mode: typeof data.mode === "string" ? data.mode : "",
      executable: typeof data.executable === "string" ? data.executable : "",
      forced: Boolean(data.forced),
      active_tasks: typeof data.active_tasks === "number" ? data.active_tasks : 0,
      active_xfers: typeof data.active_xfers === "number" ? data.active_xfers : 0,
    };
  }

  async spawnExec(opts: ExecRunOptions): Promise<RemoteExecHandle> {
    if (!opts.cmd && !opts.script) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, "cmd or script is required", "exec.run");
    }
    if (this._status !== "connected") {
      await this.connect();
    }

    const payload: Record<string, unknown> = {
      stream: true,
      stdin_eof: opts.stdinEof ?? true,
    };
    if (opts.cmd !== undefined) payload.cmd = opts.cmd;
    if (opts.script !== undefined) payload.script = opts.script;
    if (opts.shell !== undefined) payload.shell = opts.shell;
    if (opts.cwd !== undefined) payload.cwd = opts.cwd;
    if (opts.env !== undefined && Object.keys(opts.env).length > 0) payload.env = opts.env;
    if (opts.stdin !== undefined) payload.stdin = opts.stdin;
    if (opts.timeoutMs !== undefined) payload.timeout_ms = opts.timeoutMs;

    if (this._activeTransport === "http") {
      const data = await this.rpc("exec.run", payload);
      const handle = new RemoteExecHandle({
        taskId: String(data.task_id),
        streamId: Number(data.stream_id ?? 0),
        transport: "http",
        rpcFn: (op, d) => this.rpc(op, d),
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
        expectEofFrame: false,
        captureOutput: opts.captureOutput,
        onCleanup: () => {
          this.activeHttpTasks.delete(handle);
        },
      });
      this.activeHttpTasks.add(handle);
      handle.startHttpLogPoller(
        (id, off, lim, sig) => this.httpClient.fetchHttpLog(id, off, lim, sig),
        300,
      );
      return handle;
    }

    let created: RemoteExecHandle | undefined;
    const execTransport: ActiveTransport = this._activeTransport === "mqtt" ? "mqtt" : "ws";
    try {
      await this.rpc("exec.run", payload, {
        onReply: (data) => {
          const sid = requirePositiveStreamId(data.stream_id, "exec.run");
          created = new RemoteExecHandle({
            taskId: String(data.task_id),
            streamId: sid,
            transport: execTransport,
            rpcFn: (op, d) => this.rpc(op, d),
            sendStdinFrameFn: (frame) => this.sendStreamFrame(frame),
            onStdout: opts.onStdout,
            onStderr: opts.onStderr,
            expectEofFrame: true,
            captureOutput: opts.captureOutput,
            onCleanup: () => {
              this.mux.closeStream(sid);
            },
          });
          this.mux.registerTask(sid, created);
          this.mux.flushEarly(sid);
        },
      });
      return created!;
    } catch (err) {
      if (created) {
        this.mux.closeStream(created.streamId);
      }
      throw err;
    }
  }

  private resolveFileTransport(override?: TransportPreference): ActiveTransport {
    const pref = override ?? this.preferTransport;
    if (this._activeTransport === "mqtt" || this.preferTransport === "mqtt") {
      if (pref === "http") {
        throw new OpsletError(
          ErrorCode.NOT_SUPPORTED,
          "MQTT file transfer uses the FILE_CHUNK frame channel and does not support HTTP",
        );
      }
      return "ws";
    }
    if (pref === "mqtt") {
      throw new OpsletError(
        ErrorCode.NOT_SUPPORTED,
        "MQTT file transfer requires an MQTT node connection",
      );
    }
    if (pref === "http") return "http";
    if (pref === "ws") {
      if (this._activeTransport !== "ws") {
        throw new OpsletError(
          ErrorCode.NOT_SUPPORTED,
          "WS file transfer requires an active WebSocket connection",
        );
      }
      return "ws";
    }
    // auto: follow active transport (only route WS sessions to HTTP when explicitly overridden)
    if (this._activeTransport === "ws") {
      return "ws";
    }
    if (this._activeTransport === "http") {
      return "http";
    }
    throw new OpsletError(ErrorCode.INTERNAL_ERROR, "node is not connected");
  }

  private async waitForReconnectOrConnect(
    consecutiveFailures: number,
    signal?: AbortSignal,
    maxDelayMs = 30000,
  ): Promise<void> {
    if (signal?.aborted || this.manualClose) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "transfer cancelled by user");
    }
    const throwIfFallenBackToHttp = () => {
      if (this._status === "connected" && this._activeTransport === "http") {
        throw new OpsletError(
          ErrorCode.NOT_SUPPORTED,
          "stream file transfer cannot resume after falling back to HTTP transport",
        );
      }
    };
    throwIfFallenBackToHttp();
    const baseDelay = Math.min(30000, 1000 * (1 << Math.min(Math.max(0, consecutiveFailures - 1), 5)));
    const delayMs = Math.max(50, Math.min(baseDelay, maxDelayMs));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(t);
        reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "transfer cancelled by user"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (signal?.aborted || this.manualClose) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "transfer cancelled by user");
    }
    if (this.mqtt.recoveryPromise) {
      await this.mqtt.recoveryPromise.catch(() => {});
    }
    if (signal?.aborted || this.manualClose) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "transfer cancelled by user");
    }
    if (this.connectingPromise) {
      await this.connectingPromise;
    } else {
      throwIfFallenBackToHttp();
      if (this._status !== "connected" || !this.isStreamReady()) {
        await this.connect();
      }
    }
    throwIfFallenBackToHttp();
    if (this._status !== "connected" || !this.isStreamReady()) {
      throw new OpsletError(
        ErrorCode.INTERNAL_ERROR,
        "stream transport not connected after reconnect",
      );
    }
  }

  private createStreamFileContext(): StreamFileTransferContext {
    return {
      mux: this.mux,
      getActiveTransport: () => this._activeTransport,
      getInfo: () => this._info,
      isManualClose: () => this.manualClose,
      isStreamReady: () => this.isStreamReady(),
      waitForReconnectOrConnect: (failures, signal, maxDelayMs) =>
        this.waitForReconnectOrConnect(failures, signal, maxDelayMs),
      rpc: (op, data, opts) => this.rpc(op, data, opts),
      sendStreamFrame: (frame) => this.sendStreamFrame(frame),
      sendControlEvent: (op, data) => this.sendControlEvent(op, data),
    };
  }

  async putFile(file: Blob, opts: PutFileOptions): Promise<PutFileResult> {
    if (this._status !== "connected") {
      await this.connect();
    }
    const transport = this.resolveFileTransport(opts.transport);
    this.activeFileTransfers += 1;
    try {
      if (transport === "http") {
        return await this.httpClient.putFileHttp(file, opts);
      }
      return await putFileStream(this.createStreamFileContext(), file, opts);
    } finally {
      this.activeFileTransfers = Math.max(0, this.activeFileTransfers - 1);
    }
  }

  async getFile(opts: GetFileOptions): Promise<GetFileResult> {
    if (this._status !== "connected") {
      await this.connect();
    }
    const transport = this.resolveFileTransport(opts.transport);
    this.activeFileTransfers += 1;
    try {
      if (transport === "http") {
        return await this.httpClient.getFileHttp(opts);
      }
      return await getFileStream(this.createStreamFileContext(), opts);
    } finally {
      this.activeFileTransfers = Math.max(0, this.activeFileTransfers - 1);
    }
  }
}
