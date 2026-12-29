<script setup lang="ts">
import type {
  AuditEventDto,
  CredentialSummaryDto,
  EntryDto,
  OpenEntryResponse,
  QuickLinkParam,
  RevealIntent,
  ServiceDetailDto,
  ServiceQuickLinkDto,
} from '@service-router/contracts';
import { CREDENTIAL_KIND_LABELS } from '@service-router/contracts';
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import Icon from '../components/Icon.vue';
import MarkdownEditor from '../components/MarkdownEditor.vue';
import MarkdownViewer from '../components/MarkdownViewer.vue';
import QuickQueryBar from '../components/QuickQueryBar.vue';
import RevealModal from '../components/RevealModal.vue';
import ServiceHealthPanel from '../components/ServiceHealthPanel.vue';
import ServiceIconPicker from '../components/ServiceIconPicker.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  activeTeam,
  appStore,
  canEditDirectory,
  envBadgeTone,
  formatDate,
  getTeamDirectoryState,
  isGrantManager,
  isPlatformAdmin,
  refreshServiceGroups,
  requestConfirm,
  requestStepUp,
  showToast,
  switchTeam,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { useDialogLayer } from '../utils/dialog-layer';
import {
  formatServiceDetailCardText,
  formatServiceDetailMarkdown,
  resolveServiceDetailEnv,
} from '../utils/service-copy';

const route = useRoute();
const router = useRouter();

const service = ref<ServiceDetailDto | null>(null);
const selectedEnvId = ref('');
const invalidEnvId = ref('');
const linkedCredentials = ref<CredentialSummaryDto[]>([]);
const recentEvents = ref<AuditEventDto[]>([]);
const loading = ref(false);
const artifactsLoading = ref(false);

const revealTarget = ref<CredentialSummaryDto | null>(null);
const revealIntent = ref<RevealIntent>('view');

const entryModalOpen = ref(false);
const entryModalRef = ref<HTMLElement | null>(null);
const entryForm = ref({ envId: '', label: '', url: '', icon: 'Globe' });
const entryError = ref('');

const editModalOpen = ref(false);
const editModalRef = ref<HTMLElement | null>(null);
const editForm = ref({
  name: '',
  description: '',
  groupName: '',
  icon: 'Globe',
  targetEnvId: '',
});
const editError = ref('');

const editEntryTarget = ref<EntryDto | null>(null);
const editEntryModalRef = ref<HTMLElement | null>(null);
const editEntryForm = ref({ envId: '', label: '', url: '' });
const editEntryError = ref('');
const editEntryModalOpen = computed(() => Boolean(editEntryTarget.value));

const linkCredModalOpen = ref(false);
const linkCredModalRef = ref<HTMLElement | null>(null);
const allTeamCreds = ref<CredentialSummaryDto[]>([]);
const linkCredQuery = ref('');
const linkCredSelectedIds = ref<string[]>([]);
const linkCredUsageNote = ref('');
const linkCredError = ref('');
const linkCredLoading = ref(false);

const runbookSectionRef = ref<HTMLElement | null>(null);
const credentialsSectionRef = ref<HTMLElement | null>(null);
const runbookEditing = ref(false);
const runbookDraft = ref('');
const runbookSaving = ref(false);
const runbookError = ref('');

// 参数化快捷入口编辑弹窗
const quickLinkModalOpen = ref(false);
const quickLinkModalRef = ref<HTMLElement | null>(null);
const editingQuickLinkId = ref<string | null>(null);
const quickLinkSaving = ref(false);
const quickLinkError = ref('');
const quickLinkForm = ref<{
  label: string;
  envId: string;
  urlTemplate: string;
  description: string;
  params: QuickLinkParam[];
}>({
  label: '',
  envId: '',
  urlTemplate: '',
  description: '',
  params: [],
});

let detailSeq = 0;
let artifactSeq = 0;

useDialogLayer(entryModalOpen, entryModalRef, () => {
  entryModalOpen.value = false;
});
useDialogLayer(editModalOpen, editModalRef, () => {
  editModalOpen.value = false;
});
useDialogLayer(editEntryModalOpen, editEntryModalRef, () => {
  editEntryTarget.value = null;
});
useDialogLayer(linkCredModalOpen, linkCredModalRef, () => {
  linkCredModalOpen.value = false;
});
useDialogLayer(quickLinkModalOpen, quickLinkModalRef, () => {
  quickLinkModalOpen.value = false;
});

const focusedEntryId = computed(() =>
  typeof route.query.focus === 'string' ? route.query.focus : '',
);

const currentEnv = computed(() => {
  if (!service.value || !selectedEnvId.value) return null;
  return service.value.environments.find((e) => e.envId === selectedEnvId.value) ?? null;
});

const envTabs = computed(() =>
  (service.value?.environments ?? []).map((env) => ({
    value: env.envId,
    label: `${env.envName}环境`,
    count: env.entries.length,
  })),
);

const backLabel = computed(() => {
  const tid = appStore.activeTeamId;
  const from = typeof route.query.from === 'string' ? route.query.from : '';
  const scope = from || (tid ? getTeamDirectoryState(tid).lastScope : 'home');
  if (scope === 'stars') return '返回我的收藏';
  if (scope === 'recent') return '返回最近访问';
  return '返回服务导航';
});

function goBackToDirectory() {
  const tid = appStore.activeTeamId;
  const from = typeof route.query.from === 'string' ? route.query.from : '';
  const target =
    from === 'stars' || from === 'recent' || from === 'home'
      ? from
      : tid
        ? getTeamDirectoryState(tid).lastScope
        : 'home';
  void router.push({ name: target });
}

function resolveEnvFromQuery(svc: ServiceDetailDto) {
  const selection = resolveServiceDetailEnv(svc.environments, route.query.envId);
  invalidEnvId.value = selection.invalidEnvId;
  selectedEnvId.value = selection.selectedEnvId;
  if (selection.shouldReplaceQuery && selection.selectedEnvId) {
    void router.replace({ query: { ...route.query, envId: selection.selectedEnvId } });
  }
}

function handleSelectEnv(nextEnvId: string) {
  if (!service.value) return;
  const matched = service.value.environments.find((e) => e.envId === nextEnvId);
  if (!matched) return;
  invalidEnvId.value = '';
  if (selectedEnvId.value !== matched.envId) {
    selectedEnvId.value = matched.envId;
  }
  const nextQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(route.query)) {
    if (k === 'focus' || k === 'envId') continue;
    if (typeof v === 'string') nextQuery[k] = v;
  }
  nextQuery.envId = matched.envId;
  void router.replace({ query: nextQuery });
}

async function scrollFocusedEntryIntoView() {
  const fid = focusedEntryId.value;
  if (!fid) return;
  await nextTick();
  const el = document.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(fid)}"]`);
  if (el) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduce ? 'instant' : 'smooth', block: 'center' });
  }
}

