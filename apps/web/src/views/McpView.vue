<script setup lang="ts">
import type {
  McpConnectionDto,
  McpLogDto,
  McpProposalDto,
  McpProposalKind,
  McpToolName,
} from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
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
  clearAllTeamDirectoryCache,
  envBadgeTone,
  formatDate,
  getGroupColor,
  loadTeamContext,
  refreshServiceGroups,
  requestStepUp,
  showToast,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { useDialogLayer } from '../utils/dialog-layer';

const TOOL_CATALOG: Array<{
  id: McpToolName;
  label: string;
  desc: string;
  icon: string;
  badgeText: string;
  badgeTone: 'info' | 'warn' | 'accent';
  tags: string[];
  defaultEnabled: boolean;
  requiresDirEdit?: boolean;
  sampleArgs: Record<string, unknown>;
}> = [
  {
    id: 'search_services',
    label: '搜索服务',
    desc: '按关键词、分组与环境查找当前团队的服务列表、摘要、是否已有操作文档及环境。',
    icon: 'Search',
    badgeText: '默认只读',
    badgeTone: 'info',
    tags: ['目录查询', '团队隔离'],
    defaultEnabled: true,
    sampleArgs: { query: '', limit: 50 },
  },
  {
    id: 'get_service',
    label: '查看服务详情与文档',
    desc: '按服务编号查询全部或指定环境的入口地址、Markdown 操作说明文档、负责人及最新状态。',
    icon: 'Link2',
    badgeText: '默认只读',
    badgeTone: 'info',
    tags: ['入口地址', '操作文档'],
    defaultEnabled: true,
    sampleArgs: { id: 'svc_xxx' },
  },
  {
    id: 'check_service_status',
    label: '查询服务存活状态',
    desc: '读取或实时检测当前团队服务的入口存活状态，支持按服务、环境、分组或仅异常筛选。',
    icon: 'Radio',
    badgeText: '默认只读',
    badgeTone: 'info',
    tags: ['存活探测', '异常排查'],
    defaultEnabled: true,
    sampleArgs: { onlyAbnormal: false, refresh: false },
  },
  {
    id: 'list_service_groups',
    label: '查询服务分组',
    desc: '列出当前团队全部自定义服务分组的名称、编号、色标、排序值与所含服务数量。',
    icon: 'Layers3',
    badgeText: '默认只读',
    badgeTone: 'info',
    tags: ['分组清单', '团队隔离'],
    defaultEnabled: true,
    sampleArgs: {},
  },
  {
    id: 'update_service',
    label: '编辑服务与文档',
    desc: '直接更新服务名称、分组、摘要、Markdown 操作说明文档、标签及非生产入口；修改生产入口或移动服务环境自动转入网页审批。',
    icon: 'Pencil',
    badgeText: '分级审批',
    badgeTone: 'accent',
    tags: ['目录维护者', '高危进审批'],
    defaultEnabled: false,
    requiresDirEdit: true,
    sampleArgs: {
      id: 'svc_xxx',
      description: '一句话摘要',
      runbookMd: '## 常用操作\n\n- 健康检查与日志查看说明',
    },
  },
  {
    id: 'manage_service_group',
    label: '管理服务分组',
    desc: '新增分组、改名（级联同步服务）与改色调序直接生效；删除分组自动生成待审建议，经网页二次验证确认后迁移并删除。',
    icon: 'FolderOpen',
    badgeText: '分级审批',
    badgeTone: 'accent',
    tags: ['目录维护者', '删除进审批'],
    defaultEnabled: false,
    requiresDirEdit: true,
    sampleArgs: {
      action: 'create',
      name: '数据中台',
      color: '#0ea5e9',
    },
  },
  {
    id: 'list_expiring_credentials',
    label: '到期提醒',
    desc: '仅返回本人可见的凭据名称、类型、环境与剩余天数，绝不返回密码或密钥。',
    icon: 'Clock3',
    badgeText: '按需开启',
    badgeTone: 'warn',
    tags: ['仅元数据', '零明文'],
    defaultEnabled: false,
    sampleArgs: { days: 7 },
  },
  {
    id: 'propose_service',
    label: '建议新增服务',
    desc: '提交名称、环境和地址进入待确认列表，须在网页端核对并经二次验证后才入库。',
    icon: 'Plus',
    badgeText: '需网页审批',
    badgeTone: 'accent',
    tags: ['目录维护者', '人工门禁'],
    defaultEnabled: false,
    requiresDirEdit: true,
    sampleArgs: {
      name: '发布看板',
      url: 'https://release.intra.example',
      env: '测试',
    },
  },
  {
    id: 'get_proposal_status',
    label: '查询建议进度',
    desc: '按建议编号查看本人提交的服务登记建议处理结果（待确认 / 已同意 / 已拒绝）。',
    icon: 'ListChecks',
    badgeText: '默认只读',
    badgeTone: 'info',
    tags: ['本人可见', '状态查询'],
    defaultEnabled: true,
    sampleArgs: { id: 'SR-001' },
  },
];

