// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { reactive } from "vue";
import {
  normalizeRemotePath,
  parseLocalEnvCommand,
  PwdStreamFilter,
  type RemoteExecHandle,
  wrapScriptWithPwdTrap,
} from "../client/nodeConnection.ts";
import { t } from "../i18n/index.ts";
import { connectNode } from "./nodeConn.ts";
import {
  addFullLogBytes,
  batchControls,
  batchRecords,
  commandHistoryMap,
  connections,
  deleteFullLog,
  ensureRuntime,
  evictFullLogsIfNeeded,
  execHandles,
  fullLogs,
  generateId,
  getNodeRuntime,
  getOwn,
  isValidNodeId,
  isWindowsOs,
  nodes,
  persistCommandHistory,
  runtimes,
} from "./nodeState.ts";
import {
  type BatchExecRecord,
  type BatchNodeResult,
  type ExecHistoryRecord,
  MAX_BATCH_OUTPUT_BYTES,
  MAX_BATCH_RECORDS,
  MAX_CMD_HISTORY_PER_NODE,
  MAX_DISPLAY_BYTES,
  MAX_EXEC_RECORDS_PER_NODE,
  MAX_FULL_LOG_BYTES,
  MAX_SEGMENT_BYTES,
  type RemoteDirEntry,
  type RemoteDirListing,
} from "./nodeTypes.ts";

let nextSegmentId = 1;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function dropLeadingUtf8Bytes(text: string, minBytes: number): { rest: string; droppedBytes: number } {
  let idx = 0;
  let dropped = 0;
  const len = text.length;
  while (idx < len && dropped < minBytes) {
    const cp = text.codePointAt(idx)!;
    dropped += codePointUtf8Bytes(cp);
    idx += cp > 0xffff ? 2 : 1;
  }
  return { rest: text.slice(idx), droppedBytes: dropped };
}

function takePrefixUtf8Bytes(text: string, maxBytes: number): { prefix: string; takenBytes: number } {
  if (maxBytes <= 0) return { prefix: "", takenBytes: 0 };
  let idx = 0;
  let taken = 0;
  const len = text.length;
  while (idx < len) {
    const cp = text.codePointAt(idx)!;
    const b = codePointUtf8Bytes(cp);
    if (taken + b > maxBytes) break;
    taken += b;
    idx += cp > 0xffff ? 2 : 1;
  }
  return { prefix: text.slice(0, idx), takenBytes: taken };
}

export function getNodeCommandHistory(nodeId: string): string[] {
  return getOwn(commandHistoryMap, nodeId) ?? [];
}

export function pushNodeCommandHistory(nodeId: string, source: string): void {
  if (!isValidNodeId(nodeId) || !source.trim()) return;
  let list = getOwn(commandHistoryMap, nodeId);
  if (!list) {
    list = [];
    commandHistoryMap[nodeId] = list;
  }
  if (list[list.length - 1] !== source) {
    list.push(source);
    if (list.length > MAX_CMD_HISTORY_PER_NODE) {
      list.splice(0, list.length - MAX_CMD_HISTORY_PER_NODE);
    }
    persistCommandHistory();
  }
}

