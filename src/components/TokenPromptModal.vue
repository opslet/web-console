<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { TokenStorageMode } from "../stores/nodeTypes.ts";
import { pushEscapeHandler, resolveTokenPrompt, useUiStore } from "../stores/uiStore.ts";

const { tokenPromptState } = useUiStore();

const tokenInput = ref("");
const mqttPasswordInput = ref("");
const storageMode = ref<TokenStorageMode>("memory");
const showToken = ref(false);
const inputEl = ref<HTMLInputElement | null>(null);
const mqttPassEl = ref<HTMLInputElement | null>(null);

const canSubmit = computed(() => {
  const st = tokenPromptState.value;
  if (!st) return false;
  if (st.needToken && !tokenInput.value) return false;
  return true;
});

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

function cancel(): void {
  tokenInput.value = "";
  mqttPasswordInput.value = "";
  showToken.value = false;
  resolveTokenPrompt(null);
}

function submit(): void {
  if (!canSubmit.value) return;
  const st = tokenPromptState.value!;
  const result = {
    token: st.needToken ? tokenInput.value : undefined,
    mqttPassword: st.showMqttPassword ? mqttPasswordInput.value : undefined,
    storageMode: storageMode.value,
  };
  tokenInput.value = "";
  mqttPasswordInput.value = "";
  showToken.value = false;
  resolveTokenPrompt(result);
}

watch(tokenPromptState, (val) => {
  detachEscape();
  if (val) {
    removeEscape = pushEscapeHandler(cancel);
    tokenInput.value = "";
    mqttPasswordInput.value = "";
    storageMode.value = val.defaultStorageMode;
    showToken.value = false;
    void nextTick(() => {
      if (val.needToken) inputEl.value?.focus();
      else mqttPassEl.value?.focus();
    });
  }
});

onBeforeUnmount(detachEscape);
</script>

<template>
  <div v-if="tokenPromptState" class="modal-backdrop modal-backdrop-top" @click.self="cancel">
    <form class="modal-box" style="max-width: 440px" @submit.prevent="submit">
      <div class="card-title" style="margin: 0">
        <span>{{ tokenPromptState.needToken ? "输入节点连接凭证" : "输入 MQTT Broker 密码" }}</span>
        <button class="btn btn-sm btn-icon" type="button" @click="cancel">×</button>
      </div>

      <div style="font-size: 12px; color: var(--text-secondary)">
        连接节点 <strong>{{ tokenPromptState.nodeName }}</strong>
        <span class="mono" style="color: var(--text-muted); margin-left: 6px">
          ({{ tokenPromptState.endpoint }})
        </span>
        前需补填凭证。
      </div>

      <div class="form-grid">
        <div v-if="tokenPromptState.needToken">
          <label class="field-label">预共享 Token（必填）</label>
          <div class="toolbar-row">
            <input
              ref="inputEl"
              v-model="tokenInput"
              class="input mono"
              :type="showToken ? 'text' : 'password'"
              placeholder="请输入节点预共享 Token"
              autocomplete="off"
            />
            <button class="btn btn-sm" type="button" @click="showToken = !showToken">
              {{ showToken ? "隐藏" : "显示" }}
            </button>
          </div>
        </div>

        <div v-if="tokenPromptState.showMqttPassword">
          <label class="field-label">
            MQTT Broker 密码（用户 {{ tokenPromptState.mqttUsername }}，若无密码可留空）
          </label>
          <input
            ref="mqttPassEl"
            v-model="mqttPasswordInput"
            class="input mono"
            :type="showToken ? 'text' : 'password'"
            placeholder="请输入 MQTT Broker 密码（可选）"
            autocomplete="new-password"
          />
        </div>

        <div>
          <label class="field-label">凭证保留策略</label>
          <select v-model="storageMode" class="select">
            <option value="memory">仅当前页面内存（刷新页面后清除）</option>
            <option value="session">当前标签页 sessionStorage（刷新保留，关闭标签页清除）</option>
            <option value="local">本地持久化 localStorage（明文保存，仅限受信设备）</option>
          </select>
        </div>
      </div>

      <div class="modal-actions">
        <button class="btn" type="button" @click="cancel">取消</button>
        <button class="btn btn-primary" type="submit" :disabled="!canSubmit">确认并连接</button>
      </div>
    </form>
  </div>
</template>