const route = useRoute();
const tab = ref<'tools' | 'proposals' | 'processed' | 'tokens' | 'logs'>('tools');

watch(
  () => route.query.tab,
  (val) => {
    if (val === 'tools' || val === 'proposals' || val === 'processed' || val === 'tokens' || val === 'logs') {
      tab.value = val;
    }
  },
  { immediate: true },
);
const searchQ = ref('');
const connections = ref<McpConnectionDto[]>([]);
const proposals = ref<McpProposalDto[]>([]);
const logs = ref<McpLogDto[]>([]);
let mcpLoadSeq = 0;

const enabledTools = ref<Set<McpToolName>>(
  new Set([
    'search_services',
    'get_service',
    'check_service_status',
    'list_service_groups',
    'get_proposal_status',
  ]),
);

const editingConn = ref<McpConnectionDto | null>(null);
const editConnModalRef = ref<HTMLElement | null>(null);
const editingConnTools = ref<Set<McpToolName>>(new Set());
const savingConnTools = ref(false);
const editConnModalOpen = computed(() => Boolean(editingConn.value));

const testingTool = ref<(typeof TOOL_CATALOG)[number] | null>(null);
const toolModalRef = ref<HTMLElement | null>(null);
const toolArgsText = ref('{}');
const toolOutputText = ref('');
const toolRunning = ref(false);

const tokenModalOpen = ref(false);
const tokenModalRef = ref<HTMLElement | null>(null);
const tokenForm = ref<{ clientName: string; ttlHours: number | null }>({
  clientName: '本地 AI 客户端',
  ttlHours: 24,
});
const issuedToken = ref<{ token: string; clientName: string; expiresAt: number | null } | null>(
  null,
);
const showFullToken = ref(false);

const testingModalOpen = computed(() => Boolean(testingTool.value));
useDialogLayer(testingModalOpen, toolModalRef, () => {
  testingTool.value = null;
});
useDialogLayer(tokenModalOpen, tokenModalRef, () => {
  tokenModalOpen.value = false;
  showFullToken.value = false;
});
useDialogLayer(editConnModalOpen, editConnModalRef, () => {
  editingConn.value = null;
});

watch(tokenModalOpen, (open) => {
  if (!open) showFullToken.value = false;
});

const endpointUrl = computed(() => `${window.location.origin}/mcp`);

const pendingProposals = computed(() => proposals.value.filter((p) => p.status === 'pending'));
const processedProposals = computed(() => proposals.value.filter((p) => p.status !== 'pending'));

const mcpTabs = computed(() => [
  { value: 'tools', label: '工具清单', count: TOOL_CATALOG.length },
  { value: 'proposals', label: '待确认', count: pendingProposals.value.length },
  { value: 'processed', label: '已处理', count: processedProposals.value.length },
  {
    value: 'tokens',
    label: '接入令牌',
    count: connections.value.filter(
      (c) => !c.revokedAt && (c.expiresAt === null || c.expiresAt > Date.now()),
    ).length,
  },
  { value: 'logs', label: '调用记录', count: logs.value.length },
]);

const filteredTools = computed(() => {
  const q = searchQ.value.trim().toLowerCase();
  if (!q) return TOOL_CATALOG;
  return TOOL_CATALOG.filter((t) =>
    `${t.label} ${t.id} ${t.desc} ${t.tags.join(' ')}`.toLowerCase().includes(q),
  );
});

const processedPage = ref(1);
const processedPageSize = ref(10);
const pagedProcessedProposals = computed(() => {
  const maxPage = Math.max(1, Math.ceil(processedProposals.value.length / processedPageSize.value));
  const safe = Math.min(processedPage.value, maxPage);
  const start = (safe - 1) * processedPageSize.value;
  return processedProposals.value.slice(start, start + processedPageSize.value);
});

