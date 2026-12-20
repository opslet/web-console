<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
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
import type { CommandSnippet } from "../stores/snippetStore.ts";
import { copyToClipboard, showToast } from "../stores/uiStore.ts";
import { parseAnsiText, stripAnsi } from "../utils/ansi.ts";
import { triggerBlobDownload } from "../utils/download.ts";
import { formatTime } from "../utils/format.ts";
import BatchExecPanel from "./BatchExecPanel.vue";
import SnippetBar from "./SnippetBar.vue";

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

function isNearBottom(el: HTMLElement, threshold = 64): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function scrollFeedToBottom(): void {
  void nextTick(() => {
    if (feedEl.value) {
      feedEl.value.scrollTop = feedEl.value.scrollHeight;
    }
  });
}

watch(
  () => selectedRuntime.value?.execRecords.length,
  () => scrollFeedToBottom(),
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
    if (!el || isNearBottom(el)) {
      scrollFeedToBottom();
    }
  },
  { flush: "pre" },
);

// Lightweight cleanup of stdinDrafts for the active node's finished tasks
watch(
  () => {
    const recs = selectedRuntime.value?.execRecords;
    if (!recs || recs.length === 0) return "";
    let active = "";
    for (const r of recs) {
      if (r.status === "running" && r.stdinOpen) {
        active += `${r.id},`;
      }
    }
    return active;
  },
  (activeList) => {
    const recs = selectedRuntime.value?.execRecords;
    if (!recs) return;
    for (const r of recs) {
      if (r.id in stdinDrafts && !activeList.includes(`${r.id},`)) {
        delete stdinDrafts[r.id];
      }
    }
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
  for (const rt of Object.values(runtimes)) {
    for (const r of rt.execRecords) {
      liveIds.add(r.id);
    }
  }
  for (const id of Object.keys(expandedRecords)) {
    if (!liveIds.has(id)) delete expandedRecords[id];
  }
  for (const id of Object.keys(collapsedRecords)) {
    if (!liveIds.has(id)) delete collapsedRecords[id];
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
  showToast("已清空已完成历史记录", "info");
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
  scriptMode.value = s.isScript;
  cmdInput.value = s.command;
}

function handleRunSnippet(s: CommandSnippet): void {
  void runSource(s.command, s.isScript);
}

function fillFromHistory(cmd: string): void {
  scriptMode.value = cmd.includes("\n");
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
  const text = stdinDrafts[rec.id] ?? "";
  try {
    const payload = closeEof && !text ? "" : text.endsWith("\n") ? text : `${text}\n`;
    await sendExecStdin(rec.id, payload, closeEof);
    if (closeEof) {
      delete stdinDrafts[rec.id];
      rec.stdinOpen = false;
    } else {
      stdinDrafts[rec.id] = "";
    }
  } catch (err) {
    appendSegment(rec, "stderr", `\n[stdin 发送失败] ${(err as Error).message}`);
  }
}

async function handleKill(rec: ExecHistoryRecord): Promise<void> {
  try {
    await killExecTask(rec.id);
  } catch (err) {
    appendSegment(rec, "stderr", `\n[强杀失败] ${(err as Error).message}`);
  }
}

function handleCopyCommand(rec: ExecHistoryRecord): void {
  void copyToClipboard(rec.command, "命令已复制");
}

function handleCopyOutput(rec: ExecHistoryRecord): void {
  const raw = getFullExecLog(rec.id);
  void copyToClipboard(stripAnsi(raw), "输出文本已复制");
}

function handleRerun(rec: ExecHistoryRecord): void {
  void runSource(rec.command, rec.isScript);
}

function downloadLogLabel(rec: ExecHistoryRecord, inBanner: boolean): string {
  if (rec.fullLogEvicted) {
    return inBanner ? "下载可见日志（完整缓存已淘汰）" : "下载可见日志";
  }
  if (rec.fullLogTruncated) {
    return inBanner ? "下载缓存日志（前 16 MiB）" : "下载缓存日志 (16 MiB)";
  }
  return inBanner ? "下载完整日志文本" : "下载日志";
}

function downloadLogTitle(rec: ExecHistoryRecord): string {
  if (rec.fullLogEvicted) {
    return "全局完整日志缓存超出 64 MiB，该记录的完整缓存已被淘汰，仅可下载当前窗口保留的尾部日志";
  }
  if (rec.fullLogTruncated) {
    return "该记录完整日志缓存已达单条 16 MiB 上限，下载内容仅包含前 16 MiB";
  }
  return "下载完整日志文本";
}

function downloadFullLog(rec: ExecHistoryRecord): void {
  const content = stripAnsi(getFullExecLog(rec.id));
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  triggerBlobDownload(blob, `opslet-exec-${rec.taskId || rec.id}.log`);
  showToast("已开始下载日志", "success");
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
          单节点模拟会话 ({{ selectedNode.name }})
        </button>
        <button
          class="tab-btn"
          :class="{ active: viewMode === 'batch' }"
          @click="viewMode = 'batch'"
        >
          多节点批量命令
          <span class="badge badge-blue">{{ checkedNodeIds.length }}</span>
        </button>
      </div>

      <div v-if="viewMode === 'single'" class="toolbar-row">
        <button class="btn btn-sm" @click="showEnvEditor = !showEnvEditor">
          环境变量 ({{ selectedRuntime.envVars.length }})
        </button>
        <button
          class="btn btn-sm"
          :disabled="selectedRuntime.execRecords.length === 0"
          title="清空已完成记录 (Ctrl+L)"
          @click="handleClearHistory"
        >
          清空历史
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
          title="当前模拟会话工作目录，可手动修改或通过 cd 自动更新"
          @input="selectedRuntime.cwdInitialized = true"
        />
        <label class="checkbox-label" title="包装 POSIX EXIT trap 自动捕获每次命令后的真实 pwd">
          <input v-model="selectedRuntime.autoTrackPwd" type="checkbox" />
          <span>自动跟踪 cd 目录</span>
        </label>
      </div>

      <!-- Collapsible Env Editor -->
      <div v-if="showEnvEditor" class="card" style="padding: 10px 12px">
        <div class="card-title" style="font-size: 13px; margin-bottom: 8px">
          <span>会话环境变量（亦可在命令行输入 <code class="mono">export KEY=VAL</code> / <code class="mono">unset KEY</code>）</span>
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
              删除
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
            <button class="btn btn-sm btn-primary" @click="addEnvRow">添加</button>
          </div>
        </div>
      </div>

      <!-- Output Stream Feed -->
      <div ref="feedEl" class="term-feed">
        <div
          v-if="selectedRuntime.execRecords.length === 0"
          class="card empty-state"
          style="padding: 32px 16px"
        >
          <div>在下方输入命令回车执行，支持连续 <code class="mono">cd</code>、环境变量持久化、ANSI 彩色渲染、<code class="mono">stdin</code> 交互与进程树强杀（<code class="mono">Ctrl+L</code> 清屏）。</div>
        </div>

        <div v-for="rec in selectedRuntime.execRecords" :key="rec.id" class="term-entry">
          <div class="term-entry-head">
            <div style="display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1">
              <button
                class="btn btn-sm btn-icon"
                type="button"
                :title="collapsedRecords[rec.id] ? '展开输出' : '折叠输出'"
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
                    ? "运行中"
                    : rec.status === "error"
                      ? "异常"
                      : `exit ${rec.exitCode ?? "?"}`
                }}
              </span>
              <span v-if="rec.reason && rec.reason !== 'ok' && rec.reason !== 'local'" class="badge badge-amber">
                {{ rec.reason }}
              </span>
              <span v-if="rec.durationMs !== undefined" style="font-size: 11px; color: var(--text-muted)">
                {{ rec.durationMs }} ms
              </span>
              <button class="btn btn-sm" type="button" title="复制命令" @click="handleCopyCommand(rec)">
                复制命令
              </button>
              <button
                v-if="rec.status !== 'running'"
                class="btn btn-sm"
                type="button"
                title="重新执行该命令"
                @click="handleRerun(rec)"
              >
                重跑
              </button>
              <button
                v-if="rec.status === 'running'"
                class="btn btn-sm btn-danger"
                type="button"
                @click="handleKill(rec)"
              >
                强杀进程树 (Kill)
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
                输出已超过 512 KB（总计 {{ (rec.totalBytes / 1024).toFixed(1) }} KB），界面仅保留尾部窗口{{
                  rec.fullLogEvicted
                    ? "（完整日志缓存因超出 64 MiB 全局上限已被淘汰）"
                    : rec.fullLogTruncated
                      ? "（完整日志缓存已达 16 MiB 单条上限）"
                      : ""
                }}。
              </span>
              <button
                class="btn btn-sm"
                :title="downloadLogTitle(rec)"
                @click="downloadFullLog(rec)"
              >
                {{ downloadLogLabel(rec, true) }}
              </button>
            </div>

            <pre class="term-output" :class="{ expanded: expandedRecords[rec.id] }"><span v-for="seg in rec.segments" :key="seg.id" v-memo="[seg.text, seg.stream]" :class="'seg-' + seg.stream"><template v-for="(run, rIdx) in parseAnsiText(seg.text)" :key="rIdx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="rec.segments.length === 0 && rec.status === 'running'" style="color: var(--text-muted)">(等待输出...)</span><span v-else-if="rec.segments.length === 0" style="color: var(--text-muted)">(无输出)</span></pre>

            <div v-if="rec.status === 'running' && rec.stdinOpen" class="stdin-bar">
              <input
                v-model="stdinDrafts[rec.id]"
                class="input mono"
                placeholder="向正在运行的进程发送 Stdin 内容（回车或点击发送）..."
                @keydown.enter.prevent="handleSendStdin(rec, false)"
              />
              <button class="btn btn-sm btn-primary" @click="handleSendStdin(rec, false)">
                发送 Stdin
              </button>
              <button class="btn btn-sm" @click="handleSendStdin(rec, true)">
                发送 EOF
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
                  {{ expandedRecords[rec.id] ? "限高显示" : "展开全高" }}
                </button>
                <button class="btn btn-sm" type="button" @click="handleCopyOutput(rec)">
                  复制输出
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
              单行命令 (Enter)
            </button>
            <button
              class="pill"
              :class="{ active: scriptMode }"
              @click="scriptMode = true"
            >
              多行脚本 (Ctrl+Enter)
            </button>
            <button
              class="pill"
              :class="{ active: showHistoryPanel }"
              type="button"
              @click="showHistoryPanel = !showHistoryPanel"
            >
              历史 ({{ nodeCmdHistory.length }})
            </button>
            <label class="checkbox-label" style="margin-left: 4px">
              <input v-model="keepStdinOpen" type="checkbox" />
              <span>保持 Stdin 打开</span>
            </label>
          </div>

          <div class="toolbar-row">
            <span style="font-size: 12px; color: var(--text-muted)">超时 (ms):</span>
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
            placeholder="过滤当前节点历史命令..."
          />
          <div v-if="filteredHistory.length === 0" style="font-size: 12px; color: var(--text-muted)">
            暂无匹配的历史命令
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
              <span style="color: var(--accent); font-size: 11px; flex-shrink: 0">填入</span>
            </button>
          </div>
        </div>

        <div class="toolbar-row" style="align-items: flex-end">
          <input
            v-if="!scriptMode"
            v-model="cmdInput"
            class="input mono"
            placeholder="输入命令，例如: uname -a / cd /tmp / export FOO=bar ..."
            @keydown="handleSingleKeydown"
          />
          <textarea
            v-else
            v-model="cmdInput"
            class="textarea mono"
            rows="4"
            placeholder="输入多行 Shell 脚本，按 Ctrl+Enter 执行..."
            @keydown="handleSingleKeydown"
          />
          <button
            class="btn btn-primary"
            :disabled="!cmdInput.trim()"
            @click="submitSingleExec"
          >
            执行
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
