// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  ErrorCode,
  type Envelope,
  type Frame,
  OpsletError,
  StreamKind,
} from "../proto/protocol.ts";
import type { RemoteExecHandle } from "./execHandle.ts";
import type { WsFileReceiver, WsFileSender } from "./wsFileXfer.ts";

export interface PendingRpc {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  onReply?: (data: Record<string, unknown>) => void;
}

const MAX_EARLY_STREAMS = 64;

/**
 * Browser-side control-plane RPC and binary stream multiplexer with bounded early buffering.
 */
export class BrowserStreamMux {
  readonly pendingRpcs = new Map<string, PendingRpc>();
  readonly streamTasks = new Map<number, RemoteExecHandle>();
  readonly streamSenders = new Map<number, WsFileSender>();
  readonly streamReceivers = new Map<number, WsFileReceiver>();
  readonly earlyFrames = new Map<number, Frame[]>();
  readonly earlyEvents = new Map<number, Envelope[]>();

  clearEarly(streamId: number): void {
    this.earlyFrames.delete(streamId);
    this.earlyEvents.delete(streamId);
  }

  failAll(reason: string, code: number = ErrorCode.INTERNAL_ERROR): void {
    const err = new OpsletError(code, reason);
    for (const pending of this.pendingRpcs.values()) {
      pending.reject(err);
    }
    this.pendingRpcs.clear();
    for (const task of this.streamTasks.values()) {
      task.onDisconnect(reason);
    }
    this.streamTasks.clear();
    for (const sender of this.streamSenders.values()) {
      sender.onDisconnect(reason);
    }
    this.streamSenders.clear();
    for (const receiver of this.streamReceivers.values()) {
      receiver.onDisconnect(reason);
    }
    this.streamReceivers.clear();
    this.earlyFrames.clear();
    this.earlyEvents.clear();
  }

  handleEnvelope(env: Envelope): void {
    if (env.type === "resp") {
      const pending = this.pendingRpcs.get(env.id);
      if (!pending) return;
      this.pendingRpcs.delete(env.id);
      if (env.err) {
        pending.reject(new OpsletError(env.err.code, env.err.msg, env.op));
        return;
      }
      const data = env.data ?? {};
      if (pending.onReply) {
        try {
          pending.onReply(data);
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      pending.resolve(data);
    } else if (env.type === "event") {
      this.dispatchEvent(env);
    }
  }

  dispatchFrame(frame: Frame): void {
    const sid = frame.streamId;
    const task = this.streamTasks.get(sid);
    if (task) {
      task.onFrame(frame);
      return;
    }
    const receiver = this.streamReceivers.get(sid);
    if (receiver) {
      receiver.onChunk(frame);
      return;
    }
    const sender = this.streamSenders.get(sid);
    if (sender) {
      if (frame.kind === StreamKind.FILE_ACK) {
        sender.onAck(frame);
      }
      return;
    }
    let buf = this.earlyFrames.get(sid);
    if (!buf) {
      while (this.earlyFrames.size >= MAX_EARLY_STREAMS) {
        const oldest = this.earlyFrames.keys().next().value;
        if (oldest !== undefined) this.earlyFrames.delete(oldest);
      }
      buf = [];
      this.earlyFrames.set(sid, buf);
    }
    if (buf.length < 64) {
      buf.push(frame);
    }
  }

  dispatchEvent(env: Envelope): void {
    const data = env.data ?? {};
    const sid = typeof data.stream_id === "number" ? data.stream_id : 0;
    if (env.op === "exec.exit") {
      const task = this.streamTasks.get(sid);
      if (task) {
        task.onExit(data);
        return;
      }
    } else if (env.op === "file.seg.hash") {
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onSegHash(data);
        return;
      }
    } else if (env.op === "file.seg.ack") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onSegAck(data);
        return;
      }
    } else if (env.op === "file.done") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onDone(data);
        return;
      }
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onDone(data);
        return;
      }
    } else if (env.op === "file.abort") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onAbort(data);
        return;
      }
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onAbort(data);
        return;
      }
    }
    if (sid > 0) {
      let buf = this.earlyEvents.get(sid);
      if (!buf) {
        while (this.earlyEvents.size >= MAX_EARLY_STREAMS) {
          const oldest = this.earlyEvents.keys().next().value;
          if (oldest !== undefined) this.earlyEvents.delete(oldest);
        }
        buf = [];
        this.earlyEvents.set(sid, buf);
      }
      if (buf.length < 32) {
        buf.push(env);
      }
    }
  }

  flushEarly(streamId: number): void {
    const frames = this.earlyFrames.get(streamId);
    if (frames) {
      this.earlyFrames.delete(streamId);
      for (const f of frames) {
        this.dispatchFrame(f);
      }
    }
    const events = this.earlyEvents.get(streamId);
    if (events) {
      this.earlyEvents.delete(streamId);
      for (const ev of events) {
        this.dispatchEvent(ev);
      }
    }
  }
}
