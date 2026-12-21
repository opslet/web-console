// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ref } from "vue";
import { t } from "../i18n/index.ts";
import type { TokenStorageMode } from "./nodeTypes.ts";

export interface ToastItem {
  id: number;
  kind: "info" | "success" | "warn" | "error";
  message: string;
}

export interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (accepted: boolean) => void;
}

export interface TokenPromptResult {
  token?: string;
  mqttPassword?: string;
  storageMode: TokenStorageMode;
}

export interface TokenPromptState {
  nodeName: string;
  endpoint: string;
  needToken: boolean;
  showMqttPassword: boolean;
  mqttUsername?: string;
  defaultStorageMode: TokenStorageMode;
  resolve: (result: TokenPromptResult | null) => void;
}

let nextToastId = 1;
const toasts = ref<ToastItem[]>([]);
const confirmState = ref<ConfirmState | null>(null);
const tokenPromptState = ref<TokenPromptState | null>(null);
const sidebarCollapsed = ref(false);

/* =========================================================================
 * Shared LIFO Escape Stack (closes only the topmost modal on Escape)
 * ========================================================================= */

const escapeStack: Array<() => void> = [];
let escapeListenerBound = false;

function handleGlobalEscape(ev: KeyboardEvent): void {
  if (ev.key !== "Escape") return;
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return;
  ev.preventDefault();
  top();
}

export function pushEscapeHandler(handler: () => void): () => void {
  const idx = escapeStack.indexOf(handler);
  if (idx !== -1) {
    escapeStack.splice(idx, 1);
  }
  escapeStack.push(handler);
  if (typeof window !== "undefined" && !escapeListenerBound) {
    window.addEventListener("keydown", handleGlobalEscape);
    escapeListenerBound = true;
  }
  return () => {
    const pos = escapeStack.lastIndexOf(handler);
    if (pos !== -1) {
      escapeStack.splice(pos, 1);
    }
    if (typeof window !== "undefined" && escapeStack.length === 0 && escapeListenerBound) {
      window.removeEventListener("keydown", handleGlobalEscape);
      escapeListenerBound = false;
    }
  };
}

export function showToast(
  message: string,
  kind: ToastItem["kind"] = "info",
  durationMs = 2600,
): void {
  const id = nextToastId++;
  toasts.value.push({ id, kind, message });
  if (toasts.value.length > 5) {
    toasts.value.shift();
  }
  setTimeout(() => {
    dismissToast(id);
  }, durationMs);
}

export function dismissToast(id: number): void {
  const idx = toasts.value.findIndex((t) => t.id === id);
  if (idx !== -1) {
    toasts.value.splice(idx, 1);
  }
}

export function requestConfirm(opts: {
  title?: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  if (confirmState.value) {
    confirmState.value.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    confirmState.value = {
      title: opts.title ?? t("common.confirmTitle"),
      message: opts.message,
      confirmLabel: opts.confirmLabel ?? t("common.confirm"),
      danger: opts.danger ?? false,
      resolve,
    };
  });
}

export function resolveConfirm(accepted: boolean): void {
  const current = confirmState.value;
  if (!current) return;
  confirmState.value = null;
  current.resolve(accepted);
}

export function requestTokenPrompt(opts: {
  nodeName: string;
  endpoint: string;
  needToken?: boolean;
  showMqttPassword?: boolean;
  mqttUsername?: string;
  defaultStorageMode?: TokenStorageMode;
}): Promise<TokenPromptResult | null> {
  if (tokenPromptState.value) {
    tokenPromptState.value.resolve(null);
  }
  return new Promise<TokenPromptResult | null>((resolve) => {
    tokenPromptState.value = {
      nodeName: opts.nodeName,
      endpoint: opts.endpoint,
      needToken: opts.needToken ?? true,
      showMqttPassword: opts.showMqttPassword ?? false,
      mqttUsername: opts.mqttUsername,
      defaultStorageMode: opts.defaultStorageMode ?? "memory",
      resolve,
    };
  });
}

export function resolveTokenPrompt(result: TokenPromptResult | null): void {
  const current = tokenPromptState.value;
  if (!current) return;
  tokenPromptState.value = null;
  current.resolve(result);
}

export function toggleSidebar(): void {
  sidebarCollapsed.value = !sidebarCollapsed.value;
}

export async function copyToClipboard(text: string, okMsg?: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg ?? t("common.copied"), "success");
    return true;
  } catch {
    showToast(t("common.clipboardBlocked"), "warn");
    return false;
  }
}

export function useUiStore() {
  return {
    toasts,
    confirmState,
    tokenPromptState,
    sidebarCollapsed,
  };
}
