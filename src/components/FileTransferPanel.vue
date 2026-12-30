<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, markRaw, reactive, ref, watch } from "vue";
import {
  extractRemoteFileName,
  type FileSink,
  joinRemotePath,
  normalizeRemotePath,
  parseOctalMode,
  pickFileSystemSink,
  supportsFileSystemAccess,
  type TransportPreference,
} from "../client/nodeConnection.ts";
import { useI18n } from "../i18n/index.ts";
import {
  abortBatchTransfer,
  abortTransfer,
  clearCompletedTransfers,
  downloadFileFromNode,
  type FileTransferRecord,
  getNodeRecentPaths,
  getNodeRuntime,
  hasBatchUploadFile,
  hasUploadFileRef,
  isTransferActive,
  retryBatchTransferNode,
  retryFailedUpload,
  setCheckedNodes,
  uploadFileToMultipleNodes,
  uploadFileToNode,
  useNodeStore,
} from "../stores/nodeStore.ts";
import { copyToClipboard, showToast } from "../stores/uiStore.ts";
import { triggerBlobDownload } from "../utils/download.ts";
import { formatBytes, formatEta, formatNodeStatus, formatTime } from "../utils/format.ts";
import {
  applyUploadPickedPath,
  resolveBatchUploadTargetPath,
  resolveSingleNodeUploadPath,
  syncUploadPathForFiles,
  type UploadPathMeta,
} from "../utils/uploadPath.ts";
import RemotePathPickerModal from "./RemotePathPickerModal.vue";

interface NodeTransferDraft {
  files: File[];
  uploadRemotePath: string;
  uploadPathMeta: UploadPathMeta;
  uploadModeText: string;
  uploadOverwrite: boolean;
  uploadTransport: TransportPreference;
  uploadError: string;
  downloadRemotePath: string;
  downloadTransport: TransportPreference;
  downloadError: string;
}

const { locale, t } = useI18n();
const {
  nodes,
  groups,
  selectedNode,
  selectedRuntime,
  checkedNodeIds,
  batchTransfers,
} = useNodeStore();

const transferMode = ref<"single" | "batch">("single");
const isMqttNode = computed(() => selectedNode.value?.preferTransport === "mqtt");
const canStreamToDisk = supportsFileSystemAccess();

/* Per-node isolated drafts so switching nodes never mixes files/paths */
const drafts = reactive<Record<string, NodeTransferDraft>>({});

function ensureDraft(nodeId: string): NodeTransferDraft {
  if (!Object.prototype.hasOwnProperty.call(drafts, nodeId)) {
    drafts[nodeId] = {
      files: [],
      uploadRemotePath: "",
      uploadPathMeta: { kind: "manual" },
      uploadModeText: "0644",
      uploadOverwrite: true,
      uploadTransport: "auto",
      uploadError: "",
      downloadRemotePath: "",
      downloadTransport: "auto",
      downloadError: "",
    };
  }
  return drafts[nodeId];
}

watch(
  () => nodes.value.map((n) => n.id).join(","),
  () => {
    const valid = new Set(nodes.value.map((n) => n.id));
    for (const id of Object.keys(drafts)) {
      if (!valid.has(id)) {
        delete drafts[id];
      }
    }
  },
);

const activeDraft = computed<NodeTransferDraft | null>(() =>
  selectedNode.value ? ensureDraft(selectedNode.value.id) : null,
);

const fileInputEl = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
const uploadingByNode = reactive<Record<string, boolean>>({});
const downloadingByNode = reactive<Record<string, boolean>>({});
const uploading = computed(() =>
  Boolean(selectedNode.value && uploadingByNode[selectedNode.value.id]),
);
const downloading = computed(() =>
  Boolean(selectedNode.value && downloadingByNode[selectedNode.value.id]),
);

const recentPaths = computed(() =>
  selectedNode.value ? getNodeRecentPaths(selectedNode.value.id) : [],
);

const hasCompletedTransfers = computed(() =>
  Boolean(selectedRuntime.value?.transfers.some((t) => !isTransferActive(t))),
);

const uploadPathResolution = computed(() => {
  const draft = activeDraft.value;
  if (!draft) return { rawForDisplay: "", resolved: "" };
  const cwd = selectedRuntime.value?.cwd || "/";
  return resolveSingleNodeUploadPath(
    { path: draft.uploadRemotePath, meta: draft.uploadPathMeta },
    draft.files.map((f) => f.name),
    cwd,
  );
});

const resolvedUploadPath = computed(() => uploadPathResolution.value.resolved);

