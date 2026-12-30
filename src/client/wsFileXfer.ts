// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  ErrorCode,
  FLAG_ACK,
  FLAG_EOF,
  FLAG_ERR,
  type Frame,
  type FrameInput,
  OpsletError,
  StreamKind,
  utf8Decode,
} from "../proto/protocol.ts";
import { ctEqual, EMPTY_SHA256_HEX } from "../proto/sec.ts";
import { Sha256, sha256BufferHex } from "../proto/sha256.ts";
import type { FileSink } from "./fileSink.ts";
import {
  type FileProgressEvent,
  type GetFileResult,
  makeDownloadSizeLimitError,
  type PutFileResult,
} from "./types.ts";

export const DEFAULT_STREAM_CHUNK_SIZE = 65536; // 64 KiB
export const DEFAULT_STREAM_SEGMENT_SIZE = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_STREAM_WINDOW = 16;
const CUMULATIVE_ACK_TIMER_MS = 200;
const MAX_PENDING_SEG_HASHES = 8;

interface SegHashRecord {
  segIdx: number;
  offset: number;
  len: number;
  sha256: string;
  eof: boolean;
}

interface CompletedSegRecord {
  offset: number;
  len: number;
  sha256: string;
  eof: boolean;
}

export class WsFileSender {
  readonly streamId: number;
  readonly xferId: string;
  readonly chunkSize: number;
  readonly segmentSize: number;
  readonly window: number;
  readonly startOffset: number;
  private readonly ackTimeoutMs: number;
  private readonly sendEvent: (op: string, data: Record<string, unknown>) => void;

  private nextSeq = 0;
  private lastAckedSeq = -1;
  private lastAckedSegIdx: number;
  private _confirmedOffset: number;
  private ackWaiters: Array<() => void> = [];
  private error?: OpsletError;
  private doneResolved = false;
  private doneResolve!: (data: Record<string, unknown>) => void;
  private doneReject!: (err: Error) => void;
  private readonly donePromise: Promise<Record<string, unknown>>;

