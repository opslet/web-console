<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import ConfirmModal from "./components/ConfirmModal.vue";
import ExecSessionPanel from "./components/ExecSessionPanel.vue";
import FileTransferPanel from "./components/FileTransferPanel.vue";
import NodeOverview from "./components/NodeOverview.vue";
import NodeSidebar from "./components/NodeSidebar.vue";
import ToastHost from "./components/ToastHost.vue";
import TokenPromptModal from "./components/TokenPromptModal.vue";
import {
  connectNodeInteractive,
  disconnectAllNodes,
  disconnectNode,
  useNodeStore,
} from "./stores/nodeStore.ts";
import { toggleSidebar, useUiStore } from "./stores/uiStore.ts";

type ActiveTab = "exec" | "files" | "overview";

const { selectedNode, selectedRuntime, checkedNodeIds } = useNodeStore();
const { sidebarCollapsed } = useUiStore();
const activeTab = ref<ActiveTab>("exec");
const theme = ref<"dark" | "light">("dark");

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

onMounted(() => {
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleBeforeUnload);
  }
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
  if (typeof window !== "undefined") {
    window.removeEventListener("beforeunload", handleBeforeUnload);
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
            :title="sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'"
            @click="toggleSidebar"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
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
            <span class="header-node-title">Opslet 多节点运维控制台</span>
          </template>
        </div>

        <div class="header-tabs">
          <button
            class="tab-btn"
            :class="{ active: activeTab === 'exec' }"
            @click="activeTab = 'exec'"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
            命令终端
            <span v-if="checkedNodeIds.length > 0" class="badge badge-blue">
              批量 {{ checkedNodeIds.length }}
            </span>
          </button>

          <button
            class="tab-btn"
            :class="{ active: activeTab === 'files' }"
            @click="activeTab = 'files'"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            文件传输
          </button>

          <button
            class="tab-btn"
            :class="{ active: activeTab === 'overview' }"
            @click="activeTab = 'overview'"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            节点概览
          </button>

          <button
            v-if="selectedNode && selectedRuntime"
            class="btn btn-sm"
            :class="selectedRuntime.status === 'connected' ? 'btn-danger-soft' : 'btn-primary'"
            @click="handleToggleConnect"
          >
            {{
              selectedRuntime.status === "connected"
                ? "断开"
                : selectedRuntime.status === "connecting"
                  ? "取消连接"
                  : "连接"
            }}
          </button>

          <button
            class="btn btn-sm btn-icon"
            :title="theme === 'dark' ? '切换浅色主题' : '切换深色主题'"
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
            >
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          </button>
        </div>
      </header>

      <section class="workspace-body">
        <div
          v-if="selectedRuntime && selectedRuntime.error && selectedRuntime.status !== 'connected'"
          class="error-banner"
        >
          节点连接异常：{{ selectedRuntime.error }}
        </div>

        <template v-if="!selectedNode && activeTab !== 'overview'">
          <div class="card empty-state">
            <div style="font-size: 16px; font-weight: 700; color: var(--text-primary)">
              尚未配置受控节点
            </div>
            <div>
              在左侧边栏点击 <strong>“+ 添加节点”</strong>，填入开启 CORS 的
              <code class="mono">opslet</code> 地址（如
              <code class="mono">http://192.168.1.1:8380</code>）与 Token 即可直连管理。
            </div>
          </div>
        </template>

        <template v-else>
          <KeepAlive>
            <ExecSessionPanel v-if="activeTab === 'exec'" />
            <FileTransferPanel v-else-if="activeTab === 'files'" />
            <NodeOverview v-else />
          </KeepAlive>
        </template>
      </section>
    </main>

    <ToastHost />
    <ConfirmModal />
    <TokenPromptModal />
  </div>
</template>
