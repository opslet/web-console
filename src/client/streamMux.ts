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
const MAX_EARLY_FRAMES_PER_STREAM = 64;
const MAX_EARLY_EVENTS_PER_STREAM = 32;
const MAX_CLOSED_STREAMS = 256;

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
  readonly closedStreams = new Set<number>();
  readonly earlyOverflowed = new Set<number>();

  private markClosed(streamId: number): void {
    if (streamId <= 0) return;
    if (this.closedStreams.has(streamId)) {
      this.closedStreams.delete(streamId);
    } else if (this.closedStreams.size >= MAX_CLOSED_STREAMS) {
      const oldest = this.closedStreams.values().next().value;
      if (oldest !== undefined) this.closedStreams.delete(oldest);
    }
    this.closedStreams.add(streamId);
  }

  private markEarlyOverflow(
    streamId: number,
    kind: "frames" | "events",
    limit: number,
  ): void {
    if (this.earlyOverflowed.has(streamId)) return;
    this.earlyOverflowed.add(streamId);
    console.warn(
      `[opslet] early ${kind} buffer overflow for stream ${streamId} (limit=${limit}); stream will fail upon registration`,
    );
  }

  hasStreamConsumer(streamId: number): boolean {
    return (
      this.streamTasks.has(streamId) ||
      this.streamReceivers.has(streamId) ||
      this.streamSenders.has(streamId)
    );
  }

  registerTask(streamId: number, task: RemoteExecHandle): void {
    this.closedStreams.delete(streamId);
    this.streamTasks.set(streamId, task);
  }

  registerSender(streamId: number, sender: WsFileSender): void {
    this.closedStreams.delete(streamId);
    this.streamSenders.set(streamId, sender);
  }

  registerReceiver(streamId: number, receiver: WsFileReceiver): void {
    this.closedStreams.delete(streamId);
    this.streamReceivers.set(streamId, receiver);
  }

  clearEarly(streamId: number): void {
    this.earlyFrames.delete(streamId);
    this.earlyEvents.delete(streamId);
    this.earlyOverflowed.delete(streamId);
  }

  closeStream(streamId: number): void {
    this.streamTasks.delete(streamId);
    this.streamSenders.delete(streamId);
    this.streamReceivers.delete(streamId);
    this.clearEarly(streamId);
    this.markClosed(streamId);
  }

  failAll(reason: string, code: number = ErrorCode.INTERNAL_ERROR): void {
    const err = new OpsletError(code, reason);
    const pendingRpcs = [...this.pendingRpcs.values()];
    const tasks = [...this.streamTasks.entries()];
    const senders = [...this.streamSenders.entries()];
    const receivers = [...this.streamReceivers.entries()];

    this.pendingRpcs.clear();
    this.streamTasks.clear();
    this.streamSenders.clear();
    this.streamReceivers.clear();
    this.earlyFrames.clear();
    this.earlyEvents.clear();
    this.earlyOverflowed.clear();
    // Clear tombstones on transport reset so stream IDs reused after agent restart are accepted.
    this.closedStreams.clear();

    for (const pending of pendingRpcs) {
      try {
        pending.reject(err);
      } catch {
        // isolate individual callback failures
      }
    }
    for (const [sid, task] of tasks) {
      try {
        task.onDisconnect(reason);
      } catch {
        // isolate individual callback failures
      } finally {
        if (!this.hasStreamConsumer(sid)) {
          this.closedStreams.delete(sid);
        }
      }
    }
    for (const [sid, sender] of senders) {
      try {
        sender.onDisconnect(reason);
      } catch {
        // isolate individual callback failures
      } finally {
        if (!this.hasStreamConsumer(sid)) {
          this.closedStreams.delete(sid);
        }
      }
    }
    for (const [sid, receiver] of receivers) {
      try {
        receiver.onDisconnect(reason);
      } catch {
        // isolate individual callback failures
      } finally {
        if (!this.hasStreamConsumer(sid)) {
          this.closedStreams.delete(sid);
        }
      }
    }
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

  private deliverFrame(frame: Frame): boolean {
    const sid = frame.streamId;
    const task = this.streamTasks.get(sid);
    if (task) {
      task.onFrame(frame);
      return true;
    }
    const receiver = this.streamReceivers.get(sid);
    if (receiver) {
      receiver.onChunk(frame);
      return true;
    }
    const sender = this.streamSenders.get(sid);
    if (sender) {
      if (frame.kind === StreamKind.FILE_ACK) {
        sender.onAck(frame);
      }
      return true;
    }
    return false;
  }

  dispatchFrame(frame: Frame): void {
    if (this.deliverFrame(frame)) return;
    const sid = frame.streamId;
    if (sid <= 0 || this.closedStreams.has(sid) || this.earlyOverflowed.has(sid)) return;
    let buf = this.earlyFrames.get(sid);
    if (!buf) {
      while (this.earlyFrames.size >= MAX_EARLY_STREAMS) {
        const oldest = this.earlyFrames.keys().next().value;
        if (oldest !== undefined) {
          this.earlyFrames.delete(oldest);
          if (!this.earlyEvents.has(oldest)) {
            this.earlyOverflowed.delete(oldest);
          }
        }
      }
      buf = [];
      this.earlyFrames.set(sid, buf);
    }
    if (buf.length < MAX_EARLY_FRAMES_PER_STREAM) {
      buf.push(frame);
    } else {
      this.markEarlyOverflow(sid, "frames", MAX_EARLY_FRAMES_PER_STREAM);
    }
  }

  private deliverEvent(env: Envelope): boolean {
    const data = env.data ?? {};
    const sid = typeof data.stream_id === "number" ? data.stream_id : 0;
    if (env.op === "exec.exit") {
      const task = this.streamTasks.get(sid);
      if (task) {
        task.onExit(data);
        return true;
      }
    } else if (env.op === "file.seg.hash") {
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onSegHash(data);
        return true;
      }
    } else if (env.op === "file.seg.ack") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onSegAck(data);
        return true;
      }
    } else if (env.op === "file.done") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onDone(data);
        return true;
      }
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onDone(data);
        return true;
      }
    } else if (env.op === "file.abort") {
      const sender = this.streamSenders.get(sid);
      if (sender) {
        sender.onAbort(data);
        return true;
      }
      const receiver = this.streamReceivers.get(sid);
      if (receiver) {
        receiver.onAbort(data);
        return true;
      }
    }
    return false;
  }

  dispatchEvent(env: Envelope): void {
    if (this.deliverEvent(env)) return;
    const data = env.data ?? {};
    const sid = typeof data.stream_id === "number" ? data.stream_id : 0;
    if (
      sid <= 0 ||
      this.closedStreams.has(sid) ||
      this.earlyOverflowed.has(sid) ||
      this.hasStreamConsumer(sid)
    ) {
      return;
    }
    let buf = this.earlyEvents.get(sid);
    if (!buf) {
      while (this.earlyEvents.size >= MAX_EARLY_STREAMS) {
        const oldest = this.earlyEvents.keys().next().value;
        if (oldest !== undefined) {
          this.earlyEvents.delete(oldest);
          if (!this.earlyFrames.has(oldest)) {
            this.earlyOverflowed.delete(oldest);
          }
        }
      }
      buf = [];
      this.earlyEvents.set(sid, buf);
    }
    if (buf.length < MAX_EARLY_EVENTS_PER_STREAM) {
      buf.push(env);
    } else {
      this.markEarlyOverflow(sid, "events", MAX_EARLY_EVENTS_PER_STREAM);
    }
  }

  flushEarly(streamId: number): void {
    if (!this.hasStreamConsumer(streamId)) return;
    this.closedStreams.delete(streamId);
    const overflowed = this.earlyOverflowed.delete(streamId);
    const frames = this.earlyFrames.get(streamId);
    if (frames) {
      this.earlyFrames.delete(streamId);
    }
    const events = this.earlyEvents.get(streamId);
    if (events) {
      this.earlyEvents.delete(streamId);
    }
    if (overflowed) {
      const reason = `early stream buffer overflow for stream ${streamId}`;
      const task = this.streamTasks.get(streamId);
      const receiver = this.streamReceivers.get(streamId);
      const sender = this.streamSenders.get(streamId);
      this.closeStream(streamId);
      if (task) {
        task.onDisconnect(reason);
        return;
      }
      if (receiver) {
        receiver.onDisconnect(reason);
        return;
      }
      if (sender) {
        sender.onDisconnect(reason);
        return;
      }
      return;
    }
    if (frames) {
      for (const f of frames) {
        if (!this.hasStreamConsumer(streamId)) return;
        this.deliverFrame(f);
      }
    }
    if (events) {
      for (const ev of events) {
        if (!this.hasStreamConsumer(streamId)) return;
        this.deliverEvent(ev);
      }
    }
  }
}
