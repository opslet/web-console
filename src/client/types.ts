// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { t } from "../i18n/index.ts";
import { ErrorCode, OpsletError } from "../proto/protocol.ts";
import type { FileSink } from "./fileSink.ts";

export type TransportPreference = "auto" | "ws" | "http" | "mqtt";
export type ActiveTransport = "ws" | "http" | "mqtt";

export interface MqttConnectionOptions {
  nodeId: string;
  prefix?: string;
  username?: string;
  password?: string;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export interface NodeLimits {
  max_tasks: number;
  max_xfers: number;
  chunk_size: number;
  window: number;
}

export interface NodeInfo {
  node_id: string;
  hostname: string;
  os: string;
  arch: string;
  version: string;
  caps: string[];
  limits: NodeLimits;
  uptime_sec: number;
  active_tasks: number;
  active_xfers: number;
  cwd: string;
  reload_count?: number;
  last_reload_status?: string;
  reload_pending_confirm?: boolean;
  reload_rollback_in_sec?: number;
}

export interface ReloadOptions {
  force?: boolean;
  confirmTimeoutSec?: number;
  timeoutMs?: number;
}

export interface ReloadResult {
  ok: boolean;
  reloading: boolean;
  config_path: string;
  confirm_timeout_sec: number;
  forced: boolean;
  active_tasks: number;
  active_xfers: number;
}

export interface ConfirmReloadResult {
  ok: boolean;
  confirmed: boolean;
  reload_count: number;
}

export type RestartMode = "execv" | "win_service" | "win_spawn";

export interface RestartOptions {
  force?: boolean;
  timeoutMs?: number;
}

export interface RestartResult {
  ok: boolean;
  restarting: boolean;
  mode: RestartMode | string;
  executable: string;
  forced: boolean;
  active_tasks: number;
  active_xfers: number;
}

export function normalizeReloadOptions(options: ReloadOptions = {}): {
  force: boolean;
  confirm_timeout_sec: number;
  timeoutMs?: number;
} {
  const force = Boolean(options.force ?? false);
  const rawTimeout = options.confirmTimeoutSec ?? 60;
  if (
    typeof rawTimeout !== "number" ||
    !Number.isSafeInteger(rawTimeout) ||
    rawTimeout < 0 ||
    rawTimeout > 3600
  ) {
    throw new OpsletError(
      ErrorCode.BAD_REQUEST,
      "confirmTimeoutSec must be an integer in 0..3600",
      "sys.reload",
    );
  }
  return {
    force,
    confirm_timeout_sec: rawTimeout,
    timeoutMs: options.timeoutMs,
  };
}

export interface PingResult {
  uptime_sec: number;
  active_tasks: number;
  active_xfers: number;
  rttMs: number;
}

export interface ExecRunOptions {
  cmd?: string;
  script?: string;
  shell?: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  stdinEof?: boolean;
  timeoutMs?: number;
  captureOutput?: boolean;
  onStdout?: (text: string, raw: Uint8Array) => void;
  onStderr?: (text: string, raw: Uint8Array) => void;
}

export interface ExecResult {
  taskId: string;
  streamId: number;
  exitCode: number;
  reason: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated?: boolean;
}

export type FileTransferPhase = "hashing" | "transferring" | "verifying" | "done" | "error";

export interface FileProgressEvent {
  phase: FileTransferPhase;
  loaded: number;
  total?: number;
  speedBps: number;
  transport: ActiveTransport;
}

export interface PutFileOptions {
  remotePath: string;
  mode?: number;
  overwrite?: boolean;
  transport?: TransportPreference;
  chunkSize?: number;
  segmentSize?: number;
  window?: number;
  resumeId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: FileProgressEvent) => void;
}

export interface PutFileResult {
  size: number;
  verified: boolean;
  transport: ActiveTransport;
  xferId?: string;
  resumeId?: string;
  sha256?: string;
  remoteSha256?: string;
}

export const MAX_BROWSER_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB

export interface GetFileOptions {
  remotePath: string;
  transport?: TransportPreference;
  chunkSize?: number;
  segmentSize?: number;
  window?: number;
  maxBytes?: number;
  sink?: FileSink;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: FileProgressEvent) => void;
}

export interface GetFileResult {
  blob?: Blob;
  savedToDisk?: boolean;
  size: number;
  verified: boolean;
  transport: ActiveTransport;
  xferId?: string;
  sha256?: string;
  expectedSha256?: string;
}

export interface NodeConnectionCallbacks {
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
  onInfoUpdate?: (info: NodeInfo) => void;
  onRttUpdate?: (rttMs: number, activeTasks?: number, activeXfers?: number, uptimeSec?: number) => void;
}

/* =========================================================================
 * Endpoint URL Builders & Shared Parsing Helpers
 * ========================================================================= */

function normalizeEndpointInput(endpoint: string): URL {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new OpsletError(ErrorCode.BAD_REQUEST, "endpoint URL is required");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const u = new URL(withScheme);
  if (u.username || u.password) {
    throw new OpsletError(
      ErrorCode.BAD_REQUEST,
      "endpoint URL must not contain embedded credentials",
    );
  }
  return u;
}

