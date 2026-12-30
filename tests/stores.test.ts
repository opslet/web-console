// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { test } from "node:test";
import assert from "node:assert/strict";
import { type FileSink } from "../src/client/fileSink.ts";
import {
  type ConfirmReloadResult,
  NodeConnection,
  type NodeInfo,
  type ReloadResult,
  RemoteExecHandle,
  type RestartResult,
} from "../src/client/nodeConnection.ts";
import { setLocale, t, useI18n } from "../src/i18n/index.ts";
import {
  addSnippet,
  hasLineBreak,
  importSnippetsData,
  parseStoredSnippets,
  removeSnippet,
  resolveSnippetIsScript,
  updateSnippet,
  useSnippetStore,
} from "../src/stores/snippetStore.ts";
import {
  dismissToast,
  pushEscapeHandler,
  requestConfirm,
  requestTokenPrompt,
  resolveConfirm,
  resolveTokenPrompt,
  showToast,
  useUiStore,
} from "../src/stores/uiStore.ts";
import { computed, toRaw, watch } from "vue";
import {
  batchRecords,
  batchTransfers,
  batchUploadFiles,
  connectingPromises,
  connections,
  deleteFullLog,
  ensureRuntime,
  fullLogs,
  transferAborters,
} from "../src/stores/nodeState.ts";
import { MAX_BATCH_RECORDS, MAX_BATCH_TRANSFERS } from "../src/stores/nodeTypes.ts";
import {
  abortTransfer,
  addNode,
  appendSegment,
  clearCompletedTransfers,
  confirmNodeReload,
  connectNode,
  connectNodeInteractive,
  disconnectNode,
  downloadFileFromNode,
  exportNodesJson,
  findDuplicateNode,
  getFullExecLog,
  getNodeCommandHistory,
  getNodeRecentPaths,
  getNodeRuntime,
  getNodeTargetKey,
  hasBatchUploadFile,
  hasUploadFileRef,
  importNodesJson,
  isValidNodeId,
  MAX_DISPLAY_BYTES,
  previewImportNodesJson,
  pushNodeCommandHistory,
  recordNodeRecentPath,
  refreshNodeInfo,
  reloadNode,
  removeNode,
  restartNode,
  retryBatchTransferNode,
  runBatchCommand,
  runSessionCommand,
  selectNode,
  setNodeEnv,
  updateNode,
  uploadFileToMultipleNodes,
  uploadFileToNode,
  useNodeStore,
  type ExecHistoryRecord,
} from "../src/stores/nodeStore.ts";

test("nodeStore 512KB UTF-8 window truncation & strict JSON import/export validation", () => {
  // 512KB window with 3-byte Chinese + 4-byte emoji (no lone surrogates, exact byte cap)
  const rec: ExecHistoryRecord = {
    id: "test-utf8-win",
    command: "yes 中文🚀",
    isScript: false,
    cwd: "/",
    startedAt: Date.now(),
    status: "running",
    stdinOpen: false,
    segments: [],
    displayBytes: 0,
    totalBytes: 0,
    truncated: false,
  };
  const { nodes, selectedNodeId } = useNodeStore();
  const prevSelectedId = selectedNodeId.value;
  try {
    const unit = "中文测试🚀\n"; // 4*3 + 4 + 1 = 17 UTF-8 bytes
    const chunk = unit.repeat(1000); // 17,000 bytes
    for (let i = 0; i < 40; i += 1) {
      appendSegment(rec, "stdout", chunk);
    }
    assert.equal(rec.truncated, true);
    assert.equal(rec.totalBytes, 40 * 17000);
    assert.ok(rec.displayBytes <= MAX_DISPLAY_BYTES);
    const rendered = rec.segments.map((s) => s.text).join("");
    assert.equal(Buffer.byteLength(rendered, "utf8"), rec.displayBytes);
    // Ensure no unpaired UTF-16 surrogates introduced by trimming
    for (let i = 0; i < rendered.length; i += 1) {
      const code = rendered.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = rendered.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate");
        i += 1;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), "unpaired low surrogate");
      }
    }
    assert.equal(Buffer.byteLength(getFullExecLog(rec.id), "utf8"), 40 * 17000);

    // Export token stripping & strict import validation
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
    const n1 = addNode({
      name: "Node-A",
      group: "Edge",
      endpoint: "http://127.0.0.1:8380",
      token: "super-secret-token",
      preferTransport: "auto",
    });

    const exportedNoToken = JSON.parse(exportNodesJson(false));
    assert.equal(exportedNoToken.nodes.length, 1);
    assert.equal(exportedNoToken.nodes[0].token, "");

    const exportedWithToken = JSON.parse(exportNodesJson(true));
    assert.equal(exportedWithToken.nodes[0].token, "super-secret-token");

    // Malformed imports must throw and must NOT corrupt existing store state
    const badPayloads = [
      "null",
      "{}",
      '[{"endpoint":"http://127.0.0.1:8380","id":"__proto__"}]',
      '[{"endpoint":"http://127.0.0.1:8380","id":"constructor"}]',
      '[{"endpoint":"javascript:alert(1)"}]',
      '[{"endpoint":"ftp://127.0.0.1:21"}]',
      '[{"endpoint":"http://127.0.0.1:8380","token":123}]',
      '[{"endpoint":"http://127.0.0.1:8380","preferTransport":"mqtt"}]',
      '[[]]',
      '[{"id":"dup","endpoint":"http://127.0.0.1:8380"},{"id":"dup","endpoint":"http://127.0.0.1:8381"}]',
    ];
    for (const bad of badPayloads) {
      assert.throws(() => importNodesJson(bad, "replace"), `expected throw for ${bad}`);
    }
    assert.equal(nodes.value.length, 1);
    assert.equal(nodes.value[0].id, n1.id);
    assert.equal(nodes.value[0].token, "super-secret-token");
  } finally {
    deleteFullLog(rec.id);
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
    selectedNodeId.value = prevSelectedId;
  }
});

test("nodeStore mqtt credential redaction, export/import validation", () => {
  const g = globalThis as unknown as { localStorage?: unknown };
  const original = g.localStorage;
  const prevLocale = useI18n().locale.value;
  const { nodes, selectedNodeId } = useNodeStore();
  const prevSelectedId = selectedNodeId.value;
  const map = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: fakeStorage,
    configurable: true,
    writable: true,
  });
  let createdId: string | null = null;
  try {
    const created = addNode({
      name: "mqtt-node",
      endpoint: "ws://127.0.0.1:9001/mqtt",
      token: "secret-token",
      rememberToken: false,
      preferTransport: "mqtt",
      mqttNodeId: "router-01",
      mqttPrefix: "opslet",
      mqttUsername: "user1",
      mqttPassword: "secret-pass",
    });
    createdId = created.id;
    const rawPersisted = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
      Record<string, unknown>
    >;
    const persisted = rawPersisted.find((n) => n.id === created.id);
    assert.ok(persisted);
    assert.equal(persisted.token, "");
    assert.equal(persisted.mqttPassword, "");
    assert.equal(persisted.mqttNodeId, "router-01");
    assert.equal(persisted.preferTransport, "mqtt");

    const expFalse = JSON.parse(exportNodesJson(false)) as {
      nodes: Array<Record<string, unknown>>;
    };
    const nodeFalse = expFalse.nodes.find((n) => n.id === created.id);
    assert.equal(nodeFalse?.token, "");
    assert.equal(nodeFalse?.mqttPassword, "");

    const expTrue = JSON.parse(exportNodesJson(true)) as {
      nodes: Array<Record<string, unknown>>;
    };
    const nodeTrue = expTrue.nodes.find((n) => n.id === created.id);
    assert.equal(nodeTrue?.token, "secret-token");
    assert.equal(nodeTrue?.mqttPassword, "secret-pass");

    const importRes = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: "imp-mqtt-1",
            name: "Imported MQTT",
            endpoint: "wss://broker.example.com:8084/mqtt",
            token: "imp-token",
            preferTransport: "mqtt",
            mqttNodeId: "node-9",
            mqttPrefix: "corp/opslet",
            mqttUsername: "u",
            mqttPassword: "imp-pass",
          },
        ],
      }),
      "merge",
    );
    assert.equal(importRes.added, 1);
    const imported = nodes.value.find((n) => n.id === "imp-mqtt-1");
    assert.ok(imported);
    assert.equal(imported.rememberToken, false);
    assert.equal(imported.mqttPassword, "imp-pass");
    assert.equal(imported.mqttNodeId, "node-9");
    const rawAfterImport = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
      Record<string, unknown>
    >;
    const persistedImported = rawAfterImport.find((n) => n.id === "imp-mqtt-1");
    assert.equal(persistedImported?.mqttPassword, "");

    // Merge import with empty mqttPassword must preserve existing mqttPassword
    const mergeRes = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: "imp-mqtt-1",
            name: "Imported MQTT Updated",
            endpoint: "wss://broker.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "node-9",
            mqttPrefix: "corp/opslet",
            mqttUsername: "u",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mergeRes.updated, 1);
    const afterMerge = nodes.value.find((n) => n.id === "imp-mqtt-1");
    assert.equal(afterMerge?.token, "imp-token");
    assert.equal(afterMerge?.mqttPassword, "imp-pass");

    // Password without username must be rejected in addNode and importNodesJson
    setLocale("en", false);
    assert.throws(
      () =>
        addNode({
          name: "bad-pass-only",
          endpoint: "ws://127.0.0.1:9001/mqtt",
          token: "",
          preferTransport: "mqtt",
          mqttNodeId: "n1",
          mqttPassword: "secret",
        }),
      /username/i,
    );
    assert.throws(
      () =>
        importNodesJson(
          JSON.stringify({
            nodes: [
              {
                id: "bad4",
                name: "bad",
                endpoint: "ws://127.0.0.1:9001/mqtt",
                preferTransport: "mqtt",
                mqttNodeId: "n1",
                mqttPassword: "secret",
              },
            ],
          }),
          "merge",
        ),
      /mqttUsername/,
    );

    assert.throws(
      () =>
        importNodesJson(
          JSON.stringify({
            nodes: [
              {
                id: "bad1",
                name: "bad",
                endpoint: "http://127.0.0.1:8380",
                preferTransport: "mqtt",
                mqttNodeId: "n1",
              },
            ],
          }),
          "merge",
        ),
      /endpoint/,
    );
    assert.throws(
      () =>
        importNodesJson(
          JSON.stringify({
            nodes: [
              {
                id: "bad2",
                name: "bad",
                endpoint: "ws://127.0.0.1:9001/mqtt",
                preferTransport: "mqtt",
                mqttNodeId: "bad/id",
              },
            ],
          }),
          "merge",
        ),
      /mqttNodeId/,
    );
    assert.throws(
      () =>
        importNodesJson(
          JSON.stringify({
            nodes: [
              {
                id: "bad3",
                name: "bad",
                endpoint: "ws://127.0.0.1:9001/mqtt",
                preferTransport: "mqtt",
                mqttNodeId: "n1",
                mqttPrefix: "/bad",
              },
            ],
          }),
          "merge",
        ),
      /mqttPrefix/,
    );
  } finally {
    removeNode("imp-mqtt-1");
    if (createdId) {
      removeNode(createdId);
    }
    selectedNodeId.value = prevSelectedId;
    setLocale(prevLocale, false);
    if (original === undefined) {
      delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  }
});

