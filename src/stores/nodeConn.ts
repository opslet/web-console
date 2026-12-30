// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { markRaw } from "vue";
import {
  type ConfirmReloadResult,
  NodeConnection,
  type NodeInfo,
  type ReloadOptions,
  type ReloadResult,
  type RestartOptions,
  type RestartResult,
} from "../client/nodeConnection.ts";
import { t } from "../i18n/index.ts";
import {
  batchTransferAborters,
  connectingPromises,
  connections,
  ensureRuntime,
  getNodeRuntime,
  getOwn,
  isWindowsOs,
  nodes,
  persist,
  resolveTokenStorageMode,
  runtimes,
  transferAborters,
} from "./nodeState.ts";
import { requestTokenPrompt } from "./uiStore.ts";

export async function connectNode(id: string): Promise<NodeInfo> {
  const node = nodes.value.find((n) => n.id === id);
  if (!node) throw new Error("node not found");
  const rt = ensureRuntime(id);

  let conn = connections.get(id);
  if (conn && conn.status === "connected" && rt.info) {
    return rt.info;
  }
  const inflight = connectingPromises.get(id);
  if (inflight) {
    return inflight;
  }
  const reuseConnecting = Boolean(conn && conn.status === "connecting");
  if (conn && !reuseConnecting) {
    conn.disconnect();
    connections.delete(id);
    conn = undefined;
  }
  if (!reuseConnecting) {
    if (!node.token) {
      rt.status = "error";
      rt.error = t("err.tokenMissing");
      throw new Error(rt.error);
    }

    rt.error = undefined;
    conn = markRaw(
      new NodeConnection(
        node.endpoint,
        node.token,
        node.preferTransport,
        {
          onStatusChange(status, detail) {
            if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) return;
            rt.status = status;
            rt.activeTransport = conn?.activeTransport;
            if (status === "error") {
              rt.error = detail;
            } else if (status === "connected") {
              rt.error = undefined;
              rt.lastSeenAt = Date.now();
            } else if (status === "connecting") {
              rt.error = detail;
            } else if (status === "disconnected" && detail) {
              rt.error = detail;
            }
          },
          onInfoUpdate(info) {
            if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) return;
            const prevOs = rt.info?.os;
            rt.info = info;
            rt.lastSeenAt = Date.now();
            if (info.reload_pending_confirm && (info.reload_rollback_in_sec ?? 0) > 0) {
              rt.reloadConfirmDeadlineMs = Date.now() + (info.reload_rollback_in_sec ?? 0) * 1000;
            } else if (info.reload_pending_confirm === false) {
              rt.reloadConfirmDeadlineMs = undefined;
            }
            if (!isWindowsOs(prevOs) && isWindowsOs(info.os)) {
              rt.autoTrackPwd = false;
            }
          },
          onRttUpdate(rttMs, activeTasks, activeXfers, uptimeSec) {
            if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) return;
            rt.rttMs = rttMs;
            rt.lastSeenAt = Date.now();
            if (rt.info) {
              rt.info = {
                ...rt.info,
                active_tasks: activeTasks ?? rt.info.active_tasks,
                active_xfers: activeXfers ?? rt.info.active_xfers,
                uptime_sec: uptimeSec ?? rt.info.uptime_sec,
              };
            }
          },
        },
        15000,
        node.preferTransport === "mqtt"
          ? {
              nodeId: node.mqttNodeId ?? "",
              prefix: node.mqttPrefix || "opslet",
              username: node.mqttUsername || undefined,
              password: node.mqttPassword || undefined,
            }
          : undefined,
        Boolean(node.encrypt),
      ),
    );
    connections.set(id, conn);
  }

  const activeConn = conn!;
  const t0 = Date.now();
  let promise!: Promise<NodeInfo>;
  promise = (async (): Promise<NodeInfo> => {
    try {
      const info = await activeConn.connect();
      if (connections.get(id) !== activeConn || getNodeRuntime(id) !== rt) {
        if (connections.get(id) === activeConn) {
          connections.delete(id);
        }
        activeConn.disconnect();
        throw new Error(t("err.cancelled"));
      }
      rt.activeTransport = activeConn.activeTransport;
      rt.rttMs = Math.max(0, Date.now() - t0);
      if (!rt.cwdInitialized) {
        if (info.cwd) {
          rt.cwd = info.cwd;
        }
        rt.cwdInitialized = true;
      }
      return info;
    } catch (err) {
      if (connections.get(id) === activeConn && getNodeRuntime(id) === rt) {
        if (activeConn.status !== "connecting") {
          rt.error = (err as Error).message;
          rt.status = "error";
        }
      }
      throw err;
    } finally {
      if (connectingPromises.get(id) === promise) {
        connectingPromises.delete(id);
      }
    }
  })();

  connectingPromises.set(id, promise);
  return promise;
}