const logPage = ref(1);
const logPageSize = ref(20);
const pagedLogs = computed(() => {
  const maxPage = Math.max(1, Math.ceil(logs.value.length / logPageSize.value));
  const safe = Math.min(logPage.value, maxPage);
  const start = (safe - 1) * logPageSize.value;
  return logs.value.slice(start, start + logPageSize.value);
});

async function loadAll() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  const seq = ++mcpLoadSeq;
  const [cRes, pRes, lRes] = await Promise.all([
    apiRequest<{ connections: McpConnectionDto[] }>(`/api/teams/${tid}/mcp/connections`),
    apiRequest<{ proposals: McpProposalDto[] }>(`/api/teams/${tid}/mcp/proposals`),
    apiRequest<{ logs: McpLogDto[] }>(`/api/teams/${tid}/mcp/logs`),
  ]);
  if (seq !== mcpLoadSeq || appStore.activeTeamId !== tid) return;
  connections.value = cRes.connections;
  proposals.value = pRes.proposals;
  logs.value = lRes.logs;
}

watch(
  () => appStore.activeTeamId,
  () => {
    connections.value = [];
    proposals.value = [];
    logs.value = [];
    processedPage.value = 1;
    logPage.value = 1;
    void loadAll();
  },
  { immediate: true },
);

function setToolEnabled(id: McpToolName, enabled: boolean) {
  const meta = TOOL_CATALOG.find((t) => t.id === id);
  if (meta?.requiresDirEdit && !canEditDirectory.value) return;
  const next = new Set(enabledTools.value);
  if (enabled) next.add(id);
  else next.delete(id);
  enabledTools.value = next;
}

function openEditConnTools(conn: McpConnectionDto) {
  editingConn.value = conn;
  editingConnTools.value = new Set(conn.allowedTools);
}

function toggleEditingConnTool(id: McpToolName, enabled: boolean) {
  const meta = TOOL_CATALOG.find((t) => t.id === id);
  if (meta?.requiresDirEdit && !canEditDirectory.value) return;
  const next = new Set(editingConnTools.value);
  if (enabled) next.add(id);
  else next.delete(id);
  editingConnTools.value = next;
}

async function saveEditingConnTools() {
  if (!editingConn.value) return;
  if (editingConnTools.value.size === 0) {
    showToast('请至少保留一个允许的工具');
    return;
  }
  savingConnTools.value = true;
  try {
    await apiRequest(`/api/mcp/connections/${editingConn.value.id}/tools`, {
      method: 'PATCH',
      body: { allowedTools: Array.from(editingConnTools.value) },
    });
    editingConn.value = null;
    showToast('已更新该令牌的工具权限，现有客户端无需重新配置即可生效');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '更新令牌权限失败');
  } finally {
    savingConnTools.value = false;
  }
}

function openToolTest(tool: (typeof TOOL_CATALOG)[number]) {
  testingTool.value = tool;
  const args =
    tool.id === 'get_proposal_status' && proposals.value[0]
      ? { id: proposals.value[0].code }
      : tool.sampleArgs;
  toolArgsText.value = JSON.stringify(args, null, 2);
  toolOutputText.value = '';
}

async function runToolTest() {
  if (!appStore.activeTeamId || !testingTool.value) return;
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(toolArgsText.value);
  } catch {
    toolOutputText.value = 'JSON 格式无效';
    return;
  }
  toolRunning.value = true;
  try {
    const res = await apiRequest<{ isError: boolean; data: Record<string, unknown> }>(
      `/api/teams/${appStore.activeTeamId}/mcp/test`,
      {
        method: 'POST',
        body: {
          tool: testingTool.value.id,
          args,
          allowedTools: Array.from(enabledTools.value),
        },
      },
    );
    toolOutputText.value = JSON.stringify(res.data, null, 2);
    if (
      (testingTool.value.id === 'update_service' ||
        testingTool.value.id === 'manage_service_group') &&
      !res.isError
    ) {
      clearAllTeamDirectoryCache();
      await refreshServiceGroups(appStore.activeTeamId);
    }
    await loadAll();
    await loadTeamContext(appStore.activeTeamId);
  } catch (err) {
    toolOutputText.value = err instanceof Error ? err.message : '调用失败';
  } finally {
    toolRunning.value = false;
  }
}