test("duplicate node guard and import deduplication (direct, MQTT, merge/replace, legacy duplicates)", () => {
  const { nodes } = useNodeStore();
  for (const existing of [...nodes.value]) {
    removeNode(existing.id);
  }

  try {
    // Target key normalization: direct cross-transport, default port, trailing slash, /v1/ws, scheme distinction
    assert.equal(
      getNodeTargetKey({ endpoint: "http://Example.COM:80/", preferTransport: "auto" }),
      getNodeTargetKey({ endpoint: "ws://example.com/v1/ws", preferTransport: "ws" }),
    );
    assert.equal(
      getNodeTargetKey({ endpoint: "127.0.0.1:8380", preferTransport: "http" }),
      getNodeTargetKey({ endpoint: "http://127.0.0.1:8380/", preferTransport: "auto" }),
    );
    assert.ok(
      getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
        getNodeTargetKey({ endpoint: "https://127.0.0.1:8380", preferTransport: "auto" }),
    );

    // Target key normalization: MQTT triple, default prefix, no delimiter collision with '|'
    assert.equal(
      getNodeTargetKey({ endpoint: "127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "r1" }),
      getNodeTargetKey({
        endpoint: "ws://127.0.0.1:9001/mqtt",
        preferTransport: "mqtt",
        mqttNodeId: "r1",
        mqttPrefix: "opslet",
      }),
    );
    assert.ok(
      getNodeTargetKey({
        endpoint: "ws://127.0.0.1:9001/a",
        preferTransport: "mqtt",
        mqttPrefix: "b|c",
        mqttNodeId: "d",
      }) !==
        getNodeTargetKey({
          endpoint: "ws://127.0.0.1:9001/a|b",
          preferTransport: "mqtt",
          mqttPrefix: "c",
          mqttNodeId: "d",
        }),
    );

    // Group scoping: ungrouped vs grouped, different groups, case-sensitive group names
    assert.equal(
      getNodeTargetKey({ group: "  ", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
      getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
    );
    assert.ok(
      getNodeTargetKey({ group: "prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
        getNodeTargetKey({ endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
    );
    assert.ok(
      getNodeTargetKey({ group: "prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }) !==
        getNodeTargetKey({ group: "Prod", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" }),
    );

    // addNode / updateNode duplicate interception (scoped by group)
    const d1 = addNode({
      name: "Direct-1",
      endpoint: "http://127.0.0.1:8380/",
      token: "tok-1",
      preferTransport: "auto",
    });
    assert.throws(
      () =>
        addNode({
          name: "Direct-dup",
          endpoint: "ws://127.0.0.1:8380/v1/ws",
          token: "tok-2",
          preferTransport: "http",
        }),
      /Direct-1/,
    );
    // Same endpoint in a different group is allowed; duplicate within that same group is blocked
    const d1Prod = addNode({
      name: "Direct-1-prod",
      group: "prod",
      endpoint: "ws://127.0.0.1:8380/v1/ws",
      token: "tok-prod",
      preferTransport: "http",
    });
    assert.throws(
      () =>
        addNode({
          name: "Direct-1-prod-dup",
          group: "prod",
          endpoint: "http://127.0.0.1:8380",
          token: "tok-prod-2",
          preferTransport: "auto",
        }),
      /Direct-1-prod/,
    );
    // Moving a node into another group that already has the same target must be blocked
    assert.throws(() => updateNode(d1Prod.id, { group: "" }), /Direct-1/);
    assert.equal(nodes.value.find((n) => n.id === d1Prod.id)?.group, "prod");
    removeNode(d1Prod.id);

    // Direct and MQTT on different protocols do not collide
    addNode({
      name: "Mqtt-1",
      endpoint: "ws://127.0.0.1:9001/mqtt",
      token: "tok-m1",
      preferTransport: "mqtt",
      mqttNodeId: "node-1",
      mqttPrefix: "opslet",
    });
    assert.throws(
      () =>
        addNode({
          name: "Mqtt-dup",
          endpoint: "127.0.0.1:9001/mqtt",
          token: "tok-m2",
          preferTransport: "mqtt",
          mqttNodeId: "node-1",
        }),
      /Mqtt-1/,
    );
    const m2 = addNode({
      name: "Mqtt-2",
      endpoint: "ws://127.0.0.1:9001/mqtt",
      token: "tok-m2",
      preferTransport: "mqtt",
      mqttNodeId: "node-2",
      mqttPrefix: "opslet",
    });

    // Self update succeeds; colliding update fails without mutating target
    assert.equal(findDuplicateNode({ endpoint: "127.0.0.1:8380", preferTransport: "ws" }, d1.id), null);
    updateNode(m2.id, { name: "Mqtt-2-renamed" });
    assert.throws(() => updateNode(m2.id, { mqttNodeId: "node-1" }), /Mqtt-1/);
    assert.equal(nodes.value.find((n) => n.id === m2.id)?.mqttNodeId, "node-2");

    // Import preview + deduplicated merge (keep existing untouched, keep first internal; allow cross-group)
    const mergePayload = JSON.stringify({
      nodes: [
        { name: "ConflictDirect", endpoint: "127.0.0.1:8380", token: "override", preferTransport: "http" },
        { name: "CrossGroupDirect", group: "edge", endpoint: "127.0.0.1:8380", token: "t-edge", preferTransport: "http" },
        { name: "Fresh-1", endpoint: "http://10.0.0.1:8380", token: "t1", preferTransport: "auto" },
        { name: "Fresh-1-dup", endpoint: "ws://10.0.0.1:8380/v1/ws", token: "t2", preferTransport: "ws" },
        { name: "ConflictMqtt", endpoint: "ws://127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "node-1" },
        {
          id: m2.id,
          name: "Mqtt-2-updated",
          endpoint: "ws://127.0.0.1:9001/mqtt",
          preferTransport: "mqtt",
          mqttNodeId: "node-2",
          mqttPrefix: "opslet",
        },
        // Same id trying to collide with m1 must be flagged and skipped
        {
          id: d1.id,
          name: "Direct-to-Mqtt-conflict",
          endpoint: "ws://127.0.0.1:9001/mqtt",
          preferTransport: "mqtt",
          mqttNodeId: "node-1",
          mqttPrefix: "opslet",
        },
      ],
    });
    const mergePreview = previewImportNodesJson(mergePayload, "merge");
    assert.equal(mergePreview.toAdd, 2);
    assert.equal(mergePreview.toUpdate, 1);
    assert.equal(mergePreview.duplicates.length, 4);
    assert.equal(mergePreview.duplicates[0].reason, "existing");
    assert.equal(mergePreview.duplicates[1].reason, "internal");
    assert.equal(mergePreview.duplicates[2].reason, "existing");
    assert.equal(mergePreview.duplicates[3].reason, "existing");

    const mergeRes = importNodesJson(mergePayload, "merge");
    assert.deepEqual(mergeRes, { added: 2, updated: 1, skipped: 4, snippetsImported: 0 });
    assert.equal(nodes.value.find((n) => n.id === d1.id)?.name, "Direct-1");
    assert.equal(nodes.value.find((n) => n.id === d1.id)?.token, "tok-1");
    assert.equal(nodes.value.find((n) => n.id === m2.id)?.name, "Mqtt-2-updated");
    assert.ok(nodes.value.some((n) => n.name === "CrossGroupDirect" && n.group === "edge"));

    // Legacy duplicate data already in store: merge must neither throw mid-way nor allow new duplicate
    const legacyId = "legacy-dup-b";
    nodes.value.push({
      id: legacyId,
      name: "Direct-1-legacy-dup",
      endpoint: "http://127.0.0.1:8380",
      token: "tok-legacy",
      preferTransport: "auto",
    });
    // Case A: updating d1 at same target must detect conflict with legacyId instead of throwing in updateNode
    const legacySameTargetPayload = JSON.stringify({
      nodes: [
        { name: "Extra-ok", endpoint: "http://10.0.0.9:8380", preferTransport: "auto" },
        { id: d1.id, name: "Direct-1-edit", endpoint: "http://127.0.0.1:8380", preferTransport: "auto" },
      ],
    });
    const legacyPreviewA = previewImportNodesJson(legacySameTargetPayload, "merge");
    assert.equal(legacyPreviewA.toAdd, 1);
    assert.equal(legacyPreviewA.toUpdate, 0);
    assert.equal(legacyPreviewA.duplicates.length, 1);
    assert.equal(legacyPreviewA.duplicates[0].conflictName, "Direct-1-legacy-dup");
    const legacyResA = importNodesJson(legacySameTargetPayload, "merge");
    assert.deepEqual(legacyResA, { added: 1, updated: 0, skipped: 1, snippetsImported: 0 });

    // Case B: migrating d1 away from 8380 while legacyId still occupies 8380 must still block new 8380 node
    const legacyMigratePayload = JSON.stringify({
      nodes: [
        { id: d1.id, name: "Direct-1-moved", endpoint: "http://10.0.0.2:8380", preferTransport: "auto" },
        { name: "Sneaky-dup", endpoint: "http://127.0.0.1:8380", preferTransport: "http" },
      ],
    });
    const legacyPreviewB = previewImportNodesJson(legacyMigratePayload, "merge");
    assert.equal(legacyPreviewB.toUpdate, 1);
    assert.equal(legacyPreviewB.toAdd, 0);
    assert.equal(legacyPreviewB.duplicates.length, 1);
    const legacyResB = importNodesJson(legacyMigratePayload, "merge");
    assert.deepEqual(legacyResB, { added: 0, updated: 1, skipped: 1, snippetsImported: 0 });

    // Replace mode: ignores previous nodes, only deduplicates internal duplicates
    const replacePayload = JSON.stringify({
      nodes: [
        { name: "R1", endpoint: "http://10.1.0.1:8380", preferTransport: "auto" },
        { name: "R1-dup", endpoint: "10.1.0.1:8380/", preferTransport: "http" },
        { name: "R2", endpoint: "ws://127.0.0.1:9001/mqtt", preferTransport: "mqtt", mqttNodeId: "n1" },
      ],
    });
    const replacePreview = previewImportNodesJson(replacePayload, "replace");
    assert.equal(replacePreview.toAdd, 2);
    assert.equal(replacePreview.duplicates.length, 1);
    assert.equal(replacePreview.duplicates[0].reason, "internal");
    const replaceRes = importNodesJson(replacePayload, "replace");
    assert.deepEqual(replaceRes, { added: 2, updated: 0, skipped: 1, snippetsImported: 0 });
    assert.equal(nodes.value.length, 2);
  } finally {
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
  }
});

test("nodeConfig encrypt export/import validation and legacy merge preservation", () => {
  const { nodes } = useNodeStore();
  for (const existing of [...nodes.value]) {
    removeNode(existing.id);
  }
  try {
    const n1 = addNode({
      name: "Enc-Node",
      endpoint: "http://127.0.0.1:8381",
      token: "tok-enc",
      preferTransport: "auto",
      encrypt: true,
    });
    const exported = JSON.parse(exportNodesJson(false));
    assert.equal(exported.nodes[0].encrypt, true);

    // Non-boolean encrypt in import JSON must throw
    assert.throws(
      () => importNodesJson('[{"endpoint":"http://127.0.0.1:8382","encrypt":"true"}]', "merge"),
      /encrypt/,
    );

    // Legacy JSON lacking encrypt field in merge mode preserves existing encrypt=true
    const legacyMerge = JSON.stringify({
      version: 1,
      nodes: [{ id: n1.id, name: "Enc-Node-Renamed", endpoint: "http://127.0.0.1:8381" }],
    });
    const r1 = importNodesJson(legacyMerge, "merge");
    assert.equal(r1.updated, 1);
    assert.equal(nodes.value.find((n) => n.id === n1.id)?.encrypt, true);
    assert.equal(nodes.value.find((n) => n.id === n1.id)?.name, "Enc-Node-Renamed");

    // Explicit encrypt: false in merge mode updates it to false
    const explicitOff = JSON.stringify({
      version: 1,
      nodes: [{ id: n1.id, name: "Enc-Node-Plain", endpoint: "http://127.0.0.1:8381", encrypt: false }],
    });
    const r2 = importNodesJson(explicitOff, "merge");
    assert.equal(r2.updated, 1);
    assert.equal(nodes.value.find((n) => n.id === n1.id)?.encrypt, false);
  } finally {
    for (const existing of [...nodes.value]) {
      removeNode(existing.id);
    }
  }
});

test("isValidNodeId blocks all Object.prototype and Vue internal keys and store lookups never touch prototype", () => {
  const vueInternalIds = [
    "__v_raw",
    "__v_isReactive",
    "__v_isReadonly",
    "__v_isShallow",
    "__v_skip",
    "__v_isRef",
  ];
  const forbiddenIds = [
    "toLocaleString",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "valueOf",
    "hasOwnProperty",
    ...vueInternalIds,
  ];
  for (const badId of forbiddenIds) {
    assert.equal(isValidNodeId(badId), false, `expected isValidNodeId(${JSON.stringify(badId)}) to be false`);
  }
  assert.equal(isValidNodeId(""), false);
  assert.equal(isValidNodeId("a".repeat(129)), false);
  assert.equal(isValidNodeId("node-safe-1"), true);

  const { nodes, runtimes, commandHistoryMap, recentPathsMap } = useNodeStore();
  const savedNodeIds = nodes.value.map((n) => n.id);
  const createdIds: string[] = [];
  try {
    for (const badId of [
      "toLocaleString",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "__defineGetter__",
      "__proto__",
      "constructor",
      "prototype",
      ...vueInternalIds,
    ]) {
      const payload = JSON.stringify([{ id: badId, endpoint: "http://127.0.0.1:8380", name: "Bad" }]);
      assert.throws(() => previewImportNodesJson(payload, "merge"), `preview should reject id=${badId}`);
      assert.throws(() => importNodesJson(payload, "merge"), `import should reject id=${badId}`);
    }
    assert.deepEqual(
      nodes.value.map((n) => n.id),
      savedNodeIds,
      "failed imports must not alter existing nodes",
    );

    for (const badId of ["__proto__", "toLocaleString", "__v_raw", "__v_isReactive"]) {
      assert.throws(() => ensureRuntime(badId), `ensureRuntime should reject id=${badId}`);
    }
    assert.throws(() => setNodeEnv("__proto__", "K", "V"), "setNodeEnv should reject __proto__");
    assert.equal(Object.getPrototypeOf(toRaw(runtimes)), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "toLocaleString"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "__v_raw"), false);

    for (const protoKey of ["toLocaleString", "isPrototypeOf", "__proto__", "hasOwnProperty", "__v_raw", "__v_isReactive"]) {
      const hist = getNodeCommandHistory(protoKey);
      assert.ok(Array.isArray(hist), `getNodeCommandHistory(${protoKey}) must return array`);
      assert.equal(hist.length, 0);

      pushNodeCommandHistory(protoKey, "ls -la");
      assert.equal(Object.prototype.hasOwnProperty.call(commandHistoryMap, protoKey), false);
      assert.deepEqual(getNodeCommandHistory(protoKey), []);

      const paths = getNodeRecentPaths(protoKey);
      assert.ok(Array.isArray(paths), `getNodeRecentPaths(${protoKey}) must return array`);
      assert.equal(paths.length, 0);

      recordNodeRecentPath(protoKey, "/tmp");
      assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, protoKey), false);
      assert.deepEqual(getNodeRecentPaths(protoKey), []);

      assert.equal(getNodeRuntime(protoKey), undefined);
      disconnectNode(protoKey);
      removeNode(protoKey);
    }

    // Ensure Object.prototype methods were never mutated by disconnectNode/removeNode
    assert.equal("status" in Object.prototype.toLocaleString, false);
    assert.equal("status" in Object.prototype.isPrototypeOf, false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, "toLocaleString"), false);

    // Verify getNodeRuntime preserves Vue 3 reactivity when runtime is added/mutated/removed
    const reactiveTestId = "node-reactive-check";
    const reactiveStatus = computed(() => getNodeRuntime(reactiveTestId)?.status ?? "missing");
    assert.equal(reactiveStatus.value, "missing");
    importNodesJson(
      JSON.stringify([{ id: reactiveTestId, name: "ReactiveCheck", endpoint: "http://127.0.0.1:18389" }]),
      "merge",
    );
    createdIds.push(reactiveTestId);
    assert.equal(reactiveStatus.value, "disconnected");
    runtimes[reactiveTestId].status = "connected";
    assert.equal(reactiveStatus.value, "connected");
    removeNode(reactiveTestId);
    assert.equal(reactiveStatus.value, "missing");
  } finally {
    for (const id of createdIds) {
      removeNode(id);
    }
  }
});

test("updateNode disconnects when clearing MQTT fields via undefined and falls back empty name to nextEndpoint", () => {
  const { nodes, runtimes } = useNodeStore();
  const createdIds: string[] = [];
  const attachFakeConn = (nodeId: string): { calls: () => number } => {
    let disconnectCalls = 0;
    connections.set(nodeId, {
      disconnect() {
        disconnectCalls += 1;
      },
    } as unknown as NodeConnection);
    ensureRuntime(nodeId).status = "connected";
    return { calls: () => disconnectCalls };
  };

  try {
    const mqttNode = addNode({
      name: "MQTT-Clear",
      endpoint: "wss://broker.example.com/mqtt",
      token: "tok-mqtt",
      preferTransport: "mqtt",
      mqttNodeId: "node-1",
      mqttPrefix: "custom",
      mqttUsername: "alice",
      mqttPassword: "secret",
    });
    createdIds.push(mqttNode.id);

    // Non-endpoint update (rename only) must NOT disconnect an active connection
    let fake = attachFakeConn(mqttNode.id);
    updateNode(mqttNode.id, { name: "MQTT-Renamed" });
    assert.equal(fake.calls(), 0);
    assert.equal(connections.has(mqttNode.id), true);
    assert.equal(runtimes[mqttNode.id]?.status, "connected");
    assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.name, "MQTT-Renamed");

    // Clearing mqttPassword via undefined must disconnect
    updateNode(mqttNode.id, { mqttPassword: undefined });
    assert.equal(fake.calls(), 1);
    assert.equal(connections.has(mqttNode.id), false);
    assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
    assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttPassword, "");

    // Clearing mqttUsername via undefined (switching to anonymous) must disconnect even when password is already ""
    fake = attachFakeConn(mqttNode.id);
    updateNode(mqttNode.id, { mqttUsername: undefined, mqttPassword: "" });
    assert.equal(fake.calls(), 1);
    assert.equal(connections.has(mqttNode.id), false);
    assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
    assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttUsername, undefined);

    // Clearing mqttPrefix via undefined must disconnect
    fake = attachFakeConn(mqttNode.id);
    updateNode(mqttNode.id, { mqttPrefix: undefined });
    assert.equal(fake.calls(), 1);
    assert.equal(connections.has(mqttNode.id), false);
    assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
    assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttPrefix, undefined);

    // Re-clearing an already undefined mqttPrefix must NOT disconnect
    fake = attachFakeConn(mqttNode.id);
    updateNode(mqttNode.id, { mqttPrefix: undefined });
    assert.equal(fake.calls(), 0);
    assert.equal(connections.has(mqttNode.id), true);
    assert.equal(runtimes[mqttNode.id]?.status, "connected");

    // Clearing mqttNodeId via undefined must disconnect
    updateNode(mqttNode.id, { mqttNodeId: undefined });
    assert.equal(fake.calls(), 1);
    assert.equal(connections.has(mqttNode.id), false);
    assert.equal(runtimes[mqttNode.id]?.status, "disconnected");
    assert.equal(nodes.value.find((n) => n.id === mqttNode.id)?.mqttNodeId, undefined);

    // Empty name with updated endpoint must fall back to the new endpoint, not the old one
    const directNode = addNode({
      name: "Direct-Old",
      endpoint: "https://old-host",
      token: "tok-direct",
      preferTransport: "auto",
    });
    createdIds.push(directNode.id);

    fake = attachFakeConn(directNode.id);
    updateNode(directNode.id, { name: "", endpoint: "https://new-host" });
    assert.equal(fake.calls(), 1);
    assert.equal(connections.has(directNode.id), false);
    assert.equal(runtimes[directNode.id]?.status, "disconnected");
    const updatedDirect = nodes.value.find((n) => n.id === directNode.id);
    assert.equal(updatedDirect?.endpoint, "https://new-host");
    assert.equal(updatedDirect?.name, "https://new-host");

    // Whitespace-only name with trimmed new endpoint also falls back to trimmed new endpoint
    updateNode(directNode.id, { name: "   ", endpoint: "  https://next-host  " });
    assert.equal(updatedDirect?.endpoint, "https://next-host");
    assert.equal(updatedDirect?.name, "https://next-host");
  } finally {
    for (const id of createdIds) {
      connections.delete(id);
      removeNode(id);
    }
  }
});

test("nodeConn: connectNode rejects and disconnects when cancelled, superseded, or removed while pending", async () => {
  const createdIds: string[] = [];
  const origConnect = NodeConnection.prototype.connect;
  const origDisconnect = NodeConnection.prototype.disconnect;

  const makeInfo = (hostname: string, cwd: string): NodeInfo => ({
    node_id: hostname,
    hostname,
    os: "linux",
    arch: "amd64",
    version: "1.0.0",
    caps: [],
    limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
    uptime_sec: 100,
    cwd,
    active_tasks: 0,
    active_xfers: 0,
  });

  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  }
  const defer = <T>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const connectQueue: Array<{ conn: NodeConnection; d: Deferred<NodeInfo> }> = [];
  const disconnectCounts = new Map<NodeConnection, number>();

  NodeConnection.prototype.connect = function (this: NodeConnection): Promise<NodeInfo> {
    const d = defer<NodeInfo>();
    connectQueue.push({ conn: this, d });
    return d.promise;
  };
  NodeConnection.prototype.disconnect = function (this: NodeConnection): void {
    disconnectCounts.set(this, (disconnectCounts.get(this) ?? 0) + 1);
  };

  try {
    // Case 1: disconnectNode while activeConn.connect() is pending -> rejects with err.cancelled and calls disconnect()
    const n1 = addNode({
      name: "Conn-Cancel",
      endpoint: "http://127.0.0.1:18401",
      token: "tok-1",
      preferTransport: "auto",
    });
    createdIds.push(n1.id);

    const p1 = connectNode(n1.id);
    assert.equal(connectQueue.length, 1);
    const firstAttempt = connectQueue.shift()!;
    disconnectNode(n1.id);
    assert.equal(disconnectCounts.get(firstAttempt.conn), 1);

    firstAttempt.d.resolve(makeInfo("stale-host", "/stale"));
    await assert.rejects(
      p1,
      (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
    );
    assert.equal(disconnectCounts.get(firstAttempt.conn), 2);
    const rt1 = getNodeRuntime(n1.id);
    assert.ok(rt1);
    assert.equal(rt1.status, "disconnected");
    assert.equal(rt1.error, undefined);
    assert.equal(rt1.cwdInitialized, false);
    assert.equal(rt1.cwd, "/");

    // Case 2: superseded by a second connectNode while first connect() is pending -> first rejects, second stays intact
    const pOld = connectNode(n1.id);
    const oldAttempt = connectQueue.shift()!;
    disconnectNode(n1.id);
    const pNew = connectNode(n1.id);
    const newAttempt = connectQueue.shift()!;

    newAttempt.d.resolve(makeInfo("new-host", "/new-cwd"));
    const newInfo = await pNew;
    assert.equal(newInfo.hostname, "new-host");
    assert.equal(connections.get(n1.id), newAttempt.conn);
    assert.equal(rt1.cwd, "/new-cwd");

    oldAttempt.d.resolve(makeInfo("old-host", "/old-cwd"));
    await assert.rejects(
      pOld,
      (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
    );
    assert.equal(disconnectCounts.get(oldAttempt.conn), 2);
    assert.equal(disconnectCounts.get(newAttempt.conn) ?? 0, 0);
    assert.equal(connections.get(n1.id), newAttempt.conn);
    assert.equal(rt1.cwd, "/new-cwd");
    assert.equal(rt1.error, undefined);

    // Case 3: removeNode while activeConn.connect() is pending -> rejects and does not resurrect zombie runtime
    const n2 = addNode({
      name: "Conn-Remove",
      endpoint: "http://127.0.0.1:18402",
      token: "tok-2",
      preferTransport: "auto",
    });
    createdIds.push(n2.id);

    const pRemoved = connectNode(n2.id);
    const removedAttempt = connectQueue.shift()!;
    removeNode(n2.id);
    removedAttempt.d.resolve(makeInfo("removed-host", "/removed"));
    await assert.rejects(
      pRemoved,
      (err: unknown) => err instanceof Error && err.message === t("err.cancelled"),
    );
    assert.equal(disconnectCounts.get(removedAttempt.conn), 2);
    assert.equal(getNodeRuntime(n2.id), undefined);
  } finally {
    NodeConnection.prototype.connect = origConnect;
    NodeConnection.prototype.disconnect = origDisconnect;
    for (const id of createdIds) {
      connectingPromises.delete(id);
      connections.delete(id);
      removeNode(id);
    }
  }
});

test("nodeConn: refreshNodeInfo/reloadNode/confirmNodeReload guard existence and post-await settlement identity", async () => {
  const createdIds: string[] = [];
  const { runtimes } = useNodeStore();

  const makeInfo = (hostname: string): NodeInfo => ({
    node_id: hostname,
    hostname,
    os: "linux",
    arch: "amd64",
    version: "1.0.0",
    caps: [],
    limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
    uptime_sec: 42,
    cwd: "/srv",
    active_tasks: 0,
    active_xfers: 0,
  });

  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  }
  const defer = <T>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  try {
    const node = addNode({
      name: "Async-Guard",
      endpoint: "http://127.0.0.1:18403",
      token: "tok-guard",
      preferTransport: "auto",
    });
    createdIds.push(node.id);
    const rt = getNodeRuntime(node.id)!;

    // 1a) refreshNodeInfo interrupted by disconnectNode must NOT write "disconnected by user" to rt.error
    const fetchAbortD = defer<NodeInfo>();
    const connAbort = {
      status: "connected",
      fetchInfo: () => fetchAbortD.promise,
      disconnect: () => {
        fetchAbortD.reject(new Error("disconnected by user"));
      },
    } as unknown as NodeConnection;
    connections.set(node.id, connAbort);
    rt.status = "connected";
    rt.error = undefined;

    const refreshAbortP = refreshNodeInfo(node.id);
    disconnectNode(node.id);
    await assert.rejects(refreshAbortP, /disconnected by user/);
    assert.equal(rt.status, "disconnected");
    assert.equal(rt.error, undefined);

    // 1b) Stale refreshNodeInfo resolving after reconnect must NOT clobber new connection's rt.info/rt.rttMs
    const staleFetchD = defer<NodeInfo>();
    const connOldRefresh = {
      status: "connected",
      fetchInfo: () => staleFetchD.promise,
      disconnect: () => {},
    } as unknown as NodeConnection;
    const connNewRefresh = {
      status: "connected",
      fetchInfo: async () => makeInfo("new-info"),
      disconnect: () => {},
    } as unknown as NodeConnection;
    connections.set(node.id, connOldRefresh);
    rt.status = "connected";

    const staleRefreshP = refreshNodeInfo(node.id);
    connections.set(node.id, connNewRefresh);
    rt.info = makeInfo("new-info");
    rt.rttMs = 17;
    rt.error = undefined;

    staleFetchD.resolve(makeInfo("stale-info"));
    await staleRefreshP;
    assert.equal(rt.info?.hostname, "new-info");
    assert.equal(rt.rttMs, 17);
    assert.equal(rt.error, undefined);

    // 2a) Stale reloadNode settling after reconnect must NOT disconnect new conn or overwrite reload state
    const staleReloadD = defer<ReloadResult>();
    const connOldReload = {
      status: "connected",
      reload: () => staleReloadD.promise,
      disconnect: () => {},
    } as unknown as NodeConnection;
    let newConnDisconnects = 0;
    const connNewReload = {
      status: "connected",
      disconnect: () => {
        newConnDisconnects += 1;
      },
    } as unknown as NodeConnection;
    connections.set(node.id, connOldReload);
    rt.status = "connected";
    rt.reloadConfigPath = "/etc/current.json";
    rt.reloadConfirmDeadlineMs = undefined;

    const staleReloadP = reloadNode(node.id, { confirmTimeoutSec: 30 });
    connections.set(node.id, connNewReload);

    staleReloadD.resolve({
      ok: true,
      reloading: true,
      config_path: "/etc/stale.json",
      confirm_timeout_sec: 30,
      forced: false,
      active_tasks: 0,
      active_xfers: 0,
    });
    const reloadRes = await staleReloadP;
    assert.equal(reloadRes.config_path, "/etc/stale.json");
    assert.equal(newConnDisconnects, 0);
    assert.equal(connections.get(node.id), connNewReload);
    assert.equal(rt.reloadConfigPath, "/etc/current.json");
    assert.equal(rt.reloadConfirmDeadlineMs, undefined);

    // 2b) Stale confirmNodeReload settling after reconnect must NOT clear new reloadConfirmDeadlineMs
    const staleConfirmD = defer<ConfirmReloadResult>();
    const connOldConfirm = {
      status: "connected",
      confirmReload: () => staleConfirmD.promise,
      disconnect: () => {},
    } as unknown as NodeConnection;
    const connNewConfirm = {
      status: "connected",
      disconnect: () => {},
    } as unknown as NodeConnection;
    connections.set(node.id, connOldConfirm);
    const nextDeadline = Date.now() + 60_000;

    const staleConfirmP = confirmNodeReload(node.id);
    connections.set(node.id, connNewConfirm);
    rt.reloadConfirmDeadlineMs = nextDeadline;

    staleConfirmD.resolve({ ok: true, confirmed: true, reload_count: 1 });
    const confirmRes = await staleConfirmP;
    assert.equal(confirmRes.confirmed, true);
    assert.equal(rt.reloadConfirmDeadlineMs, nextDeadline);

    // 3) Settling after removeNode & calling APIs on deleted node must NOT create zombie runtimes[id]
    const rmNode = addNode({
      name: "Removed-Midflight",
      endpoint: "http://127.0.0.1:18404",
      token: "tok-rm",
      preferTransport: "auto",
    });
    createdIds.push(rmNode.id);
    const rmReloadD = defer<ReloadResult>();
    const rmConfirmD = defer<ConfirmReloadResult>();
    const rmConn = {
      status: "connected",
      reload: () => rmReloadD.promise,
      confirmReload: () => rmConfirmD.promise,
      disconnect: () => {},
    } as unknown as NodeConnection;
    connections.set(rmNode.id, rmConn);
    getNodeRuntime(rmNode.id)!.status = "connected";

    const rmReloadP = reloadNode(rmNode.id, { confirmTimeoutSec: 15 });
    const rmConfirmP = confirmNodeReload(rmNode.id);
    removeNode(rmNode.id);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, rmNode.id), false);

    rmReloadD.resolve({
      ok: true,
      reloading: true,
      config_path: "/etc/deleted.json",
      confirm_timeout_sec: 15,
      forced: false,
      active_tasks: 0,
      active_xfers: 0,
    });
    rmConfirmD.resolve({ ok: true, confirmed: true, reload_count: 2 });
    await rmReloadP;
    await rmConfirmP;
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, rmNode.id), false);

    // Direct calls on deleted node even with a stale connected entry in connections must reject without creating runtime
    const deletedId = "deleted-node-zombie-check";
    connections.set(deletedId, {
      status: "connected",
      fetchInfo: async () => makeInfo("zombie"),
      reload: async () => ({
        ok: true,
        reloading: true,
        config_path: "",
        confirm_timeout_sec: 0,
        forced: false,
        active_tasks: 0,
        active_xfers: 0,
      }),
      confirmReload: async () => ({ ok: true, confirmed: false, reload_count: 0 }),
      disconnect: () => {},
    } as unknown as NodeConnection);
    try {
      await assert.rejects(refreshNodeInfo(deletedId), /node not found/);
      await assert.rejects(reloadNode(deletedId), /node not found/);
      await assert.rejects(confirmNodeReload(deletedId), /node not found/);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, deletedId), false);
    } finally {
      connections.delete(deletedId);
    }
  } finally {
    for (const id of createdIds) {
      connectingPromises.delete(id);
      connections.delete(id);
      removeNode(id);
    }
  }
});

