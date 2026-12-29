<script setup lang="ts">
import type {
  BatchOpenQuickLinksResponse,
  OpenQuickLinkResponse,
  OpenWorkspaceQuickLinksResponse,
  ServiceQuickLinkDto,
} from '@service-router/contracts';
import { computed, reactive, ref } from 'vue';
import { apiRequest } from '../api/client';
import { appStore, showToast } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import { openExternalSafely, openExternalViaAnchor } from '../utils/safe-open';
import Icon from './Icon.vue';

const props = withDefaults(
  defineProps<{
    quickLinks: ServiceQuickLinkDto[];
    compact?: boolean;
    workspaceId?: string;
    showServicePrefix?: boolean;
  }>(),
  {
    compact: false,
    workspaceId: '',
    showServicePrefix: false,
  },
);

const paramValues = reactive<Record<string, string>>({});
const busyId = ref('');
const batchBusy = ref(false);

// 弹窗拦截或遗留 HTTP 明文确认弹层
const openReport = ref<{
  title: string;
  openedCount: number;
  skippedCount: number;
  envMismatchSkippedCount: number;
  popupBlocked: OpenQuickLinkResponse[];
  legacyItems: OpenQuickLinkResponse[];
} | null>(null);
const reportModalRef = ref<HTMLElement | null>(null);
const reportOpen = computed(() => Boolean(openReport.value));

useDialogLayer(reportOpen, reportModalRef, () => {
  openReport.value = null;
});

const activeQuickLinks = computed(() => props.quickLinks.filter((ql) => !ql.envMismatch));
const mismatchedQuickLinks = computed(() => props.quickLinks.filter((ql) => Boolean(ql.envMismatch)));

// 汇总全部可用模板去重后的参数列表（保留出现顺序）
const uniqueParams = computed(() => {
  const seen = new Map<string, { name: string; label: string; placeholder: string }>();
  for (const ql of activeQuickLinks.value) {
    for (const p of ql.params) {
      if (!seen.has(p.name)) {
        seen.set(p.name, { name: p.name, label: p.label, placeholder: p.placeholder });
      }
    }
  }
  return Array.from(seen.values());
});

// 当前已填满全部必需参数的可用模板集合
const readyQuickLinks = computed(() =>
  activeQuickLinks.value.filter((ql) =>
    ql.params.every((p) => (paramValues[p.name] ?? '').trim().length > 0),
  ),
);

function linkReady(ql: ServiceQuickLinkDto): boolean {
  return ql.params.every((p) => (paramValues[p.name] ?? '').trim().length > 0);
}

function buildTrimmedParams(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of uniqueParams.value) {
    const val = (paramValues[p.name] ?? '').trim();
    if (val) out[p.name] = val;
  }
  return out;
}

function dispatchOpenItems(
  title: string,
  items: OpenQuickLinkResponse[],
  skippedCount = 0,
  envMismatchSkippedCount = 0,
) {
  let openedCount = 0;
  const popupBlocked: OpenQuickLinkResponse[] = [];
  const legacyItems: OpenQuickLinkResponse[] = [];

  for (const item of items) {
    if (item.isLegacyHttp) {
      legacyItems.push(item);
      continue;
    }
    if (openExternalSafely(item.url)) openedCount++;
    else popupBlocked.push(item);
  }

  if (!popupBlocked.length && !legacyItems.length) {
    const mismatchNote =
      envMismatchSkippedCount > 0 ? `（已跳过 ${envMismatchSkippedCount} 个环境已变更模板）` : '';
    showToast(
      openedCount === 1
        ? `已打开「${items[0]!.label}」${mismatchNote}`
        : `已一键联查并打开 ${openedCount} 个入口${mismatchNote}`,
    );
  } else {
    openReport.value = {
      title,
      openedCount,
      skippedCount,
      envMismatchSkippedCount,
      popupBlocked,
      legacyItems,
    };
  }
}

