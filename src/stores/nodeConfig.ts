// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { buildHttpBase, type TransportPreference } from "../client/nodeConnection.ts";
import { t } from "../i18n/index.ts";
import {
  buildMqttWsUrl,
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId as isValidMqttNodeId,
} from "../proto/mqtt.ts";
import { disconnectNode } from "./nodeConn.ts";
import {
  checkedNodeIds,
  cleanupNodePersistedMeta,
  connections,
  createEmptyRuntime,
  deleteFullLog,
  execHandles,
  generateId,
  getOwn,
  isValidEndpoint,
  isValidNodeId,
  nodes,
  persist,
  resolveTokenStorageMode,
  runtimes,
  selectedNodeId,
} from "./nodeState.ts";
import { type ManagedNode, MAX_IMPORT_NODES } from "./nodeTypes.ts";
import { exportSnippetsData, importSnippetsData } from "./snippetStore.ts";

export interface NodeTargetInput {
  group?: string;
  endpoint: string;
  preferTransport?: TransportPreference;
  mqttNodeId?: string;
  mqttPrefix?: string;
}

export interface ImportDuplicateItem {
  index: number;
  name: string;
  reason: "existing" | "internal";
  conflictName: string;
}

export interface ImportNodesPreview {
  total: number;
  toAdd: number;
  toUpdate: number;
  duplicates: ImportDuplicateItem[];
  snippetsCount: number;
}

export function getNodeTargetKey(input: NodeTargetInput): string | null {
  const endpoint = input.endpoint.trim();
  if (!endpoint) return null;
  const group = input.group?.trim() ?? "";
  const pref = input.preferTransport ?? "auto";
  if (pref === "mqtt") {
    const nodeId = input.mqttNodeId?.trim() ?? "";
    const prefix = input.mqttPrefix?.trim() || "opslet";
    if (!isValidMqttNodeId(nodeId) || !isValidMqttPrefix(prefix)) {
      return null;
    }
    try {
      return JSON.stringify([group, "mqtt", buildMqttWsUrl(endpoint), prefix, nodeId]);
    } catch {
      return null;
    }
  }
  try {
    return JSON.stringify([group, "direct", buildHttpBase(endpoint)]);
  } catch {
    return null;
  }
}

export function findDuplicateNode(
  input: NodeTargetInput,
  excludeId?: string,
): ManagedNode | null {
  const key = getNodeTargetKey(input);
  if (!key) return null;
  for (const existing of nodes.value) {
    if (excludeId && existing.id === excludeId) continue;
    if (getNodeTargetKey(existing) === key) {
      return existing;
    }
  }
  return null;
}

export function addNode(input: Omit<ManagedNode, "id">): ManagedNode {
  const pref = input.preferTransport ?? "auto";
  const mqttUsername = input.mqttUsername?.trim() || undefined;
  const mqttPassword = input.mqttPassword ?? "";
  if (pref === "mqtt" && mqttPassword && !mqttUsername) {
    throw new Error(t("nodeForm.errMqttPassNeedsUser"));
  }
  const dup = findDuplicateNode(input);
  if (dup) {
    throw new Error(t("nodeForm.errDuplicateNode", { name: dup.name }));
  }
  const tokenStorage = resolveTokenStorageMode(input);
  const node: ManagedNode = {
    id: generateId("node"),
    name: input.name.trim() || input.endpoint.trim(),
    group: input.group?.trim() || undefined,
    endpoint: input.endpoint.trim(),
    token: input.token,
    rememberToken: tokenStorage === "local",
    tokenStorage,
    preferTransport: pref,
    encrypt: Boolean(input.encrypt),
    mqttNodeId: input.mqttNodeId?.trim() || undefined,
    mqttPrefix: input.mqttPrefix?.trim() || undefined,
    mqttUsername,
    mqttPassword,
  };
  nodes.value.push(node);
  runtimes[node.id] = createEmptyRuntime();
  if (!selectedNodeId.value) {
    selectedNodeId.value = node.id;
  }
  persist();
  return node;
}

