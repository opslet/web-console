// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildHttpBase,
  buildWsUrl,
  extractRemoteFileName,
  getRemoteParentDir,
  isExplicitRemoteDirPath,
  joinRemotePath,
  normalizeRemotePath,
  parseLocalEnvCommand,
  parseOctalMode,
  PWD_MARKER,
  PwdStreamFilter,
  wrapScriptWithPwdTrap,
} from "../src/client/nodeConnection.ts";
import {
  applyUploadPickedPath,
  resolveBatchUploadTargetPath,
  resolveSingleNodeUploadPath,
  syncUploadPathForFiles,
  type UploadPathState,
} from "../src/utils/uploadPath.ts";
import { en, type MessageKey } from "../src/i18n/en.ts";
import {
  detectBrowserLocale,
  isSimplifiedChineseTag,
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  setLocale,
  t,
  toggleLocale,
  useI18n,
} from "../src/i18n/index.ts";
import { zhCN } from "../src/i18n/zh-CN.ts";
import { ErrorCode } from "../src/proto/protocol.ts";
import { parseAnsiText, stripAnsi } from "../src/utils/ansi.ts";
import {
  formatBytes,
  formatEta,
  formatNodeStatus,
  formatTime,
} from "../src/utils/format.ts";
import { parseAddNodeHash } from "../src/utils/urlPrefill.ts";

test("PwdStreamFilter strips __OPSLET_PWD__ across arbitrary chunk boundaries", () => {
  const raw = `hello\n__OPSLET_FOO\n\n${PWD_MARKER.slice(1)}/var/log/opslet\nworld`;
  // Note: raw has `\n` before `__OPSLET_PWD__:/var/log/opslet\n`
  let collected = "";
  const filter = new PwdStreamFilter((t) => {
    collected += t;
  });
  // Feed 1 char at a time to stress-test every state transition
  for (let i = 0; i < raw.length; i += 1) {
    filter.feed(raw[i]);
  }
  filter.flush();
  assert.equal(filter.cwd, "/var/log/opslet");
  assert.equal(collected, "hello\n__OPSLET_FOO\nworld");
  assert.ok(!collected.includes("__OPSLET_PWD__"));

  // Verify EOF without trailing newline still captures absolute path
  let collected2 = "";
  const filter2 = new PwdStreamFilter((t) => {
    collected2 += t;
  });
  filter2.feed("ok\n__OPSLET_");
  filter2.feed("PWD__:/tmp/sub\r");
  filter2.flush();
  assert.equal(filter2.cwd, "/tmp/sub");
  assert.equal(collected2, "ok");

  // Verify wrapScriptWithPwdTrap format
  const wrapped = wrapScriptWithPwdTrap("cd /tmp", 7);
  assert.ok(wrapped.includes("trap '__opslet_ec=$?;"));
  assert.ok(wrapped.includes("(exit 7)\n"));
  assert.ok(wrapped.includes("cd /tmp\n"));
});

test("local env parser, octal mode parser, path & URL builders", () => {
  const exp = parseLocalEnvCommand('export FOO=bar BAZ="hello world"');
  assert.deepEqual(exp, {
    kind: "export",
    pairs: [
      { key: "FOO", value: "bar" },
      { key: "BAZ", value: "hello world" },
    ],
  });
  assert.deepEqual(parseLocalEnvCommand("unset FOO BAZ"), {
    kind: "unset",
    keys: ["FOO", "BAZ"],
  });
  assert.equal(parseLocalEnvCommand("export A=1; echo hi"), null);

  assert.equal(parseOctalMode("0755"), 493);
  assert.equal(parseOctalMode("0644"), 420);
  assert.equal(parseOctalMode(""), undefined);
  assert.throws(() => parseOctalMode("0899"), (e: unknown) => {
    return e instanceof Error && (e as { code?: number }).code === ErrorCode.BAD_REQUEST;
  });

  assert.equal(normalizeRemotePath("/home/user", "../etc/hosts"), "/home/etc/hosts");
  assert.equal(normalizeRemotePath("/tmp", "a/./b.bin"), "/tmp/a/b.bin");
  assert.equal(normalizeRemotePath("/tmp", "/var/log/a"), "/var/log/a");

  assert.equal(
    buildWsUrl("http://192.168.1.1:8380", "sec+ret/1"),
    "ws://192.168.1.1:8380/v1/ws",
  );
  assert.equal(buildHttpBase("ws://192.168.1.1:8380/v1/ws"), "http://192.168.1.1:8380");
});

