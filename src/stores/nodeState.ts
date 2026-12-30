// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { reactive, ref } from "vue";
import {
  buildHttpBase,
  NodeConnection,
  type NodeInfo,
  type RemoteExecHandle,
  type TransportPreference,
} from "../client/nodeConnection.ts";
import {
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId as isValidMqttNodeId,
} from "../proto/mqtt.ts";
import {
  type BatchExecRecord,
  type BatchTransferRecord,
  type ExecHistoryRecord,
  type FileTransferRecord,
  FORBIDDEN_NODE_IDS,
  HISTORY_STORAGE_KEY,
  type ManagedNode,
  MAX_CMD_HISTORY_PER_NODE,
  MAX_RECENT_PATHS_PER_NODE,
  MAX_TOTAL_FULL_LOGS_BYTES,
  NODES_STORAGE_KEY,
  type NodeRuntime,
  RECENT_PATHS_STORAGE_KEY,
  SESSION_SECRETS_STORAGE_KEY,
  type TokenStorageMode,
} from "./nodeTypes.ts";

export function generateId(prefix = "n"): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto && typeof g.crypto.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveTokenStorageMode(input: {
  tokenStorage?: TokenStorageMode;
  rememberToken?: boolean;
}): TokenStorageMode {
  if (
    input.tokenStorage === "memory" ||
    input.tokenStorage === "session" ||
    input.tokenStorage === "local"
  ) {
    return input.tokenStorage;
  }
  return input.rememberToken === true ? "local" : "memory";
}

export function createEmptyRuntime(): NodeRuntime {
  return {
    status: "disconnected",
    cwd: "/",
    cwdInitialized: false,
    autoTrackPwd: true,
    envVars: [],
    lastExitCode: 0,
    execRecords: [],
    transfers: [],
  };
}

export function isWindowsOs(os?: string): boolean {
  return typeof os === "string" && os.toLowerCase().includes("windows");
}

export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function getOwn<T>(map: Record<string, T>, key: string): T | undefined {
  // Read through proxy first so Vue reactive() tracks `key` even when absent,
  // then verify own-property ownership to block prototype/proxy-internal hits.
  const value = map[key];
  return hasOwn(map, key) ? value : undefined;
}

export function isValidNodeId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 128 &&
    !FORBIDDEN_NODE_IDS.has(id) &&
    !id.startsWith("__v_") &&
    !(id in Object.prototype)
  );
}

export function isValidEndpoint(endpoint: string): boolean {
  try {
    buildHttpBase(endpoint);
    return true;
  } catch {
    return false;
  }
}

interface SessionSecretEntry {
  token?: string;
  mqttPassword?: string;
}

