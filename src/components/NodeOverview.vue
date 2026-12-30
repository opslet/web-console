<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import {
  confirmNodeReload,
  connectAllNodes,
  connectNodeInteractive,
  countActiveTasks,
  countActiveTransfers,
  disconnectAllNodes,
  disconnectNode,
  getNodeRuntime,
  pingNode,
  refreshAllOnlineNodes,
  refreshNodeInfo,
  reloadNode,
  restartNode,
  selectNode,
  useNodeStore,
} from "../stores/nodeStore.ts";
import { openEditNodeModal, pushEscapeHandler, showToast } from "../stores/uiStore.ts";
import { formatBytes, formatNodeStatus } from "../utils/format.ts";

const { locale, t } = useI18n();
const { nodes, selectedNode, selectedRuntime, onlineCount } = useNodeStore();

const overviewMode = ref<"single" | "fleet">(selectedNode.value ? "single" : "fleet");
const busyNodeIds = ref<Set<string>>(new Set());
const refreshingFleet = ref(false);
const busy = computed(() => {
  const id = selectedNode.value?.id;
  return id ? busyNodeIds.value.has(id) : false;
});
const actionMsg = ref("");
const reloadModalOpen = ref(false);
const reloadConfirmTimeoutSec = ref<number | string>(60);
const reloadForce = ref(false);
const restartModalOpen = ref(false);
const restartForce = ref(false);
const nowTickMs = ref(Date.now());
const isActivated = ref(true);
let countdownTimer: ReturnType<typeof setInterval> | undefined;
let removeReloadEscape: (() => void) | null = null;
let removeRestartEscape: (() => void) | null = null;

function stopCountdownTimer(): void {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

function syncCountdownTimer(): void {
  const deadline = selectedRuntime.value?.reloadConfirmDeadlineMs;
  const now = Date.now();
  nowTickMs.value = now;
  if (isActivated.value && deadline && deadline > now) {
    if (!countdownTimer) {
      countdownTimer = setInterval(() => {
        const cur = Date.now();
        nowTickMs.value = cur;
        const activeDeadline = selectedRuntime.value?.reloadConfirmDeadlineMs;
        if (!activeDeadline || cur >= activeDeadline) {
          stopCountdownTimer();
        }
      }, 1000);
    }
  } else {
    stopCountdownTimer();
  }
}

function detachReloadEscape(): void {
  if (removeReloadEscape) {
    removeReloadEscape();
    removeReloadEscape = null;
  }
}

function detachRestartEscape(): void {
  if (removeRestartEscape) {
    removeRestartEscape();
    removeRestartEscape = null;
  }
}

function closeReloadModal(): void {
  reloadModalOpen.value = false;
}

function closeRestartModal(): void {
  restartModalOpen.value = false;
}

watch(
  [isActivated, () => selectedRuntime.value?.reloadConfirmDeadlineMs],
  () => {
    syncCountdownTimer();
  },
  { immediate: true },
);

watch(reloadModalOpen, (isOpen) => {
  detachReloadEscape();
  if (isOpen) {
    removeReloadEscape = pushEscapeHandler(closeReloadModal);
  }
});

watch(restartModalOpen, (isOpen) => {
  detachRestartEscape();
  if (isOpen) {
    removeRestartEscape = pushEscapeHandler(closeRestartModal);
  }
});

onActivated(() => {
  isActivated.value = true;
});

onDeactivated(() => {
  isActivated.value = false;
  closeReloadModal();
  closeRestartModal();
  detachReloadEscape();
  detachRestartEscape();
  stopCountdownTimer();
});

onBeforeUnmount(() => {
  isActivated.value = false;
  detachReloadEscape();
  detachRestartEscape();
  stopCountdownTimer();
});

const pendingRollbackSec = computed(() => {
  const deadline = selectedRuntime.value?.reloadConfirmDeadlineMs;
  if (!deadline || deadline <= nowTickMs.value) return 0;
  return Math.ceil((deadline - nowTickMs.value) / 1000);
});

function openReloadModal(): void {
  reloadConfirmTimeoutSec.value = 60;
  reloadForce.value = false;
  reloadModalOpen.value = true;
}

function openRestartModal(): void {
  restartForce.value = false;
  restartModalOpen.value = true;
}

async function handleRestartSubmit(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId || busyNodeIds.value.has(targetId)) return;
  if (selectedRuntime.value?.status !== "connected") {
    showToast(t("overview.notConnected"), "error");
    return;
  }
  closeRestartModal();
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    const res = await restartNode(targetId, { force: restartForce.value });
    const msg = t("overview.restartAccepted", {
      mode: res.mode || "unknown",
    });
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "success");
  } catch (err) {
    const msg = t("overview.restartFailed", { msg: (err as Error).message });
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "error");
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handleReloadSubmit(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId || busyNodeIds.value.has(targetId)) return;
  if (selectedRuntime.value?.status !== "connected") {
    showToast(t("overview.notConnected"), "error");
    return;
  }
  const raw = reloadConfirmTimeoutSec.value;
  const sec =
    typeof raw === "number" ? raw : raw.trim() === "" ? Number.NaN : Number(raw.trim());
  if (!Number.isInteger(sec) || sec < 0 || sec > 3600) {
    showToast(t("overview.reloadTimeoutInvalid"), "error");
    return;
  }
  closeReloadModal();
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    const res = await reloadNode(targetId, {
      force: reloadForce.value,
      confirmTimeoutSec: sec,
    });
    const msg = t("overview.reloadAccepted", { path: res.config_path || "<none>" });
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "success");
  } catch (err) {
    const msg = t("overview.reloadFailed", { msg: (err as Error).message });
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "error");
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handleConfirmReload(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId || busyNodeIds.value.has(targetId) || selectedRuntime.value?.status !== "connected") {
    return;
  }
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    const res = await confirmNodeReload(targetId);
    const msg = res.confirmed
      ? t("overview.reloadConfirmedToast", { count: res.reload_count })
      : t("overview.reloadNoPendingToast");
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "success");
  } catch (err) {
    const msg = t("overview.reloadConfirmFailed", { msg: (err as Error).message });
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = msg;
    }
    showToast(msg, "error");
  } finally {
    setNodeBusy(targetId, false);
  }
}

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
    closeReloadModal();
    closeRestartModal();
    if (!id) {
      overviewMode.value = "fleet";
    }
  },
);