const resolvedDownloadPath = computed(() => {
  const cwd = selectedRuntime.value?.cwd || "/";
  const raw = activeDraft.value?.downloadRemotePath.trim() ?? "";
  if (!raw) return "";
  return normalizeRemotePath(cwd, raw);
});

const totalSelectedUploadBytes = computed(() =>
  (activeDraft.value?.files ?? []).reduce((acc, f) => acc + f.size, 0),
);

/* Remote path picker modal */
const pickerOpen = ref(false);
const pickerMode = ref<"file" | "dir">("file");

function openPathPicker(mode: "file" | "dir"): void {
  pickerMode.value = mode;
  pickerOpen.value = true;
}

function handlePickedPath(payload: { path: string; isDir: boolean }): void {
  const draft = activeDraft.value;
  if (!draft) return;
  if (pickerMode.value === "file") {
    draft.downloadRemotePath = payload.path;
    return;
  }
  const cwd = selectedRuntime.value?.cwd || "/";
  const next = applyUploadPickedPath(
    payload,
    draft.files.map((f) => f.name),
    cwd,
  );
  draft.uploadRemotePath = next.path;
  draft.uploadPathMeta = next.meta;
}

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return "-";
  return `${formatBytes(bps)}/s`;
}

function progressPercent(t: { phase: FileTransferRecord["phase"]; loaded: number; total?: number }): number {
  if (t.phase === "done") return 100;
  if (!t.total || t.total <= 0) return t.loaded > 0 ? 100 : 0;
  return Math.min(100, Math.round((t.loaded / t.total) * 100));
}

function phaseLabel(rec: { phase: FileTransferRecord["phase"]; direction?: "upload" | "download" }): string {
  switch (rec.phase) {
    case "hashing":
      return t("files.phaseHashing");
    case "transferring":
      return rec.direction === "download" ? t("files.phaseDownloading") : t("files.phaseUploading");
    case "verifying":
      return t("files.phaseVerifying");
    case "done":
      return t("files.phaseDone");
    case "error":
      return t("files.phaseError");
  }
}

function pickFiles(fileList: FileList | File[]): void {
  const draft = activeDraft.value;
  if (!draft) return;
  const arr = Array.from(fileList).map((f) => markRaw(f));
  if (arr.length === 0) return;
  const prevCount = draft.files.length;
  draft.files = arr;
  draft.uploadError = "";
  const cwd = selectedRuntime.value?.cwd || "/";
  const defaultDir = selectedRuntime.value?.cwd || "/tmp";
  const next = syncUploadPathForFiles(
    { path: draft.uploadRemotePath, meta: draft.uploadPathMeta },
    prevCount,
    arr.map((f) => f.name),
    { cwd, defaultDir, allowDefaultFill: true },
  );
  draft.uploadRemotePath = next.path;
  draft.uploadPathMeta = next.meta;
}

function removePickedFile(index: number): void {
  const draft = activeDraft.value;
  if (!draft) return;
  const prevCount = draft.files.length;
  draft.files.splice(index, 1);
  const cwd = selectedRuntime.value?.cwd || "/";
  const defaultDir = selectedRuntime.value?.cwd || "/tmp";
  const next = syncUploadPathForFiles(
    { path: draft.uploadRemotePath, meta: draft.uploadPathMeta },
    prevCount,
    draft.files.map((f) => f.name),
    { cwd, defaultDir, allowDefaultFill: false },
  );
  draft.uploadRemotePath = next.path;
  draft.uploadPathMeta = next.meta;
}

function handleFileInput(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  if (input.files && input.files.length > 0) {
    pickFiles(input.files);
  }
  input.value = "";
}

function handleDrop(ev: DragEvent): void {
  dragging.value = false;
  if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
    pickFiles(ev.dataTransfer.files);
  }
}

