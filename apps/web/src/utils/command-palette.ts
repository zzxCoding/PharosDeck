import {
  isAbnormalStatus,
  type CommandIndexCredentialDto,
  type CommandIndexEntryDto,
  type CommandIndexResponse,
  type CommandIndexWorkspaceDto,
  type EntryStatus,
} from '@service-router/contracts';
import { scoreTextMatch } from './pinyin.ts';

export interface CommandPaletteContext {
  canEditDirectory: boolean;
  isGrantManager: boolean;
  isAuditor: boolean;
  isPlatformAdmin: boolean;
  theme: 'light' | 'dark';
  locale?: 'zh-CN' | 'en-US';
}

export type BuiltinCommandId =
  | 'create_service'
  | 'create_workspace'
  | 'view_abnormal'
  | 'view_expiring'
  | 'view_pending_proposals'
  | 'view_open_handovers'
  | 'check_all_status'
  | 'manage_groups'
  | 'create_credential'
  | 'go_home'
  | 'go_workspaces'
  | 'go_stars'
  | 'go_recent'
  | 'go_vault'
  | 'go_team'
  | 'go_mcp'
  | 'go_audit'
  | 'go_admin'
  | 'toggle_theme'
  | 'toggle_locale';

export interface PaletteCommandItem {
  id: BuiltinCommandId;
  title: string;
  subtitle: string;
  icon: string;
  badgeText?: string;
  badgeTone?: 'accent' | 'info' | 'warn' | 'error' | 'success' | 'neutral' | 'muted';
  keywords: string[];
  priority?: number;
}

export type EntryQuickActionId =
  | 'open_entry'
  | 'copy_url'
  | 'copy_card'
  | 'view_runbook'
  | 'view_credentials'
  | 'probe_status'
  | 'open_detail';

export interface EntryQuickAction {
  id: EntryQuickActionId;
  label: string;
  hint?: string;
  shortcut?: string;
  icon: string;
  badgeText?: string;
  badgeTone?: 'accent' | 'info' | 'warn' | 'error' | 'success' | 'neutral' | 'muted';
}

export interface CommandPaletteSearchResult {
  isCommandMode: boolean;
  intent: 'none' | 'abnormal' | 'expiring' | 'todo';
  commands: PaletteCommandItem[];
  workspaces: CommandIndexWorkspaceDto[];
  entries: CommandIndexEntryDto[];
  credentials: CommandIndexCredentialDto[];
}

const ABNORMAL_TRIGGERS = ['异常', '故障', '报错', '不可达', '超时', '挂了', 'error', 'abnormal', 'down', 'yc', 'yichang', 'guzhang'];
const EXPIRING_TRIGGERS = ['即将过期', '到期', '过期', '续期', 'expiring', 'expire', 'jjgq', 'guoqi', 'daoqi'];
const TODO_TRIGGERS = ['我的待办', '待办', '待处理', '待确认', '审批', '交接', 'todo', 'wddb', 'daiban', 'shenpi'];

function matchesAnyTrigger(rawQuery: string, terms: string[], triggers: string[]): boolean {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return false;
  if (triggers.some((t) => normalized === t || normalized.includes(t))) return true;
  return terms.some((term) => triggers.some((t) => term === t || (term.length >= 2 && t.startsWith(term))));
}