test("nodeTransfer: guard deleted nodes at entry and post-connect abort/delete races", async () => {
  const createdIds: string[] = [];
  const { runtimes, recentPathsMap } = useNodeStore();
  const origConnect = NodeConnection.prototype.connect;
  const origDisconnect = NodeConnection.prototype.disconnect;
  const origPutFile = NodeConnection.prototype.putFile;
  const origGetFile = NodeConnection.prototype.getFile;

  const makeInfo = (hostname: string): NodeInfo => ({
    node_id: hostname,
    hostname,
    os: "linux",
    arch: "amd64",
    version: "1.0.0",
    caps: ["files"],
    limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
    uptime_sec: 10,
    cwd: "/tmp",
    active_tasks: 0,
    active_xfers: 0,
  });

  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  }
  const defer = <T>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const makeFakeSink = () => {
    let abortCalls = 0;
    const sink: FileSink = {
      isSeekable: false,
      bytesWritten: 0,
      write: async () => {},
      truncateAndSeek: async () => {},
      close: async () => {},
      abort: async () => {
        abortCalls += 1;
      },
    };
    return { sink, getAbortCalls: () => abortCalls };
  };

  const connectQueue: Array<{ conn: NodeConnection; d: Deferred<NodeInfo> }> = [];
  let putFileCalls = 0;
  let getFileCalls = 0;

  NodeConnection.prototype.connect = function (this: NodeConnection): Promise<NodeInfo> {
    const d = defer<NodeInfo>();
    connectQueue.push({ conn: this, d });
    return d.promise;
  };
  NodeConnection.prototype.disconnect = function (): void {};
  NodeConnection.prototype.putFile = async function () {
    putFileCalls += 1;
    throw new Error("putFile should not be invoked");
  };
  NodeConnection.prototype.getFile = async function () {
    getFileCalls += 1;
    throw new Error("getFile should not be invoked");
  };

  const sampleFile = new File([new Uint8Array([1, 2, 3, 4])], "payload.bin");

  try {
    // 1) Calling upload/download/clearCompletedTransfers on deleted node must not create zombie state or leak File/sink
    const ghostId = "deleted-transfer-node-check";
    const ghostUp = await uploadFileToNode(ghostId, sampleFile, {
      remotePath: "/tmp/ghost-up.bin",
      overwrite: true,
    });
    assert.equal(ghostUp.phase, "error");
    assert.equal(ghostUp.error, t("err.nodeDeleted"));
    assert.equal(ghostUp.canRetry, false);
    assert.equal(hasUploadFileRef(ghostUp.id), false);
    assert.equal(transferAborters.has(ghostUp.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, ghostId), false);

    const ghostSink = makeFakeSink();
    const ghostDn = await downloadFileFromNode(ghostId, {
      remotePath: "/tmp/ghost-dn.bin",
      sink: ghostSink.sink,
    });
    assert.equal(ghostDn.record.phase, "error");
    assert.equal(ghostDn.record.error, t("err.nodeDeleted"));
    assert.equal(ghostDn.record.canRetry, false);
    assert.equal(ghostSink.getAbortCalls(), 1);
    assert.equal(transferAborters.has(ghostDn.record.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, ghostId), false);

    clearCompletedTransfers(ghostId);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, ghostId), false);
    assert.equal(connectQueue.length, 0);
    assert.equal(putFileCalls, 0);
    assert.equal(getFileCalls, 0);

    // 2) Aborting upload/download while connectNode is pending must skip putFile/getFile and settle cleanly
    const n1 = addNode({
      name: "Xfer-Cancel",
      endpoint: "http://127.0.0.1:18501",
      token: "tok-xfer-1",
      preferTransport: "auto",
    });
    createdIds.push(n1.id);

    const upCancelP = uploadFileToNode(n1.id, sampleFile, {
      remotePath: "/tmp/cancel-up.bin",
      overwrite: true,
    });
    assert.equal(connectQueue.length, 1);
    const upRecInFlight = getNodeRuntime(n1.id)!.transfers[0];
    assert.ok(upRecInFlight);
    abortTransfer(upRecInFlight.id);
    connectQueue.shift()!.d.resolve(makeInfo("xfer-cancel"));
    const upCancelled = await upCancelP;
    assert.equal(putFileCalls, 0);
    assert.equal(upCancelled.phase, "error");
    assert.equal(upCancelled.error, t("err.cancelled"));
    assert.ok(upCancelled.finishedAt !== undefined);
    assert.equal(upCancelled.canRetry, true);
    assert.equal(hasUploadFileRef(upCancelled.id), true);
    assert.equal(transferAborters.has(upCancelled.id), false);

    disconnectNode(n1.id);
    const dnCancelSink = makeFakeSink();
    const dnCancelP = downloadFileFromNode(n1.id, {
      remotePath: "/tmp/cancel-dn.bin",
      sink: dnCancelSink.sink,
    });
    assert.equal(connectQueue.length, 1);
    const dnRecInFlight = getNodeRuntime(n1.id)!.transfers[0];
    assert.ok(dnRecInFlight);
    abortTransfer(dnRecInFlight.id);
    connectQueue.shift()!.d.resolve(makeInfo("xfer-cancel"));
    const dnCancelled = await dnCancelP;
    assert.equal(getFileCalls, 0);
    assert.equal(dnCancelled.record.phase, "error");
    assert.equal(dnCancelled.record.error, t("err.cancelled"));
    assert.ok(dnCancelled.record.finishedAt !== undefined);
    assert.equal(dnCancelSink.getAbortCalls(), 1);
    assert.equal(transferAborters.has(dnCancelled.record.id), false);

    // 3a) Deleting node while connectNode is pending -> rejects cleanly without invoking putFile/getFile or leaking refs
    const n2 = addNode({
      name: "Xfer-Remove-Up",
      endpoint: "http://127.0.0.1:18502",
      token: "tok-xfer-2",
      preferTransport: "auto",
    });
    createdIds.push(n2.id);

    const upRmP = uploadFileToNode(n2.id, sampleFile, {
      remotePath: "/tmp/rm-up.bin",
      overwrite: true,
    });
    assert.equal(connectQueue.length, 1);
    removeNode(n2.id);
    connectQueue.shift()!.d.resolve(makeInfo("xfer-rm-up"));
    const upRm = await upRmP;
    assert.equal(putFileCalls, 0);
    assert.equal(upRm.phase, "error");
    assert.equal(upRm.canRetry, false);
    assert.equal(hasUploadFileRef(upRm.id), false);
    assert.equal(transferAborters.has(upRm.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n2.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n2.id), false);

    const n3 = addNode({
      name: "Xfer-Remove-Dn",
      endpoint: "http://127.0.0.1:18503",
      token: "tok-xfer-3",
      preferTransport: "auto",
    });
    createdIds.push(n3.id);

    const dnRmSink = makeFakeSink();
    const dnRmP = downloadFileFromNode(n3.id, {
      remotePath: "/tmp/rm-dn.bin",
      sink: dnRmSink.sink,
    });
    assert.equal(connectQueue.length, 1);
    removeNode(n3.id);
    connectQueue.shift()!.d.resolve(makeInfo("xfer-rm-dn"));
    const dnRm = await dnRmP;
    assert.equal(getFileCalls, 0);
    assert.equal(dnRm.record.phase, "error");
    assert.equal(dnRm.record.canRetry, false);
    assert.equal(dnRmSink.getAbortCalls(), 1);
    assert.equal(transferAborters.has(dnRm.record.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n3.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n3.id), false);

    // 3b) Deleting node in the microtask right after connectNode resolves -> hits post-connect nodeDeleted guard directly
    const n4 = addNode({
      name: "Xfer-PostConnect-Remove-Up",
      endpoint: "http://127.0.0.1:18504",
      token: "tok-xfer-4",
      preferTransport: "auto",
    });
    createdIds.push(n4.id);

    const inflightUp = connectNode(n4.id);
    assert.equal(connectQueue.length, 1);
    void inflightUp.then(() => removeNode(n4.id));
    const upPostRmP = uploadFileToNode(n4.id, sampleFile, {
      remotePath: "/tmp/post-rm-up.bin",
      overwrite: true,
    });
    connectQueue.shift()!.d.resolve(makeInfo("xfer-post-rm-up"));
    const upPostRm = await upPostRmP;
    assert.equal(putFileCalls, 0);
    assert.equal(upPostRm.phase, "error");
    assert.equal(upPostRm.error, t("err.nodeDeleted"));
    assert.equal(upPostRm.canRetry, false);
    assert.equal(hasUploadFileRef(upPostRm.id), false);
    assert.equal(transferAborters.has(upPostRm.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n4.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n4.id), false);

    const n5 = addNode({
      name: "Xfer-PostConnect-Remove-Dn",
      endpoint: "http://127.0.0.1:18505",
      token: "tok-xfer-5",
      preferTransport: "auto",
    });
    createdIds.push(n5.id);

    const inflightDn = connectNode(n5.id);
    assert.equal(connectQueue.length, 1);
    void inflightDn.then(() => removeNode(n5.id));
    const dnPostRmSink = makeFakeSink();
    const dnPostRmP = downloadFileFromNode(n5.id, {
      remotePath: "/tmp/post-rm-dn.bin",
      sink: dnPostRmSink.sink,
    });
    connectQueue.shift()!.d.resolve(makeInfo("xfer-post-rm-dn"));
    const dnPostRm = await dnPostRmP;
    assert.equal(getFileCalls, 0);
    assert.equal(dnPostRm.record.phase, "error");
    assert.equal(dnPostRm.record.error, t("err.nodeDeleted"));
    assert.equal(dnPostRm.record.canRetry, false);
    assert.equal(dnPostRmSink.getAbortCalls(), 1);
    assert.equal(transferAborters.has(dnPostRm.record.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, n5.id), false);
    assert.equal(Object.prototype.hasOwnProperty.call(recentPathsMap, n5.id), false);
  } finally {
    NodeConnection.prototype.connect = origConnect;
    NodeConnection.prototype.disconnect = origDisconnect;
    NodeConnection.prototype.putFile = origPutFile;
    NodeConnection.prototype.getFile = origGetFile;
    for (const id of createdIds) {
      connectingPromises.delete(id);
      connections.delete(id);
      removeNode(id);
    }
  }
});

