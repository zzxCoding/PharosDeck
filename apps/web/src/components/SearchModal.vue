<script setup lang="ts">
import {
  CREDENTIAL_KIND_LABELS,
  isAbnormalStatus,
  type CommandIndexCredentialDto,
  type CommandIndexEntryDto,
  type CommandIndexResponse,
  type CommandIndexWorkspaceDto,
  type EntryStatus,
  type OpenEntryResponse,
} from '@service-router/contracts';
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import { locale, toggleLocale } from '../i18n';
import {
  appStore,
  canEditDirectory,
  dispatchCommandAction,
  envBadgeTone,
  getTeamDirectoryState,
  isAuditor,
  isGrantManager,
  isPlatformAdmin,
  showToast,
  toggleTheme,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import {
  buildEntryQuickActions,
  searchCommandPalette,
  type BuiltinCommandId,
  type EntryQuickAction,
  type PaletteCommandItem,
} from '../utils/command-palette';
import { useDialogLayer } from '../utils/dialog-layer';
import { formatServiceEntryCardText } from '../utils/service-copy';
import HuiBadge from './HuiBadge.vue';
import Icon from './Icon.vue';

type FlatPaletteItem =
  | { kind: 'entry'; key: string; item: CommandIndexEntryDto }
  | { kind: 'workspace'; key: string; item: CommandIndexWorkspaceDto }
  | { kind: 'cred'; key: string; item: CommandIndexCredentialDto }
  | { kind: 'command'; key: string; item: PaletteCommandItem };

const EMPTY_INDEX: CommandIndexResponse = {
  entries: [],
  credentials: [],
  workspaces: [],
  statuses: {},
  todo: {
    expiringCredentials: 0,
    pendingProposals: 0,
    openHandovers: 0,
    abnormalEntries: 0,
  },
};

// 按团队缓存命令索引，实现再次呼出 ⌘K 时零延迟打开并后台静默刷新
const commandIndexCache = new Map<string, CommandIndexResponse>();

const router = useRouter();
const dialogRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);

const query = ref('');
const indexData = ref<CommandIndexResponse>(EMPTY_INDEX);
const loading = ref(false);
const activeIndex = ref(0);
const focusZone = ref<'results' | 'actions'>('results');
const activeActionIndex = ref(0);
const probingEntryId = ref('');
const legacyOpenTarget = ref<{ entry: CommandIndexEntryDto; res: OpenEntryResponse } | null>(null);
let loadSeq = 0;

const isOpen = computed(() => appStore.searchOpen);
useDialogLayer(
  isOpen,
  dialogRef,
  () => {
    if (legacyOpenTarget.value) {
      legacyOpenTarget.value = null;
      return;
    }
    if (focusZone.value === 'actions') {
      focusZone.value = 'results';
      inputRef.value?.focus();
      return;
    }
    appStore.searchOpen = false;
  },
  { initialFocusSelector: 'input' },
);

