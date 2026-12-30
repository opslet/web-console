// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { reactive } from "vue";
import {
  extractRemoteFileName,
  type FileSink,
  type TransportPreference,
} from "../client/nodeConnection.ts";
import { t } from "../i18n/index.ts";
import { connectNode } from "./nodeConn.ts";
import {
  batchTransferAborters,
  batchTransfers,
  batchUploadFiles,
  connections,
  ensureRuntime,
  generateId,
  getNodeRuntime,
  getOwn,
  isTransferActive,
  isValidNodeId,
  nodes,
  persistRecentPaths,
  recentPathsMap,
  transferAborters,
  uploadFileRefs,
} from "./nodeState.ts";
import {
  type BatchTransferNodeResult,
  type BatchTransferRecord,
  type FileTransferRecord,
  MAX_BATCH_TRANSFERS,
  MAX_RECENT_PATHS_PER_NODE,
  MAX_TRANSFERS_PER_NODE,
} from "./nodeTypes.ts";

export function getNodeRecentPaths(nodeId: string): string[] {
  return getOwn(recentPathsMap, nodeId) ?? [];
}

export function recordNodeRecentPath(nodeId: string, remotePath: string): void {
  const trimmed = remotePath.trim();
  if (!isValidNodeId(nodeId) || !trimmed) return;
  const prev = getOwn(recentPathsMap, nodeId) ?? [];
  const next = [trimmed, ...prev.filter((p) => p !== trimmed)].slice(0, MAX_RECENT_PATHS_PER_NODE);
  recentPathsMap[nodeId] = next;
  persistRecentPaths();
}

function trimCompletedTransfers(transfers: FileTransferRecord[]): void {
  if (transfers.length <= MAX_TRANSFERS_PER_NODE) return;
  for (let i = transfers.length - 1; i >= 0 && transfers.length > MAX_TRANSFERS_PER_NODE; i -= 1) {
    const p = transfers[i].phase;
    if (p === "done" || p === "error") {
      const [removed] = transfers.splice(i, 1);
      uploadFileRefs.delete(removed.id);
    }
  }
}

export function clearCompletedTransfers(nodeId: string): void {
  const rt = getNodeRuntime(nodeId);
  if (!rt) return;
  const kept: FileTransferRecord[] = [];
  for (const t of rt.transfers) {
    if (isTransferActive(t)) {
      kept.push(t);
    } else {
      uploadFileRefs.delete(t.id);
    }
  }
  rt.transfers = kept;
}

export function hasUploadFileRef(transferId: string): boolean {
  return uploadFileRefs.has(transferId);
}

export function hasBatchUploadFile(batchId: string): boolean {
  return batchUploadFiles.has(batchId);
}