test("shellUtils path normalization and local env parsing edge cases", () => {
  // POSIX filenames with backslashes, colons, and leading/trailing spaces
  assert.equal(normalizeRemotePath("/tmp", "a\\b.txt"), "/tmp/a\\b.txt");
  assert.equal(normalizeRemotePath("/tmp", "a\\..\\b"), "/tmp/a\\..\\b");
  assert.equal(normalizeRemotePath("/tmp", "/var/a\\b.txt"), "/var/a\\b.txt");
  assert.equal(normalizeRemotePath("/tmp", "a:b.txt"), "/tmp/a:b.txt");
  assert.equal(normalizeRemotePath("/tmp", "C:foo.txt"), "/tmp/C:foo.txt");
  assert.equal(normalizeRemotePath("/tmp", " lead.txt"), "/tmp/ lead.txt");
  assert.equal(normalizeRemotePath("/tmp", "trail.txt "), "/tmp/trail.txt ");
  assert.equal(normalizeRemotePath("/tmp/dir ", " file.txt "), "/tmp/dir / file.txt ");
  assert.equal(normalizeRemotePath("/tmp", " "), "/tmp/ ");
  assert.equal(normalizeRemotePath("/tmp", ""), "/tmp");
  assert.equal(normalizeRemotePath("", ""), "/");
  assert.equal(normalizeRemotePath(" ", ""), " ");
  assert.equal(normalizeRemotePath("/tmp", "\\\\foo"), "/tmp/\\\\foo");

  // Windows drive baseCwd with root-relative, relative, and drive-relative paths
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "/Windows"), "C:\\Windows");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "\\Windows"), "C:\\Windows");
  assert.equal(normalizeRemotePath("C:/Users/alice", "/Windows"), "C:/Windows");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "C:foo.txt"), "C:\\Users\\alice\\foo.txt");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "c:..\\bob\\f.txt"), "C:\\Users\\bob\\f.txt");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "C:"), "C:\\Users\\alice");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:foo.txt"), "D:foo.txt");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:a\\..\\b.txt"), "D:b.txt");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:..\\b.txt"), "D:..\\b.txt");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:"), "D:");
  assert.equal(normalizeRemotePath("C:\\Users\\alice", "D:\\Work\\..\\App"), "D:\\App");
  assert.equal(normalizeRemotePath("/tmp", "C:\\Users\\..\\Win"), "C:\\Win");

  // Windows UNC paths
  assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "/Windows"), "\\\\server\\share\\Windows");
  assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "\\Windows"), "\\\\server\\share\\Windows");
  assert.equal(normalizeRemotePath("\\\\server\\share\\dir", ".."), "\\\\server\\share");
  assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "sub/a.txt"), "\\\\server\\share\\dir\\sub\\a.txt");
  assert.equal(normalizeRemotePath("\\\\server\\share\\dir", "D:foo.txt"), "D:foo.txt");
  assert.equal(normalizeRemotePath("/tmp", "\\\\server\\share\\a\\..\\b"), "\\\\server\\share\\b");

  // Local env parser: defer unquoted tilde expansion and trailing unescaped backslash
  assert.equal(parseLocalEnvCommand("export DIR=~/work"), null);
  assert.equal(parseLocalEnvCommand("export DIR=~"), null);
  assert.equal(parseLocalEnvCommand("export DIR=~alice/work"), null);
  assert.equal(parseLocalEnvCommand("export PATH=/usr/bin:~/bin"), null);
  assert.equal(parseLocalEnvCommand("export ~/work"), null);
  assert.equal(parseLocalEnvCommand("export A=1\\"), null);
  assert.equal(parseLocalEnvCommand("export A=1\\\\\\"), null);
  assert.equal(parseLocalEnvCommand("export A=1\\   "), null);

  // Local env parser: allow quoted/escaped tilde, mid-word tilde, and escaped backslash
  assert.deepEqual(parseLocalEnvCommand("export DIR='~/work'"), {
    kind: "export",
    pairs: [{ key: "DIR", value: "~/work" }],
  });
  assert.deepEqual(parseLocalEnvCommand('export DIR="~/work"'), {
    kind: "export",
    pairs: [{ key: "DIR", value: "~/work" }],
  });
  assert.deepEqual(parseLocalEnvCommand("export DIR=\\~/work"), {
    kind: "export",
    pairs: [{ key: "DIR", value: "~/work" }],
  });
  assert.deepEqual(parseLocalEnvCommand("export A=1\\\\"), {
    kind: "export",
    pairs: [{ key: "A", value: "1\\" }],
  });
  assert.deepEqual(parseLocalEnvCommand("export NAME=foo~bar X=a~1"), {
    kind: "export",
    pairs: [
      { key: "NAME", value: "foo~bar" },
      { key: "X", value: "a~1" },
    ],
  });
});