async function openSingle(ql: ServiceQuickLinkDto) {
  const tid = appStore.activeTeamId;
  if (!tid || busyId.value) return;
  if (ql.envMismatch) {
    showToast('该联查模板所属环境已变更，与工作空间绑定环境不一致，已禁止直接打开，请重新配置');
    return;
  }
  const missing = ql.params.find((p) => !(paramValues[p.name] ?? '').trim());
  if (missing) {
    showToast(`请先输入「${missing.label}」`);
    return;
  }
  busyId.value = ql.id;
  try {
    // 单个模板也必须经过工作空间实时校验，不能仅依赖页面加载时的环境标记。
    if (props.workspaceId) {
      const res = await apiRequest<OpenWorkspaceQuickLinksResponse>(
        `/api/teams/${tid}/workspaces/${props.workspaceId}/open-quick-links`,
        { method: 'POST', body: { params: buildTrimmedParams(), quickLinkIds: [ql.id] } },
      );
      if (!res.items.length) {
        showToast(res.envMismatchSkippedCount ? '模板环境已变更，请刷新工作空间并重新配置' : '模板已不可用，请刷新工作空间');
        return;
      }
      dispatchOpenItems(ql.label, res.items, res.skippedCount, res.envMismatchSkippedCount);
      return;
    }
    const res = await apiRequest<OpenQuickLinkResponse>(
      `/api/teams/${tid}/quick-links/${ql.id}/open`,
      {
        method: 'POST',
        body: { params: buildTrimmedParams() },
      },
    );
    dispatchOpenItems(ql.label, [res], 0, 0);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开快捷入口失败');
  } finally {
    if (busyId.value === ql.id) busyId.value = '';
  }
}

async function openAllReady() {
  const tid = appStore.activeTeamId;
  if (!tid || batchBusy.value) return;
  const targets = readyQuickLinks.value;
  if (!targets.length) {
    const first = uniqueParams.value[0];
    showToast(first ? `请先输入「${first.label}」` : '请先输入查询参数');
    return;
  }
  if (targets.length === 1) {
    await openSingle(targets[0]!);
    return;
  }

  batchBusy.value = true;
  try {
    if (props.workspaceId) {
      const res = await apiRequest<OpenWorkspaceQuickLinksResponse>(
        `/api/teams/${tid}/workspaces/${props.workspaceId}/open-quick-links`,
        {
          method: 'POST',
          body: {
            params: buildTrimmedParams(),
            quickLinkIds: targets.map((t) => t.id),
          },
        },
      );
      if (!res.items.length) {
        showToast(
          res.envMismatchSkippedCount > 0
            ? '关联模板所属环境已变更，与工作空间绑定环境不一致，已禁止直接打开，请重新配置'
            : '没有满足条件的可打开联查入口',
        );
        return;
      }
      dispatchOpenItems(
        `${res.workspaceName} · 跨系统联查`,
        res.items,
        res.skippedCount,
        res.envMismatchSkippedCount ?? 0,
      );
    } else {
      const res = await apiRequest<BatchOpenQuickLinksResponse>(
        `/api/teams/${tid}/quick-links/open-batch`,
        {
          method: 'POST',
          body: {
            quickLinkIds: targets.map((t) => t.id),
            params: buildTrimmedParams(),
          },
        },
      );
      if (!res.items.length) {
        showToast('没有满足条件的可打开联查入口');
        return;
      }
      dispatchOpenItems('跨系统快捷联查', res.items, res.skippedCount, 0);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '跨系统联查失败');
  } finally {
    batchBusy.value = false;
  }
}

function handleEnter(e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  if (e.metaKey || e.ctrlKey || readyQuickLinks.value.length > 1) {
    void openAllReady();
  } else if (readyQuickLinks.value[0]) {
    void openSingle(readyQuickLinks.value[0]);
  }
}

