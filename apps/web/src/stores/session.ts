import {
  DEFAULT_SERVICE_GROUPS,
  type BrandingDto,
  type CredentialSummaryDto,
  type EntryDto,
  type EntryHealthCardDto,
  type EntryStatus,
  type EnvironmentDto,
  type ServiceGroupDto,
  type ServiceSummaryDto,
  type SessionInfo,
  type TeamHealthOverviewDto,
  type TeamRole,
  type TeamSummary,
} from '@service-router/contracts';
import { computed, reactive, watch } from 'vue';
import { apiRequest, setCsrfToken } from '../api/client';
import { locale, t, translateZhToEn } from '../i18n';

export interface TeamDirectoryState {
  selectedGroup: string;
  selectedEnvId: string;
  viewMode: 'A' | 'B' | 'C';
  splitEntryId: string;
  lastScope: 'home' | 'stars' | 'recent';
  scrollY: number;
  loaded: boolean;
  services: ServiceSummaryDto[];
  favorites: EntryDto[];
  recent: EntryDto[];
  entryChecks: Record<string, { url: string; status: EntryStatus; expiresAt: number }>;
  entryHealth: Record<string, EntryHealthCardDto>;
  onlyAbnormal: boolean;
  hasCustomOrder: boolean;
  visibleCredentials: CredentialSummaryDto[];
}

interface AppState {
  loading: boolean;
  branding: BrandingDto;
  session: SessionInfo;
  activeTeamId: string;
  environments: EnvironmentDto[];
  serviceGroups: ServiceGroupDto[];
  serviceGroupsVersion: number;
  expiringCount: number;
  pendingProposalCount: number;
  openIncidentCount: number;
  activeMaintenanceCount: number;
  unreadNotificationCount: number;
  directoryByTeam: Record<string, TeamDirectoryState>;
  theme: 'light' | 'dark';
  compactSidebar: boolean;
  mobileMenuOpen: boolean;
  toastMessage: string;
  toastVisible: boolean;
  welcomeBanner: {
    visible: boolean;
    paused: boolean;
    title: string;
    subtitle: string;
    avatarText: string;
    avatarColor: string;
    durationMs: number;
    seq: number;
  };
  stepUpOpen: boolean;
  stepUpTitle: string;
  totpModalOpen: boolean;
  changePasswordModalOpen: boolean;
  groupManagerModalOpen: boolean;
  searchOpen: boolean;
  pendingCommand: {
    type:
      | 'add_service'
      | 'create_workspace'
      | 'filter_abnormal'
      | 'check_all_status'
      | 'create_credential'
      | 'filter_expiring';
    seq: number;
  } | null;
  confirmModal: {
    open: boolean;
    title: string;
    message: string;
    confirmText: string;
    tone: 'warn' | 'danger' | 'info';
  };
}

let toastTimer: number | undefined;
let welcomeTimer: number | undefined;
let welcomeStartedAt = 0;
let welcomeRemainingMs = 0;
let stepUpResolver: ((ok: boolean) => void) | null = null;
let confirmResolver: ((ok: boolean) => void) | null = null;
let teamContextSeq = 0;

const savedTheme =
  typeof window !== 'undefined' && window.localStorage.getItem('sr_theme') === 'dark'
    ? 'dark'
    : 'light';

const DEFAULT_BRANDING: BrandingDto = {
  systemName: 'PharosDeck',
  systemSubtitle: '灯塔 · 团队内网服务中心',
};

