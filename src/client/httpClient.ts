// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  ErrorCode,
  type Envelope,
  makeReqEnvelope,
  OpsletError,
  parseEnvelope,
  serializeEnvelope,
  utf8Decode,
  utf8Encode,
} from "../proto/protocol.ts";
import {
  adjustedWallMs,
  buildHttpReqHeaders,
  ChaCha20Stream,
  chacha20Xor,
  ctEqual,
  deriveHttpReqKey,
  deriveHttpRespKey,
  EMPTY_SHA256_HEX,
  genNonceHex,
  parseU64Strict,
  sha256BytesHex,
  verifyHttpResp,
  wallMs,
} from "../proto/sec.ts";
import { Sha256, sha256BufferHex } from "../proto/sha256.ts";
import { type FileSink, MemoryBlobSink } from "./fileSink.ts";
import {
  type FileProgressEvent,
  type GetFileOptions,
  type GetFileResult,
  makeDownloadSizeLimitError,
  MAX_BROWSER_DOWNLOAD_BYTES,
  parseContentRangeHeader,
  parseHttpFileError,
  type PutFileOptions,
  type PutFileResult,
} from "./types.ts";

const HTTP_UPLOAD_SEGMENT_BYTES = 16 * 1024 * 1024; // 16 MiB
const HTTP_DOWNLOAD_RANGE_BYTES = 16 * 1024 * 1024; // 16 MiB
const HTTP_SEG_MAX_RETRIES = 3;

function sleepAbortable(ms: number, signal?: AbortSignal, cancelMsg = "transfer cancelled by user"): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new OpsletError(ErrorCode.INTERNAL_ERROR, cancelMsg));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new OpsletError(ErrorCode.INTERNAL_ERROR, cancelMsg));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface LinkedAbortSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

function linkAbortSignals(primary: AbortSignal, secondary?: AbortSignal): LinkedAbortSignal {
  if (!secondary || primary === secondary) {
    return { signal: primary, cleanup: () => {} };
  }
  const ac = new AbortController();
  if (primary.aborted || secondary.aborted) {
    ac.abort();
    return { signal: ac.signal, cleanup: () => {} };
  }
  const cleanup = () => {
    primary.removeEventListener("abort", onAbort);
    secondary.removeEventListener("abort", onAbort);
  };
  const onAbort = () => {
    cleanup();
    ac.abort();
  };
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return { signal: ac.signal, cleanup };
}

interface SignedReqInfo {
  headers: Record<string, string>;
  reqNonce: string;
  reqPath: string;
  rawQuery: string;
}

interface RawHttpResponse {
  status: number;
  bodyBytes: Uint8Array;
  bodySha256: string;
  getHeader: (name: string) => string | null;
}

function isRetryableHttpError(err: unknown): boolean {
  if (err instanceof OpsletError) {
    if (
      err.code === ErrorCode.UNAUTHORIZED ||
      err.code === ErrorCode.FORBIDDEN ||
      err.code === ErrorCode.NOT_FOUND ||
      err.code === ErrorCode.CONFLICT ||
      err.code === ErrorCode.BAD_REQUEST ||
      err.code === ErrorCode.NOT_SUPPORTED
    ) {
      return false;
    }
    if (err.msg.toLowerCase().includes("cancelled")) return false;
    return true;
  }
  return true;
}

/**
 * Signed HTTP client with automatic 401 clock-skew calibration/retry, unified
 * timeout/cancellation management, segmented uploads, and FileSink-backed downloads.
 */
export class SignedHttpClient {
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly getHttpBase: () => string;
  private readonly encrypt: boolean;
  private clockOffsetMs = 0;
  private sessionAbortController = new AbortController();
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeXhrs = new Set<XMLHttpRequest>();

  constructor(token: string, timeoutMs: number, getHttpBase: () => string, encrypt = false) {
    if (!token) {
      throw new OpsletError(ErrorCode.BAD_REQUEST, "authentication token is required");
    }
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.getHttpBase = getHttpBase;
    this.encrypt = Boolean(encrypt);
  }

  abortInFlight(): void {
    const prev = this.sessionAbortController;
    this.sessionAbortController = new AbortController();
    try {
      prev.abort();
    } catch {
      // ignore
    }
    for (const ac of [...this.activeControllers]) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
    this.activeControllers.clear();
    for (const xhr of [...this.activeXhrs]) {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
    }
    this.activeXhrs.clear();
  }

  private encryptReqBytes(plain: Uint8Array, reqNonce: string): Uint8Array {
    if (!this.encrypt || plain.byteLength === 0) return plain;
    const { key, nonce } = deriveHttpReqKey(this.token, reqNonce, "");
    try {
      return chacha20Xor(key, nonce, plain);
    } finally {
      key.fill(0);
      nonce.fill(0);
    }
  }

  private decryptRespBytes(
    wire: Uint8Array,
    reqNonce: string,
    respNonce: string | null,
    op: string,
  ): Uint8Array {
    if (!this.encrypt || wire.byteLength === 0) return wire;
    if (!respNonce) {
      throw new OpsletError(ErrorCode.UNAUTHORIZED, "missing HTTP response nonce", op);
    }
    const { key, nonce } = deriveHttpRespKey(this.token, reqNonce, respNonce, "");
    try {
      return chacha20Xor(key, nonce, wire);
    } finally {
      key.fill(0);
      nonce.fill(0);
    }
  }

  private createRespDecryptStream(
    reqNonce: string,
    respNonce: string | null,
    op: string,
  ): ChaCha20Stream | undefined {
    if (!this.encrypt) return undefined;
    if (!respNonce) {
      throw new OpsletError(ErrorCode.UNAUTHORIZED, "missing HTTP response nonce", op);
    }
    const { key, nonce } = deriveHttpRespKey(this.token, reqNonce, respNonce, "");
    try {
      return new ChaCha20Stream(key, nonce, 0);
    } finally {
      key.fill(0);
      nonce.fill(0);
    }
  }

