<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, onActivated, reactive, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import {
  appendSegment,
  clearExecHistory,
  type ExecHistoryRecord,
  getFullExecLog,
  getNodeCommandHistory,
  killExecTask,
  pushNodeCommandHistory,
  runSessionCommand,
  selectNode,
  sendExecStdin,
  setNodeEnv,
  unsetNodeEnv,
  useNodeStore,
} from "../stores/nodeStore.ts";
import {
  type CommandSnippet,
  hasLineBreak,
  resolveSnippetIsScript,
} from "../stores/snippetStore.ts";
import { copyToClipboard, showToast, useUiStore } from "../stores/uiStore.ts";
import { parseAnsiText, stripAnsi } from "../utils/ansi.ts";
import { triggerBlobDownload } from "../utils/download.ts";
import { formatTime } from "../utils/format.ts";
import BatchExecPanel from "./BatchExecPanel.vue";
import SnippetBar from "./SnippetBar.vue";

const { t } = useI18n();
const { guideOpen } = useUiStore();
const {
  nodes,
  runtimes,
  selectedNode,
  selectedRuntime,
  checkedNodeIds,
} = useNodeStore();

const viewMode = ref<"single" | "batch">("single");
const scriptMode = ref(false);
const cmdInput = ref("");
const timeoutMs = ref(60000);
const keepStdinOpen = ref(false);
const showEnvEditor = ref(false);
const showHistoryPanel = ref(false);
const historySearch = ref("");
const newEnvKey = ref("");
const newEnvVal = ref("");

const historyIdx = ref(-1);
const stdinDrafts = reactive<Record<string, string>>({});
const sendingStdin = reactive<Record<string, boolean>>({});
const expandedRecords = reactive<Record<string, boolean>>({});
const collapsedRecords = reactive<Record<string, boolean>>({});
const feedEl = ref<HTMLElement | null>(null);

const nodeCmdHistory = computed(() =>
  selectedNode.value ? getNodeCommandHistory(selectedNode.value.id) : [],
);

const filteredHistory = computed(() => {
  const q = historySearch.value.trim().toLowerCase();
  const rev = [...nodeCmdHistory.value].reverse();
  if (!q) return rev.slice(0, 40);
  return rev.filter((c) => c.toLowerCase().includes(q)).slice(0, 40);
});

watch(
  () => selectedNode.value?.id,
  () => {
    historyIdx.value = -1;
    showHistoryPanel.value = false;
    historySearch.value = "";
  },
);

let pendingScrollToBottom = false;
let lastNearBottom = true;

function isElementVisible(el: HTMLElement): boolean {
  return el.clientHeight > 0 || el.scrollHeight > 0;
}

function isNearBottom(el: HTMLElement, threshold = 64): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function handleFeedScroll(): void {
  const el = feedEl.value;
  if (!el || !isElementVisible(el)) return;
  lastNearBottom = isNearBottom(el);
}

function scrollFeedToBottom(): void {
  void nextTick(() => {
    const el = feedEl.value;
    if (!el || !isElementVisible(el)) {
      pendingScrollToBottom = true;
      return;
    }
    pendingScrollToBottom = false;
    el.scrollTop = el.scrollHeight;
    lastNearBottom = true;
  });
}

function flushPendingScroll(): void {
  if (pendingScrollToBottom || lastNearBottom) {
    pendingScrollToBottom = false;
    scrollFeedToBottom();
  }
}

watch(
  () => selectedRuntime.value?.execRecords.length,
  () => {
    lastNearBottom = true;
    scrollFeedToBottom();
  },
);

watch(
  () => {
    const recs = selectedRuntime.value?.execRecords;
    if (!recs || recs.length === 0) return "";
    const last = recs[recs.length - 1];
    return `${last.id}:${last.totalBytes}:${last.status}`;
  },
  (val) => {
    if (!val) return;
    const el = feedEl.value;
    if (!el || !isElementVisible(el)) {
      if (lastNearBottom) {
        pendingScrollToBottom = true;
      }
      return;
    }
    lastNearBottom = isNearBottom(el);
    if (lastNearBottom) {
      scrollFeedToBottom();
    }
  },
  { flush: "pre" },
);

