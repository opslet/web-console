// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import {
  getRemoteParentDir,
  isExplicitRemoteDirPath,
  joinRemotePath,
  normalizeRemotePath,
} from "../client/shellUtils.ts";

export type UploadPathMeta =
  | { kind: "manual" }
  | { kind: "dir"; path: string }
  | { kind: "auto-file"; dir: string; fileName: string; path: string }
  | { kind: "picked-file"; path: string };

export interface UploadPathState {
  path: string;
  meta: UploadPathMeta;
}

export function getEffectiveUploadPathMeta(state: UploadPathState): UploadPathMeta {
  if (state.meta.kind !== "manual" && state.meta.path !== state.path) {
    return { kind: "manual" };
  }
  return state.meta;
}

export function applyUploadPickedPath(
  picked: { path: string; isDir: boolean },
  fileNames: readonly string[],
  cwd: string,
): UploadPathState {
  if (picked.isDir) {
    if (fileNames.length === 1) {
      const path = joinRemotePath(picked.path, fileNames[0], cwd);
      return {
        path,
        meta: { kind: "auto-file", dir: picked.path, fileName: fileNames[0], path },
      };
    }
    return {
      path: picked.path,
      meta: { kind: "dir", path: picked.path },
    };
  }
  return {
    path: picked.path,
    meta: { kind: "picked-file", path: picked.path },
  };
}

export function syncUploadPathForFiles(
  current: UploadPathState,
  prevFileCount: number,
  nextFileNames: readonly string[],
  opts: { cwd: string; defaultDir: string; allowDefaultFill?: boolean },
): UploadPathState {
  const meta = getEffectiveUploadPathMeta(current);
  const trimmed = current.path.trim();
  const hasNonEmptyPath = trimmed.length > 0;
  const nextCount = nextFileNames.length;
  const allowDefaultFill = opts.allowDefaultFill ?? true;

  if (nextCount === 0) {
    if (meta.kind === "auto-file") {
      return { path: meta.dir, meta: { kind: "dir", path: meta.dir } };
    }
    return { path: current.path, meta };
  }

  if (nextCount === 1) {
    const fileName = nextFileNames[0];
    if (!hasNonEmptyPath) {
      if (!allowDefaultFill) {
        return { path: current.path, meta: { kind: "manual" } };
      }
      const path = joinRemotePath(opts.defaultDir, fileName, opts.cwd);
      return {
        path,
        meta: { kind: "auto-file", dir: opts.defaultDir, fileName, path },
      };
    }
    if (meta.kind === "dir") {
      const path = joinRemotePath(meta.path, fileName, opts.cwd);
      return {
        path,
        meta: { kind: "auto-file", dir: meta.path, fileName, path },
      };
    }
    if (meta.kind === "auto-file") {
      const path = joinRemotePath(meta.dir, fileName, opts.cwd);
      return {
        path,
        meta: { kind: "auto-file", dir: meta.dir, fileName, path },
      };
    }
    if (prevFileCount > 1 || (meta.kind === "manual" && isExplicitRemoteDirPath(trimmed, opts.cwd))) {
      const path = joinRemotePath(trimmed, fileName, opts.cwd);
      return {
        path,
        meta: { kind: "auto-file", dir: trimmed, fileName, path },
      };
    }
    return { path: current.path, meta };
  }

  // nextCount > 1: target path must represent a remote directory
  if (!hasNonEmptyPath) {
    if (!allowDefaultFill) {
      return { path: current.path, meta: { kind: "manual" } };
    }
    return { path: opts.defaultDir, meta: { kind: "dir", path: opts.defaultDir } };
  }
  if (meta.kind === "auto-file") {
    return { path: meta.dir, meta: { kind: "dir", path: meta.dir } };
  }
  if (meta.kind === "picked-file") {
    const parent = getRemoteParentDir(meta.path, opts.cwd);
    return { path: parent, meta: { kind: "dir", path: parent } };
  }
  if (meta.kind === "dir") {
    return { path: meta.path, meta };
  }
  return { path: current.path, meta: { kind: "manual" } };
}

export function resolveSingleNodeUploadPath(
  state: UploadPathState,
  fileNames: readonly string[],
  cwd: string,
): { rawForDisplay: string; resolved: string } {
  const meta = getEffectiveUploadPathMeta(state);
  const raw = meta.kind !== "manual" ? state.path : state.path.trim();
  if (!raw.trim()) {
    return { rawForDisplay: "", resolved: "" };
  }

  if (fileNames.length === 1) {
    if (meta.kind === "auto-file") {
      const baseDir = normalizeRemotePath(cwd, meta.dir);
      return {
        rawForDisplay: raw,
        resolved: joinRemotePath(baseDir, meta.fileName, cwd),
      };
    }
    if (meta.kind === "dir" || isExplicitRemoteDirPath(raw, cwd)) {
      const baseDir = normalizeRemotePath(cwd, raw);
      return {
        rawForDisplay: raw,
        resolved: joinRemotePath(baseDir, fileNames[0], cwd),
      };
    }
  }

  return {
    rawForDisplay: raw,
    resolved: normalizeRemotePath(cwd, raw),
  };
}

export function resolveBatchUploadTargetPath(
  state: UploadPathState,
  fileName: string | null,
): string {
  const meta = getEffectiveUploadPathMeta(state);
  if (meta.kind === "auto-file") {
    return state.path;
  }
  const trimmed = state.path.trim();
  if (!trimmed) return "";
  if (fileName && isExplicitRemoteDirPath(trimmed)) {
    return joinRemotePath(trimmed, fileName);
  }
  return trimmed;
}