function safeLoadSessionSecrets(): Record<string, SessionSecretEntry> {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const raw = sessionStorage.getItem(SESSION_SECRETS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SessionSecretEntry> = {};
    for (const [nodeId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isValidNodeId(nodeId) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      out[nodeId] = entry as SessionSecretEntry;
    }
    return out;
  } catch {
    return {};
  }
}

function safeSaveSessionSecrets(list: ManagedNode[]): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const payload: Record<string, SessionSecretEntry> = {};
    let hasAny = false;
    for (const n of list) {
      if (resolveTokenStorageMode(n) === "session" && isValidNodeId(n.id)) {
        payload[n.id] = {
          token: n.token,
          mqttPassword: n.mqttPassword ?? "",
        };
        hasAny = true;
      }
    }
    if (hasAny) {
      sessionStorage.setItem(SESSION_SECRETS_STORAGE_KEY, JSON.stringify(payload));
    } else {
      sessionStorage.removeItem(SESSION_SECRETS_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function safeLoadNodes(): ManagedNode[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(NODES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const sessionSecrets = safeLoadSessionSecrets();
    const seenIds = new Set<string>();
    const result: ManagedNode[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      if (typeof o.id !== "string" || typeof o.name !== "string" || typeof o.endpoint !== "string") {
        continue;
      }
      const id = o.id.trim();
      const endpoint = o.endpoint.trim();
      const pref: TransportPreference =
        o.preferTransport === "ws" || o.preferTransport === "http" || o.preferTransport === "mqtt"
          ? o.preferTransport
          : "auto";
      const endpointValid = pref === "mqtt" ? isValidMqttEndpoint(endpoint) : isValidEndpoint(endpoint);
      if (!isValidNodeId(id) || seenIds.has(id) || !endpoint || !endpointValid) {
        continue;
      }
      const savedToken = typeof o.token === "string" ? o.token : "";
      const savedMqttPassword = typeof o.mqttPassword === "string" ? o.mqttPassword : "";
      const rawStorage = o.tokenStorage;
      let tokenStorage: TokenStorageMode;
      if (rawStorage === "memory" || rawStorage === "session" || rawStorage === "local") {
        tokenStorage = rawStorage;
      } else if (typeof o.rememberToken === "boolean") {
        tokenStorage = o.rememberToken ? "local" : "memory";
      } else {
        tokenStorage = Boolean(savedToken) || Boolean(savedMqttPassword) ? "local" : "memory";
      }
      const sessionEntry = tokenStorage === "session" ? getOwn(sessionSecrets, id) : undefined;
      const token =
        tokenStorage === "local"
          ? savedToken
          : tokenStorage === "session" && typeof sessionEntry?.token === "string"
            ? sessionEntry.token
            : "";
      const mqttPassword =
        tokenStorage === "local"
          ? savedMqttPassword
          : tokenStorage === "session" && typeof sessionEntry?.mqttPassword === "string"
            ? sessionEntry.mqttPassword
            : "";
      const mqttNodeId = typeof o.mqttNodeId === "string" ? o.mqttNodeId.trim() : "";
      const mqttPrefix =
        typeof o.mqttPrefix === "string" && o.mqttPrefix.trim() ? o.mqttPrefix.trim() : "opslet";
      const mqttUsername =
        typeof o.mqttUsername === "string" && o.mqttUsername.trim()
          ? o.mqttUsername.trim()
          : undefined;
      if (pref === "mqtt") {
        if (!isValidMqttNodeId(mqttNodeId) || !isValidMqttPrefix(mqttPrefix)) {
          continue;
        }
        if (mqttPassword && !mqttUsername) {
          continue;
        }
      }
      seenIds.add(id);
      result.push({
        id,
        name: o.name.trim() || endpoint,
        group: typeof o.group === "string" && o.group.trim() ? o.group.trim() : undefined,
        endpoint,
        token,
        rememberToken: tokenStorage === "local",
        tokenStorage,
        preferTransport: pref,
        encrypt: o.encrypt === true,
        mqttNodeId: mqttNodeId || undefined,
        mqttPrefix: pref === "mqtt" || mqttPrefix !== "opslet" ? mqttPrefix : undefined,
        mqttUsername,
        mqttPassword,
      });
    }
    return result;
  } catch {
    return [];
  }
}

function safeSaveNodes(list: ManagedNode[]): void {
  safeSaveSessionSecrets(list);
  if (typeof localStorage === "undefined") return;
  try {
    const sanitized = list.map((n) => {
      const storage = resolveTokenStorageMode(n);
      const isLocal = storage === "local";
      return {
        ...n,
        tokenStorage: storage,
        rememberToken: isLocal,
        token: isLocal ? n.token : "",
        mqttPassword: isLocal ? (n.mqttPassword ?? "") : "",
      };
    });
    localStorage.setItem(NODES_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // ignore quota errors
  }
}

function safeLoadStringMap(key: string, maxPerNode: number): Record<string, string[]> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [nodeId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isValidNodeId(nodeId) || !Array.isArray(list)) continue;
      out[nodeId] = list
        .filter((x): x is string => typeof x === "string" && x.length > 0)
        .slice(-maxPerNode);
    }
    return out;
  } catch {
    return {};
  }
}

function safeSaveStringMap(key: string, map: Record<string, string[]>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

/* =========================================================================
 * Reactive Singleton Store State
 * ========================================================================= */

export const nodes = ref<ManagedNode[]>(safeLoadNodes());
export const runtimes = reactive<Record<string, NodeRuntime>>({});
export const selectedNodeId = ref<string | null>(nodes.value[0]?.id ?? null);
export const checkedNodeIds = ref<string[]>([]);
export const batchRecords = ref<BatchExecRecord[]>([]);
export const batchTransfers = ref<BatchTransferRecord[]>([]);
export const commandHistoryMap = reactive<Record<string, string[]>>(
  safeLoadStringMap(HISTORY_STORAGE_KEY, MAX_CMD_HISTORY_PER_NODE),
);
export const recentPathsMap = reactive<Record<string, string[]>>(
  safeLoadStringMap(RECENT_PATHS_STORAGE_KEY, MAX_RECENT_PATHS_PER_NODE),
);

// Non-reactive connection/handle/full-log/file registries (never proxied by Vue)
export const connections = new Map<string, NodeConnection>();
export const connectingPromises = new Map<string, Promise<NodeInfo>>();
export const execHandles = new Map<string, RemoteExecHandle>();
export const batchControls = new Map<string, { cancelled: boolean; handles: Set<RemoteExecHandle> }>();
export const fullLogs = new Map<string, { chunks: string[]; bytes: number }>();
let totalFullLogsBytes = 0;
export const transferAborters = new Map<string, { nodeId: string; controller: AbortController }>();
export const uploadFileRefs = new Map<string, { nodeId: string; file: File }>();
export const batchUploadFiles = new Map<string, File>();
export const batchTransferAborters = new Map<string, Map<string, AbortController>>();

for (const n of nodes.value) {
  runtimes[n.id] = createEmptyRuntime();
}

export function getNodeRuntime(id: string): NodeRuntime | undefined {
  return isValidNodeId(id) ? getOwn(runtimes, id) : undefined;
}

export function ensureRuntime(id: string): NodeRuntime {
  if (!isValidNodeId(id)) {
    throw new Error(`Invalid node id: ${id}`);
  }
  if (!hasOwn(runtimes, id)) {
    runtimes[id] = createEmptyRuntime();
  }
  return runtimes[id];
}

export function persist(): void {
  safeSaveNodes(nodes.value);
}

export function persistCommandHistory(): void {
  safeSaveStringMap(HISTORY_STORAGE_KEY, commandHistoryMap);
}

export function persistRecentPaths(): void {
  safeSaveStringMap(RECENT_PATHS_STORAGE_KEY, recentPathsMap);
}

export function cleanupNodePersistedMeta(nodeId: string): void {
  if (hasOwn(commandHistoryMap, nodeId)) {
    delete commandHistoryMap[nodeId];
    persistCommandHistory();
  }
  if (hasOwn(recentPathsMap, nodeId)) {
    delete recentPathsMap[nodeId];
    persistRecentPaths();
  }
  for (const [transferId, entry] of [...uploadFileRefs]) {
    if (entry.nodeId === nodeId) {
      uploadFileRefs.delete(transferId);
    }
  }
}

export function addFullLogBytes(delta: number): void {
  totalFullLogsBytes = Math.max(0, totalFullLogsBytes + delta);
}

export function deleteFullLog(recordId: string): void {
  const existing = fullLogs.get(recordId);
  if (existing) {
    totalFullLogsBytes = Math.max(0, totalFullLogsBytes - existing.bytes);
    fullLogs.delete(recordId);
  }
}

function findExecRecord(recordId: string): ExecHistoryRecord | undefined {
  for (const rt of Object.values(runtimes)) {
    const rec = rt.execRecords.find((r) => r.id === recordId);
    if (rec) return rec;
  }
  return undefined;
}

export function evictFullLogsIfNeeded(keepRecordId: string): void {
  if (totalFullLogsBytes <= MAX_TOTAL_FULL_LOGS_BYTES) return;
  for (const [id, entry] of fullLogs) {
    if (totalFullLogsBytes <= MAX_TOTAL_FULL_LOGS_BYTES) break;
    if (id === keepRecordId || execHandles.has(id)) continue;
    totalFullLogsBytes = Math.max(0, totalFullLogsBytes - entry.bytes);
    fullLogs.delete(id);
    const rec = findExecRecord(id);
    if (rec) {
      rec.fullLogEvicted = true;
    }
  }
}

export function isTransferActive(t: { phase: FileTransferRecord["phase"] }): boolean {
  return t.phase === "hashing" || t.phase === "transferring" || t.phase === "verifying";
}

export function countActiveTasks(rt?: NodeRuntime | null): number {
  if (!rt) return 0;
  return rt.execRecords.filter((r) => r.status === "running").length;
}

export function countActiveTransfers(rt?: NodeRuntime | null): number {
  if (!rt) return 0;
  return rt.transfers.filter(isTransferActive).length;
}
