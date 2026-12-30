// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  decodeFrameOne,
  encodeFrame,
  type Envelope,
  ErrorCode,
  type Frame,
  type FrameInput,
  makeReqEnvelope,
  OpsletError,
  parseEnvelope,
  serializeEnvelope,
  utf8Decode,
  utf8Encode,
} from "../proto/protocol.ts";
import { HANDSHAKE_TIMEOUT_MS, peekRecord, RecType, SecSession } from "../proto/sec.ts";
import {
  buildMqttWsUrl,
  generateCtrlId,
  isValidMqttPrefix,
  isValidNodeId,
  MqttWsClient,
} from "../proto/mqtt.ts";
import { type MqttConnectionOptions, type NodeInfo, parseNodeInfo } from "./types.ts";

export interface MqttChannelHost {
  readonly endpoint: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly encrypt: boolean;
  readonly mqttOptions?: MqttConnectionOptions;
  getConnectEpoch(): number;
  isConnectStale(epoch: number): boolean;
  isManualClose(): boolean;
  isActiveMqtt(): boolean;
  onActivity(): void;
  onEnvelope(env: Envelope): void;
  onFrame(frame: Frame): void;
  onResetPending(reason: string): void;
  rpc(op: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  onRecoveredInfo(info: NodeInfo): void;
  onTransportFailed(reason: string, isAuthErr: boolean): void;
  onClosed(reason: string): void;
}

export class MqttChannel {
  private readonly host: MqttChannelHost;

  private client?: MqttWsClient;
  private sec?: SecSession;
  private _nodeId = "";
  private topicCtrlDown = "";
  private topicCtrlUp = "";
  private topicStreamDown = "";
  private topicStreamUp = "";
  private aadCtrlDown = "";
  private aadCtrlUp = "";
  private aadStreamDown = "";
  private aadStreamUp = "";
  private channelId = "";
  private lastResetMs = 0;
  private _recoveryPromise?: Promise<void>;
  private rekeyInFlight = false;
  private sendChain: Promise<void> = Promise.resolve();
  private authWaiter?: { resolve: () => void; reject: (err: Error) => void };

  constructor(host: MqttChannelHost) {
    this.host = host;
  }

  get nodeId(): string {
    return this._nodeId;
  }

  get isReady(): boolean {
    return Boolean(this.client?.isConnected && this.sec?.isReady);
  }

  get recoveryPromise(): Promise<void> | undefined {
    return this._recoveryPromise;
  }

  cleanup(): void {
    if (this.authWaiter) {
      const waiter = this.authWaiter;
      this.authWaiter = undefined;
      waiter.reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT connection closed"));
    }
    this._recoveryPromise = undefined;
    this.rekeyInFlight = false;
    this.sendChain = Promise.resolve();
    if (this.client) {
      const client = this.client;
      this.client = undefined;
      try {
        client.disconnect();
      } catch {
        // ignore
      }
    }
    this.sec?.reset();
    this.sec = undefined;
  }

