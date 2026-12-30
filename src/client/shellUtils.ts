// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ErrorCode, OpsletError } from "../proto/protocol.ts";

/* =========================================================================
 * Simulated Shell Helpers (aligned with cli/src/session.c)
 * ========================================================================= */

export const PWD_MARKER = "\n__OPSLET_PWD__:";

const PWD_TRAP_HEAD =
  `trap '__opslet_ec=$?; set +e; trap - EXIT; printf "\\n__OPSLET_PWD__:%s\\n" "$(pwd)"; exit $__opslet_ec' EXIT\n`;

export function wrapScriptWithPwdTrap(source: string, lastExitCode = 0): string {
  const prevEc = lastExitCode !== 0 ? `(exit ${lastExitCode & 0xff})\n` : "";
  const body = source.endsWith("\n") ? source : `${source}\n`;
  return `${PWD_TRAP_HEAD}${prevEc}${body}`;
}

/**
 * Chunk-boundary-safe streaming stripper for `\n__OPSLET_PWD__:<path>\n`.
 * Mirrors cli/src/session.c pwd_filter_t so markers split across arbitrary
 * chunks are cleanly stripped without leaking into terminal output.
 */
export class PwdStreamFilter {
  private collectingPath = false;
  private hold = "";
  private pathBuf = "";
  private pathOverflow = false;
  private capturedCwd: string | null = null;
  private readonly onOutput: (text: string) => void;

  constructor(onOutput: (text: string) => void) {
    this.onOutput = onOutput;
  }

  get cwd(): string | null {
    return this.capturedCwd;
  }

  feed(chunk: string): void {
    if (!chunk) return;
    let out = "";
    const emit = (s: string) => {
      if (s) out += s;
    };

    let i = 0;
    const len = chunk.length;
    while (i < len) {
      if (!this.collectingPath && this.hold.length === 0) {
        const nl = chunk.indexOf("\n", i);
        if (nl === -1) {
          emit(chunk.slice(i));
          break;
        }
        if (nl > i) {
          emit(chunk.slice(i, nl));
          i = nl;
        }
      }
      this.feedChar(chunk[i], emit);
      i += 1;
    }

    if (out.length > 0) {
      this.onOutput(out);
    }
  }

  private feedChar(ch: string, emit: (s: string) => void): void {
    if (this.collectingPath) {
      if (ch === "\n") {
        if (!this.pathOverflow && this.pathBuf.length > 0) {
          const clean = this.pathBuf.endsWith("\r")
            ? this.pathBuf.slice(0, -1)
            : this.pathBuf;
          if (clean.length > 0) {
            this.capturedCwd = clean;
          }
        }
        this.collectingPath = false;
        this.pathBuf = "";
        this.pathOverflow = false;
      } else if (this.pathBuf.length < 2048) {
        this.pathBuf += ch;
      } else {
        this.pathOverflow = true;
      }
      return;
    }

    if (ch === PWD_MARKER[this.hold.length]) {
      this.hold += ch;
      if (this.hold.length === PWD_MARKER.length) {
        this.hold = "";
        this.collectingPath = true;
        this.pathBuf = "";
        this.pathOverflow = false;
      }
      return;
    }

    if (this.hold.length > 0) {
      for (let shift = 1; shift <= this.hold.length; shift += 1) {
        const suffix = this.hold.slice(shift);
        if (PWD_MARKER.startsWith(suffix + ch)) {
          emit(this.hold.slice(0, shift));
          this.hold = suffix + ch;
          return;
        }
      }
      emit(this.hold);
      this.hold = "";
    }

    if (ch === PWD_MARKER[0]) {
      this.hold = ch;
    } else {
      emit(ch);
    }
  }

  flush(): void {
    if (this.collectingPath) {
      if (!this.pathOverflow && this.pathBuf.length > 0) {
        const clean = this.pathBuf.endsWith("\r") ? this.pathBuf.slice(0, -1) : this.pathBuf;
        if (clean.length > 0 && clean.startsWith("/")) {
          this.capturedCwd = clean;
        }
      }
      this.collectingPath = false;
      this.pathBuf = "";
    } else if (this.hold.length > 0) {
      const rem = this.hold;
      this.hold = "";
      this.onOutput(rem);
    }
  }
}

