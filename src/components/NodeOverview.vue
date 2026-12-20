<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  connectAllNodes,
  connectNodeInteractive,
  countActiveTasks,
  countActiveTransfers,
  disconnectAllNodes,
  disconnectNode,
  pingNode,
  refreshAllOnlineNodes,
  refreshNodeInfo,
  selectNode,
  useNodeStore,
} from "../stores/nodeStore.ts";
import { showToast } from "../stores/uiStore.ts";
import { formatBytes } from "../utils/format.ts";

const { nodes, runtimes, selectedNode, selectedRuntime, onlineCount } = useNodeStore();

const overviewMode = ref<"single" | "fleet">(selectedNode.value ? "single" : "fleet");
const busyNodeIds = ref<Set<string>>(new Set());
const refreshingFleet = ref(false);
const busy = computed(() => {
  const id = selectedNode.value?.id;
  return id ? busyNodeIds.value.has(id) : false;
});
const actionMsg = ref("");

function setNodeBusy(nodeId: string, isBusy: boolean): void {
  const next = new Set(busyNodeIds.value);
  if (isBusy) next.add(nodeId);
  else next.delete(nodeId);
  busyNodeIds.value = next;
}

watch(
  () => selectedNode.value?.id,
  (id) => {
    actionMsg.value = "";
    if (!id) {
      overviewMode.value = "fleet";
    }
  },
);

