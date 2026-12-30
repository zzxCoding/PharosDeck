<script setup lang="ts">
import {
  isAbnormalStatus,
  type CommandIndexEntryDto,
  type CommandIndexResponse,
  type EntryStatus,
  type OpenEntryResponse,
  type OpenWorkspaceResponse,
  type ServiceQuickLinkDto,
  type WorkspaceChecklistItem,
  type WorkspaceDto,
  type WorkspaceEntryItemDto,
  type WorkspaceScope,
} from '@service-router/contracts';
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSelect from '../components/HuiSelect.vue';
import Icon from '../components/Icon.vue';
import MarkdownEditor from '../components/MarkdownEditor.vue';
import MarkdownViewer from '../components/MarkdownViewer.vue';
import QuickQueryBar from '../components/QuickQueryBar.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  appStore,
  canEditDirectory,
  consumeCommandAction,
  envBadgeTone,
  getTeamDirectoryState,
  requestConfirm,
  showToast,
} from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import { openExternalSafely, openExternalViaAnchor } from '../utils/safe-open';

const WORKSPACE_ICONS = [
  'LayoutDashboard',
  'Workflow',
  'Play',
  'Search',
  'ChartNoAxesCombined',
  'Terminal',
  'Server',
  'Database',
  'ShieldCheck',
  'Boxes',
  'Radio',
  'BookOpen',
];

const WORKSPACE_COLORS = [
  '#7b61ff',
  '#366be6',
  '#0ea5e9',
  '#187d70',
  '#d97706',
  '#e11d48',
];

interface StarterTemplate {
  key: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  preferredEnv: string;
  checklist: string[];
  matchTerms: string[];
}

const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    key: 'daily',
    name: '日常研发',
    description: '每天开工一键拉起代码仓库、研发文档、测试后台与监控面板。',
    icon: 'Workflow',
    color: '#366be6',
    preferredEnv: '测试',
    checklist: ['检查今日待处理评审与构建状态', '确认测试环境核心服务在线', '核对昨日遗留告警'],
    matchTerms: ['git', 'gitlab', '手册', '文档', '测试', '订单', 'jenkins'],
  },
  {
    key: 'release',
    name: '生产发布',
    description: '发版窗口常用组合：代码构建、发布看板、监控大盘与日志中心。',
    icon: 'Play',
    color: '#e11d48',
    preferredEnv: '生产',
    checklist: [
      '确认变更单与测试验收已通过',
      '确认备份/回滚预案及值班负责人就位',
      '发布后连续观察监控错误率与延迟 10 分钟',
    ],
    matchTerms: ['gitlab', 'jenkins', '发布', 'grafana', '监控', 'k8s', 'kubernetes'],
  },
  {
    key: 'incident',
    name: '交易问题排查',
    description: '故障定位组合：核心业务入口、监控告警、异常追踪与对账核查。',
    icon: 'Search',
    color: '#d97706',
    preferredEnv: '生产',
    checklist: [
      '确认故障开始时间与受影响环境',
      '查看核心监控指标与异常堆栈',
      '确认恢复后补全复盘与根因记录',
    ],
    matchTerms: ['订单', '支付', '对账', 'sentry', 'grafana', '日志', '监控'],
  },
];

const route = useRoute();
const router = useRouter();

const scopeFilter = ref<'all' | 'team' | 'personal'>('all');
const envFilter = ref('');
const searchQ = ref('');
const wsPage = ref(1);
const wsPageSize = ref(12);

const workspaces = ref<WorkspaceDto[]>([]);
const allEntries = ref<CommandIndexEntryDto[]>([]);
const allQuickLinks = ref<ServiceQuickLinkDto[]>([]);
const loading = ref(false);
const probingWorkspaceId = ref('');
const openingWorkspaceId = ref('');
let loadSeq = 0;

// 抽屉详情（执行视图：检查清单 + 操作步骤 + 顺序入口列表）
const activeWorkspace = ref<WorkspaceDto | null>(null);
const drawerRef = ref<HTMLElement | null>(null);
const drawerOpen = computed(() => Boolean(activeWorkspace.value));

// 本地检查清单勾选状态（按 userId + workspaceId 持久化，刷新不丢失）
const checkedVersion = ref(0);

// 弹窗拦截 / 遗留 HTTP 打开结果报告
const openReport = ref<{
  workspaceName: string;
  openedCount: number;
  skippedCount: number;
  envMismatchSkippedCount: number;
  popupBlocked: OpenWorkspaceResponse['entries'];
  legacyEntries: OpenWorkspaceResponse['entries'];
} | null>(null);
const openReportRef = ref<HTMLElement | null>(null);
const openReportOpen = computed(() => Boolean(openReport.value));

// 单个遗留 HTTP 入口打开确认
const legacySingleTarget = ref<OpenEntryResponse | null>(null);
const legacySingleRef = ref<HTMLElement | null>(null);
const legacySingleOpen = computed(() => Boolean(legacySingleTarget.value));

// 新建 / 编辑工作空间弹窗
const editorOpen = ref(false);
const editorModalRef = ref<HTMLElement | null>(null);
const editingWorkspaceId = ref<string | null>(null);
const editorSaving = ref(false);
const editorError = ref('');
const entryPickerQuery = ref('');
const entryPickerEnvId = ref('');
const newChecklistText = ref('');
const draggingEntryId = ref('');

const editorForm = ref<{
  scope: WorkspaceScope;
  name: string;
  description: string;
  icon: string;
  color: string;
  envId: string;
  runbookMd: string;
  checklist: WorkspaceChecklistItem[];
  entries: Array<{ entryId: string; note: string }>;
  quickLinkIds: string[];
}>({
  scope: 'personal',
  name: '',
  description: '',
  icon: 'LayoutDashboard',
  color: '#7b61ff',
  envId: '',
  runbookMd: '',
  checklist: [],
  entries: [],
  quickLinkIds: [],
});

useDialogLayer(drawerOpen, drawerRef, () => closeDrawer());
useDialogLayer(editorOpen, editorModalRef, () => {
  editorOpen.value = false;
});
useDialogLayer(openReportOpen, openReportRef, () => {
  openReport.value = null;
});
useDialogLayer(legacySingleOpen, legacySingleRef, () => {
  legacySingleTarget.value = null;
});

const scopeTabs = computed(() => [
  { value: 'all', label: '全部工作空间', count: workspaces.value.length },
  {
    value: 'team',
    label: '团队共享',
    count: workspaces.value.filter((w) => w.scope === 'team').length,
  },
  {
    value: 'personal',
    label: '个人工作空间',
    count: workspaces.value.filter((w) => w.scope === 'personal').length,
  },
]);

const envFilterOptions = computed(() => [
  { value: '', label: '全部环境' },
  { value: '__mixed__', label: '混合环境' },
  ...appStore.environments.map((e) => ({ value: e.id, label: `${e.name}环境` })),
]);

const entryById = computed(() => {
  const map = new Map<string, CommandIndexEntryDto>();
  for (const e of allEntries.value) map.set(e.id, e);
  return map;
});

