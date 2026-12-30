<script setup lang="ts">
import type {
  CredentialSummaryDto,
  EntryDto,
  OpenEntryResponse,
  ServiceSummaryDto,
} from '@service-router/contracts';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import EntryCheck from '../components/EntryCheck.vue';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSelect from '../components/HuiSelect.vue';
import Icon from '../components/Icon.vue';
import MarkdownEditor from '../components/MarkdownEditor.vue';
import MonitorSettings from '../components/MonitorSettings.vue';
import QuickQueryBar from '../components/QuickQueryBar.vue';
import ServiceHealthStrip from '../components/ServiceHealthStrip.vue';
import ServiceIconPicker from '../components/ServiceIconPicker.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  appStore,
  canEditDirectory,
  consumeCommandAction,
  envBadgeTone,
  getTeamDirectoryState,
  isPlatformAdmin,
  refreshServiceGroups,
  showToast,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { hasOpenDialog, useDialogLayer } from '../utils/dialog-layer';
import { useEntryChecks } from '../utils/entry-checks';
import {
  formatServiceEntryCardText,
  formatServiceEntryMarkdown,
} from '../utils/service-copy';

const route = useRoute();
const router = useRouter();

const scope = computed<'home' | 'stars' | 'recent'>(() => {
  if (route.name === 'stars') return 'stars';
  if (route.name === 'recent') return 'recent';
  return 'home';
});

const teamState = computed(() => getTeamDirectoryState(appStore.activeTeamId));

const services = computed(() => teamState.value.services);
const favorites = computed(() => teamState.value.favorites);
const recent = computed(() => teamState.value.recent);
const visibleCredentials = computed(() => teamState.value.visibleCredentials);
const hasCustomOrder = computed(() => teamState.value.hasCustomOrder);
const isLoaded = computed(() => teamState.value.loaded);
const loading = ref(false);
let dirLoadSeq = 0;

// Drag-and-drop personal service ordering state
const draggingServiceId = ref('');
const dropTargetServiceId = ref('');
let preDragSnapshot: ServiceSummaryDto[] | null = null;
let dragDirty = false;
let dropCommitted = false;
let lastSwapAt = 0;

const selectedGroup = computed({
  get: () => teamState.value.selectedGroup,
  set: (v: string) => {
    teamState.value.selectedGroup = v;
  },
});
const selectedEnvId = computed({
  get: () => {
    const val = teamState.value.selectedEnvId;
    if (!val) return '';
    // Never pass an envId belonging to another team to HuiSelect
    if (appStore.environments.length > 0 && !appStore.environments.some((e) => e.id === val)) {
      return '';
    }
    return val;
  },
  set: (v: string) => {
    teamState.value.selectedEnvId = v;
  },
});
const viewMode = computed<'A' | 'B' | 'C'>({
  get: () => teamState.value.viewMode,
  set: (v) => {
    teamState.value.viewMode = v;
  },
});
const splitEntryId = computed({
  get: () => teamState.value.splitEntryId,
  set: (v: string) => {
    teamState.value.splitEntryId = v;
  },
});

// Quick add service modal
const addModalOpen = ref(false);
const addModalRef = ref<HTMLElement | null>(null);
const addForm = ref({
  name: '',
  entryUrl: '',
  entryLabel: '主入口',
  description: '',
  runbookMd: '',
  groupName: '业务系统',
  envId: '',
  icon: 'Globe',
});
const addError = ref('');
const addSaving = ref(false);

// Legacy HTTP warning modal
const legacyOpenTarget = ref<OpenEntryResponse | null>(null);
const legacyModalRef = ref<HTMLElement | null>(null);
const legacyModalOpen = computed(() => Boolean(legacyOpenTarget.value));

useDialogLayer(addModalOpen, addModalRef, () => {
  addModalOpen.value = false;
});
useDialogLayer(legacyModalOpen, legacyModalRef, () => {
  legacyOpenTarget.value = null;
});

async function loadData(silent = false) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++dirLoadSeq;
  const state = getTeamDirectoryState(tid);
  if (!silent || !state.loaded) loading.value = true;
  try {
    const [svcRes, favRes, recRes, credRes] = await Promise.all([
      apiRequest<{ services: ServiceSummaryDto[]; hasCustomOrder?: boolean }>(
        `/api/teams/${tid}/services`,
      ),
      apiRequest<{ entries: EntryDto[] }>(`/api/teams/${tid}/favorites`),
      apiRequest<{ entries: EntryDto[] }>(`/api/teams/${tid}/recent`),
      apiRequest<{ credentials: CredentialSummaryDto[] }>(`/api/teams/${tid}/credentials`).catch(
        () => ({ credentials: [] }),
      ),
    ]);
    // Discard stale responses if user switched team before requests resolved
    if (seq !== dirLoadSeq || appStore.activeTeamId !== tid) return;
    state.services = svcRes.services;
    state.hasCustomOrder = Boolean(svcRes.hasCustomOrder);
    state.favorites = favRes.entries;
    state.recent = recRes.entries;
    state.visibleCredentials = credRes.credentials;
    state.loaded = true;

    // Validate persisted envId against actual loaded service environments
    if (state.selectedEnvId && appStore.environments.length > 0) {
      if (!appStore.environments.some((e) => e.id === state.selectedEnvId)) {
        state.selectedEnvId = '';
      }
    }
  } finally {
    if (seq === dirLoadSeq) loading.value = false;
  }
}

watch(
  () => appStore.activeTeamId,
  (tid) => {
    if (!tid) return;
    const state = getTeamDirectoryState(tid);
    void loadData(state.loaded);
  },
  { immediate: true },
);

watch(
  scope,
  (nextScope) => {
    if (appStore.activeTeamId) {
      getTeamDirectoryState(appStore.activeTeamId).lastScope = nextScope;
    }
  },
  { immediate: true },
);

// Only override persisted group filter when route explicitly specifies ?group=... (e.g. clicked from sidebar)
watch(
  () => route.query.group,
  (g) => {
    if (typeof g === 'string' && appStore.activeTeamId) {
      selectedGroup.value = g;
    }
  },
  { immediate: true },
);

