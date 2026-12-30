<script setup lang="ts">
import type { AuditEventDto } from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSelect from '../components/HuiSelect.vue';
import Icon from '../components/Icon.vue';
import { appStore, formatDate } from '../stores/session';

const events = ref<AuditEventDto[]>([]);
const total = ref(0);
const availableActions = ref<string[]>([]);
const scope = ref<'team' | 'self'>('self');
const actionFilter = ref('');
const resultFilter = ref('');
const page = ref(1);
const pageSize = ref(25);
const loading = ref(false);
let auditLoadSeq = 0;

async function loadAudit() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++auditLoadSeq;
  loading.value = true;
  try {
    const offset = (page.value - 1) * pageSize.value;
    const params = new URLSearchParams({
      limit: String(pageSize.value),
      offset: String(offset),
    });
    if (actionFilter.value) params.set('action', actionFilter.value);
    if (resultFilter.value) params.set('result', resultFilter.value);
    const res = await apiRequest<{
      events: AuditEventDto[];
      total: number;
      actions?: string[];
      scope: 'team' | 'self';
    }>(`/api/teams/${tid}/audit?${params.toString()}`);
    if (seq !== auditLoadSeq || appStore.activeTeamId !== tid) return;
    events.value = res.events;
    total.value = res.total ?? res.events.length;
    if (Array.isArray(res.actions)) {
      availableActions.value = res.actions;
    }
    scope.value = res.scope;
  } finally {
    if (seq === auditLoadSeq) loading.value = false;
  }
}

watch(
  () => appStore.activeTeamId,
  () => {
    actionFilter.value = '';
    resultFilter.value = '';
    page.value = 1;
    events.value = [];
    total.value = 0;
    availableActions.value = [];
  },
);

watch(
  () => [actionFilter.value, resultFilter.value],
  () => {
    page.value = 1;
  },
);

watch(
  () => [appStore.activeTeamId, actionFilter.value, resultFilter.value, page.value, pageSize.value],
  () => void loadAudit(),
  { immediate: true },
);

const actionOptions = computed(() => [
  { value: '', label: '全部动作' },
  ...availableActions.value.map((act) => ({ value: act, label: act })),
]);

const resultOptions = [
  { value: '', label: '全部结果' },
  { value: 'success', label: '成功' },
  { value: 'denied', label: '拒绝' },
  { value: 'error', label: '失败' },
];
</script>

<template>
  <div>
    <div class="pagebar">
      <div>
        <h1>操作审计</h1>
        <p>
          {{
            scope === 'team'
              ? '当前团队全部脱敏操作记录，包含请求编号；只记录平台实际观察到的行为，历史不可修改。'
              : '仅展示你本人发起的操作记录。团队审计员或授权负责人可查看全团队审计。'
          }}
        </p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <HuiSelect v-model="actionFilter" :options="actionOptions" highlight-filtered />
        <HuiSelect v-model="resultFilter" :options="resultOptions" highlight-filtered />
        <button type="button" class="btn" :disabled="loading" @click="loadAudit">
          <Icon name="RotateCw" :class="{ 'is-refreshing': loading }" :size="14" />刷新
        </button>
      </div>
    </div>

    <section class="sheet scroller">
      <div v-if="loading && !events.length" class="empty">加载审计记录中…</div>
      <div v-else-if="!events.length" class="empty">
        <Icon name="ScrollText" :size="30" />
        <b>暂无审计事件</b>
      </div>
      <table v-else>
        <thead>
          <tr>
            <th>时间</th>
            <th>操作人</th>
            <th>动作</th>
            <th>对象</th>
            <th>结果</th>
            <th>请求编号</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="ev in events" :key="ev.id">
            <td>{{ formatDate(ev.createdAt, true) }}</td>
            <td>
              <span class="person">
                <span class="avatar" :style="{ '--person': ev.actorColor }">
                  {{ ev.actorDisplayName[0] }}
                </span>
                {{ ev.actorDisplayName }}
              </span>
            </td>
            <td>{{ ev.action }}</td>
            <td>{{ ev.objectLabel || ev.objectId || '—' }}</td>
            <td>
              <HuiBadge
                :tone="
                  ev.result === 'success' ? 'success' : ev.result === 'denied' ? 'warn' : 'error'
                "
                size="sm"
              >
                {{ ev.result === 'success' ? '成功' : ev.result === 'denied' ? '拒绝' : '失败' }}
              </HuiBadge>
            </td>
            <td><small>{{ ev.requestId }}</small></td>
          </tr>
        </tbody>
      </table>
      <HuiPagination
        :page="page"
        :page-size="pageSize"
        :total="total"
        :page-size-options="[20, 25, 50, 100]"
        @update:page="page = $event"
        @update:page-size="pageSize = $event"
      />
    </section>
  </div>
</template>