export function buildAvailableCommands(
  ctx: CommandPaletteContext,
  todo: CommandIndexResponse['todo'],
): PaletteCommandItem[] {
  const list: PaletteCommandItem[] = [];

  if (ctx.canEditDirectory) {
    list.push({
      id: 'create_service',
      title: '新增服务',
      subtitle: '打开登记新服务弹窗并添加初始入口',
      icon: 'Plus',
      badgeText: '目录',
      badgeTone: 'accent',
      keywords: ['新增服务', '添加服务', '登记服务', '新建服务', 'add service', 'new service', 'xzfw', 'tjfw'],
      priority: 100,
    });
  }

  list.push({
    id: 'create_workspace',
    title: '新建场景工作空间',
    subtitle: '组合多个常用服务入口、检查清单与操作步骤，支持一键打开',
    icon: 'LayoutDashboard',
    badgeText: '工作空间',
    badgeTone: 'info',
    keywords: ['新建工作空间', '新增工作空间', '场景工作空间', 'workspace', 'xjgzkj', 'gzkj'],
    priority: 82,
  });

  list.push({
    id: 'view_abnormal',
    title: '查看所有异常服务',
    subtitle:
      todo.abnormalEntries > 0
        ? `当前检测到 ${todo.abnormalEntries} 个异常入口，跳转首页并自动筛选异常`
        : '跳转服务导航并筛选异常入口',
    icon: 'CircleAlert',
    badgeText: todo.abnormalEntries > 0 ? `${todo.abnormalEntries} 异常` : '全部正常',
    badgeTone: todo.abnormalEntries > 0 ? 'error' : 'success',
    keywords: ['异常', '异常服务', '故障', '报错', '不可达', 'abnormal', 'error', 'yc', 'ycfw'],
    priority: todo.abnormalEntries > 0 ? 96 : 60,
  });

  list.push({
    id: 'view_expiring',
    title: '查看即将过期凭据',
    subtitle:
      todo.expiringCredentials > 0
        ? `本人可见范围内有 ${todo.expiringCredentials} 条凭据 7 天内到期或已过期`
        : '前往凭据中心筛查 7 天内到期凭据',
    icon: 'Clock3',
    badgeText: todo.expiringCredentials > 0 ? `${todo.expiringCredentials} 条` : '无到期',
    badgeTone: todo.expiringCredentials > 0 ? 'warn' : 'muted',
    keywords: ['即将过期', '到期凭据', '凭据过期', '续期', 'expiring', 'jjgq', 'dqpj'],
    priority: todo.expiringCredentials > 0 ? 95 : 58,
  });

  if (ctx.canEditDirectory) {
    list.push({
      id: 'view_pending_proposals',
      title: '查看待确认 MCP 建议',
      subtitle:
        todo.pendingProposals > 0
          ? `当前有 ${todo.pendingProposals} 条 AI 提交的变更建议等待人工审批`
          : '前往 MCP 接入待确认队列',
      icon: 'SiModelcontextprotocol',
      badgeText: todo.pendingProposals > 0 ? `${todo.pendingProposals} 待审` : undefined,
      badgeTone: todo.pendingProposals > 0 ? 'warn' : 'muted',
      keywords: ['我的待办', '待办', '待确认', '审批', 'mcp建议', 'todo', 'proposal', 'wddb', 'mcp'],
      priority: todo.pendingProposals > 0 ? 94 : 52,
    });
  }

  if (ctx.isGrantManager || ctx.isAuditor) {
    list.push({
      id: 'view_open_handovers',
      title: '查看待复核离组交接清单',
      subtitle:
        todo.openHandovers > 0
          ? `当前有 ${todo.openHandovers} 份离组交接清单待逐项确认`
          : '前往团队授权离组交接清单',
      icon: 'CheckCheck',
      badgeText: todo.openHandovers > 0 ? `${todo.openHandovers} 待复核` : undefined,
      badgeTone: todo.openHandovers > 0 ? 'warn' : 'muted',
      keywords: ['我的待办', '待办', '离组交接', '交接清单', 'todo', 'handover', 'wddb', 'lzjj'],
      priority: todo.openHandovers > 0 ? 92 : 48,
    });
  }

  list.push({
    id: 'check_all_status',
    title: '立即检测团队入口状态',
    subtitle: '前往服务导航并对当前筛选范围发起实时存活探测',
    icon: 'Radio',
    keywords: ['检测状态', '测活', '健康检查', '探测', 'ping', 'status', 'jczt'],
    priority: 72,
  });

  if (ctx.canEditDirectory) {
    list.push({
      id: 'manage_groups',
      title: '管理服务分组',
      subtitle: '新增、重命名、调序或清理当前团队的服务分组',
      icon: 'Layers3',
      keywords: ['服务分组', '分组管理', '自定义分组', 'groups', 'fzgl', 'fwfz'],
      priority: 68,
    });
  }

  if (ctx.isGrantManager) {
    list.push({
      id: 'create_credential',
      title: '新建业务凭据',
      subtitle: '前往凭据中心并打开新建加密凭据窗口',
      icon: 'KeyRound',
      badgeText: '凭据',
      badgeTone: 'info',
      keywords: ['新建凭据', '添加凭据', '录入密码', 'create credential', 'xjpj', 'tjpj'],
      priority: 70,
    });
  }

  list.push(
    {
      id: 'go_home',
      title: '前往服务导航',
      subtitle: '浏览团队服务卡片、清单与分栏视图',
      icon: 'House',
      keywords: ['首页', '服务导航', '服务列表', 'home', 'directory', 'fwdh'],
      priority: 40,
    },
    {
      id: 'go_workspaces',
      title: '前往场景工作空间',
      subtitle: '一键打开发布、排障、日常研发等多系统组合场景',
      icon: 'LayoutDashboard',
      keywords: ['工作空间', '场景工作空间', 'workspaces', 'gzkj', 'cjgzkj'],
      priority: 40,
    },
    {
      id: 'go_stars',
      title: '前往我的收藏',
      subtitle: '查看个人收藏的高频服务入口',
      icon: 'Star',
      keywords: ['我的收藏', '收藏', '星标', 'stars', 'favorites', 'wdsc'],
      priority: 39,
    },
    {
      id: 'go_recent',
      title: '前往最近访问',
      subtitle: '按打开时间倒序查看最近 20 条访问记录',
      icon: 'History',
      keywords: ['最近访问', '访问记录', '历史', 'recent', 'zjfw'],
      priority: 38,
    },
    {
      id: 'go_vault',
      title: '前往凭据中心',
      subtitle: '查看已获授的业务凭据与轮换进度',
      icon: 'KeyRound',
      keywords: ['凭据中心', '密钥', '账号密码', 'vault', 'credentials', 'pjzx'],
      priority: 37,
    },
    {
      id: 'go_team',
      title: '前往团队授权',
      subtitle: '配置成员可访问服务范围与凭据授权',
      icon: 'UsersRound',
      keywords: ['团队授权', '成员权限', '服务权限', 'team', 'tdsq'],
      priority: 36,
    },
    {
      id: 'go_mcp',
      title: '前往 MCP 接入',
      subtitle: '签发个人 MCP 令牌与审批 AI 目录建议',
      icon: 'SiModelcontextprotocol',
      keywords: ['mcp接入', 'ai接入', '令牌', 'mcp'],
      priority: 35,
    },
    {
      id: 'go_audit',
      title: '前往操作审计',
      subtitle: '检索服务访问、凭据取用与授权审计记录',
      icon: 'ScrollText',
      keywords: ['操作审计', '审计日志', 'audit', 'czsj'],
      priority: 34,
    },
  );

  if (ctx.isPlatformAdmin) {
    list.push({
      id: 'go_admin',
      title: '前往系统管理',
      subtitle: '管理平台账号、品牌名称、URL 白名单与加密迁移备份',
      icon: 'Settings',
      keywords: ['系统管理', '平台管理', '迁移备份', '系统名称', 'admin', 'xtgl'],
      priority: 33,
    });
  }

  list.push({
    id: 'toggle_theme',
    title: ctx.theme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
    subtitle: '立即切换工作台明暗外观主题',
    icon: ctx.theme === 'dark' ? 'Sun' : 'Moon',
    keywords: ['深色主题', '浅色主题', '暗黑模式', '切换主题', 'theme', 'dark', 'light', 'qhzt'],
    priority: 32,
  });

  list.push({
    id: 'toggle_locale',
    title: ctx.locale === 'en-US' ? '切换为简体中文界面' : '切换为英文界面',
    subtitle: '立即切换工作台显示语言（中 / 英）',
    icon: 'Globe',
    keywords: ['语言', '中英文', '切换语言', '英文', '中文', 'language', 'locale', 'english', 'chinese', 'qhyy'],
    priority: 31,
  });

  return list;
}

