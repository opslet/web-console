// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import type {
  ActiveTransport,
  ConnectionStatus,
  FileTransferPhase,
  NodeInfo,
  TransportPreference,
} from "../client/nodeConnection.ts";

export const NODES_STORAGE_KEY = "opslet.nodes.v1";
export const SESSION_SECRETS_STORAGE_KEY = "opslet.session.secrets.v1";
export const HISTORY_STORAGE_KEY = "opslet.history.v1";
export const RECENT_PATHS_STORAGE_KEY = "opslet.paths.v1";
export const MAX_DISPLAY_BYTES = 512 * 1024; // 512 KB DOM window
export const MAX_SEGMENT_BYTES = 16 * 1024; // 16 KB segment cap to avoid O(N^2) string/encode churn
export const MAX_FULL_LOG_BYTES = 16 * 1024 * 1024; // 16 MB per-record cap for downloadable log
export const MAX_TOTAL_FULL_LOGS_BYTES = 64 * 1024 * 1024; // 64 MB global fullLogs cap
export const MAX_BATCH_OUTPUT_BYTES = 128 * 1024; // 128 KB per-node batch output cap
export const MAX_BATCH_RECORDS = 20;
export const MAX_BATCH_TRANSFERS = 10;
export const MAX_EXEC_RECORDS_PER_NODE = 200;
export const MAX_TRANSFERS_PER_NODE = 100;
export const MAX_CMD_HISTORY_PER_NODE = 100;
export const MAX_RECENT_PATHS_PER_NODE = 20;
export const MAX_IMPORT_NODES = 500;

export const FORBIDDEN_NODE_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

export type TokenStorageMode = "memory" | "session" | "local";

export interface ManagedNode {
  id: string;
  name: string;
  group?: string;
  endpoint: string;
  token: string;
  rememberToken?: boolean;
  tokenStorage?: TokenStorageMode;
  preferTransport: TransportPreference;
  encrypt?: boolean;
  mqttNodeId?: string;
  mqttPrefix?: string;
  mqttUsername?: string;
  mqttPassword?: string;
}

export interface EnvEntry {
  key: string;
  value: string;
}

export interface ExecLogSegment {
  id: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  bytes?: number;
}

export interface ExecHistoryRecord {
  id: string;
  command: string;
  isScript: boolean;
  cwd: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  status: "running" | "exited" | "error";
  exitCode?: number;
  reason?: string;
  taskId?: string;
  stdinOpen: boolean;
  segments: ExecLogSegment[];
  displayBytes: number;
  totalBytes: number;
  truncated: boolean;
  fullLogTruncated?: boolean;
  fullLogEvicted?: boolean;
}

export interface FileTransferRecord {
  id: string;
  direction: "upload" | "download";
  fileName: string;
  remotePath: string;
  phase: FileTransferPhase;
  loaded: number;
  total?: number;
  speedBps: number;
  transport?: ActiveTransport;
  localSha256?: string;
  remoteSha256?: string;
  verified?: boolean;
  savedToDisk?: boolean;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  mode?: number;
  overwrite?: boolean;
  transportPref?: TransportPreference;
  canRetry?: boolean;
}

export interface BatchTransferNodeResult {
  nodeId: string;
  nodeName: string;
  phase: FileTransferPhase;
  loaded: number;
  total: number;
  speedBps: number;
  transport?: ActiveTransport;
  localSha256?: string;
  verified?: boolean;
  error?: string;
  finishedAt?: number;
}

export interface BatchTransferRecord {
  id: string;
  fileName: string;
  fileSize: number;
  remotePath: string;
  mode?: number;
  overwrite: boolean;
  startedAt: number;
  results: BatchTransferNodeResult[];
}

export interface RemoteDirEntry {
  name: string;
  isDir: boolean;
  path: string;
}

export interface RemoteDirListing {
  cwd: string;
  entries: RemoteDirEntry[];
}

export interface NodeRuntime {
  status: ConnectionStatus;
  activeTransport?: ActiveTransport;
  error?: string;
  info?: NodeInfo;
  rttMs?: number;
  lastSeenAt?: number;
  cwd: string;
  cwdInitialized: boolean;
  autoTrackPwd: boolean;
  envVars: EnvEntry[];
  lastExitCode: number;
  execRecords: ExecHistoryRecord[];
  transfers: FileTransferRecord[];
  reloadConfirmDeadlineMs?: number;
  reloadConfigPath?: string;
}

export interface BatchNodeResult {
  nodeId: string;
  nodeName: string;
  status: "running" | "exited" | "error";
  exitCode?: number;
  reason?: string;
  durationMs?: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  error?: string;
}

export interface BatchExecRecord {
  id: string;
  command: string;
  isScript: boolean;
  startedAt: number;
  results: BatchNodeResult[];
}
