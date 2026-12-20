<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com> -->

<script setup lang="ts">
import { onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import {
  addSnippet,
  type CommandSnippet,
  removeSnippet,
  updateSnippet,
  useSnippetStore,
} from "../stores/snippetStore.ts";
import { pushEscapeHandler, requestConfirm, showToast } from "../stores/uiStore.ts";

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

function resetForm(): void {
  editingId.value = null;
  formName.value = "";
  formCommand.value = "";
  formIsScript.value = false;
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
  formIsScript.value = s.isScript;
  formError.value = "";
}

function submitForm(): void {
  formError.value = "";
  try {
    if (editingId.value) {
      updateSnippet(editingId.value, {
        name: formName.value,
        command: formCommand.value,
        isScript: formIsScript.value,
      });
      showToast("已更新快捷指令", "success");
    } else {
      addSnippet({
        name: formName.value,
        command: formCommand.value,
        isScript: formIsScript.value,
      });
      showToast("已添加快捷指令", "success");
    }
    resetForm();
  } catch (err) {
    formError.value = (err as Error).message;
  }
}

async function handleDelete(s: CommandSnippet): Promise<void> {
  const ok = await requestConfirm({
    title: "删除快捷指令",
    message: `确定删除快捷指令 “${s.name}”？`,
    confirmLabel: "删除",
    danger: true,
  });
  if (!ok) return;
  removeSnippet(s.id);
  if (editingId.value === s.id) resetForm();
  showToast("已删除快捷指令", "info");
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
      快捷指令 ({{ snippets.length }})
    </button>

    <template v-for="s in snippets" :key="s.id">
      <span class="badge" style="gap: 4px; padding: 2px 6px">
        <button
          type="button"
          style="background: none; border: none; padding: 0; color: var(--text-primary); font-size: 11.5px"
          :title="`点击填入：${s.command}`"
          @click="emit('fill', s)"
        >
          {{ s.name }}
        </button>
        <button
          type="button"
          :disabled="disabled"
          style="background: none; border: none; padding: 0 2px; color: var(--accent); font-size: 11px"
          title="直接执行"
          @click="emit('run', s)"
        >
          ▶
        </button>
      </span>
    </template>

    <div v-if="showModal" class="modal-backdrop" @click.self="closeModal">
      <div class="modal-box" style="max-width: 580px; max-height: 85vh; overflow-y: auto">
        <div class="card-title" style="margin: 0">
          <span>快捷指令模板管理</span>
          <button class="btn btn-sm btn-icon" type="button" @click="closeModal">×</button>
        </div>

        <div v-if="formError" class="error-banner">{{ formError }}</div>

        <form class="form-grid" @submit.prevent="submitForm">
          <div class="toolbar-row">
            <input
              v-model="formName"
              class="input"
              placeholder="模板名称，如：查看磁盘与负载"
            />
            <label class="checkbox-label" style="white-space: nowrap">
              <input v-model="formIsScript" type="checkbox" />
              <span>多行脚本</span>
            </label>
          </div>
          <textarea
            v-model="formCommand"
            class="textarea mono"
            :rows="formIsScript ? 4 : 2"
            placeholder="输入命令或脚本内容..."
          />
          <div class="toolbar-row" style="justify-content: flex-end">
            <button v-if="editingId" class="btn btn-sm" type="button" @click="resetForm">
              取消编辑
            </button>
            <button
              class="btn btn-sm btn-primary"
              type="submit"
              :disabled="!formName.trim() || !formCommand.trim()"
            >
              {{ editingId ? "保存修改" : "添加模板" }}
            </button>
          </div>
        </form>

        <div style="border-top: 1px solid var(--border); padding-top: 10px">
          <div v-if="snippets.length === 0" class="empty-state" style="padding: 18px">
            暂无快捷指令模板，可在上方添加常用命令或脚本。
          </div>
          <div v-else style="display: flex; flex-direction: column; gap: 6px">
            <div v-for="s in snippets" :key="s.id" class="kv-item">
              <div class="toolbar-row" style="justify-content: space-between; margin-bottom: 4px">
                <div class="toolbar-row">
                  <strong>{{ s.name }}</strong>
                  <span class="badge">{{ s.isScript ? "脚本" : "单行" }}</span>
                </div>
                <div class="toolbar-row">
                  <button
                    class="btn btn-sm"
                    type="button"
                    @click="emit('fill', s); closeModal()"
                  >
                    填入
                  </button>
                  <button
                    class="btn btn-sm btn-primary"
                    type="button"
                    :disabled="disabled"
                    @click="emit('run', s); closeModal()"
                  >
                    执行
                  </button>
                  <button class="btn btn-sm" type="button" @click="startEdit(s)">编辑</button>
                  <button
                    class="btn btn-sm btn-danger-soft"
                    type="button"
                    @click="handleDelete(s)"
                  >
                    删除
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