test("importNodesJson merge only preserves secrets when normalized target and transport match", () => {
  const { nodes } = useNodeStore();
  const map = new Map<string, string>();
  const originalStorage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
    configurable: true,
    writable: true,
  });

  const createdIds: string[] = [];
  const attachFakeConn = (nodeId: string): { calls: () => number } => {
    let disconnectCalls = 0;
    connections.set(nodeId, {
      disconnect() {
        disconnectCalls += 1;
      },
    } as unknown as NodeConnection);
    ensureRuntime(nodeId).status = "connected";
    return { calls: () => disconnectCalls };
  };

  try {
    // 1) Direct node: metadata-only merge keeps token, tokenStorage, and active connection
    const direct = addNode({
      name: "Direct-Secret",
      endpoint: "http://127.0.0.1:18601",
      token: "direct-secret-tok",
      tokenStorage: "local",
      preferTransport: "auto",
    });
    createdIds.push(direct.id);
    const directConn1 = attachFakeConn(direct.id);

    const resSameDirect = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-Renamed",
            group: "ops",
            endpoint: "http://127.0.0.1:18601",
            token: "",
            preferTransport: "auto",
          },
        ],
      }),
      "merge",
    );
    assert.equal(resSameDirect.updated, 1);
    assert.equal(direct.token, "direct-secret-tok");
    assert.equal(direct.tokenStorage, "local");
    assert.equal(directConn1.calls(), 0);

    // Normalized equivalent endpoint (host case / default port / trailing slash) still preserves token
    const resNormDirect = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-Norm",
            endpoint: "127.0.0.1:18601/",
            token: "",
            preferTransport: "auto",
          },
        ],
      }),
      "merge",
    );
    assert.equal(resNormDirect.updated, 1);
    assert.equal(direct.token, "direct-secret-tok");
    assert.equal(direct.tokenStorage, "local");

    // Changing endpoint host/port must NOT inherit existing token, clears persisted token, and disconnects
    const directConn2 = attachFakeConn(direct.id);
    const resChangedHost = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-Evil",
            endpoint: "http://10.9.9.9:18601",
            token: "",
            preferTransport: "auto",
          },
        ],
      }),
      "merge",
    );
    assert.equal(resChangedHost.updated, 1);
    assert.equal(direct.token, "");
    assert.equal(direct.tokenStorage, "memory");
    assert.equal(direct.rememberToken, false);
    assert.equal(directConn2.calls(), 1);
    const persistedAfterHostChange = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
      Record<string, unknown>
    >;
    assert.equal(
      persistedAfterHostChange.find((n) => n.id === direct.id)?.token,
      "",
    );

    // Changing scheme (http -> https) or preferTransport (auto -> http) must NOT inherit token
    updateNode(direct.id, { token: "re-entered-tok", tokenStorage: "local" });
    const directConn3 = attachFakeConn(direct.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-Scheme",
            endpoint: "https://10.9.9.9:18601",
            token: "",
            preferTransport: "auto",
          },
        ],
      }),
      "merge",
    );
    assert.equal(direct.token, "");
    assert.equal(directConn3.calls(), 1);

    updateNode(direct.id, { token: "re-entered-tok-2", tokenStorage: "local" });
    const directConn4 = attachFakeConn(direct.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-Pref",
            endpoint: "https://10.9.9.9:18601",
            token: "",
            preferTransport: "http",
          },
        ],
      }),
      "merge",
    );
    assert.equal(direct.token, "");
    assert.equal(directConn4.calls(), 1);

    // Explicit new token on changed endpoint is applied with memory storage
    updateNode(direct.id, { token: "old-tok-before-explicit", tokenStorage: "local" });
    const directConn5 = attachFakeConn(direct.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: direct.id,
            name: "Direct-New-Tok",
            endpoint: "http://10.9.9.10:18601",
            token: "explicit-new-tok",
            preferTransport: "http",
          },
        ],
      }),
      "merge",
    );
    assert.equal(direct.token, "explicit-new-tok");
    assert.equal(direct.tokenStorage, "memory");
    assert.equal(directConn5.calls(), 1);

    // 2) MQTT node: same broker/prefix/nodeId preserves token and mqttPassword
    const mqtt = addNode({
      name: "MQTT-Secret",
      endpoint: "wss://broker-a.example.com:8084/mqtt",
      token: "mqtt-node-tok",
      tokenStorage: "local",
      preferTransport: "mqtt",
      mqttNodeId: "agent-1",
      mqttPrefix: "opslet",
      mqttUsername: "alice",
      mqttPassword: "alice-broker-pass",
    });
    createdIds.push(mqtt.id);

    const resSameMqtt = importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-Renamed",
            group: "edge",
            endpoint: "wss://BROKER-A.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "agent-1",
            mqttUsername: "alice",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(resSameMqtt.updated, 1);
    assert.equal(mqtt.token, "mqtt-node-tok");
    assert.equal(mqtt.mqttPassword, "alice-broker-pass");
    assert.equal(mqtt.tokenStorage, "local");

    // Same MQTT target with changed username preserves agent token but clears mqttPassword and disconnects
    const mqttConnUser = attachFakeConn(mqtt.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-User-Changed",
            endpoint: "wss://broker-a.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "agent-1",
            mqttPrefix: "opslet",
            mqttUsername: "bob",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mqtt.token, "mqtt-node-tok");
    assert.equal(mqtt.mqttUsername, "bob");
    assert.equal(mqtt.mqttPassword, "");
    assert.equal(mqttConnUser.calls(), 1);

    // Changing MQTT broker URL must clear BOTH token and mqttPassword and disconnect
    updateNode(mqtt.id, {
      token: "mqtt-node-tok",
      mqttUsername: "alice",
      mqttPassword: "alice-broker-pass",
      tokenStorage: "local",
    });
    const mqttConnBroker = attachFakeConn(mqtt.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-Evil-Broker",
            endpoint: "wss://evil-broker.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "agent-1",
            mqttPrefix: "opslet",
            mqttUsername: "alice",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mqtt.token, "");
    assert.equal(mqtt.mqttPassword, "");
    assert.equal(mqtt.tokenStorage, "memory");
    assert.equal(mqttConnBroker.calls(), 1);
    const persistedAfterBrokerChange = JSON.parse(map.get("opslet.nodes.v1") ?? "[]") as Array<
      Record<string, unknown>
    >;
    const persistedMqtt = persistedAfterBrokerChange.find((n) => n.id === mqtt.id);
    assert.equal(persistedMqtt?.token, "");
    assert.equal(persistedMqtt?.mqttPassword, "");

    // Changing mqttNodeId on the same broker must clear BOTH token and mqttPassword and disconnect
    updateNode(mqtt.id, {
      token: "mqtt-node-tok-2",
      mqttPassword: "alice-broker-pass-2",
      tokenStorage: "local",
    });
    const mqttConnNodeId = attachFakeConn(mqtt.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-NodeId-Changed",
            endpoint: "wss://evil-broker.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "agent-2",
            mqttPrefix: "opslet",
            mqttUsername: "alice",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mqtt.token, "");
    assert.equal(mqtt.mqttPassword, "");
    assert.equal(mqttConnNodeId.calls(), 1);

    // Changing mqttPrefix on the same broker/nodeId must clear BOTH token and mqttPassword and disconnect
    updateNode(mqtt.id, {
      token: "mqtt-node-tok-3",
      mqttPassword: "alice-broker-pass-3",
      tokenStorage: "local",
    });
    const mqttConnPrefix = attachFakeConn(mqtt.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-Prefix-Changed",
            endpoint: "wss://evil-broker.example.com:8084/mqtt",
            token: "",
            preferTransport: "mqtt",
            mqttNodeId: "agent-2",
            mqttPrefix: "other/opslet",
            mqttUsername: "alice",
            mqttPassword: "",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mqtt.token, "");
    assert.equal(mqtt.mqttPassword, "");
    assert.equal(mqttConnPrefix.calls(), 1);

    // Switching transport from mqtt to direct must clear token and mqttPassword and disconnect
    updateNode(mqtt.id, {
      token: "mqtt-node-tok-4",
      mqttPassword: "alice-broker-pass-4",
      tokenStorage: "local",
    });
    const mqttConnSwitch = attachFakeConn(mqtt.id);
    importNodesJson(
      JSON.stringify({
        nodes: [
          {
            id: mqtt.id,
            name: "MQTT-To-Direct",
            endpoint: "http://10.9.9.11:18601",
            token: "",
            preferTransport: "auto",
          },
        ],
      }),
      "merge",
    );
    assert.equal(mqtt.token, "");
    assert.equal(mqtt.mqttPassword, "");
    assert.equal(mqttConnSwitch.calls(), 1);
    assert.ok(nodes.value.some((n) => n.id === mqtt.id));
  } finally {
    for (const id of createdIds) {
      connections.delete(id);
      removeNode(id);
    }
    if (originalStorage === undefined) {
      delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalStorage,
        configurable: true,
        writable: true,
      });
    }
  }
});