export type LocalEnvCommand =
  | { kind: "export"; pairs: Array<{ key: string; value: string }> }
  | { kind: "unset"; keys: string[] };

const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function hasUnquotedShellOps(s: string): boolean {
  let quote = "";
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < s.length) {
        i += 1;
      } else if (c === quote) {
        quote = "";
      } else if (quote === '"' && (c === "$" || c === "`")) {
        return true;
      }
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      break;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "\\") {
      // Defer trailing unescaped backslash to the remote shell
      if (i + 1 >= s.length) {
        return true;
      }
      i += 1;
    } else if (
      c === "~" &&
      (i === 0 || /\s/.test(s[i - 1]) || s[i - 1] === "=" || s[i - 1] === ":")
    ) {
      // Defer unquoted tilde expansion (word start, after '=' or ':') to the remote shell
      return true;
    } else if (";|&`$<>()".includes(c)) {
      return true;
    }
  }
  return false;
}

function tokenizeSimpleShellArgs(s: string): string[] | null {
  const args: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length || s[i] === "#") break;
    let tok = "";
    let quote = "";
    while (i < s.length) {
      const c = s[i];
      if (quote) {
        if (c === "\\" && quote === '"' && i + 1 < s.length) {
          const next = s[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            tok += next;
            i += 2;
          } else {
            tok += c;
            i += 1;
          }
        } else if (c === quote) {
          quote = "";
          i += 1;
        } else {
          tok += c;
          i += 1;
        }
      } else if (/\s/.test(c)) {
        break;
      } else if (c === "'" || c === '"') {
        quote = c;
        i += 1;
      } else if (c === "\\" && i + 1 < s.length) {
        tok += s[i + 1];
        i += 2;
      } else {
        tok += c;
        i += 1;
      }
    }
    if (quote) return null;
    args.push(tok);
  }
  return args;
}

export function parseLocalEnvCommand(line: string): LocalEnvCommand | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.includes("\n")) return null;

  if (/^export[\t ]+/.test(trimmed)) {
    const rest = trimmed.slice(6).trimStart();
    if (!rest || rest.startsWith("#") || hasUnquotedShellOps(rest)) return null;
    const toks = tokenizeSimpleShellArgs(rest);
    if (!toks || toks.length === 0) return null;
    const pairs: Array<{ key: string; value: string }> = [];
    for (const t of toks) {
      const eq = t.indexOf("=");
      if (eq <= 0) return null;
      const key = t.slice(0, eq);
      if (key.length >= 128 || !VALID_ENV_KEY.test(key)) return null;
      pairs.push({ key, value: t.slice(eq + 1) });
    }
    return { kind: "export", pairs };
  }

  if (/^unset[\t ]+/.test(trimmed)) {
    const rest = trimmed.slice(5).trimStart();
    if (!rest || rest.startsWith("#") || hasUnquotedShellOps(rest)) return null;
    const toks = tokenizeSimpleShellArgs(rest);
    if (!toks || toks.length === 0) return null;
    for (const k of toks) {
      if (!VALID_ENV_KEY.test(k)) return null;
    }
    return { kind: "unset", keys: toks };
  }

  return null;
}

function isWindowsDriveAbs(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

function isWindowsDriveBase(p: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p);
}

function isWindowsDriveRelative(p: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(p);
}

function isWindowsUncPath(p: string): boolean {
  return /^\\\\[^\\/]+[\\/][^\\/]+/.test(p);
}

function isWindowsRemoteContext(remotePath: string, baseCwd = ""): boolean {
  return (
    isWindowsDriveAbs(remotePath) ||
    isWindowsUncPath(remotePath) ||
    isWindowsDriveBase(baseCwd) ||
    isWindowsUncPath(baseCwd)
  );
}

function normalizePathSegments(rest: string, isWindows: boolean): string[] {
  const parts = rest.split(isWindows ? /[\\/]+/ : /\/+/);
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack;
}

function normalizeRelativeWindowsSegments(rest: string): string[] {
  const parts = rest.split(/[\\/]+/);
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return stack;
}

