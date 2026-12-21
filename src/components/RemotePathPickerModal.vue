<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { normalizeRemotePath } from "../client/nodeConnection.ts";
import { useI18n } from "../i18n/index.ts";
import {
  listRemoteDirectory,
  type RemoteDirEntry,
} from "../stores/nodeStore.ts";
import { pushEscapeHandler } from "../stores/uiStore.ts";

const { t } = useI18n();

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
                ? t("pathPicker.titleDirOrFile")
                : t("pathPicker.titleDirOnly")
              : t("pathPicker.titleFile")
          }}
        </span>
        <button class="btn btn-sm btn-icon" type="button" @click="emit('close')">×</button>
      </div>

      <form class="toolbar-row" @submit.prevent="loadDir(pathInput)">
        <button class="btn btn-sm" type="button" :disabled="loading" @click="goParent">
          {{ t("pathPicker.up") }}
        </button>
        <input
          v-model="pathInput"
          class="input mono"
          placeholder="/tmp"
        />
        <button class="btn btn-sm" type="submit" :disabled="loading">{{ t("pathPicker.go") }}</button>
        <button class="btn btn-sm" type="button" :disabled="loading" @click="loadDir(currentDir)">
          {{ t("common.refresh") }}
        </button>
      </form>

      <input
        v-model="filterText"
        class="input"
        :placeholder="t('pathPicker.filterPlaceholder')"
      />

      <div v-if="errorMsg" class="error-banner">
        {{ errorMsg }}{{ t("pathPicker.errorSuffix") }}
      </div>

      <div class="dir-list">
        <div v-if="loading" class="empty-state" style="padding: 28px">
          {{ t("pathPicker.loading") }}
        </div>
        <div v-else-if="filteredEntries.length === 0" class="empty-state" style="padding: 28px">
          {{ t("pathPicker.empty") }}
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
              {{ entry.isDir ? t("pathPicker.dir") : t("pathPicker.file") }}
            </span>
            <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
              {{ entry.name }}
            </span>
          </div>
          <span v-if="entry.isDir" style="font-size: 11px; color: var(--text-muted)">{{ t("pathPicker.open") }}</span>
        </div>
      </div>

      <div class="toolbar-row" style="justify-content: space-between; font-size: 12px; color: var(--text-muted)">
        <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
          {{ t("pathPicker.selected") }}{{ selectedPath || (mode === "dir" ? currentDir : t("pathPicker.pickFileHint")) }}
        </span>
      </div>

      <div class="modal-actions">
        <button class="btn" type="button" @click="emit('close')">{{ t("common.cancel") }}</button>
        <button
          class="btn btn-primary"
          type="button"
          :disabled="mode === 'file' ? !selectedPath : loading || Boolean(errorMsg)"
          @click="confirmSelection"
        >
          {{
            mode === "dir"
              ? selectedPath && allowFile
                ? t("pathPicker.confirmOverwriteFile")
                : t("pathPicker.confirmDir")
              : t("pathPicker.confirmFile")
          }}
        </button>
      </div>
    </div>
  </div>
</template>
