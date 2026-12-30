<script setup lang="ts">
import type {
  CredentialKind,
  CredentialSummaryDto,
  RevealIntent,
  RotationDto,
  ServiceSummaryDto,
} from '@service-router/contracts';
import { CREDENTIAL_KIND_LABELS } from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSelect from '../components/HuiSelect.vue';
import Icon from '../components/Icon.vue';
import RevealModal from '../components/RevealModal.vue';
import {
  appStore,
  clearAllTeamDirectoryCache,
  consumeCommandAction,
  envBadgeTone,
  formatDate,
  isGrantManager,
  loadTeamContext,
  requestConfirm,
  requestStepUp,
  showToast,
} from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';

const route = useRoute();
const router = useRouter();

const credentials = ref<CredentialSummaryDto[]>([]);
const services = ref<ServiceSummaryDto[]>([]);
const loading = ref(false);

const q = ref('');
const kindFilter = ref('all');
const envFilter = ref('');
const credPage = ref(1);
const credPageSize = ref(15);

const selectedCred = ref<CredentialSummaryDto | null>(null);
const drawerRef = ref<HTMLElement | null>(null);
const rotations = ref<RotationDto[]>([]);
const drawerScopeQuery = ref('');
const selectedBindingSeIds = ref<string[]>([]);
const bindingUsageNote = ref('');
let vaultLoadSeq = 0;
let rotationLoadSeq = 0;

const revealTarget = ref<CredentialSummaryDto | null>(null);
const revealIntent = ref<RevealIntent>('view');

const createOpen = ref(false);
const createModalRef = ref<HTMLElement | null>(null);
const createScopeQuery = ref('');
const createForm = ref({
  name: '',
  kind: 'password' as CredentialKind,
  envId: '',
  purpose: '',
  expiryDays: '90',
  serviceEnvIds: [] as string[],
  grantSelfOnCreate: true,
  username: '',
  password: '',
  secret: '',
  privateKey: '',
  passphrase: '',
});
const createError = ref('');

const editMetaTarget = ref<CredentialSummaryDto | null>(null);
const editMetaModalRef = ref<HTMLElement | null>(null);
const editMetaForm = ref({
  name: '',
  envId: '',
  purpose: '',
  expiryMode: 'keep' as 'keep' | '30' | '90' | '180' | '0',
  status: 'active' as 'active' | 'disabled',
});
const editMetaError = ref('');

const updateValueTarget = ref<CredentialSummaryDto | null>(null);
const updateModalRef = ref<HTMLElement | null>(null);
const updateForm = ref({
  username: '',
  password: '',
  secret: '',
  privateKey: '',
  passphrase: '',
  expiryDays: '90',
});
const updateError = ref('');

const drawerOpen = computed(() => Boolean(selectedCred.value));
const editMetaOpen = computed(() => Boolean(editMetaTarget.value));
const updateModalOpen = computed(() => Boolean(updateValueTarget.value));

useDialogLayer(drawerOpen, drawerRef, () => closeDrawer());
useDialogLayer(createOpen, createModalRef, () => {
  createOpen.value = false;
});
useDialogLayer(editMetaOpen, editMetaModalRef, () => {
  editMetaTarget.value = null;
});
useDialogLayer(updateModalOpen, updateModalRef, () => {
  updateValueTarget.value = null;
});

const kindOptions = [
  { value: 'all', label: '全部类型' },
  { value: 'password', label: '账号密码' },
  { value: 'api_key', label: 'API Key' },
  { value: 'token', label: 'Token' },
  { value: 'ssh_key', label: 'SSH 私钥' },
  { value: 'expiring', label: '7 天内到期' },
];

const envOptions = computed(() => [
  { value: '', label: '全部环境' },
  ...appStore.environments.map((e) => ({ value: e.id, label: `${e.name}环境` })),
]);

async function syncDrawerFromQuery() {
  const queryCredId = typeof route.query.credId === 'string' ? route.query.credId.trim() : '';
  if (!queryCredId) {
    if (selectedCred.value) {
      selectedCred.value = null;
      rotations.value = [];
    }
    return;
  }
  const found = credentials.value.find((c) => c.id === queryCredId);
  if (found) {
    if (selectedCred.value?.id !== found.id) {
      await openDrawer(found, false);
    } else {
      selectedCred.value = found;
    }
  }
}

async function loadData() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++vaultLoadSeq;
  loading.value = true;
  try {
    const [credRes, svcRes] = await Promise.all([
      apiRequest<{ credentials: CredentialSummaryDto[] }>(`/api/teams/${tid}/credentials`),
      apiRequest<{ services: ServiceSummaryDto[] }>(`/api/teams/${tid}/services`),
    ]);
    if (seq !== vaultLoadSeq || appStore.activeTeamId !== tid) return;
    credentials.value = credRes.credentials;
    services.value = svcRes.services;

    const queryCredId = typeof route.query.credId === 'string' ? route.query.credId.trim() : '';
    if (queryCredId) {
      await syncDrawerFromQuery();
    } else if (selectedCred.value) {
      const refreshed = credentials.value.find((c) => c.id === selectedCred.value!.id) ?? null;
      selectedCred.value = refreshed;
      if (refreshed) await loadRotations(refreshed.id);
    }
  } finally {
    if (seq === vaultLoadSeq) loading.value = false;
  }
}

watch(
  () => appStore.activeTeamId,
  () => {
    envFilter.value = '';
    selectedCred.value = null;
    rotations.value = [];
    credentials.value = [];
    services.value = [];
    if (typeof route.query.credId === 'string' && route.query.credId) {
      const nextQuery = { ...route.query };
      delete nextQuery.credId;
      void router.replace({ query: nextQuery });
    }
    void loadData();
  },
  { immediate: true },
);

watch(
  () => route.query.credId,
  () => {
    void syncDrawerFromQuery();
  },
);

watch(
  () => appStore.pendingCommand?.seq,
  () => {
    if (consumeCommandAction('filter_expiring')) {
      q.value = '';
      envFilter.value = '';
      kindFilter.value = 'expiring';
      return;
    }
    if (consumeCommandAction('create_credential')) {
      if (isGrantManager.value) {
        openCreateModal();
      }
    }
  },
  { immediate: true },
);