watch(
  guideOpen,
  (open) => {
    if (!open) {
      flushPendingScroll();
    }
  },
  { flush: "post" },
);

watch(
  viewMode,
  (mode) => {
    if (mode === "single") {
      flushPendingScroll();
    }
  },
  { flush: "post" },
);

onActivated(() => {
  flushPendingScroll();
});

function collectActiveStdinIds(): Set<string> {
  const activeStdinIds = new Set<string>();
  for (const rt of Object.values(runtimes)) {
    for (const r of rt.execRecords) {
      if (r.status === "running" && r.stdinOpen) {
        activeStdinIds.add(r.id);
      }
    }
  }
  return activeStdinIds;
}

function isLiveExecRecord(recordId: string): boolean {
  for (const rt of Object.values(runtimes)) {
    if (rt.execRecords.some((r) => r.id === recordId)) {
      return true;
    }
  }
  return false;
}

function isActiveStdinRecord(rec: ExecHistoryRecord): boolean {
  if (rec.status !== "running" || !rec.stdinOpen) return false;
  for (const rt of Object.values(runtimes)) {
    const found = rt.execRecords.find((r) => r.id === rec.id);
    if (found) {
      return found.status === "running" && found.stdinOpen;
    }
  }
  return false;
}

function pruneStdinDrafts(): void {
  const draftIds = Object.keys(stdinDrafts);
  if (draftIds.length === 0) return;
  const activeStdinIds = collectActiveStdinIds();
  for (const id of draftIds) {
    if (!activeStdinIds.has(id)) {
      delete stdinDrafts[id];
    }
  }
}

// Clean up stdinDrafts across all runtimes whenever a task stops accepting stdin or disappears
watch(
  () => {
    const draftIds = Object.keys(stdinDrafts);
    if (draftIds.length === 0) return "";
    const draftSet = new Set(draftIds);
    let active = "";
    for (const rt of Object.values(runtimes)) {
      for (const r of rt.execRecords) {
        if (r.status === "running" && r.stdinOpen && draftSet.has(r.id)) {
          active += `${r.id},`;
        }
      }
    }
    return `${draftIds.length}:${active}`;
  },
  () => {
    pruneStdinDrafts();
  },
);

async function runSource(source: string, isScript: boolean): Promise<void> {
  if (!selectedNode.value || !source.trim()) return;
  pushNodeCommandHistory(selectedNode.value.id, source);
  historyIdx.value = -1;

  await runSessionCommand(selectedNode.value.id, {
    source,
    isScript,
    timeoutMs: Math.max(0, Number(timeoutMs.value) || 0),
    stdinOpen: keepStdinOpen.value,
  });
  scrollFeedToBottom();
}

async function submitSingleExec(): Promise<void> {
  const source = cmdInput.value;
  if (!source.trim()) return;
  cmdInput.value = "";
  await runSource(source, scriptMode.value);
}

function pruneRecordUiMaps(): void {
  const liveIds = new Set<string>();
  const activeStdinIds = new Set<string>();
  for (const rt of Object.values(runtimes)) {
    for (const r of rt.execRecords) {
      liveIds.add(r.id);
      if (r.status === "running" && r.stdinOpen) {
        activeStdinIds.add(r.id);
      }
    }
  }
  for (const id of Object.keys(expandedRecords)) {
    if (!liveIds.has(id)) delete expandedRecords[id];
  }
  for (const id of Object.keys(collapsedRecords)) {
    if (!liveIds.has(id)) delete collapsedRecords[id];
  }
  for (const id of Object.keys(stdinDrafts)) {
    if (!activeStdinIds.has(id)) delete stdinDrafts[id];
  }
}

watch(
  () => nodes.value.length,
  () => pruneRecordUiMaps(),
);

function handleClearHistory(): void {
  if (!selectedNode.value) return;
  clearExecHistory(selectedNode.value.id);
  pruneRecordUiMaps();
  showToast(t("exec.clearedHistoryToast"), "info");
}