async function loadDetail() {
  const serviceId = String(route.params.serviceId || '');
  const queryTeamId = typeof route.query.teamId === 'string' ? route.query.teamId.trim() : '';
  if (queryTeamId && appStore.session.authenticated) {
    const isMember = appStore.session.teams.some((t) => t.id === queryTeamId);
    if (!isMember) {
      showToast('当前账号不属于该分享链接对应的团队，无权查看该服务');
      await router.replace({ name: 'home' });
      return;
    }
    if (appStore.activeTeamId !== queryTeamId) {
      await switchTeam(queryTeamId);
      return;
    }
  }

  const tid = appStore.activeTeamId;
  if (!tid || !serviceId) return;

  const seq = ++detailSeq;
  loading.value = !service.value || service.value.id !== serviceId;
  if (service.value?.id !== serviceId) {
    service.value = null;
    linkedCredentials.value = [];
    recentEvents.value = [];
    selectedEnvId.value = '';
    invalidEnvId.value = '';
    runbookEditing.value = false;
    runbookDraft.value = '';
    runbookError.value = '';
  }

  try {
    const fresh = await apiRequest<ServiceDetailDto>(`/api/teams/${tid}/services/${serviceId}`);
    if (seq !== detailSeq || appStore.activeTeamId !== tid) return;
    service.value = fresh;
    resolveEnvFromQuery(fresh);
    void scrollFocusedEntryIntoView();
  } catch (err) {
    if (seq !== detailSeq) return;
    showToast(err instanceof Error ? err.message : '加载服务详情失败');
    await router.replace({ name: 'home' });
  } finally {
    if (seq === detailSeq) loading.value = false;
  }
}

async function loadEnvArtifacts() {
  const tid = appStore.activeTeamId;
  const env = currentEnv.value;
  const svc = service.value;
  const seq = ++artifactSeq;

  if (!tid || !env || !svc) {
    linkedCredentials.value = [];
    recentEvents.value = [];
    artifactsLoading.value = false;
    return;
  }

  // Immediately clear stale previous-environment credentials while fetching the new environment
  linkedCredentials.value = [];
  recentEvents.value = [];
  artifactsLoading.value = true;

  try {
    const [credRes, auditRes] = await Promise.all([
      apiRequest<{ credentials: CredentialSummaryDto[] }>(
        `/api/teams/${tid}/credentials?serviceEnvId=${encodeURIComponent(env.serviceEnvId)}`,
      ),
      apiRequest<{ events: AuditEventDto[] }>(`/api/teams/${tid}/audit?limit=40`),
    ]);
    if (seq !== artifactSeq || appStore.activeTeamId !== tid || currentEnv.value?.serviceEnvId !== env.serviceEnvId) {
      return;
    }
    linkedCredentials.value = credRes.credentials;
    // 只展示能通过对象编号明确归属到当前环境的记录，避免同名或跨环境混入。
    const entryIds = new Set(env.entries.map((item) => item.id));
    const credentialIds = new Set(credRes.credentials.map((c) => c.id));
    recentEvents.value = auditRes.events
      .filter((ev) => ev.objectId && (
        (ev.objectType === 'entry' && entryIds.has(ev.objectId)) ||
        (ev.objectType === 'credential' && credentialIds.has(ev.objectId))
      ))
      .slice(0, 6);
  } finally {
    if (seq === artifactSeq) artifactsLoading.value = false;
  }
}

watch(
  () => [appStore.activeTeamId, route.params.serviceId, route.query.teamId],
  () => void loadDetail(),
  { immediate: true },
);

watch(
  () => appStore.serviceGroupsVersion,
  () => {
    if (service.value && appStore.activeTeamId) {
      void loadDetail();
    }
  },
);

watch(
  () => route.query.envId,
  () => {
    if (service.value) {
      resolveEnvFromQuery(service.value);
    }
  },
);

watch(focusedEntryId, () => {
  void scrollFocusedEntryIntoView();
});

// Single unified reactive path for env-scoped credentials & audit (no duplicate fetch on init)
watch(
  () => [appStore.activeTeamId, service.value?.id ?? '', currentEnv.value?.serviceEnvId ?? ''],
  () => {
    revealTarget.value = null;
    void loadEnvArtifacts();
  },
);

async function openEntry(e: EntryDto) {
  try {
    const res = await apiRequest<OpenEntryResponse>(`/api/entries/${e.id}/open`, {
      method: 'POST',
    });
    if (res.isLegacyHttp) {
      const ok = await requestConfirm({
        title: '遗留 HTTP 风险提示',
        message: `${res.warning}\n\n目标地址：${res.url}`,
        confirmText: '继续打开',
        tone: 'warn',
      });
      if (!ok) return;
    }
    window.open(res.url, '_blank', 'noopener,noreferrer');
    showToast(`已在新标签页打开 ${e.label}`);
    void loadEnvArtifacts();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开入口失败');
  }
}

async function toggleStar(e: EntryDto) {
  const res = await apiRequest<{ isFavorite: boolean }>(`/api/entries/${e.id}/favorite`, {
    method: 'POST',
  });
  showToast(res.isFavorite ? '已收藏该入口' : '已取消收藏');
  await loadDetail();
}

const copiedSummaryKind = ref<'' | 'text' | 'md'>('');
let copiedSummaryTimer: number | null = null;

async function copyText(text: string, label: string) {
  const ok = await copyToClipboard(text);
  if (ok) {
    showToast(`已复制${label}`);
  } else {
    showToast('无法写入剪贴板，请手动选中复制');
  }
}

function buildCurrentEnvCopyInput() {
  if (!service.value || !currentEnv.value) return null;
  const env = currentEnv.value;
  return {
    teamId: appStore.activeTeamId,
    serviceId: service.value.id,
    serviceName: service.value.name,
    groupName: service.value.groupName,
    ownerDisplayName: service.value.ownerDisplayName,
    description: service.value.description,
    tags: service.value.tags,
    envId: env.envId,
    envName: env.envName,
    entries: env.entries.map((e) => ({ label: e.label, url: e.url })),
    allEnvNames: service.value.environments.map((se) => se.envName),
    origin: window.location.origin,
  };
}

async function copyServiceSummary(kind: 'text' | 'md' = 'text') {
  const input = buildCurrentEnvCopyInput();
  if (!input) {
    showToast('请先选择有效环境后再复制服务信息');
    return;
  }
  const text =
    kind === 'md' ? formatServiceDetailMarkdown(input) : formatServiceDetailCardText(input);
  const ok = await copyToClipboard(text);
  if (ok) {
    copiedSummaryKind.value = kind;
    if (copiedSummaryTimer) window.clearTimeout(copiedSummaryTimer);
    copiedSummaryTimer = window.setTimeout(() => {
      copiedSummaryKind.value = '';
    }, 1500);
    showToast(
      kind === 'md'
        ? `已复制「${input.serviceName}」Markdown`
        : `已复制「${input.serviceName}」服务信息`,
    );
  } else {
    showToast('无法写入剪贴板，请手动选中复制');
  }
}

async function archiveService() {
  if (!appStore.activeTeamId || !service.value) return;
  const ok = await requestConfirm({
    title: `归档服务「${service.value.name}」`,
    message: '归档后服务及入口将从日常目录隐藏；共享凭据不会被删除，审计记录将永久保留。确认归档吗？',
    confirmText: '确认归档',
    tone: 'danger',
  });
  if (!ok) return;
  await apiRequest(`/api/teams/${appStore.activeTeamId}/services/${service.value.id}`, {
    method: 'DELETE',
  });
  showToast('服务已归档');
  await router.replace({ name: 'home' });
}

function openAddEntry() {
  entryError.value = '';
  entryForm.value = {
    envId: currentEnv.value?.envId || appStore.environments[0]?.id || '',
    label: '',
    url: '',
    icon: 'Globe',
  };
  entryModalOpen.value = true;
}

async function submitAddEntry() {
  if (!appStore.activeTeamId || !service.value) return;
  entryError.value = '';
  try {
    await apiRequest(`/api/teams/${appStore.activeTeamId}/services/${service.value.id}/entries`, {
      method: 'POST',
      body: entryForm.value,
    });
    entryModalOpen.value = false;
    const targetEnvId = entryForm.value.envId;
    showToast('入口已添加');
    await router.replace({ query: { ...route.query, envId: targetEnvId, focus: undefined } });
    await loadDetail();
  } catch (err) {
    entryError.value = err instanceof Error ? err.message : '添加入口失败';
  }
}