function loadCachedBranding(): BrandingDto {
  if (typeof window === 'undefined') return { ...DEFAULT_BRANDING };
  try {
    const raw = window.localStorage.getItem('sr_branding');
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<BrandingDto>;
      if (parsed && typeof parsed.systemName === 'string' && parsed.systemName.trim()) {
        return {
          systemName: parsed.systemName.trim(),
          systemSubtitle:
            typeof parsed.systemSubtitle === 'string' ? parsed.systemSubtitle.trim() : '',
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_BRANDING };
}

export const appStore = reactive<AppState>({
  loading: true,
  branding: loadCachedBranding(),
  session: { authenticated: false, recoveryMode: false, teams: [] },
  activeTeamId: '',
  environments: [],
  serviceGroups: [],
  serviceGroupsVersion: 0,
  expiringCount: 0,
  pendingProposalCount: 0,
  openIncidentCount: 0,
  activeMaintenanceCount: 0,
  unreadNotificationCount: 0,
  directoryByTeam: {},
  theme: savedTheme,
  // 桌面端默认紧凑，移动抽屉的开关不改变这个偏好。
  compactSidebar: typeof window === 'undefined' || window.localStorage.getItem('sr_sidebar') !== 'expanded',
  mobileMenuOpen: false,
  toastMessage: '',
  toastVisible: false,
  welcomeBanner: {
    visible: false,
    paused: false,
    title: '',
    subtitle: '',
    avatarText: '',
    avatarColor: '#7b61ff',
    durationMs: 5600,
    seq: 0,
  },
  stepUpOpen: false,
  stepUpTitle: '强身份验证',
  totpModalOpen: false,
  changePasswordModalOpen: false,
  groupManagerModalOpen: false,
  searchOpen: false,
  pendingCommand: null,
  confirmModal: {
    open: false,
    title: '',
    message: '',
    confirmText: '确认',
    tone: 'warn',
  },
});

export function setSidebarCompact(compact: boolean): void {
  appStore.compactSidebar = compact;
  try {
    window.localStorage.setItem('sr_sidebar', compact ? 'compact' : 'expanded');
  } catch {
    // 在限制本地存储的浏览器中仍允许本次切换。
  }
}

export const activeTeam = computed<TeamSummary | null>(() => {
  return appStore.session.teams.find((t) => t.id === appStore.activeTeamId) ?? null;
});

export function hasRole(role: TeamRole): boolean {
  return Boolean(activeTeam.value?.roles.includes(role));
}

export const canEditDirectory = computed(
  () => hasRole('directory_maintainer') || hasRole('grant_manager'),
);
export const isGrantManager = computed(() => hasRole('grant_manager'));
export const isAuditor = computed(() => hasRole('auditor'));
export const isPlatformAdmin = computed(() => Boolean(appStore.session.user?.isPlatformAdmin));

export function isStepUpFresh(): boolean {
  const until = appStore.session.session?.verifiedUntil;
  return Boolean(until && until > Date.now() + 5000);
}

export function showToast(msg: string): void {
  if (toastTimer) window.clearTimeout(toastTimer);
  appStore.toastMessage = t(msg);
  appStore.toastVisible = true;
  toastTimer = window.setTimeout(() => {
    appStore.toastVisible = false;
  }, 2600);
}

export type PendingCommandType =
  | 'add_service'
  | 'create_workspace'
  | 'filter_abnormal'
  | 'check_all_status'
  | 'create_credential'
  | 'filter_expiring';

let pendingCommandSeq = 0;

export function dispatchCommandAction(type: PendingCommandType): void {
  appStore.pendingCommand = { type, seq: ++pendingCommandSeq };
}

export function consumeCommandAction(type: PendingCommandType): boolean {
  if (appStore.pendingCommand?.type !== type) return false;
  appStore.pendingCommand = null;
  return true;
}

function getTimeGreeting(date = new Date()): string {
  const minutes = date.getHours() * 60 + date.getMinutes();
  if (minutes >= 300 && minutes < 690) return '早上好';
  if (minutes >= 690 && minutes < 810) return '中午好';
  if (minutes >= 810 && minutes < 1080) return '下午好';
  if (minutes >= 1080) return '晚上好';
  return '夜深了';
}

export function dismissWelcomeBanner(): void {
  if (welcomeTimer) {
    window.clearTimeout(welcomeTimer);
    welcomeTimer = undefined;
  }
  welcomeRemainingMs = 0;
  appStore.welcomeBanner.visible = false;
  appStore.welcomeBanner.paused = false;
}

export function showWelcomeBanner(options: {
  displayName: string;
  avatarColor?: string;
  teamName?: string;
  roleLabel?: string;
  durationMs?: number;
}): void {
  if (welcomeTimer) {
    window.clearTimeout(welcomeTimer);
    welcomeTimer = undefined;
  }
  const name = options.displayName.trim() || (locale.value === 'en-US' ? 'Friend' : '伙伴');
  const durationMs = options.durationMs ?? 5600;
  const isEn = locale.value === 'en-US';
  const h = new Date().getHours();
  const greeting = isEn
    ? h < 12
      ? 'Good morning'
      : h < 18
        ? 'Good afternoon'
        : 'Good evening'
    : getTimeGreeting();
  const subtitle = isEn
    ? options.teamName
      ? options.roleLabel
        ? `Welcome back to ${options.teamName} · ${translateZhToEn(options.roleLabel)}`
        : `Welcome back to ${options.teamName}`
      : `Welcome back to ${appStore.branding.systemName}`
    : options.teamName
      ? options.roleLabel
        ? `欢迎回到「${options.teamName}」· ${options.roleLabel}`
        : `欢迎回到「${options.teamName}」`
      : `欢迎回到 ${appStore.branding.systemName}`;

  appStore.welcomeBanner.seq += 1;
  appStore.welcomeBanner.title = isEn ? `${greeting}, ${name}` : `${greeting}，${name}`;
  appStore.welcomeBanner.subtitle = subtitle;
  appStore.welcomeBanner.avatarText = name[0] ?? '欢';
  appStore.welcomeBanner.avatarColor = options.avatarColor || '#7b61ff';
  appStore.welcomeBanner.durationMs = durationMs;
  appStore.welcomeBanner.paused = false;
  appStore.welcomeBanner.visible = true;

  welcomeRemainingMs = durationMs;
  welcomeStartedAt = Date.now();
  welcomeTimer = window.setTimeout(() => {
    dismissWelcomeBanner();
  }, durationMs);
}

export function pauseWelcomeBanner(): void {
  if (!appStore.welcomeBanner.visible || appStore.welcomeBanner.paused) return;
  if (welcomeTimer) {
    window.clearTimeout(welcomeTimer);
    welcomeTimer = undefined;
  }
  const elapsed = Date.now() - welcomeStartedAt;
  welcomeRemainingMs = Math.max(400, welcomeRemainingMs - elapsed);
  appStore.welcomeBanner.paused = true;
}

export function resumeWelcomeBanner(): void {
  if (!appStore.welcomeBanner.visible || !appStore.welcomeBanner.paused) return;
  appStore.welcomeBanner.paused = false;
  welcomeStartedAt = Date.now();
  welcomeTimer = window.setTimeout(() => {
    dismissWelcomeBanner();
  }, welcomeRemainingMs);
}

export function applyBranding(branding: BrandingDto): void {
  const normalized: BrandingDto = {
    systemName: branding.systemName.trim() || DEFAULT_BRANDING.systemName,
    systemSubtitle: branding.systemSubtitle.trim(),
  };
  appStore.branding = normalized;
  if (typeof document !== 'undefined') {
    const sub = normalized.systemSubtitle ? t(normalized.systemSubtitle) : '';
    document.title = sub ? `${normalized.systemName} · ${sub}` : normalized.systemName;
  }
  try {
    window.localStorage.setItem('sr_branding', JSON.stringify(normalized));
  } catch {
    // ignore
  }
}

watch(locale, () => {
  if (typeof document !== 'undefined') {
    const sub = appStore.branding.systemSubtitle ? t(appStore.branding.systemSubtitle) : '';
    document.title = sub ? `${appStore.branding.systemName} · ${sub}` : appStore.branding.systemName;
  }
});

export function applyTheme(theme: 'light' | 'dark'): void {
  appStore.theme = theme;
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem('sr_theme', theme);
  } catch {
    // ignore
  }
}

export function toggleTheme(): void {
  applyTheme(appStore.theme === 'dark' ? 'light' : 'dark');
}

export function getTeamDirectoryState(teamId: string): TeamDirectoryState {
  if (!teamId) {
    return {
      selectedGroup: '',
      selectedEnvId: '',
      viewMode: 'A',
      splitEntryId: '',
      lastScope: 'home',
      scrollY: 0,
      loaded: false,
      services: [],
      favorites: [],
      recent: [],
      entryChecks: {},
      entryHealth: {},
      onlyAbnormal: false,
      hasCustomOrder: false,
      visibleCredentials: [],
    };
  }
  let existing = appStore.directoryByTeam[teamId];
  if (!existing) {
    existing = reactive<TeamDirectoryState>({
      selectedGroup: '',
      selectedEnvId: '',
      viewMode: 'A',
      splitEntryId: '',
      lastScope: 'home',
      scrollY: 0,
      loaded: false,
      services: [],
      favorites: [],
      recent: [],
      entryChecks: {},
      entryHealth: {},
      onlyAbnormal: false,
      hasCustomOrder: false,
      visibleCredentials: [],
    });
    appStore.directoryByTeam[teamId] = existing;
  }
  return existing;
}

export function clearAllTeamDirectoryCache(): void {
  for (const key of Object.keys(appStore.directoryByTeam)) {
    delete appStore.directoryByTeam[key];
  }
}

export function applySession(info: SessionInfo): void {
  appStore.session = info;
  setCsrfToken(info.csrfToken);
  if (info.authenticated) {
    const savedTeam = window.localStorage.getItem('sr_active_team');
    const validSaved = info.teams.find((t) => t.id === savedTeam);
    const currentValid = info.teams.find((t) => t.id === appStore.activeTeamId);
    appStore.activeTeamId =
      currentValid?.id ?? validSaved?.id ?? info.teams[0]?.id ?? '';
  } else {
    appStore.activeTeamId = '';
    appStore.environments = [];
    appStore.serviceGroups = [];
    appStore.expiringCount = 0;
    appStore.pendingProposalCount = 0;
    appStore.openIncidentCount = 0;
    appStore.activeMaintenanceCount = 0;
    appStore.unreadNotificationCount = 0;
    clearAllTeamDirectoryCache();
  }
}

export async function refreshSession(): Promise<void> {
  appStore.loading = true;
  try {
    const [info, branding] = await Promise.all([
      apiRequest<SessionInfo>('/api/session'),
      apiRequest<BrandingDto>('/api/branding').catch(() => null),
    ]);
    if (branding) {
      applyBranding(branding);
    } else {
      applyBranding(appStore.branding);
    }
    applySession(info);
    if (info.authenticated && appStore.activeTeamId) {
      await loadTeamContext(appStore.activeTeamId);
    }
  } finally {
    appStore.loading = false;
  }
}

export async function switchTeam(teamId: string): Promise<void> {
  if (teamId === appStore.activeTeamId) return;
  appStore.activeTeamId = teamId;
  // Clear stale environment & group lists immediately so consumers never display prior team's state
  appStore.environments = [];
  appStore.serviceGroups = [];
  try {
    window.localStorage.setItem('sr_active_team', teamId);
  } catch {
    // ignore
  }
  await loadTeamContext(teamId);
}

const FALLBACK_GROUP_COLORS: Record<string, string> = Object.fromEntries(
  DEFAULT_SERVICE_GROUPS.map((g) => [g.name, g.color]),
);

export function getGroupColor(groupName: string): string {
  const matched = appStore.serviceGroups.find((g) => g.name === groupName);
  return matched?.color ?? FALLBACK_GROUP_COLORS[groupName] ?? '#7b61ff';
}

export async function refreshServiceGroups(teamId = appStore.activeTeamId): Promise<ServiceGroupDto[]> {
  if (!teamId) {
    appStore.serviceGroups = [];
    return [];
  }
  const res = await apiRequest<{ groups: ServiceGroupDto[] }>(
    `/api/teams/${teamId}/service-groups`,
  );
  if (appStore.activeTeamId === teamId) {
    appStore.serviceGroups = res.groups;
    appStore.serviceGroupsVersion++;
    const dir = getTeamDirectoryState(teamId);
    if (dir.selectedGroup && !res.groups.some((g) => g.name === dir.selectedGroup)) {
      dir.selectedGroup = '';
    }
  }
  return res.groups;
}

export async function refreshHealthBadges(teamId = appStore.activeTeamId): Promise<void> {
  if (!teamId) {
    appStore.openIncidentCount = 0;
    appStore.activeMaintenanceCount = 0;
    appStore.unreadNotificationCount = 0;
    return;
  }
  const overview = await apiRequest<TeamHealthOverviewDto>(
    `/api/teams/${teamId}/health/overview`,
  ).catch(() => null);
  if (overview && appStore.activeTeamId === teamId) {
    appStore.openIncidentCount = overview.openIncidents + overview.acknowledgedIncidents;
    appStore.activeMaintenanceCount = overview.activeMaintenances;
    appStore.unreadNotificationCount = overview.unreadNotifications;
  }
}

export async function loadTeamContext(teamId: string): Promise<void> {
  const seq = ++teamContextSeq;
  if (!teamId) {
    appStore.environments = [];
    appStore.serviceGroups = [];
    appStore.expiringCount = 0;
    appStore.pendingProposalCount = 0;
    appStore.openIncidentCount = 0;
    appStore.activeMaintenanceCount = 0;
    appStore.unreadNotificationCount = 0;
    return;
  }
  const [envRes, grpRes, credRes, propRes, healthRes] = await Promise.all([
    apiRequest<{ environments: EnvironmentDto[] }>(`/api/teams/${teamId}/environments`).catch(() => ({
      environments: [],
    })),
    apiRequest<{ groups: ServiceGroupDto[] }>(`/api/teams/${teamId}/service-groups`).catch(() => ({
      groups: [],
    })),
    apiRequest<{ credentials: Array<{ daysRemaining: number | null }> }>(
      `/api/teams/${teamId}/credentials?expiringDays=7`,
    ).catch(() => ({ credentials: [] })),
    apiRequest<{ proposals: Array<{ status: string }> }>(
      `/api/teams/${teamId}/mcp/proposals`,
    ).catch(() => ({ proposals: [] })),
    apiRequest<TeamHealthOverviewDto>(`/api/teams/${teamId}/health/overview`).catch(() => null),
  ]);
  // Drop stale responses if user switched team rapidly
  if (seq !== teamContextSeq || appStore.activeTeamId !== teamId) return;
  appStore.environments = envRes.environments;
  appStore.serviceGroups = grpRes.groups;
  // Sanitize saved env & group filters for this team against live definitions
  const dir = getTeamDirectoryState(teamId);
  if (dir.selectedEnvId && !envRes.environments.some((e) => e.id === dir.selectedEnvId)) {
    dir.selectedEnvId = '';
  }
  if (dir.selectedGroup && !grpRes.groups.some((g) => g.name === dir.selectedGroup)) {
    dir.selectedGroup = '';
  }
  appStore.expiringCount = credRes.credentials.length;
  appStore.pendingProposalCount = propRes.proposals.filter((p) => p.status === 'pending').length;
  appStore.openIncidentCount = healthRes
    ? healthRes.openIncidents + healthRes.acknowledgedIncidents
    : 0;
  appStore.activeMaintenanceCount = healthRes?.activeMaintenances ?? 0;
  appStore.unreadNotificationCount = healthRes?.unreadNotifications ?? 0;
}

export function requestStepUp(title = '完成二次验证以继续'): Promise<boolean> {
  if (appStore.session.user?.totpRequired && !appStore.session.user.totpEnabled) {
    showToast('当前角色或权限要求先绑定离线动态口令（TOTP）');
    appStore.totpModalOpen = true;
    return Promise.resolve(false);
  }
  if (isStepUpFresh()) {
    return Promise.resolve(true);
  }
  appStore.stepUpTitle = title;
  appStore.stepUpOpen = true;
  return new Promise<boolean>((resolve) => {
    stepUpResolver = resolve;
  });
}

export function resolveStepUp(ok: boolean): void {
  appStore.stepUpOpen = false;
  const r = stepUpResolver;
  stepUpResolver = null;
  r?.(ok);
}

export function requestConfirm(options: {
  title: string;
  message: string;
  confirmText?: string;
  tone?: 'warn' | 'danger' | 'info';
}): Promise<boolean> {
  appStore.confirmModal = {
    open: true,
    title: options.title,
    message: options.message,
    confirmText: options.confirmText ?? '确认继续',
    tone: options.tone ?? 'warn',
  };
  return new Promise<boolean>((resolve) => {
    confirmResolver = resolve;
  });
}

export function resolveConfirm(ok: boolean): void {
  appStore.confirmModal.open = false;
  const r = confirmResolver;
  confirmResolver = null;
  r?.(ok);
}

export function envBadgeTone(
  envName: string,
  isProduction?: boolean,
): 'error' | 'info' | 'accent' | 'neutral' {
  if (isProduction || envName === '生产') return 'error';
  if (envName === '测试') return 'info';
  if (envName === '开发') return 'accent';
  return 'neutral';
}

export async function logout(): Promise<void> {
  dismissWelcomeBanner();
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  applySession({ authenticated: false, recoveryMode: appStore.session.recoveryMode, teams: [] });
}

export function formatDate(ms: number | null | undefined, withTime = false): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime ? `${base} ${pad(d.getHours())}:${pad(d.getMinutes())}` : base;
}

export function envChipClass(envName: string, isProduction?: boolean): string {
  if (isProduction || envName === '生产') return 'chip env-prod';
  if (envName === '测试') return 'chip env-test';
  if (envName === '开发') return 'chip env-dev';
  return 'chip env-general';
}
