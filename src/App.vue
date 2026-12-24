<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import ConfirmModal from "./components/ConfirmModal.vue";
import EmptyStateGuide from "./components/EmptyStateGuide.vue";
import ExecSessionPanel from "./components/ExecSessionPanel.vue";
import FileTransferPanel from "./components/FileTransferPanel.vue";
import NodeFormModal from "./components/NodeFormModal.vue";
import NodeIoModal from "./components/NodeIoModal.vue";
import NodeOverview from "./components/NodeOverview.vue";
import NodeSidebar from "./components/NodeSidebar.vue";
import ToastHost from "./components/ToastHost.vue";
import TokenPromptModal from "./components/TokenPromptModal.vue";
import { useI18n } from "./i18n/index.ts";
import {
  connectNodeInteractive,
  disconnectAllNodes,
  disconnectNode,
  useNodeStore,
} from "./stores/nodeStore.ts";
import {
  closeGuide,
  closeNodeFormModal,
  closeNodeIoModal,
  openAddNodeModal,
  pushEscapeHandler,
  showToast,
  toggleGuide,
  toggleSidebar,
  useUiStore,
} from "./stores/uiStore.ts";
import { clearUrlHash, parseAddNodeHash } from "./utils/urlPrefill.ts";

type ActiveTab = "exec" | "files" | "overview";

const { t, toggleLocale } = useI18n();
const { nodes, selectedNodeId, selectedNode, selectedRuntime, checkedNodeIds } = useNodeStore();
const { sidebarCollapsed, guideOpen, nodeFormModalState, nodeIoModalState } = useUiStore();
const activeTab = ref<ActiveTab>("exec");
const theme = ref<"dark" | "light">("dark");
const workspaceBodyEl = ref<HTMLElement | null>(null);
let savedWorkspaceScrollTop = 0;
let releaseGuideEscape: (() => void) | null = null;

const isEmptyAutoGuide = computed(
  () => !selectedNode.value && activeTab.value !== "overview" && nodes.value.length === 0,
);
const isGuideVisible = computed(() => guideOpen.value || isEmptyAutoGuide.value);

function handleWorkspaceScroll(): void {
  const el = workspaceBodyEl.value;
  if (!el || isGuideVisible.value) return;
  savedWorkspaceScrollTop = el.scrollTop;
}

function switchTab(tab: ActiveTab): void {
  const tabChanged = activeTab.value !== tab;
  activeTab.value = tab;
  if (tabChanged) {
    savedWorkspaceScrollTop = 0;
  }
  closeGuide();
}

function handleToggleGuide(): void {
  if (isEmptyAutoGuide.value) return;
  toggleGuide();
}

watch(selectedNodeId, () => {
  savedWorkspaceScrollTop = 0;
  closeGuide();
});

watch(guideOpen, (open) => {
  if (open) {
    if (!releaseGuideEscape) {
      releaseGuideEscape = pushEscapeHandler(() => {
        closeGuide();
      });
    }
  } else if (releaseGuideEscape) {
    releaseGuideEscape();
    releaseGuideEscape = null;
  }
});

watch(isGuideVisible, (visible) => {
  void nextTick(() => {
    const el = workspaceBodyEl.value;
    if (!el) return;
    el.scrollTop = visible ? 0 : savedWorkspaceScrollTop;
  });
});

function applyTheme(next: "dark" | "light"): void {
  theme.value = next;
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", next);
  }
  try {
    localStorage.setItem("opslet.theme.v1", next);
  } catch {
    // ignore storage errors
  }
}

function toggleTheme(): void {
  applyTheme(theme.value === "dark" ? "light" : "dark");
}

function handleBeforeUnload(): void {
  disconnectAllNodes();
}

function handleUrlHashPrefill(): void {
  if (typeof window === "undefined") return;
  const result = parseAddNodeHash(window.location.hash);
  if (result.status === "none") return;
  clearUrlHash();
  if (result.status === "error") {
    const key =
      result.code === "missing_endpoint"
        ? "urlPrefill.errMissingEndpoint"
        : result.code === "invalid_transport"
          ? "urlPrefill.errInvalidTransport"
          : result.code === "invalid_encrypt"
            ? "urlPrefill.errInvalidEncrypt"
            : "urlPrefill.errParamTooLong";
    showToast(t(key), "error");
    return;
  }
  closeNodeIoModal();
  openAddNodeModal({ prefill: result.prefill });
}

onMounted(() => {
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("hashchange", handleUrlHashPrefill);
  }
  handleUrlHashPrefill();
  try {
    const saved = localStorage.getItem("opslet.theme.v1");
    if (saved === "light" || saved === "dark") {
      applyTheme(saved);
      return;
    }
  } catch {
    // ignore
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    applyTheme("light");
  } else {
    applyTheme("dark");
  }
});

onBeforeUnmount(() => {
  if (releaseGuideEscape) {
    releaseGuideEscape();
    releaseGuideEscape = null;
  }
  if (typeof window !== "undefined") {
    window.removeEventListener("beforeunload", handleBeforeUnload);
    window.removeEventListener("hashchange", handleUrlHashPrefill);
  }
});

async function handleToggleConnect(): Promise<void> {
  if (!selectedNode.value || !selectedRuntime.value) return;
  if (selectedRuntime.value.status === "connected" || selectedRuntime.value.status === "connecting") {
    disconnectNode(selectedNode.value.id);
  } else {
    try {
      await connectNodeInteractive(selectedNode.value.id);
    } catch {
      // error reflected in runtime state
    }
  }
}
</script>