const editEnvWillMerge = computed(() => {
  if (!service.value || !currentEnv.value || !editForm.value.targetEnvId) return false;
  if (editForm.value.targetEnvId === currentEnv.value.envId) return false;
  return service.value.environments.some((e) => e.envId === editForm.value.targetEnvId);
});

function openEditService() {
  if (!service.value) return;
  editError.value = '';
  editForm.value = {
    name: service.value.name,
    description: service.value.description,
    groupName: service.value.groupName,
    icon: service.value.icon || 'Globe',
    targetEnvId: currentEnv.value?.envId || '',
  };
  editModalOpen.value = true;
}

async function submitEditService() {
  if (!appStore.activeTeamId || !service.value) return;
  editError.value = '';
  try {
    await apiRequest(`/api/teams/${appStore.activeTeamId}/services/${service.value.id}`, {
      method: 'PATCH',
      body: {
        name: editForm.value.name,
        description: editForm.value.description,
        groupName: editForm.value.groupName,
        icon: editForm.value.icon,
      },
    });
    const envChanged =
      Boolean(currentEnv.value) &&
      Boolean(editForm.value.targetEnvId) &&
      editForm.value.targetEnvId !== currentEnv.value!.envId;
    if (envChanged && currentEnv.value) {
      await apiRequest(
        `/api/teams/${appStore.activeTeamId}/services/${service.value.id}/environments/${currentEnv.value.serviceEnvId}`,
        {
          method: 'PATCH',
          body: { targetEnvId: editForm.value.targetEnvId },
        },
      );
      editModalOpen.value = false;
      showToast('服务信息与归属环境已更新');
      await router.replace({
        query: { ...route.query, envId: editForm.value.targetEnvId, focus: undefined },
      });
      await loadDetail();
      return;
    }
    editModalOpen.value = false;
    void refreshServiceGroups(appStore.activeTeamId);
    showToast('服务信息已更新');
    await loadDetail();
  } catch (err) {
    editError.value = err instanceof Error ? err.message : '保存失败';
  }
}

function openEditEntry(e: EntryDto) {
  editEntryError.value = '';
  editEntryForm.value = {
    envId: e.envId,
    label: e.label,
    url: e.url,
  };
  editEntryTarget.value = e;
}

async function submitEditEntry() {
  const target = editEntryTarget.value;
  if (!target) return;
  editEntryError.value = '';
  try {
    await apiRequest(`/api/entries/${target.id}`, {
      method: 'PATCH',
      body: {
        envId: editEntryForm.value.envId,
        label: editEntryForm.value.label.trim(),
        url: editEntryForm.value.url.trim(),
      },
    });
    const nextEnvId = editEntryForm.value.envId;
    editEntryTarget.value = null;
    showToast(nextEnvId !== target.envId ? '入口已更新并移动至目标环境' : '入口信息已更新');
    if (nextEnvId && nextEnvId !== currentEnv.value?.envId) {
      await router.replace({ query: { ...route.query, envId: nextEnvId, focus: undefined } });
    }
    await loadDetail();
  } catch (err) {
    editEntryError.value = err instanceof Error ? err.message : '更新入口失败';
  }
}

async function archiveEditingEntry() {
  const target = editEntryTarget.value;
  if (!target) return;
  const ok = await requestConfirm({
    title: `归档入口「${target.label}」`,
    message: '归档后该入口将从当前环境中隐藏，审计历史仍保留。确认归档吗？',
    confirmText: '确认归档',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    await apiRequest(`/api/entries/${target.id}`, { method: 'DELETE' });
    editEntryTarget.value = null;
    showToast('入口已归档');
    await loadDetail();
  } catch (err) {
    editEntryError.value = err instanceof Error ? err.message : '归档入口失败';
  }
}

const linkableCredentials = computed(() => {
  const env = currentEnv.value;
  if (!env) return [];
  const linkedIds = new Set(linkedCredentials.value.map((c) => c.id));
  const term = linkCredQuery.value.trim().toLowerCase();
  return allTeamCreds.value.filter((c) => {
    if (linkedIds.has(c.id)) return false;
    if (c.isProduction !== env.isProduction) return false;
    if (!term) return true;
    return [c.name, c.purpose, c.envName].join(' ').toLowerCase().includes(term);
  });
});

async function openLinkCredentialModal() {
  const tid = appStore.activeTeamId;
  if (!tid || !currentEnv.value) return;
  linkCredQuery.value = '';
  linkCredSelectedIds.value = [];
  linkCredUsageNote.value = '';
  linkCredError.value = '';
  linkCredLoading.value = true;
  linkCredModalOpen.value = true;
  try {
    const res = await apiRequest<{ credentials: CredentialSummaryDto[] }>(
      `/api/teams/${tid}/credentials`,
    );
    allTeamCreds.value = res.credentials;
  } catch (err) {
    linkCredError.value = err instanceof Error ? err.message : '加载凭据列表失败';
  } finally {
    linkCredLoading.value = false;
  }
}

function toggleLinkCred(id: string) {
  if (linkCredSelectedIds.value.includes(id)) {
    linkCredSelectedIds.value = linkCredSelectedIds.value.filter((x) => x !== id);
  } else {
    linkCredSelectedIds.value = [...linkCredSelectedIds.value, id];
  }
}

async function submitLinkCredentials() {
  const env = currentEnv.value;
  if (!env || !linkCredSelectedIds.value.length) return;
  linkCredError.value = '';
  const ok = await requestStepUp(`为当前服务环境关联 ${linkCredSelectedIds.value.length} 条凭据`);
  if (!ok) return;
  try {
    for (const credId of linkCredSelectedIds.value) {
      await apiRequest(`/api/credentials/${credId}/bindings`, {
        method: 'POST',
        body: {
          serviceEnvId: env.serviceEnvId,
          usageNote: linkCredUsageNote.value.trim(),
        },
      });
    }
    const count = linkCredSelectedIds.value.length;
    linkCredModalOpen.value = false;
    showToast(`已关联 ${count} 条凭据`);
    await loadEnvArtifacts();
    await loadDetail();
  } catch (err) {
    linkCredError.value = err instanceof Error ? err.message : '关联凭据失败';
  }
}

function triggerReveal(cred: CredentialSummaryDto, intent: RevealIntent) {
  revealIntent.value = intent;
  revealTarget.value = cred;
}

function scrollToRunbook() {
  const el = runbookSectionRef.value;
  if (!el) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduce ? 'instant' : 'smooth', block: 'start' });
}

function scrollToCredentials() {
  const el = credentialsSectionRef.value;
  if (!el) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduce ? 'instant' : 'smooth', block: 'start' });
}

const DEFAULT_PARAM_HINTS: Record<string, { label: string; placeholder: string }> = {
  orderNo: { label: '订单号', placeholder: '如：202612250001' },
  traceId: { label: '链路 ID', placeholder: '输入 TraceId' },
  txId: { label: '交易流水号', placeholder: '输入交易流水号' },
  project: { label: '项目名', placeholder: '如：pharos-deck' },
  mr: { label: 'MR 编号', placeholder: '如：128' },
  userId: { label: '用户 ID', placeholder: '输入用户 ID' },
};

const visibleEnvQuickLinks = computed<ServiceQuickLinkDto[]>(() => {
  const all = service.value?.quickLinks ?? [];
  if (!currentEnv.value) return all;
  return all.filter((q) => q.envId === null || q.envId === currentEnv.value!.envId);
});