export function updateNode(id: string, patch: Partial<Omit<ManagedNode, "id">>): void {
  const target = nodes.value.find((n) => n.id === id);
  if (!target) return;
  const nextGroup = "group" in patch ? (patch.group?.trim() || undefined) : target.group;
  const nextTransport = patch.preferTransport ?? target.preferTransport;
  const nextEndpoint = patch.endpoint !== undefined ? patch.endpoint.trim() : target.endpoint;
  const nextMqttNodeId =
    "mqttNodeId" in patch ? (patch.mqttNodeId?.trim() || undefined) : target.mqttNodeId;
  const nextMqttPrefix =
    "mqttPrefix" in patch ? (patch.mqttPrefix?.trim() || undefined) : target.mqttPrefix;
  const nextUsername =
    "mqttUsername" in patch ? (patch.mqttUsername?.trim() || undefined) : target.mqttUsername;
  const nextPassword =
    "mqttPassword" in patch ? (patch.mqttPassword ?? "") : (target.mqttPassword ?? "");
  if (nextTransport === "mqtt" && nextPassword && !nextUsername) {
    throw new Error(t("nodeForm.errMqttPassNeedsUser"));
  }
  const dup = findDuplicateNode(
    {
      group: nextGroup,
      endpoint: nextEndpoint,
      preferTransport: nextTransport,
      mqttNodeId: nextMqttNodeId,
      mqttPrefix: nextMqttPrefix,
    },
    id,
  );
  if (dup) {
    throw new Error(t("nodeForm.errDuplicateNode", { name: dup.name }));
  }
  const endpointChanged =
    nextEndpoint !== target.endpoint ||
    (patch.token !== undefined && patch.token !== target.token) ||
    nextTransport !== target.preferTransport ||
    (patch.encrypt !== undefined && Boolean(patch.encrypt) !== Boolean(target.encrypt)) ||
    (nextMqttNodeId ?? "") !== (target.mqttNodeId ?? "") ||
    (nextMqttPrefix ?? "") !== (target.mqttPrefix ?? "") ||
    (nextUsername ?? "") !== (target.mqttUsername ?? "") ||
    nextPassword !== (target.mqttPassword ?? "");

  if (patch.endpoint !== undefined) target.endpoint = nextEndpoint;
  if (patch.name !== undefined) target.name = patch.name.trim() || nextEndpoint;
  if ("group" in patch) target.group = nextGroup;
  if (patch.token !== undefined) target.token = patch.token;
  if (patch.tokenStorage !== undefined) {
    target.tokenStorage = patch.tokenStorage;
    target.rememberToken = patch.tokenStorage === "local";
  } else if (patch.rememberToken !== undefined) {
    target.rememberToken = patch.rememberToken;
    target.tokenStorage = patch.rememberToken ? "local" : "memory";
  }
  if (patch.preferTransport !== undefined) target.preferTransport = nextTransport;
  if (patch.encrypt !== undefined) target.encrypt = Boolean(patch.encrypt);
  if ("mqttNodeId" in patch) target.mqttNodeId = nextMqttNodeId;
  if ("mqttPrefix" in patch) target.mqttPrefix = nextMqttPrefix;
  if ("mqttUsername" in patch) target.mqttUsername = nextUsername;
  if ("mqttPassword" in patch) target.mqttPassword = nextPassword;
  persist();

  if (endpointChanged && connections.has(id)) {
    disconnectNode(id);
  }
}

export function removeNode(id: string): void {
  disconnectNode(id);
  const idx = nodes.value.findIndex((n) => n.id === id);
  if (idx !== -1) {
    nodes.value.splice(idx, 1);
  }
  const rt = getOwn(runtimes, id);
  if (rt) {
    for (const rec of rt.execRecords) {
      deleteFullLog(rec.id);
      execHandles.delete(rec.id);
    }
    delete runtimes[id];
  }
  cleanupNodePersistedMeta(id);
  checkedNodeIds.value = checkedNodeIds.value.filter((x) => x !== id);
  if (selectedNodeId.value === id) {
    selectedNodeId.value = nodes.value[0]?.id ?? null;
  }
  persist();
}

export function selectNode(id: string): void {
  if (nodes.value.some((n) => n.id === id)) {
    selectedNodeId.value = id;
  }
}

export function toggleCheckNode(id: string): void {
  const idx = checkedNodeIds.value.indexOf(id);
  if (idx === -1) {
    checkedNodeIds.value.push(id);
  } else {
    checkedNodeIds.value.splice(idx, 1);
  }
}

export function setCheckedNodes(ids: string[]): void {
  checkedNodeIds.value = ids.filter((id) => nodes.value.some((n) => n.id === id));
}

