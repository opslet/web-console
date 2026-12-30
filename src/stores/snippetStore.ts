// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ref } from "vue";
import { t } from "../i18n/index.ts";

const SNIPPETS_STORAGE_KEY = "opslet.snippets.v1";
const MAX_SNIPPETS = 200;

export interface CommandSnippet {
  id: string;
  name: string;
  command: string;
  isScript: boolean;
}

export function hasLineBreak(text: string): boolean {
  return /[\r\n]/.test(text);
}

export function resolveSnippetIsScript(command: string, isScript: boolean): boolean {
  return Boolean(isScript) || hasLineBreak(command);
}

function generateSnippetId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto && typeof g.crypto.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  return `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function parseStoredSnippets(raw: string): CommandSnippet[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CommandSnippet[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      if (typeof o.name !== "string" || typeof o.command !== "string") continue;
      const name = o.name.trim();
      const command = o.command;
      if (!name || !command.trim()) continue;
      const id =
        typeof o.id === "string" && o.id.trim() ? o.id.trim() : generateSnippetId();
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: name.slice(0, 128),
        command,
        isScript: resolveSnippetIsScript(command, Boolean(o.isScript)),
      });
      if (out.length >= MAX_SNIPPETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function safeLoadSnippets(): CommandSnippet[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SNIPPETS_STORAGE_KEY);
    if (!raw) return [];
    return parseStoredSnippets(raw);
  } catch {
    return [];
  }
}

function safeSaveSnippets(list: CommandSnippet[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SNIPPETS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

const snippets = ref<CommandSnippet[]>(safeLoadSnippets());

export function addSnippet(input: Omit<CommandSnippet, "id">): CommandSnippet {
  if (snippets.value.length >= MAX_SNIPPETS) {
    throw new Error(t("snippets.errLimit", { max: MAX_SNIPPETS }));
  }
  const name = input.name.trim();
  if (!name) throw new Error(t("snippets.errNameEmpty"));
  if (!input.command.trim()) throw new Error(t("snippets.errCmdEmpty"));
  const item: CommandSnippet = {
    id: generateSnippetId(),
    name: name.slice(0, 128),
    command: input.command,
    isScript: resolveSnippetIsScript(input.command, input.isScript),
  };
  snippets.value.push(item);
  safeSaveSnippets(snippets.value);
  return item;
}

export function updateSnippet(id: string, patch: Partial<Omit<CommandSnippet, "id">>): void {
  const target = snippets.value.find((s) => s.id === id);
  if (!target) return;
  let nextName = target.name;
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (!trimmed) throw new Error(t("snippets.errNameEmpty"));
    nextName = trimmed.slice(0, 128);
  }
  let nextCommand = target.command;
  if (patch.command !== undefined) {
    if (!patch.command.trim()) throw new Error(t("snippets.errCmdEmpty"));
    nextCommand = patch.command;
  }
  const requestedIsScript =
    patch.isScript !== undefined ? Boolean(patch.isScript) : target.isScript;
  target.name = nextName;
  target.command = nextCommand;
  target.isScript = resolveSnippetIsScript(nextCommand, requestedIsScript);
  safeSaveSnippets(snippets.value);
}

export function removeSnippet(id: string): void {
  const idx = snippets.value.findIndex((s) => s.id === id);
  if (idx !== -1) {
    snippets.value.splice(idx, 1);
    safeSaveSnippets(snippets.value);
  }
}

export function exportSnippetsData(): CommandSnippet[] {
  return snippets.value.map((s) => ({ ...s }));
}

export function importSnippetsData(
  rawList: unknown[],
  mode: "merge" | "replace",
): number {
  const incoming: CommandSnippet[] = [];
  const seen = new Set<string>();
  for (const item of rawList.slice(0, MAX_SNIPPETS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.name !== "string" || typeof o.command !== "string") continue;
    const name = o.name.trim();
    if (!name || !o.command.trim()) continue;
    const id =
      typeof o.id === "string" && o.id.trim() ? o.id.trim() : generateSnippetId();
    if (seen.has(id)) continue;
    seen.add(id);
    incoming.push({
      id,
      name: name.slice(0, 128),
      command: o.command,
      isScript: resolveSnippetIsScript(o.command, Boolean(o.isScript)),
    });
  }
  if (mode === "replace") {
    snippets.value = incoming;
    safeSaveSnippets(snippets.value);
    return incoming.length;
  }
  let count = 0;
  for (const item of incoming) {
    const existing =
      snippets.value.find((s) => s.id === item.id) ??
      snippets.value.find((s) => s.name === item.name);
    if (existing) {
      existing.name = item.name;
      existing.command = item.command;
      existing.isScript = item.isScript;
      count += 1;
    } else if (snippets.value.length < MAX_SNIPPETS) {
      snippets.value.push(item);
      count += 1;
    }
  }
  safeSaveSnippets(snippets.value);
  return count;
}

export function useSnippetStore() {
  return { snippets };
}