test("runSessionCommand checks node existence and runtime identity across replace import", async () => {
  const { runtimes } = useNodeStore();
  const createdIds: string[] = [];
  const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  try {
    // 1) Calling runSessionCommand on a missing/deleted node must not create a zombie runtime or write fullLogs
    const missingId = "deleted-exec-node-017";
    const missingCmd = await runSessionCommand(missingId, {
      source: "echo should-not-run",
      isScript: false,
    });
    assert.equal(missingCmd.status, "error");
    assert.equal(missingCmd.segments.length, 0);
    assert.equal(getNodeRuntime(missingId), undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, missingId), false);
    assert.equal(fullLogs.has(missingCmd.id), false);

    const missingEnv = await runSessionCommand(missingId, {
      source: "export FOO=bar",
      isScript: false,
    });
    assert.equal(missingEnv.status, "error");
    assert.equal(getNodeRuntime(missingId), undefined);
    assert.equal(fullLogs.has(missingEnv.id), false);

    // 2) Running command + armed 50ms flushTimer + disconnect rejection during same-ID replace import must not leak fullLogs
    const node = addNode({
      name: "Exec-Replace-Node",
      endpoint: "http://10.9.9.20:18601",
      token: "tok-exec-017",
      preferTransport: "auto",
    });
    createdIds.push(node.id);
    const oldRt = getNodeRuntime(node.id)!;
    oldRt.autoTrackPwd = false;

    let capturedOnStdout: ((text: string) => void) | undefined;
    let capturedOnStderr: ((text: string) => void) | undefined;
    let activeHandle: RemoteExecHandle | null = null;
    connections.set(node.id, {
      status: "connected",
      spawnExec: async (opts: {
        onStdout?: (text: string) => void;
        onStderr?: (text: string) => void;
      }) => {
        capturedOnStdout = opts.onStdout;
        capturedOnStderr = opts.onStderr;
        activeHandle = new RemoteExecHandle({
          taskId: "t-replace-017",
          streamId: 1,
          transport: "ws",
          rpcFn: async () => ({}),
          expectEofFrame: true,
        });
        return activeHandle;
      },
      disconnect: () => {
        activeHandle?.onDisconnect("connection closed");
      },
    } as unknown as NodeConnection);

    const rec = await runSessionCommand(node.id, {
      source: "tail -f /var/log/syslog",
      isScript: false,
    });
    // Queue output into pendingChunks and arm the 50ms flushTimer
    capturedOnStdout?.("buffered-before-replace\n");
    capturedOnStderr?.("stderr-before-replace\n");

    // Replace import preserving the exact same node id
    const backupJson = exportNodesJson(false);
    importNodesJson(backupJson, "replace");

    const newRt = getNodeRuntime(node.id);
    assert.ok(newRt);
    assert.ok(newRt !== oldRt);
    assert.equal(fullLogs.has(rec.id), false);

    // Simulate late stream callbacks and wait for microtasks + 50ms flushTimer to settle
    capturedOnStdout?.("late-stdout-after-replace\n");
    capturedOnStderr?.("late-stderr-after-replace\n");
    await waitMs(80);

    assert.equal(fullLogs.has(rec.id), false);
    assert.equal(getFullExecLog(rec.id), "");
    assert.equal(newRt.execRecords.length, 0);

    // 3) spawnExec resolving after same-ID replace import must kill orphan handle and not leak fullLogs
    const rtBeforeSpawn = getNodeRuntime(node.id)!;
    rtBeforeSpawn.autoTrackPwd = false;
    let resolveSpawn!: (h: RemoteExecHandle) => void;
    let spawnStdout: ((text: string) => void) | undefined;
    let orphanKilled = false;
    connections.set(node.id, {
      status: "connected",
      spawnExec: (opts: { onStdout?: (text: string) => void }) => {
        spawnStdout = opts.onStdout;
        return new Promise<RemoteExecHandle>((resolve) => {
          resolveSpawn = resolve;
        });
      },
      disconnect: () => {},
    } as unknown as NodeConnection);

    const spawnRecPromise = runSessionCommand(node.id, {
      source: "sleep 10",
      isScript: false,
    });
    await Promise.resolve();
    spawnStdout?.("early-spawn-chunk\n");

    importNodesJson(exportNodesJson(false), "replace");
    assert.ok(getNodeRuntime(node.id) !== rtBeforeSpawn);

    const orphanHandle = new RemoteExecHandle({
      taskId: "t-orphan-017",
      streamId: 2,
      transport: "ws",
      rpcFn: async (op) => {
        if (op === "exec.kill") orphanKilled = true;
        return {};
      },
      expectEofFrame: true,
    });
    resolveSpawn(orphanHandle);
    const spawnRec = await spawnRecPromise;
    await waitMs(80);

    assert.equal(orphanKilled, true);
    assert.equal(fullLogs.has(spawnRec.id), false);
    assert.equal(getFullExecLog(spawnRec.id), "");

    // 4) connectNode rejecting after same-ID replace import must not write error segment into fullLogs
    const rtBeforeConnect = getNodeRuntime(node.id)!;
    let rejectConnect!: (err: Error) => void;
    const pendingConnect = new Promise<NodeInfo>((_resolve, reject) => {
      rejectConnect = reject;
    });
    connections.delete(node.id);
    connectingPromises.set(node.id, pendingConnect);

    const connRecPromise = runSessionCommand(node.id, {
      source: "uname -a",
      isScript: false,
    });
    await Promise.resolve();

    importNodesJson(exportNodesJson(false), "replace");
    assert.ok(getNodeRuntime(node.id) !== rtBeforeConnect);

    rejectConnect(new Error("connect aborted by replace"));
    const connRec = await connRecPromise;
    assert.equal(fullLogs.has(connRec.id), false);
    assert.equal(getFullExecLog(connRec.id), "");
  } finally {
    for (const id of createdIds) {
      connectingPromises.delete(id);
      connections.delete(id);
      removeNode(id);
    }
  }
});