export function appendSegment(
  record: ExecHistoryRecord,
  stream: "stdout" | "stderr" | "system",
  text: string,
): void {
  if (!text) return;
  const byteLen = utf8ByteLength(text);

  // Store untruncated copy in non-reactive fullLogs map (up to per-record & global safety caps)
  let full = fullLogs.get(record.id);
  if (!full) {
    full = { chunks: [], bytes: 0 };
    fullLogs.set(record.id, full);
  }
  if (!record.fullLogTruncated && full.bytes < MAX_FULL_LOG_BYTES) {
    const budget = MAX_FULL_LOG_BYTES - full.bytes;
    if (byteLen <= budget) {
      full.chunks.push(text);
      full.bytes += byteLen;
      addFullLogBytes(byteLen);
    } else {
      const { prefix, takenBytes } = takePrefixUtf8Bytes(text, budget);
      if (takenBytes > 0) {
        full.chunks.push(prefix);
        full.bytes += takenBytes;
        addFullLogBytes(takenBytes);
      }
      record.fullLogTruncated = true;
    }
    evictFullLogsIfNeeded(record.id);
  } else {
    record.fullLogTruncated = true;
  }

  record.totalBytes += byteLen;

  const segs = record.segments;
  if (segs.length > 0 && segs[segs.length - 1].stream === stream) {
    const last = segs[segs.length - 1];
    const prevBytes = last.bytes ?? utf8ByteLength(last.text);
    if (prevBytes + byteLen <= MAX_SEGMENT_BYTES) {
      last.text += text;
      last.bytes = prevBytes + byteLen;
    } else {
      segs.push({ id: nextSegmentId++, stream, text, bytes: byteLen });
    }
  } else {
    segs.push({ id: nextSegmentId++, stream, text, bytes: byteLen });
  }
  record.displayBytes += byteLen;

  // Enforce 512KB UTF-8 byte sliding tail window in reactive DOM segments (surrogate-pair safe)
  if (record.displayBytes > MAX_DISPLAY_BYTES) {
    record.truncated = true;
    let excess = record.displayBytes - MAX_DISPLAY_BYTES;
    while (excess > 0 && segs.length > 0) {
      const first = segs[0];
      const firstBytes = first.bytes ?? utf8ByteLength(first.text);
      if (firstBytes <= excess) {
        segs.shift();
        record.displayBytes = Math.max(0, record.displayBytes - firstBytes);
        excess -= firstBytes;
      } else {
        const { rest, droppedBytes } = dropLeadingUtf8Bytes(first.text, excess);
        first.text = rest;
        first.bytes = Math.max(0, firstBytes - droppedBytes);
        record.displayBytes = Math.max(0, record.displayBytes - droppedBytes);
        excess = 0;
      }
    }
  }
}

export function getFullExecLog(recordId: string): string {
  const full = fullLogs.get(recordId);
  if (full) {
    return full.chunks.join("");
  }
  for (const rt of Object.values(runtimes)) {
    const rec = rt.execRecords.find((r) => r.id === recordId);
    if (rec) {
      return rec.segments.map((s) => s.text).join("");
    }
  }
  return "";
}

export function setNodeEnv(id: string, key: string, value: string): void {
  const rt = ensureRuntime(id);
  const existing = rt.envVars.find((e) => e.key === key);
  if (existing) {
    existing.value = value;
  } else {
    rt.envVars.push({ key, value });
  }
}

export function unsetNodeEnv(id: string, key: string): void {
  const rt = ensureRuntime(id);
  rt.envVars = rt.envVars.filter((e) => e.key !== key);
}