const expiringAlerts = computed(() =>
  credentials.value.filter(
    (c) => c.status === 'active' && c.daysRemaining !== null && c.daysRemaining <= 7,
  ),
);

const filteredCredentials = computed(() => {
  const term = q.value.trim().toLowerCase();
  return credentials.value.filter((c) => {
    if (
      envFilter.value &&
      c.envId !== envFilter.value &&
      !c.bindings.some((b) => b.envId === envFilter.value)
    ) {
      return false;
    }
    if (kindFilter.value === 'expiring') {
      if (c.daysRemaining === null || c.daysRemaining > 7) return false;
    } else if (kindFilter.value !== 'all' && c.kind !== kindFilter.value) {
      return false;
    }
    if (term) {
      const hay = [
        c.name,
        c.purpose,
        c.envName,
        ...c.bindings.map((b) => `${b.serviceName} ${b.envName} ${b.usageNote}`),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(term)) return false;
    }
    return true;
  });
});

interface ScopeOption {
  serviceEnvId: string;
  serviceName: string;
  envId: string;
  envName: string;
  isProduction: boolean;
  label: string;
}

function compatibleServiceEnvs(
  envId: string,
  excludeServiceEnvIds: Set<string> = new Set(),
  searchTerm = '',
): ScopeOption[] {
  const targetEnv = appStore.environments.find((e) => e.id === envId);
  const targetIsProd = Boolean(targetEnv?.isProduction);
  const term = searchTerm.trim().toLowerCase();
  const list: ScopeOption[] = [];
  for (const s of services.value) {
    for (const e of s.environments) {
      if (e.isProduction !== targetIsProd) continue;
      if (excludeServiceEnvIds.has(e.serviceEnvId)) continue;
      const label = `${s.name} · ${e.envName}`;
      if (term && !`${s.name} ${e.envName} ${s.groupName}`.toLowerCase().includes(term)) continue;
      list.push({
        serviceEnvId: e.serviceEnvId,
        serviceName: s.name,
        envId: e.envId,
        envName: e.envName,
        isProduction: e.isProduction,
        label,
      });
    }
  }
  return list.sort((a, b) => {
    const aSame = a.envId === envId ? 0 : 1;
    const bSame = b.envId === envId ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;
    return a.label.localeCompare(b.label, 'zh-CN');
  });
}

const createEnvIsProd = computed(
  () => Boolean(appStore.environments.find((e) => e.id === createForm.value.envId)?.isProduction),
);

const createScopeOptions = computed(() =>
  compatibleServiceEnvs(createForm.value.envId, new Set(), createScopeQuery.value),
);

const drawerScopeOptions = computed(() => {
  if (!selectedCred.value) return [];
  const bound = new Set(selectedCred.value.bindings.map((b) => b.serviceEnvId));
  return compatibleServiceEnvs(selectedCred.value.envId, bound, drawerScopeQuery.value);
});

watch(
  () => createForm.value.envId,
  (nextEnvId) => {
    const valid = new Set(compatibleServiceEnvs(nextEnvId).map((x) => x.serviceEnvId));
    createForm.value.serviceEnvIds = createForm.value.serviceEnvIds.filter((id) => valid.has(id));
  },
);

function toggleCreateServiceEnv(seId: string) {
  if (createForm.value.serviceEnvIds.includes(seId)) {
    createForm.value.serviceEnvIds = createForm.value.serviceEnvIds.filter((x) => x !== seId);
  } else {
    createForm.value.serviceEnvIds = [...createForm.value.serviceEnvIds, seId];
  }
}

function toggleDrawerServiceEnv(seId: string) {
  if (selectedBindingSeIds.value.includes(seId)) {
    selectedBindingSeIds.value = selectedBindingSeIds.value.filter((x) => x !== seId);
  } else {
    selectedBindingSeIds.value = [...selectedBindingSeIds.value, seId];
  }
}

async function openDrawer(cred: CredentialSummaryDto, syncUrl = true) {
  selectedCred.value = cred;
  drawerScopeQuery.value = '';
  selectedBindingSeIds.value = [];
  bindingUsageNote.value = '';
  if (syncUrl && route.query.credId !== cred.id) {
    void router.replace({ query: { ...route.query, credId: cred.id } });
  }
  await loadRotations(cred.id);
}

function closeDrawer() {
  selectedCred.value = null;
  rotations.value = [];
  if (typeof route.query.credId === 'string' && route.query.credId) {
    const nextQuery = { ...route.query };
    delete nextQuery.credId;
    void router.replace({ query: nextQuery });
  }
}

async function loadRotations(credId: string) {
  const seq = ++rotationLoadSeq;
  try {
    const res = await apiRequest<{ rotations: RotationDto[] }>(
      `/api/credentials/${credId}/rotations`,
    );
    if (seq !== rotationLoadSeq || selectedCred.value?.id !== credId) return;
    rotations.value = res.rotations;
  } catch {
    if (seq === rotationLoadSeq) rotations.value = [];
  }
}

function openCreateModal() {
  createError.value = '';
  createScopeQuery.value = '';
  const generalEnv = appStore.environments.find((e) => e.isGeneral);
  createForm.value = {
    name: '',
    kind: 'password',
    envId: generalEnv?.id || appStore.environments[0]?.id || '',
    purpose: '',
    expiryDays: '90',
    serviceEnvIds: [],
    grantSelfOnCreate: true,
    username: '',
    password: '',
    secret: '',
    privateKey: '',
    passphrase: '',
  };
  createOpen.value = true;
}