const registeredServiceOrigins = computed(() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const env of service.value?.environments ?? []) {
    for (const en of env.entries) {
      try {
        const origin = new URL(en.url).origin;
        if (!seen.has(origin)) {
          seen.add(origin);
          out.push(origin);
        }
      } catch {
        // ignore
      }
    }
  }
  return out;
});

function syncTemplateParamsFromUrl(urlTemplate: string) {
  const re = /\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}/g;
  const names: string[] = [];
  for (const m of urlTemplate.matchAll(re)) {
    const n = m[1]!;
    if (!names.includes(n)) names.push(n);
  }
  const existingMap = new Map(quickLinkForm.value.params.map((p) => [p.name, p]));
  quickLinkForm.value.params = names.map((name) => {
    const prev = existingMap.get(name);
    if (prev) return prev;
    const hint = DEFAULT_PARAM_HINTS[name];
    return {
      name,
      label: hint?.label ?? name,
      placeholder: hint?.placeholder ?? `输入 ${name}`,
    };
  });
}

watch(
  () => quickLinkForm.value.urlTemplate,
  (tpl) => {
    if (quickLinkModalOpen.value) syncTemplateParamsFromUrl(tpl);
  },
);

function openCreateQuickLinkModal() {
  editingQuickLinkId.value = null;
  quickLinkError.value = '';
  const sampleOrigin =
    currentEnv.value?.entries[0]?.url
      ? (() => {
          try {
            return new URL(currentEnv.value!.entries[0]!.url).origin;
          } catch {
            return '';
          }
        })()
      : registeredServiceOrigins.value[0] ?? '';
  quickLinkForm.value = {
    label: '',
    envId: currentEnv.value?.envId ?? '',
    urlTemplate: sampleOrigin ? `${sampleOrigin}/detail/{orderNo}` : '',
    description: '',
    params: [],
  };
  syncTemplateParamsFromUrl(quickLinkForm.value.urlTemplate);
  quickLinkModalOpen.value = true;
}

function openEditQuickLinkModal(ql: ServiceQuickLinkDto) {
  editingQuickLinkId.value = ql.id;
  quickLinkError.value = '';
  quickLinkForm.value = {
    label: ql.label,
    envId: ql.envId ?? '',
    urlTemplate: ql.urlTemplate,
    description: ql.description,
    params: ql.params.map((p) => ({ ...p })),
  };
  quickLinkModalOpen.value = true;
}

async function submitQuickLink() {
  const tid = appStore.activeTeamId;
  if (!tid || !service.value) return;
  quickLinkError.value = '';
  quickLinkSaving.value = true;
  try {
    const payload = {
      label: quickLinkForm.value.label.trim(),
      envId: quickLinkForm.value.envId || null,
      urlTemplate: quickLinkForm.value.urlTemplate.trim(),
      description: quickLinkForm.value.description.trim(),
      params: quickLinkForm.value.params.map((p) => ({
        name: p.name,
        label: p.label.trim() || p.name,
        placeholder: p.placeholder.trim(),
      })),
    };
    if (editingQuickLinkId.value) {
      await apiRequest(`/api/teams/${tid}/quick-links/${editingQuickLinkId.value}`, {
        method: 'PATCH',
        body: payload,
      });
      showToast(`已更新快捷入口「${payload.label}」`);
    } else {
      await apiRequest(`/api/teams/${tid}/services/${service.value.id}/quick-links`, {
        method: 'POST',
        body: payload,
      });
      showToast(`已新增快捷入口「${payload.label}」`);
    }
    quickLinkModalOpen.value = false;
    getTeamDirectoryState(tid).loaded = false;
    await loadDetail();
  } catch (err) {
    quickLinkError.value = err instanceof Error ? err.message : '保存快捷入口失败';
  } finally {
    quickLinkSaving.value = false;
  }
}