test("selectedRuntime is pure read-only and never resurrects deleted or unknown runtimes", () => {
  const { runtimes, selectedNodeId, selectedRuntime } = useNodeStore();
  const prevSelectedId = selectedNodeId.value;
  const createdIds: string[] = [];
  let stopSyncWatch: (() => void) | null = null;
  const readSelectedRuntime = () => selectedRuntime.value;

  try {
    // Unknown, stale, or forbidden node IDs must return null without mutating runtimes
    for (const id of ["node-unknown-018", "__proto__", "toLocaleString", "__v_raw"]) {
      selectedNodeId.value = id;
      assert.equal(readSelectedRuntime(), null);
      assert.equal(Object.prototype.hasOwnProperty.call(runtimes, id), false);
    }

    // Reactive tracking: pointing selectedNodeId to a not-yet-imported ID stays null,
    // then updates automatically once that node is imported
    const lateId = "node-late-import-018";
    selectedNodeId.value = lateId;
    assert.equal(readSelectedRuntime(), null);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, lateId), false);

    importNodesJson(
      JSON.stringify([{ id: lateId, name: "Late-018", endpoint: "http://127.0.0.1:18398" }]),
      "merge",
    );
    createdIds.push(lateId);
    assert.equal(readSelectedRuntime(), getNodeRuntime(lateId));
    assert.equal(readSelectedRuntime()?.status, "disconnected");

    // Normal addNode & selectNode switching preserves reactive runtime reference
    const nodeA = addNode({
      name: "Sel-A-018",
      endpoint: "http://127.0.0.1:18399",
      token: "tok-a",
      preferTransport: "auto",
    });
    const nodeB = addNode({
      name: "Sel-B-018",
      endpoint: "http://127.0.0.1:18400",
      token: "tok-b",
      preferTransport: "auto",
    });
    createdIds.push(nodeA.id, nodeB.id);

    selectNode(nodeA.id);
    assert.equal(readSelectedRuntime(), getNodeRuntime(nodeA.id));
    runtimes[nodeA.id].status = "connected";
    assert.equal(readSelectedRuntime()?.status, "connected");

    selectNode(nodeB.id);
    assert.equal(readSelectedRuntime(), getNodeRuntime(nodeB.id));
    assert.equal(readSelectedRuntime()?.status, "disconnected");

    // Deleting the currently selected node while a synchronous watcher reads selectedRuntime
    // between `delete runtimes[id]` and `selectedNodeId` update must NOT resurrect runtimes[id]
    selectNode(nodeA.id);
    const observed: Array<{ selectedId: string | null; hasOwnRuntime: boolean; isNull: boolean }> = [];
    stopSyncWatch = watch(
      selectedRuntime,
      (rt) => {
        observed.push({
          selectedId: selectedNodeId.value,
          hasOwnRuntime: Object.prototype.hasOwnProperty.call(runtimes, nodeA.id),
          isNull: rt === null,
        });
      },
      { flush: "sync" },
    );

    removeNode(nodeA.id);
    stopSyncWatch();
    stopSyncWatch = null;

    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, nodeA.id), false);
    assert.ok(
      observed.some((e) => e.selectedId === nodeA.id && e.isNull && !e.hasOwnRuntime),
      "sync watcher during removeNode should observe null selectedRuntime without resurrecting runtimes[id]",
    );
    assert.ok(selectedNodeId.value !== nodeA.id);
    assert.equal(
      readSelectedRuntime(),
      selectedNodeId.value ? (getNodeRuntime(selectedNodeId.value) ?? null) : null,
    );

    // Re-reading selectedRuntime with the deleted ID explicitly restored must still stay pure
    selectedNodeId.value = nodeA.id;
    assert.equal(readSelectedRuntime(), null);
    assert.equal(Object.prototype.hasOwnProperty.call(runtimes, nodeA.id), false);
  } finally {
    if (stopSyncWatch) {
      stopSyncWatch();
    }
    for (const id of createdIds) {
      removeNode(id);
    }
    selectedNodeId.value = prevSelectedId;
  }
});

test("runBatchCommand history eviction preserves active batches and trims completed ones", async () => {
  const prevBatchRecords = [...batchRecords.value];
  batchRecords.value = [];
  const node = addNode({
    name: "Batch-Exec-019",
    endpoint: "http://127.0.0.1:18419",
    token: "tok-019",
    preferTransport: "auto",
  });

  const pendingFinishers = new Map<string, () => void>();
  const makeHandle = (cmd: string): RemoteExecHandle => {
    const done = new Promise<{
      exitCode: number;
      reason: string;
      durationMs: number;
      truncated: boolean;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      const finish = () =>
        resolve({
          exitCode: 0,
          reason: "exit",
          durationMs: 1,
          truncated: false,
          stdout: "",
          stderr: "",
        });
      if (cmd.startsWith("hold:")) {
        pendingFinishers.set(cmd, finish);
      } else {
        finish();
      }
    });
    return {
      wait: () => done,
      kill: async () => ({}),
      onDisconnect: () => {},
    } as unknown as RemoteExecHandle;
  };

  try {
    connections.set(node.id, {
      status: "connected",
      spawnExec: async (opts: { cmd?: string }) => makeHandle(opts.cmd ?? ""),
      disconnect: () => {},
    } as unknown as NodeConnection);

    // 1) Long-running first batch must not be evicted by > MAX_BATCH_RECORDS fast batches;
    //    the oldest completed batch is evicted instead.
    const slowPromise = runBatchCommand([node.id], "hold:slow-0", false);
    const slowId = batchRecords.value[0].id;
    const fastIds: string[] = [];
    for (let i = 1; i <= MAX_BATCH_RECORDS; i += 1) {
      const rec = await runBatchCommand([node.id], `fast:${i}`, false);
      fastIds.push(rec.id);
    }

    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
    assert.ok(
      batchRecords.value.some((b) => b.id === slowId && b.results[0].status === "running"),
      "active batch must remain in batchRecords",
    );
    assert.equal(
      batchRecords.value.some((b) => b.id === fastIds[0]),
      false,
      "oldest completed batch should be evicted first",
    );
    assert.ok(
      batchRecords.value.some((b) => b.id === fastIds[1]),
      "newer completed batches should remain",
    );

    pendingFinishers.get("hold:slow-0")!();
    const slowDone = await slowPromise;
    assert.equal(slowDone.results[0].status, "exited");
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);

    // 2) When all batches are active, list may temporarily exceed MAX_BATCH_RECORDS,
    //    then trims oldest completed batches back to cap as they finish.
    batchRecords.value = [];
    pendingFinishers.clear();
    const totalActive = MAX_BATCH_RECORDS + 2;
    const activePromises: Promise<unknown>[] = [];
    const activeIds: string[] = [];
    for (let i = 0; i < totalActive; i += 1) {
      activePromises.push(runBatchCommand([node.id], `hold:all-${i}`, false));
      activeIds.push(batchRecords.value[0].id);
    }
    assert.equal(batchRecords.value.length, totalActive);

    pendingFinishers.get("hold:all-0")!();
    await activePromises[0];
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS + 1);
    assert.equal(batchRecords.value.some((b) => b.id === activeIds[0]), false);

    pendingFinishers.get("hold:all-1")!();
    await activePromises[1];
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
    assert.equal(batchRecords.value.some((b) => b.id === activeIds[1]), false);

    for (let i = 2; i < totalActive; i += 1) {
      pendingFinishers.get(`hold:all-${i}`)!();
    }
    await Promise.all(activePromises);
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
    assert.ok(batchRecords.value.some((b) => b.id === activeIds[2]));

    // 3) When MAX_BATCH_RECORDS older batches are active and a newest batch (index 0) finishes first,
    //    index 0 must not be self-evicted; once an older batch finishes, that oldest completed batch is evicted.
    batchRecords.value = [];
    pendingFinishers.clear();
    const olderPromises: Promise<unknown>[] = [];
    const olderIds: string[] = [];
    for (let i = 0; i < MAX_BATCH_RECORDS; i += 1) {
      olderPromises.push(runBatchCommand([node.id], `hold:older-${i}`, false));
      olderIds.push(batchRecords.value[0].id);
    }
    const newestFast = await runBatchCommand([node.id], "fast:newest-first", false);
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS + 1);
    assert.equal(batchRecords.value[0].id, newestFast.id);

    pendingFinishers.get("hold:older-0")!();
    await olderPromises[0];
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
    assert.equal(batchRecords.value.some((b) => b.id === olderIds[0]), false);
    assert.equal(batchRecords.value[0].id, newestFast.id);

    for (let i = 1; i < MAX_BATCH_RECORDS; i += 1) {
      pendingFinishers.get(`hold:older-${i}`)!();
    }
    await Promise.all(olderPromises);
    assert.equal(batchRecords.value.length, MAX_BATCH_RECORDS);
    assert.equal(batchRecords.value[0].id, newestFast.id);
  } finally {
    for (const finish of pendingFinishers.values()) {
      finish();
    }
    connections.delete(node.id);
    removeNode(node.id);
    batchRecords.value = prevBatchRecords;
  }
});

test("uploadFileToMultipleNodes history eviction preserves active and retrying batches and keeps file refs intact", async () => {
  const prevBatchTransfers = [...batchTransfers.value];
  const prevBatchFiles = new Map(batchUploadFiles);
  batchTransfers.value = [];
  batchUploadFiles.clear();

  const node = addNode({
    name: "Batch-Xfer-019",
    endpoint: "http://127.0.0.1:18420",
    token: "tok-xfer-019",
    preferTransport: "auto",
  });

  type UploadDecision = {
    resolve: () => void;
    reject: (msg: string) => void;
  };
  const pendingUploads = new Map<string, UploadDecision>();
  const makeFile = (name: string) => new File(["payload"], name);

  try {
    connections.set(node.id, {
      status: "connected",
      putFile: (file: File, opts: { remotePath: string }) => {
        const key = opts.remotePath;
        if (key.startsWith("/hold/")) {
          return new Promise((resolve, reject) => {
            pendingUploads.set(key, {
              resolve: () =>
                resolve({
                  size: file.size,
                  sha256: "a".repeat(64),
                  verified: true,
                  transport: "http",
                }),
              reject: (msg: string) => reject(new Error(msg)),
            });
          });
        }
        if (key.startsWith("/fail/")) {
          return Promise.reject(new Error("simulated upload failure"));
        }
        return Promise.resolve({
          size: file.size,
          sha256: "b".repeat(64),
          verified: true,
          transport: "http",
        });
      },
      disconnect: () => {},
    } as unknown as NodeConnection);

    // 1) Active batch transfer and its batchUploadFiles entry must not be evicted by > MAX_BATCH_TRANSFERS fast batches;
    //    evicted failed batch must release its batchUploadFiles entry.
    const slowPromise = uploadFileToMultipleNodes([node.id], makeFile("slow-0.bin"), {
      remotePath: "/hold/slow-0",
      overwrite: true,
    });
    const slowId = batchTransfers.value[0].id;
    assert.equal(hasBatchUploadFile(slowId), true);

    const fail1 = await uploadFileToMultipleNodes([node.id], makeFile("fail-1.bin"), {
      remotePath: "/fail/1",
      overwrite: true,
    });
    assert.equal(hasBatchUploadFile(fail1.id), true);

    const fastIds: string[] = [];
    for (let i = 2; i <= MAX_BATCH_TRANSFERS; i += 1) {
      const rec = await uploadFileToMultipleNodes([node.id], makeFile(`fast-${i}.bin`), {
        remotePath: `/ok/${i}`,
        overwrite: true,
      });
      fastIds.push(rec.id);
    }

    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.ok(batchTransfers.value.some((b) => b.id === slowId));
    assert.equal(hasBatchUploadFile(slowId), true);
    assert.equal(batchTransfers.value.some((b) => b.id === fail1.id), false);
    assert.equal(hasBatchUploadFile(fail1.id), false);
    assert.ok(batchTransfers.value.some((b) => b.id === fastIds[0]));

    // Fail slow-0 so it retains its file ref for retry, then verify retrying slow-0 is also protected from eviction
    pendingUploads.get("/hold/slow-0")!.reject("transient failure");
    await slowPromise;
    assert.equal(hasBatchUploadFile(slowId), true);

    pendingUploads.delete("/hold/slow-0");
    const retryPromise = retryBatchTransferNode(slowId, node.id);
    assert.ok(pendingUploads.has("/hold/slow-0"));

    await uploadFileToMultipleNodes([node.id], makeFile("fast-during-retry.bin"), {
      remotePath: "/ok/during-retry",
      overwrite: true,
    });
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.ok(batchTransfers.value.some((b) => b.id === slowId));
    assert.equal(hasBatchUploadFile(slowId), true);
    assert.equal(batchTransfers.value.some((b) => b.id === fastIds[0]), false);

    pendingUploads.get("/hold/slow-0")!.resolve();
    await retryPromise;
    assert.equal(hasBatchUploadFile(slowId), false);
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);

    // 2) When all batch transfers are active, list may temporarily exceed MAX_BATCH_TRANSFERS,
    //    then trims oldest completed batches (and their file refs) back to cap upon completion.
    batchTransfers.value = [];
    batchUploadFiles.clear();
    pendingUploads.clear();

    const totalActive = MAX_BATCH_TRANSFERS + 2;
    const activePromises: Promise<unknown>[] = [];
    const activeIds: string[] = [];
    for (let i = 0; i < totalActive; i += 1) {
      activePromises.push(
        uploadFileToMultipleNodes([node.id], makeFile(`all-${i}.bin`), {
          remotePath: `/hold/all-${i}`,
          overwrite: true,
        }),
      );
      activeIds.push(batchTransfers.value[0].id);
    }
    assert.equal(batchTransfers.value.length, totalActive);
    for (const id of activeIds) {
      assert.equal(hasBatchUploadFile(id), true);
    }

    // Oldest active batch fails -> evicted immediately on settlement and releases its file ref
    pendingUploads.get("/hold/all-0")!.reject("fail oldest");
    await activePromises[0];
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS + 1);
    assert.equal(batchTransfers.value.some((b) => b.id === activeIds[0]), false);
    assert.equal(hasBatchUploadFile(activeIds[0]), false);

    // Next oldest succeeds -> evicted immediately, list returns to MAX_BATCH_TRANSFERS
    pendingUploads.get("/hold/all-1")!.resolve();
    await activePromises[1];
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.equal(batchTransfers.value.some((b) => b.id === activeIds[1]), false);
    assert.equal(hasBatchUploadFile(activeIds[1]), false);

    for (let i = 2; i < totalActive; i += 1) {
      pendingUploads.get(`/hold/all-${i}`)!.resolve();
    }
    await Promise.all(activePromises);
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.ok(batchTransfers.value.some((b) => b.id === activeIds[2]));

    // 3) When MAX_BATCH_TRANSFERS older batches are active and a newest batch (index 0) fails first,
    //    index 0 must not be self-evicted and must retain batchUploadFiles for retry;
    //    once an older batch finishes, that oldest completed batch is evicted instead.
    batchTransfers.value = [];
    batchUploadFiles.clear();
    pendingUploads.clear();
    const olderUploadPromises: Promise<unknown>[] = [];
    const olderUploadIds: string[] = [];
    for (let i = 0; i < MAX_BATCH_TRANSFERS; i += 1) {
      olderUploadPromises.push(
        uploadFileToMultipleNodes([node.id], makeFile(`older-up-${i}.bin`), {
          remotePath: `/hold/older-up-${i}`,
          overwrite: true,
        }),
      );
      olderUploadIds.push(batchTransfers.value[0].id);
    }
    const newestFailed = await uploadFileToMultipleNodes([node.id], makeFile("newest-fail.bin"), {
      remotePath: "/fail/newest-first",
      overwrite: true,
    });
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS + 1);
    assert.equal(batchTransfers.value[0].id, newestFailed.id);
    assert.equal(hasBatchUploadFile(newestFailed.id), true);

    pendingUploads.get("/hold/older-up-0")!.resolve();
    await olderUploadPromises[0];
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.equal(batchTransfers.value.some((b) => b.id === olderUploadIds[0]), false);
    assert.equal(hasBatchUploadFile(olderUploadIds[0]), false);
    assert.equal(batchTransfers.value[0].id, newestFailed.id);
    assert.equal(hasBatchUploadFile(newestFailed.id), true);

    for (let i = 1; i < MAX_BATCH_TRANSFERS; i += 1) {
      pendingUploads.get(`/hold/older-up-${i}`)!.resolve();
    }
    await Promise.all(olderUploadPromises);
    assert.equal(batchTransfers.value.length, MAX_BATCH_TRANSFERS);
    assert.equal(batchTransfers.value[0].id, newestFailed.id);
    assert.equal(hasBatchUploadFile(newestFailed.id), true);
  } finally {
    for (const d of pendingUploads.values()) {
      d.resolve();
    }
    connections.delete(node.id);
    removeNode(node.id);
    batchTransfers.value = prevBatchTransfers;
    batchUploadFiles.clear();
    for (const [k, v] of prevBatchFiles) {
      batchUploadFiles.set(k, v);
    }
  }
});