export function exportNodesJson(includeTokens: boolean, includeSnippets = false): string {
  const payload: Record<string, unknown> = {
    version: 1,
    exportedAt: new Date().toISOString(),
    nodes: nodes.value.map((n) => ({
      id: n.id,
      name: n.name,
      group: n.group,
      endpoint: n.endpoint,
      token: includeTokens ? n.token : "",
      preferTransport: n.preferTransport,
      encrypt: Boolean(n.encrypt),
      mqttNodeId: n.mqttNodeId,
      mqttPrefix: n.mqttPrefix,
      mqttUsername: n.mqttUsername,
      mqttPassword: includeTokens ? n.mqttPassword ?? "" : "",
    })),
  };
  if (includeSnippets) {
    payload.snippets = exportSnippetsData();
  }
  return JSON.stringify(payload, null, 2);
}

interface ParsedImportItem {
  node: ManagedNode;
  encryptProvided: boolean;
}

interface ParsedImportPayload {
  incoming: ParsedImportItem[];
  snippets?: unknown[];
}

interface PlannedImportOp {
  kind: "add" | "update";
  item: ManagedNode;
  encryptProvided: boolean;
  existingId?: string;
}

interface PlannedImport {
  ops: PlannedImportOp[];
  duplicates: ImportDuplicateItem[];
  snippets?: unknown[];
}

function parseImportPayload(jsonText: string): ParsedImportPayload {
  const parsed = JSON.parse(jsonText) as unknown;
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).nodes)
      ? ((parsed as Record<string, unknown>).nodes as unknown[])
      : null;

  if (!rawList) {
    throw new Error(t("importErr.invalidJson"));
  }
  if (rawList.length > MAX_IMPORT_NODES) {
    throw new Error(t("importErr.tooManyNodes", { max: MAX_IMPORT_NODES }));
  }

  const seenImportIds = new Set<string>();
  const incoming: ParsedImportItem[] = rawList.map((item, idx) => {
    const index = idx + 1;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(t("importErr.invalidItem", { index }));
    }
    const o = item as Record<string, unknown>;
    if (typeof o.endpoint !== "string" || !o.endpoint.trim()) {
      throw new Error(t("importErr.missingEndpoint", { index }));
    }
    const endpoint = o.endpoint.trim();
    const rawPref =
      o.preferTransport === undefined || o.preferTransport === null
        ? "auto"
        : o.preferTransport;
    if (
      rawPref !== "auto" &&
      rawPref !== "ws" &&
      rawPref !== "http" &&
      rawPref !== "mqtt"
    ) {
      throw new Error(t("importErr.invalidTransport", { index }));
    }
    const pref: TransportPreference = rawPref;
    const endpointValid = pref === "mqtt" ? isValidMqttEndpoint(endpoint) : isValidEndpoint(endpoint);
    if (!endpointValid) {
      throw new Error(t("importErr.invalidEndpoint", { index, endpoint }));
    }
    if (o.id !== undefined && o.id !== null) {
      if (typeof o.id !== "string" || !isValidNodeId(o.id.trim())) {
        throw new Error(t("importErr.invalidId", { index }));
      }
    }
    const id =
      typeof o.id === "string" && o.id.trim() ? o.id.trim() : generateId("node");
    if (seenImportIds.has(id)) {
      throw new Error(t("importErr.duplicateId", { index, id }));
    }
    seenImportIds.add(id);

    if (o.name !== undefined && o.name !== null && typeof o.name !== "string") {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "name" }));
    }
    const name =
      typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 256) : endpoint;

    if (o.group !== undefined && o.group !== null && typeof o.group !== "string") {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "group" }));
    }
    const group =
      typeof o.group === "string" && o.group.trim() ? o.group.trim().slice(0, 128) : undefined;

    if (o.token !== undefined && o.token !== null && typeof o.token !== "string") {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "token" }));
    }
    const token = typeof o.token === "string" ? o.token : "";
    if (token.length > 4096) {
      throw new Error(t("importErr.tokenTooLong", { index }));
    }

    if (
      o.mqttNodeId !== undefined &&
      o.mqttNodeId !== null &&
      typeof o.mqttNodeId !== "string"
    ) {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "mqttNodeId" }));
    }
    const mqttNodeId = typeof o.mqttNodeId === "string" ? o.mqttNodeId.trim() : "";
    if (pref === "mqtt" && !isValidMqttNodeId(mqttNodeId)) {
      throw new Error(t("importErr.invalidMqttNodeId", { index, value: mqttNodeId }));
    }
    if (
      o.mqttPrefix !== undefined &&
      o.mqttPrefix !== null &&
      typeof o.mqttPrefix !== "string"
    ) {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "mqttPrefix" }));
    }
    const mqttPrefix =
      typeof o.mqttPrefix === "string" && o.mqttPrefix.trim()
        ? o.mqttPrefix.trim()
        : "opslet";
    if (pref === "mqtt" && !isValidMqttPrefix(mqttPrefix)) {
      throw new Error(t("importErr.invalidMqttPrefix", { index, value: mqttPrefix }));
    }
    if (
      o.mqttUsername !== undefined &&
      o.mqttUsername !== null &&
      typeof o.mqttUsername !== "string"
    ) {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "mqttUsername" }));
    }
    const mqttUsername =
      typeof o.mqttUsername === "string" ? o.mqttUsername.trim() : "";
    if (
      o.mqttPassword !== undefined &&
      o.mqttPassword !== null &&
      typeof o.mqttPassword !== "string"
    ) {
      throw new Error(t("importErr.fieldMustBeString", { index, field: "mqttPassword" }));
    }
    const mqttPassword = typeof o.mqttPassword === "string" ? o.mqttPassword : "";
    if (pref === "mqtt" && mqttPassword && !mqttUsername) {
      throw new Error(t("importErr.mqttPassNeedsUser", { index }));
    }
    if (o.encrypt !== undefined && o.encrypt !== null && typeof o.encrypt !== "boolean") {
      throw new Error(t("importErr.fieldMustBeBoolean", { index, field: "encrypt" }));
    }
    const encryptProvided = typeof o.encrypt === "boolean";
    const encrypt = o.encrypt === true;

    return {
      encryptProvided,
      node: {
        id,
        name,
        group,
        endpoint,
        token,
        rememberToken: false,
        tokenStorage: "memory",
        preferTransport: pref,
        encrypt,
        mqttNodeId: mqttNodeId || undefined,
        mqttPrefix: pref === "mqtt" || mqttPrefix !== "opslet" ? mqttPrefix : undefined,
        mqttUsername: mqttUsername || undefined,
        mqttPassword,
      },
    };
  });

  const snippets =
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>).snippets)
      ? ((parsed as Record<string, unknown>).snippets as unknown[])
      : undefined;

  return { incoming, snippets };
}

