// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { ref } from "vue";
import { en, type MessageKey } from "./en.ts";
import { zhCN } from "./zh-CN.ts";

export type Locale = "en" | "zh-CN";
export type { MessageKey };

export const LOCALE_STORAGE_KEY = "opslet.locale.v1";

const messages: Record<Locale, Record<MessageKey, string>> = {
  en,
  "zh-CN": zhCN,
};

export function isSimplifiedChineseTag(tag: string): boolean {
  const norm = tag.trim().toLowerCase().replace(/_/g, "-");
  return (
    norm === "zh-cn" ||
    norm === "zh-sg" ||
    norm === "zh-hans" ||
    norm.startsWith("zh-cn-") ||
    norm.startsWith("zh-sg-") ||
    norm.startsWith("zh-hans-")
  );
}

export function detectBrowserLocale(
  languages?: readonly string[],
  language?: string,
): Locale {
  const candidates: string[] = [];
  if (Array.isArray(languages)) {
    for (const item of languages) {
      if (typeof item === "string" && item.trim()) {
        candidates.push(item);
      }
    }
  }
  if (typeof language === "string" && language.trim() && !candidates.includes(language)) {
    candidates.push(language);
  }
  for (const raw of candidates) {
    const norm = raw.trim().toLowerCase().replace(/_/g, "-");
    if (isSimplifiedChineseTag(norm)) {
      return "zh-CN";
    }
    if (norm === "en" || norm.startsWith("en-")) {
      return "en";
    }
  }
  return "en";
}

function readSavedLocale(): Locale | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "en" || saved === "zh-CN") {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function resolveInitialLocale(): Locale {
  const saved = readSavedLocale();
  if (saved) return saved;
  if (typeof window !== "undefined" && typeof navigator !== "undefined") {
    return detectBrowserLocale(navigator.languages, navigator.language);
  }
  return "en";
}

function applyDocumentLang(next: Locale): void {
  if (typeof document !== "undefined") {
    document.documentElement.lang = next;
  }
}

const locale = ref<Locale>(resolveInitialLocale());
applyDocumentLang(locale.value);

export function setLocale(next: Locale, persist = true): void {
  locale.value = next;
  applyDocumentLang(next);
  if (persist && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }
}

export function toggleLocale(): void {
  setLocale(locale.value === "en" ? "zh-CN" : "en", true);
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const template = messages[locale.value][key] ?? en[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function useI18n() {
  return {
    locale,
    t,
    setLocale,
    toggleLocale,
  };
}