export async function uploadFileToNode(
  nodeId: string,
  file: File,
  opts: {
    remotePath: string;
    mode?: number;
    overwrite: boolean;
    transport?: TransportPreference;
  },
): Promise<FileTransferRecord> {
  const now = Date.now();
  const rec: FileTransferRecord = reactive({
    id: generateId("up"),
    direction: "upload",
    fileName: file.name,
    remotePath: opts.remotePath,
    phase: "transferring",
    loaded: 0,
    total: file.size,
    speedBps: 0,
    startedAt: now,
    mode: opts.mode,
    overwrite: opts.overwrite,
    transportPref: opts.transport,
    canRetry: true,
  });

  if (!nodes.value.some((n) => n.id === nodeId)) {
    rec.phase = "error";
    rec.error = t("err.nodeDeleted");
    rec.finishedAt = now;
    rec.canRetry = false;
    return rec;
  }

  const rt = ensureRuntime(nodeId);
  recordNodeRecentPath(nodeId, opts.remotePath);
  uploadFileRefs.set(rec.id, { nodeId, file });
  rt.transfers.unshift(rec);
  trimCompletedTransfers(rt.transfers);

  const ac = new AbortController();
  transferAborters.set(rec.id, { nodeId, controller: ac });

  try {
    let conn = connections.get(nodeId);
    if (!conn || conn.status !== "connected") {
      await connectNode(nodeId);
      conn = connections.get(nodeId);
    }
    if (!nodes.value.some((n) => n.id === nodeId) || getNodeRuntime(nodeId) !== rt) {
      uploadFileRefs.delete(rec.id);
      rec.canRetry = false;
      throw new Error(t("err.nodeDeleted"));
    }
    if (ac.signal.aborted) {
      throw new Error(t("err.cancelled"));
    }
    if (!conn) throw new Error(t("err.nodeNotConnected"));

    const res = await conn.putFile(file, {
      remotePath: opts.remotePath,
      mode: opts.mode,
      overwrite: opts.overwrite,
      transport: opts.transport,
      signal: ac.signal,
      onProgress(ev) {
        rec.phase = ev.phase;
        rec.loaded = ev.loaded;
        rec.total = ev.total;
        rec.speedBps = ev.speedBps;
        rec.transport = ev.transport;
      },
    });
    rec.phase = "done";
    rec.loaded = res.size;
    rec.total = res.size;
    rec.localSha256 = res.sha256;
    rec.remoteSha256 = res.remoteSha256;
    rec.verified = res.verified;
    rec.transport = res.transport;
    rec.finishedAt = Date.now();
    rec.canRetry = false;
    uploadFileRefs.delete(rec.id);
  } catch (err) {
    if (!nodes.value.some((n) => n.id === nodeId) || getNodeRuntime(nodeId) !== rt) {
      uploadFileRefs.delete(rec.id);
      rec.canRetry = false;
    }
    rec.phase = "error";
    rec.error = (err as Error).message;
    rec.finishedAt = Date.now();
  } finally {
    transferAborters.delete(rec.id);
  }
  return rec;
}

export async function retryFailedUpload(
  nodeId: string,
  transferId: string,
): Promise<FileTransferRecord | null> {
  if (!nodes.value.some((n) => n.id === nodeId)) return null;
  const rt = getNodeRuntime(nodeId);
  if (!rt) return null;
  const existing = rt.transfers.find((t) => t.id === transferId);
  const entry = uploadFileRefs.get(transferId);
  if (!existing || !existing.canRetry || !entry) return null;
  // Consume old retry slot and release old File reference immediately to avoid duplicate concurrent retries or leaks
  existing.canRetry = false;
  uploadFileRefs.delete(transferId);
  return uploadFileToNode(nodeId, entry.file, {
    remotePath: existing.remotePath,
    mode: existing.mode,
    overwrite: existing.overwrite ?? true,
    transport: existing.transportPref,
  });
}

