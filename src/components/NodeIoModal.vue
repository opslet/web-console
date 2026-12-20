<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { exportNodesJson, importNodesJson } from "../stores/nodeStore.ts";
import { useSnippetStore } from "../stores/snippetStore.ts";
import { copyToClipboard, pushEscapeHandler, showToast } from "../stores/uiStore.ts";
import { triggerBlobDownload } from "../utils/download.ts";

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { snippets } = useSnippetStore();
const ioTab = ref<"export" | "import">("export");
const includeTokens = ref(false);
const includeSnippets = ref(true);
const importText = ref("");
const importMode = ref<"merge" | "replace">("merge");
const ioFeedback = ref("");
const ioError = ref("");

const exportedPreview = computed(() =>
  exportNodesJson(includeTokens.value, includeSnippets.value && snippets.value.length > 0),
);

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    detachEscape();
    includeTokens.value = false;
    importText.value = "";
    if (isOpen) {
      removeEscape = pushEscapeHandler(close);
      ioFeedback.value = "";
      ioError.value = "";
    }
  },
);

onBeforeUnmount(detachEscape);

function close(): void {
  includeTokens.value = false;
  importText.value = "";
  emit("close");
}

async function copyExportJson(): Promise<void> {
  const ok = await copyToClipboard(exportedPreview.value, "节点配置 JSON 已复制到剪贴板");
  if (ok) {
    ioFeedback.value = "已复制到剪贴板";
    ioError.value = "";
  } else {
    ioError.value = "浏览器禁止剪贴板写入，请手动复制或点击下载";
  }
}

function downloadExportJson(): void {
  const blob = new Blob([exportedPreview.value], { type: "application/json" });
  triggerBlobDownload(blob, "opslet-nodes.json");
  ioFeedback.value = "已导出 opslet-nodes.json";
  showToast("已导出 opslet-nodes.json", "success");
}

function handleImportFile(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    importText.value = typeof reader.result === "string" ? reader.result : "";
  };
  reader.readAsText(file);
  input.value = "";
}

function submitImport(): void {
  ioError.value = "";
  ioFeedback.value = "";
  try {
    const res = importNodesJson(importText.value, importMode.value);
    const snippetSuffix =
      res.snippetsImported > 0 ? `，导入 ${res.snippetsImported} 条快捷指令` : "";
    ioFeedback.value = `导入成功：新增 ${res.added} 个，更新 ${res.updated} 个节点${snippetSuffix}`;
    showToast(ioFeedback.value, "success");
  } catch (err) {
    ioError.value = (err as Error).message;
  }
}
</script>

<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal-box" style="max-width: 560px">
      <div class="card-title" style="margin: 0">
        <span>节点配置 JSON 导入 / 导出</span>
        <button class="btn btn-sm btn-icon" type="button" @click="close">×</button>
      </div>

      <div class="toolbar-row">
        <button
          class="tab-btn"
          :class="{ active: ioTab === 'export' }"
          @click="ioTab = 'export'"
        >
          导出配置
        </button>
        <button
          class="tab-btn"
          :class="{ active: ioTab === 'import' }"
          @click="ioTab = 'import'"
        >
          导入配置
        </button>
      </div>

      <div v-if="ioError" class="error-banner">{{ ioError }}</div>
      <div
        v-if="ioFeedback"
        class="badge badge-green"
        style="padding: 6px 10px; font-size: 12px"
      >
        {{ ioFeedback }}
      </div>

      <template v-if="ioTab === 'export'">
        <label class="checkbox-label">
          <input v-model="includeTokens" type="checkbox" />
          <span>导出时包含预共享 Token / MQTT 密码（注意妥善保管文件）</span>
        </label>
        <label v-if="snippets.length > 0" class="checkbox-label">
          <input v-model="includeSnippets" type="checkbox" />
          <span>一并导出快捷指令模板（{{ snippets.length }} 条）</span>
        </label>
        <textarea
          class="textarea mono"
          rows="10"
          readonly
          :value="exportedPreview"
        />
        <div class="modal-actions">
          <button class="btn" type="button" @click="copyExportJson">复制 JSON</button>
          <button class="btn btn-primary" type="button" @click="downloadExportJson">下载 .json 文件</button>
        </div>
      </template>

      <template v-else>
        <div class="warn-banner">
          安全提示：导入节点的 Token 与 MQTT 密码默认仅保存在当前会话内存中（不写入 localStorage）；如需保留，请在导入后编辑节点调整凭证策略。
        </div>
        <div class="toolbar-row">
          <input type="file" accept=".json,application/json" @change="handleImportFile" />
        </div>
        <textarea
          v-model="importText"
          class="textarea mono"
          rows="9"
          placeholder="粘贴 opslet-nodes.json 内容或通过上方选择文件..."
        />
        <div class="toolbar-row" style="gap: 14px">
          <label class="checkbox-label">
            <input v-model="importMode" type="radio" value="merge" />
            <span>合并到现有节点</span>
          </label>
          <label class="checkbox-label">
            <input v-model="importMode" type="radio" value="replace" />
            <span>覆盖现有节点</span>
          </label>
        </div>
        <div class="modal-actions">
          <button class="btn" type="button" @click="close">关闭</button>
          <button class="btn btn-primary" type="button" :disabled="!importText.trim()" @click="submitImport">
            执行导入
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