const filteredWorkspaces = computed(() => {
  const q = searchQ.value.trim().toLowerCase();
  return workspaces.value.filter((w) => {
    if (scopeFilter.value !== 'all' && w.scope !== scopeFilter.value) return false;
    if (envFilter.value === '__mixed__' && w.envId !== null) return false;
    if (envFilter.value && envFilter.value !== '__mixed__' && w.envId !== envFilter.value) {
      return false;
    }
    if (!q) return true;
    const hay = [
      w.name,
      w.description,
      w.envName ?? '混合环境',
      w.ownerDisplayName,
      ...w.entries.map((item) => `${item.entry.serviceName} ${item.entry.label} ${item.entry.host}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
});

const pagedWorkspaces = computed(() => {
  const maxPage = Math.max(1, Math.ceil(filteredWorkspaces.value.length / wsPageSize.value));
  const safe = Math.min(wsPage.value, maxPage);
  const start = (safe - 1) * wsPageSize.value;
  return filteredWorkspaces.value.slice(start, start + wsPageSize.value);
});

watch(
  () => [appStore.activeTeamId, scopeFilter.value, envFilter.value, searchQ.value],
  () => {
    wsPage.value = 1;
  },
);

const generalEnvIds = computed(
  () => new Set(appStore.environments.filter((e) => e.isGeneral).map((e) => e.id)),
);

function isEntryCompatibleWithBoundEnv(entryEnvId: string, boundEnvId: string): boolean {
  if (!boundEnvId) return true;
  return entryEnvId === boundEnvId || generalEnvIds.value.has(entryEnvId);
}

function compatibleEntries(ws: WorkspaceDto): WorkspaceEntryItemDto[] {
  return ws.entries.filter((item) => !item.envMismatch);
}

function mixedWorkspaceProdEntryCount(ws: WorkspaceDto): number {
  if (ws.envId) return 0;
  return ws.entries.filter((item) => item.entry.isProduction).length;
}

function mixedWorkspaceProdQuickLinkCount(ws: WorkspaceDto): number {
  if (ws.envId) return 0;
  return (ws.quickLinks ?? []).filter((ql) => ql.isProduction).length;
}

function mixedWorkspaceProdWarningText(ws: WorkspaceDto): string {
  const entries = mixedWorkspaceProdEntryCount(ws);
  const quickLinks = mixedWorkspaceProdQuickLinkCount(ws);
  if (entries > 0 && quickLinks > 0) {
    return `含 ${entries} 个生产入口 · ${quickLinks} 个生产联查模板`;
  }
  if (entries > 0) return `含 ${entries} 个生产入口`;
  if (quickLinks > 0) return `含 ${quickLinks} 个生产联查模板`;
  return '';
}

const filteredPickerEntries = computed(() => {
  const q = entryPickerQuery.value.trim().toLowerCase();
  const boundEnvId = editorForm.value.envId;
  const envId = entryPickerEnvId.value;
  return allEntries.value.filter((e) => {
    // 绑定环境模式下仅展示目标环境及通用入口
    if (boundEnvId && !isEntryCompatibleWithBoundEnv(e.envId, boundEnvId)) return false;
    if (!boundEnvId && envId && e.envId !== envId) return false;
    if (!q) return true;
    return `${e.serviceName} ${e.label} ${e.envName} ${e.serviceGroup} ${e.host} ${e.serviceAliases.join(' ')}`
      .toLowerCase()
      .includes(q);
  });
});

const compatiblePickerQuickLinks = computed(() => {
  const boundEnvId = editorForm.value.envId;
  if (!boundEnvId) return allQuickLinks.value;
  const selected = new Set(editorForm.value.quickLinkIds);
  return allQuickLinks.value.filter(
    (ql) => selected.has(ql.id) || !ql.envId || isEntryCompatibleWithBoundEnv(ql.envId, boundEnvId),
  );
});

const selectedEntryIdSet = computed(() => new Set(editorForm.value.entries.map((x) => x.entryId)));

function checklistStorageKey(wsId: string): string {
  const uid = appStore.session.user?.id ?? 'anon';
  return `sr_ws_chk:${uid}:${wsId}`;
}

function getCheckedChecklistIds(wsId: string): Set<string> {
  void checkedVersion.value;
  try {
    const raw = window.localStorage.getItem(checklistStorageKey(wsId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x) => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function toggleChecklistItem(wsId: string, itemId: string) {
  const set = getCheckedChecklistIds(wsId);
  if (set.has(itemId)) set.delete(itemId);
  else set.add(itemId);
  try {
    window.localStorage.setItem(checklistStorageKey(wsId), JSON.stringify(Array.from(set)));
  } catch {
    // 忽略存储配额限制
  }
  checkedVersion.value++;
}

function resetChecklist(wsId: string) {
  try {
    window.localStorage.removeItem(checklistStorageKey(wsId));
  } catch {
    // ignore
  }
  checkedVersion.value++;
  showToast('已重置检查清单勾选进度');
}

function checklistDoneCount(ws: WorkspaceDto): number {
  if (!ws.checklist.length) return 0;
  const set = getCheckedChecklistIds(ws.id);
  return ws.checklist.filter((item) => set.has(item.id)).length;
}

function entryStatusTone(status: EntryStatus | null): 'ok' | 'err' | 'muted' {
  if (!status) return 'muted';
  if (isAbnormalStatus(status.state)) return 'err';
  if (status.state === 'reachable' || status.state === 'redirect' || status.state === 'auth') {
    return 'ok';
  }
  return 'muted';
}

function entryStatusLabel(status: EntryStatus | null): string {
  if (!status) return '未检测';
  if (isAbnormalStatus(status.state)) {
    if (status.state === 'timeout') return '超时';
    if (status.state === 'tls_error') return '证书异常';
    if (status.state === 'http_error') return `HTTP ${status.httpStatus ?? '错误'}`;
    return '无法连接';
  }
  if (status.state === 'reachable' || status.state === 'redirect' || status.state === 'auth') {
    return status.latencyMs !== null ? `正常 ${status.latencyMs}ms` : '正常';
  }
  return status.state === 'example' ? '示例地址' : '已跳过';
}

function workspaceHealthBadge(ws: WorkspaceDto): {
  tone: 'success' | 'error' | 'warn' | 'muted';
  text: string;
} {
  if (ws.health.total === 0) return { tone: 'muted', text: '暂无入口' };
  if (ws.health.abnormal > 0) return { tone: 'error', text: `${ws.health.abnormal} 个异常` };
  if (ws.health.healthy === ws.health.total) return { tone: 'success', text: '全部正常' };
  if (ws.health.healthy > 0) {
    return { tone: 'warn', text: `${ws.health.healthy}/${ws.health.total} 正常` };
  }
  return { tone: 'muted', text: '待检测' };
}

function syncDrawerFromQuery() {
  const id = typeof route.query.id === 'string' ? route.query.id.trim() : '';
  if (!id) return;
  const found = workspaces.value.find((w) => w.id === id);
  if (found) activeWorkspace.value = found;
}

async function loadData(silent = false) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++loadSeq;
  if (!silent) loading.value = true;
  try {
    const [wsRes, cmdRes, qlRes] = await Promise.all([
      apiRequest<{ workspaces: WorkspaceDto[] }>(`/api/teams/${tid}/workspaces`),
      apiRequest<CommandIndexResponse>(`/api/teams/${tid}/command-index`).catch(() => ({
        entries: [],
        credentials: [],
        workspaces: [],
        statuses: {},
        todo: { expiringCredentials: 0, pendingProposals: 0, openHandovers: 0, abnormalEntries: 0 },
      })),
      apiRequest<{ quickLinks: ServiceQuickLinkDto[] }>(`/api/teams/${tid}/quick-links`).catch(
        () => ({ quickLinks: [] }),
      ),
    ]);
    if (seq !== loadSeq || appStore.activeTeamId !== tid) return;
    workspaces.value = wsRes.workspaces;
    allEntries.value = cmdRes.entries;
    allQuickLinks.value = qlRes.quickLinks;

    if (activeWorkspace.value) {
      activeWorkspace.value =
        workspaces.value.find((w) => w.id === activeWorkspace.value!.id) ?? null;
    } else {
      syncDrawerFromQuery();
    }
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

watch(
  () => appStore.activeTeamId,
  () => {
    activeWorkspace.value = null;
    editorOpen.value = false;
    openReport.value = null;
    envFilter.value = '';
    searchQ.value = '';
    workspaces.value = [];
    allEntries.value = [];
    allQuickLinks.value = [];
    void loadData();
  },
  { immediate: true },
);

watch(
  () => route.query.id,
  () => {
    syncDrawerFromQuery();
  },
);

watch(
  () => appStore.pendingCommand?.seq,
  async () => {
    if (consumeCommandAction('create_workspace')) {
      await nextTick();
      openCreateModal();
    }
  },
  { immediate: true },
);

function openDrawer(ws: WorkspaceDto) {
  activeWorkspace.value = ws;
  if (route.query.id !== ws.id) {
    void router.replace({ query: { ...route.query, id: ws.id } });
  }
}

function closeDrawer() {
  activeWorkspace.value = null;
  if (route.query.id) {
    const next = { ...route.query };
    delete next.id;
    void router.replace({ query: next });
  }
}

async function probeWorkspaceHealth(ws: WorkspaceDto) {
  const tid = appStore.activeTeamId;
  const targets = compatibleEntries(ws).slice(0, 20);
  if (!tid || !targets.length || probingWorkspaceId.value === ws.id) return;
  probingWorkspaceId.value = ws.id;
  try {
    let cursor = 0;
    const workerCount = Math.min(4, targets.length);
    const dirState = getTeamDirectoryState(tid);
    const worker = async () => {
      while (cursor < targets.length) {
        const item = targets[cursor++]!;
        try {
          const st = await apiRequest<EntryStatus>(
            `/api/teams/${tid}/entries/${item.entryId}/status`,
            { method: 'POST' },
          );
          dirState.entryChecks[item.entryId] = {
            url: item.entry.url,
            status: st,
            expiresAt: st.checkedAt + 300_000,
          };
        } catch {
          // 单条探测异常不中断整组检测
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
    await loadData(true);
    const refreshed = workspaces.value.find((x) => x.id === ws.id);
    if (refreshed) {
      const badge = workspaceHealthBadge(refreshed);
      showToast(`「${refreshed.name}」检测完成：${badge.text}`);
    }
  } finally {
    if (probingWorkspaceId.value === ws.id) probingWorkspaceId.value = '';
  }
}

async function handleOpenWorkspace(ws: WorkspaceDto) {
  const tid = appStore.activeTeamId;
  if (!tid || openingWorkspaceId.value === ws.id) return;
  const validEntries = compatibleEntries(ws);
  if (!validEntries.length) {
    showToast(
      ws.entries.length > 0
        ? '工作空间内所有入口所属环境均已变更，已禁止直接打开，请编辑重新配置'
        : '该工作空间暂无可打开的入口，请先编辑添加',
    );
    return;
  }
  openingWorkspaceId.value = ws.id;
  try {
    const res = await apiRequest<OpenWorkspaceResponse>(
      `/api/teams/${tid}/workspaces/${ws.id}/open`,
      { method: 'POST' },
    );
    if (!res.entries.length) {
      if ((res.envMismatchSkippedCount ?? 0) > 0) {
        showToast(
          `有 ${res.envMismatchSkippedCount} 个入口所属环境已与工作空间绑定环境不一致，已禁止直接打开，请编辑重新配置`,
        );
      } else {
        showToast(
          res.skippedCount > 0
            ? '所有入口均被当前安全策略拦截，无法打开'
            : '该工作空间暂无可打开的有效入口',
        );
      }
      return;
    }

    let openedCount = 0;
    const popupBlocked: OpenWorkspaceResponse['entries'] = [];
    const legacyEntries: OpenWorkspaceResponse['entries'] = [];

    for (const item of res.entries) {
      if (item.isLegacyHttp) {
        legacyEntries.push(item);
        continue;
      }
      if (openExternalSafely(item.url)) {
        openedCount++;
      } else {
        popupBlocked.push(item);
      }
    }

    const mismatchSkipped = res.envMismatchSkippedCount ?? 0;
    if (popupBlocked.length === 0 && legacyEntries.length === 0) {
      showToast(
        mismatchSkipped > 0
          ? `已一键打开「${res.workspaceName}」的 ${openedCount} 个入口（已阻止 ${mismatchSkipped} 个环境变更入口）`
          : `已一键打开「${res.workspaceName}」的 ${openedCount} 个入口`,
      );
    } else {
      openReport.value = {
        workspaceName: res.workspaceName,
        openedCount,
        skippedCount: res.skippedCount,
        envMismatchSkippedCount: mismatchSkipped,
        popupBlocked,
        legacyEntries,
      };
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开工作空间失败');
  } finally {
    if (openingWorkspaceId.value === ws.id) openingWorkspaceId.value = '';
  }
}

function retryOpenBlockedFromReport() {
  if (!openReport.value) return;
  const stillBlocked: OpenWorkspaceResponse['entries'] = [];
  let newlyOpened = 0;
  for (const item of openReport.value.popupBlocked) {
    if (openExternalSafely(item.url)) newlyOpened++;
    else stillBlocked.push(item);
  }
  openReport.value.openedCount += newlyOpened;
  openReport.value.popupBlocked = stillBlocked;
  if (!stillBlocked.length && !openReport.value.legacyEntries.length) {
    showToast(`已打开「${openReport.value.workspaceName}」全部入口`);
    openReport.value = null;
  }
}

function openSingleFromReport(
  item: OpenWorkspaceResponse['entries'][number],
  bucket: 'popupBlocked' | 'legacyEntries',
) {
  openExternalViaAnchor(item.url);
  if (!openReport.value) return;
  openReport.value.openedCount += 1;
  openReport.value[bucket] = openReport.value[bucket].filter((x) => x.entryId !== item.entryId);
  if (!openReport.value.popupBlocked.length && !openReport.value.legacyEntries.length) {
    openReport.value = null;
  }
}

async function handleOpenSingleEntry(workspaceId: string, item: WorkspaceEntryItemDto) {
  if (item.envMismatch) {
    showToast('该入口所属环境已变更，与工作空间绑定环境不一致，已禁止直接打开，请编辑重新配置');
    return;
  }
  try {
    const res = await apiRequest<OpenEntryResponse>(`/api/teams/${appStore.activeTeamId}/workspaces/${workspaceId}/entries/${item.entryId}/open`, {
      method: 'POST',
    });
    if (res.isLegacyHttp) {
      legacySingleTarget.value = res;
      return;
    }
    window.open(res.url, '_blank', 'noopener,noreferrer');
    showToast(`已打开「${item.entry.serviceName} · ${item.entry.envName}」`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '无法打开入口');
    await loadData(true);
  }
}

function confirmLegacySingleOpen() {
  if (!legacySingleTarget.value) return;
  window.open(legacySingleTarget.value.url, '_blank', 'noopener,noreferrer');
  legacySingleTarget.value = null;
}

function openCreateModal(starter?: StarterTemplate) {
  editingWorkspaceId.value = null;
  editorError.value = '';
  entryPickerQuery.value = '';
  newChecklistText.value = '';

  const matchedEnv = starter
    ? appStore.environments.find((e) => e.name === starter.preferredEnv)
    : undefined;
  const initialEnvId = matchedEnv?.id ?? '';
  entryPickerEnvId.value = initialEnvId;

  const matchedEntries: Array<{ entryId: string; note: string }> = [];
  if (starter && allEntries.value.length > 0) {
    const seen = new Set<string>();
    for (const e of allEntries.value) {
      if (initialEnvId && e.envId !== initialEnvId && e.envName !== '通用') continue;
      const hay = `${e.serviceName} ${e.label} ${e.serviceGroup} ${e.host}`.toLowerCase();
      if (starter.matchTerms.some((t) => hay.includes(t)) && !seen.has(e.id)) {
        seen.add(e.id);
        matchedEntries.push({ entryId: e.id, note: '' });
        if (matchedEntries.length >= 6) break;
      }
    }
  }

  editorForm.value = {
    scope: starter?.key === 'release' && canEditDirectory.value ? 'team' : 'personal',
    name: starter?.name ?? '',
    description: starter?.description ?? '',
    icon: starter?.icon ?? 'LayoutDashboard',
    color: starter?.color ?? '#7b61ff',
    envId: initialEnvId,
    runbookMd: '',
    checklist: starter
      ? starter.checklist.map((text, i) => ({ id: `chk_${Date.now()}_${i}`, text }))
      : [],
    entries: matchedEntries,
    quickLinkIds: [],
  };
  editorOpen.value = true;
}

function openEditModal(ws: WorkspaceDto) {
  if (!ws.canEdit) return;
  editingWorkspaceId.value = ws.id;
  editorError.value = '';
  entryPickerQuery.value = '';
  entryPickerEnvId.value = ws.envId ?? '';
  newChecklistText.value = '';
  editorForm.value = {
    scope: ws.scope,
    name: ws.name,
    description: ws.description,
    icon: ws.icon,
    color: ws.color,
    envId: ws.envId ?? '',
    runbookMd: ws.runbookMd,
    checklist: ws.checklist.map((c) => ({ ...c })),
    entries: ws.entries.map((item) => ({ entryId: item.entryId, note: item.note })),
    quickLinkIds: (ws.quickLinks ?? []).map((q) => q.id),
  };
  editorOpen.value = true;
}

function toggleWorkspaceQuickLink(quickLinkId: string) {
  const idx = editorForm.value.quickLinkIds.indexOf(quickLinkId);
  if (idx >= 0) editorForm.value.quickLinkIds.splice(idx, 1);
  else editorForm.value.quickLinkIds.push(quickLinkId);
}

watch(
  () => editorForm.value.envId,
  (nextEnvId) => {
    if (!editorOpen.value) return;
    entryPickerEnvId.value = nextEnvId;
    if (!nextEnvId) return;
    const beforeEntries = editorForm.value.entries.length;
    editorForm.value.entries = editorForm.value.entries.filter((item) => {
      const entry = entryById.value.get(item.entryId);
      return !entry || isEntryCompatibleWithBoundEnv(entry.envId, nextEnvId);
    });
    const beforeQls = editorForm.value.quickLinkIds.length;
    editorForm.value.quickLinkIds = editorForm.value.quickLinkIds.filter((qid) => {
      const ql = allQuickLinks.value.find((x) => x.id === qid);
      return !ql || !ql.envId || isEntryCompatibleWithBoundEnv(ql.envId, nextEnvId);
    });
    const removed = (beforeEntries - editorForm.value.entries.length) + (beforeQls - editorForm.value.quickLinkIds.length);
    if (removed > 0) {
      showToast(`已自动移除 ${removed} 个与绑定环境不匹配的入口或联查模板`);
    }
  },
);

function togglePickEntry(entryId: string) {
  const idx = editorForm.value.entries.findIndex((x) => x.entryId === entryId);
  if (idx >= 0) {
    editorForm.value.entries.splice(idx, 1);
  } else {
    if (editorForm.value.entries.length >= 40) {
      showToast('单个工作空间最多添加 40 个入口');
      return;
    }
    editorForm.value.entries.push({ entryId, note: '' });
  }
}

function moveSelectedEntry(index: number, delta: number) {
  const next = index + delta;
  if (next < 0 || next >= editorForm.value.entries.length) return;
  const list = editorForm.value.entries;
  const [moved] = list.splice(index, 1);
  list.splice(next, 0, moved!);
}

function onEntryDragStart(entryId: string) {
  draggingEntryId.value = entryId;
}

function onEntryDragOver(targetEntryId: string) {
  if (!draggingEntryId.value || draggingEntryId.value === targetEntryId) return;
  const list = editorForm.value.entries;
  const fromIdx = list.findIndex((x) => x.entryId === draggingEntryId.value);
  const toIdx = list.findIndex((x) => x.entryId === targetEntryId);
  if (fromIdx < 0 || toIdx < 0) return;
  const [moved] = list.splice(fromIdx, 1);
  list.splice(toIdx, 0, moved!);
}

function onEntryDragEnd() {
  draggingEntryId.value = '';
}

function addChecklistItem() {
  const text = newChecklistText.value.trim();
  if (!text) return;
  if (editorForm.value.checklist.length >= 30) {
    showToast('最多添加 30 条检查项');
    return;
  }
  editorForm.value.checklist.push({
    id: `chk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    text,
  });
  newChecklistText.value = '';
}

function removeChecklistItem(id: string) {
  editorForm.value.checklist = editorForm.value.checklist.filter((c) => c.id !== id);
}

async function submitEditor() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  if (!editorForm.value.name.trim()) {
    editorError.value = '请填写工作空间名称';
    return;
  }
  editorError.value = '';
  editorSaving.value = true;
  try {
    const payload = {
      scope: editorForm.value.scope,
      name: editorForm.value.name.trim(),
      description: editorForm.value.description.trim(),
      icon: editorForm.value.icon,
      color: editorForm.value.color,
      envId: editorForm.value.envId || null,
      runbookMd: editorForm.value.runbookMd,
      checklist: editorForm.value.checklist.filter((c) => c.text.trim()),
      entries: editorForm.value.entries.map((item) => ({
        entryId: item.entryId,
        note: item.note.trim(),
      })),
      quickLinkIds: editorForm.value.quickLinkIds,
    };

    if (editingWorkspaceId.value) {
      const updated = await apiRequest<WorkspaceDto>(
        `/api/teams/${tid}/workspaces/${editingWorkspaceId.value}`,
        { method: 'PATCH', body: payload },
      );
      showToast(`已保存工作空间「${updated.name}」`);
      if (activeWorkspace.value?.id === updated.id) {
        activeWorkspace.value = updated;
      }
    } else {
      const created = await apiRequest<WorkspaceDto>(`/api/teams/${tid}/workspaces`, {
        method: 'POST',
        body: payload,
      });
      showToast(`已创建工作空间「${created.name}」`);
    }
    editorOpen.value = false;
    await loadData(true);
  } catch (err) {
    editorError.value = err instanceof Error ? err.message : '保存工作空间失败';
  } finally {
    editorSaving.value = false;
  }
}

async function handleDeleteWorkspace(ws: WorkspaceDto) {
  const tid = appStore.activeTeamId;
  if (!tid || !ws.canEdit) return;
  const ok = await requestConfirm({
    title: `删除工作空间「${ws.name}」`,
    message:
      ws.scope === 'team'
        ? '删除后团队所有成员都将不再看到该共享工作空间（不会影响原服务目录与入口）。'
        : '删除后该个人工作空间及其检查清单将被移除（不会影响原服务目录与入口）。',
    confirmText: '确认删除',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    await apiRequest(`/api/teams/${tid}/workspaces/${ws.id}`, { method: 'DELETE' });
    if (activeWorkspace.value?.id === ws.id) closeDrawer();
    showToast(`已删除工作空间「${ws.name}」`);
    await loadData(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除失败');
  }
}
</script>

<template>
  <div>
    <div style="margin-bottom: 18px">
      <SlidingTabs
        :model-value="scopeFilter"
        :items="scopeTabs"
        @update:model-value="scopeFilter = $event as 'all' | 'team' | 'personal'"
      />
    </div>

    <div class="pagebar">
      <div>
        <h1>场景工作空间</h1>
        <p>
          按工作场景组合高频服务入口，打开前预览实时健康状态与检查清单，一键拉起整套工作环境。无权访问的服务会自动隐藏。
        </p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <button type="button" class="btn" :disabled="loading" @click="loadData()">
          <Icon name="RotateCw" :class="{ 'is-refreshing': loading }" :size="14" />刷新
        </button>
        <button type="button" class="btn primary" @click="openCreateModal()">
          <Icon name="Plus" :size="15" />新建工作空间
        </button>
      </div>
    </div>

    <!-- 筛选栏 -->
    <div v-if="workspaces.length" class="bar" style="margin-bottom: 16px; flex-wrap: wrap">
      <label class="field" style="flex: 1; min-width: 200px; max-width: 340px">
        <Icon name="Search" :size="15" />
        <input v-model="searchQ" type="search" placeholder="搜索工作空间名称、描述或包含的服务…" />
      </label>
      <HuiSelect
        :model-value="envFilter"
        :options="envFilterOptions"
        @update:model-value="envFilter = $event"
      />
    </div>

    <!-- 加载态 -->
    <div v-if="loading && !workspaces.length" class="empty sheet" style="min-height: 220px">
      <span>正在加载工作空间…</span>
    </div>

    <!-- 空状态 + 场景模板快速起步 -->
    <section v-else-if="!workspaces.length" class="sheet ws-empty-shell">
      <div class="ws-empty-head">
        <span class="logo" style="--brand: var(--hui-accent)">
          <Icon name="LayoutDashboard" :size="20" />
        </span>
        <div>
          <h2>还没有场景工作空间</h2>
          <p>
            把每天需要同时打开的系统组合成一个工作空间（例如「日常研发」「生产发布」「交易问题排查」），一键打开全部入口并核对检查清单。
          </p>
        </div>
        <div class="push" />
        <button type="button" class="btn primary" @click="openCreateModal()">
          <Icon name="Plus" :size="15" />从空白创建
        </button>
      </div>

      <div class="ws-starter-grid">
        <button
          v-for="tpl in STARTER_TEMPLATES"
          :key="tpl.key"
          type="button"
          class="ws-starter-card"
          @click="openCreateModal(tpl)"
        >
          <div class="row" style="margin-bottom: 8px">
            <span class="logo sm" :style="{ '--brand': tpl.color }">
              <Icon :name="tpl.icon" :size="16" />
            </span>
            <b>{{ tpl.name }}</b>
            <HuiBadge tone="muted" size="sm">{{ tpl.preferredEnv }}</HuiBadge>
            <div class="push" />
            <span class="ws-starter-cta">选用模板 <Icon name="ChevronRight" :size="13" /></span>
          </div>
          <p>{{ tpl.description }}</p>
          <small>预设 {{ tpl.checklist.length }} 条检查项 · 自动匹配本团队相关入口</small>
        </button>
      </div>
    </section>

    <!-- 筛选无结果 -->
    <div v-else-if="!filteredWorkspaces.length" class="empty sheet" style="min-height: 200px">
      <Icon name="FolderOpen" :size="28" />
      <b>当前筛选条件下没有匹配的工作空间</b>
      <button
        type="button"
        class="btn sm"
        style="margin-top: 8px"
        @click="
          searchQ = '';
          envFilter = '';
          scopeFilter = 'all';
        "
      >
        重置筛选
      </button>
    </div>

    <!-- 工作空间卡片网格 -->
    <div v-else>
    <section class="ws-grid">
      <article
        v-for="ws in pagedWorkspaces"
        :key="ws.id"
        class="ws-card"
        @click="openDrawer(ws)"
      >
        <div class="ws-card-head">
          <span class="logo" :style="{ '--brand': ws.color }">
            <Icon :name="ws.icon" :size="19" />
          </span>
          <div class="ws-card-title">
            <div class="row" style="gap: 6px; flex-wrap: wrap">
              <h3>{{ ws.name }}</h3>
              <HuiBadge :tone="ws.scope === 'team' ? 'accent' : 'neutral'" size="sm">
                {{ ws.scope === 'team' ? '团队共享' : '个人' }}
              </HuiBadge>
              <HuiBadge
                v-if="ws.envName"
                :tone="envBadgeTone(ws.envName, ws.isProduction)"
                size="sm"
              >
                绑定 {{ ws.envName }}
              </HuiBadge>
              <HuiBadge v-else tone="muted" size="sm">混合环境</HuiBadge>
              <HuiBadge
                v-if="mixedWorkspaceProdWarningText(ws)"
                tone="error"
                size="sm"
                lamp
              >
                {{ mixedWorkspaceProdWarningText(ws) }}
              </HuiBadge>
              <HuiBadge
                v-if="ws.envMismatchCount > 0"
                tone="warn"
                size="sm"
                lamp
              >
                {{ ws.envMismatchCount }} 项环境已变更
              </HuiBadge>
            </div>
            <p v-if="ws.description" class="ws-card-desc">{{ ws.description }}</p>
            <p v-else class="ws-card-desc is-muted">
              由 {{ ws.ownerDisplayName }} 维护 · {{ ws.envName ? `绑定${ws.envName}环境` : '跨环境组合' }}
            </p>
          </div>
          <div class="ws-card-tools" @click.stop>
            <button
              type="button"
              class="hui-icon-btn sm"
              title="检测本工作空间全部入口状态"
              :disabled="!ws.entries.length || probingWorkspaceId === ws.id"
              @click="probeWorkspaceHealth(ws)"
            >
              <Icon
                name="Radio"
                :size="14"
                :class="{ 'is-refreshing': probingWorkspaceId === ws.id }"
              />
            </button>
            <button
              v-if="ws.canEdit"
              type="button"
              class="hui-icon-btn sm"
              title="编辑工作空间"
              @click="openEditModal(ws)"
            >
              <Icon name="Pencil" :size="14" />
            </button>
            <button
              v-if="ws.canEdit"
              type="button"
              class="hui-icon-btn sm"
              title="删除工作空间"
              @click="handleDeleteWorkspace(ws)"
            >
              <Icon name="Trash2" :size="14" />
            </button>
          </div>
        </div>

        <!-- 入口预览列表（按打开顺序展示实时健康灯，点击单条可直接打开） -->
        <div class="ws-entry-chips" @click.stop>
          <span v-if="!ws.entries.length" class="ws-entry-empty">
            暂无当前可见的有效入口，点击编辑添加
          </span>
          <button
            v-for="item in ws.entries.slice(0, 6)"
            :key="item.entryId"
            type="button"
            class="ws-entry-chip"
            :class="{ 'is-env-mismatch': item.envMismatch }"
            :disabled="item.envMismatch"
            :title="
              item.envMismatch
                ? `${item.entry.serviceName} 当前所属「${item.entry.envName}」环境，已与工作空间绑定环境不一致，已禁止直接打开`
                : `${item.entry.serviceName} · ${item.entry.envName} · ${item.entry.label}（${entryStatusLabel(item.status)}）`
            "
            @click="handleOpenSingleEntry(ws.id, item)"
          >
            <Icon v-if="item.envMismatch" name="TriangleAlert" :size="11" />
            <span v-else class="cmd-health-dot" :class="`is-${entryStatusTone(item.status)}`" />
            <span>{{ item.entry.serviceName }}</span>
            <small v-if="item.envMismatch" class="ws-mismatch-chip-tag">环境已变更</small>
            <small v-else-if="item.entry.label !== '主入口' && item.entry.label !== '管理后台'">
              · {{ item.entry.label }}
            </small>
          </button>
          <span v-if="ws.entries.length > 6" class="ws-entry-more" @click="openDrawer(ws)">
            +{{ ws.entries.length - 6 }}
          </span>
        </div>

        <!-- 若关联了参数化快捷模板，卡片直接提供跨系统联查条 -->
        <QuickQueryBar
          v-if="ws.quickLinks?.length"
          :quick-links="ws.quickLinks"
          :workspace-id="ws.id"
          compact
          show-service-prefix
        />

        <!-- 卡片底栏：入口数 + 健康总览 + 清单进度 + 主 CTA -->
        <div class="ws-card-foot">
          <div class="row" style="gap: 8px; flex-wrap: wrap; min-width: 0">
            <span class="ws-meta-count">{{ ws.entries.length }} 个入口</span>
            <HuiBadge :tone="workspaceHealthBadge(ws).tone" size="sm" lamp>
              {{ workspaceHealthBadge(ws).text }}
            </HuiBadge>
            <span v-if="ws.checklist.length" class="ws-checklist-pill" title="检查清单完成进度">
              <Icon name="CheckCheck" :size="12" />
              {{ checklistDoneCount(ws) }}/{{ ws.checklist.length }}
            </span>
            <span v-if="ws.runbookMd.trim()" class="ws-checklist-pill" title="附带操作步骤文档">
              <Icon name="BookOpen" :size="12" />步骤
            </span>
          </div>
          <div class="row" style="gap: 6px; flex: none" @click.stop>
            <button
              type="button"
              class="btn primary sm"
              :disabled="!compatibleEntries(ws).length || openingWorkspaceId === ws.id"
              @click="handleOpenWorkspace(ws)"
            >
              <Icon name="ExternalLink" :size="13" />
              {{ openingWorkspaceId === ws.id ? '打开中…' : '打开工作空间' }}
            </button>
          </div>
        </div>
      </article>
    </section>
    <HuiPagination
      v-if="filteredWorkspaces.length > wsPageSize"
      class="hui-pagination-standalone"
      :page="wsPage"
      :page-size="wsPageSize"
      :total="filteredWorkspaces.length"
      :page-size-options="[12, 24, 48]"
      @update:page="wsPage = $event"
      @update:page-size="wsPageSize = $event"
    />
    </div>

    <!-- 工作空间详情与执行抽屉 -->
    <Transition name="hui-drawer">
      <div v-if="activeWorkspace" class="modal-backdrop drawer-mode" @click.self="closeDrawer">
        <div
          ref="drawerRef"
          class="modal-card drawer-card"
          role="dialog"
          aria-modal="true"
          :aria-label="activeWorkspace.name"
        >
          <div class="modal-title">
            <div class="row" style="gap: 10px; min-width: 0">
              <span class="logo sm" :style="{ '--brand': activeWorkspace.color }">
                <Icon :name="activeWorkspace.icon" :size="16" />
              </span>
              <div style="min-width: 0">
                <h2 style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
                  {{ activeWorkspace.name }}
                </h2>
                <div class="row" style="gap: 6px; margin-top: 2px; flex-wrap: wrap">
                  <HuiBadge
                    :tone="activeWorkspace.scope === 'team' ? 'accent' : 'neutral'"
                    size="sm"
                  >
                    {{ activeWorkspace.scope === 'team' ? '团队共享' : '个人工作空间' }}
                  </HuiBadge>
                  <HuiBadge
                    v-if="activeWorkspace.envName"
                    :tone="envBadgeTone(activeWorkspace.envName, activeWorkspace.isProduction)"
                    size="sm"
                  >
                    {{ activeWorkspace.envName }}
                  </HuiBadge>
                  <HuiBadge :tone="workspaceHealthBadge(activeWorkspace).tone" size="sm" lamp>
                    {{ workspaceHealthBadge(activeWorkspace).text }}
                  </HuiBadge>
                </div>
              </div>
            </div>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="closeDrawer">
              <Icon name="X" :size="17" />
            </button>
          </div>

          <div class="modal-body" style="display: flex; flex-direction: column; gap: 18px">
            <p v-if="activeWorkspace.description" style="margin: 0; font-size: 13px; color: var(--hui-secondary)">
              {{ activeWorkspace.description }}
            </p>

            <div v-if="activeWorkspace.envMismatchCount > 0" class="alert" style="margin: 0">
              <Icon name="TriangleAlert" :size="16" />
              <span style="flex: 1">
                检测到 <strong>{{ activeWorkspace.envMismatchCount }}</strong> 项入口或联查模板的所属环境已变更，与本工作空间绑定的「{{ activeWorkspace.envName }}」环境不一致。系统已禁止直接打开这些项目，请重新配置。
              </span>
              <button
                v-if="activeWorkspace.canEdit"
                type="button"
                class="btn sm"
                style="flex: none"
                @click="openEditModal(activeWorkspace)"
              >
                重新配置
              </button>
            </div>

            <div
              v-if="mixedWorkspaceProdWarningText(activeWorkspace)"
              class="danger-banner"
              style="margin: 0"
            >
              <Icon name="ShieldAlert" :size="16" />
              <span>
                混合环境风险提示：本工作空间{{ mixedWorkspaceProdWarningText(activeWorkspace) }}，请确认目标操作环境后再打开或联查。
              </span>
            </div>

            <!-- 顶部主操作栏 -->
            <div class="row" style="gap: 8px; flex-wrap: wrap">
              <button
                type="button"
                class="btn primary"
                :disabled="!compatibleEntries(activeWorkspace).length || openingWorkspaceId === activeWorkspace.id"
                @click="handleOpenWorkspace(activeWorkspace)"
              >
                <Icon name="ExternalLink" :size="14" />
                {{
                  openingWorkspaceId === activeWorkspace.id
                    ? '正在打开…'
                    : activeWorkspace.envMismatchCount > 0
                      ? `一键打开全部 ${compatibleEntries(activeWorkspace).length} 个可用入口`
                      : `一键打开全部 ${activeWorkspace.entries.length} 个入口`
                }}
              </button>
              <button
                type="button"
                class="btn"
                :disabled="!compatibleEntries(activeWorkspace).length || probingWorkspaceId === activeWorkspace.id"
                @click="probeWorkspaceHealth(activeWorkspace)"
              >
                <Icon
                  name="Radio"
                  :size="14"
                  :class="{ 'is-refreshing': probingWorkspaceId === activeWorkspace.id }"
                />
                {{ probingWorkspaceId === activeWorkspace.id ? '检测中…' : '检测健康状态' }}
              </button>
              <div class="push" />
              <button
                v-if="activeWorkspace.canEdit"
                type="button"
                class="btn sm"
                @click="openEditModal(activeWorkspace)"
              >
                <Icon name="Pencil" :size="13" />编辑
              </button>
            </div>

            <!-- 0. 跨系统快捷联查（输入一个单号一键打开全部关联系统查询页） -->
            <section v-if="activeWorkspace.quickLinks?.length">
              <div class="row" style="margin-bottom: 8px">
                <h3>跨系统快捷联查</h3>
                <HuiBadge tone="accent" size="sm">{{ activeWorkspace.quickLinks.length }} 模板</HuiBadge>
              </div>
              <QuickQueryBar
                :quick-links="activeWorkspace.quickLinks"
                :workspace-id="activeWorkspace.id"
                show-service-prefix
              />
            </section>

            <!-- 1. 按序排列的入口清单 -->
            <section>
              <div class="row" style="margin-bottom: 8px">
                <h3>包含入口（按打开顺序）</h3>
                <HuiBadge tone="muted" size="sm">{{ activeWorkspace.entries.length }}</HuiBadge>
              </div>
              <div v-if="!activeWorkspace.entries.length" class="empty" style="min-height: 110px">
                <b>暂无可见入口</b>
                <span>该工作空间未添加入口，或原有入口超出你当前的服务访问权限。</span>
              </div>
              <div v-else class="ws-drawer-entries">
                <div
                  v-for="(item, idx) in activeWorkspace.entries"
                  :key="item.entryId"
                  class="ws-drawer-entry-row"
                  :class="{ 'is-env-mismatch': item.envMismatch }"
                >
                  <span class="ws-seq-num">{{ idx + 1 }}</span>
                  <Icon
                    v-if="item.envMismatch"
                    name="TriangleAlert"
                    :size="14"
                    style="color: var(--hui-warn); flex: none"
                  />
                  <span
                    v-else
                    class="cmd-health-dot"
                    :class="`is-${entryStatusTone(item.status)}`"
                    :title="entryStatusLabel(item.status)"
                  />
                  <span class="logo sm" :style="{ '--brand': item.entry.serviceColor }">
                    <Icon :name="item.entry.serviceIcon" :size="15" />
                  </span>
                  <div class="ws-drawer-entry-main">
                    <div class="row" style="gap: 6px; flex-wrap: wrap">
                      <b>{{ item.entry.serviceName }} · {{ item.entry.label }}</b>
                      <HuiBadge
                        :tone="envBadgeTone(item.entry.envName, item.entry.isProduction)"
                        size="sm"
                      >
                        {{ item.entry.envName }}
                      </HuiBadge>
                      <HuiBadge v-if="item.envMismatch" tone="warn" size="sm">
                        环境已变更
                      </HuiBadge>
                    </div>
                    <small>
                      <template v-if="item.envMismatch">
                        当前属于「{{ item.entry.envName }}」环境，已与工作空间绑定的「{{ activeWorkspace.envName }}」不一致，已禁止直接打开
                      </template>
                      <template v-else>
                        {{ item.entry.host }}
                        <template v-if="item.note"> · {{ item.note }}</template>
                      </template>
                    </small>
                  </div>
                  <span
                    v-if="!item.envMismatch"
                    class="cmd-latency"
                    :class="`is-${entryStatusTone(item.status)}`"
                  >
                    {{ entryStatusLabel(item.status) }}
                  </span>
                  <button
                    type="button"
                    class="hui-btn-soft sm"
                    :disabled="item.envMismatch"
                    @click="handleOpenSingleEntry(activeWorkspace.id, item)"
                  >
                    {{ item.envMismatch ? '已禁用' : '打开' }}
                    <Icon v-if="!item.envMismatch" name="ArrowUpRight" :size="12" />
                  </button>
                </div>
              </div>
            </section>

            <!-- 2. 交互式检查清单 -->
            <section v-if="activeWorkspace.checklist.length">
              <div class="row" style="margin-bottom: 8px">
                <h3>执行检查清单</h3>
                <HuiBadge
                  :tone="
                    checklistDoneCount(activeWorkspace) === activeWorkspace.checklist.length
                      ? 'success'
                      : 'accent'
                  "
                  size="sm"
                >
                  {{ checklistDoneCount(activeWorkspace) }} / {{ activeWorkspace.checklist.length }}
                </HuiBadge>
                <div class="push" />
                <button
                  v-if="checklistDoneCount(activeWorkspace) > 0"
                  type="button"
                  class="text-btn"
                  @click="resetChecklist(activeWorkspace.id)"
                >
                  重置勾选
                </button>
              </div>
              <div class="ws-checklist-box">
                <label
                  v-for="item in activeWorkspace.checklist"
                  :key="item.id"
                  class="ws-checklist-row"
                  :class="{ 'is-done': getCheckedChecklistIds(activeWorkspace.id).has(item.id) }"
                >
                  <input
                    type="checkbox"
                    :checked="getCheckedChecklistIds(activeWorkspace.id).has(item.id)"
                    @change="toggleChecklistItem(activeWorkspace.id, item.id)"
                  />
                  <span>{{ item.text }}</span>
                </label>
              </div>
            </section>

            <!-- 3. Markdown 操作步骤 -->
            <section v-if="activeWorkspace.runbookMd.trim()">
              <div class="row" style="margin-bottom: 8px">
                <h3>操作步骤与说明</h3>
              </div>
              <div class="ws-runbook-box">
                <MarkdownViewer :content="activeWorkspace.runbookMd" />
              </div>
            </section>
          </div>
        </div>
      </div>
    </Transition>

    <!-- 新建 / 编辑工作空间弹窗 -->
    <Transition name="hui-modal">
      <div v-if="editorOpen" class="modal-backdrop" @click.self="editorOpen = false">
        <div
          ref="editorModalRef"
          class="modal-card wide-modal ws-editor-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="editingWorkspaceId ? '编辑工作空间' : '新建工作空间'"
        >
          <div class="modal-title">
            <h2>{{ editingWorkspaceId ? '编辑场景工作空间' : '新建场景工作空间' }}</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="editorOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body ws-editor-body">
            <form @submit.prevent="submitEditor">
              <div class="form-cols">
                <label class="form-group">
                  <span>工作空间名称</span>
                  <input
                    v-model="editorForm.name"
                    class="form-input"
                    maxlength="48"
                    placeholder="如：生产发布、交易问题排查、日常研发"
                    required
                    autofocus
                  />
                </label>
                <label class="form-group">
                  <span>环境模式</span>
                  <select v-model="editorForm.envId" class="form-input">
                    <option value="">混合环境（允许跨环境自由组合）</option>
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      绑定「{{ env.name }}」环境（仅允许该环境与通用入口）
                    </option>
                  </select>
                </label>
              </div>

              <div v-if="canEditDirectory" class="form-group">
                <span>共享范围</span>
                <div class="form-cols">
                  <label
                    class="radio"
                    :class="{ checked: editorForm.scope === 'personal' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="editorForm.scope" type="radio" value="personal" />
                    <span>
                      <b>个人工作空间</b>
                      <small style="display: block">仅自己可见与维护</small>
                    </span>
                  </label>
                  <label
                    class="radio"
                    :class="{ checked: editorForm.scope === 'team' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="editorForm.scope" type="radio" value="team" />
                    <span>
                      <b>团队共享工作空间</b>
                      <small style="display: block">全员可用，自动过滤无权服务</small>
                    </span>
                  </label>
                </div>
              </div>

              <label class="form-group">
                <span>场景说明（选填）</span>
                <input
                  v-model="editorForm.description"
                  class="form-input"
                  maxlength="200"
                  placeholder="一句话说明该工作空间适用场景，如：早间开工一键拉起核心研发系统"
                />
              </label>

              <div class="form-cols" style="align-items: start">
                <div class="form-group">
                  <span>图标</span>
                  <div class="ws-icon-picker">
                    <button
                      v-for="ic in WORKSPACE_ICONS"
                      :key="ic"
                      type="button"
                      class="ws-icon-opt"
                      :class="{ active: editorForm.icon === ic }"
                      @click="editorForm.icon = ic"
                    >
                      <Icon :name="ic" :size="15" />
                    </button>
                  </div>
                </div>
                <div class="form-group">
                  <span>主题色</span>
                  <div class="ws-color-picker">
                    <button
                      v-for="clr in WORKSPACE_COLORS"
                      :key="clr"
                      type="button"
                      class="ws-color-dot"
                      :class="{ active: editorForm.color === clr }"
                      :style="{ background: clr }"
                      :aria-label="clr"
                      @click="editorForm.color = clr"
                    />
                  </div>
                </div>
              </div>

              <!-- 入口选择与排序构建器 -->
              <div class="form-group">
                <div class="row" style="margin-bottom: 6px">
                  <span style="margin: 0">组合服务入口（可拖拽或点按钮调整打开顺序）</span>
                  <div class="push" />
                  <HuiBadge :tone="editorForm.entries.length > 0 ? 'accent' : 'muted'" size="sm">
                    已选 {{ editorForm.entries.length }} 个入口
                  </HuiBadge>
                </div>

                <div class="ws-builder-split">
                  <!-- 左：可选入口库 -->
                  <div class="grant-multi-box">
                    <div class="grant-multi-toolbar">
                      <input
                        v-model="entryPickerQuery"
                        type="search"
                        placeholder="按服务名、分组或域名筛选…"
                      />
                      <select
                        v-if="!editorForm.envId"
                        v-model="entryPickerEnvId"
                        class="ws-mini-select"
                      >
                        <option value="">全部环境</option>
                        <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                          {{ env.name }}
                        </option>
                      </select>
                      <span
                        v-else
                        style="font-size: 11.5px; color: var(--hui-secondary); white-space: nowrap; padding: 0 4px"
                      >
                        已按绑定环境过滤
                      </span>
                    </div>
                    <div class="grant-multi-list" style="max-height: 220px">
                      <div
                        v-if="!filteredPickerEntries.length"
                        style="padding: 18px 8px; text-align: center; font-size: 12.5px; color: var(--hui-muted)"
                      >
                        没有匹配的服务入口
                      </div>
                      <label
                        v-for="e in filteredPickerEntries"
                        :key="e.id"
                        class="grant-multi-item"
                        :class="{ 'is-checked': selectedEntryIdSet.has(e.id) }"
                      >
                        <input
                          type="checkbox"
                          :checked="selectedEntryIdSet.has(e.id)"
                          @change="togglePickEntry(e.id)"
                        />
                        <span class="grant-multi-item-main">
                          <b>{{ e.serviceName }} · {{ e.label }}</b>
                          <small>{{ e.host }}</small>
                        </span>
                        <HuiBadge :tone="envBadgeTone(e.envName, e.isProduction)" size="sm">
                          {{ e.envName }}
                        </HuiBadge>
                      </label>
                    </div>
                  </div>

                  <!-- 右：已选顺序与步骤备注 -->
                  <div class="ws-selected-box">
                    <div class="ws-selected-head">已选入口顺序（拖拽可排序）</div>
                    <div v-if="!editorForm.entries.length" class="ws-selected-empty">
                      从左侧勾选需要一键打开的入口
                    </div>
                    <div v-else class="ws-selected-list">
                      <div
                        v-for="(item, idx) in editorForm.entries"
                        :key="item.entryId"
                        class="ws-selected-row"
                        :class="{ 'is-dragging': draggingEntryId === item.entryId }"
                        draggable="true"
                        @dragstart="onEntryDragStart(item.entryId)"
                        @dragover.prevent="onEntryDragOver(item.entryId)"
                        @dragend="onEntryDragEnd"
                      >
                        <Icon name="GripVertical" :size="14" class="ws-drag-handle" />
                        <span class="ws-seq-num sm">{{ idx + 1 }}</span>
                        <div class="ws-selected-main">
                          <div class="row" style="gap: 6px; flex-wrap: wrap">
                            <b>
                              {{ entryById.get(item.entryId)?.serviceName ?? '已归档入口' }}
                              <small>
                                · {{ entryById.get(item.entryId)?.envName }} /
                                {{ entryById.get(item.entryId)?.label }}
                              </small>
                            </b>
                            <HuiBadge
                              v-if="
                                editorForm.envId &&
                                entryById.get(item.entryId) &&
                                !isEntryCompatibleWithBoundEnv(
                                  entryById.get(item.entryId)!.envId,
                                  editorForm.envId,
                                )
                              "
                              tone="warn"
                              size="sm"
                            >
                              环境已变更 · 请移除
                            </HuiBadge>
                          </div>
                          <input
                            v-model="item.note"
                            class="ws-note-input"
                            maxlength="120"
                            placeholder="步骤提示（选填，如：先确认流水线通过）"
                          />
                        </div>
                        <div class="ws-order-btns">
                          <button
                            type="button"
                            class="hui-icon-btn sm"
                            title="上移"
                            :disabled="idx === 0"
                            @click="moveSelectedEntry(idx, -1)"
                          >
                            <Icon name="ChevronUp" :size="13" />
                          </button>
                          <button
                            type="button"
                            class="hui-icon-btn sm"
                            title="下移"
                            :disabled="idx === editorForm.entries.length - 1"
                            @click="moveSelectedEntry(idx, 1)"
                          >
                            <Icon name="ChevronDown" :size="13" />
                          </button>
                          <button
                            type="button"
                            class="hui-icon-btn sm"
                            title="移除"
                            @click="togglePickEntry(item.entryId)"
                          >
                            <Icon name="X" :size="13" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 关联参数化快捷入口（跨系统联查） -->
              <div v-if="compatiblePickerQuickLinks.length" class="form-group">
                <div class="row" style="margin-bottom: 6px">
                  <span style="margin: 0">关联跨系统联查模板（选填，输入单号一键联查多个系统）</span>
                  <div class="push" />
                  <HuiBadge
                    :tone="editorForm.quickLinkIds.length > 0 ? 'accent' : 'muted'"
                    size="sm"
                  >
                    已选 {{ editorForm.quickLinkIds.length }} / {{ compatiblePickerQuickLinks.length }}
                  </HuiBadge>
                </div>
                <div class="grant-multi-box">
                  <div class="grant-multi-list" style="max-height: 164px">
                    <label
                      v-for="ql in compatiblePickerQuickLinks"
                      :key="ql.id"
                      class="grant-multi-item"
                      :class="{ 'is-checked': editorForm.quickLinkIds.includes(ql.id) }"
                    >
                      <input
                        type="checkbox"
                        :checked="editorForm.quickLinkIds.includes(ql.id)"
                        @change="toggleWorkspaceQuickLink(ql.id)"
                      />
                      <span class="grant-multi-item-main">
                        <b>{{ ql.serviceName }} · {{ ql.label }}</b>
                        <small>{{ ql.urlTemplate }}</small>
                      </span>
                      <HuiBadge
                        v-if="
                          editorForm.envId &&
                          ql.envId &&
                          !isEntryCompatibleWithBoundEnv(ql.envId, editorForm.envId)
                        "
                        tone="warn"
                        size="sm"
                      >
                        环境已变更 · 请取消勾选
                      </HuiBadge>
                      <HuiBadge
                        :tone="ql.envName ? envBadgeTone(ql.envName, ql.isProduction) : 'neutral'"
                        size="sm"
                      >
                        {{ ql.envName ?? '通用' }}
                      </HuiBadge>
                    </label>
                  </div>
                </div>
              </div>

              <!-- 检查清单编辑 -->
              <div class="form-group">
                <span>检查清单（选填，打开前或执行时可逐项勾选）</span>
                <div class="row" style="gap: 8px; margin-bottom: 8px">
                  <input
                    v-model="newChecklistText"
                    class="form-input"
                    maxlength="160"
                    placeholder="输入检查项后回车添加，如：确认变更单已审批"
                    @keydown.enter.prevent="addChecklistItem"
                  />
                  <button
                    type="button"
                    class="btn sm"
                    style="flex: none"
                    :disabled="!newChecklistText.trim()"
                    @click="addChecklistItem"
                  >
                    <Icon name="Plus" :size="14" />添加
                  </button>
                </div>
                <div v-if="editorForm.checklist.length" class="ws-checklist-edit-list">
                  <div
                    v-for="(item, idx) in editorForm.checklist"
                    :key="item.id"
                    class="ws-checklist-edit-row"
                  >
                    <span class="ws-seq-num sm">{{ idx + 1 }}</span>
                    <input v-model="item.text" class="form-input" maxlength="160" />
                    <button
                      type="button"
                      class="hui-icon-btn sm"
                      aria-label="删除检查项"
                      @click="removeChecklistItem(item.id)"
                    >
                      <Icon name="Trash2" :size="14" />
                    </button>
                  </div>
                </div>
              </div>

              <!-- 操作步骤 Markdown -->
              <div class="form-group">
                <span>操作步骤文档（选填，支持 Markdown）</span>
                <MarkdownEditor
                  v-model="editorForm.runbookMd"
                  placeholder="可记录该场景的发版顺序、关键观测指标或应急回滚指引…"
                  :rows="4"
                />
              </div>

              <p v-if="editorError" class="form-error">{{ editorError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" @click="editorOpen = false">取消</button>
                <button type="submit" class="btn primary" :disabled="editorSaving">
                  {{ editorSaving ? '保存中…' : editingWorkspaceId ? '保存修改' : '创建工作空间' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- 一键打开结果 / 弹窗拦截降级处理弹窗 -->
    <Transition name="hui-modal">
      <div v-if="openReport" class="modal-backdrop" @click.self="openReport = null">
        <div
          ref="openReportRef"
          class="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="工作空间打开结果"
        >
          <div class="modal-title">
            <h2>打开工作空间 · {{ openReport.workspaceName }}</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="openReport = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body" style="display: flex; flex-direction: column; gap: 14px">
            <div class="hint" style="margin: 0">
              <Icon name="ExternalLink" :size="16" />
              <span>
                已成功拉起 <strong>{{ openReport.openedCount }}</strong> 个入口
                <template v-if="openReport.popupBlocked.length">
                  ，另有 <strong>{{ openReport.popupBlocked.length }}</strong> 个被浏览器多标签弹窗拦截；在地址栏放行本站弹窗后下次即可一键全开。
                </template>
                <template v-if="openReport.skippedCount > 0">
                  （另有 {{ openReport.skippedCount }} 个因安全策略跳过）
                </template>
                <template v-if="openReport.envMismatchSkippedCount > 0">
                  （已阻止 {{ openReport.envMismatchSkippedCount }} 个环境已变更的入口）
                </template>
              </span>
            </div>

            <div v-if="openReport.popupBlocked.length">
              <div class="row" style="margin-bottom: 8px">
                <h3>待打开入口（被浏览器拦截）</h3>
                <div class="push" />
                <button type="button" class="btn primary sm" @click="retryOpenBlockedFromReport">
                  再次尝试打开剩余 {{ openReport.popupBlocked.length }} 个
                </button>
              </div>
              <div class="ws-report-list">
                <div
                  v-for="item in openReport.popupBlocked"
                  :key="item.entryId"
                  class="ws-report-row"
                >
                  <div style="min-width: 0; flex: 1">
                    <b>{{ item.serviceName }} · {{ item.label }}</b>
                    <small>{{ item.envName }} · {{ item.host }}</small>
                  </div>
                  <button
                    type="button"
                    class="btn sm"
                    @click="openSingleFromReport(item, 'popupBlocked')"
                  >
                    打开 <Icon name="ArrowUpRight" :size="12" />
                  </button>
                </div>
              </div>
            </div>

            <div v-if="openReport.legacyEntries.length">
              <div class="alert" style="margin-bottom: 8px">
                <Icon name="ShieldAlert" :size="16" />
                <span>以下入口为遗留 HTTP 明文内网地址，请确认后单独打开：</span>
              </div>
              <div class="ws-report-list">
                <div
                  v-for="item in openReport.legacyEntries"
                  :key="item.entryId"
                  class="ws-report-row"
                >
                  <div style="min-width: 0; flex: 1">
                    <b>{{ item.serviceName }} · {{ item.label }}</b>
                    <small>{{ item.envName }} · {{ item.url }}</small>
                  </div>
                  <button
                    type="button"
                    class="btn sm"
                    @click="openSingleFromReport(item, 'legacyEntries')"
                  >
                    确认打开 <Icon name="ArrowUpRight" :size="12" />
                  </button>
                </div>
              </div>
            </div>

            <div class="form-footer" style="margin-top: 4px">
              <button type="button" class="btn" @click="openReport = null">完成</button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- 单个遗留 HTTP 入口确认弹窗 -->
    <Transition name="hui-modal">
      <div v-if="legacySingleTarget" class="modal-backdrop" @click.self="legacySingleTarget = null">
        <div
          ref="legacySingleRef"
          class="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="遗留 HTTP 入口提醒"
        >
          <div class="modal-title">
            <h2>遗留 HTTP 明文入口提醒</h2>
            <button
              type="button"
              class="hui-icon-btn"
              aria-label="关闭"
              @click="legacySingleTarget = null"
            >
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="alert">
              <Icon name="ShieldAlert" :size="18" />
              <span>{{ legacySingleTarget.warning }}</span>
            </div>
            <p style="font-size: 13px; word-break: break-all">
              目标地址：<code>{{ legacySingleTarget.url }}</code>
            </p>
            <div class="form-footer">
              <button type="button" class="btn" @click="legacySingleTarget = null">取消</button>
              <button type="button" class="btn primary" @click="confirmLegacySingleOpen">
                确认继续打开
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>