  private signRequestHeaders(
    method: string,
    urlStr: string,
    contentSha256Hex: string,
    reqNonceHex?: string,
  ): SignedReqInfo {
    const u = new URL(urlStr);
    const reqPath = u.pathname || "/";
    const rawQuery = u.search ? u.search.slice(1) : "";
    const { headers, nonce } = buildHttpReqHeaders(
      this.token,
      method,
      reqPath,
      rawQuery,
      "",
      contentSha256Hex,
      adjustedWallMs(this.clockOffsetMs),
      reqNonceHex,
      this.encrypt,
    );
    return { headers, reqNonce: nonce, reqPath, rawQuery };
  }

  private checkSignedResponse(
    status: number,
    method: string,
    reqPath: string,
    rawQuery: string,
    reqNonce: string,
    getHeader: (name: string) => string | null,
    actualBodySha256Hex: string | undefined,
    op: string,
    allowRetry: boolean,
  ): { retrySkew: boolean; contentSha256: string | null; respNonce: string | null } {
    const vr = verifyHttpResp(
      this.token,
      status,
      method,
      reqPath,
      rawQuery,
      "",
      reqNonce,
      getHeader("X-Opslet-Sig"),
      getHeader("X-Opslet-Ts"),
      getHeader("X-Opslet-Nonce"),
      getHeader("X-Opslet-Content-Sha256"),
      actualBodySha256Hex,
      this.encrypt,
    );
    if (status === 401) {
      if (vr.ok && allowRetry) {
        const srvTs = parseU64Strict(getHeader("X-Opslet-Server-Ts"));
        if (srvTs !== null && vr.respTs !== null && srvTs === vr.respTs) {
          this.clockOffsetMs = srvTs - wallMs();
          return { retrySkew: true, contentSha256: vr.contentSha256, respNonce: vr.respNonce };
        }
      }
      throw new OpsletError(
        ErrorCode.UNAUTHORIZED,
        "unauthorized (check token and encrypt mode)",
        op,
      );
    }
    if (!vr.ok) {
      throw new OpsletError(ErrorCode.UNAUTHORIZED, "invalid HTTP response signature", op);
    }
    return { retrySkew: false, contentSha256: vr.contentSha256, respNonce: vr.respNonce };
  }