function planImportNodes(jsonText: string, mode: "merge" | "replace"): PlannedImport {
  const { incoming, snippets } = parseImportPayload(jsonText);
  const existingById = new Map<string, ManagedNode>();
  type TargetOwner = { id: string; name: string; source: "existing" | "import" };
  const occupied = new Map<string, TargetOwner[]>();
  const existingKeyById = new Map<string, string>();

  const addOwner = (key: string, owner: TargetOwner): void => {
    const list = occupied.get(key);
    if (list) list.push(owner);
    else occupied.set(key, [owner]);
  };

  const removeOwner = (key: string, ownerId: string): void => {
    const list = occupied.get(key);
    if (!list) return;
    const next = list.filter((o) => o.id !== ownerId);
    if (next.length > 0) occupied.set(key, next);
    else occupied.delete(key);
  };

  if (mode === "merge") {
    for (const existing of nodes.value) {
      existingById.set(existing.id, existing);
      const key = getNodeTargetKey(existing);
      if (key) {
        existingKeyById.set(existing.id, key);
        addOwner(key, { id: existing.id, name: existing.name, source: "existing" });
      }
    }
  }

  const ops: PlannedImportOp[] = [];
  const duplicates: ImportDuplicateItem[] = [];

  for (let i = 0; i < incoming.length; i += 1) {
    const { node: item, encryptProvided } = incoming[i];
    const index = i + 1;
    const key = getNodeTargetKey(item);
    const byId = mode === "merge" ? existingById.get(item.id) : undefined;

    if (byId) {
      const conflict = key ? occupied.get(key)?.find((o) => o.id !== byId.id) : undefined;
      if (conflict) {
        duplicates.push({
          index,
          name: item.name,
          reason: conflict.source === "existing" ? "existing" : "internal",
          conflictName: conflict.name,
        });
        continue;
      }
      const prevKey = existingKeyById.get(byId.id);
      if (prevKey) {
        removeOwner(prevKey, byId.id);
      }
      if (key) {
        addOwner(key, { id: byId.id, name: item.name, source: "import" });
        existingKeyById.set(byId.id, key);
      } else {
        existingKeyById.delete(byId.id);
      }
      ops.push({ kind: "update", item, encryptProvided, existingId: byId.id });
    } else {
      const conflict = key ? occupied.get(key)?.[0] : undefined;
      if (conflict) {
        duplicates.push({
          index,
          name: item.name,
          reason: conflict.source === "existing" ? "existing" : "internal",
          conflictName: conflict.name,
        });
        continue;
      }
      if (key) {
        addOwner(key, { id: item.id, name: item.name, source: "import" });
      }
      ops.push({ kind: "add", item, encryptProvided });
    }
  }

  return { ops, duplicates, snippets };
}

