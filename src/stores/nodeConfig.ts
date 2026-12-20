// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import type { TransportPreference } from "../client/nodeConnection.ts";
import {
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

export function addNode(input: Omit<ManagedNode, "id">): ManagedNode {
  const pref = input.preferTransport ?? "auto";
  const mqttUsername = input.mqttUsername?.trim() || undefined;
  const mqttPassword = input.mqttPassword ?? "";
  if (pref === "mqtt" && mqttPassword && !mqttUsername) {
    throw new Error("配置 MQTT Broker 密码时必须同时填写用户名");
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
  const nextTransport = patch.preferTransport ?? target.preferTransport;
  const nextUsername =
    "mqttUsername" in patch ? (patch.mqttUsername?.trim() || undefined) : target.mqttUsername;
  const nextPassword =
    "mqttPassword" in patch ? (patch.mqttPassword ?? "") : (target.mqttPassword ?? "");
  if (nextTransport === "mqtt" && nextPassword && !nextUsername) {
    throw new Error("配置 MQTT Broker 密码时必须同时填写用户名");
  }
  const endpointChanged =
    (patch.endpoint !== undefined && patch.endpoint.trim() !== target.endpoint) ||
    (patch.token !== undefined && patch.token !== target.token) ||
    (patch.preferTransport !== undefined && patch.preferTransport !== target.preferTransport) ||
    (patch.mqttNodeId !== undefined &&
      (patch.mqttNodeId?.trim() ?? "") !== (target.mqttNodeId ?? "")) ||
    (patch.mqttPrefix !== undefined &&
      (patch.mqttPrefix?.trim() ?? "") !== (target.mqttPrefix ?? "")) ||
    (patch.mqttUsername !== undefined &&
      (patch.mqttUsername?.trim() ?? "") !== (target.mqttUsername ?? "")) ||
    (patch.mqttPassword !== undefined && patch.mqttPassword !== (target.mqttPassword ?? ""));

  if (patch.name !== undefined) target.name = patch.name.trim() || target.endpoint;
  if ("group" in patch) target.group = patch.group?.trim() || undefined;
  if (patch.endpoint !== undefined) target.endpoint = patch.endpoint.trim();
  if (patch.token !== undefined) target.token = patch.token;
  if (patch.tokenStorage !== undefined) {
    target.tokenStorage = patch.tokenStorage;
    target.rememberToken = patch.tokenStorage === "local";
  } else if (patch.rememberToken !== undefined) {
    target.rememberToken = patch.rememberToken;
    target.tokenStorage = patch.rememberToken ? "local" : "memory";
  }
  if (patch.preferTransport !== undefined) target.preferTransport = patch.preferTransport;
  if ("mqttNodeId" in patch) target.mqttNodeId = patch.mqttNodeId?.trim() || undefined;
  if ("mqttPrefix" in patch) target.mqttPrefix = patch.mqttPrefix?.trim() || undefined;
  if ("mqttUsername" in patch) target.mqttUsername = patch.mqttUsername?.trim() || undefined;
  if ("mqttPassword" in patch) target.mqttPassword = patch.mqttPassword ?? "";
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
  const rt = runtimes[id];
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

export function importNodesJson(
  jsonText: string,
  mode: "merge" | "replace",
): { added: number; updated: number; snippetsImported: number } {
  const parsed = JSON.parse(jsonText) as unknown;
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).nodes)
      ? ((parsed as Record<string, unknown>).nodes as unknown[])
      : null;

  if (!rawList) {
    throw new Error("无效的节点配置 JSON：需要数组或包含 nodes 字段的对象");
  }
  if (rawList.length > MAX_IMPORT_NODES) {
    throw new Error(`节点数量超过上限（最多 ${MAX_IMPORT_NODES} 个）`);
  }

  const seenImportIds = new Set<string>();
  const incoming: ManagedNode[] = rawList.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`第 ${idx + 1} 项不是有效的节点对象`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.endpoint !== "string" || !o.endpoint.trim()) {
      throw new Error(`第 ${idx + 1} 项缺少有效的 endpoint 字符串字段`);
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
      throw new Error(`第 ${idx + 1} 项 preferTransport 仅支持 auto / ws / http / mqtt`);
    }
    const pref: TransportPreference = rawPref;
    const endpointValid = pref === "mqtt" ? isValidMqttEndpoint(endpoint) : isValidEndpoint(endpoint);
    if (!endpointValid) {
      throw new Error(`第 ${idx + 1} 项 endpoint 格式或协议不受支持: ${endpoint}`);
    }
    if (o.id !== undefined && o.id !== null) {
      if (typeof o.id !== "string" || !isValidNodeId(o.id.trim())) {
        throw new Error(`第 ${idx + 1} 项 id 字段非法`);
      }
    }
    const id =
      typeof o.id === "string" && o.id.trim() ? o.id.trim() : generateId("node");
    if (seenImportIds.has(id)) {
      throw new Error(`第 ${idx + 1} 项包含重复的节点 id: ${id}`);
    }
    seenImportIds.add(id);

    if (o.name !== undefined && o.name !== null && typeof o.name !== "string") {
      throw new Error(`第 ${idx + 1} 项 name 必须为字符串`);
    }
    const name =
      typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 256) : endpoint;

    if (o.group !== undefined && o.group !== null && typeof o.group !== "string") {
      throw new Error(`第 ${idx + 1} 项 group 必须为字符串`);
    }
    const group =
      typeof o.group === "string" && o.group.trim() ? o.group.trim().slice(0, 128) : undefined;

    if (o.token !== undefined && o.token !== null && typeof o.token !== "string") {
      throw new Error(`第 ${idx + 1} 项 token 必须为字符串`);
    }
    const token = typeof o.token === "string" ? o.token : "";
    if (token.length > 4096) {
      throw new Error(`第 ${idx + 1} 项 token 长度超限`);
    }

    if (
      o.mqttNodeId !== undefined &&
      o.mqttNodeId !== null &&
      typeof o.mqttNodeId !== "string"
    ) {
      throw new Error(`第 ${idx + 1} 项 mqttNodeId 必须为字符串`);
    }
    const mqttNodeId = typeof o.mqttNodeId === "string" ? o.mqttNodeId.trim() : "";
    if (pref === "mqtt" && !isValidMqttNodeId(mqttNodeId)) {
      throw new Error(`第 ${idx + 1} 项 mqttNodeId 缺失或非法: ${mqttNodeId}`);
    }
    if (
      o.mqttPrefix !== undefined &&
      o.mqttPrefix !== null &&
      typeof o.mqttPrefix !== "string"
    ) {
      throw new Error(`第 ${idx + 1} 项 mqttPrefix 必须为字符串`);
    }
    const mqttPrefix =
      typeof o.mqttPrefix === "string" && o.mqttPrefix.trim()
        ? o.mqttPrefix.trim()
        : "opslet";
    if (pref === "mqtt" && !isValidMqttPrefix(mqttPrefix)) {
      throw new Error(`第 ${idx + 1} 项 mqttPrefix 非法: ${mqttPrefix}`);
    }
    if (
      o.mqttUsername !== undefined &&
      o.mqttUsername !== null &&
      typeof o.mqttUsername !== "string"
    ) {
      throw new Error(`第 ${idx + 1} 项 mqttUsername 必须为字符串`);
    }
    const mqttUsername =
      typeof o.mqttUsername === "string" ? o.mqttUsername.trim() : "";
    if (
      o.mqttPassword !== undefined &&
      o.mqttPassword !== null &&
      typeof o.mqttPassword !== "string"
    ) {
      throw new Error(`第 ${idx + 1} 项 mqttPassword 必须为字符串`);
    }
    const mqttPassword = typeof o.mqttPassword === "string" ? o.mqttPassword : "";
    if (pref === "mqtt" && mqttPassword && !mqttUsername) {
      throw new Error(`第 ${idx + 1} 项配置了 mqttPassword 但未填写 mqttUsername`);
    }
    return {
      id,
      name,
      group,
      endpoint,
      token,
      rememberToken: false,
      tokenStorage: "memory",
      preferTransport: pref,
      mqttNodeId: mqttNodeId || undefined,
      mqttPrefix: pref === "mqtt" || mqttPrefix !== "opslet" ? mqttPrefix : undefined,
      mqttUsername: mqttUsername || undefined,
      mqttPassword,
    };
  });

  if (mode === "replace") {
    for (const old of [...nodes.value]) {
      removeNode(old.id);
    }
  }

  let added = 0;
  let updated = 0;
  for (const item of incoming) {
    const byId = nodes.value.find((n) => n.id === item.id);
    const byEndpoint = nodes.value.find((n) => n.endpoint === item.endpoint && n.name === item.name);
    const existing = byId ?? byEndpoint;
    if (existing) {
      const mergedMqttPassword =
        item.preferTransport === "mqtt" && item.mqttUsername
          ? item.mqttPassword ||
            (item.mqttUsername === existing.mqttUsername ? (existing.mqttPassword ?? "") : "")
          : "";
      updateNode(existing.id, {
        name: item.name,
        group: item.group,
        endpoint: item.endpoint,
        token: item.token || existing.token,
        ...(item.token || item.mqttPassword
          ? { rememberToken: false, tokenStorage: "memory" }
          : {}),
        preferTransport: item.preferTransport,
        mqttNodeId: item.mqttNodeId,
        mqttPrefix: item.mqttPrefix,
        mqttUsername: item.mqttUsername,
        mqttPassword: mergedMqttPassword,
      });
      updated += 1;
    } else {
      nodes.value.push(item);
      runtimes[item.id] = createEmptyRuntime();
      added += 1;
    }
  }

  let snippetsImported = 0;
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>).snippets)
  ) {
    snippetsImported = importSnippetsData(
      (parsed as Record<string, unknown>).snippets as unknown[],
      mode,
    );
  }

  if (!selectedNodeId.value && nodes.value.length > 0) {
    selectedNodeId.value = nodes.value[0].id;
  }
  persist();
  return { added, updated, snippetsImported };
}
