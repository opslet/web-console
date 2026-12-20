<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import {
  type BatchExecRecord,
  type BatchNodeResult,
  cancelBatchCommand,
  clearBatchHistory,
  runBatchCommand,
  setCheckedNodes,
  useNodeStore,
} from "../stores/nodeStore.ts";
import type { CommandSnippet } from "../stores/snippetStore.ts";
import { copyToClipboard, showToast } from "../stores/uiStore.ts";
import { parseAnsiText, stripAnsi } from "../utils/ansi.ts";
import { triggerBlobDownload } from "../utils/download.ts";
import { formatTime } from "../utils/format.ts";
import SnippetBar from "./SnippetBar.vue";

const emit = defineEmits<{
  jumpSingle: [nodeId: string];
}>();

const { nodes, runtimes, groups, checkedNodeIds, batchRecords } = useNodeStore();

type ResultFilter = "all" | "failed" | "ok";
type BatchViewMode = "list" | "grid";

const MAX_VISIBLE_TARGETS = 6;

const batchScriptMode = ref(false);
const batchInput = ref("");
const batchTimeoutMs = ref(30000);
const batchRunning = ref(false);
const activeBatchId = ref<string | null>(null);
const resultFilter = ref<ResultFilter>("all");
const batchViewMode = ref<BatchViewMode>("list");
const showAllTargets = ref(false);

const batchExpandedOverrides = reactive<Record<string, boolean>>({});
const nodeExpandedOverrides = reactive<Record<string, boolean>>({});

const checkedNodeObjects = computed(() =>
  nodes.value.filter((n) => checkedNodeIds.value.includes(n.id)),
);

const visibleTargetNodes = computed(() =>
  showAllTargets.value
    ? checkedNodeObjects.value
    : checkedNodeObjects.value.slice(0, MAX_VISIBLE_TARGETS),
);

const hiddenTargetCount = computed(() =>
  Math.max(0, checkedNodeObjects.value.length - visibleTargetNodes.value.length),
);

const hasCompletedBatches = computed(() =>
  batchRecords.value.some((b) => !b.results.some((r) => r.status === "running")),
);

function selectAllOnlineForBatch(): void {
  setCheckedNodes(
    nodes.value.filter((n) => runtimes[n.id]?.status === "connected").map((n) => n.id),
  );
}

function selectGroupForBatch(group: string): void {
  setCheckedNodes(nodes.value.filter((n) => (n.group || "") === group).map((n) => n.id));
}

function isResultSuccess(r: BatchNodeResult): boolean {
  return r.status === "exited" && r.exitCode === 0;
}

function isResultFailure(r: BatchNodeResult): boolean {
  return r.status === "error" || (r.status === "exited" && r.exitCode !== 0);
}

function batchSummary(batch: BatchExecRecord): { ok: number; fail: number; running: number } {
  let ok = 0;
  let fail = 0;
  let running = 0;
  for (const r of batch.results) {
    if (r.status === "running") running += 1;
    else if (isResultSuccess(r)) ok += 1;
    else fail += 1;
  }
  return { ok, fail, running };
}

function filterResults(results: BatchNodeResult[]): BatchNodeResult[] {
  if (resultFilter.value === "failed") return results.filter(isResultFailure);
  if (resultFilter.value === "ok") return results.filter(isResultSuccess);
  return results;
}