async function submitCreateCredential() {
  if (!appStore.activeTeamId) return;
  createError.value = '';
  const ok = await requestStepUp(`登记凭据「${createForm.value.name}」`);
  if (!ok) return;

  const days = Number(createForm.value.expiryDays);
  const expiresAt = days > 0 ? Date.now() + days * 86_400_000 : null;
  const payload =
    createForm.value.kind === 'password'
      ? { username: createForm.value.username, password: createForm.value.password }
      : createForm.value.kind === 'ssh_key'
        ? {
            privateKey: createForm.value.privateKey,
            ...(createForm.value.passphrase ? { passphrase: createForm.value.passphrase } : {}),
          }
        : { secret: createForm.value.secret };

  try {
    const created = await apiRequest<CredentialSummaryDto>(
      `/api/teams/${appStore.activeTeamId}/credentials`,
      {
        method: 'POST',
        body: {
          envId: createForm.value.envId,
          name: createForm.value.name.trim(),
          kind: createForm.value.kind,
          purpose: createForm.value.purpose.trim(),
          expiresAt,
          serviceEnvIds: createForm.value.serviceEnvIds,
          grantSelfOnCreate: createForm.value.grantSelfOnCreate,
          payload,
        },
      },
    );
    createOpen.value = false;
    showToast(
      createForm.value.grantSelfOnCreate
        ? '凭据已加密登记，你可直接取用与更新'
        : '凭据已加密登记（未授予本人取用权）',
    );
    await loadData();
    await loadTeamContext(appStore.activeTeamId);
    await openDrawer(created);
  } catch (err) {
    createError.value = err instanceof Error ? err.message : '登记凭据失败';
  }
}

function openEditMetaModal(cred: CredentialSummaryDto) {
  editMetaError.value = '';
  editMetaForm.value = {
    name: cred.name,
    envId: cred.envId,
    purpose: cred.purpose,
    expiryMode: 'keep',
    status: cred.status,
  };
  editMetaTarget.value = cred;
}

async function submitEditMeta() {
  const target = editMetaTarget.value;
  if (!target) return;
  editMetaError.value = '';
  const ok = await requestStepUp(`编辑凭据「${target.name}」信息`);
  if (!ok) return;

  const body: Record<string, unknown> = {
    name: editMetaForm.value.name.trim(),
    envId: editMetaForm.value.envId,
    purpose: editMetaForm.value.purpose.trim(),
    status: editMetaForm.value.status,
  };
  if (editMetaForm.value.expiryMode !== 'keep') {
    const days = Number(editMetaForm.value.expiryMode);
    body.expiresAt = days > 0 ? Date.now() + days * 86_400_000 : null;
  }

  try {
    await apiRequest(`/api/credentials/${target.id}`, {
      method: 'PATCH',
      body,
    });
    editMetaTarget.value = null;
    showToast('凭据信息已更新');
    await loadData();
    if (appStore.activeTeamId) await loadTeamContext(appStore.activeTeamId);
  } catch (err) {
    editMetaError.value = err instanceof Error ? err.message : '更新凭据信息失败';
  }
}

async function deleteCredential(cred: CredentialSummaryDto) {
  const details: string[] = [];
  if (cred.bindings.length > 0) {
    details.push(`将同时解除与 ${cred.bindings.length} 个服务环境的关联`);
  }
  if (cred.activeRotation) {
    details.push('当前仍有进行中的密钥轮换任务，将自动中止并保留历史轮换记录');
  }
  const suffix = details.length ? `（${details.join('，')}）` : '';

  const confirmed = await requestConfirm({
    title: `永久删除凭据「${cred.name}」`,
    message: `删除后该凭据密文将从数据库永久清除，并撤销所有成员的取用与更新授权${suffix}，历史授权、轮换与审计记录会完整保留以供追溯。此操作不可恢复；如需临时停用可改为「停用」。`,
    confirmText: '确认永久删除',
    tone: 'danger',
  });
  if (!confirmed) return;

  const ok = await requestStepUp(`永久删除凭据「${cred.name}」`);
  if (!ok) return;

  try {
    await apiRequest(`/api/credentials/${cred.id}`, { method: 'DELETE' });
    if (selectedCred.value?.id === cred.id) {
      closeDrawer();
    }
    clearAllTeamDirectoryCache();
    showToast(`已删除凭据「${cred.name}」`);
    await loadData();
    if (appStore.activeTeamId) await loadTeamContext(appStore.activeTeamId);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除凭据失败');
  }
}

function openUpdateValueModal(cred: CredentialSummaryDto) {
  updateError.value = '';
  updateForm.value = {
    username: '',
    password: '',
    secret: '',
    privateKey: '',
    passphrase: '',
    expiryDays: '90',
  };
  updateValueTarget.value = cred;
}

async function submitUpdateValue() {
  const target = updateValueTarget.value;
  if (!target) return;
  updateError.value = '';
  const ok = await requestStepUp(
    `更新「${target.name}」的值 (v${target.currentVersion} → v${target.currentVersion + 1})`,
  );
  if (!ok) return;

  const days = Number(updateForm.value.expiryDays);
  const expiresAt = days > 0 ? Date.now() + days * 86_400_000 : null;
  const payload =
    target.kind === 'password'
      ? { username: updateForm.value.username, password: updateForm.value.password }
      : target.kind === 'ssh_key'
        ? {
            privateKey: updateForm.value.privateKey,
            ...(updateForm.value.passphrase ? { passphrase: updateForm.value.passphrase } : {}),
          }
        : { secret: updateForm.value.secret };

  try {
    await apiRequest(`/api/credentials/${target.id}/value`, {
      method: 'PUT',
      body: {
        expectedVersion: target.currentVersion,
        expiresAt,
        payload,
      },
    });
    updateValueTarget.value = null;
    showToast(`凭据已更新至 v${target.currentVersion + 1}`);
    await loadData();
    if (appStore.activeTeamId) await loadTeamContext(appStore.activeTeamId);
  } catch (err) {
    updateError.value = err instanceof Error ? err.message : '更新失败';
  }
}