export function previewImportNodesJson(
  jsonText: string,
  mode: "merge" | "replace",
): ImportNodesPreview {
  const plan = planImportNodes(jsonText, mode);
  let toAdd = 0;
  let toUpdate = 0;
  for (const op of plan.ops) {
    if (op.kind === "add") toAdd += 1;
    else toUpdate += 1;
  }
  return {
    total: plan.ops.length + plan.duplicates.length,
    toAdd,
    toUpdate,
    duplicates: plan.duplicates,
    snippetsCount: plan.snippets?.length ?? 0,
  };
}

function getSecretTargetKey(
  input: Pick<ManagedNode, "endpoint" | "preferTransport" | "mqttNodeId" | "mqttPrefix">,
): string | null {
  const endpoint = input.endpoint.trim();
  if (!endpoint) return null;
  const pref = input.preferTransport ?? "auto";
  if (pref === "mqtt") {
    const nodeId = input.mqttNodeId?.trim() ?? "";
    const prefix = input.mqttPrefix?.trim() || "opslet";
    if (!isValidMqttNodeId(nodeId) || !isValidMqttPrefix(prefix)) {
      return null;
    }
    try {
      return JSON.stringify(["mqtt", buildMqttWsUrl(endpoint), prefix, nodeId]);
    } catch {
      return null;
    }
  }
  try {
    return JSON.stringify([pref, buildHttpBase(endpoint)]);
  } catch {
    return null;
  }
}

export function importNodesJson(
  jsonText: string,
  mode: "merge" | "replace",
): { added: number; updated: number; skipped: number; snippetsImported: number } {
  const plan = planImportNodes(jsonText, mode);

  if (mode === "replace") {
    for (const old of [...nodes.value]) {
      removeNode(old.id);
    }
  }

  let added = 0;
  let updated = 0;
  for (const op of plan.ops) {
    const item = op.item;
    if (op.kind === "update" && op.existingId) {
      const existing = nodes.value.find((n) => n.id === op.existingId);
      if (existing) {
        // Only inherit existing secrets when the normalized target and transport remain identical.
        const existingTargetKey = getSecretTargetKey(existing);
        const itemTargetKey = getSecretTargetKey(item);
        const sameTarget = existingTargetKey !== null && existingTargetKey === itemTargetKey;
        const mergedToken = item.token || (sameTarget ? existing.token : "");
        const mergedMqttPassword =
          item.preferTransport === "mqtt" && item.mqttUsername
            ? item.mqttPassword ||
              (sameTarget && item.mqttUsername === existing.mqttUsername
                ? (existing.mqttPassword ?? "")
                : "")
            : "";
        updateNode(existing.id, {
          name: item.name,
          group: item.group,
          endpoint: item.endpoint,
          token: mergedToken,
          ...(item.token || item.mqttPassword || !sameTarget
            ? { rememberToken: false, tokenStorage: "memory" }
            : {}),
          preferTransport: item.preferTransport,
          encrypt: op.encryptProvided ? Boolean(item.encrypt) : Boolean(existing.encrypt),
          mqttNodeId: item.mqttNodeId,
          mqttPrefix: item.mqttPrefix,
          mqttUsername: item.mqttUsername,
          mqttPassword: mergedMqttPassword,
        });
        updated += 1;
        continue;
      }
    }
    nodes.value.push(item);
    runtimes[item.id] = createEmptyRuntime();
    added += 1;
  }

  let snippetsImported = 0;
  if (plan.snippets) {
    snippetsImported = importSnippetsData(plan.snippets, mode);
  }

  if (!selectedNodeId.value && nodes.value.length > 0) {
    selectedNodeId.value = nodes.value[0].id;
  }
  persist();
  return { added, updated, skipped: plan.duplicates.length, snippetsImported };
}
