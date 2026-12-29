<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { DEFAULT_MONITOR_POLICY, MonitorPolicySchema, type MonitorSnapshot, type MonitorPolicy } from '@service-router/contracts';
import { activeTeam, canEditDirectory, formatDate, showToast } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import HuiSwitch from './HuiSwitch.vue';
import Icon from './Icon.vue';

const props = defineProps<{
  snapshot?: MonitorSnapshot;
  syncError: boolean;
  sync: (policy?: MonitorPolicy) => Promise<void>;
}>();

const router = useRouter();
const open = ref(false);
const panel = ref<HTMLElement | null>(null);
const draft = ref<MonitorPolicy>({ ...DEFAULT_MONITOR_POLICY });
const error = ref('');
const saving = ref(false);
const policy = computed(() => props.snapshot?.policy);
const valid = computed(() => MonitorPolicySchema.safeParse(draft.value).success);
const changed = computed(() => policy.value?.enabled !== draft.value.enabled ||
  policy.value.intervalMinutes !== draft.value.intervalMinutes);

function close() {
  if (!saving.value) open.value = false;
}

useDialogLayer(open, panel, close, { initialFocusSelector: '[role=switch]:not([disabled])' });

async function edit() {
  if (!policy.value || props.syncError) await props.sync();
  if (!policy.value || props.syncError) {
    showToast('无法获取检测设置，请刷新重试');
    return;
  }
  draft.value = { ...policy.value };
  error.value = '';
  open.value = true;
}

async function save() {
  if (!canEditDirectory.value || !valid.value || !changed.value || saving.value) return;
  saving.value = true;
  try {
    const payload: MonitorPolicy = {
      ...DEFAULT_MONITOR_POLICY,
      ...(policy.value ?? {}),
      enabled: draft.value.enabled,
      intervalMinutes: draft.value.intervalMinutes,
      webhookSecret: undefined,
      clearWebhookSecret: undefined,
      hasWebhookSecret: undefined,
    };
    await props.sync(payload);
    open.value = false;
    showToast(draft.value.enabled ? '已保存，正在检测各环境默认入口' : '已关闭团队自动检测');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败，请重试';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <button type="button" class="monitor-trigger" :class="{ on: policy?.enabled, warn: syncError || snapshot?.failedCount }"
    aria-haspopup="dialog" :aria-expanded="open" title="查看团队自动检测设置" @click="edit">
    <Icon :name="syncError || snapshot?.failedCount ? 'CircleAlert' : 'Clock3'" :size="14" />
    {{ syncError ? '同步失败' : snapshot?.running ? '自动检测中' : policy?.enabled ? '每 ' + policy.intervalMinutes + ' 分钟' : '自动检测' }}
    <Icon name="ChevronDown" :size="12" />
  </button>
  <Teleport to="body">
    <Transition name="hui-modal">
      <div v-if="open" class="modal-backdrop" @click.self="close">
        <div ref="panel" class="modal-card" role="dialog" aria-modal="true" aria-label="自动检测设置">
          <div class="modal-title">
            <h2>自动检测设置</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" :disabled="saving" @click="close">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <form class="modal-body" @submit.prevent="save">
            <div class="row">
              <strong>{{ activeTeam?.name }}</strong>
              <div class="push" />
              <HuiSwitch v-model="draft.enabled" :disabled="!canEditDirectory || saving"
                :label="draft.enabled ? '已开启' : '已关闭'" aria-label="开启自动检测" />
            </div>
            <p class="monitor-description">开启后立即检测团队各服务在每个环境的默认入口。关闭浏览器后仍会按时检测。平台仅检查连通性，不发送凭据。</p>
            <label class="form-group">
              <span>检测间隔（分钟）</span>
              <input v-model.number="draft.intervalMinutes" type="number" min="1" max="1440" required step="1"
                class="form-input" :disabled="!canEditDirectory || saving" />
            </label>
            <div v-if="canEditDirectory" class="row monitor-times">
              <button v-for="n in [1, 5, 15, 30, 60]" :key="n" class="filter-pill" type="button"
                :aria-pressed="draft.intervalMinutes === n"
                :class="{ 'is-active': draft.intervalMinutes === n }" :disabled="saving"
                @click="draft.intervalMinutes = n">{{ n === 60 ? '1 小时' : n + ' 分钟' }}</button>
            </div>
            <small v-else>请联系目录维护者或授权负责人修改设置。</small>
            <p v-if="!valid" class="form-error" role="alert">请输入 1 到 1440 的整数。</p>
            <div v-if="snapshot && policy?.enabled" class="monitor-schedule">
              <div>上次完成 <b>{{ snapshot.lastRunAt ? formatDate(snapshot.lastRunAt, true) : '等待首次完成' }}</b></div>
              <div>下次检测 <b>{{ snapshot.running ? '检测中' : snapshot.nextRunAt ? formatDate(snapshot.nextRunAt, true) : '等待调度' }}</b></div>
              <p v-if="snapshot.failedCount" class="form-error">本轮有 {{ snapshot.failedCount }} 项检测未完成，请稍后重测。</p>
            </div>
            <p v-if="error" class="form-error" role="alert">{{ error }}</p>
            <div style="margin-top: 12px">
              <button
                type="button"
                class="text-btn"
                style="font-size: 12.5px"
                @click="
                  open = false;
                  router.push({ name: 'health', query: { tab: 'rules' } });
                "
              >
                <Icon name="SlidersHorizontal" :size="13" />
                配置连续失败告警阈值、证书提醒与内网 Webhook →
              </button>
            </div>
            <div class="form-footer">
              <button type="button" class="btn" :disabled="saving" @click="close">{{ canEditDirectory ? '取消' : '关闭设置' }}</button>
              <button v-if="canEditDirectory" type="submit" class="btn primary"
                :disabled="!valid || saving || !changed">{{ saving ? '保存中…' : '保存设置' }}</button>
            </div>
          </form>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.monitor-trigger {
  height: 26px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--hui-muted);
  background: var(--hui-soft);
  white-space: nowrap;
}
.monitor-trigger.on, .monitor-trigger:hover { background: var(--hui-accent-soft); color: var(--hui-accent); }
.monitor-trigger.warn { color: var(--hui-warn); }
.monitor-description { color: var(--hui-secondary); margin: 10px 0 18px; font-size: 13px; line-height: 1.7; }
.monitor-times { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
.monitor-times .filter-pill { padding: 0; white-space: nowrap; }
@media (max-width: 460px) {
  .monitor-times { gap: 4px; }
  .monitor-times .filter-pill { font-size: 11.5px; height: 32px; }
}
@media (max-width: 350px) {
  .monitor-times { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
.monitor-schedule { margin-top: 18px; padding: 12px 14px; background: var(--hui-soft); border-radius: 10px; }
.monitor-schedule div { display: flex; justify-content: space-between; font-size: 12px; line-height: 2; color: var(--hui-secondary); }
.monitor-schedule b { font-weight: 500; font-variant-numeric: tabular-nums; }
</style>