export async function runSessionCommand(
  nodeId: string,
  input: {
    source: string;
    isScript: boolean;
    timeoutMs?: number;
    stdinOpen?: boolean;
  },
): Promise<ExecHistoryRecord> {
  if (!nodes.value.some((n) => n.id === nodeId)) {
    const now = Date.now();
    return reactive({
      id: generateId("exec"),
      command: input.source,
      isScript: input.isScript,
      cwd: "/",
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: "error",
      reason: "error",
      stdinOpen: false,
      segments: [],
      displayBytes: 0,
      totalBytes: 0,
      truncated: false,
    });
  }
  const rt = ensureRuntime(nodeId);
  const isCurrentRuntime = () => getNodeRuntime(nodeId) === rt;
  const trimmed = input.source.trim();
  const record: ExecHistoryRecord = reactive({
    id: generateId("exec"),
    command: input.source,
    isScript: input.isScript,
    cwd: rt.cwd,
    startedAt: Date.now(),
    status: "running",
    stdinOpen: Boolean(input.stdinOpen),
    segments: [],
    displayBytes: 0,
    totalBytes: 0,
    truncated: false,
  });
  rt.execRecords.push(record);
  if (rt.execRecords.length > MAX_EXEC_RECORDS_PER_NODE) {
    const evictIdx = rt.execRecords.findIndex((r) => r.status !== "running");
    if (evictIdx !== -1) {
      const [evicted] = rt.execRecords.splice(evictIdx, 1);
      deleteFullLog(evicted.id);
    }
  }

  // Local export/unset shortcut in single-line mode
  if (!input.isScript) {
    const localEnv = parseLocalEnvCommand(trimmed);
    if (localEnv) {
      if (localEnv.kind === "export") {
        for (const p of localEnv.pairs) {
          setNodeEnv(nodeId, p.key, p.value);
        }
        appendSegment(
          record,
          "system",
          t("execLog.envUpdated", { pairs: localEnv.pairs.map((p) => `${p.key}=${p.value}`).join(", ") }),
        );
      } else {
        for (const k of localEnv.keys) {
          unsetNodeEnv(nodeId, k);
        }
        appendSegment(record, "system", t("execLog.envUnset", { keys: localEnv.keys.join(", ") }));
      }
      record.status = "exited";
      record.exitCode = 0;
      record.reason = "local";
      record.finishedAt = Date.now();
      record.durationMs = record.finishedAt - record.startedAt;
      rt.lastExitCode = 0;
      return record;
    }
  }

  let conn = connections.get(nodeId);
  if (!conn || conn.status !== "connected") {
    try {
      await connectNode(nodeId);
      conn = connections.get(nodeId);
      if (!isCurrentRuntime()) {
        return record;
      }
      record.cwd = rt.cwd;
    } catch (err) {
      if (!isCurrentRuntime()) {
        return record;
      }
      record.status = "error";
      record.reason = "connect_error";
      record.finishedAt = Date.now();
      record.durationMs = record.finishedAt - record.startedAt;
      appendSegment(record, "stderr", t("execLog.connectFailed", { msg: (err as Error).message }));
      return record;
    }
  }
  if (!conn) {
    record.status = "error";
    record.reason = "error";
    record.finishedAt = Date.now();
    record.durationMs = record.finishedAt - record.startedAt;
    record.stdinOpen = false;
    appendSegment(record, "stderr", t("err.nodeNotConnected"));
    return record;
  }

  const envMap: Record<string, string> = {};
  for (const item of rt.envVars) {
    if (item.key.trim()) {
      envMap[item.key.trim()] = item.value;
    }
  }

  // Coalesce high-frequency stdout/stderr chunks (50ms window) to reduce Vue reactive/DOM churn
  const pendingChunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  const discardPending = () => {
    pendingChunks.length = 0;
    clearFlushTimer();
  };

  const flushPending = () => {
    clearFlushTimer();
    if (pendingChunks.length === 0) return;
    if (!isCurrentRuntime()) {
      pendingChunks.length = 0;
      return;
    }
    const batch = pendingChunks.splice(0, pendingChunks.length);
    for (const item of batch) {
      appendSegment(record, item.stream, item.text);
    }
  };

  const enqueueStream = (stream: "stdout" | "stderr", text: string) => {
    if (!text) return;
    const last = pendingChunks[pendingChunks.length - 1];
    if (last && last.stream === stream) {
      last.text += text;
    } else {
      pendingChunks.push({ stream, text });
    }
    if (flushTimer === undefined) {
      flushTimer = setTimeout(flushPending, 50);
    }
  };

  const trackPwd = rt.autoTrackPwd;
  const pwdFilter = trackPwd
    ? new PwdStreamFilter((cleanText) => enqueueStream("stdout", cleanText))
    : null;

  try {
    const handle = await conn.spawnExec({
      ...(trackPwd
        ? { script: wrapScriptWithPwdTrap(input.source, rt.lastExitCode) }
        : input.isScript
          ? { script: input.source }
          : { cmd: input.source }),
      cwd: rt.cwd || undefined,
      env: Object.keys(envMap).length > 0 ? envMap : undefined,
      stdinEof: !input.stdinOpen,
      timeoutMs: input.timeoutMs,
      captureOutput: false,
      onStdout(text) {
        if (!isCurrentRuntime()) return;
        if (pwdFilter) {
          pwdFilter.feed(text);
        } else {
          enqueueStream("stdout", text);
        }
      },
      onStderr(text) {
        if (!isCurrentRuntime()) return;
        enqueueStream("stderr", text);
      },
    });

    if (!isCurrentRuntime()) {
      discardPending();
      void handle.kill().catch(() => {});
      return record;
    }

    record.taskId = handle.taskId;
    execHandles.set(record.id, handle);

    void handle
      .wait()
      .then((res) => {
        if (!isCurrentRuntime()) {
          discardPending();
          return;
        }
        pwdFilter?.flush();
        flushPending();
        if (pwdFilter?.cwd && pwdFilter.cwd.startsWith("/")) {
          rt.cwd = pwdFilter.cwd;
          rt.cwdInitialized = true;
        }
        if (res.truncated) {
          record.truncated = true;
        }
        record.status = "exited";
        record.exitCode = res.exitCode;
        record.reason = res.reason;
        record.durationMs = res.durationMs;
        record.finishedAt = Date.now();
        record.stdinOpen = false;
        rt.lastExitCode = res.exitCode & 0xff;
      })
      .catch((err: Error) => {
        if (!isCurrentRuntime()) {
          discardPending();
          return;
        }
        pwdFilter?.flush();
        flushPending();
        record.status = "error";
        record.reason = "error";
        record.finishedAt = Date.now();
        record.durationMs = record.finishedAt - record.startedAt;
        record.stdinOpen = false;
        appendSegment(record, "stderr", `\n${t("execLog.error", { msg: err.message })}`);
      })
      .finally(() => {
        execHandles.delete(record.id);
      });
  } catch (err) {
    flushPending();
    if (!isCurrentRuntime()) return record;
    record.status = "error";
    record.reason = "error";
    record.finishedAt = Date.now();
    record.durationMs = record.finishedAt - record.startedAt;
    record.stdinOpen = false;
    appendSegment(record, "stderr", t("execLog.execFailed", { msg: (err as Error).message }));
  }

  return record;
}