async function addBindingsBatch() {
  if (!selectedCred.value || !selectedBindingSeIds.value.length) return;
  const count = selectedBindingSeIds.value.length;
  const ok = await requestStepUp(`为凭据添加 ${count} 个使用方关联`);
  if (!ok) return;
  try {
    const res = await apiRequest<{ addedCount: number; skippedCount: number }>(
      `/api/credentials/${selectedCred.value.id}/bindings/batch`,
      {
        method: 'POST',
        body: {
          serviceEnvIds: selectedBindingSeIds.value,
          usageNote: bindingUsageNote.value.trim(),
        },
      },
    );
    selectedBindingSeIds.value = [];
    bindingUsageNote.value = '';
    drawerScopeQuery.value = '';
    showToast(
      res.addedCount > 0 ? `已新增 ${res.addedCount} 个服务关联` : '所选服务均已关联此凭据',
    );
    await loadData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '关联失败');
  }
}

async function removeBinding(bindingId: string) {
  if (!selectedCred.value) return;
  const ok = await requestStepUp('解除凭据与服务环境的关联');
  if (!ok) return;
  try {
    const res = await apiRequest<{ lastBindingRemovedWarning: boolean }>(
      `/api/credentials/${selectedCred.value.id}/bindings/${bindingId}`,
      { method: 'DELETE' },
    );
    showToast(
      res.lastBindingRemovedWarning
        ? '已解除最后一个关联，请核实该凭据是否仍在使用或应停用'
        : '已解除关联',
    );
    await loadData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '解除失败');
  }
}

async function startRotation() {
  if (!selectedCred.value) return;
  try {
    await apiRequest(`/api/credentials/${selectedCred.value.id}/rotations`, {
      method: 'POST',
      body: { note: '手动发起密钥轮换核验' },
    });
    showToast('已生成使用方轮换核验清单');
    await loadData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '发起轮换失败');
  }
}

async function markRotationTarget(
  rotationId: string,
  targetId: string,
  status: 'pending' | 'switched' | 'verified',
) {
  try {
    await apiRequest(`/api/rotations/${rotationId}/targets/${targetId}`, {
      method: 'PATCH',
      body: { status },
    });
    if (selectedCred.value) await loadRotations(selectedCred.value.id);
    await loadData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '更新进度失败');
  }
}

async function syncRotationBindings(rotationId: string) {
  try {
    await apiRequest(`/api/rotations/${rotationId}/sync-bindings`, { method: 'POST' });
    showToast('已重新同步使用方范围');
    if (selectedCred.value) await loadRotations(selectedCred.value.id);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '同步失败');
  }
}

async function completeRotation(rotationId: string) {
  const confirmed = await requestConfirm({
    title: '确认完成密钥轮换',
    message: '请确认所有关联业务系统均已切换并验证通过，且旧密码 / 旧密钥已在目标系统中撤销。',
    confirmText: '确认旧值已撤销并完成',
    tone: 'warn',
  });
  if (!confirmed) return;
  try {
    await apiRequest(`/api/rotations/${rotationId}/complete`, {
      method: 'POST',
      body: { oldValueRevokedConfirmed: true },
    });
    showToast('轮换任务已完成');
    await loadData();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '无法完成轮换');
  }
}

function triggerReveal(cred: CredentialSummaryDto, intent: RevealIntent) {
  revealIntent.value = intent;
  revealTarget.value = cred;
}

function kindIcon(kind: CredentialKind): string {
  return {
    password: 'UserRound',
    api_key: 'KeyRound',
    token: 'Fingerprint',
    ssh_key: 'FileKey2',
  }[kind];
}

const pagedCredentials = computed(() => {
  const maxPage = Math.max(1, Math.ceil(filteredCredentials.value.length / credPageSize.value));
  const safe = Math.min(credPage.value, maxPage);
  const start = (safe - 1) * credPageSize.value;
  return filteredCredentials.value.slice(start, start + credPageSize.value);
});

watch(
  () => [appStore.activeTeamId, q.value, kindFilter.value, envFilter.value],
  () => {
    credPage.value = 1;
  },
);

watch(
  () => filteredCredentials.value.length,
  (len) => {
    const maxPage = Math.max(1, Math.ceil(len / credPageSize.value));
    if (credPage.value > maxPage) credPage.value = maxPage;
  },
);
</script>