const scopeTabs = computed(() => [
  { value: 'home', label: '全部服务', count: isLoaded.value ? services.value.length : undefined },
  { value: 'stars', label: '我的收藏', count: isLoaded.value ? favorites.value.length : undefined },
  { value: 'recent', label: '最近访问', count: isLoaded.value ? recent.value.length : undefined },
]);

const viewModeTabs = [
  { value: 'A', label: '卡片' },
  { value: 'B', label: '清单' },
  { value: 'C', label: '分栏' },
];

const envSelectOptions = computed(() => [
  { value: '', label: '全部环境' },
  ...appStore.environments.map((e) => ({
    value: e.id,
    label: `${e.name}环境`,
    meta: e.isProduction ? '生产' : undefined,
  })),
]);

// KPI Summary metrics (matching LoopForge sops-zh.svg 5-card KPI row)
const kpiStats = computed(() => {
  let totalEntries = 0;
  let prodEntries = 0;
  const activeGroups = new Set<string>();
  for (const s of services.value) {
    activeGroups.add(s.groupName);
    for (const env of s.environments) {
      totalEntries += env.entryCount;
      if (env.isProduction) prodEntries += env.entryCount;
    }
  }
  const pendingTodo = visibleCredentials.value.filter(
    (c) =>
      c.status === 'active' &&
      ((c.daysRemaining !== null && c.daysRemaining <= 7) || Boolean(c.activeRotation)),
  ).length;

  return {
    serviceCount: services.value.length,
    groupCount: activeGroups.size,
    totalEntries,
    prodEntries,
    credCount: visibleCredentials.value.length,
    pendingTodo,
    favCount: favorites.value.length,
  };
});

const serviceById = computed(() => {
  const m = new Map<string, ServiceSummaryDto>();
  for (const s of services.value) m.set(s.id, s);
  return m;
});

function groupCount(group: string): number {
  return services.value.filter((s) => s.groupName === group).length;
}

const onlyAbnormal = computed({
  get: () => teamState.value.onlyAbnormal,
  set: (value: boolean) => { teamState.value.onlyAbnormal = value; },
});

// 全部环境下保留每个环境的主入口，以免只看到生产入口而漏掉测试环境的异常。
const candidates = computed<EntryDto[]>(() => {
  let list: EntryDto[] = [];
  if (scope.value === 'stars') {
    list = favorites.value;
  } else if (scope.value === 'recent') {
    list = recent.value;
  } else {
    for (const s of services.value) {
      for (const env of s.environments) {
        if (env.primaryEntry) list.push(env.primaryEntry);
      }
    }
  }
  return list.filter(
    (e) =>
      (!selectedGroup.value || e.serviceGroup === selectedGroup.value) &&
      (!selectedEnvId.value || e.envId === selectedEnvId.value),
  );
});

const { check, checking, statusFor, healthFor, summary, abnormal, monitor, syncError, syncMonitor } = useEntryChecks(candidates);
const abnormalEntries = computed(() => candidates.value.filter(abnormal));
const displayEntries = computed(() => {
  if (onlyAbnormal.value) return abnormalEntries.value;
  if (scope.value !== 'home' || selectedEnvId.value) return candidates.value;
  const seen = new Set<string>();
  return candidates.value.filter(e => {
    if (seen.has(e.serviceId)) return false;
    seen.add(e.serviceId);
    return true;
  });
});
const checkTargets = computed(() => onlyAbnormal.value && !displayEntries.value.length
  ? candidates.value : displayEntries.value);
const uncheckedCount = computed(() => candidates.value.filter(e => statusFor(e).state === 'idle').length);

// 目录分页（卡片 / 清单 / 分栏统一支持，切换筛选或团队自动回到第 1 页）
const currentPage = ref(1);
const pageSize = ref(24);
const pagedEntries = computed(() => {
  const totalPages = Math.max(1, Math.ceil(displayEntries.value.length / pageSize.value));
  const safe = Math.min(currentPage.value, totalPages);
  const start = (safe - 1) * pageSize.value;
  return displayEntries.value.slice(start, start + pageSize.value);
});

watch(
  () => [appStore.activeTeamId, scope.value, selectedGroup.value, selectedEnvId.value, onlyAbnormal.value],
  () => {
    currentPage.value = 1;
  },
);

watch(
  () => displayEntries.value.length,
  (len) => {
    const maxPage = Math.max(1, Math.ceil(len / pageSize.value));
    if (currentPage.value > maxPage) currentPage.value = maxPage;
  },
);

