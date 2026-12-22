<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import { pushEscapeHandler, resolveConfirm, useUiStore } from "../stores/uiStore.ts";

const { t } = useI18n();
const { confirmState } = useUiStore();

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

watch(confirmState, (val) => {
  detachEscape();
  if (val) {
    removeEscape = pushEscapeHandler(() => resolveConfirm(false));
  }
});

onBeforeUnmount(detachEscape);
</script>

<template>
  <div v-if="confirmState" class="modal-backdrop modal-backdrop-top" @click.self="resolveConfirm(false)">
    <div class="modal-box" style="max-width: 420px">
      <div class="card-title" style="margin: 0">
        <span>{{ confirmState.title }}</span>
        <button class="btn btn-sm btn-icon" type="button" @click="resolveConfirm(false)">×</button>
      </div>
      <div style="color: var(--text-secondary); line-height: 1.55; white-space: pre-line; overflow-wrap: anywhere">
        {{ confirmState.message }}
      </div>
      <div class="modal-actions">
        <button class="btn" type="button" @click="resolveConfirm(false)">{{ t("common.cancel") }}</button>
        <button
          class="btn"
          :class="confirmState.danger ? 'btn-danger' : 'btn-primary'"
          type="button"
          @click="resolveConfirm(true)"
        >
          {{ confirmState.confirmLabel }}
        </button>
      </div>
    </div>
  </div>
</template>
