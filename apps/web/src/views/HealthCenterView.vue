<script setup lang="ts">
import {
  DEFAULT_MONITOR_POLICY,
  type HealthIncidentDto,
  type MaintenanceWindowDto,
  type MonitorPolicy,
  type MonitorSnapshot,
  type ServiceSummaryDto,
  type TeamHealthOverviewDto,
  type WebhookFormat,
} from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSwitch from '../components/HuiSwitch.vue';
import Icon from '../components/Icon.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  activeTeam,
  appStore,
  canEditDirectory,
  envBadgeTone,
  formatDate,
  refreshHealthBadges,
  requestConfirm,
  showToast,
} from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';

const route = useRoute();
const router = useRouter();

type CenterTab = 'incidents' | 'maintenance' | 'rules';
const activeTab = ref<CenterTab>('incidents');
const incidentFilter = ref<'active' | 'all' | 'resolved'>('active');

const loading = ref(false);
const overview = ref<TeamHealthOverviewDto | null>(null);
const incidents = ref<HealthIncidentDto[]>([]);
const incidentTotal = ref(0);
const incidentPage = ref(1);
const incidentPageSize = ref(15);
const maintenances = ref<MaintenanceWindowDto[]>([]);
const maintPage = ref(1);
const maintPageSize = ref(10);
const services = ref<ServiceSummaryDto[]>([]);
let loadSeq = 0;
let incLoadSeq = 0;

// 故障详情抽屉
const activeIncident = ref<HealthIncidentDto | null>(null);
const drawerLoading = ref(false);
const drawerRef = ref<HTMLElement | null>(null);
const drawerOpen = computed(() => Boolean(activeIncident.value));
const noteDraft = ref('');
const noteBusy = ref(false);
const claimBusy = ref(false);
const resolveOpen = ref(false);
const resolveSummary = ref('');
const resolveBusy = ref(false);

useDialogLayer(drawerOpen, drawerRef, closeIncidentDrawer);

// 新建维护窗口弹窗
const maintModalOpen = ref(false);
const maintModalRef = ref<HTMLElement | null>(null);
const maintSaving = ref(false);
const maintError = ref('');
const maintForm = ref({
  title: '',
  description: '',
  scopeType: 'all' as 'all' | 'services',
  serviceIds: [] as string[],
  envId: '',
  startLocal: '',
  endLocal: '',
  pauseNotifications: true,
});

useDialogLayer(maintModalOpen, maintModalRef, () => {
  if (!maintSaving.value) maintModalOpen.value = false;
});

// 告警规则与 Webhook 配置表单
const policyDraft = ref<MonitorPolicy>({ ...DEFAULT_MONITOR_POLICY });
const webhookSecretInput = ref('');
const clearSavedSecret = ref(false);
const policySaving = ref(false);
const policyError = ref('');
const webhookTesting = ref(false);
const webhookTestResult = ref<{
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  error?: string;
} | null>(null);

const mainTabs = computed(() => [
  {
    value: 'incidents',
    label: '故障中心',
    count: overview.value
      ? overview.value.openIncidents + overview.value.acknowledgedIncidents
      : undefined,
  },
  {
    value: 'maintenance',
    label: '维护窗口',
    count: overview.value?.activeMaintenances || undefined,
  },
  {
    value: 'rules',
    label: '告警与通知规则',
  },
]);

const activeIncidentCount = computed(() =>
  overview.value
    ? overview.value.openIncidents + overview.value.acknowledgedIncidents
    : incidents.value.filter((i) => i.status === 'open' || i.status === 'acknowledged').length,
);

const pagedMaintenances = computed(() => {
  const maxPage = Math.max(1, Math.ceil(maintenances.value.length / maintPageSize.value));
  const safe = Math.min(maintPage.value, maxPage);
  const start = (safe - 1) * maintPageSize.value;
  return maintenances.value.slice(start, start + maintPageSize.value);
});

