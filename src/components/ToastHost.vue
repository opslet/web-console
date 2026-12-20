<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { dismissToast, useUiStore } from "../stores/uiStore.ts";

const { toasts } = useUiStore();
</script>

<template>
  <div v-if="toasts.length > 0" class="toast-host" aria-live="polite">
    <div
      v-for="item in toasts"
      :key="item.id"
      class="toast-item"
      :class="'toast-' + item.kind"
      @click="dismissToast(item.id)"
    >
      <span>{{ item.message }}</span>
    </div>
  </div>
</template>