async function createToken() {
  if (!appStore.activeTeamId) return;
  try {
    const res = await apiRequest<{ connection: McpConnectionDto; accessToken: string }>(
      `/api/teams/${appStore.activeTeamId}/mcp/connections`,
      {
        method: 'POST',
        body: {
          clientName: tokenForm.value.clientName.trim(),
          ttlHours: tokenForm.value.ttlHours === null ? null : Number(tokenForm.value.ttlHours),
          allowedTools: Array.from(enabledTools.value),
        },
      },
    );
    issuedToken.value = {
      token: res.accessToken,
      clientName: res.connection.clientName,
      expiresAt: res.connection.expiresAt,
    };
    showFullToken.value = false;
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '生成令牌失败');
  }
}

function buildClientConfig(token: string) {
  return JSON.stringify(
    {
      mcpServers: {
        pharosdeck: {
          type: 'streamable-http',
          url: endpointUrl.value,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}

async function copyConfig(token: string) {
  const ok = await copyToClipboard(buildClientConfig(token));
  if (ok) {
    showToast('已复制完整 Streamable HTTP 客户端配置，请妥善保管访问令牌');
  } else {
    showFullToken.value = true;
    showToast('浏览器限制自动写入剪贴板，已展开完整配置，请手动全选复制');
  }
}

async function revokeConnection(connId: string) {
  await apiRequest(`/api/mcp/connections/${connId}`, { method: 'DELETE' });
  showToast('已撤销该 MCP 接入令牌');
  await loadAll();
}

function proposalKindMeta(kind?: McpProposalKind): {
  label: string;
  tone: 'info' | 'warn' | 'error';
  approveText: string;
} {
  if (kind === 'update_prod_entry') {
    return { label: '变更生产入口', tone: 'error', approveText: '核对并执行生产变更' };
  }
  if (kind === 'move_service_env') {
    return { label: '移动服务环境', tone: 'warn', approveText: '核对并迁移环境' };
  }
  if (kind === 'delete_service_group') {
    return { label: '删除服务分组', tone: 'error', approveText: '核对并执行删除' };
  }
  return { label: '新增服务', tone: 'info', approveText: '核对并同意添加' };
}

async function reviewProposal(p: McpProposalDto, decision: 'approve' | 'reject') {
  const meta = proposalKindMeta(p.kind);
  if (decision === 'approve') {
    const ok = await requestStepUp(
      `确认执行 MCP ${meta.label}建议「${p.serviceName}」`,
    );
    if (!ok) return;
  }
  try {
    await apiRequest(`/api/mcp/proposals/${p.id}/review`, {
      method: 'POST',
      body: { decision },
    });
    showToast(decision === 'approve' ? `已同意并执行${meta.label}` : '已拒绝该 MCP 建议');
    if (decision === 'approve') {
      clearAllTeamDirectoryCache();
    }
    await loadAll();
    if (appStore.activeTeamId) {
      await loadTeamContext(appStore.activeTeamId);
      if (decision === 'approve') {
        await refreshServiceGroups(appStore.activeTeamId);
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '处理失败');
  }
}
</script>

<template>
  <div>
    <!-- LoopForge mcp.css Page Heading -->
    <div class="pagebar">
      <div>
        <h1>MCP 接入</h1>
        <p>通过内置 Streamable HTTP（<code>{{ endpointUrl }}</code>）让获准的 AI 客户端检索服务目录与分组、查询服务存活状态、批量编辑服务与 Markdown 操作文档、增删改自定义分组、核对到期凭据摘要或提交服务建议。</p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <button type="button" class="btn" @click="loadAll">
          <Icon name="RotateCw" :size="14" />刷新
        </button>
        <button
          v-if="activeTeam?.mcpEnabled"
          type="button"
          class="btn primary"
          @click="
            issuedToken = null;
            tokenModalOpen = true;
          "
        >
          <Icon name="Plug" :size="15" />生成客户端配置
        </button>
      </div>
    </div>

    <!-- LoopForge mcp.css Unified Toolbar: status · SlidingTabs · Search -->
    <div class="mcp-toolbar">
      <HuiBadge
        :tone="activeTeam?.mcpEnabled ? 'success' : 'muted'"
        :lamp="activeTeam?.mcpEnabled"
        :pulse="activeTeam?.mcpEnabled"
      >
        {{ activeTeam?.mcpEnabled ? 'Streamable HTTP 已启用' : '团队未启用 MCP' }}
      </HuiBadge>

      <SlidingTabs
        :model-value="tab"
        :items="mcpTabs"
        @update:model-value="tab = $event as 'tools' | 'proposals' | 'processed' | 'tokens' | 'logs'"
      />

      <label v-if="tab === 'tools'" class="mcp-search">
        <Icon name="Search" :size="15" />
        <input v-model="searchQ" type="search" placeholder="筛选 MCP 工具…" />
      </label>
    </div>

    <Transition name="hui-view" mode="out-in">
    <!-- LoopForge mcp.css 3-Column Market Card Grid -->
    <div v-if="tab === 'tools'" key="mcp-tools" class="mcp-market-grid">
      <article v-for="t in filteredTools" :key="t.id" class="mcp-market-card">
        <div class="mcp-card-head">
          <span class="mcp-card-logo"><Icon :name="t.icon" :size="18" /></span>
          <div>
            <h3>{{ t.label }}</h3>
            <small>{{ t.id }}</small>
          </div>
          <HuiBadge :tone="t.badgeTone" size="sm">{{ t.badgeText }}</HuiBadge>
        </div>

        <p>{{ t.desc }}</p>

        <div class="row" style="gap: 6px; flex-wrap: wrap">
          <HuiBadge v-for="tag in t.tags" :key="tag" tone="muted" size="sm">{{ tag }}</HuiBadge>
        </div>

        <div class="mcp-card-actions">
          <template v-if="t.defaultEnabled">
            <HuiBadge tone="success" size="sm" icon="Check">已启用</HuiBadge>
          </template>
          <template v-else-if="t.requiresDirEdit && !canEditDirectory">
            <small>需目录维护权限</small>
          </template>
          <template v-else>
            <HuiSwitch
              :model-value="enabledTools.has(t.id)"
              :label="enabledTools.has(t.id) ? '已允许' : '未开启'"
              :aria-label="`${t.label}（${t.id}）工具开关`"
              @update:model-value="setToolEnabled(t.id, $event)"
            />
          </template>
          <div class="push" />
          <button
            type="button"
            class="hui-btn-soft"
            :disabled="!activeTeam?.mcpEnabled"
            @click="openToolTest(t)"
          >
            <Icon name="Play" :size="12" />在线试用
          </button>
        </div>
      </article>
    </div>

    <!-- Pending Proposals Tab (strictly pending items only, matches 待确认 count) -->
    <div v-else-if="tab === 'proposals'" key="mcp-proposals">
      <div v-if="!pendingProposals.length" class="empty sheet">
        <Icon name="Inbox" :size="30" />
        <b>暂无待确认的服务建议</b>
        <span>开启「建议新增服务」后，AI 客户端提交的建议将在此等待网页端人工核对确认。</span>
        <button
          v-if="processedProposals.length"
          type="button"
          class="btn sm"
          style="margin-top: 8px"
          @click="tab = 'processed'"
        >
          查看 {{ processedProposals.length }} 条已处理历史
        </button>
      </div>
      <div
        v-for="p in pendingProposals"
        :key="p.id"
        class="gate-callout"
      >
        <div class="row" style="margin-bottom: 8px; flex-wrap: wrap">
          <HuiBadge tone="warn" size="sm" lamp pulse>待人工核对确认</HuiBadge>
          <HuiBadge :tone="proposalKindMeta(p.kind).tone" size="sm">
            {{ proposalKindMeta(p.kind).label }}
          </HuiBadge>
          <strong style="font-size: 15px">{{ p.serviceName }}</strong>
          <HuiBadge v-if="p.kind !== 'delete_service_group'" :tone="envBadgeTone(p.envName)" size="sm">
            {{ p.envName }}
          </HuiBadge>
          <small>{{ p.code }} · 提交人：{{ p.submittedByDisplayName }} · {{ formatDate(p.createdAt, true) }}</small>
          <div class="push" />
          <template v-if="canEditDirectory">
            <button type="button" class="btn sm" @click="reviewProposal(p, 'reject')">拒绝</button>
            <button type="button" class="btn primary sm" @click="reviewProposal(p, 'approve')">
              {{ proposalKindMeta(p.kind).approveText }}
            </button>
          </template>
        </div>
        <p style="font-size: 13px">
          <template v-if="p.entryUrl">目标地址：<code>{{ p.entryUrl }}</code> · </template>
          {{ p.kind === 'delete_service_group' ? '迁入/目标分组：' : '分组：' }}<span class="grp-dot" :style="{ background: getGroupColor(p.groupName), display: 'inline-block', verticalAlign: 'middle', marginRight: '4px' }" />{{ p.groupName }}
        </p>
        <p v-if="p.description" style="font-size: 12.5px; margin-top: 4px">{{ p.description }}</p>
      </div>
    </div>

    <!-- Processed Proposals History Tab -->
    <div v-else-if="tab === 'processed'" key="mcp-processed">
      <div v-if="!processedProposals.length" class="empty sheet">
        <Icon name="Inbox" :size="30" />
        <b>暂无已处理的服务建议记录</b>
        <span>已同意或已拒绝的历史建议将归档展示在此处。</span>
      </div>
      <div
        v-for="p in pagedProcessedProposals"
        :key="p.id"
        class="sheet block"
      >
        <div class="row" style="margin-bottom: 8px; flex-wrap: wrap">
          <HuiBadge :tone="p.status === 'approved' ? 'success' : 'error'" size="sm">
            {{ p.status === 'approved' ? '已同意执行' : '已拒绝' }}
          </HuiBadge>
          <HuiBadge :tone="proposalKindMeta(p.kind).tone" size="sm">
            {{ proposalKindMeta(p.kind).label }}
          </HuiBadge>
          <strong style="font-size: 15px">{{ p.serviceName }}</strong>
          <HuiBadge v-if="p.kind !== 'delete_service_group'" :tone="envBadgeTone(p.envName)" size="sm">
            {{ p.envName }}
          </HuiBadge>
          <small>
            {{ p.code }} · 提交人：{{ p.submittedByDisplayName }}
            <template v-if="p.reviewedByDisplayName"> · 审批人：{{ p.reviewedByDisplayName }}</template>
            · {{ formatDate(p.reviewedAt ?? p.createdAt, true) }}
          </small>
        </div>
        <p style="font-size: 13px">
          <template v-if="p.entryUrl">目标地址：<code>{{ p.entryUrl }}</code> · </template>
          {{ p.kind === 'delete_service_group' ? '迁入/目标分组：' : '分组：' }}<span class="grp-dot" :style="{ background: getGroupColor(p.groupName), display: 'inline-block', verticalAlign: 'middle', marginRight: '4px' }" />{{ p.groupName }}
        </p>
        <p v-if="p.description" style="font-size: 12.5px; margin-top: 4px">{{ p.description }}</p>
      </div>
      <HuiPagination
        v-if="processedProposals.length > processedPageSize"
        class="hui-pagination-standalone"
        :page="processedPage"
        :page-size="processedPageSize"
        :total="processedProposals.length"
        :page-size-options="[10, 20, 50]"
        @update:page="processedPage = $event"
        @update:page-size="processedPageSize = $event"
      />
    </div>

    <!-- Tokens Tab -->
    <div v-else-if="tab === 'tokens'" key="mcp-tokens" class="sheet scroller">
      <div v-if="!connections.length" class="empty">
        <Icon name="Plug" :size="30" />
        <b>尚未签发个人 MCP 接入令牌</b>
        <span>点击右上角「生成客户端配置」创建独立、可按需设定期限且可随时撤销的访问令牌。</span>
      </div>
      <table v-else>
        <thead>
          <tr>
            <th>客户端</th>
            <th>允许工具</th>
            <th>过期时间</th>
            <th>最近调用</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in connections" :key="c.id">
            <td><b>{{ c.clientName }}</b></td>
            <td><small>{{ c.allowedTools.join(', ') }}</small></td>
            <td>
              <HuiBadge v-if="c.expiresAt === null" tone="accent" size="sm">永久有效</HuiBadge>
              <template v-else>{{ formatDate(c.expiresAt, true) }}</template>
            </td>
            <td>{{ formatDate(c.lastUsedAt, true) }}</td>
            <td>
              <HuiBadge v-if="c.revokedAt" tone="error" size="sm">已撤销</HuiBadge>
              <HuiBadge v-else-if="c.expiresAt !== null && c.expiresAt <= Date.now()" tone="muted" size="sm">已过期</HuiBadge>
              <HuiBadge v-else tone="success" size="sm" lamp pulse>生效中</HuiBadge>
            </td>
            <td>
              <div v-if="!c.revokedAt" class="table-action-group">
                <button
                  v-if="c.expiresAt === null || c.expiresAt > Date.now()"
                  type="button"
                  class="action-chip"
                  @click="openEditConnTools(c)"
                >
                  调整权限
                </button>
                <button
                  type="button"
                  class="action-chip is-danger"
                  @click="revokeConnection(c.id)"
                >
                  撤销
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Logs Tab -->
    <div v-else key="mcp-logs" class="sheet scroller">
      <div v-if="!logs.length" class="empty">
        <b>暂无 MCP 调用记录</b>
      </div>
      <table v-else>
        <thead>
          <tr>
            <th>时间</th>
            <th>调用者</th>
            <th>客户端</th>
            <th>工具</th>
            <th>结果</th>
            <th>请求编号</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="l in pagedLogs" :key="l.id">
            <td>{{ formatDate(l.createdAt, true) }}</td>
            <td>{{ l.actorDisplayName }}</td>
            <td>{{ l.clientName }}</td>
            <td><code>{{ l.toolName }}</code></td>
            <td>
              <HuiBadge :tone="l.result === 'success' ? 'success' : 'error'" size="sm">
                {{ l.result === 'success' ? '成功' : '拒绝' }}
              </HuiBadge>
            </td>
            <td><small>{{ l.requestId }}</small></td>
          </tr>
        </tbody>
      </table>
      <HuiPagination
        v-if="logs.length > 0"
        :page="logPage"
        :page-size="logPageSize"
        :total="logs.length"
        :page-size-options="[20, 50, 100]"
        @update:page="logPage = $event"
        @update:page-size="logPageSize = $event"
      />
    </div>
    </Transition>

    <div class="hint" style="margin-top: 18px">
      <Icon name="ShieldCheck" :size="16" />
      <span>MCP 不提供密码、私钥取用或授权管理接口；成员停用或离组后令牌立即失效。审计仅记录元数据，不记完整参数与令牌。</span>
    </div>

    <!-- Edit Existing Connection Tools Modal -->
    <Transition name="hui-modal">
      <div v-if="editingConn" class="modal-backdrop" @click.self="editingConn = null">
        <div ref="editConnModalRef" class="modal-card wide-modal" role="dialog" aria-modal="true" aria-label="调整 MCP 令牌工具权限">
          <div class="modal-title">
            <h2>调整令牌权限 · {{ editingConn.clientName }}</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="editingConn = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <p style="margin-bottom: 12px">
              修改后立即对当前令牌生效，已连接的 AI 客户端无需重新生成或替换 Bearer 令牌。
            </p>
            <div style="display: flex; flex-direction: column; gap: 8px">
              <div v-for="t in TOOL_CATALOG" :key="t.id" class="setting-item">
                <div class="setting-item-main">
                  <b>{{ t.label }} <code style="font-weight: 400; margin-left: 4px">{{ t.id }}</code></b>
                  <small>{{ t.desc }}</small>
                </div>
                <small v-if="t.requiresDirEdit && !canEditDirectory" style="color: var(--hui-muted)">
                  需目录维护权限
                </small>
                <HuiSwitch
                  v-else
                  :model-value="editingConnTools.has(t.id)"
                  :label="editingConnTools.has(t.id) ? '已允许' : '关闭'"
                  @update:model-value="toggleEditingConnTool(t.id, $event)"
                />
              </div>
            </div>
            <div class="form-footer" style="margin-top: 14px">
              <button type="button" class="btn" @click="editingConn = null">取消</button>
              <button
                type="button"
                class="btn primary"
                :disabled="savingConnTools || editingConnTools.size === 0"
                @click="saveEditingConnTools"
              >
                <Icon name="Check" :size="14" />{{ savingConnTools ? '保存中…' : '保存权限' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Tool Test Modal -->
    <Transition name="hui-modal">
      <div v-if="testingTool" class="modal-backdrop" @click.self="testingTool = null">
        <div ref="toolModalRef" class="modal-card wide-modal" role="dialog" aria-modal="true" aria-label="试用 MCP 工具">
          <div class="modal-title">
            <h2>试用工具 · {{ testingTool.label }}</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="testingTool = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <p style="margin-bottom: 10px">{{ testingTool.desc }}</p>
            <label class="form-group">
              <span>参数（JSON）</span>
              <textarea v-model="toolArgsText" class="form-input" rows="5" spellcheck="false" />
            </label>
            <div v-if="toolOutputText" class="code-block" style="margin-top: 10px">
              {{ toolOutputText }}
            </div>
            <div class="form-footer">
              <button type="button" class="btn" @click="testingTool = null">关闭</button>
              <button type="button" class="btn primary" :disabled="toolRunning" @click="runToolTest">
                <Icon name="Play" :size="13" />{{ toolRunning ? '执行中…' : '运行工具' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Issue Token Modal -->
    <Transition name="hui-modal">
      <div v-if="tokenModalOpen" class="modal-backdrop" @click.self="tokenModalOpen = false">
        <div ref="tokenModalRef" class="modal-card wide-modal" role="dialog" aria-modal="true" aria-label="签发 MCP 令牌">
          <div class="modal-title">
            <h2>{{ issuedToken ? '客户端配置（令牌仅展示一次）' : '签发个人 MCP 访问令牌' }}</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="tokenModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <template v-if="!issuedToken">
              <form @submit.prevent="createToken">
                <label class="form-group">
                  <span>客户端名称</span>
                  <input v-model="tokenForm.clientName" class="form-input" required autofocus />
                </label>
                <label class="form-group">
                  <span>有效期</span>
                  <select v-model="tokenForm.ttlHours" class="form-input">
                    <option :value="1">1 小时</option>
                    <option :value="8">8 小时</option>
                    <option :value="24">24 小时（推荐）</option>
                    <option :value="168">7 天</option>
                    <option :value="720">30 天</option>
                    <option :value="null">永久有效（永不过期）</option>
                  </select>
                </label>
                <div v-if="tokenForm.ttlHours === null" class="alert" style="margin-bottom: 12px">
                  <Icon name="TriangleAlert" :size="16" />
                  <span>永久令牌在成员停用、离组或手动撤销前持续有效，请仅在受信任的本机客户端使用。</span>
                </div>
                <div class="hint">
                  <Icon name="Info" :size="16" />
                  <span>将授予当前工具清单中已启用的工具：{{ Array.from(enabledTools).join('、') }}</span>
                </div>
                <div class="form-footer">
                  <button type="button" class="btn" @click="tokenModalOpen = false">取消</button>
                  <button type="submit" class="btn primary">签发令牌并生成配置</button>
                </div>
              </form>
            </template>
            <template v-else>
              <p style="margin-bottom: 10px">
                <template v-if="issuedToken.expiresAt === null">
                  将以下 Streamable HTTP 配置合并到团队认可的 AI 客户端（永久有效，可随时在「接入令牌」中撤销）：
                </template>
                <template v-else>
                  将以下 Streamable HTTP 配置合并到团队认可的 AI 客户端（有效期至
                  {{ formatDate(issuedToken.expiresAt, true) }}）：
                </template>
              </p>
              <pre class="code-block" style="user-select: all">{{ buildClientConfig(showFullToken ? issuedToken.token : 'sr_mcp_••••••••') }}</pre>
              <div class="alert" style="margin-top: 12px">
                <Icon name="TriangleAlert" :size="17" />
                <span>
                  点击复制将包含完整{{ issuedToken.expiresAt === null ? '永久' : '短期' }}令牌，关闭后无法再次查看；请勿外传或提交至代码仓库。
                </span>
              </div>
              <div class="form-footer">
                <button
                  type="button"
                  class="btn"
                  @click="showFullToken = !showFullToken"
                >
                  <Icon :name="showFullToken ? 'EyeOff' : 'Eye'" :size="14" />
                  {{ showFullToken ? '隐藏令牌' : '显示完整令牌' }}
                </button>
                <div class="push" />
                <button type="button" class="btn" @click="tokenModalOpen = false">关闭</button>
                <button type="button" class="btn primary" @click="copyConfig(issuedToken.token)">
                  <Icon name="Copy" :size="14" />复制完整配置
                </button>
              </div>
            </template>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>