export async function connectNodeInteractive(id: string): Promise<NodeInfo | null> {
  const node = nodes.value.find((n) => n.id === id);
  if (!node) return null;
  const needToken = !node.token;
  const showMqttPassword =
    node.preferTransport === "mqtt" && Boolean(node.mqttUsername) && !node.mqttPassword;
  if (needToken || showMqttPassword) {
    const prompted = await requestTokenPrompt({
      nodeName: node.name,
      endpoint: node.endpoint,
      needToken,
      showMqttPassword,
      mqttUsername: node.mqttUsername,
      defaultStorageMode: resolveTokenStorageMode(node),
    });
    if (!prompted) return null;
    // Re-check node still exists after awaiting modal
    const current = nodes.value.find((n) => n.id === id);
    if (!current) return null;
    if (needToken && prompted.token) {
      current.token = prompted.token;
    }
    if (showMqttPassword && prompted.mqttPassword) {
      current.mqttPassword = prompted.mqttPassword;
    }
    current.tokenStorage = prompted.storageMode;
    current.rememberToken = prompted.storageMode === "local";
    persist();
  }
  return connectNode(id);
}

export function disconnectNode(id: string): void {
  clearHttpRestartPoll(id);
  connectingPromises.delete(id);
  for (const [transferId, entry] of [...transferAborters]) {
    if (entry.nodeId === id) {
      entry.controller.abort();
      transferAborters.delete(transferId);
    }
  }
  for (const [batchId, map] of [...batchTransferAborters]) {
    const ac = map.get(id);
    if (ac) {
      ac.abort();
      map.delete(id);
      if (map.size === 0) {
        batchTransferAborters.delete(batchId);
      }
    }
  }
  const conn = connections.get(id);
  if (conn) {
    connections.delete(id);
    conn.disconnect();
  }
  const rt = getOwn(runtimes, id);
  if (rt) {
    rt.status = "disconnected";
    rt.activeTransport = undefined;
    rt.rttMs = undefined;
    rt.error = undefined;
  }
}

export async function connectAllNodes(): Promise<void> {
  await Promise.allSettled(nodes.value.map((n) => connectNode(n.id)));
}

export function disconnectAllNodes(): void {
  for (const n of nodes.value) {
    disconnectNode(n.id);
  }
}

export async function refreshNodeInfo(id: string): Promise<void> {
  if (!nodes.value.some((n) => n.id === id)) {
    throw new Error("node not found");
  }
  const conn = connections.get(id);
  const rt = getNodeRuntime(id);
  if (!conn || conn.status !== "connected" || !rt) {
    await connectNode(id);
    return;
  }
  const t0 = Date.now();
  try {
    const info = await conn.fetchInfo();
    if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) {
      return;
    }
    const prevOs = rt.info?.os;
    rt.rttMs = Math.max(0, Date.now() - t0);
    rt.info = info;
    if (!isWindowsOs(prevOs) && isWindowsOs(info.os)) {
      rt.autoTrackPwd = false;
    }
    rt.error = undefined;
  } catch (err) {
    if (connections.get(id) === conn && getNodeRuntime(id) === rt) {
      rt.error = (err as Error).message;
    }
    throw err;
  }
}