export function normalizeRemotePath(baseCwd: string, targetPath: string): string {
  const raw = targetPath;
  const base = baseCwd;
  if (!raw) return base || "/";

  // Explicit Windows drive absolute path (e.g. C:\Users\a.txt, C:/Users/a.txt)
  if (isWindowsDriveAbs(raw)) {
    const drive = raw.slice(0, 2);
    const sep = raw.includes("\\") ? "\\" : raw.includes("/") ? "/" : base.includes("\\") ? "\\" : "\\";
    const rest = raw.slice(2);
    const stack = normalizePathSegments(rest, true);
    return `${drive}${sep}${stack.join(sep)}`;
  }

  // Explicit Windows UNC path (\\server\share\path)
  if (isWindowsUncPath(raw)) {
    const parts = raw.slice(2).split(/[\\/]+/).filter(Boolean);
    const prefix = `\\\\${parts[0]}\\${parts[1]}`;
    const stack = normalizePathSegments(parts.slice(2).join("\\"), true);
    return stack.length > 0 ? `${prefix}\\${stack.join("\\")}` : prefix;
  }

  // Relative, drive-relative, or root-relative path on a Windows drive baseCwd
  if (isWindowsDriveBase(base)) {
    const drive = base.slice(0, 2);
    const sep = raw.includes("\\")
      ? "\\"
      : base.includes("\\")
        ? "\\"
        : raw.includes("/") || base.includes("/")
          ? "/"
          : "\\";

    if (isWindowsDriveRelative(raw)) {
      const targetDrive = raw.slice(0, 2);
      const targetRest = raw.slice(2);
      if (targetDrive[0].toLowerCase() === drive[0].toLowerCase()) {
        const baseRest = base.slice(2).replace(/[\\/]+$/, "");
        const combinedRest = targetRest ? `${baseRest}${sep}${targetRest}` : baseRest;
        const stack = normalizePathSegments(combinedRest, true);
        return `${drive}${sep}${stack.join(sep)}`;
      }
      // Preserve drive-relative semantics for a different drive whose cwd is unknown
      const stack = normalizeRelativeWindowsSegments(targetRest);
      return stack.length > 0 ? `${targetDrive}${stack.join(sep)}` : targetDrive;
    }

    const combinedRest =
      raw.startsWith("\\") || raw.startsWith("/")
        ? raw
        : `${base.slice(2).replace(/[\\/]+$/, "")}${sep}${raw}`;
    const stack = normalizePathSegments(combinedRest, true);
    return `${drive}${sep}${stack.join(sep)}`;
  }

  // Relative or root-relative path on a Windows UNC baseCwd
  if (isWindowsUncPath(base)) {
    if (isWindowsDriveRelative(raw)) {
      const targetDrive = raw.slice(0, 2);
      const sep = raw.includes("\\") ? "\\" : raw.includes("/") ? "/" : "\\";
      const stack = normalizeRelativeWindowsSegments(raw.slice(2));
      return stack.length > 0 ? `${targetDrive}${stack.join(sep)}` : targetDrive;
    }

    const baseParts = base.slice(2).split(/[\\/]+/).filter(Boolean);
    const prefix = `\\\\${baseParts[0]}\\${baseParts[1]}`;
    const baseRest = baseParts.slice(2).join("\\");
    const combinedRest =
      raw.startsWith("\\") || raw.startsWith("/")
        ? raw
        : baseRest
          ? `${baseRest}\\${raw}`
          : raw;
    const stack = normalizePathSegments(combinedRest, true);
    return stack.length > 0 ? `${prefix}\\${stack.join("\\")}` : prefix;
  }

  // POSIX absolute path (strictly '/' separator; backslashes are literal filename characters)
  if (raw.startsWith("/")) {
    const stack = normalizePathSegments(raw, false);
    return `/${stack.join("/")}`;
  }

  // POSIX relative path
  const combined = `${(base || "/").replace(/\/+$/, "")}/${raw}`;
  const stack = normalizePathSegments(combined, false);
  return `/${stack.join("/")}`;
}