  sendCtrl(text: string): void {
    const client = this.client;
    if (!client || !client.isConnected) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT is not connected");
    }
    if (!this.sec || !this.sec.isReady) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT security session is not ready");
    }
    const { pkt, needRekey } = this.sec.wrapData(
      RecType.DATA_CTRL,
      this.aadCtrlDown,
      utf8Encode(text),
    );
    this.enqueuePublish(client, this.topicCtrlDown, pkt);
    if (needRekey) this.triggerRekey();
  }

  sendFrame(frame: FrameInput): void {
    const client = this.client;
    if (!client || !client.isConnected) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT is not connected");
    }
    if (!this.sec || !this.sec.isReady) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT security session is not ready");
    }
    const { pkt, needRekey } = this.sec.wrapData(
      RecType.DATA_FRAME,
      this.aadStreamDown,
      encodeFrame(frame),
    );
    this.enqueuePublish(client, this.topicStreamDown, pkt);
    if (needRekey) this.triggerRekey();
  }

  async open(epoch: number): Promise<void> {
    const opts = this.host.mqttOptions;
    if (!opts || !isValidNodeId(opts.nodeId ?? "")) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, "MQTT node_id is required or invalid");
    }
    const prefix = opts.prefix && opts.prefix.length > 0 ? opts.prefix : "opslet";
    if (!isValidMqttPrefix(prefix)) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, `invalid MQTT topic prefix: ${prefix}`);
    }
    const wsUrl = buildMqttWsUrl(this.host.endpoint);
    const nodeId = opts.nodeId;
    const ctrlId = generateCtrlId();
    const base = `${prefix}/${nodeId}/c/${ctrlId}`;
    this._nodeId = nodeId;
    this.topicCtrlDown = `${base}/ctrl/down`;
    this.topicCtrlUp = `${base}/ctrl/up`;
    this.topicStreamDown = `${base}/stream/down`;
    this.topicStreamUp = `${base}/stream/up`;
    this.aadCtrlDown = `mqtt:c2a:${this.topicCtrlDown}`;
    this.aadCtrlUp = `mqtt:a2c:${this.topicCtrlUp}`;
    this.aadStreamDown = `mqtt:c2a:${this.topicStreamDown}`;
    this.aadStreamUp = `mqtt:a2c:${this.topicStreamUp}`;
    this.channelId = `mqtt:${base}`;
    this.lastResetMs = 0;

    const username = opts.username && opts.username.length > 0 ? opts.username : undefined;
    const password = opts.password && opts.password.length > 0 ? opts.password : undefined;
    if (password && !username) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, "MQTT password requires username");
    }

    const client = new MqttWsClient({
      url: wsUrl,
      clientId: `opslet-web-${ctrlId}`,
      username,
      password,
      onMessage: (topic, payload) => {
        if (this.client !== client) return;
        this.handleMessage(topic, payload);
      },
      onClose: (reason) => {
        if (this.client !== client) return;
        this.handleClosed(reason);
      },
    });
    this.client = client;
    const timeout = Math.min(this.host.timeoutMs > 0 ? this.host.timeoutMs : 10000, 10000);
    await client.connect(timeout);
    if (this.host.isConnectStale(epoch)) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
    }
    await client.subscribe([this.topicCtrlUp, this.topicStreamUp], timeout);
    if (this.host.isConnectStale(epoch)) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
    }
    await this.performHandshake(epoch, true);
    if (this.host.isConnectStale(epoch)) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "connection cancelled");
    }
  }

  private enqueuePublish(client: MqttWsClient, topic: string, payload: Uint8Array): void {
    this.sendChain = this.sendChain
      .then(() => client.publish(topic, payload, 1))
      .catch((err) => {
        if (this.client === client) {
          this.handleSendFailure(err);
        }
      });
  }

  private handleSendFailure(err: unknown): void {
    if (this.host.isManualClose() || !this.host.isActiveMqtt()) return;
    const msg = err instanceof Error && err.message ? err.message : String(err);
    this.host.onTransportFailed(msg, false);
  }

  private triggerRekey(): void {
    if (this.rekeyInFlight || !this.sec || this.sec.isHandshakeInFlight) return;
    const client = this.client;
    if (!client) return;
    const epoch = this.host.getConnectEpoch();
    this.rekeyInFlight = true;
    void this.performHandshake(epoch, false)
      .catch((err) => {
        if (this.host.isConnectStale(epoch) || this.client !== client) return;
        const msg = err instanceof Error && err.message ? err.message : String(err);
        this.host.onTransportFailed(msg, false);
      })
      .finally(() => {
        if (epoch === this.host.getConnectEpoch() && this.client === client) {
          this.rekeyInFlight = false;
        }
      });
  }

  private performHandshake(epoch: number, resetSession: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = this.client;
      if (!client || !client.isConnected) {
        reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT is not connected"));
        return;
      }
      if (resetSession || !this.sec) {
        this.sec?.reset();
        this.sec = new SecSession({ encrypt: this.host.encrypt });
      }
      const sec = this.sec;
      let settled = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (this.authWaiter === waiter) {
          this.authWaiter = undefined;
        }
        if (err) reject(err);
        else resolve();
      };
      const waiter = {
        resolve: () => finish(),
        reject: (err: Error) => finish(err),
      };
      if (this.authWaiter) {
        this.authWaiter.reject(
          new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT handshake superseded"),
        );
      }
      this.authWaiter = waiter;
      const timeoutMs = Math.min(
        this.host.timeoutMs > 0 ? this.host.timeoutMs : HANDSHAKE_TIMEOUT_MS,
        HANDSHAKE_TIMEOUT_MS,
      );
      timeoutTimer = setTimeout(() => {
        finish(
          new OpsletError(
            ErrorCode.TIMEOUT,
            "MQTT auth handshake timed out (check node online, token, and encrypt mode)",
          ),
        );
      }, timeoutMs);

      const sendInit = (): void => {
        if (settled) return;
        if (this.host.isConnectStale(epoch) || this.client !== client || !client.isConnected) {
          finish(new OpsletError(ErrorCode.INTERNAL_ERROR, "MQTT connection closed"));
          return;
        }
        let pkt: Uint8Array;
        try {
          pkt = sec.buildInit(this.host.token, this.aadCtrlDown, this._nodeId);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        void client.publish(this.topicCtrlDown, pkt, 1).catch(() => {
          // Retry loop / timeout / close handler will converge.
        });
      };

      const scheduleRetry = (): void => {
        if (settled) return;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          sendInit();
          scheduleRetry();
        }, 1500);
      };

      sendInit();
      scheduleRetry();
    });
  }

  private handleMessage(topic: string, payload: Uint8Array): void {
    if (!this.client) return;
    if (topic === this.topicStreamUp) {
      const sec = this.sec;
      if (!sec || !sec.isReady) return;
      const unwrapped = sec.unwrapData(this.aadStreamUp, payload);
      if (!unwrapped.ok || unwrapped.flags !== RecType.DATA_FRAME) return;
      this.host.onActivity();
      try {
        const frame = decodeFrameOne(unwrapped.payload);
        this.host.onFrame(frame);
      } catch {
        // ignore malformed binary frame
      }
      return;
    }
    if (topic !== this.topicCtrlUp) return;

    const sec = this.sec;
    if (!sec) return;
    const rec = peekRecord(payload);
    if (!rec) return;

    if (rec.flags === RecType.AUTH_RESP) {
      if (!sec.isHandshakeInFlight) return;
      const wasReady = sec.isReady;
      if (!sec.handleResp(this.host.token, this.aadCtrlUp, this.channelId, payload)) {
        return;
      }
      this.host.onActivity();
      const waiter = this.authWaiter;
      if (waiter) waiter.resolve();
      if (wasReady) {
        try {
          this.sendCtrl(serializeEnvelope(makeReqEnvelope("sys.ping", {})));
        } catch {
          // best-effort rekey promotion ping
        }
      }
      return;
    }

    if (rec.flags === RecType.AUTH_RESET) {
      const now = Date.now();
      if (!sec.isReady || sec.isHandshakeInFlight) return;
      if (this.lastResetMs !== 0 && now - this.lastResetMs < 1000) return;
      if (!sec.verifyReset(this.host.token, this.aadCtrlUp, payload)) return;
      this.lastResetMs = now;
      this.host.onResetPending("MQTT session reset by agent");
      void this.recoverSession();
      return;
    }

    if (rec.flags === RecType.DATA_CTRL) {
      if (!sec.isReady) return;
      const unwrapped = sec.unwrapData(this.aadCtrlUp, payload);
      if (!unwrapped.ok || unwrapped.flags !== RecType.DATA_CTRL) return;
      this.host.onActivity();
      try {
        const env = parseEnvelope(utf8Decode(unwrapped.payload));
        this.host.onEnvelope(env);
      } catch {
        // ignore malformed JSON envelope
      }
    }
  }

  private handleClosed(reason: string): void {
    this.client = undefined;
    this.sec?.reset();
    this.sec = undefined;
    this._recoveryPromise = undefined;
    this.rekeyInFlight = false;
    this.sendChain = Promise.resolve();
    if (this.authWaiter) {
      const waiter = this.authWaiter;
      this.authWaiter = undefined;
      waiter.reject(new OpsletError(ErrorCode.INTERNAL_ERROR, reason || "MQTT connection closed"));
    }
    this.host.onClosed(reason);
  }

  private recoverSession(): Promise<void> {
    if (this._recoveryPromise) return this._recoveryPromise;
    const client = this.client;
    if (!client) return Promise.resolve();
    const epoch = this.host.getConnectEpoch();
    let run!: Promise<void>;
    run = (async () => {
      try {
        await this.performHandshake(epoch, true);
        if (this.host.isConnectStale(epoch) || this.client !== client) return;
        const raw = await this.host.rpc("sys.info", {});
        if (this.host.isConnectStale(epoch) || this.client !== client) return;
        const info = parseNodeInfo(raw);
        if (info.node_id !== this._nodeId) {
          throw new OpsletError(
            ErrorCode.INTERNAL_ERROR,
            `node_id mismatch: expected ${this._nodeId}, got ${info.node_id}`,
            "sys.info",
          );
        }
        this.host.onRecoveredInfo(info);
      } catch (err) {
        if (this.host.isConnectStale(epoch) || this.client !== client) return;
        const msg = err instanceof Error && err.message ? err.message : String(err);
        const isAuthErr = err instanceof OpsletError && err.code === ErrorCode.UNAUTHORIZED;
        this.host.onTransportFailed(msg, isAuthErr);
      } finally {
        if (this._recoveryPromise === run) {
          this._recoveryPromise = undefined;
        }
      }
    })();
    this._recoveryPromise = run;
    return run;
  }
}