const canResolveActive = computed(() => {
  const inc = activeIncident.value;
  if (!inc || inc.status === 'resolved') return false;
  if (canEditDirectory.value) return true;
  return inc.claimedByUserId === appStore.session.user?.id;
});

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  if (h < 24) return rem ? `${h} 小时 ${rem} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  return `${d} 天 ${h % 24} 小时`;
}

function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function loadIncidents() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++incLoadSeq;
  const params = new URLSearchParams({
    limit: String(incidentPageSize.value),
    offset: String((incidentPage.value - 1) * incidentPageSize.value),
  });
  if (incidentFilter.value !== 'all') {
    params.set('status', incidentFilter.value);
  }
  const incRes = await apiRequest<{ incidents: HealthIncidentDto[]; total?: number }>(
    `/api/teams/${tid}/incidents?${params.toString()}`,
  );
  if (seq !== incLoadSeq || appStore.activeTeamId !== tid) return;
  incidents.value = incRes.incidents;
  incidentTotal.value = incRes.total ?? incRes.incidents.length;
}

async function loadAll(silent = false) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++loadSeq;
  if (!silent) loading.value = true;
  try {
    const [ov, , mwRes, svcRes, monSnap] = await Promise.all([
      apiRequest<TeamHealthOverviewDto>(`/api/teams/${tid}/health/overview`),
      loadIncidents(),
      apiRequest<{ maintenances: MaintenanceWindowDto[] }>(`/api/teams/${tid}/maintenances`),
      apiRequest<{ services: ServiceSummaryDto[] }>(`/api/teams/${tid}/services`),
      apiRequest<MonitorSnapshot>(`/api/teams/${tid}/monitor`),
    ]);
    if (seq !== loadSeq || appStore.activeTeamId !== tid) return;
    overview.value = ov;
    maintenances.value = mwRes.maintenances;
    services.value = svcRes.services;
    policyDraft.value = { ...DEFAULT_MONITOR_POLICY, ...monSnap.policy };
    webhookSecretInput.value = '';
    clearSavedSecret.value = false;
    appStore.openIncidentCount = ov.openIncidents + ov.acknowledgedIncidents;
    appStore.activeMaintenanceCount = ov.activeMaintenances;
    appStore.unreadNotificationCount = ov.unreadNotifications;
  } catch (err) {
    if (seq === loadSeq) {
      showToast(err instanceof Error ? err.message : '加载健康与故障数据失败');
    }
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

async function openIncidentDrawer(incidentId: string) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const existing = incidents.value.find((i) => i.id === incidentId);
  if (existing) activeIncident.value = existing;
  drawerLoading.value = true;
  resolveOpen.value = false;
  resolveSummary.value = '';
  noteDraft.value = '';
  try {
    const detail = await apiRequest<HealthIncidentDto>(
      `/api/teams/${tid}/incidents/${incidentId}`,
    );
    activeIncident.value = detail;
    const idx = incidents.value.findIndex((i) => i.id === detail.id);
    if (idx >= 0) incidents.value[idx] = detail;
  } catch (err) {
    showToast(err instanceof Error ? err.message : '加载故障详情失败');
    activeIncident.value = null;
  } finally {
    drawerLoading.value = false;
  }
}

function closeIncidentDrawer() {
  activeIncident.value = null;
  resolveOpen.value = false;
  if (route.query.incident) {
    void router.replace({ query: { ...route.query, incident: undefined } });
  }
}

async function claimIncident(inc: HealthIncidentDto) {
  const tid = appStore.activeTeamId;
  if (!tid || claimBusy.value) return;
  claimBusy.value = true;
  try {
    const updated = await apiRequest<HealthIncidentDto>(
      `/api/teams/${tid}/incidents/${inc.id}/claim`,
      { method: 'POST', body: { note: '' } },
    );
    showToast('已认领该故障');
    if (activeIncident.value?.id === updated.id) activeIncident.value = updated;
    await loadAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '认领失败');
  } finally {
    claimBusy.value = false;
  }
}

async function submitIncidentNote() {
  const tid = appStore.activeTeamId;
  const inc = activeIncident.value;
  if (!tid || !inc || !noteDraft.value.trim() || noteBusy.value) return;
  noteBusy.value = true;
  try {
    const updated = await apiRequest<HealthIncidentDto>(
      `/api/teams/${tid}/incidents/${inc.id}/notes`,
      { method: 'POST', body: { message: noteDraft.value.trim() } },
    );
    activeIncident.value = updated;
    noteDraft.value = '';
    showToast('已记录排查进展');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '提交处理记录失败');
  } finally {
    noteBusy.value = false;
  }
}

async function submitResolveIncident() {
  const tid = appStore.activeTeamId;
  const inc = activeIncident.value;
  if (!tid || !inc || resolveBusy.value) return;
  resolveBusy.value = true;
  try {
    const updated = await apiRequest<HealthIncidentDto>(
      `/api/teams/${tid}/incidents/${inc.id}/resolve`,
      { method: 'POST', body: { resolutionSummary: resolveSummary.value.trim() } },
    );
    activeIncident.value = updated;
    resolveOpen.value = false;
    resolveSummary.value = '';
    showToast('已标记故障恢复');
    await Promise.all([loadAll(true), refreshHealthBadges(tid)]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '标记恢复失败');
  } finally {
    resolveBusy.value = false;
  }
}

// 维护窗口操作
function applyMaintPreset(kind: 'now1h' | 'now2h' | 'tonight') {
  const now = Date.now();
  if (kind === 'now1h') {
    maintForm.value.startLocal = toDatetimeLocalValue(now);
    maintForm.value.endLocal = toDatetimeLocalValue(now + 3_600_000);
  } else if (kind === 'now2h') {
    maintForm.value.startLocal = toDatetimeLocalValue(now);
    maintForm.value.endLocal = toDatetimeLocalValue(now + 7_200_000);
  } else {
    const start = new Date();
    start.setHours(22, 0, 0, 0);
    if (start.getTime() < now) start.setDate(start.getDate() + 1);
    const end = new Date(start.getTime() + 2 * 3_600_000);
    maintForm.value.startLocal = toDatetimeLocalValue(start.getTime());
    maintForm.value.endLocal = toDatetimeLocalValue(end.getTime());
  }
}

function openCreateMaintModal() {
  maintError.value = '';
  maintForm.value = {
    title: '',
    description: '',
    scopeType: 'all',
    serviceIds: [],
    envId: '',
    startLocal: '',
    endLocal: '',
    pauseNotifications: true,
  };
  applyMaintPreset('now1h');
  maintModalOpen.value = true;
}

function toggleMaintService(svcId: string) {
  const idx = maintForm.value.serviceIds.indexOf(svcId);
  if (idx >= 0) maintForm.value.serviceIds.splice(idx, 1);
  else maintForm.value.serviceIds.push(svcId);
}

async function submitCreateMaint() {
  const tid = appStore.activeTeamId;
  if (!tid || maintSaving.value) return;
  maintError.value = '';
  const startAt = Date.parse(maintForm.value.startLocal);
  const endAt = Date.parse(maintForm.value.endLocal);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) {
    maintError.value = '请填写有效的开始与结束时间（结束时间须晚于开始时间）';
    return;
  }
  if (maintForm.value.scopeType === 'services' && !maintForm.value.serviceIds.length) {
    maintError.value = '按服务范围维护时，请至少勾选一个服务';
    return;
  }
  maintSaving.value = true;
  try {
    await apiRequest(`/api/teams/${tid}/maintenances`, {
      method: 'POST',
      body: {
        title: maintForm.value.title.trim(),
        description: maintForm.value.description.trim(),
        scopeType: maintForm.value.scopeType,
        serviceIds: maintForm.value.scopeType === 'services' ? maintForm.value.serviceIds : [],
        envId: maintForm.value.envId || null,
        startAt,
        endAt,
        pauseNotifications: maintForm.value.pauseNotifications,
      },
    });
    maintModalOpen.value = false;
    showToast('计划维护窗口已创建');
    await Promise.all([loadAll(true), refreshHealthBadges(tid)]);
  } catch (err) {
    maintError.value = err instanceof Error ? err.message : '创建维护窗口失败';
  } finally {
    maintSaving.value = false;
  }
}

async function actionMaint(mw: MaintenanceWindowDto, action: 'finish_now' | 'cancel') {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const label = action === 'finish_now' ? '提前结束维护' : '取消维护计划';
  const ok = await requestConfirm({
    title: `${label}「${mw.title}」`,
    message:
      action === 'finish_now'
        ? '提前结束后，所选服务将立即恢复正常的故障告警与恢复通知。'
        : '取消后该维护窗口不会生效。确认继续吗？',
    confirmText: `确认${label}`,
    tone: action === 'cancel' ? 'danger' : 'info',
  });
  if (!ok) return;
  try {
    await apiRequest(`/api/teams/${tid}/maintenances/${mw.id}`, {
      method: 'PATCH',
      body: { action },
    });
    showToast(`已${label}`);
    await Promise.all([loadAll(true), refreshHealthBadges(tid)]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败');
  }
}

async function deleteMaint(mw: MaintenanceWindowDto) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const ok = await requestConfirm({
    title: `删除维护记录「${mw.title}」`,
    message: '删除后该维护窗口记录将从列表中移除。',
    confirmText: '确认删除',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    await apiRequest(`/api/teams/${tid}/maintenances/${mw.id}`, { method: 'DELETE' });
    showToast('已删除维护窗口');
    await loadAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除失败');
  }
}

// 告警规则与 Webhook 保存/测试
async function saveAlertPolicy() {
  const tid = appStore.activeTeamId;
  if (!tid || !canEditDirectory.value || policySaving.value) return;
  policyError.value = '';
  policySaving.value = true;
  try {
    const body: MonitorPolicy = {
      enabled: policyDraft.value.enabled,
      intervalMinutes: Number(policyDraft.value.intervalMinutes) || 5,
      failureThreshold: Number(policyDraft.value.failureThreshold) || 3,
      recoveryThreshold: Number(policyDraft.value.recoveryThreshold) || 2,
      certExpiryWarnDays: Number(policyDraft.value.certExpiryWarnDays) || 14,
      webhookEnabled: policyDraft.value.webhookEnabled,
      webhookUrl: policyDraft.value.webhookUrl.trim(),
      webhookFormat: policyDraft.value.webhookFormat as WebhookFormat,
      ...(webhookSecretInput.value.trim()
        ? { webhookSecret: webhookSecretInput.value.trim() }
        : {}),
      ...(clearSavedSecret.value ? { clearWebhookSecret: true } : {}),
    };
    const snap = await apiRequest<MonitorSnapshot>(`/api/teams/${tid}/monitor`, {
      method: 'PUT',
      body,
    });
    policyDraft.value = { ...DEFAULT_MONITOR_POLICY, ...snap.policy };
    webhookSecretInput.value = '';
    clearSavedSecret.value = false;
    showToast('监控与告警规则已保存');
  } catch (err) {
    policyError.value = err instanceof Error ? err.message : '保存规则失败';
  } finally {
    policySaving.value = false;
  }
}

async function testWebhookNow() {
  const tid = appStore.activeTeamId;
  if (!tid || webhookTesting.value) return;
  if (!policyDraft.value.webhookUrl.trim()) {
    showToast('请先填写内网 Webhook 地址');
    return;
  }
  webhookTesting.value = true;
  webhookTestResult.value = null;
  try {
    const res = await apiRequest<{
      ok: boolean;
      httpStatus: number | null;
      latencyMs: number;
      error?: string;
    }>(`/api/teams/${tid}/monitor/test-webhook`, {
      method: 'POST',
      body: {
        webhookUrl: policyDraft.value.webhookUrl.trim(),
        webhookFormat: policyDraft.value.webhookFormat,
        webhookSecret: webhookSecretInput.value.trim() || undefined,
        useSavedSecret: !webhookSecretInput.value.trim() && !clearSavedSecret.value && Boolean(policyDraft.value.hasWebhookSecret),
      },
    });
    webhookTestResult.value = res;
    showToast(res.ok ? `测试通知已送达（${res.latencyMs}ms）` : res.error || '测试发送失败');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '测试发送失败');
  } finally {
    webhookTesting.value = false;
  }
}

function updateKindLabel(kind: string): string {
  const map: Record<string, string> = {
    detected: '系统检测',
    claimed: '故障认领',
    note: '处理进展',
    recovered: '自动恢复',
    resolved: '手动结单',
    reopened: '故障重开',
  };
  return map[kind] ?? kind;
}

function maintStatusMeta(status: MaintenanceWindowDto['status']) {
  if (status === 'active') return { text: '维护中', tone: 'accent' as const };
  if (status === 'scheduled') return { text: '待生效', tone: 'info' as const };
  if (status === 'completed') return { text: '已完成', tone: 'muted' as const };
  return { text: '已取消', tone: 'muted' as const };
}

watch(
  () => appStore.activeTeamId,
  (tid) => {
    activeIncident.value = null;
    incidentPage.value = 1;
    maintPage.value = 1;
    if (tid) void loadAll(false);
  },
  { immediate: true },
);

watch(incidentFilter, () => {
  incidentPage.value = 1;
  void loadIncidents();
});

watch([incidentPage, incidentPageSize], () => {
  void loadIncidents();
});

watch(
  () => route.query.tab,
  (t) => {
    if (t === 'maintenance' || t === 'rules' || t === 'incidents') {
      activeTab.value = t;
    }
  },
  { immediate: true },
);

watch(
  () => route.query.incident,
  (incId) => {
    if (typeof incId === 'string' && incId && appStore.activeTeamId) {
      activeTab.value = 'incidents';
      void openIncidentDrawer(incId);
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="health-center-page">
    <div class="page-head">
      <div>
        <h1>健康与故障中心</h1>
        <p>
          {{ activeTeam?.name }} · 智能防抖动异常判定、故障认领流转、计划维护窗口与多通道恢复通知
        </p>
      </div>
      <div class="row" style="gap: 8px; flex-wrap: wrap">
        <button type="button" class="btn" :disabled="loading" @click="loadAll(false)">
          <Icon name="RotateCw" :class="{ 'is-refreshing': loading }" :size="14" />刷新
        </button>
        <button
          v-if="canEditDirectory"
          type="button"
          class="btn primary"
          @click="openCreateMaintModal"
        >
          <Icon name="Wrench" :size="14" />新建维护窗口
        </button>
      </div>
    </div>

    <!-- 5 格健康态势 KPI -->
    <section class="kpi-strip" aria-label="团队健康态势">
      <button type="button" class="kpi-card" @click="activeTab = 'incidents'; incidentFilter = 'active'">
        <span class="kpi-label">进行中故障</span>
        <span
          class="kpi-value"
          :style="
            overview && overview.openIncidents + overview.acknowledgedIncidents > 0
              ? { color: 'var(--hui-error)' }
              : { color: 'var(--hui-success)' }
          "
        >
          {{ overview ? overview.openIncidents + overview.acknowledgedIncidents : '—' }}
        </span>
        <span class="kpi-sub">
          {{
            overview
              ? `待认领 ${overview.openIncidents} · 处理中 ${overview.acknowledgedIncidents}`
              : '加载中…'
          }}
        </span>
      </button>

      <div class="kpi-card">
        <div class="kpi-label">24h 平均可用率</div>
        <div class="kpi-value">
          {{ overview?.avgUptime24h !== null && overview?.avgUptime24h !== undefined ? `${overview.avgUptime24h.toFixed(2)}%` : '—' }}
        </div>
        <div class="kpi-sub">
          {{
            overview?.avgLatency24hMs !== null && overview?.avgLatency24hMs !== undefined
              ? `团队平均响应 ${overview.avgLatency24hMs} ms`
              : '开启定时检测后自动累计'
          }}
        </div>
      </div>

      <button type="button" class="kpi-card" @click="activeTab = 'maintenance'">
        <span class="kpi-label">计划维护中</span>
        <span
          class="kpi-value"
          :style="overview && overview.activeMaintenances > 0 ? { color: 'var(--hui-accent)' } : {}"
        >
          {{ overview ? overview.activeMaintenances : '—' }}
        </span>
        <span class="kpi-sub">发版窗口内自动暂停告警通知</span>
      </button>

      <div class="kpi-card">
        <div class="kpi-label">临期 HTTPS 证书</div>
        <div
          class="kpi-value"
          :style="overview && overview.expiringCerts > 0 ? { color: 'var(--hui-warn)' } : {}"
        >
          {{ overview ? overview.expiringCerts : '—' }}
        </div>
        <div class="kpi-sub">提前 {{ policyDraft.certExpiryWarnDays }} 天自动触发续期提醒</div>
      </div>

      <button type="button" class="kpi-card" @click="activeTab = 'incidents'; incidentFilter = 'resolved'">
        <span class="kpi-label">近 30 天已恢复</span>
        <span class="kpi-value">{{ overview ? overview.resolvedLast30d : '—' }}</span>
        <span class="kpi-sub">连续恢复确认后自动归档计时</span>
      </button>
    </section>

    <!-- 3 主分区切换 -->
    <div class="row" style="margin-bottom: 16px; flex-wrap: wrap; gap: 10px">
      <SlidingTabs
        :model-value="activeTab"
        :items="mainTabs"
        @update:model-value="activeTab = $event as CenterTab"
      />
      <div class="push" />
      <div v-if="activeTab === 'incidents'" class="pill-group">
        <button
          type="button"
          class="filter-pill"
          :class="{ 'is-active': incidentFilter === 'active' }"
          @click="incidentFilter = 'active'"
        >
          进行中 <small>{{ activeIncidentCount }}</small>
        </button>
        <button
          type="button"
          class="filter-pill"
          :class="{ 'is-active': incidentFilter === 'all' }"
          @click="incidentFilter = 'all'"
        >
          全部 <small v-if="incidentFilter === 'all'">{{ incidentTotal }}</small>
        </button>
        <button
          type="button"
          class="filter-pill"
          :class="{ 'is-active': incidentFilter === 'resolved' }"
          @click="incidentFilter = 'resolved'"
        >
          已恢复
        </button>
      </div>
    </div>

    <!-- Tab 1: 故障中心 -->
    <section v-if="activeTab === 'incidents'" class="sheet block">
      <div v-if="loading && !incidents.length" class="empty">加载故障记录中…</div>
      <div v-else-if="!incidents.length" class="empty">
        <Icon name="CircleCheck" :size="30" style="color: var(--hui-success)" />
        <b>{{ incidentFilter === 'active' ? '当前没有进行中的故障' : '暂无符合条件的故障记录' }}</b>
        <span>
          当服务连续 {{ policyDraft.failureThreshold }} 次探测异常时会自动合并生成故障事件，并在连续 {{ policyDraft.recoveryThreshold }} 次正常后自动恢复。
        </span>
      </div>

      <div v-else class="incident-list">
        <div
          v-for="inc in incidents"
          :key="inc.id"
          class="incident-row"
          :class="`is-${inc.status}`"
          @click="openIncidentDrawer(inc.id)"
        >
          <span class="incident-color-bar" :style="{ background: inc.serviceColor }" />
          <div class="incident-main">
            <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 4px">
              <HuiBadge
                :tone="inc.status === 'resolved' ? 'success' : inc.status === 'acknowledged' ? 'warn' : 'error'"
                size="sm"
                lamp
                :pulse="inc.status === 'open'"
              >
                {{ inc.status === 'resolved' ? '已恢复' : inc.status === 'acknowledged' ? '处理中' : '告警中' }}
              </HuiBadge>
              <strong style="font-size: 14px">{{ inc.serviceName }}</strong>
              <HuiBadge :tone="envBadgeTone(inc.envName, inc.isProduction)" size="sm">
                {{ inc.envName }}
              </HuiBadge>
              <small style="color: var(--hui-tertiary)">{{ inc.entryLabel }}</small>
              <span v-if="inc.claimedByName" class="incident-claim-pill">
                <Icon name="UserRound" :size="11" />{{ inc.claimedByName }}
              </span>
            </div>
            <p class="incident-err-line">{{ inc.lastError || inc.triggerState }}</p>
            <div class="incident-meta-line">
              <span>开始：{{ formatDate(inc.startedAt, true) }}</span>
              <span>持续：<b>{{ formatDuration(inc.durationMs) }}</b></span>
              <span>异常次数：{{ inc.failureCount }} 次</span>
              <span v-if="inc.resolvedAt">恢复于：{{ formatDate(inc.resolvedAt, true) }}</span>
            </div>
          </div>

          <div class="incident-actions" @click.stop>
            <button
              v-if="inc.status === 'open'"
              type="button"
              class="btn sm primary"
              :disabled="claimBusy"
              @click="claimIncident(inc)"
            >
              认领
            </button>
            <button type="button" class="btn sm" @click="openIncidentDrawer(inc.id)">
              时间线<Icon name="ChevronRight" :size="13" />
            </button>
          </div>
        </div>
      </div>
      <HuiPagination
        v-if="incidentTotal > 0"
        style="margin-top: 10px"
        :page="incidentPage"
        :page-size="incidentPageSize"
        :total="incidentTotal"
        :page-size-options="[15, 30, 50]"
        @update:page="incidentPage = $event"
        @update:page-size="incidentPageSize = $event"
      />
    </section>

    <!-- Tab 2: 计划维护窗口 -->
    <section v-else-if="activeTab === 'maintenance'" class="sheet block">
      <div class="hint" style="margin-bottom: 14px">
        <Icon name="Wrench" :size="15" />
        <span>
          计划发版或割接期间，覆盖范围内的服务卡片与详情将展示「维护中」标识并暂停发送告警与恢复通知，探测数据仍照常留存且不计入停机惩罚。
        </span>
      </div>

      <div v-if="!maintenances.length" class="empty">
        <Icon name="CalendarDays" :size="30" />
        <b>暂无计划维护窗口</b>
        <span>提前登记发版维护窗口，可避免升级重启期间触发误报告警。</span>
        <button v-if="canEditDirectory" type="button" class="btn primary" @click="openCreateMaintModal">
          <Icon name="Plus" :size="14" />新建第一个维护窗口
        </button>
      </div>

      <div v-else class="maint-list">
        <div v-for="mw in pagedMaintenances" :key="mw.id" class="maint-row" :class="`is-${mw.status}`">
          <div style="flex: 1; min-width: 0">
            <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 4px">
              <HuiBadge
                :tone="maintStatusMeta(mw.status).tone"
                size="sm"
                lamp
                :pulse="mw.status === 'active'"
              >
                {{ maintStatusMeta(mw.status).text }}
              </HuiBadge>
              <strong style="font-size: 14px">{{ mw.title }}</strong>
              <HuiBadge v-if="mw.envName" tone="neutral" size="sm">{{ mw.envName }}环境</HuiBadge>
              <HuiBadge v-if="mw.pauseNotifications" tone="muted" size="sm">暂停告警通知</HuiBadge>
            </div>
            <p v-if="mw.description" style="font-size: 12.5px; color: var(--hui-secondary); margin-bottom: 6px">
              {{ mw.description }}
            </p>
            <div class="incident-meta-line">
              <span>时段：{{ formatDate(mw.startAt, true) }} ~ {{ formatDate(mw.endAt, true) }}</span>
              <span>
                范围：{{ mw.scopeType === 'all' ? '全团队服务' : `${mw.serviceNames.join('、') || `${mw.serviceIds.length} 个服务`}` }}
              </span>
              <span>创建人：{{ mw.createdByName }}</span>
            </div>
          </div>

          <div v-if="canEditDirectory" class="row" style="gap: 6px; flex-shrink: 0">
            <button
              v-if="mw.status === 'active'"
              type="button"
              class="btn sm primary"
              @click="actionMaint(mw, 'finish_now')"
            >
              提前结束
            </button>
            <button
              v-if="mw.status === 'scheduled' || mw.status === 'active'"
              type="button"
              class="btn sm"
              @click="actionMaint(mw, 'cancel')"
            >
              取消
            </button>
            <button
              type="button"
              class="hui-icon-btn sm"
              title="删除记录"
              @click="deleteMaint(mw)"
            >
              <Icon name="Trash2" :size="14" />
            </button>
          </div>
        </div>
      </div>
      <HuiPagination
        v-if="maintenances.length > maintPageSize"
        style="margin-top: 10px"
        :page="maintPage"
        :page-size="maintPageSize"
        :total="maintenances.length"
        :page-size-options="[10, 20, 50]"
        @update:page="maintPage = $event"
        @update:page-size="maintPageSize = $event"
      />
    </section>

    <!-- Tab 3: 告警规则与内网 Webhook 通知 -->
    <section v-else class="health-rules-grid">
      <form class="sheet block" @submit.prevent="saveAlertPolicy">
        <div class="row" style="margin-bottom: 14px">
          <h2>智能巡检与告警判定规则</h2>
          <div class="push" />
          <HuiSwitch
            v-model="policyDraft.enabled"
            :disabled="!canEditDirectory || policySaving"
            :label="policyDraft.enabled ? '定时巡检已开启' : '定时巡检已关闭'"
          />
        </div>

        <div class="rules-flow-strip">
          <span>第 1 次失败 → <b>等待复测</b></span>
          <Icon name="ArrowRight" :size="13" />
          <span>连续 {{ policyDraft.failureThreshold }} 次失败 → <b>触发故障并通知</b></span>
          <Icon name="ArrowRight" :size="13" />
          <span>持续异常 → <b>合并为同一故障</b></span>
          <Icon name="ArrowRight" :size="13" />
          <span>连续 {{ policyDraft.recoveryThreshold }} 次正常 → <b>自动恢复通知</b></span>
        </div>

        <div class="form-cols" style="margin-top: 14px">
          <label class="form-group">
            <span>定时巡检间隔（分钟）</span>
            <input
              v-model.number="policyDraft.intervalMinutes"
              type="number"
              min="1"
              max="1440"
              class="form-input"
              :disabled="!canEditDirectory || policySaving"
              required
            />
          </label>
          <label class="form-group">
            <span>连续失败触发阈值（1–10 次）</span>
            <input
              v-model.number="policyDraft.failureThreshold"
              type="number"
              min="1"
              max="10"
              class="form-input"
              :disabled="!canEditDirectory || policySaving"
              required
            />
          </label>
        </div>

        <div class="form-cols">
          <label class="form-group">
            <span>连续正常恢复阈值（1–5 次）</span>
            <input
              v-model.number="policyDraft.recoveryThreshold"
              type="number"
              min="1"
              max="5"
              class="form-input"
              :disabled="!canEditDirectory || policySaving"
              required
            />
          </label>
          <label class="form-group">
            <span>HTTPS 证书临期提醒（提前天数）</span>
            <input
              v-model.number="policyDraft.certExpiryWarnDays"
              type="number"
              min="1"
              max="90"
              class="form-input"
              :disabled="!canEditDirectory || policySaving"
              required
            />
          </label>
        </div>

        <hr style="border: 0; border-top: 1px solid var(--hui-border); margin: 16px 0" />

        <div class="row" style="margin-bottom: 10px">
          <h2>可选内网 Webhook 通知</h2>
          <div class="push" />
          <HuiSwitch
            v-model="policyDraft.webhookEnabled"
            :disabled="!canEditDirectory || policySaving"
            :label="policyDraft.webhookEnabled ? '已启用' : '未启用'"
          />
        </div>
        <p style="font-size: 12.5px; color: var(--hui-secondary); margin-bottom: 12px">
          站内通知始终默认开启。如需同步推送至内网群机器人或告警中枢，可配置下方 Webhook（内置 SSRF 与元数据地址拦截）。
        </p>

        <div class="form-cols">
          <label class="form-group">
            <span>消息负载格式</span>
            <select
              v-model="policyDraft.webhookFormat"
              class="form-input"
              :disabled="!canEditDirectory || policySaving"
            >
              <option value="generic">通用 JSON（附 X-Service-Router-Signature）</option>
              <option value="wecom">企业微信群机器人（Markdown）</option>
              <option value="dingtalk">钉钉群机器人（Markdown / 加签）</option>
              <option value="feishu">飞书群机器人（Text / 签名）</option>
            </select>
          </label>
          <label class="form-group">
            <span>
              可选签名密钥
              <small v-if="policyDraft.hasWebhookSecret && !clearSavedSecret" style="color: var(--hui-success)">
                （已加密保存）
              </small>
            </span>
            <input
              v-model="webhookSecretInput"
              type="password"
              autocomplete="new-password"
              class="form-input"
              :placeholder="policyDraft.hasWebhookSecret ? '留空保持已保存密钥，输入则覆盖' : '选填，用于 HMAC-SHA256 验签'"
              :disabled="!canEditDirectory || policySaving"
            />
          </label>
        </div>

        <label class="form-group">
          <span>内网 Webhook 地址</span>
          <input
            v-model="policyDraft.webhookUrl"
            type="url"
            class="form-input"
            placeholder="https://notify.intra.example/webhook/alert 或 http://10.0.0.10:8080/hook"
            :disabled="!canEditDirectory || policySaving"
          />
        </label>

        <div v-if="policyDraft.hasWebhookSecret && canEditDirectory" style="margin-bottom: 12px">
          <label class="row" style="gap: 6px; font-size: 12px; color: var(--hui-secondary); cursor: pointer">
            <input v-model="clearSavedSecret" type="checkbox" />
            <span>保存时清除已存储的签名密钥</span>
          </label>
        </div>

        <div v-if="webhookTestResult" class="hint" :class="{ 'is-error-box': !webhookTestResult.ok }" style="margin-bottom: 12px">
          <Icon :name="webhookTestResult.ok ? 'CircleCheck' : 'CircleAlert'" :size="15" />
          <span>
            {{
              webhookTestResult.ok
                ? `Webhook 连通性测试成功（HTTP ${webhookTestResult.httpStatus} · ${webhookTestResult.latencyMs}ms）`
                : `测试失败：${webhookTestResult.error || '目标无响应'}`
            }}
          </span>
        </div>

        <p v-if="policyError" class="form-error">{{ policyError }}</p>

        <div class="form-footer" v-if="canEditDirectory">
          <button
            type="button"
            class="btn"
            :disabled="webhookTesting || !policyDraft.webhookUrl.trim()"
            @click="testWebhookNow"
          >
            <Icon name="Send" :size="13" />{{ webhookTesting ? '发送中…' : '发送测试通知' }}
          </button>
          <button type="submit" class="btn primary" :disabled="policySaving">
            {{ policySaving ? '保存中…' : '保存告警规则' }}
          </button>
        </div>
        <small v-else>仅目录维护者或授权负责人可调整团队巡检与通知规则。</small>
      </form>
    </section>

    <!-- 故障详情与处理记录抽屉 -->
    <Teleport to="body">
      <Transition name="lf-veil-fade">
        <div v-if="drawerOpen" class="ws-drawer-veil" @click="closeIncidentDrawer" />
      </Transition>
      <Transition name="ws-drawer-slide">
        <aside
          v-if="activeIncident"
          ref="drawerRef"
          class="ws-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="故障详情与处理记录"
        >
          <div class="ws-drawer-head">
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 4px">
                <HuiBadge
                  :tone="activeIncident.status === 'resolved' ? 'success' : activeIncident.status === 'acknowledged' ? 'warn' : 'error'"
                  size="sm"
                  lamp
                  :pulse="activeIncident.status === 'open'"
                >
                  {{ activeIncident.status === 'resolved' ? '已恢复' : activeIncident.status === 'acknowledged' ? '处理中' : '告警中' }}
                </HuiBadge>
                <HuiBadge :tone="envBadgeTone(activeIncident.envName, activeIncident.isProduction)" size="sm">
                  {{ activeIncident.envName }}
                </HuiBadge>
              </div>
              <h2>{{ activeIncident.serviceName }} · {{ activeIncident.entryLabel }}</h2>
              <small style="color: var(--hui-tertiary); word-break: break-all">{{ activeIncident.entryUrl }}</small>
            </div>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="closeIncidentDrawer">
              <Icon name="X" :size="17" />
            </button>
          </div>

          <div class="ws-drawer-body">
            <div class="incident-drawer-grid">
              <div>
                <small>异常开始时间</small>
                <b>{{ formatDate(activeIncident.startedAt, true) }}</b>
              </div>
              <div>
                <small>故障持续时长</small>
                <b>{{ formatDuration(activeIncident.durationMs) }}</b>
              </div>
              <div>
                <small>累计异常次数</small>
                <b>{{ activeIncident.failureCount }} 次</b>
              </div>
              <div>
                <small>当前认领人</small>
                <b>{{ activeIncident.claimedByName || '暂未认领' }}</b>
              </div>
            </div>

            <div class="incident-error-card">
              <small>最近一次错误</small>
              <p>{{ activeIncident.lastError || activeIncident.triggerState }}</p>
            </div>

            <div class="row" style="gap: 8px; flex-wrap: wrap">
              <button
                v-if="activeIncident.status === 'open'"
                type="button"
                class="btn primary sm"
                :disabled="claimBusy"
                @click="claimIncident(activeIncident)"
              >
                <Icon name="UserRound" :size="13" />{{ claimBusy ? '认领中…' : '认领故障' }}
              </button>
              <button
                v-if="canResolveActive"
                type="button"
                class="btn sm"
                @click="resolveOpen = !resolveOpen"
              >
                <Icon name="CircleCheck" :size="13" />手动标记恢复
              </button>
              <button
                type="button"
                class="btn sm"
                @click="
                  closeIncidentDrawer();
                  router.push({ name: 'service-detail', params: { serviceId: activeIncident.serviceId } });
                "
              >
                前往服务详情<Icon name="ArrowUpRight" :size="13" />
              </button>
            </div>

            <!-- 手动结单说明表单 -->
            <form v-if="resolveOpen && canResolveActive" class="incident-resolve-box" @submit.prevent="submitResolveIncident">
              <label class="form-group" style="margin-bottom: 8px">
                <span>恢复结论 / 根因摘要（选填）</span>
                <input
                  v-model="resolveSummary"
                  class="form-input"
                  maxlength="500"
                  placeholder="例如：上游网关连接池满，已重启节点并扩容"
                />
              </label>
              <div class="row" style="gap: 8px">
                <button type="submit" class="btn primary sm" :disabled="resolveBusy">
                  {{ resolveBusy ? '提交中…' : '确认标记已恢复' }}
                </button>
                <button type="button" class="btn sm" @click="resolveOpen = false">取消</button>
              </div>
            </form>

            <!-- 处理时间线 -->
            <div>
              <h3 style="font-size: 13px; margin-bottom: 10px">故障处理时间线</h3>
              <div v-if="drawerLoading && !activeIncident.updates?.length" class="empty" style="min-height: 70px">
                加载时间线中…
              </div>
              <div v-else class="incident-timeline">
                <div
                  v-for="u in activeIncident.updates ?? []"
                  :key="u.id"
                  class="incident-timeline-item"
                  :class="`kind-${u.kind}`"
                >
                  <span class="tl-dot" />
                  <div class="tl-body">
                    <div class="row" style="gap: 6px; margin-bottom: 2px">
                      <b>{{ u.actorDisplayName }}</b>
                      <HuiBadge tone="muted" size="sm">{{ updateKindLabel(u.kind) }}</HuiBadge>
                      <small style="margin-left: auto">{{ formatDate(u.createdAt, true) }}</small>
                    </div>
                    <p>{{ u.message }}</p>
                  </div>
                </div>
              </div>
            </div>

            <!-- 新增处理进展 -->
            <form class="incident-note-form" @submit.prevent="submitIncidentNote">
              <textarea
                v-model="noteDraft"
                class="form-input"
                rows="2"
                maxlength="1000"
                placeholder="记录排查进展、影响范围或临时止血动作…"
                required
              />
              <div class="row" style="margin-top: 8px">
                <div class="push" />
                <button
                  type="submit"
                  class="btn primary sm"
                  :disabled="noteBusy || !noteDraft.trim()"
                >
                  {{ noteBusy ? '提交中…' : '添加处理记录' }}
                </button>
              </div>
            </form>
          </div>
        </aside>
      </Transition>
    </Teleport>

    <!-- 新建计划维护窗口弹窗 -->
    <Teleport to="body">
      <Transition name="hui-modal">
        <div v-if="maintModalOpen" class="modal-backdrop" @click.self="maintModalOpen = false">
          <div
            ref="maintModalRef"
            class="modal-card wide-modal"
            role="dialog"
            aria-modal="true"
            aria-label="新建计划维护窗口"
          >
            <div class="modal-title">
              <h2>新建计划维护窗口</h2>
              <button
                type="button"
                class="hui-icon-btn"
                aria-label="关闭"
                @click="maintModalOpen = false"
              >
                <Icon name="X" :size="17" />
              </button>
            </div>
            <form class="modal-body" @submit.prevent="submitCreateMaint">
              <label class="form-group">
                <span>维护标题</span>
                <input
                  v-model="maintForm.title"
                  class="form-input"
                  maxlength="80"
                  placeholder="如：订单中心 v3.2 计划发版 / 核心库索引变更"
                  required
                  autofocus
                />
              </label>

              <div class="row" style="gap: 6px; margin-bottom: 10px; flex-wrap: wrap">
                <small style="color: var(--hui-secondary)">快捷时段：</small>
                <button type="button" class="filter-pill" @click="applyMaintPreset('now1h')">
                  立即开始 · 1 小时
                </button>
                <button type="button" class="filter-pill" @click="applyMaintPreset('now2h')">
                  立即开始 · 2 小时
                </button>
                <button type="button" class="filter-pill" @click="applyMaintPreset('tonight')">
                  今晚 22:00 – 24:00
                </button>
              </div>

              <div class="form-cols">
                <label class="form-group">
                  <span>开始时间</span>
                  <input v-model="maintForm.startLocal" type="datetime-local" class="form-input" required />
                </label>
                <label class="form-group">
                  <span>结束时间</span>
                  <input v-model="maintForm.endLocal" type="datetime-local" class="form-input" required />
                </label>
              </div>

              <div class="form-cols">
                <label class="form-group">
                  <span>影响范围</span>
                  <select v-model="maintForm.scopeType" class="form-input">
                    <option value="all">全团队全部服务</option>
                    <option value="services">指定服务</option>
                  </select>
                </label>
                <label class="form-group">
                  <span>限定环境（选填）</span>
                  <select v-model="maintForm.envId" class="form-input">
                    <option value="">全部环境</option>
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      {{ env.name }}环境
                    </option>
                  </select>
                </label>
              </div>

              <div v-if="maintForm.scopeType === 'services'" class="form-group">
                <span>勾选受维护服务（已选 {{ maintForm.serviceIds.length }} 个）</span>
                <div class="scope-picker">
                  <div class="scope-picker-list" style="max-height: 160px">
                    <label v-for="s in services" :key="s.id" class="scope-picker-item">
                      <input
                        type="checkbox"
                        :checked="maintForm.serviceIds.includes(s.id)"
                        @change="toggleMaintService(s.id)"
                      />
                      <span>{{ s.name }}</span>
                      <small style="margin-left: auto">{{ s.groupName }}</small>
                    </label>
                  </div>
                </div>
              </div>

              <label class="form-group">
                <span>维护说明（选填）</span>
                <input
                  v-model="maintForm.description"
                  class="form-input"
                  maxlength="500"
                  placeholder="发版变更单号、预计中断窗口或回滚联系人"
                />
              </label>

              <div class="row" style="margin-bottom: 12px">
                <span style="font-size: 13px">维护期间暂停发送故障与恢复通知</span>
                <div class="push" />
                <HuiSwitch v-model="maintForm.pauseNotifications" />
              </div>

              <p v-if="maintError" class="form-error">{{ maintError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" :disabled="maintSaving" @click="maintModalOpen = false">
                  取消
                </button>
                <button type="submit" class="btn primary" :disabled="maintSaving">
                  {{ maintSaving ? '创建中…' : '确认创建' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
