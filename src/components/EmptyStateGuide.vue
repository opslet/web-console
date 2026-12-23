<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script lang="ts">
import { ref } from "vue";

type QuickInstallOs = "linux" | "openwrt" | "windows";

function generateShortId(prefix: string, byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

// Keep generated quick-install IDs stable across tab switches (remounts)
const installOs = ref<QuickInstallOs>("linux");
const quickNodeId = ref<string>(generateShortId("node", 2));
const quickPrefix = ref<string>(generateShortId("opslet", 3));
</script>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "../i18n/index.ts";
import { useNodeStore } from "../stores/nodeStore.ts";
import {
  copyToClipboard,
  openAddNodeModal,
  openNodeIoModal,
} from "../stores/uiStore.ts";

const PUBLIC_MQTT_BROKER_TCP = "mqtts://broker.emqx.io:8883";
const PUBLIC_MQTT_BROKER_WSS = "wss://broker.emqx.io:8084/mqtt";
const INSTALL_SH_URL = "https://github.com/opslet/opslet/releases/latest/download/install.sh";
const INSTALL_PS1_URL = "https://github.com/opslet/opslet/releases/latest/download/install.ps1";

const { t } = useI18n();
const { nodes } = useNodeStore();

const isHttpsPage =
  typeof window !== "undefined" && window.location?.protocol === "https:";

const installCommand = computed(() => {
  if (installOs.value === "windows") {
    return [
      `$env:OPSLET_NODE_ID = '${quickNodeId.value}'`,
      `$env:OPSLET_MQTT = '${PUBLIC_MQTT_BROKER_TCP}'`,
      `$env:OPSLET_MQTT_PREFIX = '${quickPrefix.value}'`,
      `$env:OPSLET_ENCRYPT = 'true'`,
      `irm ${INSTALL_PS1_URL} | iex`,
    ].join("\n");
  }
  if (installOs.value === "openwrt") {
    return [
      `uclient-fetch -qO- ${INSTALL_SH_URL} \\`,
      `  | sh -s -- \\`,
      `    --id ${quickNodeId.value} \\`,
      `    --mqtt ${PUBLIC_MQTT_BROKER_TCP} \\`,
      `    --mqtt-prefix ${quickPrefix.value} \\`,
      `    --encrypt`,
    ].join("\n");
  }
  return [
    `curl -fsSL ${INSTALL_SH_URL} \\`,
    `  | sudo sh -s -- \\`,
    `    --id ${quickNodeId.value} \\`,
    `    --mqtt ${PUBLIC_MQTT_BROKER_TCP} \\`,
    `    --mqtt-prefix ${quickPrefix.value} \\`,
    `    --encrypt`,
  ].join("\n");
});

function refreshQuickIds(): void {
  quickNodeId.value = generateShortId("node", 2);
  quickPrefix.value = generateShortId("opslet", 3);
}

function copyInstallCommand(): void {
  void copyToClipboard(installCommand.value, t("guide.copiedCmdToast"));
}

function openQuickMqttPrefill(): void {
  openAddNodeModal({
    prefill: {
      name: quickNodeId.value,
      preferTransport: "mqtt",
      endpoint: PUBLIC_MQTT_BROKER_WSS,
      mqttNodeId: quickNodeId.value,
      mqttPrefix: quickPrefix.value,
      encrypt: true,
    },
  });
}
</script>

<template>
  <div class="guide-shell">
    <div class="card guide-hero">
      <div class="guide-hero-title">
        {{ nodes.length > 0 ? t("guide.titleAdd") : t("guide.title") }}
      </div>
      <div class="guide-hero-sub">{{ t("guide.subtitle") }}</div>
      <div class="guide-actions">
        <button
          class="btn btn-primary"
          type="button"
          @click="openAddNodeModal({ prefill: { preferTransport: 'mqtt' } })"
        >
          {{ t("guide.addMqtt") }}
        </button>
        <button
          class="btn"
          type="button"
          @click="openAddNodeModal({ prefill: { preferTransport: 'auto' } })"
        >
          {{ t("guide.addDirect") }}
        </button>
        <button class="btn" type="button" @click="openNodeIoModal('import')">
          {{ t("guide.importConfig") }}
        </button>
      </div>
    </div>

    <div class="guide-grid">
      <div class="card guide-card guide-card-featured">
        <div class="card-title" style="margin: 0; flex-wrap: wrap">
          <span>{{ t("guide.mqttTitle") }}</span>
          <span class="badge badge-cyan">{{ t("guide.mqttBadge") }}</span>
        </div>

        <p class="guide-desc">{{ t("guide.mqttDesc") }}</p>

        <div class="guide-install-box">
          <div class="guide-install-head">
            <div class="toolbar-row" style="flex-wrap: wrap">
              <span class="guide-install-label">{{ t("guide.quickInstall") }}</span>
              <button
                class="pill"
                :class="{ active: installOs === 'linux' }"
                type="button"
                @click="installOs = 'linux'"
              >
                {{ t("guide.osLinux") }}
              </button>
              <button
                class="pill"
                :class="{ active: installOs === 'openwrt' }"
                type="button"
                @click="installOs = 'openwrt'"
              >
                {{ t("guide.osOpenwrt") }}
              </button>
              <button
                class="pill"
                :class="{ active: installOs === 'windows' }"
                type="button"
                @click="installOs = 'windows'"
              >
                {{ t("guide.osWindows") }}
              </button>
            </div>
            <div class="toolbar-row">
              <button class="btn btn-sm" type="button" @click="refreshQuickIds">
                {{ t("guide.refreshIds") }}
              </button>
              <button class="btn btn-sm" type="button" @click="copyInstallCommand">
                {{ t("guide.copyCmd") }}
              </button>
            </div>
          </div>

          <pre class="guide-code mono">{{ installCommand }}</pre>

          <div v-if="installOs === 'openwrt'" class="guide-os-note">
            {{ t("guide.openwrtNote") }}
          </div>
          <div v-else-if="installOs === 'windows'" class="guide-os-note">
            {{ t("guide.windowsNote") }}
          </div>

          <div class="guide-prefill-row">
            <span style="font-size: 12px; color: var(--text-secondary)">
              {{ t("guide.prefillHint") }}
            </span>
            <button class="btn btn-sm btn-primary" type="button" @click="openQuickMqttPrefill">
              {{ t("guide.prefillAction") }}
            </button>
          </div>
        </div>

        <div class="warn-banner" style="margin-top: auto">{{ t("guide.publicBrokerNote") }}</div>
      </div>

      <div class="card guide-card">
        <div class="card-title" style="margin: 0; flex-wrap: wrap">
          <span>{{ t("guide.directTitle") }}</span>
          <span class="badge">{{ t("guide.directBadge") }}</span>
        </div>

        <p class="guide-desc">{{ t("guide.directDesc") }}</p>

        <ul class="guide-tips">
          <li>{{ t("guide.directTipCors") }}</li>
          <li v-if="isHttpsPage">{{ t("guide.directTipHttps") }}</li>
          <li>{{ t("guide.directTipOffline") }}</li>
        </ul>

        <div style="margin-top: auto">
          <button
            class="btn btn-sm"
            type="button"
            @click="openAddNodeModal({ prefill: { preferTransport: 'auto' } })"
          >
            {{ t("guide.addDirect") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