<template>
  <div>
    <div class="pagebar">
      <div>
        <h1>凭据中心</h1>
        <p>统一托管业务账号密码、API Key、Token 与文本型 SSH 私钥；取用与更新分别按人按条授权，所有敏感操作强制二次验证与事务级留痕。</p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <button type="button" class="btn" :disabled="loading" @click="loadData">
          <Icon name="RotateCw" :size="14" />刷新
        </button>
        <button v-if="isGrantManager" type="button" class="btn primary" @click="openCreateModal">
          <Icon name="Plus" :size="15" />新增凭据
        </button>
      </div>
    </div>

    <div v-if="expiringAlerts.length" class="alert">
      <Icon name="Clock3" :size="18" />
      <span><strong>{{ expiringAlerts.length }} 条凭据</strong>将在 7 天内到期或已到期，请及时安排轮换切换。</span>
      <div class="push" />
      <button
        type="button"
        class="btn sm"
        @click="kindFilter = kindFilter === 'expiring' ? 'all' : 'expiring'"
      >
        {{ kindFilter === 'expiring' ? '显示全部' : '查看即将到期' }}
      </button>
    </div>

    <section class="sheet">
      <div class="filters">
        <label class="field">
          <Icon name="Search" :size="15" />
          <input v-model="q" type="search" placeholder="搜索凭据名称、用途或关联服务" />
        </label>
        <div class="push" />
        <HuiSelect v-model="kindFilter" :options="kindOptions" highlight-filtered />
        <HuiSelect v-model="envFilter" :options="envOptions" highlight-filtered />
      </div>

      <div v-if="loading && !credentials.length" class="empty">加载凭据元数据中…</div>
      <div v-else-if="!filteredCredentials.length" class="empty">
        <Icon name="FolderOpen" :size="32" />
        <b>没有符合条件的可见凭据</b>
        <span>仅展示你获授权或负责管理的凭据；如需权限请联系团队授权负责人</span>
      </div>
      <div v-else class="scroller">
        <table>
          <thead>
            <tr>
              <th>凭据名称</th>
              <th>环境</th>
              <th>关联服务</th>
              <th>有效期 / 轮换状态</th>
              <th>我的权限</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in pagedCredentials" :key="c.id">
              <td>
                <button type="button" class="secretname" @click="openDrawer(c)">
                  <span class="token" :data-kind="c.kind">
                    <Icon :name="kindIcon(c.kind)" :size="17" />
                  </span>
                  <span class="title-block">
                    <b>{{ c.name }}</b>
                    <small>{{ CREDENTIAL_KIND_LABELS[c.kind] }} · v{{ c.currentVersion }} · {{ c.purpose || '业务凭据' }}</small>
                  </span>
                </button>
              </td>
              <td>
                <HuiBadge
                  :tone="envBadgeTone(c.envName, c.isProduction)"
                  size="sm"
                  :lamp="c.isProduction"
                >
                  {{ c.envName }}
                </HuiBadge>
              </td>
              <td>
                <button v-if="c.bindings.length" type="button" class="link" @click="openDrawer(c)">
                  {{ c.bindings[0]?.serviceName }}
                  <small v-if="c.bindings.length > 1"> +{{ c.bindings.length - 1 }}</small>
                </button>
                <small v-else>未关联服务</small>
              </td>
              <td>
                <div class="row" style="gap: 6px">
                  <HuiBadge v-if="c.isExpired" tone="error" size="sm">已到期</HuiBadge>
                  <HuiBadge
                    v-else-if="c.daysRemaining !== null && c.daysRemaining <= 7"
                    tone="warn"
                    size="sm"
                    icon="Clock3"
                  >
                    {{ c.daysRemaining }} 天后到期
                  </HuiBadge>
                  <span v-else-if="c.expiresAt">{{ formatDate(c.expiresAt) }}</span>
                  <span v-else style="color: var(--hui-muted)">长期有效</span>

                  <HuiBadge v-if="c.activeRotation" tone="warn" size="sm" lamp pulse>
                    待验证 {{ c.activeRotation.pendingCount }} 项
                  </HuiBadge>
                </div>
              </td>
              <td>
                <div class="row" style="gap: 5px">
                  <HuiBadge v-if="c.myPermissions.canReveal" tone="accent" size="sm">取用</HuiBadge>
                  <HuiBadge v-if="c.myPermissions.canUpdate" tone="info" size="sm">更新</HuiBadge>
                  <HuiBadge
                    v-if="!c.myPermissions.canReveal && !c.myPermissions.canUpdate"
                    tone="muted"
                    size="sm"
                  >
                    仅管理
                  </HuiBadge>
                </div>
              </td>
              <td>
                <span class="actions">
                  <button
                    v-if="c.myPermissions.canReveal && !c.isExpired && c.status === 'active'"
                    type="button"
                    class="hui-icon-btn"
                    title="查看单字段"
                    @click="triggerReveal(c, 'view')"
                  >
                    <Icon name="Eye" :size="16" />
                  </button>
                  <button
                    v-if="c.myPermissions.canReveal && !c.isExpired && c.status === 'active'"
                    type="button"
                    class="hui-icon-btn"
                    title="复制单字段"
                    @click="triggerReveal(c, 'copy')"
                  >
                    <Icon name="Copy" :size="16" />
                  </button>
                  <button
                    v-if="c.myPermissions.canUpdate && c.status === 'active'"
                    type="button"
                    class="hui-icon-btn"
                    title="更新凭据值"
                    @click="openUpdateValueModal(c)"
                  >
                    <Icon name="RefreshCw" :size="15" />
                  </button>
                  <button
                    v-if="isGrantManager"
                    type="button"
                    class="hui-icon-btn is-danger"
                    title="删除凭据"
                    @click="deleteCredential(c)"
                  >
                    <Icon name="Trash2" :size="15" />
                  </button>
                  <button
                    type="button"
                    class="hui-icon-btn"
                    title="详情、使用范围与轮换清单"
                    @click="openDrawer(c)"
                  >
                    <Icon name="ChevronRight" :size="16" />
                  </button>
                </span>
              </td>
            </tr>
          </tbody>
        </table>
        <HuiPagination
          :page="credPage"
          :page-size="credPageSize"
          :total="filteredCredentials.length"
          :page-size-options="[15, 30, 50, 100]"
          @update:page="credPage = $event"
          @update:page-size="credPageSize = $event"
        />
      </div>
    </section>

    <!-- Credential Detail & Rotation Drawer -->
    <Transition name="hui-drawer">
      <div v-if="selectedCred" class="modal-backdrop drawer-mode" @click.self="closeDrawer">
        <div ref="drawerRef" class="modal-card drawer-card" role="dialog" aria-modal="true" aria-label="凭据详情与轮换清单">
          <div class="modal-title">
            <h2>凭据详情与轮换清单</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="closeDrawer">
              <Icon name="X" :size="17" />
            </button>
          </div>
        <div class="modal-body">
          <div class="row" style="margin-bottom: 12px">
            <span class="token" :data-kind="selectedCred.kind">
              <Icon :name="kindIcon(selectedCred.kind)" :size="19" />
            </span>
            <div style="flex: 1; min-width: 0">
              <h3>{{ selectedCred.name }}</h3>
              <small>{{ selectedCred.purpose || '未填写用途' }}</small>
            </div>
            <HuiBadge
              :tone="envBadgeTone(selectedCred.envName, selectedCred.isProduction)"
              size="sm"
              :lamp="selectedCred.isProduction"
            >
              {{ selectedCred.envName }}
            </HuiBadge>
          </div>

          <dl style="border-block: 1px solid var(--hui-border-soft); padding-block: 12px">
            <dt>凭据类型</dt>
            <dd>{{ CREDENTIAL_KIND_LABELS[selectedCred.kind] }}</dd>
            <dt>责任人</dt>
            <dd>{{ selectedCred.ownerDisplayName }}</dd>
            <dt>当前版本</dt>
            <dd>v{{ selectedCred.currentVersion }}</dd>
            <dt>状态</dt>
            <dd>
              <HuiBadge :tone="selectedCred.status === 'active' ? 'success' : 'error'" size="sm">
                {{ selectedCred.status === 'active' ? '启用' : '已停用' }}
              </HuiBadge>
            </dd>
            <dt>业务有效期</dt>
            <dd>{{ selectedCred.expiresAt ? formatDate(selectedCred.expiresAt) : '长期有效' }}</dd>
          </dl>

          <div class="row" style="margin: 14px 0 8px">
            <h3>使用范围 · {{ selectedCred.bindings.length }} 个服务</h3>
            <div class="push" />
            <small style="color: var(--hui-muted)">
              {{ selectedCred.isProduction ? '生产凭据 · 仅限生产环境' : '非生产凭据 · 支持跨开发/测试/通用环境共享' }}
            </small>
          </div>
          <div class="profile-list">
            <div
              v-for="b in selectedCred.bindings"
              :key="b.id"
              class="row"
              style="padding: 8px 4px; border-bottom: 1px solid var(--hui-border-soft)"
            >
              <button
                type="button"
                class="service-name"
                style="flex: 1"
                @click="
                  router.push({
                    name: 'service-detail',
                    params: { serviceId: b.serviceId },
                    query: { envId: b.envId },
                  })
                "
              >
                <span class="logo" :style="{ '--brand': b.serviceColor, width: '28px', height: '28px' }">
                  <Icon :name="b.serviceIcon" :size="15" />
                </span>
                <span class="title-block">
                  <span>{{ b.serviceName }} · {{ b.envName }}</span>
                  <small v-if="b.usageNote">{{ b.usageNote }}</small>
                </span>
              </button>
              <button
                v-if="isGrantManager"
                type="button"
                class="danger-link"
                @click="removeBinding(b.id)"
              >
                解除
              </button>
            </div>
          </div>

          <div v-if="isGrantManager" style="margin-top: 12px">
            <div class="scope-picker">
              <div class="scope-picker-search">
                <Icon name="Search" :size="14" style="color: var(--hui-tertiary)" />
                <input
                  v-model="drawerScopeQuery"
                  type="search"
                  placeholder="搜索服务或环境，支持多选批量关联…"
                />
                <small v-if="selectedBindingSeIds.length" style="color: var(--hui-accent); flex: none">
                  已选 {{ selectedBindingSeIds.length }}
                </small>
              </div>
              <div class="scope-picker-list">
                <div v-if="!drawerScopeOptions.length" class="scope-picker-empty">
                  {{ drawerScopeQuery ? '没有匹配的兼容服务' : '当前团队兼容服务均已关联' }}
                </div>
                <label
                  v-for="opt in drawerScopeOptions"
                  :key="opt.serviceEnvId"
                  class="scope-picker-item"
                >
                  <input
                    type="checkbox"
                    :checked="selectedBindingSeIds.includes(opt.serviceEnvId)"
                    @change="toggleDrawerServiceEnv(opt.serviceEnvId)"
                  />
                  <span style="flex: 1; min-width: 0">{{ opt.serviceName }}</span>
                  <HuiBadge :tone="envBadgeTone(opt.envName, opt.isProduction)" size="sm">
                    {{ opt.envName }}
                  </HuiBadge>
                </label>
              </div>
            </div>
            <div class="row" style="margin-top: 8px; gap: 8px">
              <input
                v-model="bindingUsageNote"
                class="form-input"
                style="flex: 1; min-height: 32px"
                maxlength="200"
                placeholder="使用说明（选填，如 后台管理 / 接口签名）"
              />
              <button
                type="button"
                class="btn sm primary"
                :disabled="!selectedBindingSeIds.length"
                @click="addBindingsBatch"
              >
                批量关联 ({{ selectedBindingSeIds.length }})
              </button>
            </div>
          </div>

          <!-- Rotation Checklist -->
          <div class="row" style="margin: 22px 0 10px">
            <h3>密钥轮换核验清单</h3>
            <div class="push" />
            <button
              v-if="
                (selectedCred.myPermissions.canUpdate || isGrantManager) &&
                !selectedCred.activeRotation
              "
              type="button"
              class="btn sm"
              @click="startRotation"
            >
              <Icon name="RefreshCw" :size="13" />发起轮换任务
            </button>
          </div>

          <div v-if="!rotations.length" style="color: var(--hui-muted); font-size: 12.5px">
            暂无轮换记录。换密钥时先在目标系统签发新值，再逐项登记使用方切换与验证进度。
          </div>

          <div
            v-for="rot in rotations.slice(0, 2)"
            :key="rot.id"
            class="sheet"
            style="padding: 13px 15px; margin-bottom: 10px; box-shadow: none"
          >
            <div class="row" style="margin-bottom: 8px">
              <HuiBadge
                :tone="rot.status === 'completed' ? 'success' : 'warn'"
                size="sm"
                :lamp="rot.status !== 'completed'"
                :pulse="rot.status !== 'completed'"
              >
                {{ rot.status === 'completed' ? '已完成' : '轮换处理中' }}
              </HuiBadge>
              <small>{{ rot.startedByDisplayName }} · {{ formatDate(rot.createdAt, true) }}</small>
            </div>

            <div v-if="rot.bindingsChangedWarning" class="alert" style="padding: 8px 10px; margin-bottom: 8px">
              <Icon name="TriangleAlert" :size="15" />
              <span style="font-size: 12px">轮换期间关联服务发生变化，请重新确认使用方范围。</span>
              <button type="button" class="btn sm" @click="syncRotationBindings(rot.id)">
                同步范围
              </button>
            </div>

            <div
              v-for="t in rot.targets"
              :key="t.id"
              class="row"
              style="padding: 7px 0; border-top: 1px solid var(--hui-border-soft); font-size: 12.5px"
            >
              <span style="flex: 1">
                <b>{{ t.serviceName }}</b> <small>({{ t.envName }})</small>
                <small
                  v-if="t.note"
                  style="display: block; color: var(--hui-warn); margin-top: 2px"
                >
                  {{ t.note }}
                </small>
              </span>
              <template
                v-if="
                  rot.status === 'in_progress' &&
                  (selectedCred.myPermissions.canUpdate || isGrantManager)
                "
              >
                <select
                  :value="t.status"
                  class="form-input"
                  style="width: auto; min-height: 28px; padding: 2px 8px; font-size: 12px"
                  @change="
                    markRotationTarget(
                      rot.id,
                      t.id,
                      ($event.target as HTMLSelectElement).value as
                        | 'pending'
                        | 'switched'
                        | 'verified',
                    )
                  "
                >
                  <option
                    v-if="t.status === 'reconfirm_required'"
                    value="reconfirm_required"
                    disabled
                  >
                    环境变更·需重确认
                  </option>
                  <option value="pending">待切换</option>
                  <option value="switched">已切换待验证</option>
                  <option value="verified">已验证通过</option>
                </select>
              </template>
              <HuiBadge
                v-else
                :tone="
                  t.status === 'verified'
                    ? 'success'
                    : t.status === 'reconfirm_required'
                      ? 'warn'
                      : 'muted'
                "
                size="sm"
              >
                {{
                  t.status === 'verified'
                    ? '已验证'
                    : t.status === 'reconfirm_required'
                      ? '需重新确认'
                      : t.status === 'switched'
                        ? '已切换待验证'
                        : '待切换'
                }}
              </HuiBadge>
            </div>

            <div
              v-if="
                rot.status === 'in_progress' &&
                (selectedCred.myPermissions.canUpdate || isGrantManager)
              "
              class="form-footer"
              style="margin-top: 10px"
            >
              <button type="button" class="btn primary sm" @click="completeRotation(rot.id)">
                确认旧值已撤销并完成轮换
              </button>
            </div>
          </div>

          <div v-if="!selectedCred.myPermissions.canReveal" class="hint" style="margin-top: 14px">
            <Icon name="Info" :size="16" />
            <span>
              {{
                selectedCred.myPermissions.canUpdate
                  ? '你拥有该凭据的更新权，可提交完整新值，不能读取旧值。'
                  : '你拥有管理权限，但取用或更新仍需另一位授权负责人单独授予。'
              }}
            </span>
          </div>

          <div class="form-footer">
            <div v-if="isGrantManager" class="row" style="gap: 8px; margin-right: auto">
              <button
                type="button"
                class="btn"
                @click="openEditMetaModal(selectedCred)"
              >
                <Icon name="Pencil" :size="14" />编辑信息 / 环境
              </button>
              <button
                type="button"
                class="btn danger-outline"
                @click="deleteCredential(selectedCred)"
              >
                <Icon name="Trash2" :size="14" />删除
              </button>
            </div>
            <button
              v-if="selectedCred.myPermissions.canUpdate && selectedCred.status === 'active'"
              type="button"
              class="btn"
              @click="openUpdateValueModal(selectedCred)"
            >
              <Icon name="RefreshCw" :size="14" />更新凭据值
            </button>
            <button
              v-if="
                selectedCred.myPermissions.canReveal &&
                !selectedCred.isExpired &&
                selectedCred.status === 'active'
              "
              type="button"
              class="btn primary"
              @click="triggerReveal(selectedCred, 'view')"
            >
              <Icon name="Eye" :size="14" />取用凭据
            </button>
          </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Create Credential Modal -->
    <Transition name="hui-modal">
      <div v-if="createOpen" class="modal-backdrop" @click.self="createOpen = false">
        <div ref="createModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="登记新凭据">
          <div class="modal-title">
            <h2>登记新凭据</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="createOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
        <div class="modal-body">
          <form @submit.prevent="submitCreateCredential">
            <label class="form-group">
              <span>凭据名称</span>
              <input v-model="createForm.name" class="form-input" required autofocus />
            </label>
            <div class="form-cols">
              <label class="form-group">
                <span>凭据类型</span>
                <select v-model="createForm.kind" class="form-input">
                  <option value="password">账号密码</option>
                  <option value="api_key">API Key</option>
                  <option value="token">Token</option>
                  <option value="ssh_key">SSH 私钥</option>
                </select>
              </label>
              <label class="form-group">
                <span>归属环境</span>
                <select v-model="createForm.envId" class="form-input" required>
                  <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                    {{ env.name }}{{ env.isProduction ? '（生产隔离）' : '' }}
                  </option>
                </select>
              </label>
            </div>
            <label class="form-group">
              <span>用途说明</span>
              <input v-model="createForm.purpose" class="form-input" placeholder="如 夜间对账 / 排查订单" />
            </label>
            <label class="form-group">
              <span>业务有效期</span>
              <select v-model="createForm.expiryDays" class="form-input">
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="180">180 天</option>
                <option value="0">长期有效</option>
              </select>
            </label>
            <div class="form-group">
              <span>
                初始关联服务（已选 {{ createForm.serviceEnvIds.length }} 个 ·
                {{ createEnvIsProd ? '仅限生产环境' : '可跨开发/测试/通用多选' }}）
              </span>
              <div class="scope-picker">
                <div class="scope-picker-search">
                  <Icon name="Search" :size="14" style="color: var(--hui-tertiary)" />
                  <input v-model="createScopeQuery" type="search" placeholder="搜索服务名称或环境…" />
                </div>
                <div class="scope-picker-list">
                  <div v-if="!createScopeOptions.length" class="scope-picker-empty">
                    暂无匹配的兼容服务（也可登记后再关联）
                  </div>
                  <label
                    v-for="opt in createScopeOptions"
                    :key="opt.serviceEnvId"
                    class="scope-picker-item"
                  >
                    <input
                      type="checkbox"
                      :checked="createForm.serviceEnvIds.includes(opt.serviceEnvId)"
                      @change="toggleCreateServiceEnv(opt.serviceEnvId)"
                    />
                    <span style="flex: 1; min-width: 0">{{ opt.serviceName }}</span>
                    <HuiBadge :tone="envBadgeTone(opt.envName, opt.isProduction)" size="sm">
                      {{ opt.envName }}
                    </HuiBadge>
                  </label>
                </div>
              </div>
            </div>

            <template v-if="createForm.kind === 'password'">
              <label class="form-group">
                <span>业务用户名</span>
                <input v-model="createForm.username" class="form-input" autocomplete="off" required />
              </label>
              <label class="form-group">
                <span>业务密码</span>
                <input v-model="createForm.password" class="form-input" type="password" autocomplete="new-password" required />
              </label>
            </template>
            <template v-else-if="createForm.kind === 'ssh_key'">
              <label class="form-group">
                <span>SSH 私钥内容</span>
                <textarea v-model="createForm.privateKey" class="form-input" rows="4" required />
              </label>
              <label class="form-group">
                <span>私钥口令（选填）</span>
                <input v-model="createForm.passphrase" class="form-input" type="password" />
              </label>
            </template>
            <template v-else>
              <label class="form-group">
                <span>密钥 / Token 值</span>
                <input v-model="createForm.secret" class="form-input" type="password" autocomplete="new-password" required />
              </label>
            </template>

            <label class="row" style="gap: 8px; margin-bottom: 12px; cursor: pointer; font-size: 13px">
              <input v-model="createForm.grantSelfOnCreate" type="checkbox" />
              <span>同时授予我本人该凭据的取用与更新权</span>
            </label>

            <div class="hint">
              <Icon name="ShieldCheck" :size="16" />
              <span>凭据使用独立 256 位数据密钥执行 AES-256-GCM 信封加密存储；默认授予登记人本人取用与更新权（仍受二次验证与审计约束），他人凭据仍禁止自授。</span>
            </div>
            <p v-if="createError" class="form-error">{{ createError }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="createOpen = false">取消</button>
              <button type="submit" class="btn primary">加密登记</button>
            </div>
          </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Edit Credential Metadata Modal -->
    <Transition name="hui-modal">
      <div v-if="editMetaTarget" class="modal-backdrop" @click.self="editMetaTarget = null">
        <div ref="editMetaModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="编辑凭据信息">
          <div class="modal-title">
            <h2>编辑凭据信息</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="editMetaTarget = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitEditMeta">
              <label class="form-group">
                <span>凭据名称</span>
                <input v-model="editMetaForm.name" class="form-input" maxlength="80" required autofocus />
              </label>
              <div class="form-cols">
                <label class="form-group">
                  <span>归属环境</span>
                  <select v-model="editMetaForm.envId" class="form-input" required>
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      {{ env.name }}{{ env.isProduction ? '（生产隔离）' : '' }}
                    </option>
                  </select>
                </label>
                <label class="form-group">
                  <span>状态</span>
                  <select v-model="editMetaForm.status" class="form-input">
                    <option value="active">启用</option>
                    <option value="disabled">停用</option>
                  </select>
                </label>
              </div>
              <label class="form-group">
                <span>用途说明</span>
                <input v-model="editMetaForm.purpose" class="form-input" maxlength="240" />
              </label>
              <label class="form-group">
                <span>业务有效期</span>
                <select v-model="editMetaForm.expiryMode" class="form-input">
                  <option value="keep">
                    保持当前（{{ editMetaTarget.expiresAt ? formatDate(editMetaTarget.expiresAt) : '长期有效' }}）
                  </option>
                  <option value="30">顺延至 30 天后</option>
                  <option value="90">顺延至 90 天后</option>
                  <option value="180">顺延至 180 天后</option>
                  <option value="0">调整为长期有效</option>
                </select>
              </label>
              <p v-if="editMetaError" class="form-error">{{ editMetaError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" @click="editMetaTarget = null">取消</button>
                <button type="submit" class="btn primary">保存修改</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Update Credential Value Modal -->
    <Transition name="hui-modal">
      <div v-if="updateValueTarget" class="modal-backdrop" @click.self="updateValueTarget = null">
        <div ref="updateModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="更新凭据新值">
          <div class="modal-title">
            <h2>更新凭据新值</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="updateValueTarget = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
        <div class="modal-body">
          <div class="row" style="margin-bottom: 12px">
            <b>{{ updateValueTarget.name }}</b>
            <HuiBadge
              :tone="envBadgeTone(updateValueTarget.envName, updateValueTarget.isProduction)"
              size="sm"
            >
              {{ updateValueTarget.envName }}
            </HuiBadge>
            <small>预期版本 v{{ updateValueTarget.currentVersion }}</small>
          </div>
          <div class="hint">
            <Icon name="Info" :size="16" />
            <span>页面不回填旧值，需一次性提交完整新值；并发提交时服务端返回 409 版本冲突保护。</span>
          </div>
          <form @submit.prevent="submitUpdateValue">
            <template v-if="updateValueTarget.kind === 'password'">
              <label class="form-group">
                <span>新业务用户名</span>
                <input v-model="updateForm.username" class="form-input" autocomplete="off" required />
              </label>
              <label class="form-group">
                <span>新业务密码</span>
                <input v-model="updateForm.password" class="form-input" type="password" autocomplete="new-password" required />
              </label>
            </template>
            <template v-else-if="updateValueTarget.kind === 'ssh_key'">
              <label class="form-group">
                <span>新 SSH 私钥</span>
                <textarea v-model="updateForm.privateKey" class="form-input" rows="4" required />
              </label>
              <label class="form-group">
                <span>新口令（选填）</span>
                <input v-model="updateForm.passphrase" class="form-input" type="password" />
              </label>
            </template>
            <template v-else>
              <label class="form-group">
                <span>新密钥 / Token 值</span>
                <input v-model="updateForm.secret" class="form-input" type="password" autocomplete="new-password" required />
              </label>
            </template>
            <label class="form-group">
              <span>新有效期</span>
              <select v-model="updateForm.expiryDays" class="form-input">
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="180">180 天</option>
                <option value="0">长期有效</option>
              </select>
            </label>
            <p v-if="updateError" class="form-error">{{ updateError }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="updateValueTarget = null">取消</button>
              <button type="submit" class="btn primary">
                提交新值 (v{{ updateValueTarget.currentVersion + 1 }})
              </button>
            </div>
          </form>
          </div>
        </div>
      </div>
    </Transition>

    <RevealModal
      :credential="revealTarget"
      :intent="revealIntent"
      @close="revealTarget = null"
    />
  </div>
</template>
