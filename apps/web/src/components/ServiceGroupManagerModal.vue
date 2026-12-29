<script setup lang="ts">
import type { ServiceGroupDto } from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../api/client';
import HuiBadge from './HuiBadge.vue';
import Icon from './Icon.vue';
import {
  appStore,
  clearAllTeamDirectoryCache,
  getTeamDirectoryState,
  refreshServiceGroups,
  requestConfirm,
  showToast,
} from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';

const COLOR_PRESETS = [
  { hex: '#4484e9', label: '蓝' },
  { hex: '#7b61ff', label: '紫' },
  { hex: '#22a887', label: '青绿' },
  { hex: '#e9a03a', label: '琥珀' },
  { hex: '#e15b75', label: '玫红' },
  { hex: '#0ea5e9', label: '天蓝' },
  { hex: '#10b981', label: '翡翠' },
  { hex: '#f97316', label: '暖橙' },
];

const modalRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => appStore.groupManagerModalOpen);

const newName = ref('');
const newColor = ref('#7b61ff');
const creating = ref(false);
const errorText = ref('');

const editingId = ref('');
const editName = ref('');
const editColor = ref('#7b61ff');
const savingId = ref('');

const deletingId = ref('');
const migrateTargetId = ref('');
const busyDelete = ref(false);

useDialogLayer(isOpen, modalRef, () => close());

watch(isOpen, (open) => {
  if (open && appStore.activeTeamId) {
    errorText.value = '';
    editingId.value = '';
    deletingId.value = '';
    newName.value = '';
    void refreshServiceGroups(appStore.activeTeamId);
  }
});

function close() {
  appStore.groupManagerModalOpen = false;
  editingId.value = '';
  deletingId.value = '';
  errorText.value = '';
}

async function createGroup() {
  const tid = appStore.activeTeamId;
  const name = newName.value.trim();
  if (!tid || !name) return;
  errorText.value = '';
  creating.value = true;
  try {
    await apiRequest<ServiceGroupDto>(`/api/teams/${tid}/service-groups`, {
      method: 'POST',
      body: { name, color: newColor.value },
    });
    newName.value = '';
    await refreshServiceGroups(tid);
    showToast(`已新增服务分组「${name}」`);
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : '新增服务分组失败';
  } finally {
    creating.value = false;
  }
}

function startEdit(g: ServiceGroupDto) {
  errorText.value = '';
  deletingId.value = '';
  editingId.value = g.id;
  editName.value = g.name;
  editColor.value = g.color;
}

function cancelEdit() {
  editingId.value = '';
  errorText.value = '';
}

async function saveEdit(g: ServiceGroupDto) {
  const tid = appStore.activeTeamId;
  const nextName = editName.value.trim();
  if (!tid || !nextName) return;
  errorText.value = '';
  savingId.value = g.id;
  try {
    const dir = getTeamDirectoryState(tid);
    const wasSelected = dir.selectedGroup === g.name;
    await apiRequest<ServiceGroupDto>(`/api/teams/${tid}/service-groups/${g.id}`, {
      method: 'PATCH',
      body: { name: nextName, color: editColor.value },
    });
    editingId.value = '';
    if (nextName !== g.name) {
      clearAllTeamDirectoryCache();
    }
    await refreshServiceGroups(tid);
    if (wasSelected) {
      getTeamDirectoryState(tid).selectedGroup = nextName;
    }
    showToast(
      nextName !== g.name
        ? `分组已重命名为「${nextName}」，已同步更新所属服务`
        : `分组「${nextName}」已更新`,
    );
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : '保存分组失败';
  } finally {
    savingId.value = '';
  }
}

async function moveGroup(index: number, delta: -1 | 1) {
  const tid = appStore.activeTeamId;
  const list = appStore.serviceGroups;
  const targetIndex = index + delta;
  if (!tid || targetIndex < 0 || targetIndex >= list.length) return;
  const current = list[index]!;
  const orderedIds = list.map((g) => g.id);
  const [moved] = orderedIds.splice(index, 1);
  orderedIds.splice(targetIndex, 0, moved!);
  errorText.value = '';
  savingId.value = current.id;
  try {
    await apiRequest<{ groups: ServiceGroupDto[] }>(`/api/teams/${tid}/service-groups/order`, {
      method: 'PUT',
      body: { groupIds: orderedIds },
    });
    await refreshServiceGroups(tid);
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : '调整顺序失败';
  } finally {
    savingId.value = '';
  }
}