test("snippetStore enforces script mode for multi-line snippets across load, CRUD, and import", () => {
  assert.equal(hasLineBreak("uname -a"), false);
  assert.equal(hasLineBreak("cd /tmp\nrm -rf foo"), true);
  assert.equal(hasLineBreak("cd /tmp\r\nrm -rf foo"), true);
  assert.equal(hasLineBreak("cd /tmp\rrm -rf foo"), true);

  assert.equal(resolveSnippetIsScript("uname -a", false), false);
  assert.equal(resolveSnippetIsScript("uname -a", true), true);
  assert.equal(resolveSnippetIsScript("cd /tmp\nrm -rf foo", false), true);
  assert.equal(resolveSnippetIsScript("cd /tmp\r\nrm -rf foo", false), true);
  assert.equal(resolveSnippetIsScript("cd /tmp\rrm -rf foo", false), true);

  // Legacy localStorage payloads with multi-line commands and isScript: false are promoted
  const parsedLegacy = parseStoredSnippets(
    JSON.stringify([
      { id: "s-line", name: "Line", command: "uptime", isScript: false },
      { id: "s-lf", name: "Multi LF", command: "cd /tmp\nls -la", isScript: false },
      { id: "s-crlf", name: "Multi CRLF", command: "echo 1\r\necho 2", isScript: false },
      { id: "s-cr", name: "Multi CR", command: "echo 1\recho 2", isScript: false },
    ]),
  );
  assert.deepEqual(
    parsedLegacy.map((s) => ({ id: s.id, isScript: s.isScript, command: s.command })),
    [
      { id: "s-line", isScript: false, command: "uptime" },
      { id: "s-lf", isScript: true, command: "cd /tmp\nls -la" },
      { id: "s-crlf", isScript: true, command: "echo 1\r\necho 2" },
      { id: "s-cr", isScript: true, command: "echo 1\recho 2" },
    ],
  );

  const { snippets } = useSnippetStore();
  try {
    for (const existing of [...snippets.value]) {
      removeSnippet(existing.id);
    }

    const single = addSnippet({ name: "Single", command: "uptime", isScript: false });
    assert.equal(single.isScript, false);

    const singleScript = addSnippet({ name: "Single Script", command: "uptime", isScript: true });
    assert.equal(singleScript.isScript, true);

    const multiAuto = addSnippet({
      name: "Multi Non-Script",
      command: "cd /tmp\nrm -rf foo",
      isScript: false,
    });
    assert.equal(multiAuto.isScript, true);
    assert.equal(multiAuto.command, "cd /tmp\nrm -rf foo");

    // Updating a single-line snippet to multi-line promotes isScript even when isScript is omitted or false
    updateSnippet(single.id, { command: "cd /tmp\npwd" });
    assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, true);

    // Attempting to clear isScript on a multi-line snippet keeps isScript true
    updateSnippet(single.id, { isScript: false });
    assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, true);

    // Invalid command patch throws before mutating name
    assert.throws(() => updateSnippet(single.id, { name: "ShouldNotApply", command: "   " }));
    assert.equal(snippets.value.find((s) => s.id === single.id)?.name, "Single");

    // Shortening back to single-line with isScript: false allows reverting to single-line mode
    updateSnippet(single.id, { command: "pwd", isScript: false });
    assert.equal(snippets.value.find((s) => s.id === single.id)?.isScript, false);

    // Import in replace and merge modes normalizes multi-line non-script entries
    const replaced = importSnippetsData(
      [
        { id: "imp-1", name: "Imp Single", command: "df -h", isScript: false },
        { id: "imp-2", name: "Imp Multi", command: "cd /var\ndu -sh *", isScript: false },
      ],
      "replace",
    );
    assert.equal(replaced, 2);
    assert.equal(snippets.value.find((s) => s.id === "imp-1")?.isScript, false);
    assert.equal(snippets.value.find((s) => s.id === "imp-2")?.isScript, true);

    const merged = importSnippetsData(
      [{ id: "imp-1", name: "Imp Single", command: "df -h\r\nfree -m", isScript: false }],
      "merge",
    );
    assert.equal(merged, 1);
    assert.equal(snippets.value.find((s) => s.id === "imp-1")?.isScript, true);
  } finally {
    for (const existing of [...snippets.value]) {
      removeSnippet(existing.id);
    }
  }
});

test("snippetStore importSnippetsData merge prioritizes exact id match over earlier name collision", () => {
  const { snippets } = useSnippetStore();
  try {
    for (const existing of [...snippets.value]) {
      removeSnippet(existing.id);
    }

    // Existing list has an earlier entry sharing the incoming name and a later entry matching the exact id
    importSnippetsData(
      [
        { id: "s-first", name: "Deploy", command: "deploy-a", isScript: false },
        { id: "s-second", name: "Backup", command: "backup-b", isScript: false },
      ],
      "replace",
    );

    const merged = importSnippetsData(
      [{ id: "s-second", name: "Deploy", command: "deploy-b", isScript: false }],
      "merge",
    );
    assert.equal(merged, 1);
    assert.equal(snippets.value.length, 2);
    assert.deepEqual(snippets.value.find((s) => s.id === "s-first"), {
      id: "s-first",
      name: "Deploy",
      command: "deploy-a",
      isScript: false,
    });
    assert.deepEqual(snippets.value.find((s) => s.id === "s-second"), {
      id: "s-second",
      name: "Deploy",
      command: "deploy-b",
      isScript: false,
    });

    // Swapping names across two existing ids in a single merge payload updates each id accurately
    importSnippetsData(
      [
        { id: "id-1", name: "Alpha", command: "a1", isScript: false },
        { id: "id-2", name: "Beta", command: "b1", isScript: false },
      ],
      "replace",
    );
    const swapped = importSnippetsData(
      [
        { id: "id-2", name: "Alpha", command: "b2", isScript: false },
        { id: "id-1", name: "Beta", command: "a2", isScript: false },
      ],
      "merge",
    );
    assert.equal(swapped, 2);
    assert.equal(snippets.value.length, 2);
    assert.deepEqual(snippets.value.find((s) => s.id === "id-1"), {
      id: "id-1",
      name: "Beta",
      command: "a2",
      isScript: false,
    });
    assert.deepEqual(snippets.value.find((s) => s.id === "id-2"), {
      id: "id-2",
      name: "Alpha",
      command: "b2",
      isScript: false,
    });

    // Blank/missing id still falls back to matching by name
    const byName = importSnippetsData(
      [{ id: "   ", name: "Alpha", command: "b3", isScript: false }],
      "merge",
    );
    assert.equal(byName, 1);
    assert.equal(snippets.value.length, 2);
    assert.equal(snippets.value.find((s) => s.id === "id-2")?.command, "b3");
  } finally {
    for (const existing of [...snippets.value]) {
      removeSnippet(existing.id);
    }
  }
});

