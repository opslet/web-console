// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ErrorCode, type FrameInput, OpsletError } from "../proto/protocol.ts";
import { type FileSink, MemoryBlobSink } from "./fileSink.ts";
import type { BrowserStreamMux } from "./streamMux.ts";
import {
  type ActiveTransport,
  type FileProgressEvent,
  type GetFileOptions,
  type GetFileResult,
  makeDownloadSizeLimitError,
  MAX_BROWSER_DOWNLOAD_BYTES,
  type NodeInfo,
  type PutFileOptions,
  type PutFileResult,
  requirePositiveStreamId,
} from "./types.ts";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  DEFAULT_STREAM_SEGMENT_SIZE,
  DEFAULT_STREAM_WINDOW,
  WsFileReceiver,
  WsFileSender,
} from "./wsFileXfer.ts";

export interface StreamFileTransferContext {
  readonly mux: BrowserStreamMux;
  getActiveTransport(): ActiveTransport | undefined;
  getInfo(): NodeInfo | undefined;
  isManualClose(): boolean;
  isStreamReady(): boolean;
  waitForReconnectOrConnect(
    consecutiveFailures: number,
    signal?: AbortSignal,
    maxDelayMs?: number,
  ): Promise<void>;
  rpc(
    op: string,
    data: Record<string, unknown>,
    opts?: {
      timeoutMs?: number;
      onReply?: (data: Record<string, unknown>) => void;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  sendStreamFrame(frame: FrameInput): void;
  sendControlEvent(op: string, data: Record<string, unknown>): void;
}

function isResumableStreamError(
  err: unknown,
  isManualClose: boolean,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted || isManualClose) return false;
  if (err instanceof OpsletError) {
    if (err.code === ErrorCode.BAD_REQUEST) {
      const low = err.msg.toLowerCase();
      return low.includes("out-of-order") || low.includes("segment");
    }
    if (
      err.code === ErrorCode.UNAUTHORIZED ||
      err.code === ErrorCode.FORBIDDEN ||
      err.code === ErrorCode.NOT_FOUND ||
      err.code === ErrorCode.CONFLICT ||
      err.code === ErrorCode.NOT_SUPPORTED
    ) {
      return false;
    }
    if (err.msg.toLowerCase().includes("cancelled")) return false;
    return true;
  }
  return true;
}

export async function putFileStream(
  ctx: StreamFileTransferContext,
  file: Blob,
  opts: PutFileOptions,
): Promise<PutFileResult> {
  if (opts.signal?.aborted) {
    throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put");
  }
  const total = file.size;
  const initialMtime =
    typeof File !== "undefined" && file instanceof File ? Math.trunc(file.lastModified) : undefined;
  const maxConsecutiveFailures = 10;
  let consecutiveFailures = 0;
  let bestConfirmed = 0;
  let resumeId = opts.resumeId;
  let lastErr: unknown;

  while (true) {
    let sender: WsFileSender | undefined;
    try {
      if (consecutiveFailures > 0) {
        await ctx.waitForReconnectOrConnect(
          consecutiveFailures,
          opts.signal,
          opts.timeoutMs ?? 30000,
        );
      }
      const transferTransport: ActiveTransport =
        ctx.getActiveTransport() === "mqtt" ? "mqtt" : "ws";
      const info = ctx.getInfo();
      const reqChunk = opts.chunkSize ?? info?.limits.chunk_size ?? DEFAULT_STREAM_CHUNK_SIZE;
      const reqSegment = opts.segmentSize ?? DEFAULT_STREAM_SEGMENT_SIZE;
      const reqWindow = opts.window ?? info?.limits.window ?? DEFAULT_STREAM_WINDOW;

      const initPayload: Record<string, unknown> = {
        path: opts.remotePath,
        size: total,
        chunk_size: reqChunk,
        segment_size: reqSegment,
        window: reqWindow,
        overwrite: opts.overwrite ?? true,
      };
      if (opts.mode !== undefined) initPayload.mode = opts.mode;
      if (initialMtime !== undefined) initPayload.mtime_ms = initialMtime;
      if (resumeId) initPayload.resume_id = resumeId;

      await ctx.rpc("file.put.init", initPayload, {
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onReply: (data) => {
          const sid = requirePositiveStreamId(data.stream_id, "file.put.init");
          const xferId = String(data.xfer_id ?? "");
          if (typeof data.resume_id === "string" && data.resume_id) {
            resumeId = data.resume_id;
          }
          const chunkSize = Number(data.chunk_size ?? reqChunk);
          const segSize = Number(data.segment_size ?? reqSegment);
          const win = Number(data.window ?? reqWindow);
          const startOffset =
            typeof data.offset === "number" && Number.isSafeInteger(data.offset)
              ? data.offset
              : 0;
          sender = new WsFileSender({
            streamId: sid,
            xferId,
            chunkSize,
            segmentSize: segSize,
            window: win,
            startOffset,
            ackTimeoutMs: opts.timeoutMs ?? 30000,
            sendEvent: (op, evData) => ctx.sendControlEvent(op, evData),
          });
          ctx.mux.registerSender(sid, sender);
          ctx.mux.flushEarly(sid);
        },
      });

      const activeSender = sender!;
      const mappedProgress = opts.onProgress
        ? (ev: FileProgressEvent) => opts.onProgress!({ ...ev, transport: transferTransport })
        : undefined;

      const result = await activeSender.sendBlob(
        file,
        (f) => ctx.sendStreamFrame(f),
        mappedProgress,
        opts.signal,
        { size: total, mtimeMs: initialMtime },
      );
      return { ...result, resumeId, transport: transferTransport };
    } catch (err) {
      lastErr = err;
      if (sender && sender.confirmedOffset > bestConfirmed) {
        bestConfirmed = sender.confirmedOffset;
        consecutiveFailures = 0;
      }
      consecutiveFailures += 1;
      const effMaxFails = bestConfirmed > 0 ? maxConsecutiveFailures : 3;
      const canResume =
        Boolean(resumeId) &&
        consecutiveFailures < effMaxFails &&
        isResumableStreamError(err, ctx.isManualClose(), opts.signal);
      // Only send file.abort on fatal/user-cancelled failure so resumable sessions stay alive on agent
      if (!canResume && (sender || resumeId) && ctx.isStreamReady()) {
        const abortPayload: Record<string, unknown> = {
          xfer_id: sender?.xferId ?? "",
          stream_id: sender?.streamId ?? 0,
          reason: ((err as Error).message || "upload aborted").slice(0, 200),
        };
        if (resumeId) abortPayload.resume_id = resumeId;
        try {
          ctx.sendControlEvent("file.abort", abortPayload);
        } catch {
          // best-effort
        }
      }
      if (!canResume) {
        throw err;
      }
    } finally {
      if (sender) {
        ctx.mux.closeStream(sender.streamId);
      }
    }
  }

  throw lastErr ?? new OpsletError(ErrorCode.INTERNAL_ERROR, "file upload failed", "file.put");
}

export async function getFileStream(
  ctx: StreamFileTransferContext,
  opts: GetFileOptions,
): Promise<GetFileResult> {
  if (opts.signal?.aborted) {
    throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
  }
  const maxBytes =
    opts.maxBytes !== undefined && opts.maxBytes > 0
      ? opts.maxBytes
      : MAX_BROWSER_DOWNLOAD_BYTES;
  const sink: FileSink = opts.sink ?? new MemoryBlobSink(maxBytes);
  const maxConsecutiveFailures = 10;
  let consecutiveFailures = 0;
  let resumeOffset = 0;
  let baselineSize: number | undefined;
  let baselineMtimeMs: number | undefined;
  let lastErr: unknown;

  try {
    while (true) {
      let receiver: WsFileReceiver | undefined;
      let abortSent = false;

      const sendAbortByIds = (xferId: string, streamId: number, reason: string) => {
        if (abortSent) return;
        abortSent = true;
        if (ctx.isStreamReady()) {
          try {
            ctx.sendControlEvent("file.abort", {
              xfer_id: xferId,
              stream_id: streamId,
              reason: (reason || "download aborted").slice(0, 200),
            });
          } catch {
            // best-effort
          }
        }
      };

      const onAbortSignal = () => {
        if (receiver) {
          receiver.fail(new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user"));
          sendAbortByIds(receiver.xferId, receiver.streamId, "user cancelled");
        }
      };
      opts.signal?.addEventListener("abort", onAbortSignal, { once: true });

      const prevConfirmed = resumeOffset;
      try {
        if (consecutiveFailures > 0) {
          await ctx.waitForReconnectOrConnect(
            consecutiveFailures,
            opts.signal,
            opts.timeoutMs ?? 30000,
          );
          if (resumeOffset === 0) {
            baselineSize = undefined;
            baselineMtimeMs = undefined;
          }
          if (sink.bytesWritten !== resumeOffset) {
            await sink.truncateAndSeek(resumeOffset);
          }
        }
        const transferTransport: ActiveTransport =
          ctx.getActiveTransport() === "mqtt" ? "mqtt" : "ws";
        const info = ctx.getInfo();
        const reqChunk = opts.chunkSize ?? info?.limits.chunk_size ?? DEFAULT_STREAM_CHUNK_SIZE;
        const reqSegment = opts.segmentSize ?? DEFAULT_STREAM_SEGMENT_SIZE;
        const reqWindow = opts.window ?? info?.limits.window ?? DEFAULT_STREAM_WINDOW;

        const initPayload: Record<string, unknown> = {
          path: opts.remotePath,
          offset: resumeOffset,
          chunk_size: reqChunk,
          segment_size: reqSegment,
          window: reqWindow,
        };
        if (resumeOffset > 0 && baselineSize !== undefined) {
          initPayload.expected_size = baselineSize;
        }
        if (resumeOffset > 0 && baselineMtimeMs !== undefined) {
          initPayload.expected_mtime_ms = baselineMtimeMs;
        }

        await ctx.rpc("file.get.init", initPayload, {
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          onReply: (data) => {
            const sid = requirePositiveStreamId(data.stream_id, "file.get.init");
            const xferId = String(data.xfer_id ?? "");
            const size = typeof data.size === "number" ? data.size : undefined;
            const mtimeMs = typeof data.mtime_ms === "number" ? data.mtime_ms : undefined;
            const segSize = Number(data.segment_size ?? reqSegment);
            const ackInterval = Number(data.ack_interval ?? Math.max(1, Math.floor(reqWindow / 2)));
            const serverOffset =
              typeof data.offset === "number" && Number.isSafeInteger(data.offset)
                ? data.offset
                : resumeOffset;

            if (serverOffset !== resumeOffset) {
              const offErr = new OpsletError(
                ErrorCode.BAD_REQUEST,
                `unexpected resume offset: expected ${resumeOffset}, got ${serverOffset}`,
                "file.get.init",
              );
              sendAbortByIds(xferId, sid, offErr.message);
              ctx.mux.closeStream(sid);
              throw offErr;
            }

            if (size !== undefined && sink.maxBytes !== undefined && size > sink.maxBytes) {
              const limitErr = makeDownloadSizeLimitError(size, sink.maxBytes);
              sendAbortByIds(xferId, sid, limitErr.message);
              ctx.mux.closeStream(sid);
              throw limitErr;
            }
            if (resumeOffset > 0) {
              if (baselineSize !== undefined && size !== undefined && size !== baselineSize) {
                const chgErr = new OpsletError(
                  ErrorCode.CONFLICT,
                  "remote file size changed before resume",
                  "file.get.init",
                );
                sendAbortByIds(xferId, sid, chgErr.message);
                ctx.mux.closeStream(sid);
                throw chgErr;
              }
              if (
                baselineMtimeMs !== undefined &&
                mtimeMs !== undefined &&
                mtimeMs !== baselineMtimeMs
              ) {
                const chgErr = new OpsletError(
                  ErrorCode.CONFLICT,
                  "remote file modified before resume",
                  "file.get.init",
                );
                sendAbortByIds(xferId, sid, chgErr.message);
                ctx.mux.closeStream(sid);
                throw chgErr;
              }
            }
            if (baselineSize === undefined && size !== undefined) {
              baselineSize = size;
            }
            if (baselineMtimeMs === undefined && mtimeMs !== undefined) {
              baselineMtimeMs = mtimeMs;
            }

            receiver = new WsFileReceiver({
              streamId: sid,
              xferId,
              sink,
              startOffset: serverOffset,
              expectedSize: size,
              expectedMtimeMs: baselineMtimeMs,
              segmentSize: segSize,
              ackInterval,
              autoAbortSink: false,
              sendAck: (f) => ctx.sendStreamFrame(f),
              sendEvent: (op, evData) => ctx.sendControlEvent(op, evData),
              onProgress: opts.onProgress
                ? (ev) => opts.onProgress!({ ...ev, transport: transferTransport })
                : undefined,
              idleTimeoutMs: opts.timeoutMs ?? 30000,
            });
            ctx.mux.registerReceiver(sid, receiver);
            if (opts.signal?.aborted) {
              receiver.fail(
                new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user"),
              );
              sendAbortByIds(xferId, sid, "user cancelled");
              return;
            }
            ctx.mux.flushEarly(sid);
          },
        });

        const activeReceiver = receiver!;
        const result = await activeReceiver.wait();
        return { ...result, transport: transferTransport };
      } catch (err) {
        lastErr = err;
        if (receiver) {
          receiver.fail(
            err instanceof OpsletError
              ? err
              : new OpsletError(ErrorCode.INTERNAL_ERROR, (err as Error).message || "download interrupted"),
          );
          await receiver.drain();
          resumeOffset = receiver.confirmedOffset;
          sendAbortByIds(
            receiver.xferId,
            receiver.streamId,
            (err as Error).message || "download interrupted",
          );
        }
        if (resumeOffset > prevConfirmed) {
          consecutiveFailures = 0;
        }
        consecutiveFailures += 1;
        const effMaxFails = resumeOffset > 0 ? maxConsecutiveFailures : 3;
        const canResume =
          sink.isSeekable &&
          consecutiveFailures < effMaxFails &&
          isResumableStreamError(err, ctx.isManualClose(), opts.signal);
        if (!canResume) {
          throw err;
        }
      } finally {
        opts.signal?.removeEventListener("abort", onAbortSignal);
        if (receiver) {
          ctx.mux.closeStream(receiver.streamId);
        }
      }
    }

    throw lastErr ?? new OpsletError(ErrorCode.INTERNAL_ERROR, "file download failed", "file.get");
  } catch (err) {
    await sink.abort().catch(() => {});
    throw err;
  }
}