function computePreview(r: BatchNodeResult): { text: string; lines: number } {
  const raw = r.error
    ? r.error
    : stripAnsi(r.stdout || r.stderr || "");
  if (!raw.trim()) {
    return { text: r.status === "running" ? "(等待输出...)" : "(无输出)", lines: 0 };
  }
  const allLines = raw.replace(/\r\n/g, "\n").split("\n");
  while (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const firstNonEmpty = allLines.find((l) => l.trim().length > 0) ?? allLines[0] ?? "";
  return { text: firstNonEmpty.trim(), lines: allLines.length };
}

const batchViewMap = computed(() => {
  const map: Record<
    string,
    {
      summary: { ok: number; fail: number; running: number };
      filtered: BatchNodeResult[];
      previews: Record<string, { text: string; lines: number }>;
    }
  > = {};
  for (const batch of batchRecords.value) {
    const filtered = filterResults(batch.results);
    const previews: Record<string, { text: string; lines: number }> = {};
    for (const r of filtered) {
      previews[r.nodeId] = computePreview(r);
    }
    map[batch.id] = {
      summary: batchSummary(batch),
      filtered,
      previews,
    };
  }
  return map;
});

function isBatchExpanded(batchId: string, index: number): boolean {
  if (batchId in batchExpandedOverrides) {
    return batchExpandedOverrides[batchId];
  }
  return index === 0;
}

function toggleBatchExpanded(batchId: string, index: number): void {
  batchExpandedOverrides[batchId] = !isBatchExpanded(batchId, index);
}

function nodeKey(batchId: string, nodeId: string): string {
  return `${batchId}:${nodeId}`;
}

function isNodeExpanded(batch: BatchExecRecord, res: BatchNodeResult): boolean {
  const key = nodeKey(batch.id, res.nodeId);
  if (key in nodeExpandedOverrides) {
    return nodeExpandedOverrides[key];
  }
  if (batch.results.length <= 2) return true;
  return isResultFailure(res);
}

function toggleNodeExpanded(batch: BatchExecRecord, res: BatchNodeResult): void {
  const key = nodeKey(batch.id, res.nodeId);
  nodeExpandedOverrides[key] = !isNodeExpanded(batch, res);
}

function areAllNodesExpanded(batch: BatchExecRecord): boolean {
  const list = batchViewMap.value[batch.id]?.filtered ?? [];
  return list.length > 0 && list.every((r) => isNodeExpanded(batch, r));
}

function toggleAllNodesInBatch(batch: BatchExecRecord): void {
  const list = batchViewMap.value[batch.id]?.filtered ?? [];
  const next = !areAllNodesExpanded(batch);
  for (const r of list) {
    nodeExpandedOverrides[nodeKey(batch.id, r.nodeId)] = next;
  }
}

function copyNodeOutput(res: BatchNodeResult): void {
  const parts: string[] = [];
  if (res.stdout) parts.push(stripAnsi(res.stdout));
  if (res.stderr) parts.push(stripAnsi(res.stderr));
  if (res.error) parts.push(res.error);
  void copyToClipboard(parts.join("\n"), `已复制 ${res.nodeName} 输出`);
}

function handleClearHistory(): void {
  const cleared = clearBatchHistory();
  if (cleared === 0) return;
  const liveIds = new Set(batchRecords.value.map((b) => b.id));
  for (const id of Object.keys(batchExpandedOverrides)) {
    if (!liveIds.has(id)) delete batchExpandedOverrides[id];
  }
  for (const key of Object.keys(nodeExpandedOverrides)) {
    const batchId = key.slice(0, key.indexOf(":"));
    if (!liveIds.has(batchId)) delete nodeExpandedOverrides[key];
  }
  showToast(`已清空 ${cleared} 条批量历史`, "info");
}

async function runBatchSource(source: string, isScript: boolean): Promise<void> {
  if (batchRunning.value || !source.trim() || checkedNodeIds.value.length === 0) return;
  batchRunning.value = true;
  const rawTimeout = Number(batchTimeoutMs.value);
  const effTimeout = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 30000;
  const runPromise = runBatchCommand(
    [...checkedNodeIds.value],
    source,
    isScript,
    effTimeout,
  );
  activeBatchId.value = batchRecords.value[0]?.id ?? null;
  try {
    await runPromise;
  } finally {
    batchRunning.value = false;
    activeBatchId.value = null;
  }
}

async function submitBatchExec(): Promise<void> {
  await runBatchSource(batchInput.value, batchScriptMode.value);
}

function handleFillSnippet(s: CommandSnippet): void {
  batchScriptMode.value = s.isScript;
  batchInput.value = s.command;
}

function handleRunSnippet(s: CommandSnippet): void {
  batchScriptMode.value = s.isScript;
  batchInput.value = s.command;
  void runBatchSource(s.command, s.isScript);
}

async function handleCancelBatch(batchId?: string | null): Promise<void> {
  const id = batchId ?? activeBatchId.value;
  if (!id) return;
  await cancelBatchCommand(id);
}

function handleBatchKeydown(ev: KeyboardEvent): void {
  if (batchScriptMode.value) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      void submitBatchExec();
    }
    return;
  }
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    void submitBatchExec();
  }
}