export async function downloadFileFromNode(
  nodeId: string,
  opts: {
    remotePath: string;
    transport?: TransportPreference;
    sink?: FileSink;
  },
): Promise<{ record: FileTransferRecord; blob?: Blob; savedToDisk?: boolean }> {
  const now = Date.now();
  const baseName = extractRemoteFileName(opts.remotePath);
  const rec: FileTransferRecord = reactive({
    id: generateId("dn"),
    direction: "download",
    fileName: baseName,
    remotePath: opts.remotePath,
    phase: "transferring",
    loaded: 0,
    speedBps: 0,
    startedAt: now,
    transportPref: opts.transport,
    canRetry: true,
  });

  if (!nodes.value.some((n) => n.id === nodeId)) {
    if (opts.sink) {
      await opts.sink.abort().catch(() => {});
    }
    rec.phase = "error";
    rec.error = t("err.nodeDeleted");
    rec.finishedAt = now;
    rec.canRetry = false;
    return { record: rec };
  }

  const rt = ensureRuntime(nodeId);
  recordNodeRecentPath(nodeId, opts.remotePath);
  rt.transfers.unshift(rec);
  trimCompletedTransfers(rt.transfers);

  const ac = new AbortController();
  transferAborters.set(rec.id, { nodeId, controller: ac });

  try {
    let conn = connections.get(nodeId);
    if (!conn || conn.status !== "connected") {
      await connectNode(nodeId);
      conn = connections.get(nodeId);
    }
    if (!nodes.value.some((n) => n.id === nodeId) || getNodeRuntime(nodeId) !== rt) {
      rec.canRetry = false;
      throw new Error(t("err.nodeDeleted"));
    }
    if (ac.signal.aborted) {
      throw new Error(t("err.cancelled"));
    }
    if (!conn) throw new Error(t("err.nodeNotConnected"));

    const res = await conn.getFile({
      remotePath: opts.remotePath,
      transport: opts.transport,
      sink: opts.sink,
      signal: ac.signal,
      onProgress(ev) {
        rec.phase = ev.phase;
        rec.loaded = ev.loaded;
        rec.total = ev.total;
        rec.speedBps = ev.speedBps;
        rec.transport = ev.transport;
      },
    });
    rec.phase = "done";
    rec.loaded = res.size;
    rec.total = res.size;
    rec.localSha256 = res.sha256;
    rec.remoteSha256 = res.expectedSha256;
    rec.verified = res.verified;
    rec.savedToDisk = res.savedToDisk;
    rec.transport = res.transport;
    rec.finishedAt = Date.now();
    rec.canRetry = false;
    return { record: rec, blob: res.blob, savedToDisk: res.savedToDisk };
  } catch (err) {
    if (opts.sink) {
      await opts.sink.abort().catch(() => {});
    }
    if (!nodes.value.some((n) => n.id === nodeId) || getNodeRuntime(nodeId) !== rt) {
      rec.canRetry = false;
    }
    rec.phase = "error";
    rec.error = (err as Error).message;
    rec.finishedAt = Date.now();
    return { record: rec };
  } finally {
    transferAborters.delete(rec.id);
  }
}

export function abortTransfer(transferId: string): void {
  const entry = transferAborters.get(transferId);
  if (entry) {
    entry.controller.abort();
    transferAborters.delete(transferId);
  }
}

/* =========================================================================
 * Multi-Node Batch File Distribution
 * ========================================================================= */

async function runSingleBatchNodeUpload(
  batchId: string,
  item: BatchTransferNodeResult,
  file: File,
  opts: { remotePath: string; mode?: number; overwrite: boolean },
): Promise<void> {
  let aborters = batchTransferAborters.get(batchId);
  if (!aborters) {
    aborters = new Map();
    batchTransferAborters.set(batchId, aborters);
  }
  const ac = new AbortController();
  aborters.set(item.nodeId, ac);

  item.phase = "transferring";
  item.loaded = 0;
  item.total = file.size;
  item.speedBps = 0;
  item.error = undefined;
  item.verified = undefined;
  item.localSha256 = undefined;
  item.finishedAt = undefined;

  try {
    if (ac.signal.aborted) {
      throw new Error(t("err.cancelled"));
    }
    if (!nodes.value.some((n) => n.id === item.nodeId)) {
      throw new Error(t("err.nodeDeleted"));
    }
    let conn = connections.get(item.nodeId);
    if (!conn || conn.status !== "connected") {
      await connectNode(item.nodeId);
      conn = connections.get(item.nodeId);
    }
    if (ac.signal.aborted) {
      throw new Error(t("err.cancelled"));
    }
    if (!nodes.value.some((n) => n.id === item.nodeId)) {
      throw new Error(t("err.nodeDeleted"));
    }
    if (!conn) throw new Error(t("err.nodeNotConnected"));
    recordNodeRecentPath(item.nodeId, opts.remotePath);

    const res = await conn.putFile(file, {
      remotePath: opts.remotePath,
      mode: opts.mode,
      overwrite: opts.overwrite,
      signal: ac.signal,
      onProgress(ev) {
        item.phase = ev.phase;
        item.loaded = ev.loaded;
        item.total = ev.total ?? file.size;
        item.speedBps = ev.speedBps;
        item.transport = ev.transport;
      },
    });
    item.phase = "done";
    item.loaded = res.size;
    item.total = res.size;
    item.localSha256 = res.sha256;
    item.verified = res.verified;
    item.transport = res.transport;
    item.finishedAt = Date.now();
  } catch (err) {
    item.phase = "error";
    item.error = (err as Error).message;
    item.finishedAt = Date.now();
  } finally {
    if (aborters.get(item.nodeId) === ac) {
      aborters.delete(item.nodeId);
    }
    if (batchTransferAborters.get(batchId) === aborters && aborters.size === 0) {
      batchTransferAborters.delete(batchId);
    }
  }
}

