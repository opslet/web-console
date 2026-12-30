<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import {
  buildHttpBase,
  type MqttConnectionOptions,
  NodeConnection,
  type TransportPreference,
} from "../client/nodeConnection.ts";
import { useI18n } from "../i18n/index.ts";
import {
  buildMqttWsUrl,
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId,
} from "../proto/mqtt.ts";
import { randomBytes } from "../proto/sec.ts";
import { bytesToHex } from "../proto/sha256.ts";
import {
  addNode,
  connectNodeInteractive,
  findDuplicateNode,
  type ManagedNode,
  resolveTokenStorageMode,
  selectNode,
  type TokenStorageMode,
  updateNode,
} from "../stores/nodeStore.ts";
import { type NodeFormPrefill, pushEscapeHandler, showToast } from "../stores/uiStore.ts";

const props = defineProps<{
  open: boolean;
  editingNode: ManagedNode | null;
  cloneSource?: ManagedNode | null;
  defaultGroup?: string;
  prefill?: NodeFormPrefill | null;
  reconnectOnSave?: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { t } = useI18n();
const DEFAULT_HTTP_ENDPOINT = "http://127.0.0.1:8380";
const DEFAULT_MQTT_ENDPOINT = "ws://127.0.0.1:9001/mqtt";

const showToken = ref(false);
const tokenInputRef = ref<HTMLInputElement | null>(null);
const formName = ref("");
const formGroup = ref("");
const formEndpoint = ref("");
const formToken = ref("");
const formTokenStorage = ref<TokenStorageMode>("memory");
const formTransport = ref<TransportPreference>("auto");
const formEncrypt = ref(false);
const formMqttNodeId = ref("");
const formMqttPrefix = ref("opslet");
const formMqttUsername = ref("");
const formMqttPassword = ref("");
const formError = ref("");
const testingConn = ref(false);
const testResult = ref<{ ok: boolean; message: string } | null>(null);
let activeTestConn: NodeConnection | null = null;
let testEpoch = 0;

function cancelTestConnection(clearResult = false): void {
  testEpoch += 1;
  if (activeTestConn) {
    const conn = activeTestConn;
    activeTestConn = null;
    conn.disconnect();
  }
  testingConn.value = false;
  if (clearResult) {
    testResult.value = null;
  }
}

function populateForm(): void {
  cancelTestConnection(true);
  const source = props.editingNode ?? props.cloneSource ?? null;
  if (source) {
    formName.value = props.editingNode ? source.name : `${source.name}${t("nodeForm.copySuffix")}`;
    formGroup.value = source.group ?? "";
    formEndpoint.value = source.endpoint;
    formToken.value = source.token;
    formTokenStorage.value = resolveTokenStorageMode(source);
    formTransport.value = source.preferTransport;
    formEncrypt.value = Boolean(source.encrypt);
    formMqttNodeId.value = props.editingNode ? (source.mqttNodeId ?? "") : "";
    formMqttPrefix.value = source.mqttPrefix || "opslet";
    formMqttUsername.value = source.mqttUsername ?? "";
    formMqttPassword.value = source.mqttPassword ?? "";
  } else {
    const prefill = props.prefill;
    const transport = prefill?.preferTransport ?? "auto";
    formName.value = prefill?.name ?? "";
    formGroup.value = prefill?.group ?? props.defaultGroup ?? "";
    formTransport.value = transport;
    formEncrypt.value = Boolean(prefill?.encrypt);
    formEndpoint.value =
      prefill?.endpoint?.trim() ||
      (transport === "mqtt" ? DEFAULT_MQTT_ENDPOINT : DEFAULT_HTTP_ENDPOINT);
    formToken.value = prefill?.token ?? "";
    formTokenStorage.value = "memory";
    formMqttNodeId.value = prefill?.mqttNodeId ?? "";
    formMqttPrefix.value = prefill?.mqttPrefix || "opslet";
    formMqttUsername.value = prefill?.mqttUsername ?? "";
    formMqttPassword.value = prefill?.mqttPassword ?? "";
  }
  formError.value = "";
  showToken.value = false;
}

function clearSecrets(): void {
  formToken.value = "";
  formMqttPassword.value = "";
  showToken.value = false;
}

function generateRandomToken(): void {
  try {
    formToken.value = bytesToHex(randomBytes(16));
    showToken.value = true;
  } catch (err) {
    formError.value = (err as Error).message;
  }
}

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

watch(
  () => [props.open, props.editingNode, props.cloneSource, props.prefill] as const,
  ([isOpen]) => {
    detachEscape();
    if (isOpen) {
      removeEscape = pushEscapeHandler(close);
      populateForm();
      if (
        !props.editingNode &&
        !props.cloneSource &&
        props.prefill?.endpoint?.trim() &&
        !props.prefill?.token
      ) {
        void nextTick(() => {
          tokenInputRef.value?.focus();
        });
      }
    } else {
      cancelTestConnection(true);
      clearSecrets();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  detachEscape();
  cancelTestConnection(true);
});

watch(
  [
    formTransport,
    formEncrypt,
    formEndpoint,
    formToken,
    formMqttNodeId,
    formMqttPrefix,
    formMqttUsername,
    formMqttPassword,
  ],
  () => {
    if (testingConn.value || testResult.value) {
      cancelTestConnection(true);
    }
  },
);

function handleTransportChange(ev: Event): void {
  if (props.editingNode || props.cloneSource) return;
  const next = (ev.target as HTMLSelectElement).value as TransportPreference;
  const cur = formEndpoint.value.trim();
  if (next === "mqtt" && (!cur || cur === DEFAULT_HTTP_ENDPOINT)) {
    formEndpoint.value = DEFAULT_MQTT_ENDPOINT;
  } else if (next !== "mqtt" && (!cur || cur === DEFAULT_MQTT_ENDPOINT)) {
    formEndpoint.value = DEFAULT_HTTP_ENDPOINT;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
  );
}

const endpointWarnings = computed<string[]>(() => {
  if (!props.open) return [];
  const raw = formEndpoint.value.trim();
  if (!raw) return [];
  const isMqtt = formTransport.value === "mqtt";
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
    ? raw
    : `${isMqtt ? "ws" : "http"}://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return [];
  }
  const isPlaintext = u.protocol === "http:" || u.protocol === "ws:";
  if (!isPlaintext) return [];
  const warnings: string[] = [];
  if (!isLoopbackHost(u.hostname)) {
    warnings.push(isMqtt ? t("nodeForm.warnPlaintextMqtt") : t("nodeForm.warnPlaintext"));
  }
  const isHttpsPage = typeof window !== "undefined" && window.location?.protocol === "https:";
  if (isHttpsPage) {
    warnings.push(isMqtt ? t("nodeForm.warnMixedContentMqtt") : t("nodeForm.warnMixedContent"));
  }
  return warnings;
});

function close(): void {
  cancelTestConnection(true);
  clearSecrets();
  emit("close");
}

interface ValidatedConnectionInput {
  ep: string;
  isMqtt: boolean;
  preferTransport: TransportPreference;
  encrypt: boolean;
  token: string;
  mqttOptions?: MqttConnectionOptions;
}

function validateConnectionFields(opts: { requireToken: boolean }): ValidatedConnectionInput | null {
  formError.value = "";
  const ep = formEndpoint.value.trim();
  const isMqtt = formTransport.value === "mqtt";
  if (!ep) {
    formError.value = isMqtt
      ? t("nodeForm.errMqttEndpointRequired")
      : t("nodeForm.errEndpointRequired");
    return null;
  }
  if (isMqtt) {
    if (!isValidMqttEndpoint(ep)) {
      try {
        buildMqttWsUrl(ep);
      } catch (err) {
        formError.value = t("nodeForm.errMqttEndpointInvalidDetail", { msg: (err as Error).message });
      }
      if (!formError.value) formError.value = t("nodeForm.errMqttEndpointInvalid");
      return null;
    }
    if (!isValidNodeId(formMqttNodeId.value.trim())) {
      formError.value = t("nodeForm.errMqttNodeId");
      return null;
    }
    const prefix = formMqttPrefix.value.trim() || "opslet";
    if (!isValidMqttPrefix(prefix)) {
      formError.value = t("nodeForm.errMqttPrefix");
      return null;
    }
    if (formMqttPassword.value && !formMqttUsername.value.trim()) {
      formError.value = t("nodeForm.errMqttPassNeedsUser");
      return null;
    }
  } else {
    try {
      buildHttpBase(ep);
    } catch (err) {
      formError.value = t("nodeForm.errEndpointInvalid", { msg: (err as Error).message });
      return null;
    }
  }
  if (opts.requireToken && !formToken.value) {
    formError.value = t("nodeForm.errTokenRequired");
    return null;
  }
  return {
    ep,
    isMqtt,
    preferTransport: formTransport.value,
    encrypt: formEncrypt.value,
    token: formToken.value,
    mqttOptions: isMqtt
      ? {
          nodeId: formMqttNodeId.value.trim(),
          prefix: formMqttPrefix.value.trim() || "opslet",
          username: formMqttUsername.value.trim() || undefined,
          password: formMqttPassword.value || undefined,
        }
      : undefined,
  };
}

async function testConnection(): Promise<void> {
  if (testingConn.value) {
    cancelTestConnection(true);
    return;
  }
  testResult.value = null;
  const validated = validateConnectionFields({ requireToken: true });
  if (!validated) return;

  const epoch = ++testEpoch;
  testingConn.value = true;
  const conn = new NodeConnection(
    validated.ep,
    validated.token,
    validated.preferTransport,
    {},
    10000,
    validated.mqttOptions,
    validated.encrypt,
  );
  activeTestConn = conn;
  const t0 = Date.now();
  try {
    const info = await conn.connect();
    const transport = (conn.activeTransport ?? validated.preferTransport).toUpperCase();
    const rtt = Math.max(0, Date.now() - t0);
    if (epoch !== testEpoch || !props.open) return;
    const osArch = [info.os, info.arch].filter(Boolean).join("/");
    const meta = [info.hostname, osArch, info.version].filter(Boolean).join(" · ");
    testResult.value = {
      ok: true,
      message: meta
        ? t("nodeForm.testOkWithMeta", { transport, rtt, meta })
        : t("nodeForm.testOk", { transport, rtt }),
    };
  } catch (err) {
    if (epoch !== testEpoch || !props.open) return;
    const msg = err instanceof Error && err.message ? err.message : String(err);
    testResult.value = {
      ok: false,
      message: t("nodeForm.testFailed", { msg }),
    };
  } finally {
    conn.disconnect();
    if (activeTestConn === conn) {
      activeTestConn = null;
    }
    if (epoch === testEpoch) {
      testingConn.value = false;
    }
  }
}

function submitNodeForm(): void {
  cancelTestConnection(true);
  const requireToken = !props.editingNode || Boolean(props.editingNode.token);
  const validated = validateConnectionFields({ requireToken });
  if (!validated) return;
  const { ep, isMqtt } = validated;
  const dup = findDuplicateNode(
    {
      group: formGroup.value.trim() || undefined,
      endpoint: ep,
      preferTransport: formTransport.value,
      mqttNodeId: isMqtt ? formMqttNodeId.value.trim() : undefined,
      mqttPrefix: isMqtt ? formMqttPrefix.value.trim() || "opslet" : undefined,
    },
    props.editingNode?.id,
  );
  if (dup) {
    formError.value = t("nodeForm.errDuplicateNode", { name: dup.name });
    return;
  }
  const mqttPatch = isMqtt
    ? {
        mqttNodeId: formMqttNodeId.value.trim(),
        mqttPrefix: formMqttPrefix.value.trim() || "opslet",
        mqttUsername: formMqttUsername.value.trim() || undefined,
        mqttPassword: formMqttPassword.value,
      }
    : {
        mqttNodeId: undefined,
        mqttPrefix: undefined,
        mqttUsername: undefined,
        mqttPassword: "",
      };
  const storage = formTokenStorage.value;
  let reconnectTargetId: string | null = null;
  try {
    if (props.editingNode) {
      updateNode(props.editingNode.id, {
        name: formName.value.trim() || ep,
        group: formGroup.value.trim(),
        endpoint: ep,
        token: formToken.value,
        tokenStorage: storage,
        rememberToken: storage === "local",
        preferTransport: formTransport.value,
        encrypt: formEncrypt.value,
        ...mqttPatch,
      });
      if (props.reconnectOnSave) {
        reconnectTargetId = props.editingNode.id;
      }
      showToast(t("nodeForm.updatedToast"), "success");
    } else {
      const created = addNode({
        name: formName.value.trim() || ep,
        group: formGroup.value.trim() || undefined,
        endpoint: ep,
        token: formToken.value,
        tokenStorage: storage,
        rememberToken: storage === "local",
        preferTransport: formTransport.value,
        encrypt: formEncrypt.value,
        ...mqttPatch,
      });
      selectNode(created.id);
      showToast(t("nodeForm.addedToast", { name: created.name }), "success");
    }
  } catch (err) {
    formError.value = (err as Error).message;
    return;
  }
  close();
  if (reconnectTargetId) {
    void connectNodeInteractive(reconnectTargetId).catch((err) => {
      showToast((err as Error).message, "error");
    });
  }
}
</script>

<template>
  <div v-if="open" class="modal-backdrop">
    <form class="modal-box" style="max-width: 540px" @submit.prevent="submitNodeForm">
      <div class="card-title" style="margin: 0">
        <span>
          {{ editingNode ? t("nodeForm.titleEdit") : cloneSource ? t("nodeForm.titleClone") : t("nodeForm.titleAdd") }}
        </span>
        <button class="btn btn-sm btn-icon" type="button" @click="close">×</button>
      </div>

      <div v-if="formError" class="error-banner">{{ formError }}</div>

      <div class="form-grid">
        <div class="form-row">
          <div>
            <label class="field-label">{{ t("nodeForm.name") }}</label>
            <input v-model="formName" class="input" :placeholder="t('nodeForm.namePlaceholder')" />
          </div>
          <div>
            <label class="field-label">{{ t("nodeForm.group") }}</label>
            <input v-model="formGroup" class="input" :placeholder="t('nodeForm.groupPlaceholder')" />
          </div>
        </div>
        <div>
          <label class="field-label">{{ t("nodeForm.transport") }}</label>
          <select v-model="formTransport" class="select" @change="handleTransportChange">
            <option value="auto">{{ t("nodeForm.transportAuto") }}</option>
            <option value="ws">{{ t("nodeForm.transportWs") }}</option>
            <option value="http">{{ t("nodeForm.transportHttp") }}</option>
            <option value="mqtt">{{ t("nodeForm.transportMqtt") }}</option>
          </select>
        </div>
        <div>
          <label class="field-label">
            {{ formTransport === "mqtt" ? t("nodeForm.mqttEndpoint") : t("nodeForm.endpoint") }}
          </label>
          <input
            v-model="formEndpoint"
            class="input mono"
            :placeholder="
              formTransport === 'mqtt'
                ? t('nodeForm.mqttEndpointPlaceholder')
                : t('nodeForm.endpointPlaceholder')
            "
          />
          <div
            v-for="(warn, idx) in endpointWarnings"
            :key="idx"
            class="warn-banner"
            style="margin-top: 6px"
          >
            {{ warn }}
          </div>
        </div>
        <template v-if="formTransport === 'mqtt'">
          <div class="form-row">
            <div>
              <label class="field-label">{{ t("nodeForm.mqttNodeId") }}</label>
              <input
                v-model="formMqttNodeId"
                class="input mono"
                :placeholder="t('nodeForm.mqttNodeIdPlaceholder')"
              />
            </div>
            <div>
              <label class="field-label">{{ t("nodeForm.mqttPrefix") }}</label>
              <input
                v-model="formMqttPrefix"
                class="input mono"
                placeholder="opslet"
              />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label class="field-label">{{ t("nodeForm.mqttUser") }}</label>
              <input
                v-model="formMqttUsername"
                class="input mono"
                :placeholder="t('nodeForm.mqttUserPlaceholder')"
                autocomplete="off"
              />
            </div>
            <div>
              <label class="field-label">{{ t("nodeForm.mqttPass") }}</label>
              <input
                v-model="formMqttPassword"
                class="input mono"
                type="password"
                :placeholder="t('nodeForm.mqttPassPlaceholder')"
                autocomplete="new-password"
              />
            </div>
          </div>
          <div style="font-size: 12px; color: var(--text-muted)">
            {{ t("nodeForm.mqttHint") }}
          </div>
        </template>
        <div>
          <label class="field-label">{{ t("nodeForm.token") }}</label>
          <div class="toolbar-row">
            <input
              ref="tokenInputRef"
              v-model="formToken"
              class="input mono"
              :type="showToken ? 'text' : 'password'"
              :placeholder="t('nodeForm.tokenPlaceholder')"
              autocomplete="new-password"
            />
            <button
              class="btn btn-sm"
              type="button"
              :title="t('nodeForm.generateTokenTitle')"
              @click="generateRandomToken"
            >
              {{ t("nodeForm.generateToken") }}
            </button>
            <button class="btn btn-sm" type="button" @click="showToken = !showToken">
              {{ showToken ? t("common.hide") : t("common.show") }}
            </button>
          </div>
          <div style="margin-top: 6px">
            <label class="field-label">{{ t("nodeForm.credStorage") }}</label>
            <select v-model="formTokenStorage" class="select">
              <option value="memory">{{ t("nodeForm.storageMemory") }}</option>
              <option value="session">{{ t("nodeForm.storageSession") }}</option>
              <option value="local">{{ t("nodeForm.storageLocal") }}</option>
            </select>
          </div>
          <div v-if="formTokenStorage === 'local'" class="warn-banner" style="margin-top: 6px">
            {{ t("nodeForm.storageLocalWarn") }}
          </div>
        </div>
        <div>
          <label class="checkbox-label">
            <input v-model="formEncrypt" type="checkbox" />
            <span>{{ t("nodeForm.encrypt") }}</span>
          </label>
          <div style="font-size: 12px; color: var(--text-muted); margin-top: 4px">
            {{ t("nodeForm.encryptHint") }}
          </div>
        </div>
      </div>

      <div
        v-if="testResult"
        :class="testResult.ok ? 'success-banner' : 'error-banner'"
      >
        {{ testResult.message }}
      </div>

      <div class="modal-actions">
        <button
          class="btn"
          style="margin-right: auto"
          type="button"
          @click="testConnection"
        >
          {{ testingConn ? t("nodeForm.cancelTest") : t("nodeForm.testConn") }}
        </button>
        <button class="btn" type="button" @click="close">{{ t("common.cancel") }}</button>
        <button class="btn btn-primary" type="submit">{{ t("common.save") }}</button>
      </div>
    </form>
  </div>
</template>