  constructor(opts: {
    streamId: number;
    xferId: string;
    chunkSize: number;
    segmentSize?: number;
    window: number;
    startOffset?: number;
    ackTimeoutMs?: number;
    sendEvent: (op: string, data: Record<string, unknown>) => void;
  }) {
    this.streamId = opts.streamId;
    this.xferId = opts.xferId;
    this.chunkSize = Math.max(4096, Math.min(65536, opts.chunkSize));
    this.segmentSize = Math.max(
      this.chunkSize,
      Math.min(32 * 1024 * 1024, opts.segmentSize ?? DEFAULT_STREAM_SEGMENT_SIZE),
    );
    this.window = Math.max(1, opts.window);
    this.startOffset = Math.max(0, opts.startOffset ?? 0);
    this._confirmedOffset = this.startOffset;
    this.lastAckedSegIdx = Math.floor(this.startOffset / this.segmentSize) - 1;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 30000;
    this.sendEvent = opts.sendEvent;
    this.donePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.doneResolve = resolve;
      this.doneReject = reject;
    });
    this.donePromise.catch(() => {});
  }

  get confirmedOffset(): number {
    return this._confirmedOffset;
  }

  private wakeAckWaiters(): void {
    const list = this.ackWaiters;
    this.ackWaiters = [];
    for (const fn of list) fn();
  }

  fail(err: OpsletError): void {
    if (!this.error) this.error = err;
    if (!this.doneResolved) {
      this.doneResolved = true;
      this.doneReject(err);
    }
    this.wakeAckWaiters();
  }

  onAck(frame: Frame): void {
    if ((frame.flags & FLAG_ERR) !== 0) {
      this.fail(new OpsletError(ErrorCode.INTERNAL_ERROR, "remote peer rejected file chunk"));
      return;
    }
    if (frame.seq > this.lastAckedSeq) {
      this.lastAckedSeq = frame.seq;
    }
    this.wakeAckWaiters();
  }

  onSegAck(data: Record<string, unknown>): void {
    const confirmed =
      typeof data.confirmed_offset === "number" && Number.isSafeInteger(data.confirmed_offset)
        ? data.confirmed_offset
        : -1;
    if (confirmed > this._confirmedOffset) {
      this._confirmedOffset = confirmed;
    }
    const segIdx =
      typeof data.seg_idx === "number" && Number.isSafeInteger(data.seg_idx)
        ? data.seg_idx
        : -1;
    if (segIdx > this.lastAckedSegIdx) {
      this.lastAckedSegIdx = segIdx;
    }
    this.wakeAckWaiters();
  }

  onDone(data: Record<string, unknown>): void {
    if (!this.doneResolved) {
      this.doneResolved = true;
      this.doneResolve(data);
    }
    this.wakeAckWaiters();
  }

  onAbort(data: Record<string, unknown>): void {
    const code = typeof data.code === "number" ? data.code : ErrorCode.INTERNAL_ERROR;
    const reason = typeof data.reason === "string" ? data.reason : "transfer aborted";
    this.fail(new OpsletError(code, reason, "file.abort"));
  }

  onDisconnect(reason = "connection closed during file upload"): void {
    this.fail(new OpsletError(ErrorCode.INTERNAL_ERROR, reason));
  }

  private async waitWindow(curSegIdx: number, signal?: AbortSignal): Promise<void> {
    while (
      this.nextSeq - this.lastAckedSeq > this.window ||
      curSegIdx - this.lastAckedSegIdx > 2
    ) {
      if (signal?.aborted) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user");
      }
      if (this.error) throw this.error;
      if (this.doneResolved) break;

      await new Promise<void>((resolve, reject) => {
        const waiter = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          this.ackWaiters = this.ackWaiters.filter((fn) => fn !== waiter);
          const err = new OpsletError(ErrorCode.TIMEOUT, "timed out waiting for FILE_ACK");
          this.fail(err);
          reject(err);
        }, this.ackTimeoutMs);
        const onAbort = () => {
          clearTimeout(timer);
          this.ackWaiters = this.ackWaiters.filter((fn) => fn !== waiter);
          reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.ackWaiters.push(waiter);
      });
    }
    if (this.error) throw this.error;
  }

  async sendBlob(
    blob: Blob,
    sendFrame: (frame: FrameInput) => void,
    onProgress?: (ev: FileProgressEvent) => void,
    signal?: AbortSignal,
    expectedMeta?: { size: number; mtimeMs?: number },
  ): Promise<PutFileResult> {
    const total = expectedMeta?.size ?? blob.size;
    const initialMtime =
      expectedMeta?.mtimeMs ??
      (typeof File !== "undefined" && blob instanceof File ? blob.lastModified : undefined);
    if (this.startOffset > total) {
      throw new OpsletError(
        ErrorCode.BAD_REQUEST,
        `resume offset ${this.startOffset} exceeds file size ${total}`,
        "file.put",
      );
    }

    let sentBytes = this.startOffset;
    let segIdx = Math.floor(this.startOffset / this.segmentSize);
    const startTs = Date.now();

    const emitFrame = async (chunk: Uint8Array, isEof: boolean): Promise<void> => {
      if (signal?.aborted) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user");
      }
      await this.waitWindow(segIdx, signal);
      if (this.error) throw this.error;
      const seq = this.nextSeq;
      this.nextSeq += 1;
      sendFrame({
        kind: StreamKind.FILE_CHUNK,
        streamId: this.streamId,
        seq,
        flags: isEof ? FLAG_EOF : 0,
        payload: chunk,
      });
      sentBytes += chunk.byteLength;
      const elapsedSec = Math.max((Date.now() - startTs) / 1000, 0.001);
      onProgress?.({
        phase: "transferring",
        loaded: sentBytes,
        total,
        speedBps: (sentBytes - this.startOffset) / elapsedSec,
        transport: "ws",
      });
    };

    if (total === 0 || this.startOffset >= total) {
      await emitFrame(new Uint8Array(0), true);
      this.sendEvent("file.seg.hash", {
        xfer_id: this.xferId,
        stream_id: this.streamId,
        seg_idx: segIdx,
        offset: sentBytes,
        len: 0,
        sha256: EMPTY_SHA256_HEX,
        eof: true,
      });
    } else {
      let segStart = this.startOffset;
      while (segStart < total) {
        if (signal?.aborted) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user");
        }
        if (this.error) throw this.error;
        const segEnd = Math.min(segStart + this.segmentSize, total);
        const expectedSegLen = segEnd - segStart;
        let segBuf: ArrayBuffer;
        try {
          segBuf = await blob.slice(segStart, segEnd).arrayBuffer();
        } catch (err) {
          const name = err instanceof Error ? err.name : "";
          if (name === "NotReadableError" || name === "NotFoundError") {
            throw new OpsletError(
              ErrorCode.CONFLICT,
              "local source file modified or unreadable during upload",
              "file.put",
            );
          }
          throw err;
        }
        const segBytes = new Uint8Array(segBuf);
        if (segBytes.byteLength !== expectedSegLen) {
          throw new OpsletError(
            ErrorCode.CONFLICT,
            "local source file truncated during upload",
            "file.put",
          );
        }
        const isFinalSeg = segEnd >= total;
        if (isFinalSeg) {
          const curMtime =
            typeof File !== "undefined" && blob instanceof File ? blob.lastModified : undefined;
          if (
            blob.size !== total ||
            (initialMtime !== undefined && curMtime !== undefined && curMtime !== initialMtime)
          ) {
            throw new OpsletError(
              ErrorCode.CONFLICT,
              "local source file modified during upload",
              "file.put",
            );
          }
        }
        const segSha = await sha256BufferHex(segBytes);
        for (let off = 0; off < segBytes.byteLength; off += this.chunkSize) {
          const end = Math.min(off + this.chunkSize, segBytes.byteLength);
          const isEof = isFinalSeg && end >= segBytes.byteLength;
          await emitFrame(segBytes.subarray(off, end), isEof);
        }
        this.sendEvent("file.seg.hash", {
          xfer_id: this.xferId,
          stream_id: this.streamId,
          seg_idx: segIdx,
          offset: segStart,
          len: segBytes.byteLength,
          sha256: segSha,
          eof: isFinalSeg,
        });
        segIdx += 1;
        segStart = segEnd;
      }
    }

    onProgress?.({
      phase: "verifying",
      loaded: sentBytes,
      total,
      speedBps: (sentBytes - this.startOffset) / Math.max((Date.now() - startTs) / 1000, 0.001),
      transport: "ws",
    });

    if (signal?.aborted) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user");
    }

    const doneData = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new OpsletError(ErrorCode.TIMEOUT, "timed out waiting for file.done"));
      }, this.ackTimeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.donePromise.then(
        (d) => {
          cleanup();
          resolve(d);
        },
        (e) => {
          cleanup();
          reject(e);
        },
      );
    });

    const remoteSize = typeof doneData.size === "number" ? doneData.size : sentBytes;
    if (remoteSize !== total) {
      throw new OpsletError(
        ErrorCode.CHECKSUM_MISMATCH,
        `upload size mismatch: expected ${total}, remote reported ${remoteSize}`,
        "file.put",
      );
    }

    onProgress?.({
      phase: "done",
      loaded: total,
      total,
      speedBps: (total - this.startOffset) / Math.max((Date.now() - startTs) / 1000, 0.001),
      transport: "ws",
    });

    return {
      size: total,
      verified: true,
      transport: "ws",
      xferId: this.xferId,
    };
  }
}