test("URL hash #add? prefill parsing & validation", () => {
  // Non-#add? hashes are ignored
  for (const ignored of ["", "#", "#section", "#add", "#edit?endpoint=http://127.0.0.1:8380"]) {
    assert.deepEqual(parseAddNodeHash(ignored), { status: "none" });
  }

  // Full MQTT params (URL-encoded values, raw token/pass whitespace preserved, unknown params ignored)
  const fullMqtt = parseAddNodeHash(
    "#add?transport=MQTT&endpoint=wss%3A%2F%2Fbroker.emqx.io%3A8084%2Fmqtt&node=demo-01&prefix=opslet%2Fteam&user=alice&pass=%20p%40ss%20&token=%20tok%2B1%20&name=%20Edge%2001%20&group=edge&extra=ignored",
  );
  assert.deepEqual(fullMqtt, {
    status: "ok",
    prefill: {
      preferTransport: "mqtt",
      endpoint: "wss://broker.emqx.io:8084/mqtt",
      name: "Edge 01",
      group: "edge",
      token: " tok+1 ",
      mqttNodeId: "demo-01",
      mqttPrefix: "opslet/team",
      mqttUsername: "alice",
      mqttPassword: " p@ss ",
    },
  });

  // Infer mqtt when transport is omitted and node is provided; name stays undefined when omitted
  const inferredMqtt = parseAddNodeHash(
    "#add?endpoint=wss://broker.emqx.io:8084/mqtt&node=router-01",
  );
  assert.deepEqual(inferredMqtt, {
    status: "ok",
    prefill: {
      preferTransport: "mqtt",
      endpoint: "wss://broker.emqx.io:8084/mqtt",
      mqttNodeId: "router-01",
    },
  });

  // Infer auto when both transport and node are omitted; ignore MQTT-only params for direct mode
  const directAuto = parseAddNodeHash(
    "#add?endpoint=https://192.168.1.10:8380&prefix=ignored&user=ignored&pass=ignored",
  );
  assert.deepEqual(directAuto, {
    status: "ok",
    prefill: {
      preferTransport: "auto",
      endpoint: "https://192.168.1.10:8380",
    },
  });

  // Explicit non-mqtt ignores node/prefix/user/pass even if over MQTT length limits
  const directWs = parseAddNodeHash(
    `#add?transport=ws&endpoint=ws://10.0.0.2:8380&node=${"a".repeat(200)}&user=u&pass=p`,
  );
  assert.deepEqual(directWs, {
    status: "ok",
    prefill: {
      preferTransport: "ws",
      endpoint: "ws://10.0.0.2:8380",
    },
  });

  // Error cases
  assert.deepEqual(parseAddNodeHash("#add?"), { status: "error", code: "missing_endpoint" });
  assert.deepEqual(parseAddNodeHash("#add?name=test&transport=mqtt"), {
    status: "error",
    code: "missing_endpoint",
  });
  assert.deepEqual(
    parseAddNodeHash("#add?transport=ssh&endpoint=http://127.0.0.1:8380"),
    { status: "error", code: "invalid_transport" },
  );
  assert.deepEqual(
    parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&name=${"n".repeat(257)}`),
    { status: "error", code: "param_too_long" },
  );
  assert.deepEqual(
    parseAddNodeHash(`#add?transport=mqtt&endpoint=wss://b:8084/mqtt&node=${"x".repeat(128)}`),
    { status: "error", code: "param_too_long" },
  );
  assert.deepEqual(
    parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&token=${"t".repeat(4097)}`),
    { status: "error", code: "param_too_long" },
  );

  // Optional encrypt prefill parameter
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=1"), {
    status: "ok",
    prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: true },
  });
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=TRUE"), {
    status: "ok",
    prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: true },
  });
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=0"), {
    status: "ok",
    prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: false },
  });
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=false"), {
    status: "ok",
    prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380", encrypt: false },
  });
  // Empty encrypt param behaves as omitted
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt="), {
    status: "ok",
    prefill: { preferTransport: "auto", endpoint: "http://127.0.0.1:8380" },
  });
  // Invalid encrypt values & pre-trim > 16 length rejection
  assert.deepEqual(parseAddNodeHash("#add?endpoint=http://127.0.0.1:8380&encrypt=yes"), {
    status: "error",
    code: "invalid_encrypt",
  });
  assert.deepEqual(
    parseAddNodeHash(`#add?endpoint=http://127.0.0.1:8380&encrypt=${"%20".repeat(16)}1`),
    { status: "error", code: "invalid_encrypt" },
  );
});