async function beginDelete(g: ServiceGroupDto) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  errorText.value = '';
  editingId.value = '';

  const others = appStore.serviceGroups.filter((item) => item.id !== g.id);
  if (others.length === 0) {
    showToast('每个团队至少需要保留 1 个服务分组');
    return;
  }

  const pendingProposals = g.pendingProposalCount ?? 0;
  if (g.serviceCount === 0 && pendingProposals === 0) {
    const ok = await requestConfirm({
      title: `删除服务分组「${g.name}」`,
      message: '该分组下当前没有服务与待审批建议，删除后立即从筛选栏与侧栏移除。确认删除吗？',
      confirmText: '确认删除',
      tone: 'danger',
    });
    if (!ok) return;
    await executeDelete(g, undefined);
    return;
  }

  deletingId.value = g.id;
  migrateTargetId.value = others[0]!.id;
}

async function executeDelete(g: ServiceGroupDto, targetGroupId: string | undefined) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  busyDelete.value = true;
  errorText.value = '';
  try {
    const res = await apiRequest<{
      ok: true;
      migratedCount: number;
      migratedProposalCount?: number;
      targetGroupName: string | null;
    }>(`/api/teams/${tid}/service-groups/${g.id}`, {
      method: 'DELETE',
      body: targetGroupId ? { targetGroupId } : {},
    });
    deletingId.value = '';
    clearAllTeamDirectoryCache();
    await refreshServiceGroups(tid);
    const migratedParts: string[] = [];
    if (res.migratedCount > 0) migratedParts.push(`${res.migratedCount} 个服务`);
    if ((res.migratedProposalCount ?? 0) > 0) {
      migratedParts.push(`${res.migratedProposalCount} 条待审建议`);
    }
    showToast(
      migratedParts.length > 0 && res.targetGroupName
        ? `已删除「${g.name}」，并将 ${migratedParts.join('与 ')} 迁移至「${res.targetGroupName}」`
        : `已删除服务分组「${g.name}」`,
    );
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : '删除分组失败';
  } finally {
    busyDelete.value = false;
  }
}
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="isOpen" class="modal-backdrop" @click.self="close">
      <div
        ref="modalRef"
        class="modal-card wide-modal"
        role="dialog"
        aria-modal="true"
        aria-label="管理服务分组"
      >
        <div class="modal-title">
          <h2>管理服务分组</h2>
          <button type="button" class="hui-icon-btn" aria-label="关闭" @click="close">
            <Icon name="X" :size="17" />
          </button>
        </div>
        <div class="modal-body">
          <p style="margin-bottom: 14px">
            自定义当前团队的服务分组名称、标识颜色与展示顺序；重命名会自动同步所属服务，删除非空分组时可一键将服务迁移至其他分组。
          </p>

          <!-- Add New Group -->
          <form class="group-add-bar" @submit.prevent="createGroup">
            <input
              v-model="newName"
              class="form-input"
              maxlength="32"
              placeholder="输入新分组名称，如：AI 平台 / 数据中台"
              required
              style="flex: 1; min-width: 160px"
            />
            <div class="group-color-row" role="radiogroup" aria-label="选择分组颜色">
              <button
                v-for="c in COLOR_PRESETS"
                :key="c.hex"
                type="button"
                class="group-color-dot"
                :class="{ 'is-selected': newColor.toLowerCase() === c.hex }"
                :style="{ '--swatch': c.hex }"
                :title="c.label"
                :aria-label="`选择${c.label}色`"
                @click="newColor = c.hex"
              />
            </div>
            <button type="submit" class="btn primary sm" :disabled="creating || !newName.trim()">
              <Icon name="Plus" :size="14" />{{ creating ? '添加中…' : '添加分组' }}
            </button>
          </form>

          <p v-if="errorText" class="form-error" style="margin: 8px 0 0">{{ errorText }}</p>

          <!-- Existing Groups List -->
          <div class="group-manage-list">
            <div
              v-for="(g, idx) in appStore.serviceGroups"
              :key="g.id"
              class="group-manage-row"
              :class="{ 'is-editing': editingId === g.id || deletingId === g.id }"
            >
              <!-- Inline Edit Mode -->
              <template v-if="editingId === g.id">
                <form class="group-edit-inline" @submit.prevent="saveEdit(g)">
                  <input
                    v-model="editName"
                    class="form-input"
                    maxlength="32"
                    required
                    style="flex: 1; min-width: 140px; min-height: 32px"
                  />
                  <div class="group-color-row">
                    <button
                      v-for="c in COLOR_PRESETS"
                      :key="c.hex"
                      type="button"
                      class="group-color-dot"
                      :class="{ 'is-selected': editColor.toLowerCase() === c.hex }"
                      :style="{ '--swatch': c.hex }"
                      :title="c.label"
                      @click="editColor = c.hex"
                    />
                  </div>
                  <div class="row" style="gap: 6px; flex: none">
                    <button type="button" class="btn sm" @click="cancelEdit">取消</button>
                    <button
                      type="submit"
                      class="btn primary sm"
                      :disabled="savingId === g.id || !editName.trim()"
                    >
                      保存
                    </button>
                  </div>
                </form>
              </template>

              <!-- Normal Display Row -->
              <template v-else>
                <div class="group-row-main">
                  <i class="dot" :style="{ background: g.color, width: '9px', height: '9px' }" />
                  <b class="group-row-name">{{ g.name }}</b>
                  <HuiBadge tone="muted" size="sm">{{ g.serviceCount }} 个服务</HuiBadge>
                  <HuiBadge v-if="(g.pendingProposalCount ?? 0) > 0" tone="warn" size="sm">
                    {{ g.pendingProposalCount }} 条待审建议
                  </HuiBadge>
                  <div class="push" />
                  <div class="row" style="gap: 2px; flex: none">
                    <button
                      type="button"
                      class="hui-icon-btn"
                      style="width: 28px; height: 28px"
                      title="上移"
                      :disabled="idx === 0 || Boolean(savingId)"
                      @click="moveGroup(idx, -1)"
                    >
                      <Icon name="ChevronUp" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="hui-icon-btn"
                      style="width: 28px; height: 28px"
                      title="下移"
                      :disabled="idx === appStore.serviceGroups.length - 1 || Boolean(savingId)"
                      @click="moveGroup(idx, 1)"
                    >
                      <Icon name="ChevronDown" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="hui-icon-btn"
                      style="width: 28px; height: 28px"
                      title="重命名或更改颜色"
                      @click="startEdit(g)"
                    >
                      <Icon name="Pencil" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="hui-icon-btn is-danger"
                      style="width: 28px; height: 28px"
                      :title="
                        appStore.serviceGroups.length <= 1
                          ? '至少保留 1 个服务分组'
                          : '删除分组'
                      "
                      :disabled="appStore.serviceGroups.length <= 1"
                      @click="beginDelete(g)"
                    >
                      <Icon name="Trash2" :size="14" />
                    </button>
                  </div>
                </div>

                <!-- 非空或含待审建议的分组删除迁移确认栏 -->
                <div v-if="deletingId === g.id" class="group-delete-migrate">
                  <span style="font-size: 12px; color: var(--hui-secondary)">
                    该分组下有
                    <template v-if="g.serviceCount > 0">
                      <strong>{{ g.serviceCount }}</strong> 个服务
                    </template>
                    <template v-if="g.serviceCount > 0 && (g.pendingProposalCount ?? 0) > 0">与 </template>
                    <template v-if="(g.pendingProposalCount ?? 0) > 0">
                      <strong>{{ g.pendingProposalCount }}</strong> 条待审建议
                    </template>
                    ，删除前迁移至：
                  </span>
                  <select
                    v-model="migrateTargetId"
                    class="form-input"
                    style="width: auto; min-width: 130px; min-height: 30px; padding: 3px 8px; font-size: 12.5px"
                  >
                    <option
                      v-for="other in appStore.serviceGroups.filter((x) => x.id !== g.id)"
                      :key="other.id"
                      :value="other.id"
                    >
                      {{ other.name }}
                    </option>
                  </select>
                  <button
                    type="button"
                    class="btn sm"
                    :disabled="busyDelete"
                    @click="deletingId = ''"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="btn danger sm"
                    :disabled="busyDelete || !migrateTargetId"
                    @click="executeDelete(g, migrateTargetId)"
                  >
                    {{ busyDelete ? '迁移中…' : '迁移并删除' }}
                  </button>
                </div>
              </template>
            </div>
          </div>

          <div class="form-footer" style="margin-top: 16px">
            <button type="button" class="btn primary" @click="close">完成</button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>