export class WsFileReceiver {
  readonly streamId: number;
  readonly xferId: string;
  readonly expectedSize?: number;
  readonly expectedMtimeMs?: number;
  readonly startOffset: number;
  readonly segmentSize: number;
  private readonly sink: FileSink;
  private readonly ackInterval: number;
  private readonly autoAbortSink: boolean;
  private readonly sendAck: (frame: FrameInput) => void;
  private readonly sendEvent: (op: string, data: Record<string, unknown>) => void;
  private readonly onProgress?: (ev: FileProgressEvent) => void;
  private readonly idleTimeoutMs: number;
  private readonly startTs = Date.now();

  private readonly segHasher = new Sha256();
  private segIdx: number;
  private rxSegIdx: number;
  private rxSegStart: number;
  private rxSegBytes = 0;
  private _confirmedOffset: number;
  private receivedBytes: number;
  private expectedSeq = 0;
  private lastReceivedSeq = -1;
  private lastAckedSeq = -1;
  private unackedCount = 0;
  private eofAckSent = false;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private readonly completedSegs = new Map<number, CompletedSegRecord>();
  private readonly pendingSegHashes = new Map<number, SegHashRecord>();
  private finalSegVerified = false;
  private eofQueued = false;
  private eofReceived = false;
  private doneData?: Record<string, unknown>;
  private closing = false;
  private finished = false;
  private writeChain: Promise<void> = Promise.resolve();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private finishResolve!: (res: GetFileResult) => void;
  private finishReject!: (err: Error) => void;
  private readonly finishPromise: Promise<GetFileResult>;

