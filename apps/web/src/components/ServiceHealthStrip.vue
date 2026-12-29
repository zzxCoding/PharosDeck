<script setup lang="ts">
import type { EntryHealthCardDto, HeartbeatSlotDto } from '@service-router/contracts';
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import Icon from './Icon.vue';

const props = defineProps<{
  health: EntryHealthCardDto;
}>();

const router = useRouter();
const hoveredSlot = ref<HeartbeatSlotDto | null>(null);

function formatRelative(ts: number | null): string {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  return `${d} 天前`;
}

function formatTimeHm(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function slotTooltip(slot: HeartbeatSlotDto): string {
  const range = `${formatTimeHm(slot.startAt)}–${formatTimeHm(slot.endAt)}`;
  if (slot.totalChecks === 0) return `${range} · 暂无检测记录`;
  if (slot.status === 'maintenance') return `${range} · 计划维护中（${slot.totalChecks} 次巡检）`;
  const parts = [
    range,
    slot.uptimePct !== null ? `可用率 ${slot.uptimePct.toFixed(2)}%` : '',
    slot.avgLatencyMs !== null ? `平均 ${slot.avgLatencyMs}ms` : '',
    slot.failedChecks > 0 ? `异常 ${slot.failedChecks}/${slot.totalChecks}` : `${slot.totalChecks} 次正常`,
  ].filter(Boolean);
  return parts.join(' · ');
}

const uptimeClass = computed(() => {
  const v = props.health.uptime24h;
  if (v === null) return '';
  if (v < 95) return 'is-down';
  if (v < 99.5) return 'is-warn';
  return 'is-up';
});

const certAlert = computed(() => {
  const d = props.health.certDaysRemaining;
  if (d === null || d > 14) return null;
  return d < 0 ? '证书已过期' : `证书 ${d} 天到期`;
});

function openIncident() {
  if (!props.health.activeIncidentId) return;
  void router.push({ name: 'health', query: { incident: props.health.activeIncidentId } });
}
</script>

<template>
  <div class="health-strip" @click.stop>
    <div class="health-strip-bars" role="img" aria-label="近 24 小时服务心跳趋势">
      <span
        v-for="(slot, idx) in health.heartbeat24h"
        :key="idx"
        class="hb-bar"
        :class="`is-${slot.status}`"
        :title="slotTooltip(slot)"
        @mouseenter="hoveredSlot = slot"
        @mouseleave="hoveredSlot = null"
      />
    </div>

    <div class="health-strip-meta">
      <template v-if="hoveredSlot">
        <span class="health-strip-hover">{{ slotTooltip(hoveredSlot) }}</span>
      </template>
      <template v-else>
        <span v-if="health.uptime24h !== null" class="health-strip-stat" :class="uptimeClass">
          可用率 <b>{{ health.uptime24h.toFixed(2) }}%</b>
        </span>
        <span v-if="health.avgLatency24hMs !== null" class="health-strip-stat">
          均响 <b>{{ health.avgLatency24hMs }}ms</b>
        </span>

        <span class="health-strip-spacer" />

        <span
          v-if="health.phase === 'maintenance'"
          class="health-strip-pill is-maint"
          :title="health.activeMaintenanceTitle || '计划维护中，告警通知已暂停'"
        >
          <Icon name="Wrench" :size="10" />维护中
        </span>
        <button
          v-else-if="health.activeIncidentId"
          type="button"
          class="health-strip-pill is-down"
          title="查看进行中的故障记录"
          @click="openIncident"
        >
          故障中 · 连续 {{ health.consecutiveFailures }} 次
        </button>
        <span
          v-else-if="health.phase === 'degraded' && health.consecutiveFailures > 0"
          class="health-strip-pill is-warn"
          :title="`已连续失败 ${health.consecutiveFailures} 次，达到 ${health.failureThreshold} 次将触发告警`"
        >
          复测中 {{ health.consecutiveFailures }}/{{ health.failureThreshold }}
        </span>
        <span
          v-else-if="certAlert"
          class="health-strip-pill is-warn"
          title="HTTPS 证书即将到期，请及时续期"
        >
          <Icon name="ShieldAlert" :size="10" />{{ certAlert }}
        </span>
        <span v-else-if="health.lastAbnormalAt" class="health-strip-last-err">
          最近异常 {{ formatRelative(health.lastAbnormalAt) }}
        </span>
      </template>
    </div>
  </div>
</template>