function handleSingleKeydown(ev: KeyboardEvent): void {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "l") {
    ev.preventDefault();
    handleClearHistory();
    return;
  }

  if (scriptMode.value) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      void submitSingleExec();
    }
    return;
  }

  const hist = nodeCmdHistory.value;
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    void submitSingleExec();
  } else if (ev.key === "ArrowUp") {
    if (hist.length === 0) return;
    ev.preventDefault();
    if (historyIdx.value === -1) {
      historyIdx.value = hist.length - 1;
    } else if (historyIdx.value > 0) {
      historyIdx.value -= 1;
    }
    cmdInput.value = hist[historyIdx.value];
  } else if (ev.key === "ArrowDown") {
    if (historyIdx.value === -1) return;
    ev.preventDefault();
    if (historyIdx.value + 1 < hist.length) {
      historyIdx.value += 1;
      cmdInput.value = hist[historyIdx.value];
    } else {
      historyIdx.value = -1;
      cmdInput.value = "";
    }
  }
}

function handleFillSnippet(s: CommandSnippet): void {
  scriptMode.value = resolveSnippetIsScript(s.command, s.isScript);
  cmdInput.value = s.command;
}

function handleRunSnippet(s: CommandSnippet): void {
  void runSource(s.command, resolveSnippetIsScript(s.command, s.isScript));
}

function fillFromHistory(cmd: string): void {
  scriptMode.value = hasLineBreak(cmd);
  cmdInput.value = cmd;
  showHistoryPanel.value = false;
}

function addEnvRow(): void {
  if (!selectedNode.value) return;
  const k = newEnvKey.value.trim();
  if (!k) return;
  setNodeEnv(selectedNode.value.id, k, newEnvVal.value);
  newEnvKey.value = "";
  newEnvVal.value = "";
}

async function handleSendStdin(rec: ExecHistoryRecord, closeEof: boolean): Promise<void> {
  if (sendingStdin[rec.id] || !isActiveStdinRecord(rec)) return;
  const text = stdinDrafts[rec.id] ?? "";
  const payload = closeEof && !text ? "" : text.endsWith("\n") ? text : `${text}\n`;
  sendingStdin[rec.id] = true;
  delete stdinDrafts[rec.id];
  try {
    await sendExecStdin(rec.id, payload, closeEof);
    if (closeEof) {
      delete stdinDrafts[rec.id];
      rec.stdinOpen = false;
    }
  } catch (err) {
    if (text && !stdinDrafts[rec.id] && isActiveStdinRecord(rec)) {
      stdinDrafts[rec.id] = text;
    }
    if (isLiveExecRecord(rec.id)) {
      appendSegment(rec, "stderr", `\n${t("exec.stdinFailed", { msg: (err as Error).message })}`);
    }
  } finally {
    delete sendingStdin[rec.id];
  }
}

async function handleKill(rec: ExecHistoryRecord): Promise<void> {
  try {
    await killExecTask(rec.id);
  } catch (err) {
    appendSegment(rec, "stderr", `\n${t("exec.killFailed", { msg: (err as Error).message })}`);
  }
}

function handleCopyCommand(rec: ExecHistoryRecord): void {
  void copyToClipboard(rec.command, t("exec.copiedCmdToast"));
}

function handleCopyOutput(rec: ExecHistoryRecord): void {
  const raw = getFullExecLog(rec.id);
  void copyToClipboard(stripAnsi(raw), t("exec.copiedOutputToast"));
}

function handleRerun(rec: ExecHistoryRecord): void {
  void runSource(rec.command, rec.isScript);
}

function downloadLogLabel(rec: ExecHistoryRecord, inBanner: boolean): string {
  if (rec.fullLogEvicted) {
    return t("exec.dlLogVisible");
  }
  if (rec.fullLogTruncated) {
    return t("exec.dlLogCapped");
  }
  return inBanner ? t("exec.dlLogFull") : t("exec.dlLog");
}

function downloadLogTitle(rec: ExecHistoryRecord): string {
  if (rec.fullLogEvicted) {
    return t("exec.dlLogTitleEvicted");
  }
  if (rec.fullLogTruncated) {
    return t("exec.dlLogTitleCapped");
  }
  return t("exec.dlLogTitleFull");
}

function downloadFullLog(rec: ExecHistoryRecord): void {
  const content = stripAnsi(getFullExecLog(rec.id));
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  triggerBlobDownload(blob, `opslet-exec-${rec.taskId || rec.id}.log`);
  showToast(t("exec.dlLogToast"), "success");
}

