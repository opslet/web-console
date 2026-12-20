<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, markRaw, reactive, ref, watch } from "vue";
import {
  extractRemoteFileName,
  type FileSink,
  normalizeRemotePath,
  parseOctalMode,
  pickFileSystemSink,
  supportsFileSystemAccess,
  type TransportPreference,
} from "../client/nodeConnection.ts";
import {
  abortBatchTransfer,
  abortTransfer,
  clearCompletedTransfers,
  downloadFileFromNode,
  type FileTransferRecord,
  getNodeRecentPaths,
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
import { formatBytes, formatEta, formatTime } from "../utils/format.ts";
import RemotePathPickerModal from "./RemotePathPickerModal.vue";

interface NodeTransferDraft {
  files: File[];
  uploadRemotePath: string;
  uploadModeText: string;
  uploadOverwrite: boolean;
  uploadTransport: TransportPreference;
  uploadError: string;
  downloadRemotePath: string;
  downloadTransport: TransportPreference;
  downloadError: string;
}

const {
  nodes,
  runtimes,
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

const resolvedUploadPath = computed(() => {
  const cwd = selectedRuntime.value?.cwd || "/";
  const raw = activeDraft.value?.uploadRemotePath.trim() ?? "";
  if (!raw) return "";
  return normalizeRemotePath(cwd, raw);
});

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
  } else if (payload.isDir && draft.files.length === 1) {
    draft.uploadRemotePath = normalizeRemotePath(payload.path, draft.files[0].name);
  } else {
    draft.uploadRemotePath = payload.path;
  }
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

function phaseLabel(t: { phase: FileTransferRecord["phase"]; direction?: "upload" | "download" }): string {
  switch (t.phase) {
    case "hashing":
      return "计算本地 SHA256";
    case "transferring":
      return t.direction === "download" ? "流式下载中" : "流式上传中";
    case "verifying":
      return "确认提交中";
    case "done":
      return "已完成";
    case "error":
      return "传输失败";
  }
}

function pickFiles(fileList: FileList | File[]): void {
  const draft = activeDraft.value;
  if (!draft) return;
  const arr = Array.from(fileList).map((f) => markRaw(f));
  if (arr.length === 0) return;
  draft.files = arr;
  draft.uploadError = "";
  const cwd = selectedRuntime.value?.cwd || "/tmp";
  if (arr.length === 1) {
    if (!draft.uploadRemotePath.trim()) {
      draft.uploadRemotePath = normalizeRemotePath(cwd, arr[0].name);
    }
  } else if (!draft.uploadRemotePath.trim()) {
    draft.uploadRemotePath = cwd;
  }
}

function removePickedFile(index: number): void {
  const draft = activeDraft.value;
  if (!draft) return;
  draft.files.splice(index, 1);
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
    draft.uploadError = draft.files.length > 1 ? "请输入远端目标目录" : "请输入远端目标路径";
    return;
  }

  let modeDec: number | undefined;
  try {
    modeDec = parseOctalMode(draft.uploadModeText);
  } catch (err) {
    draft.uploadError = (err as Error).message;
    return;
  }

  const filesToSend = [...draft.files];
  const transportOverride =
    isMqttNode.value || draft.uploadTransport === "auto" ? undefined : draft.uploadTransport;

  uploadingByNode[nodeId] = true;
  try {
    for (let i = 0; i < filesToSend.length; i += 1) {
      if (!nodes.value.some((n) => n.id === nodeId)) break;
      const file = filesToSend[i];
      const targetPath =
        filesToSend.length > 1 ? normalizeRemotePath(targetBase, file.name) : targetBase;
      const rec = await uploadFileToNode(nodeId, file, {
        remotePath: targetPath,
        mode: modeDec,
        overwrite: draft.uploadOverwrite,
        transport: transportOverride,
      });
      if (rec.phase === "error" && filesToSend.length > 1 && i + 1 < filesToSend.length) {
        const msg = (rec.error || "").toLowerCase();
        const disconnected = runtimes[nodeId]?.status === "disconnected";
        if (
          disconnected ||
          msg.includes("cancel") ||
          msg.includes("abort") ||
          msg.includes("disconnected") ||
          msg.includes("节点未连接")
        ) {
          showToast(`队列上传已中止，剩余 ${filesToSend.length - i - 1} 个文件未发送`, "warn");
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
    draft.downloadError = "请输入远端文件路径";
    return;
  }
  const chosenTransport =
    isMqttNode.value || draft.downloadTransport === "auto" ? undefined : draft.downloadTransport;
  await startDownload(node.id, targetPath, chosenTransport);
}

async function handleRetryTransfer(t: FileTransferRecord): Promise<void> {
  const node = selectedNode.value;
  if (!node) return;
  if (t.direction === "upload") {
    const res = await retryFailedUpload(node.id, t.id);
    if (!res) {
      showToast("原文件引用已失效，请重新选择文件上传", "warn");
    }
  } else {
    if (downloadingByNode[node.id]) {
      showToast("当前节点已有下载任务进行中，请等待完成或中止后再试", "warn");
      return;
    }
    await startDownload(node.id, t.remotePath, t.transportPref);
  }
}

function handleClearCompleted(): void {
  if (!selectedNode.value) return;
  clearCompletedTransfers(selectedNode.value.id);
  showToast("已清空已完成的传输记录", "info");
}

function copySha(sha: string): void {
  void copyToClipboard(sha, "SHA-256 已复制到剪贴板");
}

/* =========================================================================
 * Multi-Node Batch File Distribution State
 * ========================================================================= */

const batchFile = ref<File | null>(null);
const batchFileInputEl = ref<HTMLInputElement | null>(null);
const batchDragging = ref(false);
const batchRemotePath = ref("");
const batchModeText = ref("0644");
const batchOverwrite = ref(true);
const batchError = ref("");
const batchUploading = ref(false);

const checkedNodeObjects = computed(() =>
  nodes.value.filter((n) => checkedNodeIds.value.includes(n.id)),
);

function pickBatchFile(file: File): void {
  batchFile.value = markRaw(file);
  batchError.value = "";
  if (!batchRemotePath.value.trim()) {
    batchRemotePath.value = `/tmp/${file.name}`;
  }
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
    nodes.value.filter((n) => runtimes[n.id]?.status === "connected").map((n) => n.id),
  );
}

function selectGroupForBatch(group: string): void {
  setCheckedNodes(nodes.value.filter((n) => (n.group || "") === group).map((n) => n.id));
}

async function handleBatchUpload(): Promise<void> {
  if (batchUploading.value || !batchFile.value || checkedNodeIds.value.length === 0) return;
  batchError.value = "";
  const target = batchRemotePath.value.trim();
  if (!target) {
    batchError.value = "请输入远端目标路径（建议使用绝对路径，如 /tmp/app.bin）";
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
          单节点传输 ({{ selectedNode.name }})
        </button>
        <button
          class="tab-btn"
          :class="{ active: transferMode === 'batch' }"
          @click="transferMode = 'batch'"
        >
          多节点批量分发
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
            <span>流式上传（本地 → 节点）</span>
            <span class="badge">逐段 SHA256 校验 · 支持多文件队列</span>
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
                  {{ formatBytes(activeDraft.files[0].size) }} · 点击或拖拽以更换文件
                </div>
              </template>
              <template v-else-if="activeDraft.files.length > 1">
                <div style="font-weight: 600">
                  已选择 {{ activeDraft.files.length }} 个文件（总计 {{ formatBytes(totalSelectedUploadBytes) }}）
                </div>
                <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                  将按队列依次上传到下方远端目录 · 点击或拖拽可重新选择
                </div>
              </template>
              <template v-else>
                <div style="font-weight: 600">点击选择本地文件（支持多选），或拖拽至此</div>
                <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                  采用 File.slice 分片流式读取，支持大文件低内存上传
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
                {{
                  activeDraft.files.length > 1
                    ? "远端目标目录（各文件名自动拼接到该目录）"
                    : "远端目标路径（相对路径自动基于当前 CWD 拼接）"
                }}
              </label>
              <div class="toolbar-row">
                <input
                  v-model="activeDraft.uploadRemotePath"
                  :list="`recent-paths-${selectedNode.id}`"
                  class="input mono"
                  :placeholder="activeDraft.files.length > 1 ? '/tmp' : '/tmp/firmware.bin'"
                />
                <button class="btn btn-sm" type="button" @click="openPathPicker('dir')">
                  浏览...
                </button>
              </div>
              <div
                v-if="activeDraft.uploadRemotePath.trim() && resolvedUploadPath !== activeDraft.uploadRemotePath.trim()"
                style="font-size: 11px; color: var(--text-muted); margin-top: 3px"
              >
                解析路径：<span class="mono">{{ resolvedUploadPath }}</span>
              </div>
            </div>

            <div class="form-row">
              <div>
                <label class="field-label">八进制权限 (mode)</label>
                <input
                  v-model="activeDraft.uploadModeText"
                  class="input mono"
                  placeholder="0644 或 0755"
                />
              </div>
              <div>
                <label class="field-label">传输通道</label>
                <select v-if="!isMqttNode" v-model="activeDraft.uploadTransport" class="select">
                  <option value="auto">跟随节点自动选择</option>
                  <option value="http">HTTP 分段上传 (/v1/file/upload)</option>
                  <option value="ws">WS 分片流控 (FILE_CHUNK)</option>
                </select>
                <input
                  v-else
                  class="input"
                  value="MQTT 分片流控 (FILE_CHUNK, QoS 1)"
                  readonly
                />
              </div>
            </div>

            <div class="toolbar-row" style="justify-content: space-between">
              <label class="checkbox-label">
                <input v-model="activeDraft.uploadOverwrite" type="checkbox" />
                <span>允许覆盖已存在文件 (overwrite)</span>
              </label>
              <button
                class="btn btn-primary"
                :disabled="uploading || activeDraft.files.length === 0 || !activeDraft.uploadRemotePath.trim()"
                @click="handleUpload"
              >
                {{
                  uploading
                    ? "上传中..."
                    : activeDraft.files.length > 1
                      ? `开始上传 (${activeDraft.files.length} 个文件)`
                      : "开始上传"
                }}
              </button>
            </div>

            <div v-if="activeDraft.uploadError" class="error-banner">{{ activeDraft.uploadError }}</div>
          </div>
        </div>

        <!-- Download Card -->
        <div class="card">
          <div class="card-title">
            <span>流式下载（节点 → 本地）</span>
            <span class="badge">{{ canStreamToDisk ? "直写磁盘 · 支持数十 GB" : "浏览器内存模式 (≤256 MiB)" }}</span>
          </div>

          <div class="form-grid">
            <div>
              <label class="field-label">远端文件路径（相对路径自动基于当前 CWD 拼接）</label>
              <div class="toolbar-row">
                <input
                  v-model="activeDraft.downloadRemotePath"
                  :list="`recent-paths-${selectedNode.id}`"
                  class="input mono"
                  placeholder="/etc/hostname 或 /tmp/archive.tar.gz"
                  @keydown.enter.prevent="handleDownload"
                />
                <button class="btn btn-sm" type="button" @click="openPathPicker('file')">
                  浏览...
                </button>
              </div>
              <div
                v-if="activeDraft.downloadRemotePath.trim() && resolvedDownloadPath !== activeDraft.downloadRemotePath.trim()"
                style="font-size: 11px; color: var(--text-muted); margin-top: 3px"
              >
                解析路径：<span class="mono">{{ resolvedDownloadPath }}</span>
              </div>
            </div>

            <div>
              <label class="field-label">传输通道</label>
              <select v-if="!isMqttNode" v-model="activeDraft.downloadTransport" class="select">
                <option value="auto">跟随节点自动选择</option>
                <option value="http">HTTP 原生流 (GET /v1/file)</option>
                <option value="ws">WS 分片流控 (FILE_CHUNK)</option>
              </select>
              <input
                v-else
                class="input"
                value="MQTT 分片流控 (FILE_CHUNK, QoS 1)"
                readonly
              />
            </div>

            <div style="font-size: 12px; color: var(--text-muted); line-height: 1.55">
              下载过程逐段校验 SHA-256 并检查源文件 <code class="mono">size</code> / <code class="mono">mtime</code> 一致性；
              <template v-if="canStreamToDisk">
                支持通过 File System Access API 边接收边写入本地磁盘（不受 256 MiB 内存上限限制，断线自动按段断点续传）。
              </template>
              <template v-else>
                当前浏览器不支持直写磁盘 API，将使用内存缓冲下载（单文件上限 256 MiB）；大文件建议使用 Chrome/Edge（HTTPS 或 localhost）或改用 opsctl / SDK。
              </template>
            </div>

            <div style="display: flex; justify-content: flex-end">
              <button
                class="btn btn-primary"
                :disabled="downloading || !activeDraft.downloadRemotePath.trim()"
                @click="handleDownload"
              >
                {{ downloading ? "下载中..." : "开始下载" }}
              </button>
            </div>

            <div v-if="activeDraft.downloadError" class="error-banner">{{ activeDraft.downloadError }}</div>
          </div>
        </div>
      </div>

      <!-- Transfer Records -->
      <div class="card">
        <div class="card-title">
          <span>传输任务与逐段校验记录 ({{ selectedRuntime.transfers.length }})</span>
          <button
            v-if="hasCompletedTransfers"
            class="btn btn-sm"
            type="button"
            @click="handleClearCompleted"
          >
            清空已完成
          </button>
        </div>

        <div v-if="selectedRuntime.transfers.length === 0" class="empty-state" style="padding: 24px">
          暂无文件传输任务
        </div>

        <div v-else style="display: flex; flex-direction: column; gap: 10px">
          <div
            v-for="t in selectedRuntime.transfers"
            :key="t.id"
            class="kv-item"
            style="display: flex; flex-direction: column; gap: 7px"
          >
            <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
              <div class="toolbar-row">
                <span
                  class="badge"
                  :class="t.direction === 'upload' ? 'badge-blue' : 'badge-cyan'"
                >
                  {{ t.direction === "upload" ? "上传" : "下载" }}
                </span>
                <strong>{{ t.fileName }}</strong>
                <span class="mono" style="font-size: 12px; color: var(--text-muted)">
                  {{ t.remotePath }}
                </span>
                <span v-if="t.transport" class="badge">{{ t.transport.toUpperCase() }}</span>
              </div>

              <div class="toolbar-row">
                <span
                  class="badge"
                  :class="
                    t.phase === 'done'
                      ? 'badge-green'
                      : t.phase === 'error'
                        ? 'badge-red'
                        : 'badge-amber'
                  "
                >
                  {{ phaseLabel(t) }}
                </span>
                <button
                  v-if="t.phase === 'error' && (t.direction === 'download' || (t.canRetry && hasUploadFileRef(t.id)))"
                  class="btn btn-sm"
                  type="button"
                  :disabled="t.direction === 'download' && downloading"
                  @click="handleRetryTransfer(t)"
                >
                  重试
                </button>
                <button
                  v-if="isTransferActive(t)"
                  class="btn btn-sm btn-danger-soft"
                  @click="abortTransfer(t.id)"
                >
                  中止
                </button>
              </div>
            </div>

            <div class="progress-track">
              <div
                class="progress-fill"
                :class="{ done: t.phase === 'done', error: t.phase === 'error' }"
                :style="{ width: `${progressPercent(t)}%` }"
              />
            </div>

            <div
              class="toolbar-row"
              style="justify-content: space-between; font-size: 12px; color: var(--text-secondary); flex-wrap: wrap"
            >
              <span class="mono">
                {{ progressPercent(t) }}% · {{ formatBytes(t.loaded) }}
                <template v-if="t.total !== undefined"> / {{ formatBytes(t.total) }}</template>
              </span>
              <span class="mono">
                速率: {{ formatSpeed(t.speedBps) }}
                <template v-if="isTransferActive(t) && formatEta(t.loaded, t.total, t.speedBps)">
                  · {{ formatEta(t.loaded, t.total, t.speedBps) }}
                </template>
              </span>
            </div>

            <div v-if="t.error" class="error-banner">{{ t.error }}</div>

            <div
              v-if="t.phase === 'done' && (t.verified || t.savedToDisk || t.localSha256)"
              class="toolbar-row"
              style="justify-content: space-between; flex-wrap: wrap; font-size: 11.5px"
            >
              <div class="toolbar-row" style="flex-wrap: wrap">
                <span v-if="t.verified" class="badge badge-green">逐段 SHA-256 校验通过</span>
                <span v-if="t.savedToDisk" class="badge badge-cyan">已直写本地磁盘</span>
                <span v-if="t.localSha256" class="mono" style="color: var(--text-secondary); word-break: break-all">
                  {{ t.localSha256 }}
                </span>
              </div>
              <button v-if="t.localSha256" class="btn btn-sm" @click="copySha(t.localSha256)">复制 SHA256</button>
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
          <span>批量文件分发目标（{{ checkedNodeObjects.length }} 台已勾选）</span>
          <div class="toolbar-row" style="flex-wrap: wrap">
            <button class="btn btn-sm" @click="selectAllOnlineForBatch">勾选全部在线节点</button>
            <button class="btn btn-sm" @click="setCheckedNodes(nodes.map((n) => n.id))">全选</button>
            <button class="btn btn-sm" @click="setCheckedNodes([])">清空</button>
          </div>
        </div>

        <div v-if="groups.length > 0" class="group-pills" style="margin-bottom: 8px">
          <span style="font-size: 11px; color: var(--text-muted); align-self: center">按分组勾选：</span>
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
            :class="runtimes[n.id]?.status === 'connected' ? 'badge-green' : 'badge-amber'"
          >
            {{ n.name }} ({{ runtimes[n.id]?.status || "disconnected" }})
          </span>
          <span v-if="checkedNodeObjects.length === 0" style="color: var(--text-muted)">
            请在左侧边栏勾选至少 1 台节点，或点击上方 “勾选全部在线节点”。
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
                {{ formatBytes(batchFile.size) }} · 点击或拖拽以更换分发文件
              </div>
            </template>
            <template v-else>
              <div style="font-weight: 600">选择或拖拽要并行分发的文件</div>
              <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
                同时向所有勾选节点流式上传并逐段校验 SHA-256
              </div>
            </template>
          </div>

          <div class="form-row">
            <div>
              <label class="field-label">远端目标路径（建议使用绝对路径）</label>
              <input
                v-model="batchRemotePath"
                class="input mono"
                placeholder="/tmp/config.tar.gz"
              />
            </div>
            <div>
              <label class="field-label">八进制权限 (mode)</label>
              <input
                v-model="batchModeText"
                class="input mono"
                placeholder="0644 或 0755"
              />
            </div>
          </div>

          <div class="toolbar-row" style="justify-content: space-between">
            <label class="checkbox-label">
              <input v-model="batchOverwrite" type="checkbox" />
              <span>允许覆盖已存在文件 (overwrite)</span>
            </label>
            <button
              class="btn btn-primary"
              :disabled="batchUploading || !batchFile || !batchRemotePath.trim() || checkedNodeIds.length === 0"
              @click="handleBatchUpload"
            >
              {{ batchUploading ? "分发中..." : `并行分发 (${checkedNodeIds.length} 台)` }}
            </button>
          </div>

          <div v-if="batchError" class="error-banner">{{ batchError }}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>批量分发记录 ({{ batchTransfers.length }})</span>
        </div>

        <div v-if="batchTransfers.length === 0" class="empty-state" style="padding: 24px">
          暂无批量文件分发记录
        </div>

        <div v-else style="display: flex; flex-direction: column; gap: 12px">
          <div v-for="b in batchTransfers" :key="b.id" class="kv-item" style="display: flex; flex-direction: column; gap: 10px">
            <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
              <div class="toolbar-row" style="flex-wrap: wrap">
                <strong>{{ b.fileName }}</strong>
                <span class="badge">{{ formatBytes(b.fileSize) }}</span>
                <span class="mono" style="font-size: 12px; color: var(--text-muted)">→ {{ b.remotePath }}</span>
                <span class="badge badge-green">成功 {{ batchTransferSummaryMap[b.id].done }}</span>
                <span v-if="batchTransferSummaryMap[b.id].fail > 0" class="badge badge-red">
                  失败 {{ batchTransferSummaryMap[b.id].fail }}
                </span>
                <span v-if="batchTransferSummaryMap[b.id].active > 0" class="badge badge-blue">
                  进行中 {{ batchTransferSummaryMap[b.id].active }}
                </span>
              </div>
              <div class="toolbar-row">
                <button
                  v-if="batchTransferSummaryMap[b.id].active > 0"
                  class="btn btn-sm btn-danger"
                  @click="abortBatchTransfer(b.id)"
                >
                  全部中止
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
                      重试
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
                  SHA-256 校验通过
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
