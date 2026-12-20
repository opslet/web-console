<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { normalizeRemotePath } from "../client/nodeConnection.ts";
import {
  listRemoteDirectory,
  type RemoteDirEntry,
} from "../stores/nodeStore.ts";
import { pushEscapeHandler } from "../stores/uiStore.ts";

const props = withDefaults(
  defineProps<{
    open: boolean;
    nodeId: string;
    initialDir: string;
    mode: "file" | "dir";
    allowFile?: boolean;
  }>(),
  {
    allowFile: true,
  },
);

const emit = defineEmits<{
  close: [];
  select: [payload: { path: string; isDir: boolean }];
}>();

const currentDir = ref("/");
const pathInput = ref("/");
const filterText = ref("");
const entries = ref<RemoteDirEntry[]>([]);
const selectedPath = ref("");
const loading = ref(false);
const errorMsg = ref("");
let latestReqSeq = 0;
let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

const filteredEntries = computed(() => {
  const q = filterText.value.trim().toLowerCase();
  if (!q) return entries.value;
  return entries.value.filter((e) => e.name.toLowerCase().includes(q));
});

async function loadDir(target?: string): Promise<void> {
  if (!props.nodeId || !props.open) return;
  const reqSeq = ++latestReqSeq;
  const reqNodeId = props.nodeId;
  loading.value = true;
  errorMsg.value = "";
  selectedPath.value = "";
  try {
    const res = await listRemoteDirectory(reqNodeId, target !== undefined ? target : pathInput.value);
    if (reqSeq !== latestReqSeq || !props.open || props.nodeId !== reqNodeId) return;
    currentDir.value = res.cwd;
    pathInput.value = res.cwd;
    entries.value = res.entries;
  } catch (err) {
    if (reqSeq !== latestReqSeq || !props.open || props.nodeId !== reqNodeId) return;
    errorMsg.value = (err as Error).message;
    entries.value = [];
  } finally {
    if (reqSeq === latestReqSeq) {
      loading.value = false;
    }
  }
}

function goParent(): void {
  if (loading.value) return;
  const parent = normalizeRemotePath(currentDir.value, "..");
  void loadDir(parent);
}

function handleEntryClick(entry: RemoteDirEntry): void {
  if (loading.value) return;
  if (entry.isDir) {
    void loadDir(entry.path);
  } else if (props.allowFile) {
    selectedPath.value = entry.path;
  }
}

function handleEntryDblClick(entry: RemoteDirEntry): void {
  if (loading.value || entry.isDir) return;
  if (!props.allowFile) return;
  emit("select", { path: entry.path, isDir: false });
  emit("close");
}

function confirmSelection(): void {
  if (props.mode === "dir") {
    if (selectedPath.value && props.allowFile) {
      emit("select", { path: selectedPath.value, isDir: false });
    } else {
      emit("select", { path: currentDir.value, isDir: true });
    }
    emit("close");
    return;
  }
  if (selectedPath.value) {
    emit("select", { path: selectedPath.value, isDir: false });
    emit("close");
  }
}

watch(
  () => props.open,
  (isOpen) => {
    detachEscape();
    if (isOpen) {
      removeEscape = pushEscapeHandler(() => emit("close"));
      filterText.value = "";
      const start = props.initialDir || "/";
      currentDir.value = start;
      pathInput.value = start;
      void loadDir(start);
    } else {
      latestReqSeq += 1;
      loading.value = false;
    }
  },
);

watch(
  () => props.nodeId,
  () => {
    if (props.open) {
      emit("close");
    }
  },
);

onDeactivated(() => {
  if (props.open) emit("close");
  detachEscape();
});

onBeforeUnmount(detachEscape);
</script>

<template>
  <div v-if="open" class="modal-backdrop" @click.self="emit('close')">
    <div class="modal-box" style="max-width: 600px">
      <div class="card-title" style="margin: 0">
        <span>
          {{
            mode === "dir"
              ? allowFile
                ? "浏览远端目录（选择上传目录或覆盖文件）"
                : "浏览远端目录（选择多文件上传目标目录）"
              : "浏览远端文件（选择下载目标）"
          }}
        </span>
        <button class="btn btn-sm btn-icon" type="button" @click="emit('close')">×</button>
      </div>

      <form class="toolbar-row" @submit.prevent="loadDir(pathInput)">
        <button class="btn btn-sm" type="button" :disabled="loading" @click="goParent">
          ↑ 上级
        </button>
        <input
          v-model="pathInput"
          class="input mono"
          placeholder="/tmp"
        />
        <button class="btn btn-sm" type="submit" :disabled="loading">前往</button>
        <button class="btn btn-sm" type="button" :disabled="loading" @click="loadDir(currentDir)">
          刷新
        </button>
      </form>

      <input
        v-model="filterText"
        class="input"
        placeholder="过滤当前目录条目..."
      />

      <div v-if="errorMsg" class="error-banner">
        {{ errorMsg }}（可关闭弹窗后直接手动输入远端路径）
      </div>

      <div class="dir-list">
        <div v-if="loading" class="empty-state" style="padding: 28px">
          正在读取远端目录...
        </div>
        <div v-else-if="filteredEntries.length === 0" class="empty-state" style="padding: 28px">
          当前目录为空或无匹配项
        </div>
        <div
          v-for="entry in filteredEntries"
          v-else
          :key="entry.path"
          class="dir-row"
          :class="{ active: selectedPath === entry.path }"
          :style="!entry.isDir && !allowFile ? { opacity: 0.55, cursor: 'default' } : undefined"
          @click="handleEntryClick(entry)"
          @dblclick="handleEntryDblClick(entry)"
        >
          <div class="toolbar-row" style="min-width: 0; overflow: hidden">
            <span class="badge" :class="entry.isDir ? 'badge-blue' : ''">
              {{ entry.isDir ? "目录" : "文件" }}
            </span>
            <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
              {{ entry.name }}
            </span>
          </div>
          <span v-if="entry.isDir" style="font-size: 11px; color: var(--text-muted)">进入 →</span>
        </div>
      </div>

      <div class="toolbar-row" style="justify-content: space-between; font-size: 12px; color: var(--text-muted)">
        <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
          已选：{{ selectedPath || (mode === "dir" ? currentDir : "（请点击文件）") }}
        </span>
      </div>

      <div class="modal-actions">
        <button class="btn" type="button" @click="emit('close')">取消</button>
        <button
          class="btn btn-primary"
          type="button"
          :disabled="mode === 'file' ? !selectedPath : loading || Boolean(errorMsg)"
          @click="confirmSelection"
        >
          {{
            mode === "dir"
              ? selectedPath && allowFile
                ? "覆盖选中文件"
                : "选择当前目录"
              : "选择此文件"
          }}
        </button>
      </div>
    </div>
  </div>
</template>