async function fetchCommandIndex() {
  const tid = appStore.activeTeamId;
  if (!tid) {
    indexData.value = EMPTY_INDEX;
    return;
  }
  const cached = commandIndexCache.get(tid);
  if (cached) {
    indexData.value = cached;
  }
  const seq = ++loadSeq;
  loading.value = !cached;
  try {
    const res = await apiRequest<CommandIndexResponse>(`/api/teams/${tid}/command-index`);
    if (seq !== loadSeq || appStore.activeTeamId !== tid) return;
    commandIndexCache.set(tid, res);
    indexData.value = res;
  } catch {
    if (seq === loadSeq && !cached) {
      indexData.value = EMPTY_INDEX;
    }
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

watch(
  () => appStore.activeTeamId,
  () => {
    legacyOpenTarget.value = null;
    if (appStore.searchOpen) {
      void fetchCommandIndex();
    }
  },
);

watch(
  () => appStore.session.authenticated,
  (authed) => {
    if (!authed) {
      commandIndexCache.clear();
      indexData.value = EMPTY_INDEX;
    }
  },
);

watch(
  () => appStore.searchOpen,
  (open) => {
    if (open) {
      query.value = '';
      activeIndex.value = 0;
      focusZone.value = 'results';
      activeActionIndex.value = 0;
      legacyOpenTarget.value = null;
      probingEntryId.value = '';
      void fetchCommandIndex();
    }
  },
);

const searchResult = computed(() =>
  searchCommandPalette(query.value, indexData.value, {
    canEditDirectory: canEditDirectory.value,
    isGrantManager: isGrantManager.value,
    isAuditor: isAuditor.value,
    isPlatformAdmin: isPlatformAdmin.value,
    theme: appStore.theme,
    locale: locale.value,
  }),
);

// 意图模式（异常 / 即将过期 / 待办）下优先置顶动作指令；普通搜索优先置顶服务入口
const commandsFirst = computed(
  () => searchResult.value.isCommandMode || searchResult.value.intent !== 'none',
);

const flatResults = computed<FlatPaletteItem[]>(() => {
  const cmds: FlatPaletteItem[] = searchResult.value.commands.map((item) => ({
    kind: 'command',
    key: `cmd:${item.id}`,
    item,
  }));
  const ents: FlatPaletteItem[] = searchResult.value.entries.map((item) => ({
    kind: 'entry',
    key: `ent:${item.id}`,
    item,
  }));
  const wss: FlatPaletteItem[] = searchResult.value.workspaces.map((item) => ({
    kind: 'workspace',
    key: `ws:${item.id}`,
    item,
  }));
  const creds: FlatPaletteItem[] = searchResult.value.credentials.map((item) => ({
    kind: 'cred',
    key: `crd:${item.id}`,
    item,
  }));
  return commandsFirst.value
    ? [...cmds, ...ents, ...wss, ...creds]
    : [...ents, ...wss, ...creds, ...cmds];
});

const itemIndexByKey = computed(() => {
  const map = new Map<string, number>();
  flatResults.value.forEach((row, idx) => map.set(row.key, idx));
  return map;
});

const activeItem = computed<FlatPaletteItem | null>(
  () => flatResults.value[activeIndex.value] ?? flatResults.value[0] ?? null,
);

const activeEntry = computed<CommandIndexEntryDto | null>(() =>
  activeItem.value?.kind === 'entry' ? activeItem.value.item : null,
);

const quickActions = computed<EntryQuickAction[]>(() => {
  if (!activeEntry.value) return [];
  return buildEntryQuickActions(activeEntry.value, indexData.value.statuses[activeEntry.value.id]);
});

watch(query, () => {
  activeIndex.value = 0;
  focusZone.value = 'results';
  activeActionIndex.value = 0;
  legacyOpenTarget.value = null;
});

watch(flatResults, (list) => {
  if (activeIndex.value >= list.length) {
    activeIndex.value = Math.max(0, list.length - 1);
  }
  if (!activeEntry.value && focusZone.value === 'actions') {
    focusZone.value = 'results';
  }
});

function statusMeta(entryId: string): {
  tone: 'ok' | 'err' | 'muted';
  title: string;
  latencyLabel: string;
} {
  const st = indexData.value.statuses[entryId];
  if (!st) {
    return { tone: 'muted', title: '未检测状态', latencyLabel: '' };
  }
  if (isAbnormalStatus(st.state)) {
    const label =
      st.state === 'timeout'
        ? '连接超时'
        : st.state === 'tls_error'
          ? '证书异常'
          : st.state === 'http_error'
            ? `HTTP ${st.httpStatus ?? '错误'}`
            : '无法连接';
    return { tone: 'err', title: label, latencyLabel: label };
  }
  if (st.state === 'reachable' || st.state === 'redirect' || st.state === 'auth') {
    const ms = st.latencyMs !== null ? `${st.latencyMs}ms` : '可达';
    return { tone: 'ok', title: `可达 · ${ms}`, latencyLabel: ms };
  }
  return {
    tone: 'muted',
    title: st.state === 'example' ? '示例地址' : st.state === 'blocked' ? '策略跳过' : '未确认',
    latencyLabel: '',
  };
}

function scrollActiveIntoView() {
  void nextTick(() => {
    const activeEl = listRef.value?.querySelector<HTMLElement>('.cmd-item.is-active');
    activeEl?.scrollIntoView({ block: 'nearest' });
  });
}

function moveSelection(delta: number) {
  if (focusZone.value === 'actions') {
    const total = quickActions.value.length;
    if (!total) return;
    activeActionIndex.value = (activeActionIndex.value + delta + total) % total;
    return;
  }
  const total = flatResults.value.length;
  if (!total) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
  scrollActiveIntoView();
}

function toggleFocusZone() {
  if (focusZone.value === 'actions') {
    focusZone.value = 'results';
    return;
  }
  if (activeEntry.value && quickActions.value.length > 0) {
    focusZone.value = 'actions';
    activeActionIndex.value = 0;
  }
}

async function openEntryDirect(entry: CommandIndexEntryDto) {
  legacyOpenTarget.value = null;
  try {
    const res = await apiRequest<OpenEntryResponse>(`/api/entries/${entry.id}/open`, {
      method: 'POST',
    });
    if (res.isLegacyHttp) {
      legacyOpenTarget.value = { entry, res };
      return;
    }
    window.open(res.url, '_blank', 'noopener,noreferrer');
    showToast(`已打开「${entry.serviceName} · ${entry.envName}」`);
    appStore.searchOpen = false;
  } catch (err) {
    showToast(err instanceof Error ? err.message : '无法打开该入口');
  }
}

function confirmLegacyOpen() {
  if (!legacyOpenTarget.value) return;
  const { entry, res } = legacyOpenTarget.value;
  window.open(res.url, '_blank', 'noopener,noreferrer');
  showToast(`已打开「${entry.serviceName} · ${entry.envName}」`);
  legacyOpenTarget.value = null;
  appStore.searchOpen = false;
}

function goEntryDetail(entry: CommandIndexEntryDto, section?: 'runbook' | 'credentials') {
  appStore.searchOpen = false;
  void router.push({
    name: 'service-detail',
    params: { serviceId: entry.serviceId },
    query: {
      teamId: appStore.activeTeamId || undefined,
      envId: entry.envId,
      focus: entry.id,
      ...(section ? { section } : {}),
    },
  });
}

function goCredential(credId: string) {
  appStore.searchOpen = false;
  void router.push({ name: 'vault', query: { credId } });
}

function goWorkspace(wsId: string) {
  appStore.searchOpen = false;
  void router.push({ name: 'workspaces', query: { id: wsId } });
}

async function copyEntryUrl(entry: CommandIndexEntryDto) {
  const ok = await copyToClipboard(entry.url);
  showToast(
    ok
      ? `已复制「${entry.serviceName}」${entry.envName}地址`
      : '无法写入剪贴板，请进入详情页手动复制',
  );
}

async function copyEntryCard(entry: CommandIndexEntryDto) {
  const text = formatServiceEntryCardText({
    teamId: appStore.activeTeamId,
    serviceId: entry.serviceId,
    serviceName: entry.serviceName,
    envId: entry.envId,
    envName: entry.envName,
    entryLabel: entry.label,
    entryUrl: entry.url,
    groupName: entry.serviceGroup,
    ownerDisplayName: entry.ownerDisplayName,
    description: entry.serviceDesc,
    allEnvNames: entry.allEnvNames,
    origin: window.location.origin,
  });
  const ok = await copyToClipboard(text);
  showToast(
    ok
      ? `已复制「${entry.serviceName}」结构化信息`
      : '无法写入剪贴板，请进入详情页手动复制',
  );
}

async function probeEntryStatus(entry: CommandIndexEntryDto) {
  const tid = appStore.activeTeamId;
  if (!tid || probingEntryId.value === entry.id) return;
  probingEntryId.value = entry.id;
  try {
    const status = await apiRequest<EntryStatus>(
      `/api/teams/${tid}/entries/${entry.id}/status`,
      { method: 'POST' },
    );
    const nextStatuses = { ...indexData.value.statuses, [entry.id]: status };
    const abnormalCount = Object.values(nextStatuses).filter((s) => isAbnormalStatus(s.state)).length;
    const updated: CommandIndexResponse = {
      ...indexData.value,
      statuses: nextStatuses,
      todo: { ...indexData.value.todo, abnormalEntries: abnormalCount },
    };
    indexData.value = updated;
    commandIndexCache.set(tid, updated);

    // 同步回首页状态缓存，关闭命令面板后卡片状态灯立即可见最新结果
    const dirState = getTeamDirectoryState(tid);
    dirState.entryChecks[entry.id] = {
      url: entry.url,
      status,
      expiresAt: status.checkedAt + 300_000,
    };

    const meta = statusMeta(entry.id);
    showToast(`「${entry.serviceName} · ${entry.envName}」检测完成：${meta.title}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '状态检测失败');
  } finally {
    if (probingEntryId.value === entry.id) probingEntryId.value = '';
  }
}

async function runQuickAction(action: EntryQuickAction, entry: CommandIndexEntryDto) {
  if (action.id === 'open_entry') {
    await openEntryDirect(entry);
    return;
  }
  if (action.id === 'copy_url') {
    await copyEntryUrl(entry);
    return;
  }
  if (action.id === 'copy_card') {
    await copyEntryCard(entry);
    return;
  }
  if (action.id === 'view_runbook') {
    goEntryDetail(entry, 'runbook');
    return;
  }
  if (action.id === 'view_credentials') {
    goEntryDetail(entry, 'credentials');
    return;
  }
  if (action.id === 'probe_status') {
    await probeEntryStatus(entry);
    return;
  }
  if (action.id === 'open_detail') {
    goEntryDetail(entry);
  }
}

function executeBuiltinCommand(id: BuiltinCommandId) {
  appStore.searchOpen = false;
  switch (id) {
    case 'create_service':
      dispatchCommandAction('add_service');
      void router.push({ name: 'home' });
      break;
    case 'create_workspace':
      dispatchCommandAction('create_workspace');
      void router.push({ name: 'workspaces' });
      break;
    case 'view_abnormal':
      dispatchCommandAction('filter_abnormal');
      void router.push({ name: 'home' });
      break;
    case 'check_all_status':
      dispatchCommandAction('check_all_status');
      void router.push({ name: 'home' });
      break;
    case 'manage_groups':
      appStore.groupManagerModalOpen = true;
      break;
    case 'view_expiring':
      dispatchCommandAction('filter_expiring');
      void router.push({ name: 'vault' });
      break;
    case 'create_credential':
      dispatchCommandAction('create_credential');
      void router.push({ name: 'vault' });
      break;
    case 'view_pending_proposals':
      void router.push({ name: 'mcp', query: { tab: 'proposals' } });
      break;
    case 'view_open_handovers':
      void router.push({ name: 'team', query: { tab: 'handovers' } });
      break;
    case 'go_home':
      void router.push({ name: 'home' });
      break;
    case 'go_workspaces':
      void router.push({ name: 'workspaces' });
      break;
    case 'go_stars':
      void router.push({ name: 'stars' });
      break;
    case 'go_recent':
      void router.push({ name: 'recent' });
      break;
    case 'go_vault':
      void router.push({ name: 'vault' });
      break;
    case 'go_team':
      void router.push({ name: 'team' });
      break;
    case 'go_mcp':
      void router.push({ name: 'mcp' });
      break;
    case 'go_audit':
      void router.push({ name: 'audit' });
      break;
    case 'go_admin':
      void router.push({ name: 'admin' });
      break;
    case 'toggle_theme':
      toggleTheme();
      showToast(appStore.theme === 'dark' ? '已切换至深色主题' : '已切换至浅色主题');
      break;
    case 'toggle_locale':
      toggleLocale();
      showToast(locale.value === 'en-US' ? '已切换至英文界面' : '已切换至简体中文');
      break;
  }
}

async function activateSelected(withModifier = false) {
  if (legacyOpenTarget.value) {
    confirmLegacyOpen();
    return;
  }
  if (focusZone.value === 'actions' && activeEntry.value) {
    const action = quickActions.value[activeActionIndex.value] ?? quickActions.value[0];
    if (action) await runQuickAction(action, activeEntry.value);
    return;
  }
  const target = activeItem.value;
  if (!target) return;
  if (target.kind === 'entry') {
    if (withModifier) {
      goEntryDetail(target.item);
    } else {
      await openEntryDirect(target.item);
    }
  } else if (target.kind === 'workspace') {
    goWorkspace(target.item.id);
  } else if (target.kind === 'cred') {
    goCredential(target.item.id);
  } else {
    executeBuiltinCommand(target.item.id);
  }
}

function handleInputKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveSelection(1);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveSelection(-1);
    return;
  }
  if (focusZone.value === 'actions' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    moveSelection(e.key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    toggleFocusZone();
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    void activateSelected(e.metaKey || e.ctrlKey);
    return;
  }
  // 无文本选区时，按 ⌘C / Ctrl+C 直接复制当前高亮服务入口地址
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && activeEntry.value) {
    const el = inputRef.value;
    const hasSelection = el ? el.selectionStart !== el.selectionEnd : false;
    if (!hasSelection) {
      e.preventDefault();
      void copyEntryUrl(activeEntry.value);
    }
  }
}

function applyPresetQuery(preset: string) {
  query.value = preset;
  focusZone.value = 'results';
  void nextTick(() => inputRef.value?.focus());
}

const entriesSectionTitle = computed(() => {
  if (searchResult.value.intent === 'abnormal') return '当前异常入口';
  if (searchResult.value.intent === 'todo') return '待关注异常入口';
  if (!query.value.trim()) return '常用与最近访问';
  return '服务入口';
});

const commandsSectionTitle = computed(() => {
  if (searchResult.value.isCommandMode) return '可执行命令';
  if (searchResult.value.intent === 'todo') return '我的待办';
  if (searchResult.value.intent === 'abnormal') return '异常排查';
  if (searchResult.value.intent === 'expiring') return '凭据到期处理';
  return '快捷指令';
});

const credsSectionTitle = computed(() => {
  if (searchResult.value.intent === 'expiring' || searchResult.value.intent === 'todo') {
    return '本人可见的即将过期凭据';
  }
  return '获授凭据';
});
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="appStore.searchOpen" class="modal-backdrop" @click.self="appStore.searchOpen = false">
      <div
        ref="dialogRef"
        class="modal-card cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label="智能命令搜索"
      >
        <!-- 搜索输入栏 -->
        <div class="cmd-input-bar" :class="{ 'is-cmd-mode': searchResult.isCommandMode }">
          <Icon
            :name="searchResult.isCommandMode ? 'Terminal' : 'Search'"
            :size="18"
            class="cmd-input-icon"
          />
          <span v-if="searchResult.isCommandMode" class="cmd-mode-tag">命令</span>
          <input
            ref="inputRef"
            v-model="query"
            class="cmd-input"
            placeholder="搜索服务、拼音/首字母（如 ddzx、订单 测试）、异常 / 待办，或输入 > 执行命令"
            autocomplete="off"
            spellcheck="false"
            autofocus
            @keydown="handleInputKeydown"
          />
          <button
            v-if="query"
            type="button"
            class="cmd-clear-btn"
            aria-label="清空输入"
            @click="applyPresetQuery('')"
          >
            <Icon name="X" :size="14" />
          </button>
          <kbd class="cmd-kbd">Esc</kbd>
        </div>

        <!-- 空查询快捷提示胶囊，降低高级用法发现门槛 -->
        <div v-if="!query.trim()" class="cmd-preset-strip">
          <button type="button" class="cmd-preset-chip" @click="applyPresetQuery('异常')">
            <span
              class="cmd-health-dot"
              :class="indexData.todo.abnormalEntries > 0 ? 'is-err' : 'is-ok'"
            />
            异常服务
            <b v-if="indexData.todo.abnormalEntries > 0">{{ indexData.todo.abnormalEntries }}</b>
          </button>
          <button type="button" class="cmd-preset-chip" @click="applyPresetQuery('即将过期')">
            <Icon name="Clock3" :size="12" />
            即将过期
            <b v-if="indexData.todo.expiringCredentials > 0">{{ indexData.todo.expiringCredentials }}</b>
          </button>
          <button type="button" class="cmd-preset-chip" @click="applyPresetQuery('我的待办')">
            <Icon name="CheckCheck" :size="12" />
            我的待办
            <b
              v-if="
                indexData.todo.pendingProposals +
                  indexData.todo.openHandovers +
                  indexData.todo.expiringCredentials >
                0
              "
            >
              {{
                indexData.todo.pendingProposals +
                indexData.todo.openHandovers +
                indexData.todo.expiringCredentials
              }}
            </b>
          </button>
          <button type="button" class="cmd-preset-chip" @click="applyPresetQuery('> ')">
            <Icon name="Terminal" :size="12" />
            &gt; 全部命令
          </button>
        </div>

        <!-- 遗留 HTTP 安全确认条 -->
        <div v-if="legacyOpenTarget" class="cmd-legacy-banner">
          <Icon name="ShieldAlert" :size="16" />
          <div class="cmd-legacy-text">
            <b>遗留 HTTP 明文入口提醒</b>
            <span>{{ legacyOpenTarget.res.warning }}</span>
          </div>
          <button type="button" class="btn sm" @click="legacyOpenTarget = null">取消</button>
          <button type="button" class="btn primary sm" @click="confirmLegacyOpen">
            继续打开
          </button>
        </div>

        <!-- 检索结果区 -->
        <div ref="listRef" class="cmd-results" :class="{ 'is-dimmed': focusZone === 'actions' }">
          <div v-if="loading && !flatResults.length" class="empty" style="min-height: 120px">
            <span>正在加载团队索引…</span>
          </div>

          <template v-else-if="flatResults.length">
            <!-- 意图 / 命令模式：指令区置顶 -->
            <template v-if="commandsFirst && searchResult.commands.length">
              <div class="cmd-section-label">
                <span>{{ commandsSectionTitle }}</span>
                <small>{{ searchResult.commands.length }}</small>
              </div>
              <button
                v-for="cmd in searchResult.commands"
                :key="cmd.id"
                type="button"
                class="cmd-item"
                :class="{
                  'is-active':
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`cmd:${cmd.id}`),
                }"
                @mouseenter="
                  focusZone = 'results';
                  activeIndex = itemIndexByKey.get(`cmd:${cmd.id}`) ?? 0;
                "
                @click="executeBuiltinCommand(cmd.id)"
              >
                <span class="cmd-item-ico">
                  <Icon :name="cmd.icon" :size="16" />
                </span>
                <span class="cmd-item-main">
                  <b>{{ cmd.title }}</b>
                  <small>{{ cmd.subtitle }}</small>
                </span>
                <HuiBadge v-if="cmd.badgeText" :tone="cmd.badgeTone ?? 'muted'" size="sm">
                  {{ cmd.badgeText }}
                </HuiBadge>
                <kbd
                  v-if="
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`cmd:${cmd.id}`)
                  "
                  class="cmd-enter-hint"
                >
                  ↵ 执行
                </kbd>
              </button>
            </template>

            <!-- 服务入口区 -->
            <template v-if="searchResult.entries.length">
              <div class="cmd-section-label">
                <span>{{ entriesSectionTitle }}</span>
                <small>{{ searchResult.entries.length }}</small>
              </div>
              <button
                v-for="e in searchResult.entries"
                :key="e.id"
                type="button"
                class="cmd-item"
                :class="{
                  'is-active': activeIndex === itemIndexByKey.get(`ent:${e.id}`),
                }"
                @mouseenter="
                  focusZone = 'results';
                  activeIndex = itemIndexByKey.get(`ent:${e.id}`) ?? 0;
                "
                @click="openEntryDirect(e)"
              >
                <span
                  class="cmd-health-dot"
                  :class="`is-${statusMeta(e.id).tone}`"
                  :title="statusMeta(e.id).title"
                />
                <span class="logo sm" :style="{ '--brand': e.serviceColor }">
                  <Icon :name="e.serviceIcon" :size="16" />
                </span>
                <span class="cmd-item-main">
                  <b>
                    {{ e.serviceName }}
                    <span class="cmd-item-sep">·</span>
                    <span class="cmd-item-sub">{{ e.label }}</span>
                  </b>
                  <small>{{ e.host }} · {{ e.serviceGroup }}</small>
                </span>
                <span
                  v-if="statusMeta(e.id).latencyLabel"
                  class="cmd-latency"
                  :class="`is-${statusMeta(e.id).tone}`"
                >
                  {{ statusMeta(e.id).latencyLabel }}
                </span>
                <HuiBadge :tone="envBadgeTone(e.envName, e.isProduction)" size="sm" lamp>
                  {{ e.envName }}
                </HuiBadge>
                <kbd
                  v-if="focusZone === 'results' && activeIndex === itemIndexByKey.get(`ent:${e.id}`)"
                  class="cmd-enter-hint"
                >
                  ↵ 打开
                </kbd>
              </button>
            </template>

            <!-- 场景工作空间区 -->
            <template v-if="searchResult.workspaces.length">
              <div class="cmd-section-label">
                <span>场景工作空间</span>
                <small>{{ searchResult.workspaces.length }}</small>
              </div>
              <button
                v-for="w in searchResult.workspaces"
                :key="w.id"
                type="button"
                class="cmd-item"
                :class="{
                  'is-active':
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`ws:${w.id}`),
                }"
                @mouseenter="
                  focusZone = 'results';
                  activeIndex = itemIndexByKey.get(`ws:${w.id}`) ?? 0;
                "
                @click="goWorkspace(w.id)"
              >
                <span
                  class="cmd-health-dot"
                  :class="w.abnormalCount > 0 ? 'is-err' : w.entryCount > 0 ? 'is-ok' : 'is-muted'"
                />
                <span class="logo sm" :style="{ '--brand': w.color }">
                  <Icon :name="w.icon" :size="16" />
                </span>
                <span class="cmd-item-main">
                  <b>
                    {{ w.name }}
                    <span class="cmd-item-sep">·</span>
                    <span class="cmd-item-sub">{{ w.entryCount }} 个入口</span>
                  </b>
                  <small>
                    {{ w.serviceNames.slice(0, 4).join(' · ') || w.description || '场景组合工作空间' }}
                  </small>
                </span>
                <HuiBadge v-if="w.abnormalCount > 0" tone="error" size="sm">
                  {{ w.abnormalCount }} 异常
                </HuiBadge>
                <HuiBadge v-if="w.envName" :tone="envBadgeTone(w.envName, w.isProduction)" size="sm">
                  {{ w.envName }}
                </HuiBadge>
                <HuiBadge :tone="w.scope === 'team' ? 'accent' : 'muted'" size="sm">
                  {{ w.scope === 'team' ? '团队' : '个人' }}
                </HuiBadge>
                <kbd
                  v-if="focusZone === 'results' && activeIndex === itemIndexByKey.get(`ws:${w.id}`)"
                  class="cmd-enter-hint"
                >
                  ↵ 查看
                </kbd>
              </button>
            </template>

            <!-- 获授凭据区 -->
            <template v-if="searchResult.credentials.length">
              <div class="cmd-section-label">
                <span>{{ credsSectionTitle }}</span>
                <small>{{ searchResult.credentials.length }}</small>
              </div>
              <button
                v-for="c in searchResult.credentials"
                :key="c.id"
                type="button"
                class="cmd-item"
                :class="{
                  'is-active':
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`crd:${c.id}`),
                }"
                @mouseenter="
                  focusZone = 'results';
                  activeIndex = itemIndexByKey.get(`crd:${c.id}`) ?? 0;
                "
                @click="goCredential(c.id)"
              >
                <span class="token sm" :data-kind="c.kind">
                  <Icon name="KeyRound" :size="15" />
                </span>
                <span class="cmd-item-main">
                  <b>{{ c.name }}</b>
                  <small>
                    {{ CREDENTIAL_KIND_LABELS[c.kind] ?? c.kind }}
                    <template v-if="c.purpose"> · {{ c.purpose }}</template>
                  </small>
                </span>
                <HuiBadge
                  v-if="c.isExpired"
                  tone="error"
                  size="sm"
                >
                  已过期
                </HuiBadge>
                <HuiBadge
                  v-else-if="c.daysRemaining !== null && c.daysRemaining <= 7"
                  tone="warn"
                  size="sm"
                >
                  剩 {{ c.daysRemaining }} 天
                </HuiBadge>
                <HuiBadge :tone="envBadgeTone(c.envName, c.isProduction)" size="sm">
                  {{ c.envName }}
                </HuiBadge>
                <kbd
                  v-if="
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`crd:${c.id}`)
                  "
                  class="cmd-enter-hint"
                >
                  ↵ 查看
                </kbd>
              </button>
            </template>

            <!-- 普通模式下命中的快捷指令区 -->
            <template v-if="!commandsFirst && searchResult.commands.length">
              <div class="cmd-section-label">
                <span>{{ commandsSectionTitle }}</span>
                <small>{{ searchResult.commands.length }}</small>
              </div>
              <button
                v-for="cmd in searchResult.commands"
                :key="cmd.id"
                type="button"
                class="cmd-item"
                :class="{
                  'is-active':
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`cmd:${cmd.id}`),
                }"
                @mouseenter="
                  focusZone = 'results';
                  activeIndex = itemIndexByKey.get(`cmd:${cmd.id}`) ?? 0;
                "
                @click="executeBuiltinCommand(cmd.id)"
              >
                <span class="cmd-item-ico">
                  <Icon :name="cmd.icon" :size="16" />
                </span>
                <span class="cmd-item-main">
                  <b>{{ cmd.title }}</b>
                  <small>{{ cmd.subtitle }}</small>
                </span>
                <HuiBadge v-if="cmd.badgeText" :tone="cmd.badgeTone ?? 'muted'" size="sm">
                  {{ cmd.badgeText }}
                </HuiBadge>
                <kbd
                  v-if="
                    focusZone === 'results' && activeIndex === itemIndexByKey.get(`cmd:${cmd.id}`)
                  "
                  class="cmd-enter-hint"
                >
                  ↵ 执行
                </kbd>
              </button>
            </template>
          </template>

          <div v-else class="empty" style="min-height: 136px">
            <Icon name="Search" :size="26" />
            <b>未找到匹配结果</b>
            <span>
              支持中文、拼音/首字母（如 <code>ddzx</code>）、多关键词组合，或输入 <code>&gt;</code> 执行命令
            </span>
          </div>
        </div>

        <!-- 选中服务入口时的上下文「快捷操作」面板（Tab 切换键盘焦点，也可直接点击） -->
        <div
          v-if="activeEntry && quickActions.length"
          class="cmd-actions-panel"
          :class="{ 'is-focused': focusZone === 'actions' }"
        >
          <div class="cmd-actions-head">
            <span class="cmd-actions-title">快捷操作</span>
            <span class="cmd-actions-target">
              {{ activeEntry.serviceName }} · {{ activeEntry.envName }}
            </span>
            <div class="push" />
            <button type="button" class="cmd-tab-hint" @click="toggleFocusZone">
              <kbd>Tab</kbd>
              <span>{{ focusZone === 'actions' ? '返回列表' : '切换操作' }}</span>
            </button>
          </div>
          <div class="cmd-actions-grid">
            <button
              v-for="(act, idx) in quickActions"
              :key="act.id"
              type="button"
              class="cmd-action-btn"
              :class="{
                'is-active': focusZone === 'actions' && activeActionIndex === idx,
                'is-busy': act.id === 'probe_status' && probingEntryId === activeEntry.id,
              }"
              :disabled="act.id === 'probe_status' && probingEntryId === activeEntry.id"
              @mouseenter="
                if (focusZone === 'actions') activeActionIndex = idx;
              "
              @click="runQuickAction(act, activeEntry)"
            >
              <Icon
                :name="act.icon"
                :size="14"
                :class="{ 'is-refreshing': act.id === 'probe_status' && probingEntryId === activeEntry.id }"
              />
              <span class="cmd-action-label">
                {{
                  act.id === 'probe_status' && probingEntryId === activeEntry.id
                    ? '正在探测实时状态…'
                    : act.label
                }}
              </span>
              <HuiBadge v-if="act.badgeText" :tone="act.badgeTone ?? 'muted'" size="sm">
                {{ act.badgeText }}
              </HuiBadge>
              <kbd v-else-if="act.shortcut" class="cmd-kbd sm">{{ act.shortcut }}</kbd>
            </button>
          </div>
        </div>

        <!-- 底部键盘操作提示条 -->
        <footer class="cmd-footer">
          <span><kbd>↑↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> {{ activeEntry && focusZone === 'results' ? '直接打开' : '执行' }}</span>
          <span v-if="activeEntry"><kbd>Tab</kbd> 更多操作</span>
          <span v-if="activeEntry"><kbd>⌘C</kbd> 复制地址</span>
          <span v-if="activeEntry"><kbd>⌘↵</kbd> 详情</span>
          <span class="push" />
          <span class="cmd-footer-tip">输入 <code>&gt;</code> 切换命令模式</span>
        </footer>
      </div>
    </div>
  </Transition>
</template>
