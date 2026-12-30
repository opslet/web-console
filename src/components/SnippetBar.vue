<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { useI18n } from "../i18n/index.ts";
import {
  addSnippet,
  type CommandSnippet,
  hasLineBreak,
  removeSnippet,
  resolveSnippetIsScript,
  updateSnippet,
  useSnippetStore,
} from "../stores/snippetStore.ts";
import { pushEscapeHandler, requestConfirm, showToast } from "../stores/uiStore.ts";

const { t } = useI18n();

defineProps<{
  disabled?: boolean;
}>();

const emit = defineEmits<{
  fill: [snippet: CommandSnippet];
  run: [snippet: CommandSnippet];
}>();

const { snippets } = useSnippetStore();

const showModal = ref(false);
const editingId = ref<string | null>(null);
const formName = ref("");
const formCommand = ref("");
const formIsScript = ref(false);
const formError = ref("");
const formHasLineBreak = computed(() => hasLineBreak(formCommand.value));
// Track whether Script mode was enabled automatically due to line breaks so
// deleting the line break can cleanly revert it unless the user chose Script manually.
let autoEnabledScript = false;

watch(formCommand, (val) => {
  if (hasLineBreak(val)) {
    if (!formIsScript.value) {
      formIsScript.value = true;
      autoEnabledScript = true;
    }
  } else if (autoEnabledScript) {
    formIsScript.value = false;
    autoEnabledScript = false;
  }
});

function resetForm(): void {
  editingId.value = null;
  formName.value = "";
  formCommand.value = "";
  formIsScript.value = false;
  autoEnabledScript = false;
  formError.value = "";
}

function openModal(): void {
  resetForm();
  showModal.value = true;
}

function closeModal(): void {
  showModal.value = false;
  resetForm();
}

function startEdit(s: CommandSnippet): void {
  editingId.value = s.id;
  formName.value = s.name;
  formCommand.value = s.command;
  formIsScript.value = resolveSnippetIsScript(s.command, s.isScript);
  autoEnabledScript = false;
  formError.value = "";
}

function submitForm(): void {
  formError.value = "";
  const isScript = resolveSnippetIsScript(formCommand.value, formIsScript.value);
  try {
    if (editingId.value) {
      updateSnippet(editingId.value, {
        name: formName.value,
        command: formCommand.value,
        isScript,
      });
      showToast(t("snippets.updatedToast"), "success");
    } else {
      addSnippet({
        name: formName.value,
        command: formCommand.value,
        isScript,
      });
      showToast(t("snippets.addedToast"), "success");
    }
    resetForm();
  } catch (err) {
    formError.value = (err as Error).message;
  }
}

async function handleDelete(s: CommandSnippet): Promise<void> {
  const ok = await requestConfirm({
    title: t("snippets.deleteTitle"),
    message: t("snippets.deleteConfirm", { name: s.name }),
    confirmLabel: t("common.delete"),
    danger: true,
  });
  if (!ok) return;
  removeSnippet(s.id);
  if (editingId.value === s.id) resetForm();
  showToast(t("snippets.deletedToast"), "info");
}

let removeEscape: (() => void) | null = null;

function detachEscape(): void {
  if (removeEscape) {
    removeEscape();
    removeEscape = null;
  }
}

watch(showModal, (open) => {
  detachEscape();
  if (open) {
    removeEscape = pushEscapeHandler(closeModal);
  }
});

onDeactivated(() => {
  if (showModal.value) closeModal();
  detachEscape();
});

onBeforeUnmount(detachEscape);
</script>

<template>
  <div class="toolbar-row" style="flex-wrap: wrap; gap: 6px">
    <button class="pill" type="button" @click="openModal">
      {{ t("snippets.button", { count: snippets.length }) }}
    </button>

    <template v-for="s in snippets" :key="s.id">
      <span class="badge" style="gap: 4px; padding: 2px 6px">
        <button
          type="button"
          style="background: none; border: none; padding: 0; color: var(--text-primary); font-size: 11.5px"
          :title="t('snippets.fillTitle', { cmd: s.command })"
          @click="emit('fill', s)"
        >
          {{ s.name }}
        </button>
        <button
          type="button"
          :disabled="disabled"
          style="background: none; border: none; padding: 0 2px; color: var(--accent); font-size: 11px"
          :title="t('snippets.runTitle')"
          @click="emit('run', s)"
        >
          ▶
        </button>
      </span>
    </template>

    <div v-if="showModal" class="modal-backdrop">
      <div class="modal-box" style="max-width: 580px; max-height: 85vh; overflow-y: auto">
        <div class="card-title" style="margin: 0">
          <span>{{ t("snippets.modalTitle") }}</span>
          <button class="btn btn-sm btn-icon" type="button" @click="closeModal">×</button>
        </div>

        <div v-if="formError" class="error-banner">{{ formError }}</div>

        <form class="form-grid" @submit.prevent="submitForm">
          <div class="toolbar-row">
            <input
              v-model="formName"
              class="input"
              :placeholder="t('snippets.namePlaceholder')"
            />
            <label
              class="checkbox-label"
              style="white-space: nowrap"
              :title="formHasLineBreak ? t('snippets.multilineScriptHint') : undefined"
            >
              <input v-model="formIsScript" type="checkbox" :disabled="formHasLineBreak" />
              <span>{{ t("snippets.isScript") }}</span>
            </label>
          </div>
          <textarea
            v-model="formCommand"
            class="textarea mono"
            :rows="formIsScript ? 4 : 2"
            :placeholder="t('snippets.cmdPlaceholder')"
          />
          <div class="toolbar-row" style="justify-content: flex-end">
            <button v-if="editingId" class="btn btn-sm" type="button" @click="resetForm">
              {{ t("snippets.cancelEdit") }}
            </button>
            <button
              class="btn btn-sm btn-primary"
              type="submit"
              :disabled="!formName.trim() || !formCommand.trim()"
            >
              {{ editingId ? t("snippets.saveChanges") : t("snippets.addSnippet") }}
            </button>
          </div>
        </form>

        <div style="border-top: 1px solid var(--border); padding-top: 10px">
          <div v-if="snippets.length === 0" class="empty-state" style="padding: 18px">
            {{ t("snippets.empty") }}
          </div>
          <div v-else style="display: flex; flex-direction: column; gap: 6px">
            <div v-for="s in snippets" :key="s.id" class="kv-item">
              <div class="toolbar-row" style="justify-content: space-between; margin-bottom: 4px">
                <div class="toolbar-row">
                  <strong>{{ s.name }}</strong>
                  <span class="badge">{{ s.isScript ? t("snippets.badgeScript") : t("snippets.badgeLine") }}</span>
                </div>
                <div class="toolbar-row">
                  <button
                    class="btn btn-sm"
                    type="button"
                    @click="emit('fill', s); closeModal()"
                  >
                    {{ t("exec.fill") }}
                  </button>
                  <button
                    class="btn btn-sm btn-primary"
                    type="button"
                    :disabled="disabled"
                    @click="emit('run', s); closeModal()"
                  >
                    {{ t("exec.run") }}
                  </button>
                  <button class="btn btn-sm" type="button" @click="startEdit(s)">{{ t("common.edit") }}</button>
                  <button
                    class="btn btn-sm btn-danger-soft"
                    type="button"
                    @click="handleDelete(s)"
                  >
                    {{ t("common.delete") }}
                  </button>
                </div>
              </div>
              <pre class="mono" style="margin: 0; font-size: 11.5px; color: var(--text-secondary); white-space: pre-wrap; word-break: break-all">{{ s.command }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