function handleDirPageChange(next: number) {
  currentPage.value = next;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

const canDragServices = computed(
  () => scope.value === 'home' && !onlyAbnormal.value && displayEntries.value.length > 1,
);

function reorderServiceInState(fromServiceId: string, toServiceId: string): boolean {
  if (!fromServiceId || !toServiceId || fromServiceId === toServiceId) return false;
  const list = [...teamState.value.services];
  const fromIdx = list.findIndex((s) => s.id === fromServiceId);
  const toIdx = list.findIndex((s) => s.id === toServiceId);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return false;
  const [moved] = list.splice(fromIdx, 1);
  if (!moved) return false;
  list.splice(toIdx, 0, moved);
  teamState.value.services = list;
  dragDirty = true;
  return true;
}

function handleDragStart(serviceId: string, ev: DragEvent) {
  if (!canDragServices.value) {
    ev.preventDefault();
    return;
  }
  draggingServiceId.value = serviceId;
  dropTargetServiceId.value = '';
  preDragSnapshot = [...teamState.value.services];
  dragDirty = false;
  dropCommitted = false;
  lastSwapAt = 0;
  if (ev.dataTransfer) {
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', serviceId);
  }
}

function handleDragOver(targetServiceId: string, ev: DragEvent) {
  if (!draggingServiceId.value || !canDragServices.value) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  if (targetServiceId === draggingServiceId.value) {
    dropTargetServiceId.value = '';
    return;
  }
  dropTargetServiceId.value = targetServiceId;
  const now = Date.now();
  if (now - lastSwapAt >= 150) {
    if (reorderServiceInState(draggingServiceId.value, targetServiceId)) {
      lastSwapAt = now;
    }
  }
}

function handleDrop(targetServiceId: string, ev: DragEvent) {
  if (!draggingServiceId.value || !canDragServices.value) return;
  ev.preventDefault();
  if (targetServiceId !== draggingServiceId.value) {
    reorderServiceInState(draggingServiceId.value, targetServiceId);
  }
  dropCommitted = true;
}

async function handleDragEnd() {
  const tid = appStore.activeTeamId;
  const snapshot = preDragSnapshot;
  const shouldSave = dragDirty && dropCommitted && Boolean(tid);
  const shouldRevert = dragDirty && !dropCommitted && Boolean(snapshot);

  draggingServiceId.value = '';
  dropTargetServiceId.value = '';
  preDragSnapshot = null;
  dragDirty = false;
  dropCommitted = false;

  if (shouldRevert && snapshot) {
    teamState.value.services = snapshot;
    return;
  }
  if (!shouldSave || !tid) return;

  const serviceIds = teamState.value.services.map((s) => s.id);
  try {
    const res = await apiRequest<{ hasCustomOrder: boolean }>(
      `/api/teams/${tid}/service-order`,
      { method: 'PUT', body: { serviceIds } },
    );
    if (appStore.activeTeamId === tid) {
      teamState.value.hasCustomOrder = res.hasCustomOrder;
    }
    showToast('已保存你的服务排序');
  } catch (err) {
    if (snapshot && appStore.activeTeamId === tid) {
      teamState.value.services = snapshot;
    }
    showToast(err instanceof Error ? err.message : '保存排序失败');
  }
}

async function resetServiceOrder() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  try {
    await apiRequest(`/api/teams/${tid}/service-order`, {
      method: 'PUT',
      body: { serviceIds: [] },
    });
    teamState.value.hasCustomOrder = false;
    await loadData(true);
    showToast('已恢复默认服务顺序');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '恢复默认顺序失败');
  }
}

async function refreshDirectory() {
  await Promise.all([loadData(false), syncMonitor()]);
}

const splitCurrentEntry = computed<EntryDto | null>(() => {
  if (!displayEntries.value.length) return null;
  return (
    displayEntries.value.find((e) => e.id === splitEntryId.value) ??
    displayEntries.value[0] ??
    null
  );
});

function getServiceMetrics(e: EntryDto) {
  const svc = serviceById.value.get(e.serviceId);
  const envObj = svc?.environments.find((x) => x.envId === e.envId);
  return {
    entryCount: envObj?.entryCount ?? 1,
    envCount: svc?.environments.length ?? 1,
    allEnvNames: svc?.environments.map((x) => x.envName) ?? [e.envName],
    tags: svc?.tags ?? [],
  };
}

function getCardQuickLinks(e: EntryDto) {
  const svc = serviceById.value.get(e.serviceId);
  if (!svc?.quickLinks?.length) return [];
  return svc.quickLinks.filter((ql) => ql.envId === null || ql.envId === e.envId);
}

function handleScopeSwitch(val: string) {
  void router.push({ name: val as 'home' | 'stars' | 'recent' });
}

function openDetail(e: EntryDto) {
  if (appStore.activeTeamId) {
    const state = getTeamDirectoryState(appStore.activeTeamId);
    state.scrollY = window.scrollY;
    state.lastScope = scope.value;
  }
  void router.push({
    name: 'service-detail',
    params: { serviceId: e.serviceId },
    query: { envId: e.envId, from: scope.value },
  });
}

async function toggleStar(e: EntryDto) {
  const res = await apiRequest<{ isFavorite: boolean }>(`/api/entries/${e.id}/favorite`, {
    method: 'POST',
  });
  showToast(res.isFavorite ? '已收藏该环境入口' : '已取消收藏');
  await loadData(true);
}

async function handleOpenEntry(e: EntryDto) {
  try {
    const res = await apiRequest<OpenEntryResponse>(`/api/entries/${e.id}/open`, {
      method: 'POST',
    });
    if (res.isLegacyHttp) {
      legacyOpenTarget.value = res;
    } else {
      window.open(res.url, '_blank', 'noopener,noreferrer');
      showToast(`已打开 ${e.serviceName} (${res.host})`);
    }
    void loadData(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '无法打开入口');
  }
}

function confirmLegacyOpen() {
  if (!legacyOpenTarget.value) return;
  window.open(legacyOpenTarget.value.url, '_blank', 'noopener,noreferrer');
  legacyOpenTarget.value = null;
}

watch(
  () => appStore.serviceGroupsVersion,
  () => {
    if (appStore.activeTeamId) {
      void loadData(true);
    }
  },
);

watch(
  () => appStore.pendingCommand?.seq,
  async () => {
    if (consumeCommandAction('add_service')) {
      if (canEditDirectory.value) {
        await nextTick();
        openAddModal();
      }
      return;
    }
    if (consumeCommandAction('filter_abnormal')) {
      selectedGroup.value = '';
      selectedEnvId.value = '';
      onlyAbnormal.value = true;
      return;
    }
    if (consumeCommandAction('check_all_status')) {
      if (!isLoaded.value) await loadData(true);
      await nextTick();
      if (checkTargets.value.length > 0) {
        void check(checkTargets.value);
      } else {
        showToast('当前无可检测的服务入口');
      }
    }
  },
  { immediate: true },
);

function openAddModal() {
  addError.value = '';
  const generalEnv = appStore.environments.find((e) => e.isGeneral);
  const defaultGroupName =
    selectedGroup.value || appStore.serviceGroups[0]?.name || '业务系统';
  addForm.value = {
    name: '',
    entryUrl: '',
    entryLabel: '主入口',
    description: '',
    runbookMd: '',
    groupName: defaultGroupName,
    envId: selectedEnvId.value || generalEnv?.id || appStore.environments[0]?.id || '',
    icon: 'Globe',
  };
  addModalOpen.value = true;
}