watch(locale, () => {
  actionMsg.value = "";
});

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
    const rt = getNodeRuntime(n.id);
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
  return formatNodeStatus(status);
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
  if (!targetId || busyNodeIds.value.has(targetId) || selectedRuntime.value?.status !== "connected") {
    return;
  }
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    await refreshNodeInfo(targetId);
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = t("overview.refreshed");
    }
    showToast(t("overview.refreshed"), "success");
  } catch (err) {
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = t("overview.refreshFailed", { msg: (err as Error).message });
    }
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handlePing(): Promise<void> {
  const targetId = selectedNode.value?.id;
  if (!targetId || busyNodeIds.value.has(targetId) || selectedRuntime.value?.status !== "connected") {
    return;
  }
  setNodeBusy(targetId, true);
  actionMsg.value = "";
  try {
    await pingNode(targetId);
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = t("overview.pingOk", { rtt: selectedRuntime.value?.rttMs ?? 0 });
    }
  } catch (err) {
    if (selectedNode.value?.id === targetId) {
      actionMsg.value = t("overview.pingFailed", { msg: (err as Error).message });
    }
  } finally {
    setNodeBusy(targetId, false);
  }
}

async function handleConnect(nodeId?: string): Promise<void> {
  const targetId = nodeId ?? selectedNode.value?.id;
  if (!targetId || busyNodeIds.value.has(targetId)) return;
  const status = getNodeRuntime(targetId)?.status;
  if (status === "connected" || status === "connecting") return;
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
    showToast(t("overview.refreshedAllToast"), "success");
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
          {{ t("overview.singleTab", { name: selectedNode.name }) }}
        </button>
        <button
          class="tab-btn"
          :class="{ active: overviewMode === 'fleet' }"
          @click="overviewMode = 'fleet'"
        >
          {{ t("overview.fleetTab") }}
          <span class="badge badge-blue">{{ onlineCount }}/{{ nodes.length }}</span>
        </button>
      </div>
    </div>

    <!-- SINGLE NODE DETAIL -->
    <template v-if="overviewMode === 'single' && selectedNode && selectedRuntime">
      <div
        v-if="pendingRollbackSec > 0"
        class="card"
        style="border-color: var(--amber, #f59e0b); background: rgba(245, 158, 11, 0.08)"
      >
        <div
          class="toolbar-row"
          style="justify-content: space-between; flex-wrap: wrap; gap: 10px"
        >
          <span style="font-size: 13px; font-weight: 500">
            {{ t("overview.reloadPendingBanner", { sec: pendingRollbackSec }) }}
          </span>
          <div class="toolbar-row" style="gap: 8px">
            <template v-if="selectedRuntime.status === 'connected'">
              <button
                class="btn btn-sm btn-primary"
                :disabled="busy"
                @click="handleConfirmReload"
              >
                {{ t("overview.reloadConfirmBtn") }}
              </button>
              <button class="btn btn-sm" :disabled="busy" @click="handleRefresh">
                {{ t("overview.refreshInfo") }}
              </button>
            </template>
            <template v-else-if="selectedRuntime.status === 'connecting'">
              <button
                class="btn btn-sm btn-danger-soft"
                @click="disconnectNode(selectedNode.id)"
              >
                {{ t("common.cancelConnect") }}
              </button>
            </template>
            <template v-else>
              <button
                class="btn btn-sm btn-primary"
                :disabled="busy"
                @click="handleConnect()"
              >
                {{ t("overview.reloadReconnectBtn") }}
              </button>
              <button
                class="btn btn-sm"
                :disabled="busy"
                @click="openEditNodeModal(selectedNode, { reconnectOnSave: true })"
              >
                {{ t("overview.reloadEditReconnectBtn") }}
              </button>
            </template>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>{{ t("overview.nodeStatusTitle") }}</span>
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
              {{ t("overview.ping") }}
            </button>
            <button
              v-if="selectedRuntime.status === 'connected'"
              class="btn btn-sm"
              :disabled="busy"
              @click="handleRefresh"
            >
              {{ t("overview.refreshInfo") }}
            </button>
            <button
              v-if="selectedRuntime.status === 'connected'"
              class="btn btn-sm"
              :disabled="busy"
              @click="openReloadModal"
            >
              {{ t("overview.reloadConfig") }}
            </button>
            <button
              v-if="selectedRuntime.status === 'connected'"
              class="btn btn-sm"
              :disabled="busy"
              @click="openRestartModal"
            >
              {{ t("overview.restartAgent") }}
            </button>
            <button
              v-if="selectedRuntime.status === 'connected' || selectedRuntime.status === 'connecting'"
              class="btn btn-sm btn-danger-soft"
              @click="disconnectNode(selectedNode.id)"
            >
              {{ selectedRuntime.status === "connecting" ? t("common.cancelConnect") : t("common.disconnect") }}
            </button>
            <button
              v-else
              class="btn btn-sm btn-primary"
              :disabled="busy"
              @click="handleConnect()"
            >
              {{ t("common.connect") }}
            </button>
          </div>
        </div>

        <div class="kv-grid">
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.nodeId") }}</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.node_id ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.hostname") }}</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.hostname ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.osArch") }}</div>
            <div class="kv-value mono">
              {{ selectedRuntime.info ? `${selectedRuntime.info.os} / ${selectedRuntime.info.arch}` : "-" }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.version") }}</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.version ?? "-" }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.transport") }}</div>
            <div class="kv-value">
              <span class="badge badge-cyan">
                {{ selectedRuntime.activeTransport?.toUpperCase() ?? t("overview.notConnected") }}
              </span>
              <span style="margin-left: 6px; color: var(--text-muted); font-size: 12px">
                ({{ t("overview.pref", { pref: selectedNode.preferTransport }) }})
              </span>
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.rtt") }}</div>
            <div class="kv-value mono">
              {{ selectedRuntime.rttMs !== undefined ? `${selectedRuntime.rttMs} ms` : "-" }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.uptime") }}</div>
            <div class="kv-value mono">{{ formatUptime(selectedRuntime.info?.uptime_sec) }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.cwd") }}</div>
            <div class="kv-value mono">{{ selectedRuntime.info?.cwd ?? selectedRuntime.cwd }}</div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.remoteActive") }}</div>
            <div class="kv-value mono">
              {{
                selectedRuntime.info
                  ? t("overview.tasksAndXfers", {
                      tasks: selectedRuntime.info.active_tasks,
                      xfers: selectedRuntime.info.active_xfers,
                    })
                  : "-"
              }}
            </div>
          </div>
          <div class="kv-item">
            <div class="kv-label">{{ t("overview.localActive") }}</div>
            <div class="kv-value mono">
              {{ t("overview.tasksAndXfers", { tasks: localActiveTasks, xfers: localActiveXfers }) }}
            </div>
          </div>
          <div
            v-if="
              selectedRuntime.info &&
              ((selectedRuntime.info.reload_count ?? 0) > 0 ||
                selectedRuntime.info.reload_pending_confirm ||
                (selectedRuntime.info.last_reload_status &&
                  selectedRuntime.info.last_reload_status !== 'none'))
            "
            class="kv-item"
          >
            <div class="kv-label">{{ t("overview.reloadState") }}</div>
            <div class="kv-value mono">
              {{ selectedRuntime.info.last_reload_status ?? "ok" }}
              (#{{ selectedRuntime.info.reload_count ?? 0 }})
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="reloadModalOpen"
        class="modal-backdrop"
        @click.self="closeReloadModal"
      >
        <form class="modal-box" style="max-width: 440px" @submit.prevent="handleReloadSubmit">
          <div class="card-title" style="margin: 0">
            <span>{{ t("overview.reloadModalTitle") }}</span>
            <button class="btn btn-sm btn-icon" type="button" @click="closeReloadModal">×</button>
          </div>
          <p style="margin: 0; font-size: 13px; color: var(--text-secondary)">
            {{ t("overview.reloadModalDesc") }}
          </p>
          <div class="form-grid">
            <div>
              <label class="field-label">{{ t("overview.reloadConfirmTimeoutLabel") }}</label>
              <input
                v-model.number="reloadConfirmTimeoutSec"
                class="input"
                type="number"
                min="0"
                max="3600"
                step="1"
              />
            </div>
            <label class="checkbox-label">
              <input v-model="reloadForce" type="checkbox" />
              <span>{{ t("overview.reloadForceLabel") }}</span>
            </label>
          </div>
          <div class="modal-actions">
            <button class="btn" type="button" @click="closeReloadModal">
              {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              type="submit"
              :disabled="busy || selectedRuntime.status !== 'connected'"
            >
              {{ t("overview.reloadSubmit") }}
            </button>
          </div>
        </form>
      </div>

      <div
        v-if="restartModalOpen"
        class="modal-backdrop"
        @click.self="closeRestartModal"
      >
        <form class="modal-box" style="max-width: 440px" @submit.prevent="handleRestartSubmit">
          <div class="card-title" style="margin: 0">
            <span>{{ t("overview.restartModalTitle") }}</span>
            <button class="btn btn-sm btn-icon" type="button" @click="closeRestartModal">×</button>
          </div>
          <p style="margin: 0; font-size: 13px; color: var(--text-secondary)">
            {{ t("overview.restartModalDesc") }}
          </p>
          <div class="form-grid">
            <label class="checkbox-label">
              <input v-model="restartForce" type="checkbox" />
              <span>{{ t("overview.restartForceLabel") }}</span>
            </label>
          </div>
          <div class="modal-actions">
            <button class="btn" type="button" @click="closeRestartModal">
              {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              type="submit"
              :disabled="busy || selectedRuntime.status !== 'connected'"
            >
              {{ t("overview.restartSubmit") }}
            </button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="card-title">
          <span>{{ t("overview.capsLimitsTitle") }}</span>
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
              {{ t("overview.noCaps") }}
            </span>
          </div>

          <div class="kv-grid">
            <div class="kv-item">
              <div class="kv-label">{{ t("overview.maxTasks") }}</div>
              <div class="kv-value mono">{{ selectedRuntime.info.limits.max_tasks }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">{{ t("overview.maxXfers") }}</div>
              <div class="kv-value mono">{{ selectedRuntime.info.limits.max_xfers }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">{{ t("overview.chunkSize") }}</div>
              <div class="kv-value mono">{{ formatBytes(selectedRuntime.info.limits.chunk_size) }}</div>
            </div>
            <div class="kv-item">
              <div class="kv-label">{{ t("overview.window") }}</div>
              <div class="kv-value mono">{{ t("overview.frames", { n: selectedRuntime.info.limits.window }) }}</div>
            </div>
          </div>
        </div>

        <div v-else style="color: var(--text-muted)">
          {{ t("overview.connectToLoadInfo") }}
        </div>
      </div>
    </template>

    <!-- FLEET DASHBOARD -->
    <template v-else>
      <div class="card">
        <div class="card-title" style="flex-wrap: wrap">
          <div class="toolbar-row" style="flex-wrap: wrap">
            <span>{{ t("overview.fleetTitle") }}</span>
            <span class="badge">{{ t("overview.total", { count: fleetStats.total }) }}</span>
            <span class="badge badge-green">{{ t("overview.onlineCount", { count: fleetStats.online }) }}</span>
            <span class="badge">{{ t("overview.offlineCount", { count: fleetStats.offline }) }}</span>
            <span v-if="fleetStats.error > 0" class="badge badge-red">
              {{ t("overview.errorCount", { count: fleetStats.error }) }}
            </span>
            <span v-if="fleetStats.tasks + fleetStats.xfers > 0" class="badge badge-blue">
              {{ t("overview.localActiveBadge", { tasks: fleetStats.tasks, xfers: fleetStats.xfers }) }}
            </span>
          </div>

          <div class="toolbar-row">
            <button
              class="btn btn-sm"
              :disabled="refreshingFleet || fleetStats.online === 0"
              @click="handleRefreshAllOnline"
            >
              {{ refreshingFleet ? t("overview.refreshing") : t("overview.refreshAllOnline") }}
            </button>
            <button
              class="btn btn-sm"
              :disabled="nodes.length === 0"
              @click="connectAllNodes"
            >
              {{ t("sidebar.connectAll") }}
            </button>
            <button
              class="btn btn-sm"
              :disabled="fleetStats.activeConns === 0"
              @click="disconnectAllNodes"
            >
              {{ t("sidebar.disconnectAll") }}
            </button>
          </div>
        </div>

        <div v-if="nodes.length === 0" class="empty-state" style="padding: 28px">
          {{ t("overview.emptyFleet") }}
        </div>

        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>{{ t("overview.colNode") }}</th>
                <th>{{ t("overview.colGroup") }}</th>
                <th>{{ t("overview.colStatus") }}</th>
                <th>{{ t("overview.colTransport") }}</th>
                <th>{{ t("overview.colOsArch") }}</th>
                <th>{{ t("overview.colVersion") }}</th>
                <th>{{ t("overview.colRtt") }}</th>
                <th>{{ t("overview.colActive") }}</th>
                <th>{{ t("overview.colError") }}</th>
                <th>{{ t("overview.colActions") }}</th>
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
                    <span class="status-dot" :class="getNodeRuntime(node.id)?.status || 'disconnected'" />
                    <strong>{{ node.name }}</strong>
                  </div>
                </td>
                <td>
                  <span v-if="node.group" class="badge">{{ node.group }}</span>
                  <span v-else style="color: var(--text-muted)">-</span>
                </td>
                <td>
                  <span class="badge" :class="statusBadgeClass(getNodeRuntime(node.id)?.status)">
                    {{ statusLabel(getNodeRuntime(node.id)?.status) }}
                  </span>
                </td>
                <td class="mono">
                  <span class="badge badge-cyan">
                    {{ (getNodeRuntime(node.id)?.activeTransport ?? node.preferTransport).toUpperCase() }}
                  </span>
                </td>
                <td class="mono">
                  {{
                    getNodeRuntime(node.id)?.info
                      ? `${getNodeRuntime(node.id)?.info?.os} / ${getNodeRuntime(node.id)?.info?.arch}`
                      : "-"
                  }}
                </td>
                <td class="mono">{{ getNodeRuntime(node.id)?.info?.version ?? "-" }}</td>
                <td class="mono">
                  <span
                    v-if="getNodeRuntime(node.id)?.rttMs !== undefined"
                    class="badge"
                    :class="rttBadgeClass(getNodeRuntime(node.id)?.rttMs)"
                  >
                    {{ getNodeRuntime(node.id)?.rttMs }} ms
                  </span>
                  <span v-else style="color: var(--text-muted)">-</span>
                </td>
                <td class="mono">
                  {{
                    getNodeRuntime(node.id)?.status === "connected" && getNodeRuntime(node.id)?.info
                      ? `${getNodeRuntime(node.id)?.info?.active_tasks} / ${getNodeRuntime(node.id)?.info?.active_xfers}`
                      : `${countActiveTasks(getNodeRuntime(node.id))} / ${countActiveTransfers(getNodeRuntime(node.id))}`
                  }}
                </td>
                <td style="max-width: 240px; overflow: hidden; text-overflow: ellipsis; color: var(--red)">
                  {{ getNodeRuntime(node.id)?.error || "-" }}
                </td>
                <td @click.stop>
                  <div class="toolbar-row">
                    <button
                      v-if="getNodeRuntime(node.id)?.status === 'connected' || getNodeRuntime(node.id)?.status === 'connecting'"
                      class="btn btn-sm btn-danger-soft"
                      @click="disconnectNode(node.id)"
                    >
                      {{ getNodeRuntime(node.id)?.status === "connecting" ? t("common.cancelConnect") : t("common.disconnect") }}
                    </button>
                    <button
                      v-else
                      class="btn btn-sm btn-primary"
                      :disabled="busyNodeIds.has(node.id)"
                      @click="handleConnect(node.id)"
                    >
                      {{ t("common.connect") }}
                    </button>
                    <button class="btn btn-sm" @click="inspectNode(node.id)">{{ t("overview.details") }}</button>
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