async function handleUpload(): Promise<void> {
  const node = selectedNode.value;
  const draft = activeDraft.value;
  if (!node || !draft || uploadingByNode[node.id] || draft.files.length === 0) return;
  const nodeId = node.id;
  draft.uploadError = "";

  const targetBase = resolvedUploadPath.value;
  if (!targetBase) {
    draft.uploadError = draft.files.length > 1 ? t("files.errUploadDir") : t("files.errUploadPath");
    return;
  }

  let modeDec: number | undefined;
  try {
    modeDec = parseOctalMode(draft.uploadModeText);
  } catch (err) {
    draft.uploadError = (err as Error).message;
    return;
  }

  const cwd = selectedRuntime.value?.cwd || "/";
  const filesToSend = [...draft.files];
  const transportOverride =
    isMqttNode.value || draft.uploadTransport === "auto" ? undefined : draft.uploadTransport;

  uploadingByNode[nodeId] = true;
  try {
    for (let i = 0; i < filesToSend.length; i += 1) {
      if (!nodes.value.some((n) => n.id === nodeId)) break;
      const file = filesToSend[i];
      const targetPath =
        filesToSend.length > 1 ? joinRemotePath(targetBase, file.name, cwd) : targetBase;
      const rec = await uploadFileToNode(nodeId, file, {
        remotePath: targetPath,
        mode: modeDec,
        overwrite: draft.uploadOverwrite,
        transport: transportOverride,
      });
      if (rec.phase === "error" && filesToSend.length > 1 && i + 1 < filesToSend.length) {
        const msg = (rec.error || "").toLowerCase();
        const notConnected = getNodeRuntime(nodeId)?.status !== "connected";
        if (
          notConnected ||
          msg.includes("cancel") ||
          msg.includes("abort") ||
          msg.includes("disconnected")
        ) {
          showToast(t("files.queueAborted", { remaining: filesToSend.length - i - 1 }), "warn");
          break;
        }
      }
    }
  } finally {
    delete uploadingByNode[nodeId];
  }
}

async function startDownload(
  nodeId: string,
  targetPath: string,
  chosenTransport?: TransportPreference,
): Promise<void> {
  if (downloadingByNode[nodeId]) return;
  const draft = ensureDraft(nodeId);
  draft.downloadError = "";
  downloadingByNode[nodeId] = true;
  let sink: FileSink | undefined;
  try {
    if (canStreamToDisk) {
      const picked = await pickFileSystemSink(extractRemoteFileName(targetPath));
      if (picked.kind === "cancelled") {
        return;
      }
      if (picked.kind === "sink") {
        sink = picked.sink;
      }
    }

    const { record, blob } = await downloadFileFromNode(nodeId, {
      remotePath: targetPath,
      sink,
      transport: chosenTransport,
    });

    if (blob && record.phase === "done") {
      triggerBlobDownload(blob, record.fileName);
    }
  } catch (err) {
    draft.downloadError = err instanceof Error ? err.message : String(err);
  } finally {
    delete downloadingByNode[nodeId];
  }
}

async function handleDownload(): Promise<void> {
  const node = selectedNode.value;
  const draft = activeDraft.value;
  if (!node || !draft || downloadingByNode[node.id]) return;
  const targetPath = resolvedDownloadPath.value;
  if (!targetPath) {
    draft.downloadError = t("files.errDownloadPath");
    return;
  }
  const chosenTransport =
    isMqttNode.value || draft.downloadTransport === "auto" ? undefined : draft.downloadTransport;
  await startDownload(node.id, targetPath, chosenTransport);
}

async function handleRetryTransfer(rec: FileTransferRecord): Promise<void> {
  const node = selectedNode.value;
  if (!node) return;
  if (rec.direction === "upload") {
    const res = await retryFailedUpload(node.id, rec.id);
    if (!res) {
      showToast(t("files.retryFileLost"), "warn");
    }
  } else {
    if (downloadingByNode[node.id]) {
      showToast(t("files.downloadInProgress"), "warn");
      return;
    }
    await startDownload(node.id, rec.remotePath, rec.transportPref);
  }
}

function handleClearCompleted(): void {
  if (!selectedNode.value) return;
  clearCompletedTransfers(selectedNode.value.id);
  showToast(t("files.clearedTransfersToast"), "info");
}

function copySha(sha: string): void {
  void copyToClipboard(sha, t("files.copiedShaToast"));
}

/* =========================================================================
 * Multi-Node Batch File Distribution State
 * ========================================================================= */

const batchFile = ref<File | null>(null);
const batchFileInputEl = ref<HTMLInputElement | null>(null);
const batchDragging = ref(false);
const batchRemotePath = ref("");
const batchPathMeta = ref<UploadPathMeta>({ kind: "manual" });
const batchModeText = ref("0644");
const batchOverwrite = ref(true);
const batchError = ref("");
const batchUploading = ref(false);

watch(locale, () => {
  batchError.value = "";
  for (const d of Object.values(drafts)) {
    d.uploadError = "";
    d.downloadError = "";
  }
});

const checkedNodeObjects = computed(() =>
  nodes.value.filter((n) => checkedNodeIds.value.includes(n.id)),
);

