<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { buildHttpBase, type TransportPreference } from "../client/nodeConnection.ts";
import {
  buildMqttWsUrl,
  isValidMqttEndpoint,
  isValidMqttPrefix,
  isValidNodeId,
} from "../proto/mqtt.ts";
import {
  addNode,
  type ManagedNode,
  resolveTokenStorageMode,
  selectNode,
  type TokenStorageMode,
  updateNode,
} from "../stores/nodeStore.ts";
import { pushEscapeHandler, showToast } from "../stores/uiStore.ts";

const props = defineProps<{
  open: boolean;
  editingNode: ManagedNode | null;
  cloneSource?: ManagedNode | null;
  defaultGroup?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

const DEFAULT_HTTP_ENDPOINT = "http://127.0.0.1:8380";
const DEFAULT_MQTT_ENDPOINT = "ws://127.0.0.1:9001/mqtt";

const showToken = ref(false);
const formName = ref("");
const formGroup = ref("");
const formEndpoint = ref("");
const formToken = ref("");
const formTokenStorage = ref<TokenStorageMode>("memory");
const formTransport = ref<TransportPreference>("auto");
const formMqttNodeId = ref("");
const formMqttPrefix = ref("opslet");
const formMqttUsername = ref("");
const formMqttPassword = ref("");
const formError = ref("");

function populateForm(): void {
  const source = props.editingNode ?? props.cloneSource ?? null;
  if (source) {
    formName.value = props.editingNode ? source.name : `${source.name}-副本`;
    formGroup.value = source.group ?? "";
    formEndpoint.value = source.endpoint;
    formToken.value = source.token;
    formTokenStorage.value = resolveTokenStorageMode(source);
    formTransport.value = source.preferTransport;
    formMqttNodeId.value = props.editingNode ? (source.mqttNodeId ?? "") : "";
    formMqttPrefix.value = source.mqttPrefix || "opslet";
    formMqttUsername.value = source.mqttUsername ?? "";
    formMqttPassword.value = source.mqttPassword ?? "";
  } else {
    formName.value = "";
    formGroup.value = props.defaultGroup ?? "";
    formEndpoint.value = DEFAULT_HTTP_ENDPOINT;
    formToken.value = "";
    formTokenStorage.value = "memory";
    formTransport.value = "auto";
    formMqttNodeId.value = "";
    formMqttPrefix.value = "opslet";
    formMqttUsername.value = "";
    formMqttPassword.value = "";
  }
  formError.value = "";
  showToken.value = false;
}

function clearSecrets(): void {
  formToken.value = "";
  formMqttPassword.value = "";
  showToken.value = false;
}

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

watch(
  () => [props.open, props.editingNode, props.cloneSource] as const,
  ([isOpen]) => {
    detachEscape();
    if (isOpen) {
      removeEscape = pushEscapeHandler(close);
      populateForm();
    } else {
      clearSecrets();
    }
  },
  { immediate: true },
);

onBeforeUnmount(detachEscape);

watch(formTransport, (next) => {
  if (!props.open || props.editingNode || props.cloneSource) return;
  const cur = formEndpoint.value.trim();
  if (next === "mqtt" && (!cur || cur === DEFAULT_HTTP_ENDPOINT)) {
    formEndpoint.value = DEFAULT_MQTT_ENDPOINT;
  } else if (next !== "mqtt" && (!cur || cur === DEFAULT_MQTT_ENDPOINT)) {
    formEndpoint.value = DEFAULT_HTTP_ENDPOINT;
  }
});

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
    warnings.push(
      isMqtt
        ? "明文传输风险：当前 MQTT Broker WebSocket 地址通过非加密 ws:// 连接非本机 Broker，命令与文件内容未受 TLS 加密保护，在非可信网络中建议改用 wss://。"
        : "明文传输风险：当前地址通过非加密 http:// / ws:// 连接非本机节点，命令输出与文件内容未受 TLS 加密保护，在非可信网络中建议改用 https:// 或 wss://。",
    );
  }
  const isHttpsPage = typeof window !== "undefined" && window.location?.protocol === "https:";
  if (isHttpsPage) {
    warnings.push(
      isMqtt
        ? "混合内容拦截提示：当前控制台运行在 HTTPS 页面下，浏览器通常会拦截对明文 ws:// Broker 的连接，请改用 wss:// 地址。"
        : "混合内容拦截提示：当前控制台运行在 HTTPS 页面下，浏览器通常会拦截对明文 http:// / ws:// 节点的请求，请改用 https:// / wss:// 地址。",
    );
  }
  return warnings;
});

function close(): void {
  clearSecrets();
  emit("close");
}