function formatUptime(sec?: number): string {
  if (sec === undefined || sec < 0) return "-";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${String(h).padStart(2, "0")}h`);
  parts.push(`${String(m).padStart(2, "0")}m`);
  parts.push(`${String(s).padStart(2, "0")}s`);
  return parts.join(" ");
}

const localActiveTasks = computed(() => countActiveTasks(selectedRuntime.value));
const localActiveXfers = computed(() => countActiveTransfers(selectedRuntime.value));

const fleetStats = computed(() => {
  let online = 0;
  let connecting = 0;
  let offline = 0;
  let error = 0;
  let tasks = 0;
  let xfers = 0;
  for (const n of nodes.value) {
    const rt = runtimes[n.id];
    const st = rt?.status ?? "disconnected";
    if (st === "connected") online += 1;
    else if (st === "connecting") connecting += 1;
    else if (st === "error") error += 1;
    else offline += 1;
    tasks += countActiveTasks(rt);
    xfers += countActiveTransfers(rt);
  }
  return {
    total: nodes.value.length,
    online,
    connecting,
    activeConns: online + connecting,
    offline,
    error,
    tasks,
    xfers,
  };
});

function statusLabel(status?: string): string {
  switch (status) {
    case "connected":
      return "在线";
    case "connecting":
      return "连接中";
    case "error":
      return "异常";
    default:
      return "离线";
  }
}

function statusBadgeClass(status?: string): string {
  switch (status) {
    case "connected":
      return "badge-green";
    case "connecting":
      return "badge-amber";
    case "error":
      return "badge-red";
    default:
      return "";
  }
}

function rttBadgeClass(rtt?: number): string {
  if (rtt === undefined) return "";
  if (rtt < 80) return "badge-green";
  if (rtt < 250) return "badge-amber";
  return "badge-red";
}

async function handleRefresh(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId) return;
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    await refreshNodeInfo(targetId);
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = "节点信息已刷新";
    }
    showToast("节点信息已刷新", "success");
  } catch (err) {
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = `刷新失败: ${(err as Error).message}`;
    }
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handlePing(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId) return;
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    await pingNode(targetId);
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = `Ping 成功 (${selectedRuntime.value?.rttMs ?? 0} ms)`;
    }
  } catch (err) {
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = `Ping 失败: ${(err as Error).message}`;
    }
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handleConnect(nodeId?: string): Promise<void> {
  const targetId = nodeId ?? selectedNode.value?.id;
  if (!targetId) return;
  setNodeBusy(targetId, true);
  if (targetId === selectedNode.value?.id) actionMsg.value = "";
  try {
    await connectNodeInteractive(targetId);
  } catch (err) {
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = (err as Error).message;
    }
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handleRefreshAllOnline(): Promise<void> {
  if (refreshingFleet.value) return;
  refreshingFleet.value = true;
  try {
    await refreshAllOnlineNodes();
    showToast("已刷新全部在线节点信息", "success");
  } finally {
    refreshingFleet.value = false;
  }
}

function inspectNode(nodeId: string): void {
  selectNode(nodeId);
  overviewMode.value = "single";
}
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 14px">
    <!-- Mode Switch Bar -->
    <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
      <div class="toolbar-row">
        <button
          v-if="selectedNode"
          class="tab-btn"
          :class="{ active: overviewMode === 'single' }"
          @click="overviewMode = 'single'"
        >
          当前节点详情 ({{ selectedNode.name }})
        </button>
        <button
          class="tab-btn"
          :class="{ active: overviewMode === 'fleet' }"
          @click="overviewMode = 'fleet'"
        >
          全部节点总览
          <span class="badge badge-blue">{{ onlineCount }}/{{ nodes.length }}</span>
        </button>
      </div>
    </div>

    <!-- SINGLE NODE DETAIL -->
    <template v-if="overviewMode === 'single' && selectedNode && selectedRuntime">
      <div class="card">
        <div class="card-title">
          <span>节点连接状态与基本信息</span>
          <div class="toolbar-row">
            <span v-if="actionMsg" style="font-size: 12px; color: var(--text-secondary)">
              {{ actionMsg }}
            </span>
            <button
              v-if="selectedRuntime.status === 'connected'"
              class="btn btn-sm"
              :disabled="busy"
              @click="handlePing"
            >
              Ping 测速
            </button>
            <button
              v-if="selectedRuntime.status === 'connected'"
              class="btn btn-sm"
              :disabled="busy"
              @click="handleRefresh"
            >
              刷新 sys.info
            </button>
            <button
              v-if="selectedRuntime.status === 'connected' || selectedRuntime.status === 'connecting'"
              class="btn btn-sm btn-danger-soft"
              @click="disconnectNode(selectedNode.id)"
            >
              {{ selectedRuntime.status === "connecting" ? "取消连接" : "断开连接" }}
            </button>
            <button
              v-else
              class="btn btn-sm btn-primary"
              :disabled="busy"
              @click="handleConnect()"
            >
              立即连接
            </button>
          </div>
        </div>

        <div class="kv-grid">
          <div class="kv-item">
            <div class="kv-label">节点标识 (node_id)</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.node_id ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">主机名 (hostname)</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.hostname ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">系统 / 架构 (os / arch)</div>
            <div class="kv-value mono">
              {{ selectedRuntime.info ? `${selectedRuntime.info.os} / ${selectedRuntime.info.arch}` : "-" }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">Agent 版本</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.version ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">当前链路 / 偏好</div>
            <div class="kv-value">
              <span class="badge badge-cyan">
                {{ selectedRuntime.activeTransport?.toUpperCase() ?? "未连接" }}
              </span>
              <span style="margin-left: 6px; color: var(--text-muted); font-size: 12px">
                (偏好: {{ selectedNode.preferTransport }})
              </span>
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">往返延迟 (RTT)</div>
            <div class="kv-value mono">
              {{ selectedRuntime.rttMs !== undefined ? `${selectedRuntime.rttMs} ms` : "-" }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">Agent 运行时间 (uptime)</div>
            <div class="kv-value mono">{{ formatUptime(selectedRuntime.info?.uptime_sec) }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">默认工作目录 (cwd)</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.cwd ?? selectedRuntime.cwd }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">活跃任务 / 传输（远端）</div>
            <div class="kv-value mono">
              {{
                selectedRuntime.info
                  ? `${selectedRuntime.info.active_tasks} 任务 / ${selectedRuntime.info.active_xfers} 传输`
                  : "-"
              }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">活跃任务 / 传输（本控制台）</div>
            <div class="kv-value mono">
              {{ localActiveTasks }} 任务 / {{ localActiveXfers }} 传输
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>编译期裁剪能力位 (caps) 与资源上限 (limits)</span>
        </div>

        <div v-if="selectedRuntime.info" style="display: flex; flex-direction: column; gap: 12px">
          <div style="display: flex; gap: 8px; flex-wrap: wrap">
            <span
              v-for="cap in selectedRuntime.info.caps"
              :key="cap"
              class="badge badge-blue"
              style="font-size: 12px; padding: 3px 9px"
            >
              {{ cap }}
            </span>
            <span v-if="selectedRuntime.info.caps.length === 0" style="color: var(--text-muted)">
              无上报能力位
            </span>
          </div>

          <div class="kv-grid">
            <div class="kv-item">
              <div class="kv-label">最大并发命令槽位 (max_tasks)</div>
              <div class="kv-value mono">{{ selectedRuntime.info.limits.max_tasks }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">最大并发传输槽位 (max_xfers)</div>
              <div class="kv-value mono">{{ selectedRuntime.info.limits.max_xfers }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">协商分片大小 (chunk_size)</div>
              <div class="kv-value mono">{{ formatBytes(selectedRuntime.info.limits.chunk_size) }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">滑动窗口 (window)</div>
              <div class="kv-value mono">{{ selectedRuntime.info.limits.window }} 帧</div>
            </div>
          </div>
        </div>

        <div v-else style="color: var(--text-muted)">
          请先连接节点以获取 <code class="mono">sys.info</code> 能力位与资源限制信息。
        </div>
      </div>
    </template>

    <!-- FLEET DASHBOARD -->
    <template v-else>
      <div class="card">
        <div class="card-title" style="flex-wrap: wrap">
          <div class="toolbar-row" style="flex-wrap: wrap">
            <span>全部节点运行状态总表</span>
            <span class="badge">总计 {{ fleetStats.total }}</span>
            <span class="badge badge-green">在线 {{ fleetStats.online }}</span>
            <span class="badge">离线 {{ fleetStats.offline }}</span>
            <span v-if="fleetStats.error > 0" class="badge badge-red">异常 {{ fleetStats.error }}</span>
            <span v-if="fleetStats.tasks + fleetStats.xfers > 0" class="badge badge-blue">
              本地活跃 {{ fleetStats.tasks }} 任务 / {{ fleetStats.xfers }} 传输
            </span>
          </div>

          <div class="toolbar-row">
            <button
              class="btn btn-sm"
              :disabled="refreshingFleet || fleetStats.online === 0"
              @click="handleRefreshAllOnline"
            >
              {{ refreshingFleet ? "刷新中..." : "刷新全部在线" }}
            </button>
            <button
              class="btn btn-sm"
              :disabled="nodes.length === 0"
              @click="connectAllNodes"
            >
              全部连接
            </button>
            <button
              class="btn btn-sm"
              :disabled="fleetStats.activeConns === 0"
              @click="disconnectAllNodes"
            >
              全部断开
            </button>
          </div>
        </div>

        <div v-if="nodes.length === 0" class="empty-state" style="padding: 28px">
          尚未配置受控节点，请在左侧边栏点击 “+ 添加节点”。
        </div>

        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>节点</th>
                <th>分组</th>
                <th>状态</th>
                <th>通道</th>
                <th>系统 / 架构</th>
                <th>版本</th>
                <th>RTT</th>
                <th>活跃任务 / 传输</th>
                <th>异常信息</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="node in nodes"
                :key="node.id"
                :class="{ 'selected-row': selectedNode?.id === node.id }"
                @click="inspectNode(node.id)"
              >
                <td>
                  <div class="toolbar-row">
                    <span class="status-dot" :class="runtimes[node.id]?.status || 'disconnected'" />
                    <strong>{{ node.name }}</strong>
                  </div>
                </td>
                <td>
                  <span v-if="node.group" class="badge">{{ node.group }}</span>
                  <span v-else style="color: var(--text-muted)">-</span>
                </td>
                <td>
                  <span class="badge" :class="statusBadgeClass(runtimes[node.id]?.status)">
                    {{ statusLabel(runtimes[node.id]?.status) }}
                  </span>
                </td>
                <td class="mono">
                  <span class="badge badge-cyan">
                    {{ (runtimes[node.id]?.activeTransport ?? node.preferTransport).toUpperCase() }}
                  </span>
                </td>
                <td class="mono">
                  {{
                    runtimes[node.id]?.info
                      ? `${runtimes[node.id].info!.os} / ${runtimes[node.id].info!.arch}`
                      : "-"
                  }}
                </td>
                <td class="mono">{{ runtimes[node.id]?.info?.version ?? "-" }}</td>
                <td class="mono">
                  <span
                    v-if="runtimes[node.id]?.rttMs !== undefined"
                    class="badge"
                    :class="rttBadgeClass(runtimes[node.id]?.rttMs)"
                  >
                    {{ runtimes[node.id].rttMs }} ms
                  </span>
                  <span v-else style="color: var(--text-muted)">-</span>
                </td>
                <td class="mono">
                  {{
                    runtimes[node.id]?.status === "connected" && runtimes[node.id]?.info
                      ? `${runtimes[node.id].info!.active_tasks} / ${runtimes[node.id].info!.active_xfers}`
                      : `${countActiveTasks(runtimes[node.id])} / ${countActiveTransfers(runtimes[node.id])}`
                  }}
                </td>
                <td style="max-width: 240px; overflow: hidden; text-overflow: ellipsis; color: var(--red)">
                  {{ runtimes[node.id]?.error || "-" }}
                </td>
                <td @click.stop>
                  <div class="toolbar-row">
                    <button
                      v-if="runtimes[node.id]?.status === 'connected' || runtimes[node.id]?.status === 'connecting'"
                      class="btn btn-sm btn-danger-soft"
                      @click="disconnectNode(node.id)"
                    >
                      断开
                    </button>
                    <button
                      v-else
                      class="btn btn-sm btn-primary"
                      :disabled="busyNodeIds.has(node.id)"
                      @click="handleConnect(node.id)"
                    >
                      连接
                    </button>
                    <button class="btn btn-sm" @click="inspectNode(node.id)">详情</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>
