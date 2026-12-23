// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import type { TransportPreference } from "../client/nodeConnection.ts";
import type { NodeFormPrefill } from "../stores/uiStore.ts";

const ADD_HASH_PREFIX = "#add?";
const MAX_ENDPOINT_LEN = 2048;
const MAX_NAME_LEN = 256;
const MAX_GROUP_LEN = 128;
const MAX_MQTT_NODE_ID_LEN = 127;
const MAX_MQTT_PREFIX_LEN = 127;
const MAX_MQTT_USER_LEN = 256;
const MAX_SECRET_LEN = 4096;

export type AddNodeHashErrorCode =
  | "missing_endpoint"
  | "invalid_transport"
  | "invalid_encrypt"
  | "param_too_long";

export type AddNodeHashResult =
  | { status: "none" }
  | { status: "ok"; prefill: NodeFormPrefill }
  | { status: "error"; code: AddNodeHashErrorCode };

function isTransportPreference(value: string): value is TransportPreference {
  return value === "auto" || value === "ws" || value === "http" || value === "mqtt";
}

export function parseAddNodeHash(rawHash: string): AddNodeHashResult {
  if (!rawHash.startsWith(ADD_HASH_PREFIX)) {
    return { status: "none" };
  }

  const params = new URLSearchParams(rawHash.slice(ADD_HASH_PREFIX.length));

  const endpoint = params.get("endpoint")?.trim() ?? "";
  if (!endpoint) {
    return { status: "error", code: "missing_endpoint" };
  }
  if (endpoint.length > MAX_ENDPOINT_LEN) {
    return { status: "error", code: "param_too_long" };
  }

  const rawTransport = params.get("transport")?.trim().toLowerCase() ?? "";
  const rawNode = params.get("node")?.trim() ?? "";

  let preferTransport: TransportPreference;
  if (rawTransport) {
    if (!isTransportPreference(rawTransport)) {
      return { status: "error", code: "invalid_transport" };
    }
    preferTransport = rawTransport;
  } else {
    preferTransport = rawNode ? "mqtt" : "auto";
  }

  const name = params.get("name")?.trim() ?? "";
  if (name.length > MAX_NAME_LEN) {
    return { status: "error", code: "param_too_long" };
  }

  const group = params.get("group")?.trim() ?? "";
  if (group.length > MAX_GROUP_LEN) {
    return { status: "error", code: "param_too_long" };
  }

  const token = params.get("token") ?? "";
  if (token.length > MAX_SECRET_LEN) {
    return { status: "error", code: "param_too_long" };
  }

  const rawEncrypt = params.get("encrypt");
  let encryptPrefill: boolean | undefined;
  if (rawEncrypt !== null) {
    if (rawEncrypt.length > 16) {
      return { status: "error", code: "invalid_encrypt" };
    }
    const trimmed = rawEncrypt.trim().toLowerCase();
    if (trimmed.length > 0) {
      if (trimmed === "1" || trimmed === "true") {
        encryptPrefill = true;
      } else if (trimmed === "0" || trimmed === "false") {
        encryptPrefill = false;
      } else {
        return { status: "error", code: "invalid_encrypt" };
      }
    }
  }

  const prefill: NodeFormPrefill = {
    preferTransport,
    endpoint,
    ...(encryptPrefill !== undefined ? { encrypt: encryptPrefill } : {}),
    ...(name ? { name } : {}),
    ...(group ? { group } : {}),
    ...(token ? { token } : {}),
  };

  if (preferTransport === "mqtt") {
    if (rawNode.length > MAX_MQTT_NODE_ID_LEN) {
      return { status: "error", code: "param_too_long" };
    }
    const prefix = params.get("prefix")?.trim() ?? "";
    if (prefix.length > MAX_MQTT_PREFIX_LEN) {
      return { status: "error", code: "param_too_long" };
    }
    const user = params.get("user")?.trim() ?? "";
    if (user.length > MAX_MQTT_USER_LEN) {
      return { status: "error", code: "param_too_long" };
    }
    const pass = params.get("pass") ?? "";
    if (pass.length > MAX_SECRET_LEN) {
      return { status: "error", code: "param_too_long" };
    }
    if (rawNode) prefill.mqttNodeId = rawNode;
    if (prefix) prefill.mqttPrefix = prefix;
    if (user) prefill.mqttUsername = user;
    if (pass) prefill.mqttPassword = pass;
  }

  return { status: "ok", prefill };
}

export function clearUrlHash(): void {
  if (typeof window === "undefined" || !window.location.hash) return;
  try {
    const baseUrl = window.location.href.split("#")[0];
    window.history.replaceState(null, "", baseUrl);
  } catch {
    try {
      window.location.replace("#");
    } catch {
      // ignore history/location restrictions in sandboxed environments
    }
  }
}
