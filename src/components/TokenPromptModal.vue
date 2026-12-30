<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import type { TokenStorageMode } from "../stores/nodeTypes.ts";
import { pushEscapeHandler, resolveTokenPrompt, useUiStore } from "../stores/uiStore.ts";

const { t } = useI18n();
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
  <div v-if="tokenPromptState" class="modal-backdrop modal-backdrop-top">
    <form class="modal-box" style="max-width: 440px" @submit.prevent="submit">
      <div class="card-title" style="margin: 0">
        <span>{{ tokenPromptState.needToken ? t("tokenPrompt.titleToken") : t("tokenPrompt.titleMqttPass") }}</span>
        <button class="btn btn-sm btn-icon" type="button" @click="cancel">×</button>
      </div>

      <div style="font-size: 12px; color: var(--text-secondary)">
        {{ t("tokenPrompt.descBefore") }}<strong>{{ tokenPromptState.nodeName }}</strong>
        <span class="mono" style="color: var(--text-muted); margin-left: 6px">({{ tokenPromptState.endpoint }})</span>{{ t("tokenPrompt.descAfter") }}
      </div>

      <div class="form-grid">
        <div v-if="tokenPromptState.needToken">
          <label class="field-label">{{ t("tokenPrompt.tokenLabel") }}</label>
          <div class="toolbar-row">
            <input
              ref="inputEl"
              v-model="tokenInput"
              class="input mono"
              :type="showToken ? 'text' : 'password'"
              :placeholder="t('tokenPrompt.tokenPlaceholder')"
              autocomplete="off"
            />
            <button class="btn btn-sm" type="button" @click="showToken = !showToken">
              {{ showToken ? t("common.hide") : t("common.show") }}
            </button>
          </div>
        </div>

        <div v-if="tokenPromptState.showMqttPassword">
          <label class="field-label">
            {{ t("tokenPrompt.mqttPassLabel", { user: tokenPromptState.mqttUsername ?? "" }) }}
          </label>
          <div class="toolbar-row">
            <input
              ref="mqttPassEl"
              v-model="mqttPasswordInput"
              class="input mono"
              :type="showToken ? 'text' : 'password'"
              :placeholder="t('tokenPrompt.mqttPassPlaceholder')"
              autocomplete="new-password"
            />
            <button
              v-if="!tokenPromptState.needToken"
              class="btn btn-sm"
              type="button"
              @click="showToken = !showToken"
            >
              {{ showToken ? t("common.hide") : t("common.show") }}
            </button>
          </div>
        </div>

        <div>
          <label class="field-label">{{ t("nodeForm.credStorage") }}</label>
          <select v-model="storageMode" class="select">
            <option value="memory">{{ t("nodeForm.storageMemory") }}</option>
            <option value="session">{{ t("nodeForm.storageSession") }}</option>
            <option value="local">{{ t("nodeForm.storageLocal") }}</option>
          </select>
          <div v-if="storageMode === 'local'" class="warn-banner" style="margin-top: 6px">
            {{ t("nodeForm.storageLocalWarn") }}
          </div>
        </div>
      </div>

      <div class="modal-actions">
        <button class="btn" type="button" @click="cancel">{{ t("common.cancel") }}</button>
        <button class="btn btn-primary" type="submit" :disabled="!canSubmit">{{ t("tokenPrompt.submit") }}</button>
      </div>
    </form>
  </div>
</template>