function scoreCommand(cmd: PaletteCommandItem, terms: string[]): number {
  if (terms.length === 0) return cmd.priority ?? 50;
  let total = 0;
  for (const term of terms) {
    let best = Math.max(
      scoreTextMatch(cmd.title, term) * 1.25,
      scoreTextMatch(cmd.subtitle, term) * 0.75,
    );
    for (const kw of cmd.keywords) {
      best = Math.max(best, scoreTextMatch(kw, term) * 1.15);
    }
    if (best <= 0) return 0;
    total += best;
  }
  return total + (cmd.priority ?? 0) * 0.1;
}

function scoreEntry(
  entry: CommandIndexEntryDto,
  terms: string[],
  status: EntryStatus | undefined,
): number {
  let total = 0;
  for (const term of terms) {
    const svcScore = scoreTextMatch(entry.serviceName, term) * 1.45;
    const labelScore = scoreTextMatch(entry.label, term) * 1.25;
    const envScore = Math.max(
      scoreTextMatch(entry.envName, term),
      scoreTextMatch(`${entry.envName}环境`, term),
    ) * 1.2;
    const hostScore = scoreTextMatch(entry.host, term) * 1.05;
    const groupScore = scoreTextMatch(entry.serviceGroup, term) * 0.9;
    const descScore = scoreTextMatch(entry.serviceDesc, term) * 0.7;
    const ownerScore = scoreTextMatch(entry.ownerDisplayName, term) * 0.65;

    let aliasScore = 0;
    for (const a of entry.serviceAliases) {
      aliasScore = Math.max(aliasScore, scoreTextMatch(a, term) * 1.35);
    }
    let tagScore = 0;
    for (const t of entry.serviceTags) {
      tagScore = Math.max(tagScore, scoreTextMatch(t, term) * 1.1);
    }

    const best = Math.max(
      svcScore,
      labelScore,
      envScore,
      hostScore,
      groupScore,
      descScore,
      ownerScore,
      aliasScore,
      tagScore,
    );
    if (best <= 0) return 0;
    total += best;
  }

  // 日常使用频率与收藏状态加权，保持同分结果稳定可预期
  if (entry.isFavorite) total += 16;
  if (entry.recentOpenedAt) total += 12;
  if (status && isAbnormalStatus(status.state)) total += 4;
  return total;
}

