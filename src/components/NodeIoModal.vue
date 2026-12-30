<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import {
  exportNodesJson,
  type ImportDuplicateItem,
  importNodesJson,
  previewImportNodesJson,
} from "../stores/nodeStore.ts";
import { useSnippetStore } from "../stores/snippetStore.ts";
import {
  copyToClipboard,
  pushEscapeHandler,
  requestConfirm,
  showToast,
} from "../stores/uiStore.ts";
import { triggerBlobDownload } from "../utils/download.ts";

const { t } = useI18n();

const props = defineProps<{
  open: boolean;
  initialTab?: "export" | "import";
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
const confirming = ref(false);
const ioFeedback = ref("");
const ioError = ref("");

const exportedPreview = computed(() =>
  exportNodesJson(includeTokens.value, includeSnippets.value && snippets.value.length > 0),
);

let removeEscape: (() => void) | null = null;
let readSeq = 0;
let activeReader: FileReader | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

function cancelActiveRead(): void {
  readSeq += 1;
  if (activeReader) {
    const reader = activeReader;
    activeReader = null;
    if (reader.readyState === FileReader.LOADING) {
      reader.abort();
    }
  }
}

watch(
  () => [props.open, props.initialTab] as const,
  ([isOpen]) => {
    detachEscape();
    cancelActiveRead();
    includeTokens.value = false;
    importText.value = "";
    importMode.value = "merge";
    ioFeedback.value = "";
    ioError.value = "";
    if (isOpen) {
      removeEscape = pushEscapeHandler(close);
      ioTab.value = props.initialTab ?? "export";
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  detachEscape();
  cancelActiveRead();
});

function close(): void {
  cancelActiveRead();
  includeTokens.value = false;
  importText.value = "";
  importMode.value = "merge";
  emit("close");
}

function selectTab(tab: "export" | "import"): void {
  if (ioTab.value === tab) return;
  cancelActiveRead();
  ioTab.value = tab;
  ioError.value = "";
  ioFeedback.value = "";
}

async function copyExportJson(): Promise<void> {
  const ok = await copyToClipboard(exportedPreview.value, t("nodeIo.copiedToast"));
  if (ok) {
    ioFeedback.value = t("common.copied");
    ioError.value = "";
  } else {
    ioError.value = t("nodeIo.copyFailed");
  }
}

function downloadExportJson(): void {
  const blob = new Blob([exportedPreview.value], { type: "application/json" });
  triggerBlobDownload(blob, "opslet-nodes.json");
  ioFeedback.value = t("nodeIo.exportedToast");
  showToast(t("nodeIo.exportedToast"), "success");
}

function setReadFileError(err: unknown): void {
  const e = err as { message?: unknown; name?: unknown } | null | undefined;
  const detail =
    (typeof e?.message === "string" && e.message) ||
    (typeof e?.name === "string" && e.name) ||
    "";
  ioFeedback.value = "";
  ioError.value = detail
    ? t("nodeIo.readFileFailedDetail", { msg: detail })
    : t("nodeIo.readFileFailed");
}

function handleImportFile(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  cancelActiveRead();
  ioError.value = "";
  ioFeedback.value = "";
  const seq = readSeq;
  const reader = new FileReader();
  activeReader = reader;
  reader.onload = () => {
    if (activeReader === reader) activeReader = null;
    if (seq !== readSeq || !props.open || ioTab.value !== "import") return;
    importText.value = typeof reader.result === "string" ? reader.result : "";
  };
  reader.onerror = () => {
    if (activeReader === reader) activeReader = null;
    if (seq !== readSeq || !props.open || ioTab.value !== "import") return;
    setReadFileError(reader.error);
  };
  reader.onabort = () => {
    if (activeReader === reader) activeReader = null;
  };
  try {
    reader.readAsText(file);
  } catch (err) {
    if (activeReader === reader) activeReader = null;
    if (seq === readSeq && props.open && ioTab.value === "import") {
      setReadFileError(err);
    }
  } finally {
    input.value = "";
  }
}

function formatDuplicateConfirmMessage(
  duplicates: ImportDuplicateItem[],
  mode: "merge" | "replace",
): string {
  const MAX_LIST = 5;
  const lines = [
    t("nodeIo.dupConfirmIntro", { count: duplicates.length }),
    "",
    ...duplicates.slice(0, MAX_LIST).map((d) =>
      d.reason === "existing"
        ? t("nodeIo.dupReasonExisting", {
            index: d.index,
            name: d.name,
            conflict: d.conflictName,
          })
        : t("nodeIo.dupReasonInternal", {
            index: d.index,
            name: d.name,
            conflict: d.conflictName,
          }),
    ),
  ];
  if (duplicates.length > MAX_LIST) {
    lines.push(t("nodeIo.dupConfirmMore", { count: duplicates.length - MAX_LIST }));
  }
  lines.push(
    "",
    mode === "replace" ? t("nodeIo.dupConfirmHintReplace") : t("nodeIo.dupConfirmHintMerge"),
  );
  return lines.join("\n");
}

async function submitImport(): Promise<void> {
  if (confirming.value) return;
  ioError.value = "";
  ioFeedback.value = "";
  const rawText = importText.value;
  const mode = importMode.value;
  try {
    const preview = previewImportNodesJson(rawText, mode);
    if (preview.duplicates.length > 0) {
      confirming.value = true;
      let accepted = false;
      try {
        accepted = await requestConfirm({
          title: t("nodeIo.dupConfirmTitle"),
          message: formatDuplicateConfirmMessage(preview.duplicates, mode),
          confirmLabel: t("nodeIo.dupConfirmAction"),
        });
      } finally {
        confirming.value = false;
      }
      if (!accepted || !props.open) return;
    }
    const res = importNodesJson(rawText, mode);
    if (res.skipped > 0) {
      ioFeedback.value =
        res.snippetsImported > 0
          ? t("nodeIo.importResultWithSkippedAndSnippets", {
              added: res.added,
              updated: res.updated,
              skipped: res.skipped,
              snippets: res.snippetsImported,
            })
          : t("nodeIo.importResultWithSkipped", {
              added: res.added,
              updated: res.updated,
              skipped: res.skipped,
            });
    } else {
      ioFeedback.value =
        res.snippetsImported > 0
          ? t("nodeIo.importResultWithSnippets", {
              added: res.added,
              updated: res.updated,
              snippets: res.snippetsImported,
            })
          : t("nodeIo.importResult", { added: res.added, updated: res.updated });
    }
    showToast(ioFeedback.value, "success");
  } catch (err) {
    ioError.value = (err as Error).message;
  }
}
</script>

<template>
  <div v-if="open" class="modal-backdrop">
    <div class="modal-box" style="max-width: 560px">
      <div class="card-title" style="margin: 0">
        <span>{{ t("nodeIo.title") }}</span>
        <button class="btn btn-sm btn-icon" type="button" @click="close">×</button>
      </div>

      <div class="toolbar-row">
        <button
          class="tab-btn"
          :class="{ active: ioTab === 'export' }"
          @click="selectTab('export')"
        >
          {{ t("nodeIo.tabExport") }}
        </button>
        <button
          class="tab-btn"
          :class="{ active: ioTab === 'import' }"
          @click="selectTab('import')"
        >
          {{ t("nodeIo.tabImport") }}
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
          <span>{{ t("nodeIo.includeTokens") }}</span>
        </label>
        <label v-if="snippets.length > 0" class="checkbox-label">
          <input v-model="includeSnippets" type="checkbox" />
          <span>{{ t("nodeIo.includeSnippets", { count: snippets.length }) }}</span>
        </label>
        <textarea
          class="textarea mono"
          rows="10"
          readonly
          :value="exportedPreview"
        />
        <div class="modal-actions">
          <button class="btn" type="button" @click="copyExportJson">{{ t("nodeIo.copyJson") }}</button>
          <button class="btn btn-primary" type="button" @click="downloadExportJson">{{ t("nodeIo.downloadJson") }}</button>
        </div>
      </template>

      <template v-else>
        <div class="warn-banner">
          {{ t("nodeIo.importWarn") }}
        </div>
        <div class="toolbar-row">
          <input type="file" accept=".json,application/json" @change="handleImportFile" />
        </div>
        <textarea
          v-model="importText"
          class="textarea mono"
          rows="9"
          :placeholder="t('nodeIo.importPlaceholder')"
        />
        <div class="toolbar-row" style="gap: 14px">
          <label class="checkbox-label">
            <input v-model="importMode" type="radio" value="merge" />
            <span>{{ t("nodeIo.modeMerge") }}</span>
          </label>
          <label class="checkbox-label">
            <input v-model="importMode" type="radio" value="replace" />
            <span>{{ t("nodeIo.modeReplace") }}</span>
          </label>
        </div>
        <div class="modal-actions">
          <button class="btn" type="button" @click="close">{{ t("common.close") }}</button>
          <button
            class="btn btn-primary"
            type="button"
            :disabled="!importText.trim() || confirming"
            @click="submitImport"
          >
            {{ t("nodeIo.submitImport") }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
