// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ref } from "vue";
import type { TransportPreference } from "../client/nodeConnection.ts";
import { t } from "../i18n/index.ts";
import type { ManagedNode, TokenStorageMode } from "./nodeTypes.ts";

export interface NodeFormPrefill {
  name?: string;
  group?: string;
  preferTransport?: TransportPreference;
  encrypt?: boolean;
  endpoint?: string;
  token?: string;
  mqttNodeId?: string;
  mqttPrefix?: string;
  mqttUsername?: string;
  mqttPassword?: string;
}

export interface NodeFormModalState {
  open: boolean;
  editingNode: ManagedNode | null;
  cloneSource: ManagedNode | null;
  defaultGroup: string;
  prefill: NodeFormPrefill | null;
  reconnectOnSave: boolean;
}

export interface NodeIoModalState {
  open: boolean;
  initialTab: "export" | "import";
}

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
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
const confirmState = ref<ConfirmState | null>(null);
const tokenPromptState = ref<TokenPromptState | null>(null);
const sidebarCollapsed = ref(false);
const guideOpen = ref(false);
const nodeFormModalState = ref<NodeFormModalState>({
  open: false,
  editingNode: null,
  cloneSource: null,
  defaultGroup: "",
  prefill: null,
  reconnectOnSave: false,
});
const nodeIoModalState = ref<NodeIoModalState>({
  open: false,
  initialTab: "export",
});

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

function clearToastTimer(id: number): void {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    toastTimers.delete(id);
  }
}

export function showToast(
  message: string,
  kind: ToastItem["kind"] = "info",
  durationMs = 2600,
): void {
  const id = nextToastId++;
  toasts.value.push({ id, kind, message });
  while (toasts.value.length > 5) {
    const evicted = toasts.value.shift();
    if (evicted) {
      clearToastTimer(evicted.id);
    }
  }
  if (Number.isFinite(durationMs) && durationMs > 0) {
    const timer = setTimeout(() => {
      toastTimers.delete(id);
      dismissToast(id);
    }, durationMs);
    toastTimers.set(id, timer);
  }
}

export function dismissToast(id: number): void {
  clearToastTimer(id);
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

export function toggleGuide(): void {
  guideOpen.value = !guideOpen.value;
}

export function closeGuide(): void {
  guideOpen.value = false;
}

export function openAddNodeModal(opts?: {
  defaultGroup?: string;
  prefill?: NodeFormPrefill;
}): void {
  nodeFormModalState.value = {
    open: true,
    editingNode: null,
    cloneSource: null,
    defaultGroup: opts?.defaultGroup ?? "",
    prefill: opts?.prefill ? { ...opts.prefill } : null,
    reconnectOnSave: false,
  };
}

export function openEditNodeModal(
  node: ManagedNode,
  opts?: { reconnectOnSave?: boolean },
): void {
  nodeFormModalState.value = {
    open: true,
    editingNode: node,
    cloneSource: null,
    defaultGroup: "",
    prefill: null,
    reconnectOnSave: Boolean(opts?.reconnectOnSave),
  };
}

export function openCloneNodeModal(node: ManagedNode): void {
  nodeFormModalState.value = {
    open: true,
    editingNode: null,
    cloneSource: node,
    defaultGroup: "",
    prefill: null,
    reconnectOnSave: false,
  };
}

export function closeNodeFormModal(): void {
  nodeFormModalState.value = {
    open: false,
    editingNode: null,
    cloneSource: null,
    defaultGroup: "",
    prefill: null,
    reconnectOnSave: false,
  };
}

export function openNodeIoModal(initialTab: "export" | "import" = "export"): void {
  nodeIoModalState.value = {
    open: true,
    initialTab,
  };
}

export function closeNodeIoModal(): void {
  nodeIoModalState.value = {
    open: false,
    initialTab: "export",
  };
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
    guideOpen,
    nodeFormModalState,
    nodeIoModalState,
  };
}