function pickBatchFile(file: File): void {
  const prevCount = batchFile.value ? 1 : 0;
  batchFile.value = markRaw(file);
  batchError.value = "";
  const next = syncUploadPathForFiles(
    { path: batchRemotePath.value, meta: batchPathMeta.value },
    prevCount,
    [file.name],
    { cwd: "/", defaultDir: "/tmp", allowDefaultFill: true },
  );
  batchRemotePath.value = next.path;
  batchPathMeta.value = next.meta;
}

function handleBatchFileInput(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const f = input.files?.[0];
  if (f) pickBatchFile(f);
  input.value = "";
}

function handleBatchDrop(ev: DragEvent): void {
  batchDragging.value = false;
  const f = ev.dataTransfer?.files?.[0];
  if (f) pickBatchFile(f);
}

function selectAllOnlineForBatch(): void {
  setCheckedNodes(
    nodes.value.filter((n) => getNodeRuntime(n.id)?.status === "connected").map((n) => n.id),
  );
}

function selectGroupForBatch(group: string): void {
  setCheckedNodes(nodes.value.filter((n) => (n.group || "") === group).map((n) => n.id));
}

async function handleBatchUpload(): Promise<void> {
  if (batchUploading.value || !batchFile.value || checkedNodeIds.value.length === 0) return;
  batchError.value = "";
  const target = resolveBatchUploadTargetPath(
    { path: batchRemotePath.value, meta: batchPathMeta.value },
    batchFile.value.name,
  );
  if (!target) {
    batchError.value = t("files.errBatchPath");
    return;
  }
  let modeDec: number | undefined;
  try {
    modeDec = parseOctalMode(batchModeText.value);
  } catch (err) {
    batchError.value = (err as Error).message;
    return;
  }
  batchUploading.value = true;
  try {
    await uploadFileToMultipleNodes([...checkedNodeIds.value], batchFile.value, {
      remotePath: target,
      mode: modeDec,
      overwrite: batchOverwrite.value,
    });
  } finally {
    batchUploading.value = false;
  }
}

const batchTransferSummaryMap = computed(() => {
  const map: Record<string, { done: number; fail: number; active: number }> = {};
  for (const b of batchTransfers.value) {
    let done = 0;
    let fail = 0;
    let active = 0;
    for (const r of b.results) {
      if (r.phase === "done") done += 1;
      else if (r.phase === "error") fail += 1;
      else active += 1;
    }
    map[b.id] = { done, fail, active };
  }
  return map;
});
</script>