export async function sendExecStdin(recordId: string, data: string, eof = false): Promise<void> {
  const handle = execHandles.get(recordId);
  if (!handle) {
    throw new Error(t("err.taskNotFound"));
  }
  await handle.writeStdin(data, eof);
}

export async function killExecTask(recordId: string): Promise<void> {
  const handle = execHandles.get(recordId);
  if (!handle) {
    throw new Error(t("err.taskNotFound"));
  }
  await handle.kill();
}

export function clearExecHistory(nodeId: string): void {
  const rt = ensureRuntime(nodeId);
  const kept: ExecHistoryRecord[] = [];
  for (const rec of rt.execRecords) {
    if (rec.status === "running") {
      kept.push(rec);
    } else {
      deleteFullLog(rec.id);
    }
  }
  rt.execRecords = kept;
}

function posixSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function encodeUtf8Base64(text: string): string {
  const bytes = utf8Encoder.encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function encodePowerShellUtf16LeBase64(script: string): string {
  const bytes = new Uint8Array(script.length * 2);
  for (let i = 0; i < script.length; i += 1) {
    const code = script.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export async function listRemoteDirectory(
  nodeId: string,
  dirPath?: string,
): Promise<RemoteDirListing> {
  const rt = ensureRuntime(nodeId);
  const conn = connections.get(nodeId);
  if (!conn || conn.status !== "connected") {
    throw new Error(t("err.dirNotConnected"));
  }
  if (rt.info && Array.isArray(rt.info.caps) && !rt.info.caps.includes("exec")) {
    throw new Error(t("err.dirNoExec"));
  }

  const targetDir = dirPath !== undefined && dirPath.length > 0 ? dirPath : rt.cwd || ".";
  if (targetDir.includes("\0")) {
    throw new Error(t("err.pathInvalidNul"));
  }
  const win = isWindowsOs(rt.info?.os);
  let handle: RemoteExecHandle;
  if (win) {
    const dirB64 = encodeUtf8Base64(targetDir);
    const psScript = [
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
      `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${dirB64}'))`,
      "Set-Location -LiteralPath $t -ErrorAction Stop",
      "$rs=[char]0x1E",
      "$us=[char]0x1F",
      '[Console]::Out.Write("PWD" + $us + (Get-Location).ProviderPath + $rs)',
      "Get-ChildItem -LiteralPath . -Force -ErrorAction SilentlyContinue | ForEach-Object {",
      "  $k = if ($_.PSIsContainer) { 'D' } else { 'F' }",
      "  [Console]::Out.Write($k + $us + $_.Name + $rs)",
      "}",
    ].join("\n");
    const encoded = encodePowerShellUtf16LeBase64(psScript);
    handle = await conn.spawnExec({
      cmd: `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      stdinEof: true,
      timeoutMs: 12000,
      captureOutput: true,
    });
  } else {
    const safeTarget = targetDir === "-" ? "./-" : targetDir;
    const qDir = posixSingleQuote(safeTarget);
    const posixScript = [
      `cd -- ${qDir} || exit 1`,
      'printf \'PWD\\037%s\\036\' "$(pwd -P)"',
      "for f in .* *; do",
      '  [ "$f" = "." ] || [ "$f" = ".." ] && continue',
      '  [ -e "$f" ] || [ -L "$f" ] || continue',
      '  if [ -d "$f" ]; then',
      '    printf \'D\\037%s\\036\' "$f"',
      "  else",
      '    printf \'F\\037%s\\036\' "$f"',
      "  fi",
      "done",
    ].join("\n");
    handle = await conn.spawnExec({
      script: posixScript,
      stdinEof: true,
      timeoutMs: 12000,
      captureOutput: true,
    });
  }

  const res = await handle.wait();
  if (res.exitCode !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || t("err.dirReadFailed", { code: res.exitCode }));
  }

  let resolvedCwd = targetDir;
  const entries: RemoteDirEntry[] = [];
  const records = res.stdout.split("\x1e");
  for (const rec of records) {
    if (!rec) continue;
    const sepIdx = rec.indexOf("\x1f");
    if (sepIdx <= 0) continue;
    const tag = rec.slice(0, sepIdx);
    const val = rec.slice(sepIdx + 1);
    if (tag === "PWD" && val) {
      resolvedCwd = val;
    } else if ((tag === "D" || tag === "F") && val) {
      entries.push({
        name: val,
        isDir: tag === "D",
        path: "",
      });
    }
  }
  for (const e of entries) {
    e.path = normalizeRemotePath(resolvedCwd, e.name);
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { cwd: resolvedCwd, entries };
}

function isBatchExecActive(batch: BatchExecRecord): boolean {
  return batch.results.some((r) => r.status === "running");
}

function trimCompletedBatchRecords(): void {
  const list = batchRecords.value;
  if (list.length <= MAX_BATCH_RECORDS) return;
  // Keep index 0 (the newest batch) so a newly finished batch is not immediately self-evicted
  // when older active batches fill the cap.
  for (let i = list.length - 1; i >= 1 && list.length > MAX_BATCH_RECORDS; i -= 1) {
    if (!isBatchExecActive(list[i])) {
      list.splice(i, 1);
    }
  }
}

export async function runBatchCommand(
  targetNodeIds: string[],
  source: string,
  isScript: boolean,
  timeoutMs = 30000,
): Promise<BatchExecRecord> {
  const results: BatchNodeResult[] = targetNodeIds.map((id) => {
    const node = nodes.value.find((n) => n.id === id);
    return reactive<BatchNodeResult>({
      nodeId: id,
      nodeName: node?.name ?? id,
      status: "running",
      stdout: "",
      stderr: "",
    });
  });

  const batch: BatchExecRecord = reactive({
    id: generateId("batch"),
    command: source,
    isScript,
    startedAt: Date.now(),
    results,
  });
  batchRecords.value.unshift(batch);
  trimCompletedBatchRecords();

  const ctrl = { cancelled: false, handles: new Set<RemoteExecHandle>() };
  batchControls.set(batch.id, ctrl);

  try {
    await Promise.allSettled(
      results.map(async (item) => {
        try {
          if (ctrl.cancelled) {
            item.status = "error";
            item.reason = "cancelled";
            item.error = t("err.cancelled");
            return;
          }
          let conn = connections.get(item.nodeId);
          if (!conn || conn.status !== "connected") {
            await connectNode(item.nodeId);
            conn = connections.get(item.nodeId);
          }
          if (ctrl.cancelled) {
            item.status = "error";
            item.reason = "cancelled";
            item.error = t("err.cancelled");
            return;
          }
          if (!nodes.value.some((n) => n.id === item.nodeId)) {
            throw new Error(t("err.nodeDeleted"));
          }
          if (!conn) {
            throw new Error(t("err.nodeNotConnected"));
          }
          const rt = getOwn(runtimes, item.nodeId);
          if (!rt) {
            throw new Error(t("err.nodeDeleted"));
          }
          const stdoutChunks: string[] = [];
          const stderrChunks: string[] = [];
          let batchBytes = 0;
          let dirtyStdout = false;
          let dirtyStderr = false;
          let stopped = false;
          let flushTimer: ReturnType<typeof setTimeout> | undefined;

          const flushOutput = () => {
            if (flushTimer) {
              clearTimeout(flushTimer);
              flushTimer = undefined;
            }
            if (dirtyStdout) {
              item.stdout = stdoutChunks.join("");
              dirtyStdout = false;
            }
            if (dirtyStderr) {
              item.stderr = stderrChunks.join("");
              dirtyStderr = false;
            }
          };

          const scheduleFlush = () => {
            if (!flushTimer) {
              flushTimer = setTimeout(flushOutput, 50);
            }
          };

          const pushBatchChunk = (target: string[], isStdout: boolean, text: string) => {
            if (stopped || !text) return;
            if (batchBytes >= MAX_BATCH_OUTPUT_BYTES) {
              item.truncated = true;
              return;
            }
            const byteLen = utf8ByteLength(text);
            const rem = MAX_BATCH_OUTPUT_BYTES - batchBytes;
            if (byteLen <= rem) {
              target.push(text);
              batchBytes += byteLen;
            } else {
              const { prefix, takenBytes } = takePrefixUtf8Bytes(text, rem);
              if (takenBytes > 0) {
                target.push(prefix);
                batchBytes += takenBytes;
              }
              item.truncated = true;
            }
            if (isStdout) {
              dirtyStdout = true;
            } else {
              dirtyStderr = true;
            }
            scheduleFlush();
          };

          let handle: RemoteExecHandle;
          try {
            handle = await conn.spawnExec({
              ...(isScript ? { script: source } : { cmd: source }),
              cwd: rt.cwd || undefined,
              stdinEof: true,
              timeoutMs,
              captureOutput: false,
              onStdout(text) {
                pushBatchChunk(stdoutChunks, true, text);
              },
              onStderr(text) {
                pushBatchChunk(stderrChunks, false, text);
              },
            });
          } catch (err) {
            stopped = true;
            flushOutput();
            throw err;
          }
          if (ctrl.cancelled) {
            stopped = true;
            flushOutput();
            void handle.kill().catch(() => {});
            handle.onDisconnect(t("err.cancelled"));
            item.status = "error";
            item.reason = "cancelled";
            item.error = t("err.cancelled");
            return;
          }
          ctrl.handles.add(handle);
          try {
            const res = await handle.wait();
            if (res.truncated) {
              item.truncated = true;
            }
            item.status = "exited";
            item.exitCode = res.exitCode;
            item.reason = res.reason;
            item.durationMs = res.durationMs;
          } finally {
            stopped = true;
            flushOutput();
            ctrl.handles.delete(handle);
          }
        } catch (err) {
          item.status = "error";
          item.error = (err as Error).message;
        }
      }),
    );
  } finally {
    batchControls.delete(batch.id);
    trimCompletedBatchRecords();
  }

  return batch;
}

export async function cancelBatchCommand(batchId: string): Promise<void> {
  const ctrl = batchControls.get(batchId);
  if (!ctrl) return;
  ctrl.cancelled = true;
  const handles = [...ctrl.handles];
  await Promise.allSettled(handles.map((h) => h.kill()));
}

export function clearBatchHistory(): number {
  const before = batchRecords.value.length;
  batchRecords.value = batchRecords.value.filter(isBatchExecActive);
  return before - batchRecords.value.length;
}