  private async runFetchWithRetry<T>(params: {
    method: string;
    urlStr: string;
    plainBody?: Uint8Array;
    extraHeaders?: Record<string, string>;
    timeoutMs: number;
    parentSignal?: AbortSignal;
    sessionSignal?: AbortSignal;
    op: string;
    timeoutMsg: string;
    cancelMsg: string;
    onResponse: (ctx: {
      resp: Response;
      signed: SignedReqInfo;
      attempt: number;
      controller: AbortController;
      isTimedOut: () => boolean;
      armTimer: () => void;
    }) => Promise<{ retry: true } | { retry: false; value: T }>;
  }): Promise<T> {
    const sessionSig = params.sessionSignal ?? this.sessionAbortController.signal;
    const { signal: effectiveSignal, cleanup: cleanupSignal } = linkAbortSignals(
      sessionSig,
      params.parentSignal,
    );
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (effectiveSignal.aborted) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, params.cancelMsg, params.op);
        }
        const reqNonce = genNonceHex();
        const wireBytes =
          params.plainBody !== undefined ? this.encryptReqBytes(params.plainBody, reqNonce) : undefined;
        const contentSha256Hex =
          wireBytes !== undefined && wireBytes.byteLength > 0
            ? sha256BytesHex(wireBytes)
            : EMPTY_SHA256_HEX;
        const signed = this.signRequestHeaders(
          params.method,
          params.urlStr,
          contentSha256Hex,
          reqNonce,
        );
        const controller = new AbortController();
        let timedOut = false;
        this.activeControllers.add(controller);

        const onParentAbort = () => controller.abort();
        if (effectiveSignal.aborted) {
          controller.abort();
        } else {
          effectiveSignal.addEventListener("abort", onParentAbort, { once: true });
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        const armTimer = () => {
          if (timer) clearTimeout(timer);
          if (params.timeoutMs > 0) {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, params.timeoutMs);
          }
        };
        armTimer();

        try {
          const headers: Record<string, string> = {
            ...(params.extraHeaders ?? {}),
            ...signed.headers,
          };
          if (this.encrypt && wireBytes !== undefined && wireBytes.byteLength > 0) {
            headers["Content-Type"] = "application/octet-stream";
          }
          const bodyPayload: BodyInit | undefined =
            wireBytes !== undefined
              ? wireBytes.buffer instanceof ArrayBuffer &&
                wireBytes.byteOffset === 0 &&
                wireBytes.byteLength === wireBytes.buffer.byteLength
                ? wireBytes.buffer
                : new Uint8Array(wireBytes).buffer
              : undefined;
          const resp = await fetch(params.urlStr, {
            method: params.method,
            headers,
            body: bodyPayload,
            signal: controller.signal,
          });
          const outcome = await params.onResponse({
            resp,
            signed,
            attempt,
            controller,
            isTimedOut: () => timedOut,
            armTimer,
          });
          if (outcome.retry) {
            continue;
          }
          return outcome.value;
        } catch (err) {
          if ((err as Error).name === "AbortError") {
            throw new OpsletError(
              timedOut ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
              timedOut ? params.timeoutMsg : params.cancelMsg,
              params.op,
            );
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
          effectiveSignal.removeEventListener("abort", onParentAbort);
          this.activeControllers.delete(controller);
        }
      }

      throw new OpsletError(
        ErrorCode.UNAUTHORIZED,
        "unauthorized (check token and encrypt mode)",
        params.op,
      );
    } finally {
      cleanupSignal();
    }
  }

  private async fetchSignedEnvelope(params: {
    method: string;
    urlStr: string;
    extraHeaders?: Record<string, string>;
    body?: string;
    timeoutMs: number;
    parentSignal?: AbortSignal;
    op: string;
    timeoutMsg: string;
    cancelMsg: string;
    onReply?: (d: Record<string, unknown>) => void;
  }): Promise<Record<string, unknown>> {
    const plainBody = params.body !== undefined ? utf8Encode(params.body) : undefined;
    return this.runFetchWithRetry<Record<string, unknown>>({
      method: params.method,
      urlStr: params.urlStr,
      plainBody,
      extraHeaders: params.extraHeaders,
      timeoutMs: params.timeoutMs,
      parentSignal: params.parentSignal,
      op: params.op,
      timeoutMsg: params.timeoutMsg,
      cancelMsg: params.cancelMsg,
      onResponse: async ({ resp, signed, attempt }) => {
        const raw = new Uint8Array(await resp.arrayBuffer());
        const respCheck = this.checkSignedResponse(
          resp.status,
          params.method,
          signed.reqPath,
          signed.rawQuery,
          signed.reqNonce,
          (name) => resp.headers.get(name),
          sha256BytesHex(raw),
          params.op,
          attempt === 0,
        );
        if (respCheck.retrySkew) {
          return { retry: true };
        }
        const plain = this.decryptRespBytes(raw, signed.reqNonce, respCheck.respNonce, params.op);
        const text = utf8Decode(plain);
        let env: Envelope;
        try {
          env = parseEnvelope(text);
        } catch {
          if (resp.status === 401) {
            throw new OpsletError(
      ErrorCode.UNAUTHORIZED,
      "unauthorized (check token and encrypt mode)",
      params.op,
    );
          }
          throw new OpsletError(
            ErrorCode.INTERNAL_ERROR,
            `HTTP ${resp.status}: ${text.slice(0, 200)}`,
            params.op,
          );
        }
        if (env.err) {
          throw new OpsletError(env.err.code, env.err.msg, env.op);
        }
        const out = env.data ?? {};
        params.onReply?.(out);
        return { retry: false, value: out };
      },
    });
  }

  private async fetchSignedJson(params: {
    method: string;
    urlStr: string;
    bodyObj?: Record<string, unknown>;
    timeoutMs: number;
    parentSignal?: AbortSignal;
    sessionSignal?: AbortSignal;
    op: string;
    timeoutMsg: string;
    cancelMsg: string;
  }): Promise<Record<string, unknown>> {
    const bodyText = params.bodyObj !== undefined ? JSON.stringify(params.bodyObj) : undefined;
    const plainBody = bodyText !== undefined ? utf8Encode(bodyText) : undefined;
    const extraHeaders: Record<string, string> =
      bodyText !== undefined ? { "Content-Type": "application/json" } : {};
    return this.runFetchWithRetry<Record<string, unknown>>({
      method: params.method,
      urlStr: params.urlStr,
      plainBody,
      extraHeaders,
      timeoutMs: params.timeoutMs,
      parentSignal: params.parentSignal,
      sessionSignal: params.sessionSignal,
      op: params.op,
      timeoutMsg: params.timeoutMsg,
      cancelMsg: params.cancelMsg,
      onResponse: async ({ resp, signed, attempt }) => {
        const raw = new Uint8Array(await resp.arrayBuffer());
        const respCheck = this.checkSignedResponse(
          resp.status,
          params.method,
          signed.reqPath,
          signed.rawQuery,
          signed.reqNonce,
          (name) => resp.headers.get(name),
          sha256BytesHex(raw),
          params.op,
          attempt === 0,
        );
        if (respCheck.retrySkew) {
          return { retry: true };
        }
        const plain = this.decryptRespBytes(raw, signed.reqNonce, respCheck.respNonce, params.op);
        const text = utf8Decode(plain);
        if (!resp.ok) {
          throw parseHttpFileError(resp.status, text, params.op);
        }
        let parsed: Record<string, unknown> = {};
        if (text.trim()) {
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            throw new OpsletError(
              ErrorCode.INTERNAL_ERROR,
              `invalid JSON response from ${params.method} ${signed.reqPath}`,
              params.op,
            );
          }
        }
        return { retry: false, value: parsed };
      },
    });
  }

  async httpRpc(
    op: string,
    data: Record<string, unknown>,
    timeoutMs: number,
    onReply?: (d: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const env = makeReqEnvelope(op, data);
    const bodyText = serializeEnvelope(env);
    return this.fetchSignedEnvelope({
      method: "POST",
      urlStr: `${this.getHttpBase()}/v1/rpc`,
      extraHeaders: { "Content-Type": "application/json" },
      body: bodyText,
      timeoutMs,
      parentSignal: signal,
      op,
      timeoutMsg: `RPC '${op}' timed out`,
      cancelMsg: `RPC '${op}' cancelled`,
      onReply,
    });
  }

  async fetchHttpLog(
    taskId: string,
    offset: number,
    limit: number,
    parentSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const urlStr = `${this.getHttpBase()}/v1/tasks/${encodeURIComponent(taskId)}/log?offset=${offset}&limit=${limit}`;
    return this.fetchSignedEnvelope({
      method: "GET",
      urlStr,
      timeoutMs: this.timeoutMs,
      parentSignal,
      op: "exec.log",
      timeoutMsg: "HTTP log poll timed out",
      cancelMsg: "HTTP log poll cancelled",
    });
  }

  private async abortHttpUploadBestEffort(uploadId: string, sessionSignal?: AbortSignal): Promise<void> {
    try {
      await this.fetchSignedJson({
        method: "DELETE",
        urlStr: `${this.getHttpBase()}/v1/file/upload/${encodeURIComponent(uploadId)}`,
        timeoutMs: 5000,
        sessionSignal,
        op: "file.put",
        timeoutMsg: "upload abort timed out",
        cancelMsg: "upload abort cancelled",
      });
    } catch {
      // best effort cleanup
    }
  }

  async putFileHttp(file: Blob, opts: PutFileOptions): Promise<PutFileResult> {
    const sessionSignal = this.sessionAbortController.signal;
    const opLink = linkAbortSignals(sessionSignal, opts.signal);
    const opSignal = opLink.signal;
    const checkAborted = () => {
      if (opSignal.aborted) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put");
      }
    };

    try {
      checkAborted();

      const total = file.size;
      const initialMtime =
        typeof File !== "undefined" && file instanceof File ? file.lastModified : undefined;
      const idleTimeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 30000;
      const startTs = Date.now();

      const initBody: Record<string, unknown> = {
        path: opts.remotePath,
        size: total,
        overwrite: opts.overwrite ?? true,
      };
      if (opts.mode !== undefined) initBody.mode = opts.mode;
      if (initialMtime !== undefined) initBody.mtime_ms = Math.trunc(initialMtime);
      if (opts.resumeId) initBody.resume_id = opts.resumeId;
      if (opts.segmentSize !== undefined) initBody.segment_size = opts.segmentSize;

      const initResp = await this.fetchSignedJson({
        method: "POST",
        urlStr: `${this.getHttpBase()}/v1/file/upload/init`,
        bodyObj: initBody,
        timeoutMs: idleTimeoutMs,
        parentSignal: opSignal,
        sessionSignal: opSignal,
        op: "file.put",
        timeoutMsg: "HTTP upload init timed out",
        cancelMsg: "upload cancelled by user",
      });

      const uploadId = typeof initResp.upload_id === "string" ? initResp.upload_id : "";
      if (!uploadId) {
        throw new OpsletError(
          ErrorCode.INTERNAL_ERROR,
          "upload init response missing upload_id",
          "file.put",
        );
      }
      const resumeId = typeof initResp.resume_id === "string" ? initResp.resume_id : undefined;
      let offset =
        typeof initResp.offset === "number" && Number.isSafeInteger(initResp.offset)
          ? initResp.offset
          : 0;
      if (offset < 0 || offset > total) {
        throw new OpsletError(
          ErrorCode.INTERNAL_ERROR,
          `invalid upload init offset ${offset} for file size ${total}`,
          "file.put",
        );
      }
      const rawSegSize =
        typeof initResp.segment_size === "number" && initResp.segment_size > 0
          ? initResp.segment_size
          : HTTP_UPLOAD_SEGMENT_BYTES;
      const segmentSize = Math.max(65536, Math.min(HTTP_UPLOAD_SEGMENT_BYTES, rawSegSize));
      const baseOffset = offset;

      opts.onProgress?.({
        phase: "transferring",
        loaded: offset,
        total,
        speedBps: 0,
        transport: "http",
      });

      let transientSeg409 = false;
      try {
        checkAborted();
        while (offset < total) {
          checkAborted();
          const segEnd = Math.min(offset + segmentSize, total);
          const expectedSegLen = segEnd - offset;
          let segBuf: ArrayBuffer;
          try {
            segBuf = await file.slice(offset, segEnd).arrayBuffer();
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
          checkAborted();
          const segBytes = new Uint8Array(segBuf);
          if (segBytes.byteLength !== expectedSegLen) {
            throw new OpsletError(
              ErrorCode.CONFLICT,
              "local source file truncated during upload",
              "file.put",
            );
          }
          const plainSegSha = this.encrypt ? "" : await sha256BufferHex(segBytes);
          checkAborted();
          const segUrl = `${this.getHttpBase()}/v1/file/upload/${encodeURIComponent(uploadId)}?offset=${offset}`;

          let segDone = false;
          let lastErr: unknown;
          for (let segAttempt = 0; segAttempt < HTTP_SEG_MAX_RETRIES && !segDone; segAttempt += 1) {
            if (segAttempt > 0) {
              await sleepAbortable(
                Math.min(4000, 500 * (1 << (segAttempt - 1))),
                opSignal,
                "upload cancelled by user",
              );
            }
            checkAborted();
            try {
              let status = 0;
              let bodyText = "";
              for (let skewAttempt = 0; skewAttempt < 2; skewAttempt += 1) {
                checkAborted();
                const reqNonce = genNonceHex();
                const wireSeg = this.encrypt ? this.encryptReqBytes(segBytes, reqNonce) : segBytes;
                const segSha = this.encrypt ? await sha256BufferHex(wireSeg) : plainSegSha;
                checkAborted();
                const signed = this.signRequestHeaders("PUT", segUrl, segSha, reqNonce);
                const headers: Record<string, string> = {
                  ...signed.headers,
                };
                const res =
                  typeof XMLHttpRequest !== "undefined"
                    ? await this.putSegXhr(
                        segUrl,
                        wireSeg,
                        offset,
                        baseOffset,
                        total,
                        startTs,
                        headers,
                        idleTimeoutMs,
                        opts,
                        opSignal,
                      )
                    : await this.putSegFetch(
                        segUrl,
                        wireSeg,
                        offset,
                        baseOffset,
                        total,
                        startTs,
                        headers,
                        idleTimeoutMs,
                        opts,
                        opSignal,
                      );
                const respCheck = this.checkSignedResponse(
                  res.status,
                  "PUT",
                  signed.reqPath,
                  signed.rawQuery,
                  signed.reqNonce,
                  res.getHeader,
                  res.bodySha256,
                  "file.put",
                  skewAttempt === 0,
                );
                if (respCheck.retrySkew) {
                  continue;
                }
                const plainResp = this.decryptRespBytes(
                  res.bodyBytes,
                  signed.reqNonce,
                  respCheck.respNonce,
                  "file.put",
                );
                status = res.status;
                bodyText = utf8Decode(plainResp);
                break;
              }

              if (status === 409) {
                // Forward-only offset resync or transient busy-segment retry
                let parsed409: Record<string, unknown> = {};
                try {
                  parsed409 = JSON.parse(bodyText) as Record<string, unknown>;
                } catch {
                  // ignore
                }
                if (
                  typeof parsed409.offset === "number" &&
                  Number.isSafeInteger(parsed409.offset)
                ) {
                  if (parsed409.offset > offset && parsed409.offset <= total) {
                    offset = parsed409.offset;
                    segDone = true;
                    break;
                  }
                  if (parsed409.offset === offset) {
                    const oerr409 = parseHttpFileError(status, bodyText, "file.put");
                    if (!opSignal.aborted && segAttempt + 1 < HTTP_SEG_MAX_RETRIES) {
                      lastErr = oerr409;
                      continue;
                    }
                    transientSeg409 = true;
                    throw oerr409;
                  }
                }
                throw parseHttpFileError(status, bodyText, "file.put");
              }

              if (status < 200 || status >= 300) {
                throw parseHttpFileError(status, bodyText, "file.put");
              }

              let parsed: Record<string, unknown> = {};
              try {
                parsed = JSON.parse(bodyText) as Record<string, unknown>;
              } catch {
                // ignore
              }
              const nextOff =
                typeof parsed.offset === "number" && Number.isSafeInteger(parsed.offset)
                  ? parsed.offset
                  : segEnd;
              if (nextOff !== segEnd) {
                throw new OpsletError(
                  ErrorCode.INTERNAL_ERROR,
                  `unexpected upload offset: expected ${segEnd}, got ${nextOff}`,
                  "file.put",
                );
              }
              offset = nextOff;
              const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
              opts.onProgress?.({
                phase: "transferring",
                loaded: offset,
                total,
                speedBps: Math.max(0, offset - baseOffset) / elapsed,
                transport: "http",
              });
              segDone = true;
            } catch (err) {
              lastErr = err;
              if (
                opSignal.aborted ||
                segAttempt + 1 >= HTTP_SEG_MAX_RETRIES ||
                !isRetryableHttpError(err)
              ) {
                throw err;
              }
            }
          }
          if (!segDone) {
            throw lastErr ?? new OpsletError(ErrorCode.INTERNAL_ERROR, "HTTP segment upload failed", "file.put");
          }
        }

        checkAborted();

        // Source consistency check at EOF
        const curMtime =
          typeof File !== "undefined" && file instanceof File ? file.lastModified : undefined;
        if (
          file.size !== total ||
          (initialMtime !== undefined && curMtime !== undefined && curMtime !== initialMtime)
        ) {
          throw new OpsletError(
            ErrorCode.CONFLICT,
            "local source file modified during upload",
            "file.put",
          );
        }

        opts.onProgress?.({
          phase: "verifying",
          loaded: total,
          total,
          speedBps: Math.max(0, total - baseOffset) / Math.max((Date.now() - startTs) / 1000, 0.001),
          transport: "http",
        });

        const commitBody: Record<string, unknown> = { size: total };
        if (initialMtime !== undefined) commitBody.mtime_ms = Math.trunc(initialMtime);

        const commitResp = await this.fetchSignedJson({
          method: "POST",
          urlStr: `${this.getHttpBase()}/v1/file/upload/${encodeURIComponent(uploadId)}/commit`,
          bodyObj: commitBody,
          timeoutMs: idleTimeoutMs,
          parentSignal: opSignal,
          sessionSignal: opSignal,
          op: "file.put",
          timeoutMsg: "HTTP upload commit timed out",
          cancelMsg: "upload cancelled by user",
        });

        const remoteSize = typeof commitResp.size === "number" ? commitResp.size : total;
        if (remoteSize !== total) {
          throw new OpsletError(
            ErrorCode.CHECKSUM_MISMATCH,
            `upload commit size mismatch: expected ${total}, got ${remoteSize}`,
            "file.put",
          );
        }

        const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
        opts.onProgress?.({
          phase: "done",
          loaded: total,
          total,
          speedBps: Math.max(0, total - baseOffset) / elapsed,
          transport: "http",
        });

        return {
          size: total,
          verified: true,
          transport: "http",
          xferId: uploadId,
          resumeId,
        };
      } catch (err) {
        // Abort session cleanly on user cancel or non-resumable conflict,
        // but preserve server checkpoint on transient segment-busy 409 or session disconnect.
        const isCancelled =
          Boolean(opts.signal?.aborted) ||
          (!transientSeg409 && err instanceof OpsletError && err.code === ErrorCode.CONFLICT);
        if (isCancelled && !sessionSignal.aborted) {
          void this.abortHttpUploadBestEffort(uploadId, sessionSignal);
        }
        throw err;
      }
    } finally {
      opLink.cleanup();
    }
  }

  private putSegXhr(
    url: string,
    segBytes: Uint8Array,
    segOffset: number,
    baseOffset: number,
    totalSize: number,
    startTs: number,
    headers: Record<string, string>,
    idleTimeoutMs: number,
    opts: PutFileOptions,
    signal: AbortSignal | undefined = opts.signal,
  ): Promise<RawHttpResponse> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put"));
        return;
      }
      const xhr = new XMLHttpRequest();
      let timedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const armIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            timedOut = true;
            xhr.abort();
          }, idleTimeoutMs);
        }
      };

      const onAbort = () => {
        xhr.abort();
      };

      const cleanup = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        this.activeXhrs.delete(xhr);
      };

      try {
        this.activeXhrs.add(xhr);
        xhr.open("PUT", url, true);
        xhr.responseType = "arraybuffer";
        for (const [k, v] of Object.entries(headers)) {
          xhr.setRequestHeader(k, v);
        }
        xhr.setRequestHeader("Content-Type", "application/octet-stream");

        xhr.upload.onprogress = (ev: ProgressEvent) => {
          armIdleTimer();
          const loaded = Math.min(totalSize, segOffset + ev.loaded);
          const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
          opts.onProgress?.({
            phase: "transferring",
            loaded,
            total: totalSize,
            speedBps: Math.max(0, loaded - baseOffset) / elapsed,
            transport: "http",
          });
        };

        xhr.onload = () => {
          cleanup();
          const raw =
            xhr.response instanceof ArrayBuffer
              ? new Uint8Array(xhr.response)
              : utf8Encode(typeof xhr.response === "string" ? xhr.response : "");
          resolve({
            status: xhr.status,
            bodyBytes: raw,
            bodySha256: sha256BytesHex(raw),
            getHeader: (name: string) => xhr.getResponseHeader(name),
          });
        };
        xhr.onerror = () => {
          cleanup();
          reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "network error during HTTP upload", "file.put"));
        };
        xhr.ontimeout = () => {
          cleanup();
          reject(new OpsletError(ErrorCode.TIMEOUT, "HTTP upload timed out", "file.put"));
        };
        xhr.onabort = () => {
          cleanup();
          if (timedOut) {
            reject(new OpsletError(ErrorCode.TIMEOUT, "HTTP upload idle timeout", "file.put"));
            return;
          }
          reject(new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put"));
        };

        signal?.addEventListener("abort", onAbort, { once: true });
        armIdleTimer();
        xhr.send(segBytes as unknown as XMLHttpRequestBodyInit);
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  private async putSegFetch(
    url: string,
    segBytes: Uint8Array,
    segOffset: number,
    baseOffset: number,
    totalSize: number,
    startTs: number,
    headers: Record<string, string>,
    idleTimeoutMs: number,
    opts: PutFileOptions,
    signal: AbortSignal | undefined = opts.signal,
  ): Promise<RawHttpResponse> {
    if (signal?.aborted) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put");
    }
    const controller = new AbortController();
    let timedOut = false;
    this.activeControllers.add(controller);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, idleTimeoutMs);
    }

    try {
      const bodyPayload =
        segBytes.buffer instanceof ArrayBuffer &&
        segBytes.byteOffset === 0 &&
        segBytes.byteLength === segBytes.buffer.byteLength
          ? segBytes.buffer
          : new Uint8Array(segBytes).buffer;
      const resp = await fetch(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          ...headers,
        },
        body: bodyPayload,
        signal: controller.signal,
      });
      const loaded = Math.min(totalSize, segOffset + segBytes.byteLength);
      const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
      opts.onProgress?.({
        phase: "transferring",
        loaded,
        total: totalSize,
        speedBps: Math.max(0, loaded - baseOffset) / elapsed,
        transport: "http",
      });
      const raw = new Uint8Array(await resp.arrayBuffer());
      return {
        status: resp.status,
        bodyBytes: raw,
        bodySha256: sha256BytesHex(raw),
        getHeader: (name: string) => resp.headers.get(name),
      };
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        if (timedOut) {
          throw new OpsletError(ErrorCode.TIMEOUT, "HTTP upload timed out", "file.put");
        }
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "upload cancelled by user", "file.put");
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.activeControllers.delete(controller);
    }
  }

  private async readResponseIntoSink(params: {
    resp: Response;
    controller: AbortController;
    isTimedOut: () => boolean;
    armIdleTimer: () => void;
    sink: FileSink;
    baseOffset: number;
    totalForProgress?: number;
    startTs: number;
    hasher: Sha256;
    decryptStream?: ChaCha20Stream;
    onProgress?: (ev: FileProgressEvent) => void;
  }): Promise<number> {
    let received = 0;
    const { resp, controller, isTimedOut, armIdleTimer, sink, baseOffset, hasher, decryptStream } = params;

    try {
      if (resp.body) {
        const reader = resp.body.getReader();
        try {
          while (true) {
            if (controller.signal.aborted) {
              await reader.cancel();
              throw new OpsletError(
                isTimedOut() ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
                isTimedOut() ? "HTTP download timed out" : "download cancelled by user",
                "file.get",
              );
            }
            armIdleTimer();
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (sink.maxBytes !== undefined && baseOffset + received + value.byteLength > sink.maxBytes) {
                await reader.cancel().catch(() => {});
                controller.abort();
                throw makeDownloadSizeLimitError(baseOffset + received + value.byteLength, sink.maxBytes);
              }
              hasher.update(value);
              const plain = decryptStream ? decryptStream.process(value) : value;
              await sink.write(plain);
              if (controller.signal.aborted) {
                await reader.cancel().catch(() => {});
                throw new OpsletError(
                  isTimedOut() ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
                  isTimedOut() ? "HTTP download timed out" : "download cancelled by user",
                  "file.get",
                );
              }
              received += value.byteLength;
              const elapsed = Math.max((Date.now() - params.startTs) / 1000, 0.001);
              params.onProgress?.({
                phase: "transferring",
                loaded: baseOffset + received,
                total: params.totalForProgress,
                speedBps: (baseOffset + received) / elapsed,
                transport: "http",
              });
            }
          }
          if (controller.signal.aborted) {
            throw new OpsletError(
              isTimedOut() ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
              isTimedOut() ? "HTTP download timed out" : "download cancelled by user",
              "file.get",
            );
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const ab = await resp.arrayBuffer();
        if (controller.signal.aborted) {
          throw new OpsletError(
            isTimedOut() ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
            isTimedOut() ? "HTTP download timed out" : "download cancelled by user",
            "file.get",
          );
        }
        const bytes = new Uint8Array(ab);
        if (sink.maxBytes !== undefined && baseOffset + bytes.byteLength > sink.maxBytes) {
          throw makeDownloadSizeLimitError(baseOffset + bytes.byteLength, sink.maxBytes);
        }
        if (bytes.byteLength > 0) {
          hasher.update(bytes);
          const plain = decryptStream ? decryptStream.process(bytes) : bytes;
          await sink.write(plain);
          if (controller.signal.aborted) {
            throw new OpsletError(
              isTimedOut() ? ErrorCode.TIMEOUT : ErrorCode.INTERNAL_ERROR,
              isTimedOut() ? "HTTP download timed out" : "download cancelled by user",
              "file.get",
            );
          }
          received = bytes.byteLength;
        }
      }
    } finally {
      decryptStream?.wipe();
    }

    return received;
  }

  async getFileHttp(opts: GetFileOptions): Promise<GetFileResult> {
    const sessionSignal = this.sessionAbortController.signal;
    const opLink = linkAbortSignals(sessionSignal, opts.signal);
    const opSignal = opLink.signal;

    try {
      if (opSignal.aborted) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
      }
      const url = `${this.getHttpBase()}/v1/file?path=${encodeURIComponent(opts.remotePath)}`;
      const startTs = Date.now();
      const idleTimeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 30000;
      const ownsSink = !opts.sink;
      const sink: FileSink =
        opts.sink ??
        new MemoryBlobSink(
          opts.maxBytes !== undefined && opts.maxBytes > 0
            ? opts.maxBytes
            : MAX_BROWSER_DOWNLOAD_BYTES,
        );

      try {
        const outcome = await this.runFetchWithRetry<
          { fallbackToRange: true } | { fallbackToRange: false; result: GetFileResult }
        >({
          method: "GET",
          urlStr: url,
          timeoutMs: idleTimeoutMs,
          parentSignal: opSignal,
          sessionSignal: opSignal,
          op: "file.get",
          timeoutMsg: "HTTP download timed out",
          cancelMsg: "download cancelled by user",
          onResponse: async ({ resp, signed, attempt, controller, isTimedOut, armTimer }) => {
            if (!resp.ok) {
              const raw = new Uint8Array(await resp.arrayBuffer());
              const respCheck = this.checkSignedResponse(
                resp.status,
                "GET",
                signed.reqPath,
                signed.rawQuery,
                signed.reqNonce,
                (name) => resp.headers.get(name),
                sha256BytesHex(raw),
                "file.get",
                attempt === 0,
              );
              if (respCheck.retrySkew) {
                return { retry: true };
              }
              if (resp.status === 413) {
                return { retry: false, value: { fallbackToRange: true } };
              }
              const plain = this.decryptRespBytes(raw, signed.reqNonce, respCheck.respNonce, "file.get");
              throw parseHttpFileError(resp.status, utf8Decode(plain), "file.get");
            }

            const headerCheck = this.checkSignedResponse(
              resp.status,
              "GET",
              signed.reqPath,
              signed.rawQuery,
              signed.reqNonce,
              (name) => resp.headers.get(name),
              undefined,
              "file.get",
              false,
            );

            const clHeader = resp.headers.get("Content-Length");
            const expectedLen =
              clHeader !== null && /^\d+$/.test(clHeader.trim())
                ? Number.parseInt(clHeader.trim(), 10)
                : undefined;
            if (
              expectedLen !== undefined &&
              sink.maxBytes !== undefined &&
              expectedLen > sink.maxBytes
            ) {
              await resp.body?.cancel().catch(() => {});
              controller.abort();
              throw makeDownloadSizeLimitError(expectedLen, sink.maxBytes);
            }

            const expectedChunkSha = headerCheck.contentSha256;
            const decryptStream = this.createRespDecryptStream(
              signed.reqNonce,
              headerCheck.respNonce,
              "file.get",
            );

            const hasher = new Sha256();
            const received = await this.readResponseIntoSink({
              resp,
              controller,
              isTimedOut,
              armIdleTimer: armTimer,
              sink,
              baseOffset: 0,
              totalForProgress: expectedLen,
              startTs,
              hasher,
              decryptStream,
              onProgress: opts.onProgress,
            });

            if (expectedLen !== undefined && received !== expectedLen) {
              throw new OpsletError(
                ErrorCode.CHECKSUM_MISMATCH,
                `download truncated: expected ${expectedLen} bytes, received ${received}`,
                "file.get",
              );
            }

            const actualSha = hasher.digestHex();
            if (expectedChunkSha && !ctEqual(actualSha, expectedChunkSha)) {
              throw new OpsletError(
                ErrorCode.CHECKSUM_MISMATCH,
                "download body SHA-256 mismatch",
                "file.get",
              );
            }

            if (opSignal.aborted) {
              throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
            }

            await sink.close();
            const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
            opts.onProgress?.({
              phase: "done",
              loaded: received,
              total: expectedLen ?? received,
              speedBps: received / elapsed,
              transport: "http",
            });

            const blob = sink.toBlob ? sink.toBlob() : undefined;
            return {
              retry: false,
              value: {
                fallbackToRange: false,
                result: {
                  blob,
                  savedToDisk: blob === undefined,
                  size: received,
                  verified: Boolean(expectedChunkSha),
                  transport: "http",
                },
              },
            };
          },
        });

        if (outcome.fallbackToRange) {
          if (opSignal.aborted) {
            throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
          }
          return await this.getFileHttpRanged(url, sink, idleTimeoutMs, startTs, opts, opSignal);
        }
        return outcome.result;
      } catch (err) {
        if (ownsSink || opts.sink) {
          await sink.abort().catch(() => {});
        }
        throw err;
      }
    } finally {
      opLink.cleanup();
    }
  }

  private async getFileHttpRanged(
    url: string,
    sink: FileSink,
    idleTimeoutMs: number,
    startTs: number,
    opts: GetFileOptions,
    opSignal: AbortSignal,
  ): Promise<GetFileResult> {
    const rangeChunkBytes =
      sink.maxBytes !== undefined
        ? Math.min(HTTP_DOWNLOAD_RANGE_BYTES, sink.maxBytes)
        : HTTP_DOWNLOAD_RANGE_BYTES;
    let offset = 0;
    let totalSize: number | undefined;
    let baselineMtime: string | undefined;
    let allChunksVerified = true;

    while (totalSize === undefined || offset < totalSize) {
      if (opSignal.aborted) {
        throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
      }
      const rangeEnd =
        totalSize !== undefined
          ? Math.min(offset + rangeChunkBytes - 1, totalSize - 1)
          : offset + rangeChunkBytes - 1;

      let stepDone = false;
      let lastErr: unknown;
      for (let retry = 0; retry < HTTP_SEG_MAX_RETRIES && !stepDone; retry += 1) {
        if (retry > 0) {
          await sleepAbortable(
            Math.min(4000, 500 * (1 << (retry - 1))),
            opSignal,
            "download cancelled by user",
          );
        }
        if (opSignal.aborted) {
          throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
        }
        try {
          if (sink.bytesWritten !== offset) {
            if (!sink.isSeekable) {
              throw new OpsletError(
                ErrorCode.INTERNAL_ERROR,
                `cannot rollback non-seekable sink to offset ${offset} (written=${sink.bytesWritten})`,
                "file.get",
              );
            }
            await sink.truncateAndSeek(offset);
            if (opSignal.aborted) {
              throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
            }
          }

          const step = await this.runFetchWithRetry<{
            nextOffset: number;
            total: number;
            mtime?: string;
            verified: boolean;
          }>({
            method: "GET",
            urlStr: url,
            extraHeaders: { Range: `bytes=${offset}-${rangeEnd}` },
            timeoutMs: idleTimeoutMs,
            parentSignal: opSignal,
            sessionSignal: opSignal,
            op: "file.get",
            timeoutMsg: "HTTP download timed out",
            cancelMsg: "download cancelled by user",
            onResponse: async ({ resp, signed, attempt, controller, isTimedOut, armTimer }) => {
              if (!resp.ok) {
                const raw = new Uint8Array(await resp.arrayBuffer());
                const respCheck = this.checkSignedResponse(
                  resp.status,
                  "GET",
                  signed.reqPath,
                  signed.rawQuery,
                  signed.reqNonce,
                  (name) => resp.headers.get(name),
                  sha256BytesHex(raw),
                  "file.get",
                  attempt === 0,
                );
                if (respCheck.retrySkew) {
                  return { retry: true };
                }
                const plain = this.decryptRespBytes(
                  raw,
                  signed.reqNonce,
                  respCheck.respNonce,
                  "file.get",
                );
                throw parseHttpFileError(resp.status, utf8Decode(plain), "file.get");
              }

              if (resp.status !== 206) {
                await resp.body?.cancel().catch(() => {});
                controller.abort();
                throw new OpsletError(
                  ErrorCode.INTERNAL_ERROR,
                  `expected HTTP 206 Partial Content for ranged download, got ${resp.status}`,
                  "file.get",
                );
              }

              const headerCheck = this.checkSignedResponse(
                resp.status,
                "GET",
                signed.reqPath,
                signed.rawQuery,
                signed.reqNonce,
                (name) => resp.headers.get(name),
                undefined,
                "file.get",
                false,
              );

              const cr = parseContentRangeHeader(resp.headers.get("Content-Range"));
              if (!cr || cr.start !== offset || cr.end > rangeEnd) {
                await resp.body?.cancel().catch(() => {});
                controller.abort();
                throw new OpsletError(
                  ErrorCode.CHECKSUM_MISMATCH,
                  `invalid Content-Range header: ${resp.headers.get("Content-Range") ?? "(missing)"}`,
                  "file.get",
                );
              }
              if (totalSize === undefined) {
                if (sink.maxBytes !== undefined && cr.total > sink.maxBytes) {
                  await resp.body?.cancel().catch(() => {});
                  controller.abort();
                  throw makeDownloadSizeLimitError(cr.total, sink.maxBytes);
                }
              } else if (cr.total !== totalSize) {
                await resp.body?.cancel().catch(() => {});
                controller.abort();
                throw new OpsletError(
                  ErrorCode.CONFLICT,
                  `remote file size changed during ranged download: expected ${totalSize}, got ${cr.total}`,
                  "file.get",
                );
              }

              const mtimeHdr = resp.headers.get("X-File-Mtime")?.trim() || undefined;
              if (baselineMtime !== undefined && mtimeHdr !== undefined && mtimeHdr !== baselineMtime) {
                await resp.body?.cancel().catch(() => {});
                controller.abort();
                throw new OpsletError(
                  ErrorCode.CONFLICT,
                  "remote source file modified during ranged download (X-File-Mtime changed)",
                  "file.get",
                );
              }

              const expectedChunkLen = cr.end - cr.start + 1;
              const clHeader = resp.headers.get("Content-Length");
              if (clHeader !== null && /^\d+$/.test(clHeader.trim())) {
                const clVal = Number.parseInt(clHeader.trim(), 10);
                if (clVal !== expectedChunkLen) {
                  await resp.body?.cancel().catch(() => {});
                  controller.abort();
                  throw new OpsletError(
                    ErrorCode.CHECKSUM_MISMATCH,
                    `ranged download Content-Length mismatch: expected ${expectedChunkLen}, got ${clVal}`,
                    "file.get",
                  );
                }
              }

              const expectedChunkSha = headerCheck.contentSha256;
              const decryptStream = this.createRespDecryptStream(
                signed.reqNonce,
                headerCheck.respNonce,
                "file.get",
              );

              const chunkHasher = new Sha256();
              const chunkReceived = await this.readResponseIntoSink({
                resp,
                controller,
                isTimedOut,
                armIdleTimer: armTimer,
                sink,
                baseOffset: offset,
                totalForProgress: cr.total,
                startTs,
                hasher: chunkHasher,
                decryptStream,
                onProgress: opts.onProgress,
              });

              if (chunkReceived !== expectedChunkLen) {
                throw new OpsletError(
                  ErrorCode.CHECKSUM_MISMATCH,
                  `ranged download truncated: expected ${expectedChunkLen} bytes, received ${chunkReceived}`,
                  "file.get",
                );
              }

              const chunkSha = chunkHasher.digestHex();
              if (expectedChunkSha && !ctEqual(chunkSha, expectedChunkSha)) {
                throw new OpsletError(
                  ErrorCode.CHECKSUM_MISMATCH,
                  "ranged download chunk SHA-256 mismatch",
                  "file.get",
                );
              }

              return {
                retry: false,
                value: {
                  nextOffset: cr.end + 1,
                  total: cr.total,
                  mtime: mtimeHdr,
                  verified: Boolean(expectedChunkSha),
                },
              };
            },
          });

          if (!step.verified) {
            allChunksVerified = false;
          }
          if (baselineMtime === undefined && step.mtime !== undefined) {
            baselineMtime = step.mtime;
          }
          totalSize = step.total;
          offset = step.nextOffset;
          stepDone = true;
        } catch (err) {
          lastErr = err;
          const sinkDirty = sink.bytesWritten !== offset;
          if (sink.isSeekable && sinkDirty) {
            await sink.truncateAndSeek(offset).catch(() => {});
          }
          if (
            opSignal.aborted ||
            (!sink.isSeekable && sinkDirty) ||
            retry + 1 >= HTTP_SEG_MAX_RETRIES ||
            !isRetryableHttpError(err)
          ) {
            throw err;
          }
        }
      }

      if (!stepDone) {
        throw lastErr ?? new OpsletError(ErrorCode.INTERNAL_ERROR, "ranged download failed", "file.get");
      }
    }

    if (opSignal.aborted) {
      throw new OpsletError(ErrorCode.INTERNAL_ERROR, "download cancelled by user", "file.get");
    }

    await sink.close();
    const elapsed = Math.max((Date.now() - startTs) / 1000, 0.001);
    opts.onProgress?.({
      phase: "done",
      loaded: offset,
      total: totalSize ?? offset,
      speedBps: offset / elapsed,
      transport: "http",
    });

    const blob = sink.toBlob ? sink.toBlob() : undefined;
    return {
      blob,
      savedToDisk: blob === undefined,
      size: offset,
      verified: allChunksVerified,
      transport: "http",
    };
  }
}
