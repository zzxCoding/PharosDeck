<script setup lang="ts">
import type {
  HeartbeatSlotDto,
  LatencyPointDto,
  ServiceHealthDetailDto,
} from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import { appStore, formatDate, refreshHealthBadges, showToast } from '../stores/session';
import HuiBadge from './HuiBadge.vue';
import Icon from './Icon.vue';
import SlidingTabs from './SlidingTabs.vue';

const props = defineProps<{
  serviceId: string;
  entryId: string;
  entryLabel?: string;
}>();

const router = useRouter();
const windowKey = ref<'24h' | '7d' | '30d'>('24h');
const detail = ref<ServiceHealthDetailDto | null>(null);
const loading = ref(false);
const probing = ref(false);
const claiming = ref(false);
const hoveredSlot = ref<HeartbeatSlotDto | null>(null);
const hoveredPointIdx = ref<number | null>(null);
let loadSeq = 0;

const windowTabs = [
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
];

async function loadHealth(silent = false) {
  const tid = appStore.activeTeamId;
  if (!tid || !props.serviceId || !props.entryId) return;
  const seq = ++loadSeq;
  if (!silent && !detail.value) loading.value = true;
  try {
    const res = await apiRequest<ServiceHealthDetailDto>(
      `/api/teams/${tid}/services/${props.serviceId}/health?entryId=${encodeURIComponent(props.entryId)}&window=${windowKey.value}`,
    );
    if (seq !== loadSeq) return;
    detail.value = res;
  } catch {
    if (seq === loadSeq) detail.value = null;
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

watch(
  [() => appStore.activeTeamId, () => props.serviceId, () => props.entryId, windowKey],
  () => {
    hoveredSlot.value = null;
    hoveredPointIdx.value = null;
    void loadHealth(false);
  },
  { immediate: true },
);

async function probeNow() {
  const tid = appStore.activeTeamId;
  if (!tid || !props.entryId || probing.value) return;
  probing.value = true;
  try {
    await apiRequest(`/api/teams/${tid}/entries/${props.entryId}/status`, { method: 'POST' });
    await Promise.all([loadHealth(true), refreshHealthBadges(tid)]);
    showToast('已完成即时连通性探测');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '即时检测失败');
  } finally {
    probing.value = false;
  }
}

async function quickClaimIncident() {
  const tid = appStore.activeTeamId;
  const inc = detail.value?.activeIncident;
  if (!tid || !inc || claiming.value) return;
  claiming.value = true;
  try {
    await apiRequest(`/api/teams/${tid}/incidents/${inc.id}/claim`, {
      method: 'POST',
      body: { note: '从服务详情页认领跟进' },
    });
    showToast('已认领该故障');
    await Promise.all([loadHealth(true), refreshHealthBadges(tid)]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '认领失败');
  } finally {
    claiming.value = false;
  }
}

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

function formatSlotTime(ts: number): string {
  const d = new Date(ts);
  if (windowKey.value === '24h') {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:00`;
}

function slotDescription(slot: HeartbeatSlotDto): string {
  const range = `${formatSlotTime(slot.startAt)} ~ ${formatSlotTime(slot.endAt)}`;
  if (slot.totalChecks === 0) return `${range} · 暂无检测数据`;
  if (slot.status === 'maintenance') return `${range} · 计划维护中（${slot.totalChecks} 次巡检）`;
  return [
    range,
    slot.uptimePct !== null ? `可用率 ${slot.uptimePct.toFixed(2)}%` : '',
    slot.avgLatencyMs !== null ? `平均 ${slot.avgLatencyMs}ms` : '',
    slot.failedChecks > 0 ? `失败 ${slot.failedChecks}/${slot.totalChecks}` : `${slot.totalChecks} 次正常`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const phaseLabel = computed(() => {
  const p = detail.value?.summary?.phase ?? 'unknown';
  if (p === 'maintenance') return { text: '计划维护中', tone: 'accent' as const };
  if (p === 'down') return { text: '故障告警中', tone: 'error' as const };
  if (p === 'degraded') return { text: '复测观察中', tone: 'warn' as const };
  if (p === 'healthy') return { text: '运行正常', tone: 'success' as const };
  return { text: '暂无记录', tone: 'muted' as const };
});

// 纯 SVG 响应延迟趋势折线图计算（无第三方图表依赖，离线轻量）
const validLatencyPoints = computed<Array<LatencyPointDto & { latency: number }>>(() =>
  (detail.value?.latencySeries ?? [])
    .filter((p): p is LatencyPointDto & { latencyMs: number } => p.latencyMs !== null)
    .map((p) => ({ ...p, latency: p.latencyMs })),
);

const chartMetrics = computed(() => {
  const pts = validLatencyPoints.value;
  if (pts.length < 2) return null;
  const W = 560;
  const H = 112;
  const padX = 8;
  const padY = 12;
  const values = pts.map((p) => p.latency);
  const maxVal = Math.max(20, ...values);
  const minVal = Math.min(...values);
  const range = Math.max(1, maxVal - minVal);
  const coords = pts.map((p, idx) => {
    const x = padX + (idx / (pts.length - 1)) * (W - padX * 2);
    const y = H - padY - ((p.latency - minVal) / range) * (H - padY * 2);
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), pt: p };
  });
  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x},${c.y}`).join(' ');
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x},${H - padY} L${coords[0]!.x},${H - padY} Z`;
  const avg = Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  return { W, H, coords, linePath, areaPath, maxVal, minVal, avg };
});

const hoveredChartCoord = computed(() => {
  if (hoveredPointIdx.value === null || !chartMetrics.value) return null;
  return chartMetrics.value.coords[hoveredPointIdx.value] ?? null;
});

function onChartPointerMove(ev: MouseEvent) {
  if (!chartMetrics.value) return;
  const svg = ev.currentTarget as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
  const idx = Math.round(ratio * (chartMetrics.value.coords.length - 1));
  hoveredPointIdx.value = idx;
}

defineExpose({ reload: () => loadHealth(true) });
</script>

<template>
  <section class="sheet block health-detail-panel">
    <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 12px">
      <h2>健康趋势与故障记录</h2>
      <HuiBadge :tone="phaseLabel.tone" size="sm" lamp :pulse="detail?.summary?.phase === 'down'">
        {{ phaseLabel.text }}
      </HuiBadge>
      <div class="push" />
      <SlidingTabs
        :model-value="windowKey"
        :items="windowTabs"
        @update:model-value="windowKey = $event as '24h' | '7d' | '30d'"
      />
      <button type="button" class="btn sm" :disabled="probing" @click="probeNow">
        <Icon name="Radio" :size="13" />{{ probing ? '探测中…' : '立即检测' }}
      </button>
      <button
        type="button"
        class="text-btn"
        @click="router.push({ name: 'health' })"
      >
        故障中心<Icon name="ChevronRight" :size="14" />
      </button>
    </div>

    <!-- 计划维护中提示 -->
    <div v-if="detail?.activeMaintenances.length" class="health-maint-banner">
      <Icon name="Wrench" :size="15" />
      <div style="flex: 1; min-width: 0">
        <b>计划维护中：{{ detail.activeMaintenances[0]!.title }}</b>
        <small>
          结束时间 {{ formatDate(detail.activeMaintenances[0]!.endAt, true) }}
          <template v-if="detail.activeMaintenances[0]!.pauseNotifications"> · 告警通知已暂停</template>
        </small>
      </div>
      <button type="button" class="btn sm" @click="router.push({ name: 'health', query: { tab: 'maintenance' } })">
        查看维护窗口
      </button>
    </div>

    <!-- 进行中故障条幅 -->
    <div v-if="detail?.activeIncident" class="health-incident-callout">
      <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 6px">
        <HuiBadge :tone="detail.activeIncident.status === 'acknowledged' ? 'warn' : 'error'" size="sm" lamp pulse>
          {{ detail.activeIncident.status === 'acknowledged' ? '处理中' : '故障告警中' }}
        </HuiBadge>
        <strong style="font-size: 13px">
          持续 {{ formatDuration(detail.activeIncident.durationMs) }} · 累计失败 {{ detail.activeIncident.failureCount }} 次
        </strong>
        <span v-if="detail.activeIncident.claimedByName" style="font-size: 12px; color: var(--hui-secondary)">
          认领人：{{ detail.activeIncident.claimedByName }}
        </span>
        <div class="push" />
        <button
          v-if="!detail.activeIncident.claimedByUserId"
          type="button"
          class="btn sm primary"
          :disabled="claiming"
          @click="quickClaimIncident"
        >
          {{ claiming ? '认领中…' : '认领故障' }}
        </button>
        <button
          type="button"
          class="btn sm"
          @click="router.push({ name: 'health', query: { incident: detail.activeIncident.id } })"
        >
          处理记录
        </button>
      </div>
      <p class="health-incident-err">
        异常开始：{{ formatDate(detail.activeIncident.startedAt, true) }} ｜ 最近错误：{{ detail.activeIncident.lastError || detail.activeIncident.triggerState }}
      </p>
    </div>

    <div v-if="loading && !detail" class="empty" style="min-height: 110px">
      <span>正在加载健康趋势数据…</span>
    </div>

    <template v-else-if="detail">
      <!-- 4 格核心 SLA 指标条 -->
      <div class="health-kpi-row">
        <div class="health-kpi-cell">
          <small>24 小时可用率</small>
          <b :class="{ 'is-down': (detail.summary?.uptime24h ?? 100) < 95 }">
            {{ detail.summary?.uptime24h !== null && detail.summary?.uptime24h !== undefined ? `${detail.summary.uptime24h.toFixed(2)}%` : '—' }}
          </b>
        </div>
        <div class="health-kpi-cell">
          <small>7 天 / 30 天可用率</small>
          <b>
            {{ detail.summary?.uptime7d !== null && detail.summary?.uptime7d !== undefined ? `${detail.summary.uptime7d.toFixed(2)}%` : '—' }}
            <span style="color: var(--hui-tertiary); font-weight: 400"> / </span>
            {{ detail.summary?.uptime30d !== null && detail.summary?.uptime30d !== undefined ? `${detail.summary.uptime30d.toFixed(2)}%` : '—' }}
          </b>
        </div>
        <div class="health-kpi-cell">
          <small>24 小时平均响应</small>
          <b>{{ detail.summary?.avgLatency24hMs !== null && detail.summary?.avgLatency24hMs !== undefined ? `${detail.summary.avgLatency24hMs} ms` : '—' }}</b>
        </div>
        <div class="health-kpi-cell">
          <small>HTTPS 证书 / 连续失败</small>
          <b v-if="detail.summary?.certDaysRemaining !== null && detail.summary?.certDaysRemaining !== undefined">
            <span :class="{ 'is-warn': detail.summary.certDaysRemaining <= 14, 'is-down': detail.summary.certDaysRemaining < 0 }">
              {{ detail.summary.certDaysRemaining < 0 ? '已过期' : `剩余 ${detail.summary.certDaysRemaining} 天` }}
            </span>
          </b>
          <b v-else>
            {{ detail.summary ? `连续失败 ${detail.summary.consecutiveFailures}/${detail.summary.failureThreshold}` : '—' }}
          </b>
        </div>
      </div>

      <!-- 30 格 Uptime Kuma 风格心跳条 -->
      <div class="health-detail-hb">
        <div class="row" style="margin-bottom: 6px; font-size: 12px; color: var(--hui-secondary)">
          <span>{{ entryLabel || '当前主入口' }} · {{ windowKey === '24h' ? '近 24 小时' : windowKey === '7d' ? '近 7 天' : '近 30 天' }}心跳</span>
          <div class="push" />
          <span v-if="hoveredSlot" class="health-detail-readout">{{ slotDescription(hoveredSlot) }}</span>
          <span v-else-if="detail.summary?.lastCheckedAt">
            最近探测 {{ formatDate(detail.summary.lastCheckedAt, true) }}
          </span>
        </div>
        <div class="health-detail-bars">
          <span
            v-for="(slot, idx) in detail.heartbeatSlots"
            :key="idx"
            class="hb-bar lg"
            :class="`is-${slot.status}`"
            :title="slotDescription(slot)"
            @mouseenter="hoveredSlot = slot"
            @mouseleave="hoveredSlot = null"
          />
        </div>
        <div class="health-detail-axis">
          <span>{{ windowKey === '24h' ? '24 小时前' : windowKey === '7d' ? '7 天前' : '30 天前' }}</span>
          <span>现在</span>
        </div>
      </div>

      <!-- 响应延迟折线趋势图 -->
      <div v-if="chartMetrics" class="health-latency-box">
        <div class="row" style="margin-bottom: 6px; font-size: 12px; color: var(--hui-secondary)">
          <span>响应时间趋势</span>
          <div class="push" />
          <span v-if="hoveredChartCoord" class="health-detail-readout">
            {{ formatDate(hoveredChartCoord.pt.checkedAt, true) }} · <strong>{{ hoveredChartCoord.pt.latency }} ms</strong>
          </span>
          <span v-else>
            最低 {{ chartMetrics.minVal }}ms · 平均 {{ chartMetrics.avg }}ms · 峰值 {{ chartMetrics.maxVal }}ms
          </span>
        </div>
        <svg
          class="health-latency-svg"
          :viewBox="`0 0 ${chartMetrics.W} ${chartMetrics.H}`"
          preserveAspectRatio="none"
          @mousemove="onChartPointerMove"
          @mouseleave="hoveredPointIdx = null"
        >
          <defs>
            <linearGradient id="sr-latency-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--hui-accent)" stop-opacity="0.22" />
              <stop offset="100%" stop-color="var(--hui-accent)" stop-opacity="0.01" />
            </linearGradient>
          </defs>
          <line x1="8" :y1="chartMetrics.H / 2" :x2="chartMetrics.W - 8" :y2="chartMetrics.H / 2" class="chart-grid" />
          <path :d="chartMetrics.areaPath" fill="url(#sr-latency-fill)" />
          <path :d="chartMetrics.linePath" fill="none" class="chart-line" />
          <template v-if="hoveredChartCoord">
            <line
              :x1="hoveredChartCoord.x"
              y1="8"
              :x2="hoveredChartCoord.x"
              :y2="chartMetrics.H - 8"
              class="chart-crosshair"
            />
            <circle :cx="hoveredChartCoord.x" :cy="hoveredChartCoord.y" r="3.8" class="chart-dot" />
          </template>
        </svg>
      </div>
      <div v-else class="health-empty-chart">
        <Icon name="Activity" :size="15" />
        <span>开启自动检测或连续检测 2 次后，将在此绘制响应时间趋势与可用率心跳条。</span>
      </div>

      <!-- 最近故障历史 -->
      <div v-if="detail.recentIncidents.length" class="health-history-list">
        <div class="row" style="margin-bottom: 6px">
          <small style="font-weight: 600; color: var(--hui-secondary)">近期故障历史</small>
          <div class="push" />
          <small>{{ detail.recentIncidents.length }} 条</small>
        </div>
        <button
          v-for="inc in detail.recentIncidents.slice(0, 5)"
          :key="inc.id"
          type="button"
          class="health-history-row"
          @click="router.push({ name: 'health', query: { incident: inc.id } })"
        >
          <HuiBadge
            :tone="inc.status === 'resolved' ? 'success' : inc.status === 'acknowledged' ? 'warn' : 'error'"
            size="sm"
          >
            {{ inc.status === 'resolved' ? '已恢复' : inc.status === 'acknowledged' ? '处理中' : '告警中' }}
          </HuiBadge>
          <span class="health-history-msg">{{ inc.lastError || inc.triggerState }}</span>
          <small>{{ formatDate(inc.startedAt, true) }} · 持续 {{ formatDuration(inc.durationMs) }}</small>
          <Icon name="ChevronRight" :size="13" style="color: var(--hui-tertiary)" />
        </button>
      </div>
    </template>
  </section>
</template>