  constructor(opts: {
    streamId: number;
    xferId: string;
    sink: FileSink;
    startOffset?: number;
    expectedSize?: number;
    expectedMtimeMs?: number;
    segmentSize?: number;
    ackInterval?: number;
    autoAbortSink?: boolean;
    sendAck: (frame: FrameInput) => void;
    sendEvent: (op: string, data: Record<string, unknown>) => void;
    onProgress?: (ev: FileProgressEvent) => void;
    idleTimeoutMs?: number;
  }) {
    this.streamId = opts.streamId;
    this.xferId = opts.xferId;
    this.sink = opts.sink;
    this.startOffset = Math.max(0, opts.startOffset ?? 0);
    this.expectedSize = opts.expectedSize;
    this.expectedMtimeMs = opts.expectedMtimeMs;
    this.segmentSize = Math.max(
      4096,
      Math.min(32 * 1024 * 1024, opts.segmentSize ?? DEFAULT_STREAM_SEGMENT_SIZE),
    );
    this.ackInterval = Math.max(1, opts.ackInterval ?? 8);
    this.autoAbortSink = opts.autoAbortSink ?? true;
    this.sendAck = opts.sendAck;
    this.sendEvent = opts.sendEvent;
    this.onProgress = opts.onProgress;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30000;

    this._confirmedOffset = this.startOffset;
    this.receivedBytes = this.startOffset;
    this.segIdx = Math.floor(this.startOffset / this.segmentSize);
    this.rxSegIdx = this.segIdx;
    this.rxSegStart = this.startOffset;

    this.finishPromise = new Promise<GetFileResult>((resolve, reject) => {
      this.finishResolve = resolve;
      this.finishReject = reject;
    });
    this.finishPromise.catch(() => {});
    this.resetIdleTimer();
  }