function exitBadgeClass(rec: ExecHistoryRecord): string {
  if (rec.status === "running") return "badge-blue";
  if (rec.status === "error") return "badge-red";
  if (rec.exitCode === 0 && (rec.reason === "ok" || rec.reason === "local" || !rec.reason)) {
    return "badge-green";
  }
  return "badge-red";
}

function handleJumpSingle(nodeId: string): void {
  selectNode(nodeId);
  viewMode.value = "single";
}
</script>

<template>
  <div v-if="selectedNode && selectedRuntime" class="exec-container">
    <!-- Mode Switch Bar -->
    <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
      <div class="toolbar-row">
        <button
          class="tab-btn"
          :class="{ active: viewMode === 'single' }"
          @click="viewMode = 'single'"
        >
          {{ t("exec.singleTab", { name: selectedNode.name }) }}
        </button>
        <button
          class="tab-btn"
          :class="{ active: viewMode === 'batch' }"
          @click="viewMode = 'batch'"
        >
          {{ t("exec.batchTab") }}
          <span class="badge badge-blue">{{ checkedNodeIds.length }}</span>
        </button>
      </div>

      <div v-if="viewMode === 'single'" class="toolbar-row">
        <button class="btn btn-sm" @click="showEnvEditor = !showEnvEditor">
          {{ t("exec.envVars", { count: selectedRuntime.envVars.length }) }}
        </button>
        <button
          class="btn btn-sm"
          :disabled="selectedRuntime.execRecords.length === 0"
          :title="t('exec.clearHistoryTitle')"
          @click="handleClearHistory"
        >
          {{ t("exec.clearHistory") }}
        </button>
      </div>
    </div>

    <!-- SINGLE NODE SESSION MODE -->
    <template v-if="viewMode === 'single'">
      <div class="session-bar">
        <span style="color: var(--text-muted); font-size: 12px; font-weight: 600">CWD</span>
        <input
          v-model="selectedRuntime.cwd"
          class="input mono cwd-input"
          placeholder="/tmp"
          :title="t('exec.cwdTitle')"
          @input="selectedRuntime.cwdInitialized = true"
        />
        <label class="checkbox-label" :title="t('exec.autoTrackPwdTitle')">
          <input v-model="selectedRuntime.autoTrackPwd" type="checkbox" />
          <span>{{ t("exec.autoTrackPwd") }}</span>
        </label>
      </div>

      <!-- Collapsible Env Editor -->
      <div v-if="showEnvEditor" class="card" style="padding: 10px 12px">
        <div class="card-title" style="font-size: 13px; margin-bottom: 8px">
          <span>
            {{ t("exec.envHintBefore") }}<code class="mono">export KEY=VAL</code>{{ t("exec.envHintMid") }}<code class="mono">unset KEY</code>{{ t("exec.envHintAfter") }}
          </span>
        </div>
        <div style="display: flex; flex-direction: column; gap: 6px">
          <div
            v-for="item in selectedRuntime.envVars"
            :key="item.key"
            class="toolbar-row"
          >
            <input :value="item.key" class="input mono" style="max-width: 180px" readonly />
            <input
              :value="item.value"
              class="input mono"
              @input="setNodeEnv(selectedNode.id, item.key, ($event.target as HTMLInputElement).value)"
            />
            <button
              class="btn btn-sm btn-danger-soft"
              @click="unsetNodeEnv(selectedNode.id, item.key)"
            >
              {{ t("common.delete") }}
            </button>
          </div>
          <div class="toolbar-row">
            <input
              v-model="newEnvKey"
              class="input mono"
              style="max-width: 180px"
              placeholder="KEY"
            />
            <input
              v-model="newEnvVal"
              class="input mono"
              placeholder="VALUE"
              @keydown.enter.prevent="addEnvRow"
            />
            <button class="btn btn-sm btn-primary" @click="addEnvRow">{{ t("common.add") }}</button>
          </div>
        </div>
      </div>

      <!-- Output Stream Feed -->
      <div ref="feedEl" class="term-feed" @scroll.passive="handleFeedScroll">
        <div
          v-if="selectedRuntime.execRecords.length === 0"
          class="card empty-state"
          style="padding: 32px 16px"
        >
          <div>
            {{ t("exec.emptyHintBefore") }}<code class="mono">cd</code>{{ t("exec.emptyHintMid") }}<code class="mono">stdin</code>{{ t("exec.emptyHintAfter") }}<code class="mono">Ctrl+L</code>{{ t("exec.emptyHintEnd") }}
          </div>
        </div>

        <div v-for="rec in selectedRuntime.execRecords" :key="rec.id" class="term-entry">
          <div class="term-entry-head">
            <div style="display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1">
              <button
                class="btn btn-sm btn-icon"
                type="button"
                :title="collapsedRecords[rec.id] ? t('exec.expandOutput') : t('exec.collapseOutput')"
                @click="collapsedRecords[rec.id] = !collapsedRecords[rec.id]"
              >
                {{ collapsedRecords[rec.id] ? "▸" : "▾" }}
              </button>
              <span class="badge">{{ rec.cwd }}</span>
              <span class="term-cmd">{{ rec.command }}</span>
            </div>
            <div class="toolbar-row">
              <span style="font-size: 11px; color: var(--text-muted)">{{ formatTime(rec.startedAt) }}</span>
              <span class="badge" :class="exitBadgeClass(rec)">
                {{
                  rec.status === "running"
                    ? t("common.running")
                    : rec.status === "error"
                      ? t("common.error")
                      : `exit ${rec.exitCode ?? "?"}`
                }}
              </span>
              <span v-if="rec.reason && rec.reason !== 'ok' && rec.reason !== 'local'" class="badge badge-amber">
                {{ rec.reason }}
              </span>
              <span v-if="rec.durationMs !== undefined" style="font-size: 11px; color: var(--text-muted)">
                {{ rec.durationMs }} ms
              </span>
              <button class="btn btn-sm" type="button" :title="t('exec.copyCmd')" @click="handleCopyCommand(rec)">
                {{ t("exec.copyCmd") }}
              </button>
              <button
                v-if="rec.status !== 'running'"
                class="btn btn-sm"
                type="button"
                :title="t('exec.rerunTitle')"
                @click="handleRerun(rec)"
              >
                {{ t("exec.rerun") }}
              </button>
              <button
                v-if="rec.status === 'running'"
                class="btn btn-sm btn-danger"
                type="button"
                :title="t('exec.killTitle')"
                @click="handleKill(rec)"
              >
                {{ t("exec.kill") }}
              </button>
            </div>
          </div>

          <template v-if="!collapsedRecords[rec.id]">
            <div
              v-if="rec.truncated"
              style="
                padding: 5px 11px;
                background: rgba(245, 158, 11, 0.14);
                color: #fbbf24;
                font-size: 12px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
              "
            >
              <span>
                {{ t("exec.truncatedNotice", { kb: (rec.totalBytes / 1024).toFixed(1) }) }}{{
                  rec.fullLogEvicted
                    ? t("exec.truncatedEvicted")
                    : rec.fullLogTruncated
                      ? t("exec.truncatedCapped")
                      : ""
                }}
              </span>
              <button
                class="btn btn-sm"
                :title="downloadLogTitle(rec)"
                @click="downloadFullLog(rec)"
              >
                {{ downloadLogLabel(rec, true) }}
              </button>
            </div>

            <pre class="term-output" :class="{ expanded: expandedRecords[rec.id] }"><span v-for="seg in rec.segments" :key="seg.id" v-memo="[seg.text, seg.stream]" :class="'seg-' + seg.stream"><template v-for="(run, rIdx) in parseAnsiText(seg.text)" :key="rIdx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="rec.segments.length === 0 && rec.status === 'running'" style="color: var(--text-muted)">{{ t("exec.waitingOutput") }}</span><span v-else-if="rec.segments.length === 0" style="color: var(--text-muted)">{{ t("exec.noOutput") }}</span></pre>

            <div v-if="rec.status === 'running' && rec.stdinOpen" class="stdin-bar">
              <input
                v-model="stdinDrafts[rec.id]"
                class="input mono"
                :placeholder="t('exec.stdinPlaceholder')"
                @keydown.enter.prevent="handleSendStdin(rec, false)"
              />
              <button
                class="btn btn-sm btn-primary"
                type="button"
                :disabled="Boolean(sendingStdin[rec.id])"
                @click="handleSendStdin(rec, false)"
              >
                {{ t("exec.sendStdin") }}
              </button>
              <button
                class="btn btn-sm"
                type="button"
                :disabled="Boolean(sendingStdin[rec.id])"
                @click="handleSendStdin(rec, true)"
              >
                {{ t("exec.sendEof") }}
              </button>
            </div>

            <div v-else-if="rec.totalBytes > 0" class="term-footer">
              <span style="font-size: 11px; color: var(--text-muted)">
                task: {{ rec.taskId || "local" }} · {{ (rec.totalBytes / 1024).toFixed(2) }} KB
              </span>
              <div class="toolbar-row">
                <button
                  class="btn btn-sm"
                  type="button"
                  @click="expandedRecords[rec.id] = !expandedRecords[rec.id]"
                >
                  {{ expandedRecords[rec.id] ? t("exec.limitHeight") : t("exec.fullHeight") }}
                </button>
                <button class="btn btn-sm" type="button" @click="handleCopyOutput(rec)">
                  {{ t("exec.copyOutput") }}
                </button>
                <button
                  class="btn btn-sm"
                  type="button"
                  :title="downloadLogTitle(rec)"
                  @click="downloadFullLog(rec)"
                >
                  {{ downloadLogLabel(rec, false) }}
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- Command Composer -->
      <div class="composer">
        <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
          <div class="toolbar-row" style="flex-wrap: wrap">
            <button
              class="pill"
              :class="{ active: !scriptMode }"
              @click="scriptMode = false"
            >
              {{ t("exec.singleLine") }}
            </button>
            <button
              class="pill"
              :class="{ active: scriptMode }"
              @click="scriptMode = true"
            >
              {{ t("exec.multiLine") }}
            </button>
            <button
              class="pill"
              :class="{ active: showHistoryPanel }"
              type="button"
              @click="showHistoryPanel = !showHistoryPanel"
            >
              {{ t("exec.history", { count: nodeCmdHistory.length }) }}
            </button>
            <label class="checkbox-label" style="margin-left: 4px">
              <input v-model="keepStdinOpen" type="checkbox" />
              <span>{{ t("exec.keepStdinOpen") }}</span>
            </label>
          </div>

          <div class="toolbar-row">
            <span style="font-size: 12px; color: var(--text-muted)">{{ t("exec.timeoutMs") }}</span>
            <input
              v-model.number="timeoutMs"
              class="input mono"
              type="number"
              min="0"
              step="1000"
              style="width: 100px"
            />
          </div>
        </div>

        <SnippetBar @fill="handleFillSnippet" @run="handleRunSnippet" />

        <div v-if="showHistoryPanel" class="history-panel">
          <input
            v-model="historySearch"
            class="input mono"
            :placeholder="t('exec.historyFilterPlaceholder')"
          />
          <div v-if="filteredHistory.length === 0" style="font-size: 12px; color: var(--text-muted)">
            {{ t("exec.noHistory") }}
          </div>
          <div v-else class="history-list">
            <button
              v-for="(cmd, idx) in filteredHistory"
              :key="idx"
              class="history-item mono"
              type="button"
              @click="fillFromHistory(cmd)"
            >
              <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ cmd }}</span>
              <span style="color: var(--accent); font-size: 11px; flex-shrink: 0">{{ t("exec.fill") }}</span>
            </button>
          </div>
        </div>

        <div class="toolbar-row" style="align-items: flex-end">
          <input
            v-if="!scriptMode"
            v-model="cmdInput"
            class="input mono"
            :placeholder="t('exec.cmdPlaceholder')"
            @keydown="handleSingleKeydown"
          />
          <textarea
            v-else
            v-model="cmdInput"
            class="textarea mono"
            rows="4"
            :placeholder="t('exec.scriptPlaceholder')"
            @keydown="handleSingleKeydown"
          />
          <button
            class="btn btn-primary"
            :disabled="!cmdInput.trim()"
            @click="submitSingleExec"
          >
            {{ t("exec.run") }}
          </button>
        </div>
      </div>
    </template>

    <!-- MULTI-NODE BATCH MODE -->
    <KeepAlive>
      <BatchExecPanel v-if="viewMode === 'batch'" @jump-single="handleJumpSingle" />
    </KeepAlive>
  </div>
</template>