<template>
  <div v-if="selectedNode && selectedRuntime && activeDraft" style="display: flex; flex-direction: column; gap: 14px">
    <!-- Mode Switch Bar -->
    <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
      <div class="toolbar-row">
        <button
          class="tab-btn"
          :class="{ active: transferMode === 'single' }"
          @click="transferMode = 'single'"
        >
          {{ t("files.singleTab", { name: selectedNode.name }) }}
        </button>
        <button
          class="tab-btn"
          :class="{ active: transferMode === 'batch' }"
          @click="transferMode = 'batch'"
        >
          {{ t("files.batchTab") }}
          <span class="badge badge-blue">{{ checkedNodeIds.length }}</span>
        </button>
      </div>
    </div>

    <!-- SINGLE NODE TRANSFER -->
    <template v-if="transferMode === 'single'">
      <datalist :id="`recent-paths-${selectedNode.id}`">
        <option v-for="p in recentPaths" :key="p" :value="p" />
      </datalist>

      <div class="transfer-grid">
        <!-- Upload Card -->
        <div class="card">
          <div class="card-title">
            <span>{{ t("files.uploadTitle") }}</span>
            <span class="badge">{{ t("files.uploadBadge") }}</span>
          </div>

          <div class="form-grid">
            <div
              class="dropzone"
              :class="{ dragging }"
              @click="fileInputEl?.click()"
              @dragover.prevent="dragging = true"
              @dragleave.prevent="dragging = false"
              @drop.prevent="handleDrop"
            >
              <input
                ref="fileInputEl"
                type="file"
                multiple
                style="display: none"
                @change="handleFileInput"
              />
              <template v-if="activeDraft.files.length === 1">
                <div style="font-weight: 600">{{ activeDraft.files[0].name }}</div>
                <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                  {{ t("files.dropSingleHint", { size: formatBytes(activeDraft.files[0].size) }) }}
                </div>
              </template>
              <template v-else-if="activeDraft.files.length > 1">
                <div style="font-weight: 600">
                  {{ t("files.dropMultiCount", { count: activeDraft.files.length, size: formatBytes(totalSelectedUploadBytes) }) }}
                </div>
                <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                  {{ t("files.dropMultiHint") }}
                </div>
              </template>
              <template v-else>
                <div style="font-weight: 600">{{ t("files.dropEmptyTitle") }}</div>
                <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                  {{ t("files.dropEmptyHint") }}
                </div>
              </template>
            </div>

            <div v-if="activeDraft.files.length > 1" style="display: flex; flex-direction: column; gap: 4px">
              <div
                v-for="(f, idx) in activeDraft.files"
                :key="`${f.name}-${idx}`"
                class="toolbar-row"
                style="justify-content: space-between; font-size: 12px; padding: 3px 6px; background: var(--bg-elevated); border-radius: var(--radius-sm)"
              >
                <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
                  {{ f.name }} ({{ formatBytes(f.size) }})
                </span>
                <button class="btn btn-sm btn-icon" type="button" @click="removePickedFile(idx)">×</button>
              </div>
            </div>

            <div>
              <label class="field-label">
                {{ activeDraft.files.length > 1 ? t("files.uploadDirLabel") : t("files.uploadPathLabel") }}
              </label>
              <div class="toolbar-row">
                <input
                  v-model="activeDraft.uploadRemotePath"
                  :list="`recent-paths-${selectedNode.id}`"
                  class="input mono"
                  :placeholder="activeDraft.files.length > 1 ? '/tmp' : '/tmp/firmware.bin'"
                />
                <button class="btn btn-sm" type="button" @click="openPathPicker('dir')">
                  {{ t("files.browse") }}
                </button>
              </div>
              <div
                v-if="uploadPathResolution.rawForDisplay && resolvedUploadPath !== uploadPathResolution.rawForDisplay"
                style="font-size: 11px; color: var(--text-muted); margin-top: 3px"
              >
                {{ t("files.resolvedPath") }}<span class="mono">{{ resolvedUploadPath }}</span>
              </div>
            </div>

            <div class="form-row">
              <div>
                <label class="field-label">{{ t("files.mode") }}</label>
                <input
                  v-model="activeDraft.uploadModeText"
                  class="input mono"
                  :placeholder="t('files.modePlaceholder')"
                />
              </div>
              <div>
                <label class="field-label">{{ t("files.transport") }}</label>
                <select v-if="!isMqttNode" v-model="activeDraft.uploadTransport" class="select">
                  <option value="auto">{{ t("files.transportAuto") }}</option>
                  <option value="http">{{ t("files.transportHttpUp") }}</option>
                  <option value="ws">{{ t("files.transportWs") }}</option>
                </select>
                <input
                  v-else
                  class="input"
                  :value="t('files.transportMqtt')"
                  readonly
                />
              </div>
            </div>

            <div class="toolbar-row" style="justify-content: space-between">
              <label class="checkbox-label">
                <input v-model="activeDraft.uploadOverwrite" type="checkbox" />
                <span>{{ t("files.overwrite") }}</span>
              </label>
              <button
                class="btn btn-primary"
                :disabled="uploading || activeDraft.files.length === 0 || !resolvedUploadPath"
                @click="handleUpload"
              >
                {{
                  uploading
                    ? t("files.uploading")
                    : activeDraft.files.length > 1
                      ? t("files.startUploadCount", { count: activeDraft.files.length })
                      : t("files.startUpload")
                }}
              </button>
            </div>

            <div v-if="activeDraft.uploadError" class="error-banner">{{ activeDraft.uploadError }}</div>
          </div>
        </div>

        <!-- Download Card -->
        <div class="card">
          <div class="card-title">
            <span>{{ t("files.downloadTitle") }}</span>
            <span class="badge">{{ canStreamToDisk ? t("files.badgeDiskStream") : t("files.badgeMemMode") }}</span>
          </div>

          <div class="form-grid">
            <div>
              <label class="field-label">{{ t("files.downloadPathLabel") }}</label>
              <div class="toolbar-row">
                <input
                  v-model="activeDraft.downloadRemotePath"
                  :list="`recent-paths-${selectedNode.id}`"
                  class="input mono"
                  :placeholder="t('files.downloadPathPlaceholder')"
                  @keydown.enter.prevent="handleDownload"
                />
                <button class="btn btn-sm" type="button" @click="openPathPicker('file')">
                  {{ t("files.browse") }}
                </button>
              </div>
              <div
                v-if="activeDraft.downloadRemotePath.trim() && resolvedDownloadPath !== activeDraft.downloadRemotePath.trim()"
                style="font-size: 11px; color: var(--text-muted); margin-top: 3px"
              >
                {{ t("files.resolvedPath") }}<span class="mono">{{ resolvedDownloadPath }}</span>
              </div>
            </div>

            <div>
              <label class="field-label">{{ t("files.transport") }}</label>
              <select v-if="!isMqttNode" v-model="activeDraft.downloadTransport" class="select">
                <option value="auto">{{ t("files.transportAuto") }}</option>
                <option value="http">{{ t("files.transportHttpDown") }}</option>
                <option value="ws">{{ t("files.transportWs") }}</option>
              </select>
              <input
                v-else
                class="input"
                :value="t('files.transportMqtt')"
                readonly
              />
            </div>

            <div style="font-size: 12px; color: var(--text-muted); line-height: 1.55">
              {{ canStreamToDisk ? t("files.downloadHintDisk") : t("files.downloadHintMem") }}
            </div>

            <div style="display: flex; justify-content: flex-end">
              <button
                class="btn btn-primary"
                :disabled="downloading || !activeDraft.downloadRemotePath.trim()"
                @click="handleDownload"
              >
                {{ downloading ? t("files.downloading") : t("files.startDownload") }}
              </button>
            </div>

            <div v-if="activeDraft.downloadError" class="error-banner">{{ activeDraft.downloadError }}</div>
          </div>
        </div>
      </div>

      <!-- Transfer Records -->
      <div class="card">
        <div class="card-title">
          <span>{{ t("files.transfersTitle", { count: selectedRuntime.transfers.length }) }}</span>
          <button
            v-if="hasCompletedTransfers"
            class="btn btn-sm"
            type="button"
            @click="handleClearCompleted"
          >
            {{ t("files.clearDone") }}
          </button>
        </div>

        <div v-if="selectedRuntime.transfers.length === 0" class="empty-state" style="padding: 24px">
          {{ t("files.noTransfers") }}
        </div>

        <div v-else style="display: flex; flex-direction: column; gap: 10px">
          <div
            v-for="rec in selectedRuntime.transfers"
            :key="rec.id"
            class="kv-item"
            style="display: flex; flex-direction: column; gap: 7px"
          >
            <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
              <div class="toolbar-row">
                <span
                  class="badge"
                  :class="rec.direction === 'upload' ? 'badge-blue' : 'badge-cyan'"
                >
                  {{ rec.direction === "upload" ? t("files.dirUpload") : t("files.dirDownload") }}
                </span>
                <strong>{{ rec.fileName }}</strong>
                <span class="mono" style="font-size: 12px; color: var(--text-muted)">
                  {{ rec.remotePath }}
                </span>
                <span v-if="rec.transport" class="badge">{{ rec.transport.toUpperCase() }}</span>
              </div>

              <div class="toolbar-row">
                <span
                  class="badge"
                  :class="
                    rec.phase === 'done'
                      ? 'badge-green'
                      : rec.phase === 'error'
                        ? 'badge-red'
                        : 'badge-amber'
                  "
                >
                  {{ phaseLabel(rec) }}
                </span>
                <button
                  v-if="rec.phase === 'error' && (rec.direction === 'download' || (rec.canRetry && hasUploadFileRef(rec.id)))"
                  class="btn btn-sm"
                  type="button"
                  :disabled="rec.direction === 'download' && downloading"
                  @click="handleRetryTransfer(rec)"
                >
                  {{ t("common.retry") }}
                </button>
                <button
                  v-if="isTransferActive(rec)"
                  class="btn btn-sm btn-danger-soft"
                  @click="abortTransfer(rec.id)"
                >
                  {{ t("common.abort") }}
                </button>
              </div>
            </div>

            <div class="progress-track">
              <div
                class="progress-fill"
                :class="{ done: rec.phase === 'done', error: rec.phase === 'error' }"
                :style="{ width: `${progressPercent(rec)}%` }"
              />
            </div>

            <div
              class="toolbar-row"
              style="justify-content: space-between; font-size: 12px; color: var(--text-secondary); flex-wrap: wrap"
            >
              <span class="mono">
                {{ progressPercent(rec) }}% · {{ formatBytes(rec.loaded) }}
                <template v-if="rec.total !== undefined"> / {{ formatBytes(rec.total) }}</template>
              </span>
              <span class="mono">
                {{ t("files.speed", { speed: formatSpeed(rec.speedBps) }) }}
                <template v-if="isTransferActive(rec) && formatEta(rec.loaded, rec.total, rec.speedBps)">
                  · {{ formatEta(rec.loaded, rec.total, rec.speedBps) }}
                </template>
              </span>
            </div>

            <div v-if="rec.error" class="error-banner">{{ rec.error }}</div>

            <div
              v-if="rec.phase === 'done' && (rec.verified || rec.savedToDisk || rec.localSha256)"
              class="toolbar-row"
              style="justify-content: space-between; flex-wrap: wrap; font-size: 11.5px"
            >
              <div class="toolbar-row" style="flex-wrap: wrap">
                <span v-if="rec.verified" class="badge badge-green">{{ t("files.verified") }}</span>
                <span v-if="rec.savedToDisk" class="badge badge-cyan">{{ t("files.savedToDisk") }}</span>
                <span v-if="rec.localSha256" class="mono" style="color: var(--text-secondary); word-break: break-all">
                  {{ rec.localSha256 }}
                </span>
              </div>
              <button v-if="rec.localSha256" class="btn btn-sm" @click="copySha(rec.localSha256)">{{ t("files.copySha") }}</button>
            </div>
          </div>
        </div>
      </div>

      <RemotePathPickerModal
        :open="pickerOpen"
        :node-id="selectedNode.id"
        :initial-dir="selectedRuntime.cwd || '/'"
        :mode="pickerMode"
        :allow-file="pickerMode === 'file' || activeDraft.files.length <= 1"
        @close="pickerOpen = false"
        @select="handlePickedPath"
      />
    </template>

    <!-- MULTI-NODE BATCH FILE DISTRIBUTION -->
    <template v-else>
      <div class="card">
        <div class="card-title" style="flex-wrap: wrap">
          <span>{{ t("files.batchTargets", { count: checkedNodeObjects.length }) }}</span>
          <div class="toolbar-row" style="flex-wrap: wrap">
            <button class="btn btn-sm" @click="selectAllOnlineForBatch">{{ t("common.selectOnline") }}</button>
            <button class="btn btn-sm" @click="setCheckedNodes(nodes.map((n) => n.id))">{{ t("common.selectAll") }}</button>
            <button class="btn btn-sm" @click="setCheckedNodes([])">{{ t("common.clear") }}</button>
          </div>
        </div>

        <div v-if="groups.length > 0" class="group-pills" style="margin-bottom: 8px">
          <span style="font-size: 11px; color: var(--text-muted); align-self: center">{{ t("batchExec.byGroup") }}</span>
          <button
            v-for="g in groups"
            :key="g"
            class="pill"
            type="button"
            @click="selectGroupForBatch(g)"
          >
            {{ g }}
          </button>
        </div>

        <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px">
          <span
            v-for="n in checkedNodeObjects"
            :key="n.id"
            class="badge"
            :class="getNodeRuntime(n.id)?.status === 'connected' ? 'badge-green' : 'badge-amber'"
          >
            {{ n.name }} ({{ formatNodeStatus(getNodeRuntime(n.id)?.status) }})
          </span>
          <span v-if="checkedNodeObjects.length === 0" style="color: var(--text-muted)">
            {{ t("batchExec.noTargetsHint") }}
          </span>
        </div>

        <div class="form-grid">
          <div
            class="dropzone"
            :class="{ dragging: batchDragging }"
            @click="batchFileInputEl?.click()"
            @dragover.prevent="batchDragging = true"
            @dragleave.prevent="batchDragging = false"
            @drop.prevent="handleBatchDrop"
          >
            <input
              ref="batchFileInputEl"
              type="file"
              style="display: none"
              @change="handleBatchFileInput"
            />
            <template v-if="batchFile">
              <div style="font-weight: 600">{{ batchFile.name }}</div>
              <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                {{ t("files.batchDropReplace", { size: formatBytes(batchFile.size) }) }}
              </div>
            </template>
            <template v-else>
              <div style="font-weight: 600">{{ t("files.batchDropTitle") }}</div>
              <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                {{ t("files.batchDropHint") }}
              </div>
            </template>
          </div>

          <div class="form-row">
            <div>
              <label class="field-label">{{ t("files.batchPathLabel") }}</label>
              <input
                v-model="batchRemotePath"
                class="input mono"
                placeholder="/tmp/config.tar.gz"
              />
            </div>
            <div>
              <label class="field-label">{{ t("files.mode") }}</label>
              <input
                v-model="batchModeText"
                class="input mono"
                :placeholder="t('files.modePlaceholder')"
              />
            </div>
          </div>

          <div class="toolbar-row" style="justify-content: space-between">
            <label class="checkbox-label">
              <input v-model="batchOverwrite" type="checkbox" />
              <span>{{ t("files.overwrite") }}</span>
            </label>
            <button
              class="btn btn-primary"
              :disabled="batchUploading || !batchFile || !batchRemotePath.trim() || checkedNodeIds.length === 0"
              @click="handleBatchUpload"
            >
              {{ batchUploading ? t("files.batchUploading") : t("files.batchStart", { count: checkedNodeIds.length }) }}
            </button>
          </div>

          <div v-if="batchError" class="error-banner">{{ batchError }}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>{{ t("files.batchRecords", { count: batchTransfers.length }) }}</span>
        </div>

        <div v-if="batchTransfers.length === 0" class="empty-state" style="padding: 24px">
          {{ t("files.batchEmpty") }}
        </div>

        <div v-else style="display: flex; flex-direction: column; gap: 12px">
          <div v-for="b in batchTransfers" :key="b.id" class="kv-item" style="display: flex; flex-direction: column; gap: 10px">
            <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
              <div class="toolbar-row" style="flex-wrap: wrap">
                <strong>{{ b.fileName }}</strong>
                <span class="badge">{{ formatBytes(b.fileSize) }}</span>
                <span class="mono" style="font-size: 12px; color: var(--text-muted)">→ {{ b.remotePath }}</span>
                <span class="badge badge-green">{{ t("batchExec.okCount", { count: batchTransferSummaryMap[b.id].done }) }}</span>
                <span v-if="batchTransferSummaryMap[b.id].fail > 0" class="badge badge-red">
                  {{ t("batchExec.failCount", { count: batchTransferSummaryMap[b.id].fail }) }}
                </span>
                <span v-if="batchTransferSummaryMap[b.id].active > 0" class="badge badge-blue">
                  {{ t("files.batchActive", { count: batchTransferSummaryMap[b.id].active }) }}
                </span>
              </div>
              <div class="toolbar-row">
                <button
                  v-if="batchTransferSummaryMap[b.id].active > 0"
                  class="btn btn-sm btn-danger"
                  @click="abortBatchTransfer(b.id)"
                >
                  {{ t("files.abortAll") }}
                </button>
                <span style="font-size: 11px; color: var(--text-muted)">{{ formatTime(b.startedAt) }}</span>
              </div>
            </div>

            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 8px">
              <div
                v-for="r in b.results"
                :key="r.nodeId"
                class="card"
                style="padding: 9px 11px; display: flex; flex-direction: column; gap: 6px"
              >
                <div class="toolbar-row" style="justify-content: space-between">
                  <strong>{{ r.nodeName }}</strong>
                  <div class="toolbar-row">
                    <span v-if="r.transport" class="badge">{{ r.transport.toUpperCase() }}</span>
                    <span
                      class="badge"
                      :class="
                        r.phase === 'done'
                          ? 'badge-green'
                          : r.phase === 'error'
                            ? 'badge-red'
                            : 'badge-amber'
                      "
                    >
                      {{ phaseLabel(r) }}
                    </span>
                    <button
                      v-if="r.phase === 'error' && hasBatchUploadFile(b.id)"
                      class="btn btn-sm"
                      type="button"
                      @click="retryBatchTransferNode(b.id, r.nodeId)"
                    >
                      {{ t("common.retry") }}
                    </button>
                  </div>
                </div>
                <div class="progress-track">
                  <div
                    class="progress-fill"
                    :class="{ done: r.phase === 'done', error: r.phase === 'error' }"
                    :style="{ width: `${progressPercent(r)}%` }"
                  />
                </div>
                <div class="toolbar-row" style="justify-content: space-between; font-size: 11.5px; color: var(--text-secondary)">
                  <span class="mono">{{ progressPercent(r) }}% · {{ formatBytes(r.loaded) }} / {{ formatBytes(r.total) }}</span>
                  <span class="mono">
                    {{ formatSpeed(r.speedBps) }}
                    <template v-if="isTransferActive(r) && formatEta(r.loaded, r.total, r.speedBps)">
                      · {{ formatEta(r.loaded, r.total, r.speedBps) }}
                    </template>
                  </span>
                </div>
                <div v-if="r.verified" class="badge badge-green" style="align-self: flex-start">
                  {{ t("files.verified") }}
                </div>
                <div v-if="r.error" class="error-banner">{{ r.error }}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