<template>
  <div class="app-shell" :class="{ 'sidebar-collapsed': sidebarCollapsed }">
    <NodeSidebar />

    <main class="workspace">
      <header class="workspace-header">
        <div class="header-left">
          <button
            class="btn btn-sm btn-icon"
            type="button"
            :title="sidebarCollapsed ? t('app.expandSidebar') : t('app.collapseSidebar')"
            :aria-label="sidebarCollapsed ? t('app.expandSidebar') : t('app.collapseSidebar')"
            @click="toggleSidebar"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>

          <template v-if="selectedNode && selectedRuntime">
            <span class="status-dot" :class="selectedRuntime.status" />
            <span class="header-node-title">{{ selectedNode.name }}</span>
            <span v-if="selectedRuntime.activeTransport" class="badge badge-cyan">
              {{ selectedRuntime.activeTransport.toUpperCase() }}
            </span>
            <span v-if="selectedRuntime.rttMs !== undefined" class="badge">
              {{ selectedRuntime.rttMs }} ms
            </span>
            <span class="mono" style="color: var(--text-muted); font-size: 12px">
              {{ selectedNode.endpoint }}
            </span>
          </template>
          <template v-else>
            <span class="header-node-title">{{ t("app.title") }}</span>
          </template>
        </div>

        <div class="header-tabs">
          <button
            class="tab-btn"
            :class="{ active: !isGuideVisible && activeTab === 'exec' }"
            @click="switchTab('exec')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
            {{ t("app.tabExec") }}
            <span v-if="checkedNodeIds.length > 0" class="badge badge-blue">
              {{ t("app.batchBadge", { count: checkedNodeIds.length }) }}
            </span>
          </button>

          <button
            class="tab-btn"
            :class="{ active: !isGuideVisible && activeTab === 'files' }"
            @click="switchTab('files')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            {{ t("app.tabFiles") }}
          </button>

          <button
            class="tab-btn"
            :class="{ active: !isGuideVisible && activeTab === 'overview' }"
            @click="switchTab('overview')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            {{ t("app.tabOverview") }}
          </button>

          <button
            v-if="selectedNode && selectedRuntime"
            class="btn btn-sm"
            :class="selectedRuntime.status === 'connected' ? 'btn-danger-soft' : 'btn-primary'"
            @click="handleToggleConnect"
          >
            {{
              selectedRuntime.status === "connected"
                ? t("common.disconnect")
                : selectedRuntime.status === "connecting"
                  ? t("common.cancelConnect")
                  : t("common.connect")
            }}
          </button>

          <button
            class="btn btn-sm btn-icon"
            :class="{ active: isGuideVisible }"
            type="button"
            :title="t('app.guideTitle')"
            :aria-label="t('app.guideTitle')"
            :aria-pressed="isGuideVisible"
            :aria-disabled="isEmptyAutoGuide || undefined"
            @click="handleToggleGuide"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </button>

          <button
            class="btn btn-sm"
            type="button"
            :title="t('app.switchLangTitle')"
            :aria-label="t('app.switchLangTitle')"
            @click="toggleLocale"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <span>{{ t("app.langLabel") }}</span>
          </button>

          <button
            class="btn btn-sm btn-icon"
            type="button"
            :title="theme === 'dark' ? t('app.switchToLight') : t('app.switchToDark')"
            :aria-label="theme === 'dark' ? t('app.switchToLight') : t('app.switchToDark')"
            @click="toggleTheme"
          >
            <svg
              v-if="theme === 'dark'"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="5" />
              <line x1="12" y1="1" x2="12" y2="3" />
              <line x1="12" y1="21" x2="12" y2="23" />
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
              <line x1="1" y1="12" x2="3" y2="12" />
              <line x1="21" y1="12" x2="23" y2="12" />
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
            </svg>
            <svg
              v-else
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          </button>
        </div>
      </header>

      <section ref="workspaceBodyEl" class="workspace-body" @scroll.passive="handleWorkspaceScroll">
        <div
          v-if="!isGuideVisible && selectedRuntime && selectedRuntime.error && selectedRuntime.status !== 'connected'"
          class="error-banner"
        >
          {{ t("app.connError", { error: selectedRuntime.error }) }}
        </div>

        <EmptyStateGuide v-if="isGuideVisible" />

        <div
          v-else-if="!selectedNode && activeTab !== 'overview'"
          class="card empty-state"
        >
          <div style="font-size: 16px; font-weight: 700; color: var(--text-primary)">
            {{ t("app.selectNodeTitle") }}
          </div>
          <div>{{ t("app.selectNodeHint") }}</div>
        </div>

        <div
          v-if="selectedNode || activeTab === 'overview'"
          v-show="!isGuideVisible"
          class="workspace-keepalive"
          :class="{ fill: activeTab === 'exec' }"
        >
          <KeepAlive>
            <ExecSessionPanel v-if="activeTab === 'exec'" />
            <FileTransferPanel v-else-if="activeTab === 'files'" />
            <NodeOverview v-else />
          </KeepAlive>
        </div>
      </section>
    </main>

    <NodeFormModal
      :open="nodeFormModalState.open"
      :editing-node="nodeFormModalState.editingNode"
      :clone-source="nodeFormModalState.cloneSource"
      :default-group="nodeFormModalState.defaultGroup"
      :prefill="nodeFormModalState.prefill"
      :reconnect-on-save="nodeFormModalState.reconnectOnSave"
      @close="closeNodeFormModal"
    />
    <NodeIoModal
      :open="nodeIoModalState.open"
      :initial-tab="nodeIoModalState.initialTab"
      @close="closeNodeIoModal"
    />
    <ToastHost />
    <ConfirmModal />
    <TokenPromptModal />
  </div>
</template>