function submitNodeForm(): void {
  formError.value = "";
  const ep = formEndpoint.value.trim();
  const isMqtt = formTransport.value === "mqtt";
  if (!ep) {
    formError.value = isMqtt
      ? "请输入 MQTT Broker WebSocket 地址"
      : "请输入受控节点地址（Endpoint）";
    return;
  }
  if (isMqtt) {
    if (!isValidMqttEndpoint(ep)) {
      try {
        buildMqttWsUrl(ep);
      } catch (err) {
        formError.value = `MQTT Broker 地址无效：${(err as Error).message}`;
      }
      if (!formError.value) formError.value = "MQTT Broker 地址无效";
      return;
    }
    if (!isValidNodeId(formMqttNodeId.value.trim())) {
      formError.value = "目标节点 ID（node_id）必填，且仅允许 [A-Za-z0-9._:-]，长度 1..127";
      return;
    }
    const prefix = formMqttPrefix.value.trim() || "opslet";
    if (!isValidMqttPrefix(prefix)) {
      formError.value = "Topic 前缀不合法：需 1..127 可见 ASCII，且不得以 / 开头/结尾或包含 //、+、#";
      return;
    }
    if (formMqttPassword.value && !formMqttUsername.value.trim()) {
      formError.value = "填写 Broker 密码时必须同时填写 Broker 用户名";
      return;
    }
  } else {
    try {
      buildHttpBase(ep);
    } catch (err) {
      formError.value = `节点地址无效：${(err as Error).message}`;
      return;
    }
  }
  if (!formToken.value) {
    formError.value = "预共享 Token 不能为空";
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
  if (props.editingNode) {
    updateNode(props.editingNode.id, {
      name: formName.value.trim() || ep,
      group: formGroup.value.trim(),
      endpoint: ep,
      token: formToken.value,
      tokenStorage: storage,
      rememberToken: storage === "local",
      preferTransport: formTransport.value,
      ...mqttPatch,
    });
    showToast("节点配置已更新", "success");
  } else {
    const created = addNode({
      name: formName.value.trim() || ep,
      group: formGroup.value.trim() || undefined,
      endpoint: ep,
      token: formToken.value,
      tokenStorage: storage,
      rememberToken: storage === "local",
      preferTransport: formTransport.value,
      ...mqttPatch,
    });
    selectNode(created.id);
    showToast(`已添加节点 “${created.name}”`, "success");
  }
  close();
}
</script>

<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <form class="modal-box" style="max-width: 540px" @submit.prevent="submitNodeForm">
      <div class="card-title" style="margin: 0">
        <span>{{ editingNode ? "编辑节点" : cloneSource ? "克隆节点" : "添加受控节点" }}</span>
        <button class="btn btn-sm btn-icon" type="button" @click="close">×</button>
      </div>

      <div v-if="formError" class="error-banner">{{ formError }}</div>

      <div class="form-grid">
        <div class="form-row">
          <div>
            <label class="field-label">节点别名</label>
            <input v-model="formName" class="input" placeholder="如：OpenWrt-主路由 / HK-VPS-01" />
          </div>
          <div>
            <label class="field-label">分组标签（可选）</label>
            <input v-model="formGroup" class="input" placeholder="如：边缘网关 / 生产集群" />
          </div>
        </div>
        <div>
          <label class="field-label">首选传输协议</label>
          <select v-model="formTransport" class="select">
            <option value="auto">自动适配（优先 WS，无 WS 自动降级 HTTP）</option>
            <option value="ws">强制 WebSocket（/v1/ws + 16B 二进制帧）</option>
            <option value="http">强制 HTTP（/v1/rpc + 轮询日志 + /v1/file）</option>
            <option value="mqtt">MQTT Broker（WebSocket MQTT 3.1.1）</option>
          </select>
        </div>
        <div>
          <label class="field-label">
            {{ formTransport === "mqtt" ? "MQTT Broker WebSocket 地址" : "节点地址（Endpoint）" }}
          </label>
          <input
            v-model="formEndpoint"
            class="input mono"
            :placeholder="
              formTransport === 'mqtt'
                ? 'ws://127.0.0.1:9001/mqtt 或 wss://broker.example.com:8084/mqtt'
                : 'http://192.168.1.1:8380 或 ws://192.168.1.1:8380'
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
              <label class="field-label">目标节点 ID（node_id，必填）</label>
              <input
                v-model="formMqttNodeId"
                class="input mono"
                placeholder="如：router-01"
              />
            </div>
            <div>
              <label class="field-label">Topic 前缀</label>
              <input
                v-model="formMqttPrefix"
                class="input mono"
                placeholder="opslet"
              />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label class="field-label">Broker 用户名（可选）</label>
              <input
                v-model="formMqttUsername"
                class="input mono"
                placeholder="MQTT username"
                autocomplete="off"
              />
            </div>
            <div>
              <label class="field-label">Broker 密码（可选）</label>
              <input
                v-model="formMqttPassword"
                class="input mono"
                type="password"
                placeholder="MQTT password"
                autocomplete="new-password"
              />
            </div>
          </div>
          <div style="font-size: 12px; color: var(--text-muted)">
            MQTT 模式使用 WebSocket MQTT 3.1.1 连接 Broker，地址需指向 Broker 的 WebSocket 监听端口（如
            ws://127.0.0.1:9001/mqtt）。Broker 密码与预共享 Token 共用下方凭证保留策略。
          </div>
        </template>
        <div>
          <label class="field-label">预共享 Token</label>
          <div class="toolbar-row">
            <input
              v-model="formToken"
              class="input mono"
              :type="showToken ? 'text' : 'password'"
              placeholder="请输入节点预共享 Token（必填）"
            />
            <button class="btn btn-sm" type="button" @click="showToken = !showToken">
              {{ showToken ? "隐藏" : "显示" }}
            </button>
          </div>
          <div style="margin-top: 6px">
            <label class="field-label">凭证保留策略（Token / MQTT 密码）</label>
            <select v-model="formTokenStorage" class="select">
              <option value="memory">仅当前页面内存（默认，刷新后清除）</option>
              <option value="session">当前标签页 sessionStorage（刷新保留，关闭标签页清除）</option>
              <option value="local">本地持久化 localStorage（明文保存，长期记住）</option>
            </select>
          </div>
          <div v-if="formTokenStorage === 'local'" class="warn-banner" style="margin-top: 6px">
            安全提示：Token 与 MQTT Broker 密码将以明文持久化在浏览器 localStorage 中，同源脚本或可访问本机浏览器配置的环境均可读取，请勿在公共或共享设备上启用。
          </div>
        </div>
      </div>

      <div class="modal-actions">
        <button class="btn" type="button" @click="close">取消</button>
        <button class="btn btn-primary" type="submit">保存</button>
      </div>
    </form>
  </div>
</template>