function exportBatchTxt(batch: BatchExecRecord): void {
  const sum = batchSummary(batch);
  const lines: string[] = [
    `# Opslet Batch Exec Report`,
    `Time: ${new Date(batch.startedAt).toISOString()}`,
    `Command: ${batch.command}`,
    `Summary: ok=${sum.ok}, failed=${sum.fail}, running=${sum.running}`,
    "",
  ];
  for (const r of batch.results) {
    lines.push(
      `=== ${r.nodeName} (${r.nodeId}) | status=${r.status}${r.exitCode !== undefined ? ` exit=${r.exitCode}` : ""}${r.durationMs !== undefined ? ` ${r.durationMs}ms` : ""} ===`,
    );
    if (r.stdout) lines.push(stripAnsi(r.stdout).trimEnd());
    if (r.stderr) lines.push(`[stderr]\n${stripAnsi(r.stderr).trimEnd()}`);
    if (r.error) lines.push(`[error] ${r.error}`);
    lines.push("");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
  triggerBlobDownload(blob, `opslet-batch-${batch.id}.txt`);
  showToast("已导出批量执行文本报告", "success");
}

function exportBatchJson(batch: BatchExecRecord): void {
  const payload = {
    id: batch.id,
    startedAt: new Date(batch.startedAt).toISOString(),
    command: batch.command,
    isScript: batch.isScript,
    summary: batchSummary(batch),
    results: batch.results.map((r) => ({
      nodeId: r.nodeId,
      nodeName: r.nodeName,
      status: r.status,
      exitCode: r.exitCode,
      reason: r.reason,
      durationMs: r.durationMs,
      truncated: r.truncated,
      stdout: stripAnsi(r.stdout),
      stderr: stripAnsi(r.stderr),
      error: r.error,
    })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  triggerBlobDownload(blob, `opslet-batch-${batch.id}.json`);
  showToast("已导出批量执行 JSON 报告", "success");
}
</script>

<template>
  <div class="exec-container">
    <div class="card" style="padding: 11px 14px">
      <div class="card-title" style="flex-wrap: wrap; margin-bottom: 7px">
        <span>并行批量下发目标（{{ checkedNodeObjects.length }} 台已勾选）</span>
        <div class="toolbar-row" style="flex-wrap: wrap">
          <button class="btn btn-sm" @click="selectAllOnlineForBatch">勾选全部在线节点</button>
          <button
            class="btn btn-sm"
            @click="setCheckedNodes(nodes.map((n) => n.id))"
          >
            全选
          </button>
          <button class="btn btn-sm" @click="setCheckedNodes([])">清空</button>
        </div>
      </div>

      <div v-if="groups.length > 0" class="group-pills" style="margin-bottom: 6px">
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

      <div style="display: flex; gap: 5px; flex-wrap: wrap; align-items: center; margin-bottom: 8px">
        <span
          v-for="n in visibleTargetNodes"
          :key="n.id"
          class="badge"
          :class="runtimes[n.id]?.status === 'connected' ? 'badge-green' : 'badge-amber'"
          :title="`${n.name} (${runtimes[n.id]?.status || 'disconnected'})`"
        >
          {{ n.name }}
        </span>
        <button
          v-if="hiddenTargetCount > 0"
          class="pill"
          type="button"
          @click="showAllTargets = true"
        >
          + 还有 {{ hiddenTargetCount }} 台
        </button>
        <button
          v-else-if="showAllTargets && checkedNodeObjects.length > MAX_VISIBLE_TARGETS"
          class="pill"
          type="button"
          @click="showAllTargets = false"
        >
          收起
        </button>
        <span v-if="checkedNodeObjects.length === 0" style="color: var(--text-muted)">
          请在左侧边栏勾选至少 1 台节点，或点击上方 “勾选全部在线节点”。
        </span>
      </div>

      <div class="form-grid">
        <div class="toolbar-row" style="justify-content: space-between; flex-wrap: wrap">
          <div class="toolbar-row">
            <button
              class="pill"
              :class="{ active: !batchScriptMode }"
              @click="batchScriptMode = false"
            >
              单行命令 (Enter)
            </button>
            <button
              class="pill"
              :class="{ active: batchScriptMode }"
              @click="batchScriptMode = true"
            >
              多行脚本 (Ctrl+Enter)
            </button>
          </div>
          <div class="toolbar-row">
            <span style="font-size: 12px; color: var(--text-muted)">超时 (ms):</span>
            <input
              v-model.number="batchTimeoutMs"
              class="input mono"
              type="number"
              style="width: 100px"
            />
          </div>
        </div>

        <SnippetBar
          :disabled="batchRunning || checkedNodeIds.length === 0"
          @fill="handleFillSnippet"
          @run="handleRunSnippet"
        />

        <div class="toolbar-row" style="align-items: flex-end">
          <input
            v-if="!batchScriptMode"
            v-model="batchInput"
            class="input mono"
            placeholder="如: uptime && df -h /"
            @keydown="handleBatchKeydown"
          />
          <textarea
            v-else
            v-model="batchInput"
            class="textarea mono"
            rows="3"
            placeholder="批量执行脚本，按 Ctrl+Enter 并行下发..."
            @keydown="handleBatchKeydown"
          />
          <button
            v-if="batchRunning && activeBatchId"
            class="btn btn-danger"
            @click="handleCancelBatch(activeBatchId)"
          >
            停止全部
          </button>
          <button
            class="btn btn-primary"
            :disabled="batchRunning || !batchInput.trim() || checkedNodeIds.length === 0"
            @click="submitBatchExec"
          >
            {{ batchRunning ? "执行中..." : `并行下发 (${checkedNodeIds.length})` }}
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="batchRecords.length > 0"
      class="toolbar-row"
      style="justify-content: space-between; flex-wrap: wrap"
    >
      <div class="toolbar-row">
        <span style="font-size: 12px; color: var(--text-muted)">视图：</span>
        <button
          class="pill"
          :class="{ active: batchViewMode === 'list' }"
          type="button"
          @click="batchViewMode = 'list'"
        >
          紧凑列表
        </button>
        <button
          class="pill"
          :class="{ active: batchViewMode === 'grid' }"
          type="button"
          @click="batchViewMode = 'grid'"
        >
          并排网格
        </button>
      </div>

      <div class="toolbar-row" style="flex-wrap: wrap">
        <span style="font-size: 12px; color: var(--text-muted)">结果筛选：</span>
        <button class="pill" :class="{ active: resultFilter === 'all' }" @click="resultFilter = 'all'">
          全部
        </button>
        <button class="pill" :class="{ active: resultFilter === 'failed' }" @click="resultFilter = 'failed'">
          仅看失败
        </button>
        <button class="pill" :class="{ active: resultFilter === 'ok' }" @click="resultFilter = 'ok'">
          仅看成功
        </button>
        <button
          class="btn btn-sm"
          type="button"
          :disabled="!hasCompletedBatches"
          @click="handleClearHistory"
        >
          清空历史
        </button>
      </div>
    </div>

    <div class="term-feed">
      <div v-if="batchRecords.length === 0" class="card empty-state">
        暂无批量执行记录
      </div>

      <div
        v-for="(batch, batchIdx) in batchRecords"
        :key="batch.id"
        class="card"
        style="padding: 11px 14px"
      >
        <div
          class="card-title"
          :style="{
            marginBottom: isBatchExpanded(batch.id, batchIdx) ? '10px' : '0',
            flexWrap: 'wrap',
          }"
        >
          <div class="toolbar-row" style="flex-wrap: wrap; min-width: 0; flex: 1">
            <button
              class="btn btn-sm btn-icon"
              type="button"
              :title="isBatchExpanded(batch.id, batchIdx) ? '折叠此批次' : '展开此批次'"
              @click="toggleBatchExpanded(batch.id, batchIdx)"
            >
              {{ isBatchExpanded(batch.id, batchIdx) ? "▾" : "▸" }}
            </button>
            <span class="mono" style="font-size: 13px; overflow: hidden; text-overflow: ellipsis">
              $ {{ batch.command }}
            </span>
            <span class="badge badge-green">成功 {{ batchViewMap[batch.id].summary.ok }}</span>
            <span v-if="batchViewMap[batch.id].summary.fail > 0" class="badge badge-red">
              失败 {{ batchViewMap[batch.id].summary.fail }}
            </span>
            <span v-if="batchViewMap[batch.id].summary.running > 0" class="badge badge-blue">
              运行中 {{ batchViewMap[batch.id].summary.running }}
            </span>
          </div>
          <div class="toolbar-row" style="flex-wrap: wrap">
            <button
              v-if="
                batchViewMode === 'list' &&
                isBatchExpanded(batch.id, batchIdx) &&
                batchViewMap[batch.id].filtered.length > 0
              "
              class="btn btn-sm"
              type="button"
              @click="toggleAllNodesInBatch(batch)"
            >
              {{ areAllNodesExpanded(batch) ? "全部收起" : "全部展开" }}
            </button>
            <button class="btn btn-sm" type="button" @click="exportBatchTxt(batch)">
              导出 TXT
            </button>
            <button class="btn btn-sm" type="button" @click="exportBatchJson(batch)">
              导出 JSON
            </button>
            <button
              v-if="batchViewMap[batch.id].summary.running > 0"
              class="btn btn-sm btn-danger"
              @click="handleCancelBatch(batch.id)"
            >
              停止全部
            </button>
            <span style="font-size: 11px; color: var(--text-muted)">{{ formatTime(batch.startedAt) }}</span>
          </div>
        </div>

        <template v-if="isBatchExpanded(batch.id, batchIdx)">
          <div
            v-if="batchViewMap[batch.id].filtered.length === 0"
            style="font-size: 12px; color: var(--text-muted); padding: 8px 0"
          >
            当前筛选条件下无匹配节点结果
          </div>

          <!-- Compact List View -->
          <div v-else-if="batchViewMode === 'list'" class="batch-list">
            <div v-for="res in batchViewMap[batch.id].filtered" :key="res.nodeId" class="term-entry">
              <div
                class="batch-row-head"
                :class="{ expanded: isNodeExpanded(batch, res) }"
                @click="toggleNodeExpanded(batch, res)"
              >
                <div class="toolbar-row" style="flex-shrink: 0">
                  <span style="font-size: 11px; color: #94a3b8; width: 12px; text-align: center">
                    {{ isNodeExpanded(batch, res) ? "▾" : "▸" }}
                  </span>
                  <button
                    type="button"
                    style="background: none; border: none; padding: 0; font-weight: 700; color: var(--term-stdout)"
                    title="切换到该单节点终端"
                    @click.stop="emit('jumpSingle', res.nodeId)"
                  >
                    {{ res.nodeName }} ↗
                  </button>
                  <span
                    class="badge"
                    :class="
                      res.status === 'running'
                        ? 'badge-blue'
                        : res.status === 'exited' && res.exitCode === 0
                          ? 'badge-green'
                          : 'badge-red'
                    "
                  >
                    {{
                      res.status === "running"
                        ? "运行中"
                        : res.status === "error"
                          ? "错误"
                          : `exit ${res.exitCode}`
                    }}
                  </span>
                  <span v-if="res.truncated" class="badge badge-amber">已截断</span>
                </div>

                <span v-if="!isNodeExpanded(batch, res)" class="batch-preview">
                  {{ batchViewMap[batch.id].previews[res.nodeId]?.text }}
                </span>

                <div class="toolbar-row" style="flex-shrink: 0">
                  <span
                    v-if="!isNodeExpanded(batch, res) && (batchViewMap[batch.id].previews[res.nodeId]?.lines ?? 0) > 1"
                    style="font-size: 11px; color: var(--text-muted)"
                  >
                    {{ batchViewMap[batch.id].previews[res.nodeId]?.lines }} 行
                  </span>
                  <span v-if="res.durationMs !== undefined" style="font-size: 11px; color: var(--text-muted)">
                    {{ res.durationMs }} ms
                  </span>
                  <button
                    class="btn btn-sm"
                    type="button"
                    title="复制该节点输出"
                    @click.stop="copyNodeOutput(res)"
                  >
                    复制
                  </button>
                </div>
              </div>

              <pre
                v-if="isNodeExpanded(batch, res)"
                class="term-output nowrap"
                style="max-height: 280px"
              ><span v-if="res.stdout" v-memo="[res.stdout]" class="seg-stdout"><template v-for="(run, idx) in parseAnsiText(res.stdout)" :key="idx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="res.stderr" v-memo="[res.stderr]" class="seg-stderr"><template v-for="(run, idx) in parseAnsiText(res.stderr)" :key="idx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="res.error" class="seg-stderr">{{ res.error }}</span><span v-if="!res.stdout && !res.stderr && !res.error" style="color: var(--text-muted)">{{ res.status === "running" ? "(等待输出...)" : "(无输出)" }}</span></pre>
            </div>
          </div>

          <!-- Side-by-side Grid View -->
          <div v-else style="display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 10px">
            <div v-for="res in batchViewMap[batch.id].filtered" :key="res.nodeId" class="term-entry">
              <div class="term-entry-head">
                <button
                  type="button"
                  style="background: none; border: none; padding: 0; font-weight: 700; color: var(--term-stdout)"
                  title="切换到该单节点终端"
                  @click="emit('jumpSingle', res.nodeId)"
                >
                  {{ res.nodeName }} ↗
                </button>
                <div class="toolbar-row">
                  <span
                    class="badge"
                    :class="
                      res.status === 'running'
                        ? 'badge-blue'
                        : res.status === 'exited' && res.exitCode === 0
                          ? 'badge-green'
                          : 'badge-red'
                    "
                  >
                    {{
                      res.status === "running"
                        ? "运行中"
                        : res.status === "error"
                          ? "错误"
                          : `exit ${res.exitCode}`
                    }}
                  </span>
                  <span v-if="res.truncated" class="badge badge-amber">已截断</span>
                  <span v-if="res.durationMs !== undefined" style="font-size: 11px; color: var(--text-muted)">
                    {{ res.durationMs }} ms
                  </span>
                  <button
                    class="btn btn-sm"
                    type="button"
                    title="复制该节点输出"
                    @click="copyNodeOutput(res)"
                  >
                    复制
                  </button>
                </div>
              </div>
              <pre class="term-output nowrap" style="max-height: 220px"><span v-if="res.stdout" v-memo="[res.stdout]" class="seg-stdout"><template v-for="(run, idx) in parseAnsiText(res.stdout)" :key="idx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="res.stderr" v-memo="[res.stderr]" class="seg-stderr"><template v-for="(run, idx) in parseAnsiText(res.stderr)" :key="idx"><span v-if="run.classes.length > 0" :class="run.classes">{{ run.text }}</span><template v-else>{{ run.text }}</template></template></span><span v-if="res.error" class="seg-stderr">{{ res.error }}</span><span v-if="!res.stdout && !res.stderr && !res.error" style="color: var(--text-muted)">{{ res.status === "running" ? "(等待输出...)" : "(无输出)" }}</span></pre>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