test("uiStore showToast and dismissToast clean up timers on early dismiss, eviction, expiry, and non-positive duration", () => {
  const { toasts } = useUiStore();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const activeTimers = new Map<number, { fn: () => void; delay: number }>();
  const clearedTimerIds: number[] = [];
  let nextHandle = 1;

  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    const handle = nextHandle++;
    activeTimers.set(handle, { fn, delay: Number(delay ?? 0) });
    return handle as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    const handle = id as unknown as number;
    if (activeTimers.delete(handle)) {
      clearedTimerIds.push(handle);
    }
  }) as typeof clearTimeout;

  try {
    for (const item of [...toasts.value]) {
      dismissToast(item.id);
    }
    clearedTimerIds.length = 0;

    // 1) Early dismiss cancels the pending timer
    showToast("early", "info", 5000);
    assert.equal(toasts.value.length, 1);
    assert.equal(activeTimers.size, 1);
    const earlyId = toasts.value[0]!.id;
    const earlyHandle = [...activeTimers.keys()][0]!;
    dismissToast(earlyId);
    assert.equal(toasts.value.length, 0);
    assert.equal(activeTimers.size, 0);
    assert.deepEqual(clearedTimerIds, [earlyHandle]);
    // Repeated dismiss is a no-op
    dismissToast(earlyId);
    assert.equal(clearedTimerIds.length, 1);

    // 2) Natural expiry removes toast and clears map entry without redundant clearTimeout
    clearedTimerIds.length = 0;
    showToast("auto", "success", 1200);
    assert.equal(toasts.value.length, 1);
    assert.equal(activeTimers.size, 1);
    const [autoHandle, autoEntry] = [...activeTimers.entries()][0]!;
    assert.equal(autoEntry.delay, 1200);
    activeTimers.delete(autoHandle);
    autoEntry.fn();
    assert.equal(toasts.value.length, 0);
    assert.equal(activeTimers.size, 0);
    assert.deepEqual(clearedTimerIds, []);

    // 3) Eviction beyond 5 toasts clears timers of evicted items
    clearedTimerIds.length = 0;
    const handlesByMsg = new Map<string, number>();
    for (let i = 1; i <= 7; i += 1) {
      const before = new Set(activeTimers.keys());
      showToast(`msg-${i}`, "info", 10000);
      const added = [...activeTimers.keys()].find((k) => !before.has(k));
      assert.ok(added !== undefined);
      handlesByMsg.set(`msg-${i}`, added);
    }
    assert.deepEqual(
      toasts.value.map((item) => item.message),
      ["msg-3", "msg-4", "msg-5", "msg-6", "msg-7"],
    );
    assert.equal(activeTimers.size, 5);
    assert.deepEqual(clearedTimerIds, [
      handlesByMsg.get("msg-1")!,
      handlesByMsg.get("msg-2")!,
    ]);

    // 4) Non-positive or non-finite durationMs skips scheduling a timer while still evicting old items
    clearedTimerIds.length = 0;
    showToast("sticky-zero", "warn", 0);
    showToast("sticky-neg", "warn", -50);
    showToast("sticky-inf", "warn", Number.POSITIVE_INFINITY);
    showToast("sticky-nan", "warn", Number.NaN);
    assert.deepEqual(
      toasts.value.map((item) => item.message),
      ["msg-7", "sticky-zero", "sticky-neg", "sticky-inf", "sticky-nan"],
    );
    assert.equal(activeTimers.size, 1);
    assert.equal(activeTimers.has(handlesByMsg.get("msg-7")!), true);
    assert.deepEqual(clearedTimerIds, [
      handlesByMsg.get("msg-3")!,
      handlesByMsg.get("msg-4")!,
      handlesByMsg.get("msg-5")!,
      handlesByMsg.get("msg-6")!,
    ]);

    // Dismiss remaining toasts and confirm zero dangling timers
    for (const item of [...toasts.value]) {
      dismissToast(item.id);
    }
    assert.equal(toasts.value.length, 0);
    assert.equal(activeTimers.size, 0);
  } finally {
    for (const item of [...toasts.value]) {
      dismissToast(item.id);
    }
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("uiStore LIFO Escape stack and concurrent confirm/token prompts", async () => {
  const { confirmState, tokenPromptState } = useUiStore();
  const g = globalThis as unknown as { window?: unknown };
  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");

  type KeyHandler = (ev: KeyboardEvent) => void;
  const keydownListeners: KeyHandler[] = [];
  const fakeWindow = {
    addEventListener(type: string, fn: KeyHandler) {
      if (type === "keydown") keydownListeners.push(fn);
    },
    removeEventListener(type: string, fn: KeyHandler) {
      if (type !== "keydown") return;
      const idx = keydownListeners.indexOf(fn);
      if (idx !== -1) keydownListeners.splice(idx, 1);
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });

  const fireKey = (key: string): { prevented: boolean } => {
    let prevented = false;
    const ev = {
      key,
      preventDefault() {
        prevented = true;
      },
    } as unknown as KeyboardEvent;
    for (const fn of [...keydownListeners]) {
      fn(ev);
    }
    return { prevented };
  };

  const pops: Array<() => void> = [];
  try {
    // 1) LIFO Escape stack: topmost wins, non-Escape ignored, re-push promotes without duplicate, unbinds when empty
    const fired: string[] = [];
    const h1 = () => fired.push("h1");
    const h2 = () => fired.push("h2");
    const pop1 = pushEscapeHandler(h1);
    pops.push(pop1);
    assert.equal(keydownListeners.length, 1);
    const pop2 = pushEscapeHandler(h2);
    pops.push(pop2);
    assert.equal(keydownListeners.length, 1);

    assert.equal(fireKey("Enter").prevented, false);
    assert.deepEqual(fired, []);

    assert.equal(fireKey("Escape").prevented, true);
    assert.deepEqual(fired, ["h2"]);

    // Re-pushing h1 promotes it above h2 without duplicating
    const pop1Again = pushEscapeHandler(h1);
    pops.push(pop1Again);
    assert.equal(fireKey("Escape").prevented, true);
    assert.deepEqual(fired, ["h2", "h1"]);

    pop1Again();
    assert.equal(keydownListeners.length, 1);
    assert.equal(fireKey("Escape").prevented, true);
    assert.deepEqual(fired, ["h2", "h1", "h2"]);

    pop2();
    assert.equal(keydownListeners.length, 0);
    assert.equal(fireKey("Escape").prevented, false);
    assert.deepEqual(fired, ["h2", "h1", "h2"]);

    // 2) requestConfirm / resolveConfirm normal and concurrent superseding
    const readConfirm = () => confirmState.value;
    resolveConfirm(true); // idle no-op
    assert.equal(readConfirm(), null);

    const c1 = requestConfirm({ message: "Delete node?" });
    assert.equal(readConfirm()?.message, "Delete node?");
    assert.equal(readConfirm()?.danger, false);
    const c2 = requestConfirm({
      title: "Dangerous",
      message: "Purge all?",
      confirmLabel: "Purge",
      danger: true,
    });
    assert.equal(await c1, false);
    assert.equal(readConfirm()?.title, "Dangerous");
    assert.equal(readConfirm()?.danger, true);
    resolveConfirm(true);
    assert.equal(readConfirm(), null);
    assert.equal(await c2, true);

    // 3) requestTokenPrompt / resolveTokenPrompt normal and concurrent superseding
    const readTokenPrompt = () => tokenPromptState.value;
    resolveTokenPrompt(null); // idle no-op
    assert.equal(readTokenPrompt(), null);

    const tp1 = requestTokenPrompt({ nodeName: "A", endpoint: "http://a" });
    assert.equal(readTokenPrompt()?.needToken, true);
    assert.equal(readTokenPrompt()?.showMqttPassword, false);
    assert.equal(readTokenPrompt()?.defaultStorageMode, "memory");

    const tp2 = requestTokenPrompt({
      nodeName: "B",
      endpoint: "wss://b/mqtt",
      needToken: true,
      showMqttPassword: true,
      mqttUsername: "u",
      defaultStorageMode: "local",
    });
    assert.equal(await tp1, null);
    assert.equal(readTokenPrompt()?.nodeName, "B");
    resolveTokenPrompt({ token: "tok-b", mqttPassword: "pw-b", storageMode: "local" });
    assert.equal(readTokenPrompt(), null);
    assert.deepEqual(await tp2, { token: "tok-b", mqttPassword: "pw-b", storageMode: "local" });
  } finally {
    for (const pop of pops) {
      pop();
    }
    resolveConfirm(false);
    resolveTokenPrompt(null);
    if (origWindowDesc) {
      Object.defineProperty(globalThis, "window", origWindowDesc);
    } else {
      delete g.window;
    }
  }
});

test("nodeConn reloadNode, confirmNodeReload, connectNodeInteractive, and restartNode HTTP polling", async () => {
  const { nodes, selectedNodeId } = useNodeStore();
  const { tokenPromptState } = useUiStore();
  const prevSelectedId = selectedNodeId.value;
  const origConnect = NodeConnection.prototype.connect;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const createdIds: string[] = [];
  const activeTimers = new Map<number, { fn: () => void; delay: number }>();
  const clearedTimers: number[] = [];
  let nextTimerId = 1;

  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    const handle = nextTimerId++;
    activeTimers.set(handle, { fn, delay: Number(delay ?? 0) });
    return handle as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    const handle = id as unknown as number;
    if (activeTimers.delete(handle)) {
      clearedTimers.push(handle);
    }
  }) as typeof clearTimeout;

  const makeInfo = (hostname: string, version = "1.0.0"): NodeInfo => ({
    node_id: hostname,
    hostname,
    os: "linux",
    arch: "amd64",
    version,
    caps: [],
    limits: { max_tasks: 8, max_xfers: 4, chunk_size: 65536, window: 4 },
    uptime_sec: 12,
    cwd: "/srv",
    active_tasks: 0,
    active_xfers: 0,
  });

  try {
    // 1) reloadNode & confirmNodeReload: disconnected guard, confirm_timeout_sec=0 vs >0, and RPC errors
    const n1 = addNode({
      name: "Reload-Node",
      endpoint: "http://127.0.0.1:18501",
      token: "tok-rl",
      preferTransport: "auto",
    });
    createdIds.push(n1.id);
    const rt1 = getNodeRuntime(n1.id)!;

    await assert.rejects(
      reloadNode(n1.id),
      (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
    );
    await assert.rejects(
      confirmNodeReload(n1.id),
      (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
    );

    let disconnectCalls = 0;
    let reloadResp: ReloadResult = {
      ok: true,
      reloading: true,
      config_path: "/etc/opslet-live.json",
      confirm_timeout_sec: 0,
      forced: false,
      active_tasks: 0,
      active_xfers: 0,
    };
    let reloadError: Error | null = null;
    let confirmError: Error | null = null;
    const fakeReloadConn = {
      status: "connected",
      reload: async () => {
        if (reloadError) throw reloadError;
        return reloadResp;
      },
      confirmReload: async (): Promise<ConfirmReloadResult> => {
        if (confirmError) throw confirmError;
        return { ok: true, confirmed: true, reload_count: 3 };
      },
      disconnect: () => {
        disconnectCalls += 1;
      },
    } as unknown as NodeConnection;
    connections.set(n1.id, fakeReloadConn);
    rt1.status = "connected";

    // confirm_timeout_sec === 0 keeps connection open and leaves deadline unset
    const resImmediate = await reloadNode(n1.id);
    assert.equal(resImmediate.config_path, "/etc/opslet-live.json");
    assert.equal(rt1.reloadConfigPath, "/etc/opslet-live.json");
    assert.equal(rt1.reloadConfirmDeadlineMs, undefined);
    assert.equal(disconnectCalls, 0);
    assert.equal(connections.get(n1.id), fakeReloadConn);

    // RPC failure propagates without disconnecting or overwriting state
    reloadError = new Error("reload failed");
    await assert.rejects(reloadNode(n1.id), /reload failed/);
    assert.equal(disconnectCalls, 0);
    assert.equal(rt1.reloadConfigPath, "/etc/opslet-live.json");
    reloadError = null;

    // confirm_timeout_sec > 0 records deadline and disconnects
    reloadResp = {
      ok: true,
      reloading: true,
      config_path: "/etc/opslet-next.json",
      confirm_timeout_sec: 45,
      forced: false,
      active_tasks: 0,
      active_xfers: 0,
    };
    const beforeReload = Date.now();
    const resPending = await reloadNode(n1.id, { confirmTimeoutSec: 45 });
    const afterReload = Date.now();
    assert.equal(resPending.confirm_timeout_sec, 45);
    assert.equal(rt1.reloadConfigPath, "/etc/opslet-next.json");
    assert.ok(
      rt1.reloadConfirmDeadlineMs !== undefined &&
        rt1.reloadConfirmDeadlineMs >= beforeReload + 45_000 &&
        rt1.reloadConfirmDeadlineMs <= afterReload + 45_000,
    );
    assert.equal(disconnectCalls, 1);
    assert.equal(connections.has(n1.id), false);
    assert.equal(rt1.status, "disconnected");

    // Reconnect -> confirmNodeReload RPC error keeps deadline; success clears it
    connections.set(n1.id, fakeReloadConn);
    rt1.status = "connected";
    const deadlineBeforeConfirm = rt1.reloadConfirmDeadlineMs;
    confirmError = new Error("confirm rejected");
    await assert.rejects(confirmNodeReload(n1.id), /confirm rejected/);
    assert.equal(rt1.reloadConfirmDeadlineMs, deadlineBeforeConfirm);
    confirmError = null;

    const confirmOk = await confirmNodeReload(n1.id);
    assert.equal(confirmOk.confirmed, true);
    assert.equal(confirmOk.reload_count, 3);
    assert.equal(rt1.reloadConfirmDeadlineMs, undefined);

    // 2) connectNodeInteractive: missing node, cancel prompt, MQTT credential submit, and node deleted mid-prompt
    let connectCalls = 0;
    NodeConnection.prototype.connect = async function (this: NodeConnection): Promise<NodeInfo> {
      connectCalls += 1;
      return makeInfo("interactive-host");
    };

    assert.equal(await connectNodeInteractive("non-existent-id"), null);

    const mqttMissing = addNode({
      name: "MQTT-Interactive",
      endpoint: "wss://broker.example.com:8084/mqtt",
      token: "",
      preferTransport: "mqtt",
      mqttNodeId: "dev-1",
      mqttUsername: "ops",
      mqttPassword: "",
    });
    createdIds.push(mqttMissing.id);

    // Cancel prompt -> returns null without connecting
    const cancelP = connectNodeInteractive(mqttMissing.id);
    assert.equal(tokenPromptState.value?.needToken, true);
    assert.equal(tokenPromptState.value?.showMqttPassword, true);
    resolveTokenPrompt(null);
    assert.equal(await cancelP, null);
    assert.equal(connectCalls, 0);

    // Accept prompt -> updates token/mqttPassword/storageMode and connects
    const acceptP = connectNodeInteractive(mqttMissing.id);
    assert.equal(tokenPromptState.value?.nodeName, "MQTT-Interactive");
    resolveTokenPrompt({ token: "prompted-tok", mqttPassword: "prompted-pw", storageMode: "local" });
    const info = await acceptP;
    assert.equal(info?.hostname, "interactive-host");
    assert.equal(connectCalls, 1);
    const savedMqtt = nodes.value.find((n) => n.id === mqttMissing.id)!;
    assert.equal(savedMqtt.token, "prompted-tok");
    assert.equal(savedMqtt.mqttPassword, "prompted-pw");
    assert.equal(savedMqtt.tokenStorage, "local");
    assert.equal(savedMqtt.rememberToken, true);

    // Node deleted while prompt is open -> returns null and does not connect
    const doomed = addNode({
      name: "Doomed-Interactive",
      endpoint: "http://127.0.0.1:18502",
      token: "",
      preferTransport: "auto",
    });
    createdIds.push(doomed.id);
    const doomedP = connectNodeInteractive(doomed.id);
    assert.equal(tokenPromptState.value?.nodeName, "Doomed-Interactive");
    removeNode(doomed.id);
    resolveTokenPrompt({ token: "late-tok", storageMode: "memory" });
    assert.equal(await doomedP, null);
    assert.equal(connectCalls, 1);
    assert.equal(getNodeRuntime(doomed.id), undefined);

    // 3) restartNode: guards + HTTP post-restart refresh poll retry, success, and disconnect cancellation
    await assert.rejects(restartNode("missing-node"), /node not found/);
    disconnectNode(n1.id);
    await assert.rejects(
      restartNode(n1.id),
      (err: unknown) => err instanceof Error && err.message === t("overview.notConnected"),
    );

    let fetchAttempt = 0;
    const httpRestartConn = {
      status: "connected",
      activeTransport: "http",
      restart: async (): Promise<RestartResult> => ({
        ok: true,
        restarting: true,
        mode: "exec",
        executable: "/usr/local/bin/opslet",
        active_tasks: 0,
        active_xfers: 0,
        forced: false,
      }),
      fetchInfo: async (): Promise<NodeInfo> => {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          throw new Error("still restarting");
        }
        return makeInfo("restarted-host", "2.0.0");
      },
      disconnect: () => {},
    } as unknown as NodeConnection;
    connections.set(n1.id, httpRestartConn);
    rt1.status = "connected";
    rt1.error = "old-error";

    activeTimers.clear();
    clearedTimers.length = 0;
    const restartRes = await restartNode(n1.id, { force: true });
    assert.equal(restartRes.restarting, true);
    assert.equal(activeTimers.size, 1);
    const [hPoll1, poll1] = [...activeTimers.entries()][0]!;
    assert.equal(poll1.delay, 1500);

    // First poll fails -> schedules retry timer
    activeTimers.delete(hPoll1);
    poll1.fn();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchAttempt, 1);
    assert.equal(activeTimers.size, 1);

    // Second poll succeeds -> updates rt.info, clears rt.error, and stops polling
    const [hPoll2, poll2] = [...activeTimers.entries()][0]!;
    activeTimers.delete(hPoll2);
    poll2.fn();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchAttempt, 2);
    assert.equal(rt1.info?.version, "2.0.0");
    assert.equal(rt1.error, undefined);
    assert.equal(activeTimers.size, 0);

    // Trigger another restart and verify disconnectNode cancels the pending poll timer cleanly
    await restartNode(n1.id);
    assert.equal(activeTimers.size, 1);
    const [hCancel] = [...activeTimers.keys()];
    disconnectNode(n1.id);
    assert.equal(activeTimers.size, 0);
    assert.ok(clearedTimers.includes(hCancel!));
  } finally {
    NodeConnection.prototype.connect = origConnect;
    resolveTokenPrompt(null);
    for (const id of createdIds) {
      disconnectNode(id);
      connectingPromises.delete(id);
      connections.delete(id);
      removeNode(id);
    }
    selectedNodeId.value = prevSelectedId;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});
