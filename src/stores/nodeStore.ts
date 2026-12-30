// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { computed } from "vue";
import {
  batchRecords,
  batchTransfers,
  checkedNodeIds,
  commandHistoryMap,
  ensureRuntime,
  getNodeRuntime,
  isValidNodeId,
  nodes,
  recentPathsMap,
  runtimes,
  selectedNodeId,
} from "./nodeState.ts";

export {
  type BatchExecRecord,
  type BatchNodeResult,
  type BatchTransferNodeResult,
  type BatchTransferRecord,
  type EnvEntry,
  type ExecHistoryRecord,
  type ExecLogSegment,
  type FileTransferRecord,
  type ManagedNode,
  MAX_DISPLAY_BYTES,
  type NodeRuntime,
  type RemoteDirEntry,
  type RemoteDirListing,
  type TokenStorageMode,
} from "./nodeTypes.ts";

export {
  countActiveTasks,
  countActiveTransfers,
  getNodeRuntime,
  isTransferActive,
  isValidNodeId,
  resolveTokenStorageMode,
} from "./nodeState.ts";

export {
  confirmNodeReload,
  connectAllNodes,
  connectNode,
  connectNodeInteractive,
  disconnectAllNodes,
  disconnectNode,
  pingNode,
  refreshAllOnlineNodes,
  refreshNodeInfo,
  reloadNode,
  restartNode,
} from "./nodeConn.ts";

export {
  addNode,
  exportNodesJson,
  findDuplicateNode,
  getNodeTargetKey,
  type ImportDuplicateItem,
  type ImportNodesPreview,
  importNodesJson,
  type NodeTargetInput,
  previewImportNodesJson,
  removeNode,
  selectNode,
  setCheckedNodes,
  toggleCheckNode,
  updateNode,
} from "./nodeConfig.ts";

export {
  appendSegment,
  cancelBatchCommand,
  clearBatchHistory,
  clearExecHistory,
  getFullExecLog,
  getNodeCommandHistory,
  killExecTask,
  listRemoteDirectory,
  pushNodeCommandHistory,
  runBatchCommand,
  runSessionCommand,
  sendExecStdin,
  setNodeEnv,
  unsetNodeEnv,
} from "./nodeExec.ts";

export {
  abortBatchTransfer,
  abortTransfer,
  clearCompletedTransfers,
  downloadFileFromNode,
  getNodeRecentPaths,
  hasBatchUploadFile,
  hasUploadFileRef,
  recordNodeRecentPath,
  retryBatchTransferNode,
  retryFailedUpload,
  uploadFileToMultipleNodes,
  uploadFileToNode,
} from "./nodeTransfer.ts";

export function useNodeStore() {
  const selectedNode = computed(
    () => nodes.value.find((n) => n.id === selectedNodeId.value) ?? null,
  );
  const selectedRuntime = computed(() =>
    selectedNodeId.value && isValidNodeId(selectedNodeId.value)
      ? ensureRuntime(selectedNodeId.value)
      : null,
  );
  const groups = computed(() => {
    const set = new Set<string>();
    for (const n of nodes.value) {
      if (n.group) set.add(n.group);
    }
    return Array.from(set).sort();
  });
  const onlineCount = computed(
    () => nodes.value.filter((n) => getNodeRuntime(n.id)?.status === "connected").length,
  );

  return {
    nodes,
    runtimes,
    selectedNodeId,
    selectedNode,
    selectedRuntime,
    checkedNodeIds,
    batchRecords,
    batchTransfers,
    commandHistoryMap,
    recentPathsMap,
    groups,
    onlineCount,
  };
}