async function deleteQuickLink(ql: ServiceQuickLinkDto) {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const ok = await requestConfirm({
    title: `删除参数化快捷入口「${ql.label}」`,
    message: '删除后该快捷查询模板将从服务卡片、服务详情与关联的工作空间中移除。',
    confirmText: '确认删除',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    await apiRequest(`/api/teams/${tid}/quick-links/${ql.id}`, { method: 'DELETE' });
    showToast(`已删除快捷入口「${ql.label}」`);
    getTeamDirectoryState(tid).loaded = false;
    await loadDetail();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除失败');
  }
}

watch(
  [() => service.value?.id, () => route.query.section],
  async ([svcId, section]) => {
    if (!svcId || typeof section !== 'string') return;
    await nextTick();
    if (section === 'runbook') scrollToRunbook();
    else if (section === 'credentials') scrollToCredentials();
  },
  { immediate: true },
);

function startEditRunbook() {
  if (!service.value) return;
  runbookError.value = '';
  runbookDraft.value = service.value.runbookMd ?? '';
  runbookEditing.value = true;
}

function cancelEditRunbook() {
  runbookEditing.value = false;
  runbookError.value = '';
  runbookDraft.value = service.value?.runbookMd ?? '';
}

async function saveRunbook() {
  if (!appStore.activeTeamId || !service.value) return;
  runbookError.value = '';
  runbookSaving.value = true;
  try {
    const updated = await apiRequest<ServiceDetailDto>(
      `/api/teams/${appStore.activeTeamId}/services/${service.value.id}`,
      {
        method: 'PATCH',
        body: { runbookMd: runbookDraft.value.trim() },
      },
    );
    service.value = updated;
    runbookEditing.value = false;
    showToast('服务操作说明文档已保存');
    void loadEnvArtifacts();
  } catch (err) {
    runbookError.value = err instanceof Error ? err.message : '保存操作说明文档失败';
  } finally {
    runbookSaving.value = false;
  }
}
</script>

<template>
  <div v-if="service">
    <!-- LoopForge run-approval-zh.svg Top Action Row -->
    <div class="detail-topbar">
      <button type="button" class="btn pill" @click="goBackToDirectory">
        <Icon name="ArrowLeft" :size="14" />{{ backLabel }}
      </button>
      <HuiBadge tone="muted" size="sm">{{ service.groupName }}</HuiBadge>
      <Icon name="ChevronRight" :size="14" style="color: var(--hui-tertiary)" />
      <strong style="font-size: 13px">{{ service.name }}</strong>
      <div class="push" />
      <button
        type="button"
        class="btn sop-copy-btn"
        :class="{ 'is-copied': copiedSummaryKind === 'text' }"
        :disabled="!currentEnv"
        :title="
          currentEnv
            ? '一键复制当前环境服务信息（含全部入口、分组、负责人、说明与详情链接）'
            : '请先选择有效环境后再复制服务信息'
        "
        @click="copyServiceSummary('text')"
      >
        <Icon :name="copiedSummaryKind === 'text' ? 'Check' : 'Copy'" :size="14" />
        {{ copiedSummaryKind === 'text' ? '已复制信息' : '复制服务信息' }}
      </button>
      <button
        type="button"
        class="btn sop-copy-btn"
        :class="{ 'is-copied': copiedSummaryKind === 'md' }"
        :disabled="!currentEnv"
        :title="
          currentEnv
            ? '复制为 Markdown 格式（适合粘贴至 Wiki、工单或 AI 对话）'
            : '请先选择有效环境后再复制 Markdown'
        "
        @click="copyServiceSummary('md')"
      >
        <Icon :name="copiedSummaryKind === 'md' ? 'Check' : 'FileText'" :size="14" />
        {{ copiedSummaryKind === 'md' ? '已复制 MD' : '复制 Markdown' }}
      </button>
      <button v-if="canEditDirectory" type="button" class="btn" @click="openAddEntry">
        <Icon name="Plus" :size="14" />新增入口
      </button>
      <button v-if="canEditDirectory" type="button" class="btn" @click="openEditService">
        <Icon name="Pencil" :size="14" />编辑服务
      </button>
      <button v-if="canEditDirectory" type="button" class="btn danger-outline" @click="archiveService">
        归档服务
      </button>
      <button
        v-if="currentEnv?.entries[0]"
        type="button"
        class="btn primary"
        @click="openEntry(currentEnv.entries[0])"
      >
        打开主入口<Icon name="ArrowUpRight" :size="15" />
      </button>
    </div>

    <!-- Hero Title + Status Badge -->
    <div class="row align-top" style="gap: 14px; margin-bottom: 6px">
      <span
        class="logo"
        :style="{ '--brand': service.color, width: '48px', height: '48px', borderRadius: '13px' }"
      >
        <Icon :name="service.icon" :size="26" />
      </span>
      <div style="flex: 1; min-width: 0">
        <h1>
          {{ service.name }}
          <template v-if="currentEnv"> · {{ currentEnv.envName }}环境</template>
        </h1>
        <p style="margin-top: 4px">{{ service.description || '团队登记业务系统' }}</p>
      </div>
      <HuiBadge
        v-if="currentEnv"
        :tone="envBadgeTone(currentEnv.envName, currentEnv.isProduction)"
        :lamp="currentEnv.isProduction"
        :pulse="currentEnv.isProduction"
      >
        {{ currentEnv.isProduction ? '生产环境' : `${currentEnv.envName}环境` }}
      </HuiBadge>
      <HuiBadge v-else tone="warn" lamp>待选择环境</HuiBadge>
    </div>

    <!-- LoopForge run-approval-zh.svg Metadata Pill Strip -->
    <div class="detail-meta-pills">
      <button
        type="button"
        class="meta-pill"
        title="点击复制服务编号"
        @click="copyText(service.id, '服务编号')"
      >
        <span>Service</span>
        <code>{{ service.id }}</code>
        <Icon name="Copy" :size="13" style="color: var(--hui-tertiary)" />
      </button>
      <span class="meta-pill">
        <Icon name="UsersRound" :size="13" />
        团队：{{ activeTeam?.name }}
      </span>
      <span class="meta-pill">
        <Icon name="UserRound" :size="13" />
        负责人：{{ service.ownerDisplayName }}
      </span>
      <span class="meta-pill">
        <Icon name="Layers3" :size="13" />
        共 {{ service.environments.length }} 个环境
      </span>
      <button
        v-if="service.runbookMd.trim()"
        type="button"
        class="meta-pill"
        title="跳转至服务操作说明文档"
        @click="scrollToRunbook"
      >
        <Icon name="BookOpen" :size="13" style="color: var(--hui-accent)" />
        已附操作说明文档
      </button>
    </div>

    <!-- Fixed-position Environment SlidingTabs (placed ABOVE production callout to eliminate 105px vertical jump) -->
    <div class="row detail-env-row" style="margin-bottom: 16px; flex-wrap: wrap">
      <SlidingTabs
        :model-value="selectedEnvId"
        :items="envTabs"
        @update:model-value="handleSelectEnv"
      />
      <button
        v-if="canEditDirectory && currentEnv"
        type="button"
        class="btn sm"
        title="更改当前服务所属环境"
        @click="openEditService"
      >
        <Icon name="Pencil" :size="13" />更改所属环境
      </button>
      <div class="push" />
      <small v-if="currentEnv?.entries[0]">主目标主机：{{ currentEnv.entries[0].host }}</small>
    </div>

    <!-- Invalid URL envId guard: never silently redirect to production -->
    <div v-if="invalidEnvId" class="gate-callout" role="alert">
      <div class="gate-callout-head">
        <HuiBadge tone="warn" size="sm">环境参数无效</HuiBadge>
        <strong style="font-size: 13.5px">
          链接中指定的环境（{{ invalidEnvId }}）在该服务中不存在或已变更
        </strong>
      </div>
      <p style="font-size: 12.5px; margin-bottom: 12px">
        为避免误操作到错误环境，平台不会自动回退到生产环境。请先从上方环境标签中明确选择要访问的环境：
      </p>
      <div class="row" style="gap: 8px; flex-wrap: wrap">
        <button
          v-for="env in service.environments"
          :key="env.envId"
          type="button"
          class="btn sm"
          @click="handleSelectEnv(env.envId)"
        >
          进入 {{ env.envName }}环境（{{ env.entries.length }} 个入口）
        </button>
      </div>
    </div>

    <template v-else-if="currentEnv">
      <!-- LoopForge run-approval-zh.svg Amber Gate Banner (below tabs so switcher stays anchored) -->
      <div v-if="currentEnv.isProduction" class="gate-callout">
        <div class="gate-callout-head">
          <HuiBadge tone="warn" size="sm">生产环境提示</HuiBadge>
          <strong style="font-size: 13.5px">变更入口地址或更新业务密钥前，请核对全部使用方</strong>
        </div>
        <p style="font-size: 12.5px">
          当前服务环境共登记 {{ currentEnv.entries.length }} 个访问入口、
          {{ artifactsLoading ? '…' : linkedCredentials.length }} 条你可见的关联凭据。
          所有入口打开与单字段凭据取用均会在服务端事务中强制留痕。
        </p>
      </div>

      <!-- LoopForge run-approval-zh.svg 3-Cell Summary Strip -->
      <div class="detail-summary-strip">
        <div class="detail-summary-cell">
          <small>当前环境入口</small>
          <b>{{ currentEnv.entries.length }} 个已校验地址</b>
        </div>
        <div class="detail-summary-cell">
          <small>我的可见凭据</small>
          <b>{{ artifactsLoading ? '加载中…' : `${linkedCredentials.length} 条关联凭据` }}</b>
        </div>
        <div class="detail-summary-cell">
          <small>安全跳转策略</small>
          <b>新标签直达 · noopener / noreferrer</b>
        </div>
      </div>

      <!-- Two-column layout -->
      <div class="two">
        <div>
          <section class="sheet block">
            <div class="row">
              <h2>服务入口</h2>
              <HuiBadge :tone="envBadgeTone(currentEnv.envName, currentEnv.isProduction)" size="sm">
                {{ currentEnv.envName }}
              </HuiBadge>
              <div class="push" />
              <small>{{ currentEnv.entries.length }} 个入口</small>
            </div>

            <div
              v-for="e in currentEnv.entries"
              :key="e.id"
              :data-entry-id="e.id"
              class="entry row"
              :class="{ 'is-focused': focusedEntryId === e.id }"
            >
              <span class="token"><Icon :name="e.icon" :size="18" /></span>
              <span class="title-block">
                <b>
                  {{ e.label }}
                  <HuiBadge
                    v-if="focusedEntryId === e.id"
                    tone="accent"
                    size="sm"
                    style="margin-left: 6px"
                  >
                    已定位
                  </HuiBadge>
                </b>
                <small>{{ e.url }}</small>
              </span>
              <div class="push" />
              <button
                type="button"
                class="hui-icon-btn star"
                :class="{ on: e.isFavorite }"
                :title="e.isFavorite ? '取消收藏' : '收藏入口'"
                @click="toggleStar(e)"
              >
                <Icon name="Star" :size="16" />
              </button>
              <button
                type="button"
                class="hui-icon-btn"
                title="复制地址"
                @click="copyText(e.url, '入口地址')"
              >
                <Icon name="Copy" :size="16" />
              </button>
              <button
                v-if="canEditDirectory"
                type="button"
                class="hui-icon-btn"
                title="编辑入口名称、地址或归属环境"
                @click="openEditEntry(e)"
              >
                <Icon name="Pencil" :size="15" />
              </button>
              <button type="button" class="hui-btn-soft" @click="openEntry(e)">
                打开<Icon name="ArrowUpRight" :size="13" />
              </button>
            </div>
          </section>

          <!-- 服务健康趋势、延迟曲线与近期故障历史 -->
          <ServiceHealthPanel
            v-if="currentEnv.entries[0]"
            :service-id="service.id"
            :entry-id="currentEnv.entries[0].id"
            :entry-label="currentEnv.entries[0].label"
          />

          <!-- 参数化快捷入口与跨系统联查 -->
          <section
            v-if="visibleEnvQuickLinks.length || canEditDirectory"
            class="sheet block"
          >
            <div class="row" style="margin-bottom: 10px">
              <h2>快捷查询与参数化入口</h2>
              <HuiBadge v-if="visibleEnvQuickLinks.length" tone="muted" size="sm">
                {{ visibleEnvQuickLinks.length }}
              </HuiBadge>
              <div class="push" />
              <button
                v-if="canEditDirectory"
                type="button"
                class="btn sm"
                @click="openCreateQuickLinkModal"
              >
                <Icon name="Plus" :size="13" />新增快捷模板
              </button>
            </div>

            <QuickQueryBar
              v-if="visibleEnvQuickLinks.length"
              :quick-links="visibleEnvQuickLinks"
            />
            <div v-else class="empty" style="min-height: 96px">
              <b>尚未配置参数化快捷入口</b>
              <span>
                可配置如 <code>https://host/detail/{orderNo}</code> 或
                <code>?traceId={traceId}</code>，在服务卡片与工作空间中输入单号一键联查多系统。
              </span>
            </div>

            <div
              v-if="canEditDirectory && (service.quickLinks?.length ?? 0) > 0"
              class="ql-manage-list"
            >
              <div
                v-for="ql in service.quickLinks"
                :key="ql.id"
                class="ql-manage-row"
              >
                <div class="ql-manage-main">
                  <div class="row" style="gap: 6px; margin-bottom: 2px">
                    <b>{{ ql.label }}</b>
                    <HuiBadge
                      :tone="ql.envName ? envBadgeTone(ql.envName, ql.isProduction) : 'neutral'"
                      size="sm"
                    >
                      {{ ql.envName ?? '全环境通用' }}
                    </HuiBadge>
                  </div>
                  <small :title="ql.urlTemplate">{{ ql.urlTemplate }}</small>
                </div>
                <button
                  type="button"
                  class="hui-icon-btn sm"
                  title="编辑快捷模板"
                  @click="openEditQuickLinkModal(ql)"
                >
                  <Icon name="Pencil" :size="14" />
                </button>
                <button
                  type="button"
                  class="hui-icon-btn sm"
                  title="删除快捷模板"
                  @click="deleteQuickLink(ql)"
                >
                  <Icon name="Trash2" :size="14" />
                </button>
              </div>
            </div>
          </section>

          <section ref="credentialsSectionRef" class="sheet block">
            <div class="row">
              <h2>关联凭据</h2>
              <div class="push" />
              <button
                v-if="isGrantManager"
                type="button"
                class="btn sm"
                @click="openLinkCredentialModal"
              >
                <Icon name="Link" :size="13" />关联凭据
              </button>
              <button type="button" class="text-btn" @click="router.push({ name: 'vault' })">
                前往凭据中心<Icon name="ChevronRight" :size="14" />
              </button>
            </div>

            <div v-if="artifactsLoading" class="empty" style="min-height: 115px">
              <span>正在加载当前环境的关联凭据…</span>
            </div>
            <template v-else-if="linkedCredentials.length">
              <div v-for="c in linkedCredentials" :key="c.id" class="entry row related-credential">
                <button
                  type="button"
                  class="secretname"
                  @click="router.push({ name: 'vault', query: { credId: c.id } })"
                >
                  <span class="token" :data-kind="c.kind">
                    <Icon
                      :name="
                        c.kind === 'password'
                          ? 'UserRound'
                          : c.kind === 'token'
                            ? 'Fingerprint'
                            : c.kind === 'ssh_key'
                              ? 'FileKey2'
                              : 'KeyRound'
                      "
                      :size="18"
                    />
                  </span>
                  <span class="title-block">
                    <b>{{ c.name }}</b>
                    <small>{{ CREDENTIAL_KIND_LABELS[c.kind] }} · v{{ c.currentVersion }} · {{ c.purpose || '业务凭据' }}</small>
                  </span>
                </button>
                <div class="push" />
                <HuiBadge v-if="c.myPermissions.canReveal" tone="accent" size="sm">取用</HuiBadge>
                <HuiBadge v-if="c.myPermissions.canUpdate" tone="info" size="sm">更新</HuiBadge>
                <span class="actions">
                  <button
                    v-if="c.myPermissions.canReveal"
                    type="button"
                    class="hui-icon-btn"
                    title="查看单字段"
                    :aria-label="'查看单字段 · ' + c.name"
                    @click="triggerReveal(c, 'view')"
                  >
                    <Icon name="Eye" :size="16" />
                  </button>
                  <button
                    v-if="c.myPermissions.canReveal"
                    type="button"
                    class="hui-icon-btn"
                    title="复制单字段"
                    :aria-label="'复制单字段 · ' + c.name"
                    @click="triggerReveal(c, 'copy')"
                  >
                    <Icon name="Copy" :size="16" />
                  </button>
                  <button
                    type="button"
                    class="hui-icon-btn"
                    title="凭据详情与轮换清单"
                    :aria-label="'凭据详情与轮换清单 · ' + c.name"
                    @click="router.push({ name: 'vault', query: { credId: c.id } })"
                  >
                    <Icon name="ChevronRight" :size="16" />
                  </button>
                </span>
              </div>
            </template>
            <div v-else class="empty" style="min-height: 115px">
              <Icon name="KeyRound" :size="24" />
              <b>暂无可见关联凭据</b>
              <span>仅展示当前环境下你有权访问的凭据元数据</span>
            </div>
          </section>

          <section ref="runbookSectionRef" class="sheet block runbook-card">
            <div class="runbook-head">
              <span class="runbook-head-icon">
                <Icon name="BookOpen" :size="15" />
              </span>
              <h2>服务操作说明文档</h2>
              <HuiBadge tone="accent" size="sm">Markdown</HuiBadge>
              <div class="push" />
              <template v-if="!runbookEditing">
                <button
                  v-if="service.runbookMd.trim()"
                  type="button"
                  class="btn sm"
                  title="复制 Markdown 源码"
                  @click="copyText(service.runbookMd, '操作说明 Markdown')"
                >
                  <Icon name="Copy" :size="13" />复制源码
                </button>
                <button
                  v-if="canEditDirectory"
                  type="button"
                  class="btn sm"
                  :class="{ primary: !service.runbookMd.trim() }"
                  @click="startEditRunbook"
                >
                  <Icon name="Pencil" :size="13" />{{ service.runbookMd.trim() ? '编辑文档' : '编写操作说明' }}
                </button>
              </template>
              <template v-else>
                <button type="button" class="btn sm" :disabled="runbookSaving" @click="cancelEditRunbook">
                  取消
                </button>
                <button
                  type="button"
                  class="btn primary sm"
                  :disabled="runbookSaving"
                  @click="saveRunbook"
                >
                  <Icon name="Check" :size="13" />{{ runbookSaving ? '保存中…' : '保存文档' }}
                </button>
              </template>
            </div>

            <template v-if="runbookEditing">
              <MarkdownEditor
                v-model="runbookDraft"
                :rows="12"
                placeholder="使用 Markdown 编写该服务的常用操作、部署说明、运维命令或排障手册…"
              />
              <p v-if="runbookError" class="form-error">{{ runbookError }}</p>
            </template>

            <MarkdownViewer v-else-if="service.runbookMd.trim()" :content="service.runbookMd" />

            <div v-else class="runbook-empty">
              <Icon name="BookOpen" :size="26" />
              <b>暂未编写服务操作说明文档</b>
              <span>支持 Markdown 格式，可沉淀该服务的常用操作、命令速查、发版步骤与故障排查指南（敏感密码请仍存入「关联凭据」）。</span>
              <button
                v-if="canEditDirectory"
                type="button"
                class="btn primary sm"
                style="margin-top: 4px"
                @click="startEditRunbook"
              >
                <Icon name="Pencil" :size="13" />立即编写操作说明
              </button>
            </div>
          </section>
        </div>

        <div>
          <section class="sheet block">
            <h2>服务信息</h2>
            <dl>
              <dt>负责人</dt>
              <dd>
                <span class="person">
                  <span class="avatar" :style="{ '--person': service.ownerColor }">
                    {{ service.ownerDisplayName[0] }}
                  </span>
                  {{ service.ownerDisplayName }}
                </span>
              </dd>
              <dt>所属分组</dt>
              <dd>{{ service.groupName }}</dd>
              <dt>所属团队</dt>
              <dd>{{ activeTeam?.name }}</dd>
              <dt>当前环境</dt>
              <dd>
                <HuiBadge :tone="envBadgeTone(currentEnv.envName, currentEnv.isProduction)" size="sm">
                  {{ currentEnv.envName }}
                </HuiBadge>
              </dd>
            </dl>
          </section>

          <section class="sheet block">
            <div class="row">
              <h2>最近动态</h2>
              <HuiBadge :tone="envBadgeTone(currentEnv.envName, currentEnv.isProduction)" size="sm">
                {{ currentEnv.envName }}
              </HuiBadge>
            </div>
            <p v-if="artifactsLoading" class="entry">正在加载当前环境动态…</p>
            <template v-else-if="recentEvents.length">
              <div v-for="ev in recentEvents" :key="ev.id" class="logitem">
                <span class="avatar" :style="{ '--person': ev.actorColor }">
                  {{ ev.actorDisplayName[0] }}
                </span>
                <div>
                  <b>{{ ev.actorDisplayName }}</b>　{{ ev.action }}
                  <p>{{ ev.objectLabel }}</p>
                  <small>{{ formatDate(ev.createdAt, true) }}</small>
                </div>
              </div>
            </template>
            <p v-else style="padding: 8px 0 14px">当前环境暂无近期动态</p>
          </section>
        </div>
      </div>

      <RevealModal
        :credential="revealTarget"
        :intent="revealIntent"
        :service-env-id="currentEnv.serviceEnvId"
        @close="revealTarget = null"
      />
    </template>

    <!-- Add Entry Modal -->
    <Transition name="hui-modal">
      <div v-if="entryModalOpen" class="modal-backdrop" @click.self="entryModalOpen = false">
        <div ref="entryModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="新增环境入口">
          <div class="modal-title">
            <h2>新增环境入口</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="entryModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitAddEntry">
              <label class="form-group">
                <span>所属环境</span>
                <select v-model="entryForm.envId" class="form-input" required>
                  <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                    {{ env.name }}
                  </option>
                </select>
              </label>
              <label class="form-group">
                <span>入口名称</span>
                <input
                  v-model="entryForm.label"
                  class="form-input"
                  placeholder="如 运行日志 / 管理后台 / 操作手册"
                  required
                  autofocus
                />
              </label>
              <label class="form-group">
                <span>目标地址（支持 HTTPS 及已放行的内网 HTTP）</span>
                <input
                  v-model="entryForm.url"
                  class="form-input"
                  type="url"
                  placeholder="https://logs.intra.example/orders 或 http://127.0.0.1:8080"
                  required
                />
              </label>
              <div v-if="entryError" style="margin-top: 8px">
                <p class="form-error" style="margin-top: 0">{{ entryError }}</p>
                <button
                  v-if="isPlatformAdmin && /(白名单|入口策略|网段)/.test(entryError)"
                  type="button"
                  class="text-btn"
                  style="margin-top: 4px"
                  @click="
                    entryModalOpen = false;
                    router.push({ name: 'admin', query: { tab: 'policy' } });
                  "
                >
                  前往「系统管理 → 系统设置」放行该主机 →
                </button>
              </div>
              <div class="form-footer">
                <button type="button" class="btn" @click="entryModalOpen = false">取消</button>
                <button type="submit" class="btn primary">保存入口</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Edit Service Modal -->
    <Transition name="hui-modal">
      <div v-if="editModalOpen" class="modal-backdrop" @click.self="editModalOpen = false">
        <div ref="editModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="编辑服务信息">
          <div class="modal-title">
            <h2>编辑服务信息</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="editModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitEditService">
              <label class="form-group">
                <span>服务名称</span>
                <input v-model="editForm.name" class="form-input" required autofocus />
              </label>
              <div class="form-cols">
                <label class="form-group">
                  <span>服务分组</span>
                  <select v-model="editForm.groupName" class="form-input">
                    <option v-for="g in appStore.serviceGroups" :key="g.id" :value="g.name">
                      {{ g.name }}
                    </option>
                    <option
                      v-if="
                        editForm.groupName &&
                        !appStore.serviceGroups.some((g) => g.name === editForm.groupName)
                      "
                      :value="editForm.groupName"
                    >
                      {{ editForm.groupName }}
                    </option>
                  </select>
                </label>
                <label v-if="currentEnv" class="form-group">
                  <span>当前环境归属</span>
                  <select v-model="editForm.targetEnvId" class="form-input">
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      {{ env.name }}环境{{ env.isProduction ? '（生产）' : '' }}
                    </option>
                  </select>
                </label>
              </div>
              <div v-if="editEnvWillMerge" class="hint" style="margin-bottom: 12px">
                <Icon name="Info" :size="15" />
                <span>该服务已存在所选目标环境，保存后会将当前环境的入口与兼容凭据合并至目标环境。</span>
              </div>
              <label class="form-group">
                <span>卡片简介（选填，展示在首页服务卡片）</span>
                <input v-model="editForm.description" class="form-input" maxlength="200" placeholder="一句话描述系统用途" />
              </label>
              <div class="form-group">
                <span>服务图标</span>
                <ServiceIconPicker
                  v-model="editForm.icon"
                  :target-url="currentEnv?.entries[0]?.url || service?.environments[0]?.entries[0]?.url || ''"
                  :team-id="appStore.activeTeamId"
                />
              </div>
              <p v-if="editError" class="form-error">{{ editError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" @click="editModalOpen = false">取消</button>
                <button type="submit" class="btn primary">保存修改</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Edit Entry Modal (supports changing entry environment, label, URL, or archiving) -->
    <Transition name="hui-modal">
      <div v-if="editEntryTarget" class="modal-backdrop" @click.self="editEntryTarget = null">
        <div ref="editEntryModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="编辑服务入口">
          <div class="modal-title">
            <h2>编辑服务入口</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="editEntryTarget = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitEditEntry">
              <label class="form-group">
                <span>所属环境</span>
                <select v-model="editEntryForm.envId" class="form-input" required>
                  <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                    {{ env.name }}环境{{ env.isProduction ? '（生产）' : '' }}
                  </option>
                </select>
              </label>
              <label class="form-group">
                <span>入口名称</span>
                <input v-model="editEntryForm.label" class="form-input" maxlength="40" required autofocus />
              </label>
              <label class="form-group">
                <span>目标地址</span>
                <input v-model="editEntryForm.url" class="form-input" type="url" required />
              </label>
              <p v-if="editEntryError" class="form-error">{{ editEntryError }}</p>
              <div class="form-footer">
                <button
                  type="button"
                  class="btn danger-outline"
                  style="margin-right: auto"
                  @click="archiveEditingEntry"
                >
                  归档入口
                </button>
                <button type="button" class="btn" @click="editEntryTarget = null">取消</button>
                <button type="submit" class="btn primary">保存入口</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Link Existing Credentials Modal (from Service Detail page) -->
    <Transition name="hui-modal">
      <div v-if="linkCredModalOpen" class="modal-backdrop" @click.self="linkCredModalOpen = false">
        <div ref="linkCredModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="关联已有凭据">
          <div class="modal-title">
            <h2>为「{{ service.name }} · {{ currentEnv?.envName }}」关联凭据</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="linkCredModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="hint" style="margin-bottom: 12px">
              <Icon name="ShieldCheck" :size="15" />
              <span>
                {{
                  currentEnv?.isProduction
                    ? '当前为生产环境，仅展示同团队生产环境凭据，避免与非生产凭据串用。'
                    : '当前为非生产环境，可关联同团队开发、测试、通用等全部非生产环境凭据。'
                }}
              </span>
            </div>
            <div class="form-group">
              <span>选择要关联的凭据（已选 {{ linkCredSelectedIds.length }} 条）</span>
              <div class="scope-picker">
                <div class="scope-picker-search">
                  <Icon name="Search" :size="14" style="color: var(--hui-tertiary)" />
                  <input v-model="linkCredQuery" type="search" placeholder="搜索凭据名称、用途或环境…" />
                </div>
                <div class="scope-picker-list">
                  <div v-if="linkCredLoading" class="scope-picker-empty">加载凭据列表中…</div>
                  <div v-else-if="!linkableCredentials.length" class="scope-picker-empty">
                    暂无可新增关联的兼容凭据
                  </div>
                  <label
                    v-for="c in linkableCredentials"
                    :key="c.id"
                    class="scope-picker-item"
                  >
                    <input
                      type="checkbox"
                      :checked="linkCredSelectedIds.includes(c.id)"
                      @change="toggleLinkCred(c.id)"
                    />
                    <span style="flex: 1; min-width: 0">
                      <b style="font-weight: 500">{{ c.name }}</b>
                      <small v-if="c.purpose" style="margin-left: 6px">{{ c.purpose }}</small>
                    </span>
                    <HuiBadge :tone="envBadgeTone(c.envName, c.isProduction)" size="sm">
                      {{ c.envName }}
                    </HuiBadge>
                  </label>
                </div>
              </div>
            </div>
            <label class="form-group">
              <span>使用说明（选填）</span>
              <input
                v-model="linkCredUsageNote"
                class="form-input"
                maxlength="200"
                placeholder="例如：后台管理员账号 / 对账接口调用"
              />
            </label>
            <p v-if="linkCredError" class="form-error">{{ linkCredError }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="linkCredModalOpen = false">取消</button>
              <button
                type="button"
                class="btn primary"
                :disabled="!linkCredSelectedIds.length"
                @click="submitLinkCredentials"
              >
                确认关联 ({{ linkCredSelectedIds.length }})
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- 新增 / 编辑参数化快捷入口弹窗 -->
    <Transition name="hui-modal">
      <div v-if="quickLinkModalOpen" class="modal-backdrop" @click.self="quickLinkModalOpen = false">
        <div
          ref="quickLinkModalRef"
          class="modal-card wide-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="editingQuickLinkId ? '编辑参数化快捷入口' : '新增参数化快捷入口'"
        >
          <div class="modal-title">
            <h2>{{ editingQuickLinkId ? '编辑参数化快捷入口' : '新增参数化快捷入口' }}</h2>
            <button
              type="button"
              class="hui-icon-btn"
              aria-label="关闭"
              @click="quickLinkModalOpen = false"
            >
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="hint" style="margin-bottom: 14px">
              <Icon name="ShieldCheck" :size="16" />
              <span>
                仅限使用本团队已登记的内网主机，路径与查询参数自动编码；严禁将密码、令牌或密钥作为 URL 参数。
              </span>
            </div>
            <form @submit.prevent="submitQuickLink">
              <div class="form-cols">
                <label class="form-group">
                  <span>快捷入口名称</span>
                  <input
                    v-model="quickLinkForm.label"
                    class="form-input"
                    maxlength="32"
                    placeholder="如：订单详情、查询日志、链路追踪、对账"
                    required
                    autofocus
                  />
                </label>
                <label class="form-group">
                  <span>适用环境</span>
                  <select v-model="quickLinkForm.envId" class="form-input">
                    <option value="">全环境通用</option>
                    <option v-for="env in appStore.environments" :key="env.id" :value="env.id">
                      仅 {{ env.name }}环境
                    </option>
                  </select>
                </label>
              </div>

              <label class="form-group">
                <span>动态 URL 模板（使用 <code>{param}</code> 标记参数）</span>
                <input
                  v-model="quickLinkForm.urlTemplate"
                  class="form-input"
                  maxlength="512"
                  placeholder="https://log.intra.example/search?traceId={traceId}"
                  required
                />
              </label>

              <div v-if="registeredServiceOrigins.length" class="row" style="gap: 6px; flex-wrap: wrap; margin: -6px 0 12px">
                <small style="color: var(--hui-muted)">本服务已登记地址：</small>
                <button
                  v-for="orig in registeredServiceOrigins"
                  :key="orig"
                  type="button"
                  class="ql-chip"
                  @click="quickLinkForm.urlTemplate = `${orig}/detail/{orderNo}`"
                >
                  {{ orig }}
                </button>
              </div>

              <div v-if="quickLinkForm.params.length" class="form-group">
                <span>已识别参数（可自定义输入提示文案）</span>
                <div
                  v-for="p in quickLinkForm.params"
                  :key="p.name"
                  class="ql-param-grid"
                >
                  <code>{{ '{' + p.name + '}' }}</code>
                  <input
                    v-model="p.label"
                    class="form-input"
                    maxlength="24"
                    placeholder="参数名（如：订单号）"
                    required
                  />
                  <input
                    v-model="p.placeholder"
                    class="form-input"
                    maxlength="60"
                    placeholder="输入提示（如：202612250001）"
                  />
                </div>
              </div>

              <label class="form-group">
                <span>补充说明（选填）</span>
                <input
                  v-model="quickLinkForm.description"
                  class="form-input"
                  maxlength="120"
                  placeholder="如：按订单号直达对应履约与日志查询页"
                />
              </label>

              <p v-if="quickLinkError" class="form-error">{{ quickLinkError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" @click="quickLinkModalOpen = false">取消</button>
                <button type="submit" class="btn primary" :disabled="quickLinkSaving">
                  {{ quickLinkSaving ? '保存中…' : '保存快捷模板' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>
  </div>
  <div v-else-if="loading" class="empty">加载中…</div>
</template>