function scoreWorkspace(ws: CommandIndexWorkspaceDto, terms: string[]): number {
  let total = 0;
  for (const term of terms) {
    let best = Math.max(
      scoreTextMatch(ws.name, term) * 1.45,
      scoreTextMatch(ws.description, term) * 0.85,
      scoreTextMatch(ws.scope === 'team' ? '团队工作空间' : '个人工作空间', term) * 0.8,
      ws.envName
        ? Math.max(
            scoreTextMatch(ws.envName, term),
            scoreTextMatch(`${ws.envName}环境`, term),
          ) * 1.1
        : 0,
    );
    for (const sName of ws.serviceNames) {
      best = Math.max(best, scoreTextMatch(sName, term) * 1.05);
    }
    if (best <= 0) return 0;
    total += best;
  }
  if (ws.scope === 'team') total += 6;
  return total;
}

function scoreCredential(cred: CommandIndexCredentialDto, terms: string[]): number {
  let total = 0;
  for (const term of terms) {
    const best = Math.max(
      scoreTextMatch(cred.name, term) * 1.35,
      scoreTextMatch(cred.purpose, term) * 0.9,
      scoreTextMatch(cred.envName, term) * 1.05,
      scoreTextMatch(`${cred.envName}环境`, term) * 1.05,
      scoreTextMatch(cred.kind, term) * 0.85,
    );
    if (best <= 0) return 0;
    total += best;
  }
  if (cred.daysRemaining !== null && cred.daysRemaining <= 7) total += 10;
  return total;
}

