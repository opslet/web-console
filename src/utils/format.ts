// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { t } from "../i18n/index.ts";

export function formatBytes(n?: number): string {
  if (n === undefined || Number.isNaN(n)) return "-";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function formatTime(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8);
}

export function formatEta(loaded: number, total?: number, speedBps?: number): string {
  if (!total || total <= 0 || !speedBps || speedBps <= 0) return "";
  const remaining = Math.max(0, total - loaded);
  if (remaining === 0) return t("eta.almostDone");
  const sec = Math.ceil(remaining / speedBps);
  if (sec < 60) return t("eta.sec", { s: sec });
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return t("eta.minSec", { m, s: String(s).padStart(2, "0") });
  const h = Math.floor(m / 60);
  return t("eta.hourMin", { h, m: String(m % 60).padStart(2, "0") });
}

export function formatNodeStatus(status?: string): string {
  switch (status) {
    case "connected":
      return t("common.online");
    case "connecting":
      return t("common.connecting");
    case "error":
      return t("common.error");
    default:
      return t("common.offline");
  }
}
