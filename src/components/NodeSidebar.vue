<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import {
  connectAllNodes,
  connectNodeInteractive,
  countActiveTasks,
  countActiveTransfers,
  disconnectAllNodes,
  disconnectNode,
  type ManagedNode,
  removeNode,
  selectNode,
  setCheckedNodes,
  toggleCheckNode,
  useNodeStore,
} from "../stores/nodeStore.ts";
import { requestConfirm, showToast } from "../stores/uiStore.ts";
import NodeFormModal from "./NodeFormModal.vue";
import NodeIoModal from "./NodeIoModal.vue";

type StatusFilter = "all" | "online" | "offline" | "error";

const { t } = useI18n();
const { nodes, runtimes, selectedNodeId, checkedNodeIds, groups, onlineCount } = useNodeStore();
const activeConnCount = computed(
  () =>
    nodes.value.filter((n) => {
      const st = runtimes[n.id]?.status;
      return st === "connected" || st === "connecting";
    }).length,
);

const searchText = ref("");
const activeGroup = ref<string>("__all__");
const statusFilter = ref<StatusFilter>("all");

watch(groups, (gs) => {
  if (activeGroup.value !== "__all__" && !gs.includes(activeGroup.value)) {
    activeGroup.value = "__all__";
  }
});

// Precomputed activity counts map to avoid repeated scans inside v-for
const activityCounts = computed<Record<string, number>>(() => {
  const map: Record<string, number> = {};
  for (const n of nodes.value) {
    const rt = runtimes[n.id];
    const cnt = countActiveTasks(rt) + countActiveTransfers(rt);
    if (cnt > 0) map[n.id] = cnt;
  }
  return map;
});

const statusCounts = computed(() => {
  let online = 0;
  let offline = 0;
  let error = 0;
  for (const n of nodes.value) {
    const st = runtimes[n.id]?.status ?? "disconnected";
    if (st === "connected") online += 1;
    else if (st === "error") error += 1;
    else offline += 1;
  }
  return { online, offline, error };
});

const filteredNodes = computed(() => {
  const q = searchText.value.trim().toLowerCase();
  return nodes.value.filter((n) => {
    if (activeGroup.value !== "__all__" && (n.group || "") !== activeGroup.value) {
      return false;
    }
    const st = runtimes[n.id]?.status ?? "disconnected";
    if (statusFilter.value === "online" && st !== "connected") return false;
    if (statusFilter.value === "error" && st !== "error") return false;
    if (statusFilter.value === "offline" && (st === "connected" || st === "error")) return false;
    if (!q) return true;
    return (
      n.name.toLowerCase().includes(q) ||
      n.endpoint.toLowerCase().includes(q) ||
      (n.group?.toLowerCase().includes(q) ?? false) ||
      (n.mqttNodeId?.toLowerCase().includes(q) ?? false)
    );
  });
});

function rttBadgeClass(rtt?: number): string {
  if (rtt === undefined) return "";
  if (rtt < 80) return "badge-green";
  if (rtt < 250) return "badge-amber";
  return "badge-red";
}

function checkOnlineNodes(): void {
  const onlineIds = nodes.value
    .filter((n) => runtimes[n.id]?.status === "connected")
    .map((n) => n.id);
  setCheckedNodes(onlineIds);
}

/* Modal states */
const showNodeModal = ref(false);
const editingNode = ref<ManagedNode | null>(null);
const cloneSource = ref<ManagedNode | null>(null);
const showIoModal = ref(false);

function openAddModal(): void {
  editingNode.value = null;
  cloneSource.value = null;
  showNodeModal.value = true;
}

function openEditModal(node: ManagedNode): void {
  editingNode.value = node;
  cloneSource.value = null;
  showNodeModal.value = true;
}

function openCloneModal(node: ManagedNode): void {
  editingNode.value = null;
  cloneSource.value = node;
  showNodeModal.value = true;
}

function closeNodeModal(): void {
  showNodeModal.value = false;
  editingNode.value = null;
  cloneSource.value = null;
}