async function submitAddService() {
  if (!appStore.activeTeamId) return;
  addError.value = '';
  addSaving.value = true;
  try {
    const created = await apiRequest<{ id: string }>(
      `/api/teams/${appStore.activeTeamId}/services`,
      {
        method: 'POST',
        body: {
          name: addForm.value.name.trim(),
          entryUrl: addForm.value.entryUrl.trim(),
          entryLabel: addForm.value.entryLabel.trim() || '主入口',
          description: addForm.value.description.trim(),
          runbookMd: addForm.value.runbookMd.trim(),
          groupName: addForm.value.groupName,
          ...(addForm.value.envId ? { envId: addForm.value.envId } : {}),
          icon: addForm.value.icon,
        },
      },
    );
    addModalOpen.value = false;
    void refreshServiceGroups(appStore.activeTeamId);
    showToast('服务已登记到目录');
    await router.push({ name: 'service-detail', params: { serviceId: created.id } });
  } catch (err) {
    addError.value = err instanceof Error ? err.message : '添加服务失败';
  } finally {
    addSaving.value = false;
  }
}

const copiedEntryId = ref('');
let copiedTimer: number | null = null;
const openCardMenuId = ref('');

function markCopied(key: string) {
  copiedEntryId.value = key;
  if (copiedTimer) window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    if (copiedEntryId.value === key) copiedEntryId.value = '';
  }, 1500);
}

async function copyServiceCard(e: EntryDto) {
  openCardMenuId.value = '';
  const metrics = getServiceMetrics(e);
  const text = formatServiceEntryCardText({
    teamId: appStore.activeTeamId,
    serviceId: e.serviceId,
    serviceName: e.serviceName,
    envId: e.envId,
    envName: e.envName,
    entryLabel: e.label,
    entryUrl: e.url,
    groupName: e.serviceGroup,
    ownerDisplayName: e.ownerDisplayName,
    description: e.serviceDesc,
    allEnvNames: metrics.allEnvNames,
    origin: window.location.origin,
  });
  const ok = await copyToClipboard(text);
  if (ok) {
    markCopied(e.id);
    showToast(`已复制「${e.serviceName}」服务信息`);
  } else {
    showToast('无法写入剪贴板，请进入详情页手动复制');
  }
}

async function copyServiceCardMarkdown(e: EntryDto) {
  openCardMenuId.value = '';
  const metrics = getServiceMetrics(e);
  const text = formatServiceEntryMarkdown({
    teamId: appStore.activeTeamId,
    serviceId: e.serviceId,
    serviceName: e.serviceName,
    envId: e.envId,
    envName: e.envName,
    entryLabel: e.label,
    entryUrl: e.url,
    groupName: e.serviceGroup,
    ownerDisplayName: e.ownerDisplayName,
    description: e.serviceDesc,
    allEnvNames: metrics.allEnvNames,
    origin: window.location.origin,
  });
  const ok = await copyToClipboard(text);
  if (ok) {
    markCopied(e.id);
    showToast(`已复制「${e.serviceName}」Markdown`);
  } else {
    showToast('无法写入剪贴板，请进入详情页手动复制');
  }
}

async function copyEntryUrlOnly(e: EntryDto) {
  openCardMenuId.value = '';
  const ok = await copyToClipboard(e.url);
  if (ok) {
    markCopied(`url:${e.id}`);
    showToast(`已复制「${e.serviceName}」入口地址`);
  } else {
    showToast('无法写入剪贴板，请进入详情页手动复制');
  }
}

function toggleCardMenu(entryId: string) {
  openCardMenuId.value = openCardMenuId.value === entryId ? '' : entryId;
}

function handleDocumentClick(ev: MouseEvent) {
  if (!openCardMenuId.value) return;
  const target = ev.target as HTMLElement | null;
  if (!target?.closest('.sop-card-menu-wrap')) {
    openCardMenuId.value = '';
  }
}

function handleKeyNav(ev: KeyboardEvent) {
  if (ev.key === 'Escape' && openCardMenuId.value) {
    openCardMenuId.value = '';
    return;
  }
  if (
    appStore.searchOpen ||
    addModalOpen.value ||
    hasOpenDialog() ||
    ev.altKey ||
    ev.ctrlKey ||
    ev.metaKey ||
    (ev.target as HTMLElement | null)?.closest('input,textarea,select,[contenteditable]')
  ) {
    return;
  }
  const modes: Array<'A' | 'B' | 'C'> = ['A', 'B', 'C'];
  if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
    ev.preventDefault();
    const idx = modes.indexOf(viewMode.value);
    viewMode.value = modes[(idx + (ev.key === 'ArrowLeft' ? -1 : 1) + 3) % 3]!;
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyNav);
  window.addEventListener('click', handleDocumentClick);
  const tid = appStore.activeTeamId;
  if (tid) {
    const savedY = getTeamDirectoryState(tid).scrollY;
    if (savedY > 0) {
      void nextTick(() => window.scrollTo({ top: savedY, behavior: 'instant' as ScrollBehavior }));
    }
  }
});
onBeforeUnmount(() => {
  if (appStore.activeTeamId) {
    getTeamDirectoryState(appStore.activeTeamId).scrollY = window.scrollY;
  }
  if (copiedTimer) window.clearTimeout(copiedTimer);
  window.removeEventListener('keydown', handleKeyNav);
  window.removeEventListener('click', handleDocumentClick);
});
</script>