export async function refreshAllOnlineNodes(): Promise<void> {
  const onlineIds = nodes.value
    .filter((n) => getOwn(runtimes, n.id)?.status === "connected")
    .map((n) => n.id);
  await Promise.allSettled(onlineIds.map((id) => refreshNodeInfo(id)));
}

export async function pingNode(id: string): Promise<void> {
  const conn = connections.get(id);
  if (!conn || conn.status !== "connected") return;
  await conn.ping();
}

export async function reloadNode(id: string, opts: ReloadOptions = {}): Promise<ReloadResult> {
  if (!nodes.value.some((n) => n.id === id)) {
    throw new Error("node not found");
  }
  const conn = connections.get(id);
  const rt = getNodeRuntime(id);
  if (!conn || conn.status !== "connected" || !rt) {
    throw new Error(t("overview.notConnected"));
  }
  const res = await conn.reload(opts);
  if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) {
    return res;
  }
  rt.reloadConfigPath = res.config_path;
  if (res.confirm_timeout_sec > 0) {
    rt.reloadConfirmDeadlineMs = Date.now() + res.confirm_timeout_sec * 1000;
    disconnectNode(id);
  }
  return res;
}

export async function confirmNodeReload(id: string): Promise<ConfirmReloadResult> {
  if (!nodes.value.some((n) => n.id === id)) {
    throw new Error("node not found");
  }
  const conn = connections.get(id);
  const rt = getNodeRuntime(id);
  if (!conn || conn.status !== "connected" || !rt) {
    throw new Error(t("overview.notConnected"));
  }
  const res = await conn.confirmReload();
  if (connections.get(id) !== conn || getNodeRuntime(id) !== rt) {
    return res;
  }
  rt.reloadConfirmDeadlineMs = undefined;
  return res;
}

const httpRestartPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
const httpRestartPollGen = new Map<string, number>();

function clearHttpRestartPoll(id: string): void {
  httpRestartPollGen.set(id, (httpRestartPollGen.get(id) ?? 0) + 1);
  const timer = httpRestartPollTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    httpRestartPollTimers.delete(id);
  }
}

function scheduleHttpRestartRefresh(id: string, expectedConn: NodeConnection): void {
  clearHttpRestartPoll(id);
  const gen = httpRestartPollGen.get(id) ?? 0;
  let attempts = 0;
  const maxAttempts = 8;

  const isCurrent = () =>
    httpRestartPollGen.get(id) === gen &&
    connections.get(id) === expectedConn &&
    expectedConn.status === "connected" &&
    expectedConn.activeTransport === "http";

  const pollOnce = () => {
    httpRestartPollTimers.delete(id);
    if (!isCurrent()) {
      return;
    }
    attempts++;
    void expectedConn
      .fetchInfo()
      .then((info) => {
        if (!isCurrent()) return;
        const rt = getNodeRuntime(id);
        if (!rt) return;
        rt.info = info;
        rt.error = undefined;
      })
      .catch(() => {
        if (!isCurrent() || attempts >= maxAttempts) return;
        httpRestartPollTimers.set(id, setTimeout(pollOnce, 1500));
      });
  };

  httpRestartPollTimers.set(id, setTimeout(pollOnce, 1500));
}

export async function restartNode(
  id: string,
  opts: RestartOptions = {},
): Promise<RestartResult> {
  if (!nodes.value.some((n) => n.id === id)) {
    throw new Error("node not found");
  }
  const conn = connections.get(id);
  if (!conn || conn.status !== "connected") {
    throw new Error(t("overview.notConnected"));
  }
  const activeTransport = conn.activeTransport;
  const res = await conn.restart(opts);
  if (
    activeTransport === "http" &&
    connections.get(id) === conn &&
    conn.status === "connected" &&
    conn.activeTransport === "http"
  ) {
    scheduleHttpRestartRefresh(id, conn);
  }
  return res;
}
