// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ErrorCode, OpsletError } from "../proto/protocol.ts";
import { makeDownloadSizeLimitError, MAX_BROWSER_DOWNLOAD_BYTES } from "./types.ts";

/**
 * Abstract download destination allowing either streaming directly to disk
 * (via File System Access API) or buffering in memory as a fallback.
 */
export interface FileSink {
  readonly isSeekable: boolean;
  readonly bytesWritten: number;
  readonly maxBytes?: number;
  write(chunk: Uint8Array): Promise<void>;
  truncateAndSeek(offset: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  toBlob?(): Blob;
}

export interface FileSystemWritableStreamLike {
  write(data: Uint8Array | ArrayBuffer | Blob | string): Promise<void>;
  truncate(size: number): Promise<void>;
  seek(position: number): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableStreamLike>;
}

type ShowSaveFilePickerFn = (options?: {
  suggestedName?: string;
}) => Promise<FileSystemFileHandleLike>;

function getSaveFilePicker(): ShowSaveFilePickerFn | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as { showSaveFilePicker?: unknown };
  return typeof w.showSaveFilePicker === "function"
    ? (w.showSaveFilePicker as ShowSaveFilePickerFn)
    : undefined;
}

export function supportsFileSystemAccess(): boolean {
  return getSaveFilePicker() !== undefined;
}

/**
 * In-memory Blob sink used when File System Access API is unavailable
 * (e.g. Firefox, Safari, or non-secure HTTP origins). Enforces a safety cap
 * (default 256 MiB) to avoid browser tab OOM.
 */
export class MemoryBlobSink implements FileSink {
  readonly isSeekable = true;
  readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private _bytesWritten = 0;
  private closed = false;

  constructor(maxBytes: number = MAX_BROWSER_DOWNLOAD_BYTES) {
    this.maxBytes = maxBytes > 0 ? maxBytes : MAX_BROWSER_DOWNLOAD_BYTES;
  }

  get bytesWritten(): number {
    return this._bytesWritten;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.closed) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download sink is already closed", "file.get");
    }
    if (chunk.byteLength === 0) return;
    if (this._bytesWritten + chunk.byteLength > this.maxBytes) {
      throw makeDownloadSizeLimitError(this._bytesWritten + chunk.byteLength, this.maxBytes);
    }
    this.chunks.push(chunk);
    this._bytesWritten += chunk.byteLength;
  }

  async truncateAndSeek(offset: number): Promise<void> {
    if (this.closed) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download sink is already closed", "file.get");
    }
    if (offset < 0 || offset > this._bytesWritten) {
      throw new OpsletError(
        ErrorCode.BAD_REQUEST,
        `invalid sink rollback offset ${offset} (written=${this._bytesWritten})`,
        "file.get",
      );
    }
    if (offset === this._bytesWritten) return;
    if (offset === 0) {
      this.chunks.length = 0;
      this._bytesWritten = 0;
      return;
    }
    const kept: Uint8Array[] = [];
    let rem = offset;
    for (const c of this.chunks) {
      if (rem <= 0) break;
      if (c.byteLength <= rem) {
        kept.push(c);
        rem -= c.byteLength;
      } else {
        kept.push(c.subarray(0, rem));
        rem = 0;
      }
    }
    this.chunks = kept;
    this._bytesWritten = offset;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async abort(): Promise<void> {
    this.closed = true;
    this.chunks.length = 0;
    this._bytesWritten = 0;
  }

  toBlob(): Blob {
    const blob = new Blob(this.chunks as BlobPart[], { type: "application/octet-stream" });
    this.chunks.length = 0;
    return blob;
  }
}

/**
 * Streaming disk sink backed by FileSystemWritableFileStream.
 * Bypasses the 256 MiB browser memory limit and supports multi-tens-of-GB downloads.
 */
export class FileSystemSink implements FileSink {
  readonly isSeekable = true;
  readonly maxBytes = undefined;
  private readonly writable: FileSystemWritableStreamLike;
  private _bytesWritten = 0;
  private closed = false;
  private opChain: Promise<void> = Promise.resolve();

  constructor(writable: FileSystemWritableStreamLike) {
    this.writable = writable;
  }

  get bytesWritten(): number {
    return this._bytesWritten;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  write(chunk: Uint8Array): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download sink is already closed", "file.get");
      }
      if (chunk.byteLength === 0) return;
      await this.writable.write(chunk);
      this._bytesWritten += chunk.byteLength;
    });
  }

  truncateAndSeek(offset: number): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download sink is already closed", "file.get");
      }
      if (offset < 0) {
        throw new OpsletError(
          ErrorCode.BAD_REQUEST,
          `invalid sink rollback offset ${offset}`,
          "file.get",
        );
      }
      await this.writable.truncate(offset);
      await this.writable.seek(offset);
      this._bytesWritten = offset;
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      this.closed = true;
      await this.writable.close();
    });
  }

  abort(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      this.closed = true;
      try {
        await this.writable.abort();
      } catch {
        // best-effort cleanup
      }
    });
  }
}

export type SavePickerOutcome =
  | { kind: "sink"; sink: FileSystemSink }
  | { kind: "cancelled" }
  | { kind: "unsupported" };

/**
 * Prompt the user for a local save location using File System Access API.
 * Must be invoked directly inside a user gesture (click handler).
 */
export async function pickFileSystemSink(suggestedName: string): Promise<SavePickerOutcome> {
  const picker = getSaveFilePicker();
  if (!picker) {
    return { kind: "unsupported" };
  }
  let handle: FileSystemFileHandleLike;
  try {
    handle = await picker({ suggestedName });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") {
      return { kind: "cancelled" };
    }
    if (name === "SecurityError" || name === "NotAllowedError" || name === "TypeError") {
      // Cross-origin / insecure context / browser block -> fall back to Blob download
      return { kind: "unsupported" };
    }
    throw err;
  }
  const writable = await handle.createWritable();
  return { kind: "sink", sink: new FileSystemSink(writable) };
}