export function isExplicitRemoteDirPath(remotePath: string, baseCwd = ""): boolean {
  if (!remotePath) return false;
  if (isWindowsRemoteContext(remotePath, baseCwd)) {
    if (/[\\/]$/.test(remotePath)) return true;
    if (/^[A-Za-z]:$/.test(remotePath)) return true;
    if (/^\\\\[^\\/]+[\\/][^\\/]+$/.test(remotePath)) return true;
    return /(?:^|[\\/]|^[A-Za-z]:)\.\.?$/.test(remotePath);
  }
  if (remotePath.endsWith("/")) return true;
  return /(?:^|\/)\.\.?$/.test(remotePath);
}

export function joinRemotePath(dirPath: string, fileName: string, baseCwd = ""): string {
  if (!fileName) return dirPath;
  if (!dirPath) return fileName;

  if (isWindowsRemoteContext(dirPath, baseCwd)) {
    if (/^[A-Za-z]:$/.test(dirPath)) {
      return `${dirPath}${fileName}`;
    }
    const sep = dirPath.includes("\\")
      ? "\\"
      : dirPath.includes("/")
        ? "/"
        : baseCwd.includes("\\")
          ? "\\"
          : baseCwd.includes("/")
            ? "/"
            : "\\";
    if (/^[A-Za-z]:[\\/]+$/.test(dirPath)) {
      return `${dirPath.slice(0, 2)}${sep}${fileName}`;
    }
    if (/^[\\/]+$/.test(dirPath)) {
      return `${sep}${fileName}`;
    }
    const base = dirPath.replace(/[\\/]+$/, "");
    return `${base}${sep}${fileName}`;
  }

  if (/^\/+$/.test(dirPath)) {
    return `/${fileName}`;
  }
  const base = dirPath.replace(/\/+$/, "");
  return `${base}/${fileName}`;
}

export function getRemoteParentDir(remotePath: string, baseCwd = ""): string {
  if (!remotePath) return baseCwd || "/";

  if (isWindowsRemoteContext(remotePath, baseCwd)) {
    if (isWindowsDriveAbs(remotePath)) {
      const drive = remotePath.slice(0, 2);
      const sep = remotePath.includes("\\") ? "\\" : remotePath.includes("/") ? "/" : "\\";
      const rest = remotePath.slice(2).replace(/[\\/]+$/, "");
      const idx = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/"));
      if (idx <= 0) return `${drive}${sep}`;
      return `${drive}${rest.slice(0, idx)}`;
    }
    if (isWindowsUncPath(remotePath)) {
      const parts = remotePath.slice(2).split(/[\\/]+/).filter(Boolean);
      const prefix = `\\\\${parts[0]}\\${parts[1]}`;
      if (parts.length <= 3) return prefix;
      return `${prefix}\\${parts.slice(2, -1).join("\\")}`;
    }
    if (isWindowsDriveRelative(remotePath)) {
      const drive = remotePath.slice(0, 2);
      const rest = remotePath.slice(2).replace(/[\\/]+$/, "");
      const idx = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/"));
      if (idx < 0) return drive;
      return `${drive}${rest.slice(0, idx)}`;
    }
    const trimmed = remotePath.replace(/[\\/]+$/, "");
    const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
    if (idx < 0) return baseCwd || ".";
    if (idx === 0) return trimmed[0];
    return trimmed.slice(0, idx);
  }

  const trimmed = remotePath.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return baseCwd || ".";
  if (idx === 0) return "/";
  return trimmed.slice(0, idx);
}

export function extractRemoteFileName(remotePath: string): string {
  const cleaned = remotePath.trim().replace(/[\\/]+$/, "");
  if (!cleaned || /^[A-Za-z]:$/.test(cleaned)) {
    return "download.bin";
  }
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const last = parts.pop();
  if (!last || /^[A-Za-z]:$/.test(last)) {
    return "download.bin";
  }
  return last;
}

export function parseOctalMode(input: string): number | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (!/^[0-7]{3,4}$/.test(trimmed)) {
    throw new OpsletError(
      ErrorCode.BAD_REQUEST,
      `invalid octal file mode '${trimmed}' (expected e.g. 0644 or 0755)`,
    );
  }
  const val = parseInt(trimmed, 8);
  if (Number.isNaN(val) || val < 0 || val > 0o7777) {
    throw new OpsletError(ErrorCode.BAD_REQUEST, `mode out of range: '${trimmed}'`);
  }
  return val;
}