export function buildWsUrl(endpoint: string, _token = ""): string {
  const u = normalizeEndpointInput(endpoint);
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    throw new OpsletError(ErrorCode.BAD_REQUEST, `unsupported endpoint scheme: ${u.protocol}`);
  }
  const p = u.pathname.replace(/\/+$/, "");
  u.pathname = p.endsWith("/v1/ws") ? p : `${p}/v1/ws`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

export function buildHttpBase(endpoint: string): string {
  const u = normalizeEndpointInput(endpoint);
  if (u.protocol === "ws:") u.protocol = "http:";
  else if (u.protocol === "wss:") u.protocol = "https:";
  else if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new OpsletError(ErrorCode.BAD_REQUEST, `unsupported endpoint scheme: ${u.protocol}`);
  }
  let p = u.pathname.replace(/\/+$/, "");
  if (p.endsWith("/v1/ws")) {
    p = p.slice(0, -"/v1/ws".length);
  }
  u.pathname = p || "/";
  u.search = "";
  u.hash = "";
  return u.toString().replace(/\/+$/, "");
}

export function parseContentRangeHeader(
  hdr: string | null,
): { start: number; end: number; total: number } | null {
  if (!hdr) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(hdr.trim());
  if (!m) return null;
  const start = Number.parseInt(m[1], 10);
  const end = Number.parseInt(m[2], 10);
  const total = Number.parseInt(m[3], 10);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total
  ) {
    return null;
  }
  return { start, end, total };
}

export function parseHttpFileError(status: number, text: string, op = "file.get"): OpsletError {
  let errCode: number =
    status === 401
      ? ErrorCode.UNAUTHORIZED
      : status === 403
        ? ErrorCode.FORBIDDEN
        : status === 404
          ? ErrorCode.NOT_FOUND
          : status === 409 || status === 416
            ? ErrorCode.CONFLICT
            : status === 422
              ? ErrorCode.CHECKSUM_MISMATCH
              : ErrorCode.INTERNAL_ERROR;
  let errMsg = `HTTP ${status}: ${text.slice(0, 200)}`;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.err && typeof parsed.err === "object") {
      const eo = parsed.err as Record<string, unknown>;
      if (typeof eo.code === "number") errCode = eo.code;
      if (typeof eo.msg === "string") errMsg = eo.msg;
    }
  } catch {
    // keep default message
  }
  return new OpsletError(errCode, errMsg, op);
}

export function makeDownloadSizeLimitError(sizeOrReceived: number, maxBytes: number): OpsletError {
  const limitMiB = (maxBytes / (1024 * 1024)).toFixed(maxBytes % (1024 * 1024) === 0 ? 0 : 1);
  const actualMiB = (sizeOrReceived / (1024 * 1024)).toFixed(1);
  return new OpsletError(
    ErrorCode.BAD_REQUEST,
    t("err.downloadSizeLimit", { actual: actualMiB, limit: limitMiB }),
    "file.get",
  );
}

export function parseNodeInfo(data: Record<string, unknown>): NodeInfo {
  const limitsRaw =
    data.limits && typeof data.limits === "object"
      ? (data.limits as Record<string, unknown>)
      : {};
  const uptimeSec =
    typeof data.uptime_sec === "number"
      ? data.uptime_sec
      : typeof data.uptime_ms === "number"
        ? Math.floor(data.uptime_ms / 1000)
        : 0;
  return {
    node_id: typeof data.node_id === "string" ? data.node_id : "unknown",
    hostname: typeof data.hostname === "string" ? data.hostname : "unknown",
    os: typeof data.os === "string" ? data.os : "linux",
    arch: typeof data.arch === "string" ? data.arch : "unknown",
    version: typeof data.version === "string" ? data.version : "0.1.0",
    caps: Array.isArray(data.caps) ? data.caps.map(String) : [],
    limits: {
      max_tasks: typeof limitsRaw.max_tasks === "number" ? limitsRaw.max_tasks : 4,
      max_xfers: typeof limitsRaw.max_xfers === "number" ? limitsRaw.max_xfers : 2,
      chunk_size: typeof limitsRaw.chunk_size === "number" ? limitsRaw.chunk_size : 32768,
      window: typeof limitsRaw.window === "number" ? limitsRaw.window : 4,
    },
    uptime_sec: uptimeSec,
    active_tasks: typeof data.active_tasks === "number" ? data.active_tasks : 0,
    active_xfers: typeof data.active_xfers === "number" ? data.active_xfers : 0,
    cwd: typeof data.cwd === "string" && data.cwd ? data.cwd : "/",
    reload_count: typeof data.reload_count === "number" ? data.reload_count : undefined,
    last_reload_status:
      typeof data.last_reload_status === "string" ? data.last_reload_status : undefined,
    reload_pending_confirm:
      typeof data.reload_pending_confirm === "boolean" ? data.reload_pending_confirm : undefined,
    reload_rollback_in_sec:
      typeof data.reload_rollback_in_sec === "number" ? data.reload_rollback_in_sec : undefined,
  };
}

export function requirePositiveStreamId(raw: unknown, op: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0 || raw > 0xffffffff) {
    throw new OpsletError(ErrorCode.BAD_REQUEST, `invalid stream_id in ${op} reply`, op);
  }
  return raw;
}
