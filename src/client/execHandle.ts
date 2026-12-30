// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  ErrorCode,
  FLAG_EOF,
  FLAG_ERR,
  type Frame,
  type FrameInput,
  MAX_FRAME_PAYLOAD,
  OpsletError,
  StreamKind,
  utf8Decode,
  utf8Encode,
} from "../proto/protocol.ts";
import type { ActiveTransport, ExecResult } from "./types.ts";

const MAX_CAPTURE_CHARS = 16 * 1024 * 1024;

export class RemoteExecHandle {
  readonly taskId: string;
  readonly streamId: number;
  readonly transport: ActiveTransport;
  private readonly startedAt = Date.now();
  private readonly rpcFn: (
    op: string,
    data: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  private readonly sendStdinFrameFn?: (frame: FrameInput) => void | Promise<void>;
  private readonly onStdout?: (text: string, raw: Uint8Array) => void;
  private readonly onStderr?: (text: string, raw: Uint8Array) => void;
  private readonly expectEofFrame: boolean;
  private readonly captureOutput: boolean;
  private cleanupFn?: () => void;
  private stdinSeq = 0;
  private stdinChain: Promise<void> = Promise.resolve();

  private readonly stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
  private readonly stderrDecoder = new TextDecoder("utf-8", { fatal: false });
  private stdoutParts: string[] = [];
  private stderrParts: string[] = [];
  private capturedChars = 0;
  private truncated = false;

  private eofReceived = false;
  private eofWaiters: Array<() => void> = [];
  private exitData?: Record<string, unknown>;
  private exitWaiters: Array<() => void> = [];
  private error?: OpsletError;
  private result?: ExecResult;
  private pollerPromise?: Promise<void>;
  private stopPolling = false;
  private pollSleepTimer?: ReturnType<typeof setTimeout>;
  private pollSleepResolve?: () => void;
  private pollAborter?: AbortController;

  constructor(opts: {
    taskId: string;
    streamId: number;
    transport: ActiveTransport;
    rpcFn: (op: string, data: Record<string, unknown>) => Promise<Record<string, unknown>>;
    sendStdinFrameFn?: (frame: FrameInput) => void | Promise<void>;
    onStdout?: (text: string, raw: Uint8Array) => void;
    onStderr?: (text: string, raw: Uint8Array) => void;
    expectEofFrame: boolean;
    captureOutput?: boolean;
    onCleanup?: () => void;
  }) {
    this.taskId = opts.taskId;
    this.streamId = opts.streamId;
    this.transport = opts.transport;
    this.rpcFn = opts.rpcFn;
    this.sendStdinFrameFn = opts.sendStdinFrameFn;
    this.onStdout = opts.onStdout;
    this.onStderr = opts.onStderr;
    this.expectEofFrame = opts.expectEofFrame;
    this.captureOutput = opts.captureOutput ?? true;
    this.cleanupFn = opts.onCleanup;
  }

  private pushCaptured(target: string[], text: string): void {
    if (!this.captureOutput || !text) return;
    if (this.capturedChars >= MAX_CAPTURE_CHARS) {
      this.truncated = true;
      return;
    }
    const rem = MAX_CAPTURE_CHARS - this.capturedChars;
    if (text.length <= rem) {
      target.push(text);
      this.capturedChars += text.length;
    } else {
      target.push(text.slice(0, rem));
      this.capturedChars = MAX_CAPTURE_CHARS;
      this.truncated = true;
    }
  }

  private runCleanup(): void {
    if (this.cleanupFn) {
      const fn = this.cleanupFn;
      this.cleanupFn = undefined;
      fn();
    }
  }

  private flushDecoders(): void {
    const outTail = this.stdoutDecoder.decode();
    if (outTail) {
      this.pushCaptured(this.stdoutParts, outTail);
      this.onStdout?.(outTail, new Uint8Array(0));
    }
    const errTail = this.stderrDecoder.decode();
    if (errTail) {
      this.pushCaptured(this.stderrParts, errTail);
      this.onStderr?.(errTail, new Uint8Array(0));
    }
  }

  private markEof(): void {
    if (this.eofReceived) return;
    this.eofReceived = true;
    this.flushDecoders();
    const list = this.eofWaiters;
    this.eofWaiters = [];
    for (const fn of list) fn();
    if (this.exitData) {
      this.runCleanup();
    }
  }

  onFrame(frame: Frame): void {
    if (this.error) return;
    if (frame.kind !== StreamKind.STDOUT && frame.kind !== StreamKind.STDERR) {
      return;
    }
    if ((frame.flags & FLAG_ERR) !== 0) {
      const msg = frame.payload.byteLength > 0 ? utf8Decode(frame.payload) : "remote exec stream error";
      this.failTask(new OpsletError(ErrorCode.INTERNAL_ERROR, msg));
      return;
    }
    const isEof = (frame.flags & FLAG_EOF) !== 0;
    if (frame.kind === StreamKind.STDOUT) {
      if (frame.payload.byteLength > 0) {
        const text = this.stdoutDecoder.decode(frame.payload, { stream: true });
        if (text) {
          this.pushCaptured(this.stdoutParts, text);
          this.onStdout?.(text, frame.payload);
        }
      }
      if (isEof) this.markEof();
    } else {
      if (frame.payload.byteLength > 0) {
        const text = this.stderrDecoder.decode(frame.payload, { stream: true });
        if (text) {
          this.pushCaptured(this.stderrParts, text);
          this.onStderr?.(text, frame.payload);
        }
      }
      if (isEof) this.markEof();
    }
  }

  onExit(data: Record<string, unknown>): void {
    if (this.exitData) return;
    this.exitData = data;
    const list = this.exitWaiters;
    this.exitWaiters = [];
    for (const fn of list) fn();
    if (!this.expectEofFrame || this.eofReceived) {
      this.runCleanup();
    }
  }

  private stopHttpLogPoller(): void {
    this.stopPolling = true;
    if (this.pollSleepTimer) {
      clearTimeout(this.pollSleepTimer);
      this.pollSleepTimer = undefined;
    }
    if (this.pollSleepResolve) {
      const wake = this.pollSleepResolve;
      this.pollSleepResolve = undefined;
      wake();
    }
    if (this.pollAborter) {
      this.pollAborter.abort();
      this.pollAborter = undefined;
    }
  }

  private failTask(err: OpsletError): void {
    this.stopHttpLogPoller();
    if (!this.error) {
      this.error = err;
    }
    this.markEof();
    const list = this.exitWaiters;
    this.exitWaiters = [];
    for (const fn of list) fn();
    this.runCleanup();
  }

  onDisconnect(reason = "connection closed while command was running"): void {
    this.stopHttpLogPoller();
    if (!this.exitData && !this.error) {
      this.failTask(new OpsletError(ErrorCode.INTERNAL_ERROR, reason));
      return;
    }
    this.markEof();
    this.runCleanup();
  }

  private sleepPoll(ms: number): Promise<void> {
    if (this.stopPolling) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.pollSleepResolve = resolve;
      this.pollSleepTimer = setTimeout(() => {
        this.pollSleepTimer = undefined;
        this.pollSleepResolve = undefined;
        resolve();
      }, ms);
    });
  }

  startHttpLogPoller(
    fetchLog: (
      taskId: string,
      offset: number,
      limit: number,
      signal: AbortSignal,
    ) => Promise<Record<string, unknown>>,
    pollIntervalMs = 300,
  ): void {
    const aborter = new AbortController();
    this.pollAborter = aborter;
    this.pollerPromise = (async () => {
      let offset = 0;
      const encoder = new TextEncoder();
      try {
        while (!this.stopPolling) {
          const logData = await fetchLog(this.taskId, offset, 32768, aborter.signal);
          if (this.stopPolling) return;
          const text = typeof logData.data === "string" ? logData.data : "";
          const prevOffset = offset;
          const returnedOffset =
            typeof logData.offset === "number" ? logData.offset : prevOffset;
          const baseOffset =
            typeof logData.base_offset === "number" ? logData.base_offset : returnedOffset;
          if (
            returnedOffset > prevOffset ||
            baseOffset > prevOffset ||
            logData.truncated === true
          ) {
            this.truncated = true;
          }
          if (text.length > 0) {
            this.pushCaptured(this.stdoutParts, text);
            this.onStdout?.(text, encoder.encode(text));
          }
          if (typeof logData.next_offset === "number") {
            offset = logData.next_offset;
          }
          if (logData.eof === true) {
            let reason = "ok";
            let exitCode = typeof logData.exit_code === "number" ? logData.exit_code : -1;
            try {
              const st = await this.rpcFn("exec.status", { task_id: this.taskId });
              if (typeof st.reason === "string" && st.reason.length > 0) {
                reason = st.reason;
              }
              if (typeof st.exit_code === "number") {
                exitCode = st.exit_code;
              }
            } catch {
              // keep fallback status from log response
            }
            this.markEof();
            this.onExit({
              task_id: this.taskId,
              stream_id: this.streamId,
              exit_code: exitCode,
              reason,
              duration_ms: Date.now() - this.startedAt,
            });
            return;
          }
          // If a full chunk arrived, fetch the next chunk quickly; otherwise poll at 300ms
          const chunkBytes = Math.max(0, offset - returnedOffset);
          const delay = chunkBytes >= 32768 ? 10 : pollIntervalMs;
          await this.sleepPoll(delay);
        }
      } catch (err) {
        if (this.stopPolling) return;
        if (!this.error && !this.exitData) {
          this.error =
            err instanceof OpsletError
              ? err
              : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message);
        }
        this.markEof();
        const list = this.exitWaiters;
        this.exitWaiters = [];
        for (const fn of list) fn();
        this.runCleanup();
      } finally {
        if (this.pollAborter === aborter) {
          this.pollAborter = undefined;
        }
      }
    })();
  }

  writeStdin(data: string | Uint8Array = "", eof = false): Promise<void> {
    const run = this.stdinChain.then(() => this.writeStdinSerial(data, eof));
    this.stdinChain = run.catch(() => {});
    return run;
  }

  private async writeStdinSerial(data: string | Uint8Array, eof: boolean): Promise<void> {
    let bytes: Uint8Array;
    if (typeof data === "string") {
      if (!data.includes("\0")) {
        await this.rpcFn("exec.stdin", {
          task_id: this.taskId,
          data,
          eof: Boolean(eof),
        });
        return;
      }
      bytes = utf8Encode(data);
    } else {
      bytes = data;
      // Use JSON RPC only for strictly valid UTF-8 without NUL bytes
      if (!bytes.includes(0)) {
        let decoded: string | null = null;
        try {
          decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          decoded = null;
        }
        if (decoded !== null) {
          await this.rpcFn("exec.stdin", {
            task_id: this.taskId,
            data: decoded,
            eof: Boolean(eof),
          });
          return;
        }
      }
    }

    if (!this.sendStdinFrameFn) {
      throw new OpsletError(
        ErrorCode.BAD_REQUEST,
        "binary or NUL stdin requires a streaming transport",
      );
    }
    if (bytes.byteLength === 0) {
      if (eof) {
        const seq = this.stdinSeq;
        this.stdinSeq += 1;
        await this.sendStdinFrameFn({
          kind: StreamKind.STDIN,
          streamId: this.streamId,
          seq,
          flags: FLAG_EOF,
          payload: bytes,
        });
      }
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_FRAME_PAYLOAD) {
      const end = Math.min(offset + MAX_FRAME_PAYLOAD, bytes.byteLength);
      const isLast = end >= bytes.byteLength;
      const seq = this.stdinSeq;
      this.stdinSeq += 1;
      await this.sendStdinFrameFn({
        kind: StreamKind.STDIN,
        streamId: this.streamId,
        seq,
        flags: isLast && eof ? FLAG_EOF : 0,
        payload: bytes.subarray(offset, end),
      });
    }
  }

  async kill(): Promise<Record<string, unknown>> {
    return this.rpcFn("exec.kill", { task_id: this.taskId });
  }

  async status(): Promise<Record<string, unknown>> {
    return this.rpcFn("exec.status", { task_id: this.taskId });
  }

  async wait(timeoutMs?: number): Promise<ExecResult> {
    if (this.result) return this.result;
    if (!this.exitData && !this.error) {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onDone = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            this.exitWaiters = this.exitWaiters.filter((fn) => fn !== onDone);
            reject(new OpsletError(ErrorCode.TIMEOUT, "timed out waiting for task exit"));
          }, timeoutMs);
        }
        this.exitWaiters.push(onDone);
      });
    }
    try {
      if (this.expectEofFrame && !this.eofReceived && !this.error) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.flushDecoders();
            resolve();
          }, 2000);
          this.eofWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (this.pollerPromise) {
        await this.pollerPromise;
      }
      if (this.error) {
        throw this.error;
      }
      const ed = this.exitData!;
      this.result = {
        taskId: this.taskId,
        streamId: this.streamId,
        exitCode: typeof ed.exit_code === "number" ? ed.exit_code : -1,
        reason: typeof ed.reason === "string" ? ed.reason : "ok",
        stdout: this.stdoutParts.join(""),
        stderr: this.stderrParts.join(""),
        durationMs:
          typeof ed.duration_ms === "number" ? ed.duration_ms : Date.now() - this.startedAt,
        truncated: this.truncated,
      };
      return this.result;
    } finally {
      if (this.exitData || this.error) {
        this.runCleanup();
      }
    }
  }
}