function openOneFromReport(
  item: OpenQuickLinkResponse,
  bucket: 'popupBlocked' | 'legacyItems',
) {
  openExternalViaAnchor(item.url);
  if (!openReport.value) return;
  openReport.value.openedCount += 1;
  openReport.value[bucket] = openReport.value[bucket].filter(
    (x) => x.quickLinkId !== item.quickLinkId,
  );
  if (!openReport.value.popupBlocked.length && !openReport.value.legacyItems.length) {
    openReport.value = null;
  }
}

function retryBlockedFromReport() {
  if (!openReport.value) return;
  const still: OpenQuickLinkResponse[] = [];
  for (const item of openReport.value.popupBlocked) {
    if (openExternalSafely(item.url)) openReport.value.openedCount += 1;
    else still.push(item);
  }
  openReport.value.popupBlocked = still;
  if (!still.length && !openReport.value.legacyItems.length) {
    showToast(`已打开「${openReport.value.title}」全部入口`);
    openReport.value = null;
  }
}
</script>

<template>
  <div v-if="quickLinks.length" class="ql-bar" :class="{ 'is-compact': compact }" @click.stop>
    <div v-if="!compact" class="ql-bar-head">
      <span class="ql-bar-title">
        <Icon name="Search" :size="13" />快捷查询
      </span>
      <small>自动参数编码 · 仅限已登记主机</small>
      <div class="push" />
      <button
        v-if="activeQuickLinks.length > 1"
        type="button"
        class="btn primary sm"
        :disabled="batchBusy || !readyQuickLinks.length"
        @click="openAllReady"
      >
        <Icon name="ExternalLink" :size="12" />
        {{
          batchBusy
            ? '联查中…'
            : readyQuickLinks.length > 1
              ? `一键联查 (${readyQuickLinks.length})`
              : '一键联查'
        }}
      </button>
    </div>

    <div
      v-if="activeQuickLinks.length && uniqueParams.length"
      class="ql-inputs"
      :class="{ 'is-multi': uniqueParams.length > 1 }"
    >
      <label
        v-for="p in compact ? uniqueParams.slice(0, 2) : uniqueParams"
        :key="p.name"
        class="ql-input-wrap"
      >
        <span class="ql-input-label">{{ p.label }}</span>
        <input
          v-model="paramValues[p.name]"
          class="ql-input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          :placeholder="p.placeholder || `输入${p.label}`"
          @keydown.enter="handleEnter"
        />
      </label>
    </div>

    <div class="ql-chips">
      <button
        v-for="ql in activeQuickLinks"
        :key="ql.id"
        type="button"
        class="ql-chip"
        :class="{ 'is-ready': linkReady(ql), 'is-prod': ql.isProduction }"
        :disabled="busyId === ql.id || batchBusy"
        :title="`${ql.urlTemplate}${ql.description ? ` · ${ql.description}` : ''}`"
        @click="openSingle(ql)"
      >
        <span>
          <template v-if="showServicePrefix && ql.serviceName">{{ ql.serviceName }} · </template>
          {{ ql.label }}
        </span>
        <span v-if="ql.isProduction" class="ql-prod-tag">生产</span>
        <Icon name="ArrowUpRight" :size="11" />
      </button>
      <button
        v-for="ql in mismatchedQuickLinks"
        :key="ql.id"
        type="button"
        class="ql-chip is-env-mismatch"
        disabled
        :title="`模板当前所属环境「${ql.envName ?? '未知'}」已与工作空间绑定环境不一致，已禁止直接打开，请编辑重新配置`"
      >
        <Icon name="TriangleAlert" :size="11" />
        <span>
          <template v-if="showServicePrefix && ql.serviceName">{{ ql.serviceName }} · </template>
          {{ ql.label }}
        </span>
        <span class="ql-mismatch-tag">环境已变更</span>
      </button>
      <button
        v-if="compact && readyQuickLinks.length > 1"
        type="button"
        class="ql-chip is-batch"
        :disabled="batchBusy"
        @click="openAllReady"
      >
        <Icon name="ExternalLink" :size="11" />
        联查 {{ readyQuickLinks.length }} 项
      </button>
    </div>

    <div v-if="mismatchedQuickLinks.length" class="ql-mismatch-note">
      <Icon name="TriangleAlert" :size="12" />
      <span>
        已禁用 {{ mismatchedQuickLinks.length }} 个环境已变更的联查模板，请编辑工作空间重新配置。
      </span>
    </div>

    <!-- 联查弹窗拦截 / 遗留 HTTP 确认弹窗 -->
    <Teleport to="body">
      <Transition name="hui-modal">
        <div v-if="openReport" class="modal-backdrop" @click.self="openReport = null">
          <div
            ref="reportModalRef"
            class="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="快捷联查结果"
          >
            <div class="modal-title">
              <h2>{{ openReport.title }}</h2>
              <button type="button" class="hui-icon-btn" aria-label="关闭" @click="openReport = null">
                <Icon name="X" :size="17" />
              </button>
            </div>
            <div class="modal-body" style="display: flex; flex-direction: column; gap: 12px">
              <div class="hint" style="margin: 0">
                <Icon name="ExternalLink" :size="15" />
                <span>
                  已成功打开 <strong>{{ openReport.openedCount }}</strong> 个入口
                  <template v-if="openReport.popupBlocked.length">
                    ，另有 <strong>{{ openReport.popupBlocked.length }}</strong> 个被浏览器拦截，放行本站弹窗后下次可一键全开。
                  </template>
                  <template v-if="openReport.envMismatchSkippedCount > 0">
                    （已拦截 {{ openReport.envMismatchSkippedCount }} 个环境已变更的联查模板）
                  </template>
                </span>
              </div>

              <div v-if="openReport.popupBlocked.length">
                <div class="row" style="margin-bottom: 6px">
                  <h3>待打开入口</h3>
                  <div class="push" />
                  <button type="button" class="btn primary sm" @click="retryBlockedFromReport">
                    重试剩余 {{ openReport.popupBlocked.length }} 个
                  </button>
                </div>
                <div class="ws-report-list">
                  <div
                    v-for="item in openReport.popupBlocked"
                    :key="item.quickLinkId"
                    class="ws-report-row"
                  >
                    <div style="flex: 1; min-width: 0">
                      <b>{{ item.serviceName ? `${item.serviceName} · ` : '' }}{{ item.label }}</b>
                      <small>{{ item.host }}</small>
                    </div>
                    <button
                      type="button"
                      class="btn sm"
                      @click="openOneFromReport(item, 'popupBlocked')"
                    >
                      打开 <Icon name="ArrowUpRight" :size="12" />
                    </button>
                  </div>
                </div>
              </div>

              <div v-if="openReport.legacyItems.length">
                <div class="alert" style="margin-bottom: 6px">
                  <Icon name="ShieldAlert" :size="16" />
                  <span>以下联查目标为遗留 HTTP 明文内网地址，请确认后单独打开：</span>
                </div>
                <div class="ws-report-list">
                  <div
                    v-for="item in openReport.legacyItems"
                    :key="item.quickLinkId"
                    class="ws-report-row"
                  >
                    <div style="flex: 1; min-width: 0">
                      <b>{{ item.serviceName ? `${item.serviceName} · ` : '' }}{{ item.label }}</b>
                      <small>{{ item.url }}</small>
                    </div>
                    <button
                      type="button"
                      class="btn sm"
                      @click="openOneFromReport(item, 'legacyItems')"
                    >
                      确认打开 <Icon name="ArrowUpRight" :size="12" />
                    </button>
                  </div>
                </div>
              </div>

              <div class="form-footer" style="margin-top: 2px">
                <button type="button" class="btn" @click="openReport = null">完成</button>
              </div>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>