function isBatchTransferActive(batch: BatchTransferRecord): boolean {
  return batch.results.some(isTransferActive);
}

function trimCompletedBatchTransfers(): void {
  const list = batchTransfers.value;
  if (list.length <= MAX_BATCH_TRANSFERS) return;
  // Keep index 0 (the newest batch) so a newly finished/failed batch is not immediately self-evicted
  // when older active batches fill the cap.
  for (let i = list.length - 1; i >= 1 && list.length > MAX_BATCH_TRANSFERS; i -= 1) {
    if (!isBatchTransferActive(list[i])) {
      const [removed] = list.splice(i, 1);
      batchUploadFiles.delete(removed.id);
    }
  }
}

function releaseBatchFileIfComplete(batch: BatchTransferRecord): void {
  if (batch.results.every((r) => r.phase === "done")) {
    batchUploadFiles.delete(batch.id);
  }
}

export async function uploadFileToMultipleNodes(
  targetNodeIds: string[],
  file: File,
  opts: {
    remotePath: string;
    mode?: number;
    overwrite: boolean;
  },
): Promise<BatchTransferRecord> {
  const results: BatchTransferNodeResult[] = targetNodeIds.map((id) => {
    const node = nodes.value.find((n) => n.id === id);
    return reactive<BatchTransferNodeResult>({
      nodeId: id,
      nodeName: node?.name ?? id,
      phase: "transferring",
      loaded: 0,
      total: file.size,
      speedBps: 0,
    });
  });

  const batch: BatchTransferRecord = reactive({
    id: generateId("bup"),
    fileName: file.name,
    fileSize: file.size,
    remotePath: opts.remotePath,
    mode: opts.mode,
    overwrite: opts.overwrite,
    startedAt: Date.now(),
    results,
  });
  batchUploadFiles.set(batch.id, file);
  batchTransfers.value.unshift(batch);
  trimCompletedBatchTransfers();

  await Promise.allSettled(
    results.map((item) => runSingleBatchNodeUpload(batch.id, item, file, opts)),
  );
  releaseBatchFileIfComplete(batch);
  trimCompletedBatchTransfers();
  return batch;
}

export async function retryBatchTransferNode(batchId: string, nodeId: string): Promise<void> {
  const batch = batchTransfers.value.find((b) => b.id === batchId);
  const file = batchUploadFiles.get(batchId);
  if (!batch || !file) return;
  const item = batch.results.find((r) => r.nodeId === nodeId);
  if (!item || isTransferActive(item)) return;
  await runSingleBatchNodeUpload(batch.id, item, file, {
    remotePath: batch.remotePath,
    mode: batch.mode,
    overwrite: batch.overwrite,
  });
  releaseBatchFileIfComplete(batch);
  trimCompletedBatchTransfers();
}

export function abortBatchTransfer(batchId: string): void {
  const aborters = batchTransferAborters.get(batchId);
  if (!aborters) return;
  for (const controller of aborters.values()) {
    controller.abort();
  }
  aborters.clear();
  batchTransferAborters.delete(batchId);
}