test("uploadPath single/multi-file transitions, path separators, and filename spaces", () => {
  // Low-level POSIX / Windows / UNC helpers
  assert.equal(isExplicitRemoteDirPath("/opt/", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("/", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath(".", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("/opt/..", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("/opt/foo\\", "/tmp"), false);
  assert.equal(isExplicitRemoteDirPath("C:\\temp\\", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("C:\\", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("\\\\server\\share", "/tmp"), true);
  assert.equal(isExplicitRemoteDirPath("sub\\", "C:\\Users\\alice"), true);
  assert.equal(isExplicitRemoteDirPath("C:", "C:\\Users\\alice"), true);
  assert.equal(isExplicitRemoteDirPath("/opt/app.bin", "/tmp"), false);

  assert.equal(joinRemotePath("/tmp", "a.bin", "/tmp"), "/tmp/a.bin");
  assert.equal(joinRemotePath("/tmp/", "a.bin", "/tmp"), "/tmp/a.bin");
  assert.equal(joinRemotePath("/", "a.bin", "/tmp"), "/a.bin");
  assert.equal(joinRemotePath("deploy", "a.bin", "/home/alice"), "deploy/a.bin");
  assert.equal(joinRemotePath("/tmp", " trail.txt ", "/tmp"), "/tmp/ trail.txt ");
  assert.equal(joinRemotePath("/tmp", "C:\\literal.txt", "/tmp"), "/tmp/C:\\literal.txt");
  assert.equal(joinRemotePath("C:\\Users\\alice", "a.bin", "C:\\Users\\alice"), "C:\\Users\\alice\\a.bin");
  assert.equal(joinRemotePath("C:\\", "a.bin", "C:\\Users\\alice"), "C:\\a.bin");
  assert.equal(joinRemotePath("C:/Work", "a.bin", "C:/Work"), "C:/Work/a.bin");
  assert.equal(joinRemotePath("deploy", "a.bin", "C:\\Users\\alice"), "deploy\\a.bin");
  assert.equal(joinRemotePath("C:", "a.bin", "C:\\Users\\alice"), "C:a.bin");
  assert.equal(joinRemotePath("\\\\server\\share", "a.bin", "\\\\server\\share"), "\\\\server\\share\\a.bin");

  assert.equal(getRemoteParentDir("/tmp/a.bin", "/tmp"), "/tmp");
  assert.equal(getRemoteParentDir("/a.bin", "/tmp"), "/");
  assert.equal(getRemoteParentDir("C:\\Users\\alice\\a.bin", "C:\\Users\\alice"), "C:\\Users\\alice");
  assert.equal(getRemoteParentDir("C:\\a.bin", "C:\\Users\\alice"), "C:\\");
  assert.equal(getRemoteParentDir("C:/a.bin", "C:/Users/alice"), "C:/");
  assert.equal(getRemoteParentDir("\\\\server\\share\\a.bin", "\\\\server\\share"), "\\\\server\\share");
  assert.equal(getRemoteParentDir("\\\\server\\share\\sub\\a.bin", "\\\\server\\share"), "\\\\server\\share\\sub");

  // Scenario 1: 0 -> 2 -> 1 (removing down to 1 file appends remaining filename)
  let state: UploadPathState = { path: "", meta: { kind: "manual" } };
  state = syncUploadPathForFiles(state, 0, ["a.bin", "b.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/tmp");
  state = syncUploadPathForFiles(state, 2, ["b.bin"], { cwd: "/tmp", defaultDir: "/tmp", allowDefaultFill: false });
  assert.equal(state.path, "/tmp/b.bin");
  assert.equal(resolveSingleNodeUploadPath(state, ["b.bin"], "/tmp").resolved, "/tmp/b.bin");

  // Scenario 1b: manual relative directory entered in multi-file mode -> remove down to 1 -> back to 2
  state = { path: "releases", meta: { kind: "manual" } };
  state = syncUploadPathForFiles(state, 2, ["b.bin"], { cwd: "/home/alice", defaultDir: "/home/alice", allowDefaultFill: false });
  assert.equal(state.path, "releases/b.bin");
  assert.equal(resolveSingleNodeUploadPath(state, ["b.bin"], "/home/alice").resolved, "/home/alice/releases/b.bin");
  state = syncUploadPathForFiles(state, 1, ["c.bin", "d.bin"], { cwd: "/home/alice", defaultDir: "/home/alice" });
  assert.equal(state.path, "releases");

  // Scenario 2: 0 -> 1 -> 2 (auto-appended filename reverts to parent directory)
  state = { path: "", meta: { kind: "manual" } };
  state = syncUploadPathForFiles(state, 0, ["a.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/tmp/a.bin");
  state = syncUploadPathForFiles(state, 1, ["b.bin", "c.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/tmp");

  // Scenario 2b: 1 -> 1 auto-filled replacement updates filename, while manual custom path is preserved
  state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, ["a.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  state = syncUploadPathForFiles(state, 1, ["b.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/tmp/b.bin");
  state = { path: "/opt/custom.bin", meta: state.meta }; // simulate user manual edit
  state = syncUploadPathForFiles(state, 1, ["c.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/opt/custom.bin");

  // Scenario 3: 0 -> browse dir /opt -> drop 1 file app.bin -> drop 2 files
  state = applyUploadPickedPath({ path: "/opt", isDir: true }, [], "/tmp");
  assert.equal(state.path, "/opt");
  state = syncUploadPathForFiles(state, 0, ["app.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/opt/app.bin");
  state = syncUploadPathForFiles(state, 1, ["x.bin", "y.bin"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/opt");

  // Picked existing file: preserved for single file, reverts to parent dir when switching to multi-file
  state = applyUploadPickedPath({ path: "/etc/app.conf", isDir: false }, [], "/tmp");
  state = syncUploadPathForFiles(state, 0, ["local.conf"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/etc/app.conf");
  state = syncUploadPathForFiles(state, 1, ["a.conf", "b.conf"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/etc");

  // Explicit trailing slash directory typed manually while 1 file is selected
  const trailingRes = resolveSingleNodeUploadPath(
    { path: "/opt/out/", meta: { kind: "manual" } },
    ["app.bin"],
    "/tmp",
  );
  assert.equal(trailingRes.rawForDisplay, "/opt/out/");
  assert.equal(trailingRes.resolved, "/opt/out/app.bin");

  // File.name leading/trailing spaces preserved on single-node and batch uploads
  state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, [" report.txt "], {
    cwd: "/tmp",
    defaultDir: "/tmp",
  });
  assert.equal(state.path, "/tmp/ report.txt ");
  assert.equal(resolveSingleNodeUploadPath(state, [" report.txt "], "/tmp").resolved, "/tmp/ report.txt ");
  state = syncUploadPathForFiles(state, 1, ["a.txt", "b.txt"], { cwd: "/tmp", defaultDir: "/tmp" });
  assert.equal(state.path, "/tmp");

  // Windows CWD 0 -> 1 -> 2 -> 1 round trip
  state = syncUploadPathForFiles({ path: "", meta: { kind: "manual" } }, 0, ["a.exe"], {
    cwd: "C:\\Users\\alice",
    defaultDir: "C:\\Users\\alice",
  });
  assert.equal(state.path, "C:\\Users\\alice\\a.exe");
  state = syncUploadPathForFiles(state, 1, ["b.exe", "c.exe"], {
    cwd: "C:\\Users\\alice",
    defaultDir: "C:\\Users\\alice",
  });
  assert.equal(state.path, "C:\\Users\\alice");
  state = syncUploadPathForFiles(state, 2, ["c.exe"], {
    cwd: "C:\\Users\\alice",
    defaultDir: "C:\\Users\\alice",
    allowDefaultFill: false,
  });
  assert.equal(state.path, "C:\\Users\\alice\\c.exe");

  // Batch mode: auto-fill, replace, trailing space preservation, and explicit trailing dir
  let batchState: UploadPathState = { path: "", meta: { kind: "manual" } };
  batchState = syncUploadPathForFiles(batchState, 0, ["pkg.tar.gz"], { cwd: "/", defaultDir: "/tmp" });
  assert.equal(resolveBatchUploadTargetPath(batchState, "pkg.tar.gz"), "/tmp/pkg.tar.gz");
  batchState = syncUploadPathForFiles(batchState, 1, [" spaced.bin "], { cwd: "/", defaultDir: "/tmp" });
  assert.equal(resolveBatchUploadTargetPath(batchState, " spaced.bin "), "/tmp/ spaced.bin ");
  assert.equal(
    resolveBatchUploadTargetPath({ path: "/opt/deploy/", meta: { kind: "manual" } }, "app.bin"),
    "/opt/deploy/app.bin",
  );
  assert.equal(
    resolveBatchUploadTargetPath({ path: "C:\\deploy\\", meta: { kind: "manual" } }, "app.bin"),
    "C:\\deploy\\app.bin",
  );
});

test("i18n en/zh-CN key & placeholder parity, t() interpolation, and locale detection", () => {
  const enKeys = Object.keys(en).sort() as MessageKey[];
  const zhKeys = Object.keys(zhCN).sort() as MessageKey[];
  assert.deepEqual(zhKeys, enKeys, "en and zh-CN must have identical key sets");

  const extractPlaceholders = (tmpl: string): string[] =>
    [...new Set([...tmpl.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

  for (const key of enKeys) {
    assert.ok(en[key].trim().length > 0, `empty en value for ${key}`);
    assert.ok(zhCN[key].trim().length > 0, `empty zh-CN value for ${key}`);
    assert.deepEqual(
      extractPlaceholders(zhCN[key]),
      extractPlaceholders(en[key]),
      `placeholder mismatch for i18n key ${key}`,
    );
  }

  const { locale } = useI18n();
  const prevLocale = locale.value;
  const g = globalThis as unknown as {
    localStorage?: unknown;
    window?: unknown;
    navigator?: unknown;
  };
  const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    },
    configurable: true,
    writable: true,
  });

  try {
    setLocale("en", false);
    assert.equal(t("eta.minSec", { m: 0, s: "05" }), "0m 05s left");
    // Missing param keeps placeholder literal; inherited prototype keys are ignored
    assert.equal(t("eta.minSec", { m: 3 }), "3m {s}s left");
    assert.equal(
      t("eta.sec", Object.create({ s: "leaked" }) as Record<string, string | number>),
      "{s}s left",
    );
    assert.equal(t("snippets.errLimit", { max: 200 }), en["snippets.errLimit"].replace("{max}", "200"));
    assert.equal(store.has(LOCALE_STORAGE_KEY), false);

    toggleLocale();
    assert.equal(locale.value, "zh-CN");
    assert.equal(store.get(LOCALE_STORAGE_KEY), "zh-CN");
    assert.equal(t("common.online"), zhCN["common.online"]);

    toggleLocale();
    assert.equal(locale.value, "en");
    assert.equal(store.get(LOCALE_STORAGE_KEY), "en");

    // Tag & browser locale detection
    assert.equal(isSimplifiedChineseTag("zh-CN"), true);
    assert.equal(isSimplifiedChineseTag("zh_sg"), true);
    assert.equal(isSimplifiedChineseTag("zh-Hans-CN"), true);
    assert.equal(isSimplifiedChineseTag("zh-TW"), false);
    assert.equal(isSimplifiedChineseTag("en-US"), false);

    assert.equal(detectBrowserLocale(["fr-FR", "zh-Hans", "en-US"]), "zh-CN");
    assert.equal(detectBrowserLocale(["en-GB", "zh-CN"]), "en");
    assert.equal(detectBrowserLocale(["ja-JP"], "zh_CN"), "zh-CN");
    assert.equal(detectBrowserLocale(["de-DE"], "fr-FR"), "en");

    // resolveInitialLocale: saved localStorage wins over navigator; invalid saved falls back
    store.set(LOCALE_STORAGE_KEY, "zh-CN");
    assert.equal(resolveInitialLocale(), "zh-CN");
    store.set(LOCALE_STORAGE_KEY, "invalid-locale");
    Object.defineProperty(globalThis, "window", {
      value: {},
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { languages: ["zh-SG"], language: "en-US" },
      configurable: true,
      writable: true,
    });
    assert.equal(resolveInitialLocale(), "zh-CN");
    store.set(LOCALE_STORAGE_KEY, "en");
    assert.equal(resolveInitialLocale(), "en");
  } finally {
    setLocale(prevLocale, false);
    if (origStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origStorageDesc);
    } else {
      delete g.localStorage;
    }
    if (origWindowDesc) {
      Object.defineProperty(globalThis, "window", origWindowDesc);
    } else {
      delete g.window;
    }
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
    } else {
      delete g.navigator;
    }
  }
});

test("shellUtils extractRemoteFileName and Windows path normalization edge cases", () => {
  // extractRemoteFileName: POSIX, Windows drive, UNC, and root/empty fallbacks
  assert.equal(extractRemoteFileName("/var/log/app.tar.gz"), "app.tar.gz");
  assert.equal(extractRemoteFileName("/var/log/dir/"), "dir");
  assert.equal(extractRemoteFileName("plain.bin"), "plain.bin");
  assert.equal(extractRemoteFileName("/"), "download.bin");
  assert.equal(extractRemoteFileName("   "), "download.bin");
  assert.equal(extractRemoteFileName("C:\\Users\\alice\\report.pdf"), "report.pdf");
  assert.equal(extractRemoteFileName("C:/Users/alice/report.pdf"), "report.pdf");
  assert.equal(extractRemoteFileName("C:\\Users\\alice\\"), "alice");
  assert.equal(extractRemoteFileName("C:"), "download.bin");
  assert.equal(extractRemoteFileName("C:\\"), "download.bin");
  assert.equal(extractRemoteFileName("C:/"), "download.bin");
  assert.equal(extractRemoteFileName("\\\\server\\share\\dir\\pkg.zip"), "pkg.zip");
  assert.equal(extractRemoteFileName("\\\\server\\share\\dir\\"), "dir");
  assert.equal(extractRemoteFileName("\\\\server\\share"), "share");

  // normalizeRemotePath: mixed separators, trailing slashes, root clamping, lowercase drives, UNC
  assert.equal(
    normalizeRemotePath("/tmp", "C:/Users\\alice\\../bob/./a.txt"),
    "C:\\Users\\bob\\a.txt",
  );
  assert.equal(
    normalizeRemotePath("/tmp", "C:\\Users/alice/a.txt"),
    "C:\\Users\\alice\\a.txt",
  );
  assert.equal(normalizeRemotePath("/tmp", "C:\\Users\\alice\\\\\\"), "C:\\Users\\alice");
  assert.equal(normalizeRemotePath("/tmp", "C:\\..\\..\\win"), "C:\\win");
  assert.equal(normalizeRemotePath("/tmp", "C:/"), "C:/");
  assert.equal(normalizeRemotePath("/tmp", "c:\\a\\..\\b"), "c:\\b");
  assert.equal(normalizeRemotePath("C:", "work\\a.txt"), "C:\\work\\a.txt");
  assert.equal(normalizeRemotePath("C:", "work/a.txt"), "C:/work/a.txt");
  assert.equal(
    normalizeRemotePath("/tmp", "\\\\server\\share\\dir\\"),
    "\\\\server\\share\\dir",
  );
  assert.equal(
    normalizeRemotePath("/tmp", "\\\\server/share/a/../b/"),
    "\\\\server\\share\\b",
  );
  assert.equal(
    normalizeRemotePath("/tmp", "\\\\server\\share\\..\\..\\x"),
    "\\\\server\\share\\x",
  );
  assert.equal(normalizeRemotePath("/tmp", "\\\\server\\share\\"), "\\\\server\\share");
});

test("utils/ansi SGR parsing/stripping and utils/format helpers", () => {
  // stripAnsi: plain text, SGR, CSI cursor/erase, OSC BEL and OSC ST
  assert.equal(stripAnsi("plain text"), "plain text");
  assert.equal(stripAnsi("\x1b[31merr\x1b[0m \x1b[2K\x1b[?25lok"), "err ok");
  assert.equal(stripAnsi("\x1b]0;my-title\x07hello\x1b]2;other\x1b\\world"), "helloworld");

  // parseAnsiText: empty, plain, colors, styles, selective resets, 256/truecolor skip, non-SGR preservation
  assert.deepEqual(parseAnsiText(""), []);
  assert.deepEqual(parseAnsiText("plain"), [{ text: "plain", classes: [] }]);
  assert.deepEqual(
    parseAnsiText(
      "\x1b[1;31;44mred\x1b[22;39;92;100mbright\x1b[2;4;7mfx\x1b[24;27;49mbase\x1b[mclear",
    ),
    [
      { text: "red", classes: ["ansi-fg-31", "ansi-bg-44", "ansi-bold"] },
      { text: "bright", classes: ["ansi-fg-92", "ansi-bg-100"] },
      {
        text: "fx",
        classes: ["ansi-fg-92", "ansi-bg-100", "ansi-dim", "ansi-underline", "ansi-inverse"],
      },
      { text: "base", classes: ["ansi-fg-92", "ansi-dim"] },
      { text: "clear", classes: [] },
    ],
  );
  assert.deepEqual(
    parseAnsiText("\x1b[38;5;196;1mbold\x1b[48;2;10;20;30;32mgreen\x1b[2K\x1b]0;t\x07keep\x1b[0m"),
    [
      { text: "bold", classes: ["ansi-bold"] },
      { text: "green", classes: ["ansi-fg-32", "ansi-bold"] },
      { text: "keep", classes: ["ansi-fg-32", "ansi-bold"] },
    ],
  );

  // formatBytes & formatTime
  assert.equal(formatBytes(undefined), "-");
  assert.equal(formatBytes(Number.NaN), "-");
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024), "1.00 MB");
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), "2.00 GB");

  const sampleTs = Date.UTC(2026, 0, 1, 9, 5, 3);
  const formattedTime = formatTime(sampleTs);
  assert.ok(/^\d{2}:\d{2}:\d{2}$/.test(formattedTime));
  assert.equal(formattedTime, new Date(sampleTs).toTimeString().slice(0, 8));

  // formatEta & formatNodeStatus across locales
  const prevLocale = useI18n().locale.value;
  try {
    for (const loc of ["en", "zh-CN"] as const) {
      setLocale(loc, false);
      assert.equal(formatEta(0, undefined, 100), "");
      assert.equal(formatEta(0, 0, 100), "");
      assert.equal(formatEta(0, 100, 0), "");
      assert.equal(formatEta(100, 100, 10), t("eta.almostDone"));
      assert.equal(formatEta(150, 100, 10), t("eta.almostDone"));
      assert.equal(formatEta(0, 45, 1), t("eta.sec", { s: 45 }));
      assert.equal(formatEta(0, 125, 1), t("eta.minSec", { m: 2, s: "05" }));
      assert.equal(formatEta(0, 3660, 1), t("eta.hourMin", { h: 1, m: "01" }));

      assert.equal(formatNodeStatus("connected"), t("common.online"));
      assert.equal(formatNodeStatus("connecting"), t("common.connecting"));
      assert.equal(formatNodeStatus("error"), t("common.error"));
      assert.equal(formatNodeStatus("disconnected"), t("common.offline"));
      assert.equal(formatNodeStatus(undefined), t("common.offline"));
    }
  } finally {
    setLocale(prevLocale, false);
  }
});
