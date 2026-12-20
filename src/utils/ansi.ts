// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

export interface AnsiSpan {
  text: string;
  classes: string[];
}

// Matches ANSI CSI sequences (SGR + cursor/erase) and OSC sequences (window title, etc.)
const ANSI_SEQ_RE = /\x1b(?:\[([0-9;?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  if (!text || !text.includes("\x1b")) return text;
  return text.replace(ANSI_SEQ_RE, "");
}

/**
 * Lightweight ANSI SGR parser for terminal output.
 * Parses standard 16 foreground/background colors and bold/dim/underline/inverse,
 * and strips non-SGR CSI/OSC escape codes.
 */
export function parseAnsiText(text: string): AnsiSpan[] {
  if (!text) return [];
  if (!text.includes("\x1b")) {
    return [{ text, classes: [] }];
  }

  const spans: AnsiSpan[] = [];
  let fg = "";
  let bg = "";
  let bold = false;
  let dim = false;
  let underline = false;
  let inverse = false;

  const currentClasses = (): string[] => {
    const out: string[] = [];
    if (fg) out.push(fg);
    if (bg) out.push(bg);
    if (bold) out.push("ansi-bold");
    if (dim) out.push("ansi-dim");
    if (underline) out.push("ansi-underline");
    if (inverse) out.push("ansi-inverse");
    return out;
  };

  let lastIdx = 0;
  ANSI_SEQ_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_SEQ_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      spans.push({
        text: text.slice(lastIdx, match.index),
        classes: currentClasses(),
      });
    }
    lastIdx = ANSI_SEQ_RE.lastIndex;

    const params = match[1];
    const cmd = match[2];
    if (cmd !== "m") continue; // Strip non-SGR CSI/OSC control sequences

    const codes = (params || "0").split(";").map((s) => (s === "" ? 0 : Number.parseInt(s, 10)));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (Number.isNaN(code) || code === 0) {
        fg = "";
        bg = "";
        bold = false;
        dim = false;
        underline = false;
        inverse = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 4) {
        underline = true;
      } else if (code === 7) {
        inverse = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 24) {
        underline = false;
      } else if (code === 27) {
        inverse = false;
      } else if (code === 39) {
        fg = "";
      } else if (code === 49) {
        bg = "";
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        fg = `ansi-fg-${code}`;
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        bg = `ansi-bg-${code}`;
      } else if (code === 38 || code === 48) {
        // Skip 256-color (5;n) or truecolor (2;r;g;b) arguments cleanly
        const mode = codes[i + 1];
        if (mode === 5) i += 2;
        else if (mode === 2) i += 4;
      }
    }
  }

  if (lastIdx < text.length) {
    spans.push({
      text: text.slice(lastIdx),
      classes: currentClasses(),
    });
  }
  return spans;
}
