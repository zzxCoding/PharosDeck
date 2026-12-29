<script setup lang="ts">
import type { EntryDto, EntryStatus } from '@service-router/contracts';
import { computed } from 'vue';
import type { CheckState } from '../utils/entry-checks';
import HuiBadge from './HuiBadge.vue';

const props = defineProps<{
  entry: EntryDto;
  state: CheckState;
  status?: EntryStatus;
  busy: boolean;
}>();
defineEmits<{ check: [] }>();

const labels = {
  idle: ['未检测', 'muted', '从平台服务器检测此入口'],
  checking: ['检测中', 'accent', '正在检测当前入口'],
  reachable: ['可达', 'success', '入口响应正常'],
  redirect: ['跳转', 'info', '入口可达，未跟随重定向'],
  auth: ['受限', 'info', '入口可达，需要认证或无权访问'],
  http_error: ['异常', 'error', '入口返回错误状态'],
  unsupported: ['不支持', 'warn', '入口不支持 HEAD/GET 检测'],
  timeout: ['超时', 'warn', '5 秒内未收到响应'],
  unreachable: ['无法连接', 'error', '平台无法解析地址或建立连接'],
  tls_error: ['TLS 异常', 'error', '请检查证书和平台信任配置'],
  blocked: ['策略限制', 'muted', '不在当前入口探测白名单内，或属于禁止探测的高危/元数据地址'],
  example: ['示例地址', 'muted', '演示域名已跳过，未发送网络请求'],
  failed: ['检测失败', 'warn', '平台检测请求失败，请稍后重试'],
} as const;

const label = computed(() => labels[props.state]);
const hint = computed(() => {
  const info = props.status;
  return [
    props.entry.serviceName + ' · ' + props.entry.envName,
    label.value[2],
    info?.httpStatus ? 'HTTP ' + info.httpStatus : '',
    info && info.latencyMs !== null ? info.latencyMs + ' ms' : '',
    info ? new Date(info.checkedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '',
    props.busy ? '' : '点击检测',
  ].filter(Boolean).join(' · ');
});
</script>

<template>
  <button type="button" class="entry-check" :disabled="busy" :title="hint"
    :aria-label="label[0] + ' · ' + hint" @click.stop="$emit('check')">
    <HuiBadge size="sm" :tone="label[1]" lamp :pulse="state === 'checking'">
      {{ label[0] }}<template v-if="status?.httpStatus && state !== 'reachable'"> {{ status.httpStatus }}</template>
      <template v-else-if="state === 'reachable'"> {{ status?.latencyMs }}ms</template>
    </HuiBadge>
  </button>
</template>

<style scoped>
.entry-check {
  display: inline-flex;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: none;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.entry-check:is(:hover, :focus-visible):enabled :deep(.hui-badge) {
  border-color: color-mix(in srgb, var(--hui-tone) 60%, transparent);
  background: color-mix(in srgb, var(--hui-tone) 14%, var(--card-face));
}
.entry-check:is(:hover, :focus-visible):enabled :deep(.hui-lamp i) {
  animation: check-hint 580ms var(--hui-ease-flow);
}
@keyframes check-hint {
  from { box-shadow: 0 0 0 0 currentColor; }
  to { box-shadow: 0 0 0 5px transparent; }
}
.entry-check:disabled { cursor: progress; opacity: 1; }
.sop-card-top .entry-check { margin-left: auto; }
</style>