export function searchCommandPalette(
  rawQuery: string,
  index: CommandIndexResponse,
  ctx: CommandPaletteContext,
): CommandPaletteSearchResult {
  const trimmed = rawQuery.trim();
  const isCommandMode = trimmed.startsWith('>') || trimmed.startsWith('》');
  const effectiveQuery = isCommandMode ? trimmed.slice(1).trim() : trimmed;
  const terms = effectiveQuery
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const allCommands = buildAvailableCommands(ctx, index.todo);

  // 1. 纯命令模式：以 ">" 开头直接筛选全部可执行指令
  if (isCommandMode) {
    const matchedCmds = allCommands
      .map((cmd) => ({ cmd, score: scoreCommand(cmd, terms) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.cmd);
    return {
      isCommandMode: true,
      intent: 'none',
      commands: matchedCmds,
      workspaces: [],
      entries: [],
      credentials: [],
    };
  }

  // 2. 空查询首页态：展示高频入口（最近访问 + 收藏）、工作空间与高价值快捷操作
  if (terms.length === 0) {
    const sortedEntries = [...index.entries]
      .sort((a, b) => {
        const scoreA = (a.recentOpenedAt ? 200 : 0) + (a.isFavorite ? 100 : 0);
        const scoreB = (b.recentOpenedAt ? 200 : 0) + (b.isFavorite ? 100 : 0);
        if (scoreB !== scoreA) return scoreB - scoreA;
        if ((b.recentOpenedAt ?? 0) !== (a.recentOpenedAt ?? 0)) {
          return (b.recentOpenedAt ?? 0) - (a.recentOpenedAt ?? 0);
        }
        return a.serviceName.localeCompare(b.serviceName, 'zh-Hans-CN');
      })
      .slice(0, 6);

    const featuredIds: BuiltinCommandId[] = [];
    if (index.todo.abnormalEntries > 0) featuredIds.push('view_abnormal');
    if (index.todo.expiringCredentials > 0) featuredIds.push('view_expiring');
    if (index.todo.pendingProposals > 0) featuredIds.push('view_pending_proposals');
    if (index.todo.openHandovers > 0) featuredIds.push('view_open_handovers');
    if (ctx.canEditDirectory) featuredIds.push('create_service');
    featuredIds.push('create_workspace', 'check_all_status', 'toggle_theme');

    const seen = new Set<BuiltinCommandId>();
    const featuredCmds: PaletteCommandItem[] = [];
    for (const id of featuredIds) {
      if (seen.has(id)) continue;
      const found = allCommands.find((c) => c.id === id);
      if (found) {
        seen.add(id);
        featuredCmds.push(found);
      }
      if (featuredCmds.length >= 4) break;
    }

    return {
      isCommandMode: false,
      intent: 'none',
      commands: featuredCmds,
      workspaces: (index.workspaces ?? []).slice(0, 3),
      entries: sortedEntries,
      credentials: [],
    };
  }

  // 3. 场景意图识别：异常 / 即将过期 / 我的待办
  if (matchesAnyTrigger(effectiveQuery, terms, ABNORMAL_TRIGGERS)) {
    const abnormalEntries = index.entries.filter((e) => {
      const st = index.statuses[e.id];
      return Boolean(st && isAbnormalStatus(st.state));
    });
    const abnormalWorkspaces = (index.workspaces ?? []).filter((w) => w.abnormalCount > 0);
    const abnormalCmds = allCommands.filter(
      (c) => c.id === 'view_abnormal' || c.id === 'check_all_status',
    );
    return {
      isCommandMode: false,
      intent: 'abnormal',
      commands: abnormalCmds,
      workspaces: abnormalWorkspaces.slice(0, 4),
      entries: abnormalEntries.slice(0, 12),
      credentials: [],
    };
  }

  if (matchesAnyTrigger(effectiveQuery, terms, EXPIRING_TRIGGERS)) {
    const expiringCreds = index.credentials
      .filter((c) => c.daysRemaining !== null && c.daysRemaining <= 7)
      .sort((a, b) => (a.daysRemaining ?? 999) - (b.daysRemaining ?? 999));
    const expiringCmds = allCommands.filter((c) => c.id === 'view_expiring' || c.id === 'go_vault');
    return {
      isCommandMode: false,
      intent: 'expiring',
      commands: expiringCmds,
      workspaces: [],
      entries: [],
      credentials: expiringCreds.slice(0, 12),
    };
  }

  if (matchesAnyTrigger(effectiveQuery, terms, TODO_TRIGGERS)) {
    const todoCmdIds: BuiltinCommandId[] = [
      'view_pending_proposals',
      'view_expiring',
      'view_open_handovers',
      'view_abnormal',
    ];
    const todoCmds = todoCmdIds
      .map((id) => allCommands.find((c) => c.id === id))
      .filter((c): c is PaletteCommandItem => Boolean(c));
    const expiringCreds = index.credentials
      .filter((c) => c.daysRemaining !== null && c.daysRemaining <= 7)
      .slice(0, 5);
    const abnormalEntries = index.entries
      .filter((e) => {
        const st = index.statuses[e.id];
        return Boolean(st && isAbnormalStatus(st.state));
      })
      .slice(0, 5);
    return {
      isCommandMode: false,
      intent: 'todo',
      commands: todoCmds,
      workspaces: [],
      entries: abnormalEntries,
      credentials: expiringCreds,
    };
  }

  // 4. 通用多条件智能检索：入口 + 工作空间 + 凭据 + 高匹配度指令
  const matchedWorkspaces = (index.workspaces ?? [])
    .map((ws) => ({ ws, score: scoreWorkspace(ws, terms) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((x) => x.ws);

  const matchedEntries = index.entries
    .map((entry) => ({ entry, score: scoreEntry(entry, terms, index.statuses[entry.id]) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((x) => x.entry);

  const matchedCreds = index.credentials
    .map((cred) => ({ cred, score: scoreCredential(cred, terms) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.cred);

  const matchedCmds = allCommands
    .map((cmd) => ({ cmd, score: scoreCommand(cmd, terms) }))
    .filter((x) => x.score >= 70)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.cmd);

  return {
    isCommandMode: false,
    intent: 'none',
    commands: matchedCmds,
    workspaces: matchedWorkspaces,
    entries: matchedEntries,
    credentials: matchedCreds,
  };
}

/**
 * 为当前高亮选中的服务入口动态生成上下文快捷操作（支持 Tab 切换或直接点击执行）。
 */
export function buildEntryQuickActions(
  entry: CommandIndexEntryDto,
  status?: EntryStatus,
): EntryQuickAction[] {
  const statusLabel = status
    ? isAbnormalStatus(status.state)
      ? '上次异常'
      : status.state === 'reachable' || status.state === 'redirect' || status.state === 'auth'
        ? status.latencyMs !== null
          ? `正常 ${status.latencyMs}ms`
          : '正常'
        : undefined
    : undefined;

  return [
    {
      id: 'copy_url',
      label: `复制「${entry.serviceName}」${entry.envName}地址`,
      hint: entry.host,
      shortcut: '⌘ C',
      icon: 'Copy',
    },
    {
      id: 'copy_card',
      label: `复制「${entry.serviceName}」结构化信息`,
      hint: '含环境、分组、负责人与直达链接',
      icon: 'FileText',
    },
    {
      id: 'view_runbook',
      label: `查看「${entry.serviceName}」操作说明`,
      hint: entry.hasRunbook ? '定位至 Markdown 服务文档' : '进入详情编写操作说明',
      icon: 'BookOpen',
      badgeText: entry.hasRunbook ? '有文档' : undefined,
      badgeTone: 'info',
    },
    {
      id: 'view_credentials',
      label: '查看已授权的关联凭据',
      hint:
        entry.linkedCredentialCount > 0
          ? `当前环境有 ${entry.linkedCredentialCount} 条可见关联凭据`
          : '前往服务详情查看关联凭据区',
      icon: 'KeyRound',
      badgeText: entry.linkedCredentialCount > 0 ? `${entry.linkedCredentialCount} 条` : undefined,
      badgeTone: 'accent',
    },
    {
      id: 'probe_status',
      label: `立即检测「${entry.serviceName}」状态`,
      hint: '从服务端发起单次探测并即时刷新状态灯',
      icon: 'Radio',
      badgeText: statusLabel,
      badgeTone: status && isAbnormalStatus(status.state) ? 'error' : 'success',
    },
    {
      id: 'open_detail',
      label: `进入「${entry.serviceName}」详情页`,
      hint: `定位至 ${entry.envName} · ${entry.label}`,
      icon: 'ArrowUpRight',
    },
  ];
}