<template>
  <div>
    <!-- LoopForge spring SlidingTabs (sops-zh.svg top left) -->
    <div style="margin-bottom: 18px">
      <SlidingTabs :model-value="scope" :items="scopeTabs" @update:model-value="handleScopeSwitch" />
    </div>

    <!-- Heading + right actions (Refresh + Primary CTA) -->
    <div class="pagebar">
      <div>
        <div class="row">
          <h1>{{ scope === 'home' ? '服务导航' : scope === 'stars' ? '我的收藏' : '最近访问' }}</h1>
          <MonitorSettings :key="appStore.activeTeamId" :snapshot="monitor" :sync-error="syncError" :sync="syncMonitor" />
        </div>
        <p class="entry-check-summary" aria-live="polite" aria-atomic="true"
          :title="summary ? '当前筛选范围的入口状态和最近检测时间 ' + summary : undefined">
          {{
            summary || (scope === 'home'
              ? '按分组和环境筛选，支持直接拖拽调整个人常用排序，点击状态标签可单独检测。'
              : scope === 'stars'
                ? '收藏仅对应指定环境的入口，切换环境不影响收藏。'
                : '按打开时间倒序排列，保留最近 20 条记录。')
          }}
        </p>
      </div>
      <div class="row" style="gap: 8px; flex-wrap: wrap; margin-top: 2px">
        <button
          type="button" class="btn" :disabled="loading || checking || !checkTargets.length"
          :title="'从平台服务器检测 ' + checkTargets.length + ' 个入口，不携带凭据'"
          @click="check(checkTargets)"
        >
          <Icon name="Radio" :size="15" />{{ checking ? '检测中…' : '检测状态' }}
        </button>
        <button type="button" class="btn" :disabled="loading" @click="refreshDirectory">
          <Icon name="RotateCw" :class="{ 'is-refreshing': loading }" :size="14" />刷新
        </button>
        <button v-if="canEditDirectory" type="button" class="btn primary" @click="openAddModal">
          <Icon name="Plus" :size="15" />添加服务
        </button>
      </div>
    </div>

    <!-- LoopForge 5-Card KPI Metrics Strip (sops-zh.svg signature strip) -->
    <section class="kpi-strip" aria-label="团队目录概览">
      <div class="kpi-card">
        <div class="kpi-label">团队服务</div>
        <div class="kpi-value">{{ isLoaded ? kpiStats.serviceCount : '—' }}</div>
        <div class="kpi-sub">{{ isLoaded ? `覆盖 ${kpiStats.groupCount} 个服务分组` : '同步团队目录中…' }}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">已登记入口</div>
        <div class="kpi-value">{{ isLoaded ? kpiStats.totalEntries : '—' }}</div>
        <div class="kpi-sub">{{ isLoaded ? `其中 ${kpiStats.prodEntries} 个生产环境入口` : '按环境自动归类' }}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">可见业务凭据</div>
        <div class="kpi-value">{{ isLoaded ? kpiStats.credCount : '—' }}</div>
        <div class="kpi-sub">单字段鉴权取用 · 全量留痕</div>
      </div>
      <button type="button" class="kpi-card" @click="router.push({ name: 'vault' })">
        <span class="kpi-label">待处理到期 / 轮换</span>
        <span
          class="kpi-value"
          :style="isLoaded && kpiStats.pendingTodo > 0 ? { color: 'var(--hui-warn)' } : {}"
        >
          {{ isLoaded ? kpiStats.pendingTodo : '—' }}
        </span>
        <span class="kpi-sub">7 天内到期或轮换核验中</span>
      </button>
      <button type="button" class="kpi-card" @click="router.push({ name: 'stars' })">
        <span class="kpi-label">我的收藏</span>
        <span class="kpi-value">{{ isLoaded ? kpiStats.favCount : '—' }}</span>
        <span class="kpi-sub">个人收藏 · 精确到具体入口</span>
      </button>
    </section>

    <!-- Filter pills + Harness HuiSelect + View mode switch -->
    <div class="filter-bar">
      <div class="pill-group">
        <button
          type="button"
          class="filter-pill"
          :class="{ 'is-active': selectedGroup === '' }"
          @click="selectedGroup = ''"
        >
          全部 <small v-if="isLoaded">{{ services.length }}</small>
        </button>
        <button
          v-for="g in appStore.serviceGroups"
          :key="g.id"
          type="button"
          class="filter-pill"
          :class="{ 'is-active': selectedGroup === g.name }"
          @click="selectedGroup = g.name"
        >
          <i class="dot" :style="{ background: g.color }" />
          {{ g.name }} <small v-if="isLoaded">{{ groupCount(g.name) }}</small>
        </button>
        <button
          v-if="canEditDirectory"
          type="button"
          class="filter-pill group-manage-pill"
          title="新增、重命名或删除服务分组"
          @click="appStore.groupManagerModalOpen = true"
        >
          <Icon name="SlidersHorizontal" :size="13" />管理分组
        </button>
        <button type="button" class="filter-pill anomaly-filter" :aria-pressed="onlyAbnormal"
          :class="{ 'has-errors': abnormalEntries.length }" @click="onlyAbnormal = !onlyAbnormal"
          title="按环境筛选 HTTP 错误、超时、无法连接或 TLS 异常的入口">
          <Icon name="CircleAlert" :size="14" />仅异常 <small>{{ abnormalEntries.length }}</small>
        </button>
      </div>

      <div class="push" />

      <div class="filter-controls">
        <button
          v-if="scope === 'home' && hasCustomOrder"
          type="button"
          class="btn sm"
          title="恢复团队默认服务顺序"
          @click="resetServiceOrder"
        >
          <Icon name="RotateCcw" :size="13" />恢复默认顺序
        </button>

        <HuiSelect
          v-model="selectedEnvId"
          :options="envSelectOptions"
          highlight-filtered
        />

        <SlidingTabs
          :model-value="viewMode"
          :items="viewModeTabs"
          @update:model-value="viewMode = $event as 'A' | 'B' | 'C'"
        />
      </div>
    </div>

    <div v-if="!isLoaded" class="empty sheet">加载服务目录中…</div>

    <div v-else-if="onlyAbnormal && !displayEntries.length" class="empty sheet">
      <Icon :name="checking || monitor?.running ? 'Radio' : 'ListFilter'" :size="30" />
      <b>{{ checking || monitor?.running ? '正在检测入口…' : syncError ? '检测结果同步失败' : '当前筛选范围暂无异常记录' }}</b>
      <span v-if="uncheckedCount">还有 {{ uncheckedCount }} 个入口未检测，可点击「检测状态」补齐。</span>
      <span v-else>仅显示响应错误、超时、连接失败或证书异常的入口。</span>
      <button class="btn" type="button" @click="onlyAbnormal = false">取消异常筛选</button>
    </div>

    <div v-else-if="!displayEntries.length" class="empty sheet">
      <Icon name="FolderOpen" :size="32" />
      <b>暂无匹配的服务入口</b>
      <span>可调整分组或环境筛选条件，或点击右上角添加服务链接。</span>
    </div>

    <!-- Mode A / B / C with silky view-mode transition -->
    <Transition v-else name="hui-view" mode="out-in">
      <!-- Mode A: Compact, High-Density Service Cards -->
      <div v-if="viewMode === 'A'" key="view-cards">
        <TransitionGroup
          name="directory-card"
          tag="div"
          class="sops-grid"
        >
          <article
            v-for="e in pagedEntries"
            :key="e.id"
            class="sop-card"
          :class="{
            'is-draggable': canDragServices,
            'is-dragging': draggingServiceId === e.serviceId,
            'is-drop-target': dropTargetServiceId === e.serviceId,
            'has-menu-open': openCardMenuId === e.id,
          }"
          :draggable="canDragServices"
          @dragstart="handleDragStart(e.serviceId, $event)"
          @dragover="handleDragOver(e.serviceId, $event)"
          @drop="handleDrop(e.serviceId, $event)"
          @dragend="handleDragEnd"
        >
          <span
            v-if="canDragServices"
            class="drag-handle sop-card-grip"
            title="拖拽调整个人服务顺序"
            aria-hidden="true"
          >
            <Icon name="GripVertical" :size="12" />
          </span>

          <div class="sop-card-head">
            <button type="button" class="sop-card-identity" @click="openDetail(e)">
              <span class="sop-icon-box" :style="{ '--brand': e.serviceColor }">
                <Icon :name="e.serviceIcon" :size="17" />
              </span>
              <span class="sop-card-title-col">
                <b :title="e.serviceName">{{ e.serviceName }}</b>
                <span class="sop-card-host" :title="e.url">{{ e.host }}</span>
              </span>
            </button>

            <div class="sop-card-tools">
              <button
                type="button"
                class="hui-icon-btn sop-card-tool-btn sop-copy-btn"
                :class="{ 'is-copied': copiedEntryId === e.id }"
                :title="
                  copiedEntryId === e.id
                    ? '已复制服务信息'
                    : '一键复制服务信息（名称、地址、分组、负责人与详情链接）'
                "
                :aria-label="`一键复制 ${e.serviceName} 服务信息`"
                @click.stop="copyServiceCard(e)"
              >
                <Icon :name="copiedEntryId === e.id ? 'Check' : 'Copy'" :size="13" />
              </button>
              <button
                type="button"
                class="hui-icon-btn star sop-card-tool-btn"
                :class="{ on: e.isFavorite }"
                :title="e.isFavorite ? '取消收藏' : '收藏该环境入口'"
                @click.stop="toggleStar(e)"
              >
                <Icon name="Star" :size="13" />
              </button>
              <div class="sop-card-menu-wrap">
                <button
                  type="button"
                  class="hui-icon-btn sop-card-tool-btn"
                  title="更多操作"
                  :aria-expanded="openCardMenuId === e.id"
                  aria-haspopup="menu"
                  @click.stop="toggleCardMenu(e.id)"
                >
                  <Icon name="Ellipsis" :size="14" />
                </button>
                <Transition name="hui-pop">
                  <div v-if="openCardMenuId === e.id" class="sop-card-menu" role="menu" @click.stop>
                    <button
                      type="button"
                      class="sop-card-menu-item"
                      role="menuitem"
                      @click="
                        openCardMenuId = '';
                        openDetail(e);
                      "
                    >
                      <Icon name="ChevronRight" :size="13" />进入服务详情
                    </button>
                    <button
                      type="button"
                      class="sop-card-menu-item"
                      role="menuitem"
                      @click="copyServiceCard(e)"
                    >
                      <Icon name="Copy" :size="13" />复制服务信息
                    </button>
                    <button
                      type="button"
                      class="sop-card-menu-item"
                      role="menuitem"
                      @click="copyServiceCardMarkdown(e)"
                    >
                      <Icon name="FileText" :size="13" />复制 Markdown
                    </button>
                    <button
                      type="button"
                      class="sop-card-menu-item"
                      role="menuitem"
                      @click="copyEntryUrlOnly(e)"
                    >
                      <Icon name="Link2" :size="13" />仅复制入口地址
                    </button>
                  </div>
                </Transition>
              </div>
            </div>
          </div>

          <p v-if="e.serviceDesc" class="sop-card-desc" :title="e.serviceDesc">
            {{ e.serviceDesc }}
          </p>

          <ServiceHealthStrip
            v-if="healthFor(e)"
            :health="healthFor(e)!"
          />

          <QuickQueryBar
            v-if="getCardQuickLinks(e).length"
            :quick-links="getCardQuickLinks(e)"
            compact
          />

          <div class="sop-card-foot">
            <div class="sop-card-meta">
              <HuiBadge
                :tone="envBadgeTone(e.envName, e.isProduction)"
                size="sm"
                :title="`已登记环境：${getServiceMetrics(e).allEnvNames.join(' / ')}`"
              >
                {{ e.envName }}
                <template v-if="getServiceMetrics(e).envCount > 1">
                  +{{ getServiceMetrics(e).envCount - 1 }}
                </template>
              </HuiBadge>
              <EntryCheck :entry="e" v-bind="statusFor(e)" :busy="checking" @check="check([e])" />
              <HuiBadge
                v-if="e.linkedCredentialCount > 0"
                tone="accent"
                size="sm"
                icon="KeyRound"
                :title="`${e.linkedCredentialCount} 条可见凭据`"
              >
                {{ e.linkedCredentialCount }}
              </HuiBadge>
            </div>

            <div class="sop-card-actions">
              <button type="button" class="hui-btn-soft sop-open-btn" @click.stop="handleOpenEntry(e)">
                打开<Icon name="ArrowUpRight" :size="12" />
              </button>
            </div>
          </div>
        </article>
        </TransitionGroup>
        <HuiPagination
          v-if="displayEntries.length > pageSize"
          class="hui-pagination-standalone"
          :page="currentPage"
          :page-size="pageSize"
          :total="displayEntries.length"
          :page-size-options="[12, 24, 48, 96]"
          @update:page="handleDirPageChange"
          @update:page-size="pageSize = $event"
        />
      </div>

      <!-- Mode B: Harness Table List -->
      <div v-else-if="viewMode === 'B'" key="view-list" class="sheet scroller">
      <table>
        <thead>
          <tr>
            <th>服务 / 入口</th>
            <th>环境</th>
            <th>入口状态</th>
            <th>分组</th>
            <th>负责人</th>
            <th>可见凭据</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="e in pagedEntries"
            :key="e.id"
            :class="{
              'is-dragging': draggingServiceId === e.serviceId,
              'is-drop-target': dropTargetServiceId === e.serviceId,
            }"
            :draggable="canDragServices"
            @dragstart="handleDragStart(e.serviceId, $event)"
            @dragover="handleDragOver(e.serviceId, $event)"
            @drop="handleDrop(e.serviceId, $event)"
            @dragend="handleDragEnd"
          >
            <td>
              <div class="row" style="gap: 6px">
                <span
                  v-if="canDragServices"
                  class="drag-handle"
                  title="拖拽调整个人服务顺序"
                  aria-hidden="true"
                >
                  <Icon name="GripVertical" :size="14" />
                </span>
                <button type="button" class="service-name" @click="openDetail(e)">
                  <span class="logo" :style="{ '--brand': e.serviceColor }">
                    <Icon :name="e.serviceIcon" :size="19" />
                  </span>
                  <span class="title-block">
                    <b>{{ e.serviceName }} · {{ e.label }}</b>
                    <small>{{ e.host }}</small>
                  </span>
                </button>
              </div>
            </td>
            <td>
              <HuiBadge
                :tone="envBadgeTone(e.envName, e.isProduction)"
                size="sm"
              >
                {{ e.envName }}
              </HuiBadge>
            </td>
            <td>
              <EntryCheck :entry="e" v-bind="statusFor(e)" :busy="checking" @check="check([e])" />
            </td>
            <td>{{ e.serviceGroup }}</td>
            <td>
              <span class="person">
                <span class="avatar" :style="{ '--person': e.ownerColor }">
                  {{ e.ownerDisplayName[0] }}
                </span>
                {{ e.ownerDisplayName }}
              </span>
            </td>
            <td>
              <HuiBadge v-if="e.linkedCredentialCount > 0" tone="accent" size="sm" icon="KeyRound">
                {{ e.linkedCredentialCount }}
              </HuiBadge>
              <small v-else>—</small>
            </td>
            <td>
              <div class="row" style="gap: 6px">
                <button
                  type="button"
                  class="hui-icon-btn star"
                  :class="{ on: e.isFavorite }"
                  @click="toggleStar(e)"
                >
                  <Icon name="Star" :size="15" />
                </button>
                <button
                  type="button"
                  class="hui-icon-btn sop-copy-btn"
                  :class="{ 'is-copied': copiedEntryId === e.id }"
                  title="一键复制服务信息"
                  :aria-label="`一键复制 ${e.serviceName} 服务信息`"
                  @click="copyServiceCard(e)"
                >
                  <Icon :name="copiedEntryId === e.id ? 'Check' : 'Copy'" :size="14" />
                </button>
                <button type="button" class="hui-btn-soft" @click="handleOpenEntry(e)">
                  打开<Icon name="ArrowUpRight" :size="13" />
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <HuiPagination
        :page="currentPage"
        :page-size="pageSize"
        :total="displayEntries.length"
        :page-size-options="[12, 24, 48, 96]"
        @update:page="handleDirPageChange"
        @update:page-size="pageSize = $event"
      />
    </div>

    <!-- Mode C: Split Pane -->
    <div v-else-if="splitCurrentEntry" key="view-split" class="split sheet">
      <div class="rail">
        <button
          v-for="e in pagedEntries"
          :key="e.id"
          type="button"
          :class="{
            chosen: splitCurrentEntry.id === e.id,
            'is-dragging': draggingServiceId === e.serviceId,
            'is-drop-target': dropTargetServiceId === e.serviceId,
          }"
          :draggable="canDragServices"
          @dragstart="handleDragStart(e.serviceId, $event)"
          @dragover="handleDragOver(e.serviceId, $event)"
          @drop="handleDrop(e.serviceId, $event)"
          @dragend="handleDragEnd"
          @click="splitEntryId = e.id"
        >
          <span
            v-if="canDragServices"
            class="drag-handle"
            title="拖拽调整个人服务顺序"
            aria-hidden="true"
          >
            <Icon name="GripVertical" :size="13" />
          </span>
          <span class="logo" :style="{ '--brand': e.serviceColor, width: '32px', height: '32px' }">
            <Icon :name="e.serviceIcon" :size="17" />
          </span>
          <span class="title-block">
            <b>{{ e.serviceName }}</b>
            <small>{{ e.envName }} · {{ e.host }}</small>
          </span>
          <Icon name="ChevronRight" :size="15" />
        </button>
        <HuiPagination
          v-if="displayEntries.length > pageSize"
          compact
          :page="currentPage"
          :page-size="pageSize"
          :total="displayEntries.length"
          @update:page="currentPage = $event"
        />
      </div>
      <div class="preview">
        <div class="row" style="margin-bottom: 10px; flex-wrap: wrap">
          <span class="logo" :style="{ '--brand': splitCurrentEntry.serviceColor }">
            <Icon :name="splitCurrentEntry.serviceIcon" :size="20" />
          </span>
          <h2>{{ splitCurrentEntry.serviceName }}</h2>
          <HuiBadge
            :tone="envBadgeTone(splitCurrentEntry.envName, splitCurrentEntry.isProduction)"
            size="sm"
          >
            {{ splitCurrentEntry.envName }}
          </HuiBadge>
          <EntryCheck :entry="splitCurrentEntry" v-bind="statusFor(splitCurrentEntry)"
            :busy="checking" @check="check([splitCurrentEntry])" />
          <div class="push" />
          <button
            type="button"
            class="btn sm sop-copy-btn"
            :class="{ 'is-copied': copiedEntryId === splitCurrentEntry.id }"
            title="一键复制服务信息"
            @click="copyServiceCard(splitCurrentEntry)"
          >
            <Icon :name="copiedEntryId === splitCurrentEntry.id ? 'Check' : 'Copy'" :size="13" />
            {{ copiedEntryId === splitCurrentEntry.id ? '已复制' : '复制信息' }}
          </button>
          <button
            type="button"
            class="hui-icon-btn star"
            :class="{ on: splitCurrentEntry.isFavorite }"
            @click="toggleStar(splitCurrentEntry)"
          >
            <Icon name="Star" :size="16" />
          </button>
        </div>
        <p style="margin-bottom: 18px">{{ splitCurrentEntry.serviceDesc || '团队登记服务' }}</p>
        <div class="entry row" style="border-top: 1px solid var(--hui-border-soft)">
          <span class="token"><Icon :name="splitCurrentEntry.icon" :size="17" /></span>
          <span class="title-block">
            <b>{{ splitCurrentEntry.label }}</b>
            <small>{{ splitCurrentEntry.url }}</small>
          </span>
          <div class="push" />
          <button
            type="button"
            class="hui-icon-btn sop-copy-btn"
            :class="{ 'is-copied': copiedEntryId === `url:${splitCurrentEntry.id}` }"
            title="仅复制入口地址"
            @click="copyEntryUrlOnly(splitCurrentEntry)"
          >
            <Icon :name="copiedEntryId === `url:${splitCurrentEntry.id}` ? 'Check' : 'Copy'" :size="15" />
          </button>
          <button type="button" class="hui-btn-soft" @click="handleOpenEntry(splitCurrentEntry)">
            打开<Icon name="ArrowUpRight" :size="13" />
          </button>
        </div>
        <div style="margin-top: 16px">
          <button type="button" class="btn" @click="openDetail(splitCurrentEntry)">
            进入服务详情查看全部入口与凭据 <Icon name="ChevronRight" :size="14" />
          </button>
        </div>
      </div>
    </div>
    </Transition>

    <!-- Add Service / Quick Link Modal -->
    <Transition name="hui-modal">
      <div v-if="addModalOpen" class="modal-backdrop" @click.self="addModalOpen = false">
        <div ref="addModalRef" class="modal-card is-wide" role="dialog" aria-modal="true" aria-label="添加服务 / 快捷链接">
          <div class="modal-title">
            <h2>添加服务 / 快捷链接</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="addModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitAddService">
              <label class="form-group">
                <span>服务名称</span>
                <input
                  v-model="addForm.name"
                  class="form-input"
                  maxlength="60"
                  required
                  autofocus
                  placeholder="如 订单系统 或 研发门户"
                />
              </label>
              <label class="form-group">
                <span>入口地址（支持 HTTPS 及已放行的内网 HTTP）</span>
                <input
                  v-model="addForm.entryUrl"
                  class="form-input"
                  type="url"
                  required
                  placeholder="https://orders.intra.example 或 http://127.0.0.1:8080"
                />
              </label>
              <div class="form-group">
                <span>服务图标</span>
                <ServiceIconPicker
                  v-model="addForm.icon"
                  :target-url="addForm.entryUrl"
                  :team-id="appStore.activeTeamId"
                />
              </div>
              <div class="form-cols">
                <label class="form-group">
                  <span>所属分组</span>
                  <select v-model="addForm.groupName" class="form-input">
                    <option v-for="g in appStore.serviceGroups" :key="g.id" :value="g.name">
                      {{ g.name }}
                    </option>
                    <option
                      v-if="
                        addForm.groupName &&
                        !appStore.serviceGroups.some((g) => g.name === addForm.groupName)
                      "
                      :value="addForm.groupName"
                    >
                      {{ addForm.groupName }}
                    </option>
                  </select>
                </label>
                <label class="form-group">
                  <span>初始环境（默认通用）</span>
                  <select v-model="addForm.envId" class="form-input">
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      {{ env.name }}
                    </option>
                  </select>
                </label>
              </div>
              <label class="form-group">
                <span>入口名称</span>
                <input v-model="addForm.entryLabel" class="form-input" maxlength="40" />
              </label>
              <label class="form-group">
                <span>简短摘要（选填，展示在首页服务卡片）</span>
                <input
                  v-model="addForm.description"
                  class="form-input"
                  maxlength="200"
                  placeholder="一句话描述系统用途"
                />
              </label>
              <div class="form-group">
                <span>服务操作说明文档（Markdown，选填）</span>
                <MarkdownEditor
                  v-model="addForm.runbookMd"
                  compact
                  :rows="6"
                  placeholder="可选填：使用 Markdown 记录运维命令、发布步骤、常见问题排查或使用指引"
                />
              </div>
              <div v-if="addError" style="margin-top: 8px">
                <p class="form-error" style="margin-top: 0">{{ addError }}</p>
                <button
                  v-if="isPlatformAdmin && /(白名单|入口策略|网段)/.test(addError)"
                  type="button"
                  class="text-btn"
                  style="margin-top: 4px"
                  @click="
                    addModalOpen = false;
                    router.push({ name: 'admin', query: { tab: 'policy' } });
                  "
                >
                  前往「系统管理 → 系统设置」放行该主机 →
                </button>
              </div>
              <div class="form-footer">
                <button type="button" class="btn" @click="addModalOpen = false">取消</button>
                <button type="submit" class="btn primary" :disabled="addSaving">
                  {{ addSaving ? '提交中…' : '添加服务' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Legacy HTTP Warning Modal -->
    <Transition name="hui-modal">
      <div v-if="legacyOpenTarget" class="modal-backdrop" @click.self="legacyOpenTarget = null">
        <div ref="legacyModalRef" class="modal-card confirm-card" role="dialog" aria-modal="true" aria-label="遗留 HTTP 风险提示">
          <div class="confirm-head">
            <span class="confirm-icon"><Icon name="TriangleAlert" :size="18" /></span>
            <div>
              <h3 style="margin-bottom: 4px">遗留 HTTP 风险提示</h3>
              <p style="font-size: 13px">{{ legacyOpenTarget.warning }}</p>
            </div>
          </div>
          <div class="code-block" style="margin-top: 12px">{{ legacyOpenTarget.url }}</div>
          <div class="form-footer">
            <button type="button" class="btn" @click="legacyOpenTarget = null">取消</button>
            <button type="button" class="btn primary" @click="confirmLegacyOpen">
              已知悉风险，继续打开
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>