async function handleDeleteNode(node: ManagedNode): Promise<void> {
  const accepted = await requestConfirm({
    title: t("sidebar.deleteTitle"),
    message: t("sidebar.deleteConfirm", { name: node.name }),
    confirmLabel: t("common.delete"),
    danger: true,
  });
  if (!accepted) return;
  removeNode(node.id);
  showToast(t("sidebar.deletedToast", { name: node.name }), "info");
}

async function handleToggleNodeConnect(node: ManagedNode): Promise<void> {
  const rt = runtimes[node.id];
  if (rt && (rt.status === "connected" || rt.status === "connecting")) {
    disconnectNode(node.id);
  } else {
    try {
      await connectNodeInteractive(node.id);
    } catch {
      // reflected in runtime error
    }
  }
}
</script>

<template>
  <aside class="sidebar">
    <div class="sidebar-brand">
      <div class="brand-title">
        <svg width="20" height="20" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id="opslet-brand-grad" x1="13" y1="13" x2="51" y2="51" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="var(--accent)" />
              <stop offset="100%" stop-color="var(--cyan)" />
            </linearGradient>
          </defs>
          <path
            d="M 37 13 H 23 A 10 10 0 0 0 13 23 V 41 A 10 10 0 0 0 23 51 H 41 A 10 10 0 0 0 51 41 V 27"
            stroke="url(#opslet-brand-grad)"
            stroke-width="5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <circle cx="48" cy="16" r="4.5" fill="var(--green)" />
          <path
            d="M 22 25 L 29.5 32 L 22 39"
            stroke="var(--text-primary)"
            stroke-width="5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <line
            x1="33.5"
            y1="39"
            x2="42"
            y2="39"
            stroke="var(--text-primary)"
            stroke-width="5"
            stroke-linecap="round"
          />
        </svg>
        <span>Opslet</span>
        <span class="brand-badge">{{ onlineCount }}/{{ nodes.length }}</span>
      </div>
      <button class="btn btn-sm btn-primary" @click="openAddModal">{{ t("sidebar.addNode") }}</button>
    </div>

    <div class="sidebar-toolbar">
      <input
        v-model="searchText"
        class="input"
        type="text"
        :placeholder="t('sidebar.searchPlaceholder')"
      />

      <div class="toolbar-row">
        <button class="btn btn-sm" style="flex: 1" :disabled="nodes.length === 0" @click="connectAllNodes">
          {{ t("sidebar.connectAll") }}
        </button>
        <button class="btn btn-sm" style="flex: 1" :disabled="activeConnCount === 0" @click="disconnectAllNodes">
          {{ t("sidebar.disconnectAll") }}
        </button>
        <button class="btn btn-sm" :title="t('sidebar.importExportTitle')" @click="showIoModal = true">
          {{ t("sidebar.importExport") }}
        </button>
      </div>

      <div v-if="nodes.length > 0" class="group-pills">
        <button
          class="pill"
          :class="{ active: statusFilter === 'all' }"
          @click="statusFilter = 'all'"
        >
          {{ t("sidebar.statusAll", { count: nodes.length }) }}
        </button>
        <button
          class="pill"
          :class="{ active: statusFilter === 'online' }"
          @click="statusFilter = 'online'"
        >
          {{ t("sidebar.statusOnline", { count: statusCounts.online }) }}
        </button>
        <button
          class="pill"
          :class="{ active: statusFilter === 'offline' }"
          @click="statusFilter = 'offline'"
        >
          {{ t("sidebar.statusOffline", { count: statusCounts.offline }) }}
        </button>
        <button
          v-if="statusCounts.error > 0 || statusFilter === 'error'"
          class="pill"
          :class="{ active: statusFilter === 'error' }"
          @click="statusFilter = 'error'"
        >
          {{ t("sidebar.statusError", { count: statusCounts.error }) }}
        </button>
      </div>

      <div v-if="groups.length > 0" class="group-pills">
        <button
          class="pill"
          :class="{ active: activeGroup === '__all__' }"
          @click="activeGroup = '__all__'"
        >
          {{ t("sidebar.allGroups") }}
        </button>
        <button
          v-for="g in groups"
          :key="g"
          class="pill"
          :class="{ active: activeGroup === g }"
          @click="activeGroup = g"
        >
          {{ g }}
        </button>
      </div>

      <div v-if="nodes.length > 0" class="toolbar-row" style="justify-content: space-between; font-size: 11px; color: var(--text-muted)">
        <span>{{ t("sidebar.selectedForBatch", { count: checkedNodeIds.length }) }}</span>
        <span style="display: inline-flex; gap: 6px">
          <button class="pill" @click="checkOnlineNodes">{{ t("common.selectOnline") }}</button>
          <button v-if="checkedNodeIds.length > 0" class="pill" @click="setCheckedNodes([])">
            {{ t("common.clear") }}
          </button>
        </span>
      </div>
    </div>

    <div class="node-list">
      <div v-if="filteredNodes.length === 0" class="empty-state" style="padding: 28px 10px">
        <span>{{ t("sidebar.noMatchingNodes") }}</span>
      </div>

      <div
        v-for="node in filteredNodes"
        :key="node.id"
        class="node-card"
        :class="{ selected: selectedNodeId === node.id }"
        @click="selectNode(node.id)"
      >
        <div class="node-card-top">
          <input
            type="checkbox"
            :checked="checkedNodeIds.includes(node.id)"
            :title="t('sidebar.checkBatchTitle')"
            @click.stop="toggleCheckNode(node.id)"
          />
          <span class="status-dot" :class="runtimes[node.id]?.status || 'disconnected'" />
          <span class="node-name" :title="node.name">{{ node.name }}</span>
          <span v-if="node.group" class="badge">{{ node.group }}</span>
        </div>

        <div class="node-endpoint" :title="node.endpoint">{{ node.endpoint }}</div>

        <div class="node-meta-row">
          <div class="node-badges">
            <span v-if="runtimes[node.id]?.activeTransport" class="badge badge-cyan">
              {{ runtimes[node.id].activeTransport?.toUpperCase() }}
            </span>
            <span
              v-else-if="node.preferTransport === 'mqtt'"
              class="badge badge-cyan"
            >
              MQTT
            </span>
            <span
              v-if="
                (node.preferTransport === 'mqtt' || runtimes[node.id]?.activeTransport === 'mqtt') &&
                (node.mqttNodeId || runtimes[node.id]?.info?.node_id)
              "
              class="badge"
              :title="t('sidebar.targetNodeIdTitle', { id: node.mqttNodeId || runtimes[node.id]?.info?.node_id || '' })"
            >
              node: {{ node.mqttNodeId || runtimes[node.id]?.info?.node_id }}
            </span>
            <span
              v-if="runtimes[node.id]?.rttMs !== undefined"
              class="badge"
              :class="rttBadgeClass(runtimes[node.id]?.rttMs)"
            >
              {{ runtimes[node.id].rttMs }}ms
            </span>
            <span
              v-if="activityCounts[node.id]"
              class="badge badge-blue"
              :title="t('sidebar.activeCountTitle')"
            >
              {{ t("sidebar.activeCount", { count: activityCounts[node.id] }) }}
            </span>
          </div>

          <div class="node-actions" @click.stop>
            <button
              class="btn btn-sm"
              @click="handleToggleNodeConnect(node)"
            >
              {{
                runtimes[node.id]?.status === "connected"
                  ? t("common.disconnect")
                  : runtimes[node.id]?.status === "connecting"
                    ? t("common.connecting")
                    : t("common.connect")
              }}
            </button>
            <button class="btn btn-sm btn-icon" :title="t('sidebar.cloneNode')" @click="openCloneModal(node)">
              ⧉
            </button>
            <button class="btn btn-sm btn-icon" :title="t('sidebar.editNode')" @click="openEditModal(node)">
              ✎
            </button>
            <button
              class="btn btn-sm btn-icon btn-danger-soft"
              :title="t('sidebar.deleteNode')"
              @click="handleDeleteNode(node)"
            >
              ×
            </button>
          </div>
        </div>
      </div>
    </div>

    <NodeFormModal
      :open="showNodeModal"
      :editing-node="editingNode"
      :clone-source="cloneSource"
      :default-group="activeGroup !== '__all__' ? activeGroup : ''"
      @close="closeNodeModal"
    />

    <NodeIoModal :open="showIoModal" @close="showIoModal = false" />
  </aside>
</template>