  get confirmedOffset(): number {
    return this._confirmedOffset;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.finished) return;
    this.idleTimer = setTimeout(() => {
      this.fail(new OpsletError(ErrorCode.TIMEOUT, "file download idle timeout"));
    }, this.idleTimeoutMs);
  }

  private clearTimers(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  private sendCumulativeAck(isEof: boolean): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
    if (this.finished || this.lastReceivedSeq < 0) return;
    if (isEof) {
      if (this.eofAckSent) return;
      this.eofAckSent = true;
    } else if (this.lastReceivedSeq <= this.lastAckedSeq) {
      return;
    }
    try {
      this.sendAck({
        kind: StreamKind.FILE_ACK,
        streamId: this.streamId,
        seq: this.lastReceivedSeq,
        flags: FLAG_ACK | (isEof ? FLAG_EOF : 0),
      });
      this.lastAckedSeq = this.lastReceivedSeq;
      this.unackedCount = 0;
    } catch (err) {
      this.fail(
        new OpsletError(
          ErrorCode.INTERNAL_ERROR,
          `failed to send FILE_ACK: ${(err as Error).message}`,
        ),
      );
    }
  }

  private armAckTimer(): void {
    if (this.ackTimer || this.finished) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined;
      if (!this.finished && this.unackedCount > 0) {
        this.sendCumulativeAck(false);
      }
    }, CUMULATIVE_ACK_TIMER_MS);
  }

  fail(err: OpsletError): void {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    this.completedSegs.clear();
    this.pendingSegHashes.clear();
    if (this.autoAbortSink) {
      void this.sink.abort().catch(() => {});
    }
    this.finishReject(err);
  }

  private verifyReadySegments(): boolean {
    while (!this.finished) {
      const comp = this.completedSegs.get(this.segIdx);
      const rec = this.pendingSegHashes.get(this.segIdx);
      if (!comp || !rec) break;

      this.completedSegs.delete(this.segIdx);
      this.pendingSegHashes.delete(this.segIdx);
      if (rec.offset !== comp.offset || rec.len !== comp.len || rec.eof !== comp.eof) {
        this.fail(
          new OpsletError(
            ErrorCode.CHECKSUM_MISMATCH,
            `segment ${this.segIdx} boundary mismatch: expected offset=${comp.offset} len=${comp.len} eof=${comp.eof}, got offset=${rec.offset} len=${rec.len} eof=${rec.eof}`,
            "file.get",
          ),
        );
        return false;
      }

      if (!ctEqual(comp.sha256, rec.sha256)) {
        this.fail(
          new OpsletError(
            ErrorCode.CHECKSUM_MISMATCH,
            `segment ${this.segIdx} SHA-256 mismatch: expected ${rec.sha256}, got ${comp.sha256}`,
            "file.get",
          ),
        );
        return false;
      }

      this._confirmedOffset = comp.offset + comp.len;
      try {
        this.sendEvent("file.seg.ack", {
          xfer_id: this.xferId,
          stream_id: this.streamId,
          seg_idx: this.segIdx,
          confirmed_offset: this._confirmedOffset,
        });
      } catch (err) {
        this.fail(
          new OpsletError(
            ErrorCode.INTERNAL_ERROR,
            `failed to send file.seg.ack: ${(err as Error).message}`,
          ),
        );
        return false;
      }

      this.segIdx += 1;

      if (comp.eof) {
        if (this.expectedSize !== undefined && this._confirmedOffset !== this.expectedSize) {
          this.fail(
            new OpsletError(
              ErrorCode.CHECKSUM_MISMATCH,
              `download size mismatch: expected ${this.expectedSize}, got ${this._confirmedOffset}`,
              "file.get",
            ),
          );
          return false;
        }
        this.sendCumulativeAck(true);
        if (this.finished) return false;
        this.finalSegVerified = true;
        break;
      }
    }
    return !this.finished;
  }

  private async tryComplete(): Promise<void> {
    if (
      this.finished ||
      this.closing ||
      !this.eofReceived ||
      !this.doneData ||
      !this.finalSegVerified ||
      this.completedSegs.size > 0 ||
      this.rxSegBytes > 0
    ) {
      return;
    }

    const doneSize =
      typeof this.doneData.size === "number" ? this.doneData.size : this.receivedBytes;
    if (this.expectedSize !== undefined && doneSize !== this.expectedSize) {
      this.fail(
        new OpsletError(
          ErrorCode.CONFLICT,
          `remote file size changed during download: expected ${this.expectedSize}, got ${doneSize}`,
          "file.get",
        ),
      );
      return;
    }
    if (this.receivedBytes !== doneSize) {
      this.fail(
        new OpsletError(
          ErrorCode.CHECKSUM_MISMATCH,
          `download size mismatch: expected ${doneSize}, got ${this.receivedBytes}`,
          "file.get",
        ),
      );
      return;
    }
    if (
      this.expectedMtimeMs !== undefined &&
      typeof this.doneData.mtime_ms === "number" &&
      this.doneData.mtime_ms !== this.expectedMtimeMs
    ) {
      this.fail(
        new OpsletError(
          ErrorCode.CONFLICT,
          "remote source file modified during download (mtime mismatch)",
          "file.get",
        ),
      );
      return;
    }

    this.closing = true;
    this.clearTimers();
    try {
      await this.sink.close();
    } catch (err) {
      this.closing = false;
      this.fail(
        new OpsletError(
          ErrorCode.INTERNAL_ERROR,
          `failed to finalize local file: ${(err as Error).message}`,
          "file.get",
        ),
      );
      return;
    }

    if (this.finished) return;
    this.finished = true;

    const elapsedSec = Math.max((Date.now() - this.startTs) / 1000, 0.001);
    this.onProgress?.({
      phase: "done",
      loaded: this.receivedBytes,
      total: this.expectedSize ?? this.receivedBytes,
      speedBps: (this.receivedBytes - this.startOffset) / elapsedSec,
      transport: "ws",
    });

    const blob = this.sink.toBlob ? this.sink.toBlob() : undefined;
    this.finishResolve({
      blob,
      savedToDisk: blob === undefined,
      size: this.receivedBytes,
      verified: true,
      transport: "ws",
      xferId: this.xferId,
    });
  }

  onChunk(frame: Frame): void {
    if (this.finished || this.closing) return;
    this.resetIdleTimer();

    if ((frame.flags & FLAG_ERR) !== 0) {
      const msg = frame.payload.byteLength > 0 ? utf8Decode(frame.payload) : "stream error";
      this.fail(new OpsletError(ErrorCode.INTERNAL_ERROR, msg));
      return;
    }

    if (this.eofReceived || this.eofQueued) {
      this.fail(new OpsletError(ErrorCode.BAD_REQUEST, "unexpected chunk after EOF", "file.get"));
      return;
    }

    if (frame.seq !== this.expectedSeq) {
      try {
        this.sendAck({
          kind: StreamKind.FILE_ACK,
          streamId: this.streamId,
          seq: frame.seq,
          flags: FLAG_ERR,
        });
      } catch {
        // ignore send failure
      }
      this.fail(
        new OpsletError(
          ErrorCode.BAD_REQUEST,
          `out-of-order chunk seq: expected ${this.expectedSeq}, got ${frame.seq}`,
        ),
      );
      return;
    }
    this.expectedSeq += 1;
    if ((frame.flags & FLAG_EOF) !== 0) {
      this.eofQueued = true;
    }

    this.writeChain = this.writeChain
      .then(async () => {
        if (this.finished || this.closing) return;
        if (this.eofReceived) {
          this.fail(
            new OpsletError(ErrorCode.BAD_REQUEST, "unexpected chunk after EOF", "file.get"),
          );
          return;
        }
        this.resetIdleTimer();

        if (this.completedSegs.size >= MAX_PENDING_SEG_HASHES) {
          this.fail(
            new OpsletError(
              ErrorCode.BAD_REQUEST,
              "too many unverified completed segments pending hash",
              "file.get",
            ),
          );
          return;
        }
        if (
          frame.payload.byteLength > 0 &&
          this.rxSegBytes + frame.payload.byteLength > this.segmentSize
        ) {
          this.fail(
            new OpsletError(ErrorCode.BAD_REQUEST, "chunk crosses segment boundary", "file.get"),
          );
          return;
        }

        if (frame.payload.byteLength > 0) {
          if (
            this.sink.maxBytes !== undefined &&
            this.receivedBytes + frame.payload.byteLength > this.sink.maxBytes
          ) {
            try {
              this.sendAck({
                kind: StreamKind.FILE_ACK,
                streamId: this.streamId,
                seq: frame.seq,
                flags: FLAG_ERR,
              });
            } catch {
              // ignore
            }
            this.fail(
              makeDownloadSizeLimitError(
                this.receivedBytes + frame.payload.byteLength,
                this.sink.maxBytes,
              ),
            );
            return;
          }
          try {
            await this.sink.write(frame.payload);
          } catch (err) {
            this.fail(
              err instanceof OpsletError
                ? err
                : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message, "file.get"),
            );
            return;
          }
          if (this.finished) return;
          this.segHasher.update(frame.payload);
          this.rxSegBytes += frame.payload.byteLength;
          this.receivedBytes += frame.payload.byteLength;
        }

        const isEof = (frame.flags & FLAG_EOF) !== 0;
        const segCompleted = this.rxSegBytes >= this.segmentSize || isEof;
        if (segCompleted) {
          this.completedSegs.set(this.rxSegIdx, {
            offset: this.rxSegStart,
            len: this.rxSegBytes,
            sha256: this.segHasher.digestHex(),
            eof: isEof,
          });
          this.rxSegIdx += 1;
          this.rxSegStart = this.receivedBytes;
          this.rxSegBytes = 0;
          this.segHasher.reset();
        }

        this.lastReceivedSeq = frame.seq;
        this.unackedCount += 1;

        if (isEof) {
          this.eofReceived = true;
        }
        if (isEof || segCompleted || this.unackedCount >= this.ackInterval) {
          this.sendCumulativeAck(false);
        } else {
          this.armAckTimer();
        }

        if (this.finished) return;

        const elapsedSec = Math.max((Date.now() - this.startTs) / 1000, 0.001);
        this.onProgress?.({
          phase: isEof ? "verifying" : "transferring",
          loaded: this.receivedBytes,
          total: this.expectedSize,
          speedBps: (this.receivedBytes - this.startOffset) / elapsedSec,
          transport: "ws",
        });

        if (!this.verifyReadySegments()) return;
        await this.tryComplete();
      })
      .catch((err) => {
        this.fail(
          err instanceof OpsletError
            ? err
            : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message, "file.get"),
        );
      });
  }

  onSegHash(data: Record<string, unknown>): void {
    if (this.finished || this.closing) return;
    this.resetIdleTimer();
    const segIdx = typeof data.seg_idx === "number" ? data.seg_idx : -1;
    const offset = typeof data.offset === "number" ? data.offset : -1;
    const len = typeof data.len === "number" ? data.len : -1;
    const sha256 = typeof data.sha256 === "string" ? data.sha256.trim().toLowerCase() : "";
    const eof = Boolean(data.eof);
    if (segIdx < 0 || offset < 0 || len < 0 || sha256.length !== 64) {
      this.fail(new OpsletError(ErrorCode.BAD_REQUEST, "invalid file.seg.hash payload", "file.get"));
      return;
    }

    this.writeChain = this.writeChain
      .then(async () => {
        if (this.finished || this.closing) return;
        if (segIdx < this.segIdx) return;
        if (
          this.pendingSegHashes.size >= MAX_PENDING_SEG_HASHES &&
          !this.pendingSegHashes.has(segIdx)
        ) {
          this.fail(
            new OpsletError(
              ErrorCode.BAD_REQUEST,
              "too many out-of-order file.seg.hash events",
              "file.get",
            ),
          );
          return;
        }
        this.pendingSegHashes.set(segIdx, { segIdx, offset, len, sha256, eof });
        if (!this.verifyReadySegments()) return;
        await this.tryComplete();
      })
      .catch((err) => {
        this.fail(
          err instanceof OpsletError
            ? err
            : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message, "file.get"),
        );
      });
  }

  onDone(data: Record<string, unknown>): void {
    if (this.finished || this.closing) return;
    this.resetIdleTimer();
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.finished || this.closing) return;
        this.doneData = data;
        if (!this.verifyReadySegments()) return;
        await this.tryComplete();
      })
      .catch((err) => {
        this.fail(
          err instanceof OpsletError
            ? err
            : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message, "file.get"),
        );
      });
  }

  onAbort(data: Record<string, unknown>): void {
    if (this.closing) return;
    const code = typeof data.code === "number" ? data.code : ErrorCode.INTERNAL_ERROR;
    const reason = typeof data.reason === "string" ? data.reason : "transfer aborted";
    this.fail(new OpsletError(code, reason, "file.abort"));
  }

  onDisconnect(reason = "connection closed during file download"): void {
    if (this.closing) return;
    this.fail(new OpsletError(ErrorCode.INTERNAL_ERROR, reason));
  }

  drain(): Promise<void> {
    return this.writeChain.then(
      () => undefined,
      () => undefined,
    );
  }

  wait(): Promise<GetFileResult> {
    return this.finishPromise;
  }
}
