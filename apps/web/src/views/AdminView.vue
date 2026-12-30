<script setup lang="ts">
import {
  MIGRATION_FILE_BYTES,
  MAX_PASSWORD_MINIMUM,
  MIN_PASSWORD_LENGTH,
  type AuditEventDto,
  type BrandingDto,
  type ExportMigrationBackupResponse,
  type GenerateBackupKeyResponse,
  type ImportMigrationBackupResult,
  type ImportMigrationMode,
  type MigrationPreviewDto,
  type MigrationProbeHistoryMode,
  type PasswordPolicy,
  type PlatformUserDto,
  type SecurityPolicyDto,
  type SessionPolicyDto,
  type SystemStatusDto,
  type UrlPolicyDto,
} from '@service-router/contracts';
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import AccountActionModal from '../components/AccountActionModal.vue';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import HuiSwitch from '../components/HuiSwitch.vue';
import Icon from '../components/Icon.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  applyBranding,
  appStore,
  clearAllTeamDirectoryCache,
  formatDate,
  refreshSession,
  requestConfirm,
  requestStepUp,
  showToast,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { useDialogLayer } from '../utils/dialog-layer';

const route = useRoute();
const router = useRouter();

type AdminTab = 'users' | 'teams' | 'policy' | 'status' | 'audit';
const VALID_TABS: AdminTab[] = ['users', 'teams', 'policy', 'status', 'audit'];
const tab = ref<AdminTab>('users');
const users = ref<PlatformUserDto[]>([]);
const userSearch = ref('');
const userStatusFilter = ref<'all' | 'active' | 'pending_activation' | 'frozen'>('all');
const userPage = ref(1);
const userPageSize = ref(15);
const teamPage = ref(1);
const teamPageSize = ref(15);
const backupPage = ref(1);
const backupPageSize = ref(10);
const sysAuditPage = ref(1);
const sysAuditPageSize = ref(25);
const sysAuditTotal = ref(0);
let sysAuditSeq = 0;
const accountAction = ref<{ user: PlatformUserDto; action: 'password' | 'remove' } | null>(null);
const passwordMinimum = ref<number>(MIN_PASSWORD_LENGTH);
const passwordDraft = ref<number>(MIN_PASSWORD_LENGTH);
const passwordSaving = ref(false);
const teams = ref<
  Array<{
    id: string;
    name: string;
    slug: string;
    mcpEnabled: boolean;
    requireTotpForAll: boolean;
    memberCount: number;
    createdAt: number;
  }>
>([]);
const status = ref<SystemStatusDto | null>(null);
const backups = ref<
  Array<{
    id: string;
    fileName: string;
    sizeBytes: number;
    status: string;
    createdAt: number;
    transferredAt: number | null;
  }>
>([]);
const sysAudit = ref<AuditEventDto[]>([]);

const userModalOpen = ref(false);
const userModalRef = ref<HTMLElement | null>(null);
const userForm = ref({
  username: '',
  displayName: '',
  jobTitle: '研发成员',
  isPlatformAdmin: false,
});
const issuedActivation = ref<{ username: string; code: string; expiresAt: number } | null>(null);
const activationModalRef = ref<HTMLElement | null>(null);
const activationModalOpen = computed(() => Boolean(issuedActivation.value));
const resettingUserId = ref('');

const teamModalOpen = ref(false);
const teamModalRef = ref<HTMLElement | null>(null);
const teamForm = ref({
  name: '',
  slug: '',
  initialManagerUserId: '',
  mcpEnabled: true,
  requireTotpForAll: false,
});

useDialogLayer(userModalOpen, userModalRef, () => {
  userModalOpen.value = false;
});
useDialogLayer(activationModalOpen, activationModalRef, () => {
  issuedActivation.value = null;
});
useDialogLayer(teamModalOpen, teamModalRef, () => {
  teamModalOpen.value = false;
});

const backupRecipient = ref('');
const generatingAgeKey = ref(false);
const generatedAgeKey = ref<GenerateBackupKeyResponse | null>(null);
const ageKeyModalRef = ref<HTMLElement | null>(null);
const ageKeyModalOpen = computed(() => Boolean(generatedAgeKey.value));

useDialogLayer(ageKeyModalOpen, ageKeyModalRef, () => {
  generatedAgeKey.value = null;
});

// Portable migration export/import state
const exportPassphrase = ref('');
const exportPassphraseConfirm = ref('');
const exportShowPassphrase = ref(false);
const exportIncludeAudit = ref(true);
const exportIncludeFavicons = ref(true);
const exportProbeHistoryMode = ref<MigrationProbeHistoryMode>('24h');
const exportingMigration = ref(false);
const lastExportSummary = ref<{
  fileName: string;
  sizeBytes: number;
  exportedAt: number;
  counts: ExportMigrationBackupResponse['counts'];
  probeHistoryMeta?: ExportMigrationBackupResponse['probeHistoryMeta'];
} | null>(null);

function probeHistoryModeLabel(mode: MigrationProbeHistoryMode): string {
  if (mode === 'business_only') return '仅业务数据';
  if (mode === 'rollups_only') return '仅聚合统计';
  if (mode === '24h') return '最近 24 小时明细 + 全量聚合';
  return '完整 7 天明细 + 全量聚合';
}

const importFileInputRef = ref<HTMLInputElement | null>(null);
const importFileName = ref('');
const importFileSize = ref(0);
const importBundleText = ref('');
const importPassphrase = ref('');
const importShowPassphrase = ref(false);
const importDragging = ref(false);
const previewingMigration = ref(false);
const migrationPreview = ref<MigrationPreviewDto | null>(null);
const importMode = ref<ImportMigrationMode>('replace');
const importingMigration = ref(false);
const lastImportResult = ref<ImportMigrationBackupResult | null>(null);

function downloadTextFile(fileName: string, content: string, mime = 'application/json;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportMigrationPackage() {
  if (exportPassphrase.value.length < 8) {
    showToast('备份加密口令至少需要 8 位字符');
    return;
  }
  if (exportPassphrase.value !== exportPassphraseConfirm.value) {
    showToast('两次输入的备份口令不一致');
    return;
  }
  const ok = await requestStepUp('导出加密系统迁移备份包');
  if (!ok) return;
  exportingMigration.value = true;
  try {
    const res = await apiRequest<ExportMigrationBackupResponse>('/api/admin/migration/export', {
      method: 'POST',
      body: {
        passphrase: exportPassphrase.value,
        includeAudit: exportIncludeAudit.value,
        includeFavicons: exportIncludeFavicons.value,
        probeHistoryMode: exportProbeHistoryMode.value,
      },
    });
    downloadTextFile(res.fileName, res.bundleText);
    lastExportSummary.value = {
      fileName: res.fileName,
      sizeBytes: res.sizeBytes,
      exportedAt: res.exportedAt,
      counts: res.counts,
      probeHistoryMeta: res.probeHistoryMeta,
    };
    exportPassphrase.value = '';
    exportPassphraseConfirm.value = '';
    showToast(`已导出加密迁移包 ${res.fileName}`);
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导出迁移备份包失败');
  } finally {
    exportingMigration.value = false;
  }
}

async function loadImportFile(file: File | null | undefined) {
  if (!file) return;
  if (file.size > MIGRATION_FILE_BYTES) {
    showToast('备份文件体积超过 24 MiB 上限');
    return;
  }
  try {
    const text = await file.text();
    importFileName.value = file.name;
    importFileSize.value = file.size;
    importBundleText.value = text;
    migrationPreview.value = null;
    lastImportResult.value = null;
  } catch {
    showToast('读取备份文件失败');
  }
}

function onImportFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  void loadImportFile(input.files?.[0]);
}

function onImportDrop(e: DragEvent) {
  importDragging.value = false;
  const file = e.dataTransfer?.files?.[0];
  void loadImportFile(file);
}

function clearImportFile() {
  importFileName.value = '';
  importFileSize.value = 0;
  importBundleText.value = '';
  migrationPreview.value = null;
  if (importFileInputRef.value) importFileInputRef.value.value = '';
}

async function previewMigrationPackage() {
  if (!importBundleText.value) {
    showToast('请先选择 .srbak 迁移备份文件');
    return;
  }
  if (!importPassphrase.value) {
    showToast('请输入导出时设置的备份口令');
    return;
  }
  previewingMigration.value = true;
  try {
    migrationPreview.value = await apiRequest<MigrationPreviewDto>('/api/admin/migration/preview', {
      method: 'POST',
      body: {
        bundleText: importBundleText.value,
        passphrase: importPassphrase.value,
      },
    });
    lastImportResult.value = null;
    showToast('备份包解密校验通过，请确认内容后执行导入');
  } catch (err) {
    migrationPreview.value = null;
    showToast(err instanceof Error ? err.message : '解析迁移备份包失败');
  } finally {
    previewingMigration.value = false;
  }
}

async function executeMigrationImport() {
  if (!importBundleText.value || !importPassphrase.value || !migrationPreview.value) return;
  const isReplace = importMode.value === 'replace';
  const confirmed = await requestConfirm({
    title: isReplace ? '确认全量替换当前实例数据？' : '确认增量合并导入备份数据？',
    message: isReplace
      ? `将使用「${importFileName.value}」覆盖当前实例的团队、服务、凭据、账号与系统设置（包含 ${migrationPreview.value.counts.teams} 个团队、${migrationPreview.value.counts.services} 个服务、${migrationPreview.value.counts.credentials} 条凭据）。所有凭据将自动使用本机主密钥重新加密，当前管理员登录会话会自动保留。建议先导出当前实例备份。`
      : `将把「${importFileName.value}」中本机尚不存在的账号、团队、服务、入口与凭据合并导入当前实例，同名记录自动跳过，本机现有系统设置不受影响。`,
    confirmText: isReplace ? '确认全量替换导入' : '确认增量合并导入',
    tone: isReplace ? 'danger' : 'warn',
  });
  if (!confirmed) return;

  const ok = await requestStepUp(
    isReplace ? '全量导入系统迁移备份包' : '增量合并导入系统迁移备份包',
  );
  if (!ok) return;

  importingMigration.value = true;
  try {
    const res = await apiRequest<ImportMigrationBackupResult>('/api/admin/migration/import', {
      method: 'POST',
      body: {
        bundleText: importBundleText.value,
        passphrase: importPassphrase.value,
        mode: importMode.value,
      },
    });
    lastImportResult.value = res;
    importPassphrase.value = '';
    clearImportFile();
    clearAllTeamDirectoryCache();
    await refreshSession();
    await loadAll();
    showToast(
      res.mode === 'replace'
        ? `全量迁移导入成功（服务 ${res.imported.services} · 凭据 ${res.imported.credentials}）`
        : `合并导入成功（新增服务 ${res.imported.services} · 新增凭据 ${res.imported.credentials}）`,
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导入迁移备份包失败');
  } finally {
    importingMigration.value = false;
  }
}

async function generateAgeKeyPair() {
  const ok = await requestStepUp('生成并写入新的 age 备份公钥');
  if (!ok) return;
  generatingAgeKey.value = true;
  try {
    const res = await apiRequest<GenerateBackupKeyResponse>('/api/admin/backups/generate-key', {
      method: 'POST',
      body: { savePublicKey: true },
    });
    generatedAgeKey.value = res;
    backupRecipient.value = res.recipient;
    showToast('已生成 age 密钥对并将公钥保存至配置目录');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '生成 age 密钥失败');
  } finally {
    generatingAgeKey.value = false;
  }
}

async function copyGeneratedAgeIdentity() {
  if (!generatedAgeKey.value) return;
  const ok = await copyToClipboard(generatedAgeKey.value.identity);
  showToast(ok ? '已复制 age 解密私钥，请立即离线保存' : '复制失败，请手动选中复制');
}

function downloadGeneratedAgeIdentity() {
  if (!generatedAgeKey.value) return;
  const content = [
    `# PharosDeck age 备份密钥对（生成时间：${new Date().toISOString()}）`,
    `# 公钥（可保存在服务器配置中）: ${generatedAgeKey.value.recipient}`,
    '# 下方私钥仅用于异机灾难恢复，请离线妥善保管，切勿留在业务服务器！',
    generatedAgeKey.value.identity,
    '',
  ].join('\n');
  downloadTextFile('pharosdeck-age-identity.txt', content, 'text/plain;charset=utf-8');
}

async function downloadAgeBackupFile(backupId: string, fileName: string, type: 'backup' | 'manifest') {
  const url = `/api/admin/backups/${encodeURIComponent(backupId)}/download${type === 'manifest' ? '?type=manifest' : ''}`;
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
      let msg = `下载失败 (${res.status})`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data?.error) msg = data.error;
      } catch {
        // ignore parse error
      }
      showToast(msg);
      return;
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = type === 'manifest' ? `${fileName}.manifest.json` : fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    showToast(type === 'manifest' ? '已下载备份清单' : '已开始下载加密备份');
  } catch {
    showToast('下载加密备份失败，请检查网络连接');
  }
}

// Branding settings state
const savedBranding = ref<BrandingDto>({
  systemName: 'PharosDeck',
  systemSubtitle: '灯塔 · 团队内网服务中心',
});
const brandingForm = ref<BrandingDto>({
  systemName: 'PharosDeck',
  systemSubtitle: '灯塔 · 团队内网服务中心',
});
const brandingSaving = ref(false);

// Unified credential reveal & TOTP verification policy state
const savedSecurityPolicy = ref<SecurityPolicyDto>({
  requireStepUpForReveal: true,
  requireTotpForSensitiveActions: true,
});
const securityPolicyForm = ref<SecurityPolicyDto>({
  requireStepUpForReveal: true,
  requireTotpForSensitiveActions: true,
});
const securityPolicySaving = ref(false);

// Login session timeout policy state
const savedSessionPolicy = ref<SessionPolicyDto>({
  sessionIdleMinutes: 480,
  sessionMaxHours: 168,
  stepUpWindowMinutes: 15,
});
const sessionPolicyForm = ref<SessionPolicyDto>({
  sessionIdleMinutes: 480,
  sessionMaxHours: 168,
  stepUpWindowMinutes: 15,
});
const sessionPolicySaving = ref(false);

function hydrateSessionPolicyDraft(p: SessionPolicyDto) {
  savedSessionPolicy.value = { ...p };
  sessionPolicyForm.value = { ...p };
}

function applySessionPreset(preset: 'strict' | 'workday' | 'intranet') {
  if (preset === 'strict') {
    sessionPolicyForm.value = {
      sessionIdleMinutes: 30,
      sessionMaxHours: 8,
      stepUpWindowMinutes: 5,
    };
  } else if (preset === 'workday') {
    sessionPolicyForm.value = {
      sessionIdleMinutes: 480,
      sessionMaxHours: 168,
      stepUpWindowMinutes: 15,
    };
  } else {
    sessionPolicyForm.value = {
      sessionIdleMinutes: 0,
      sessionMaxHours: 720,
      stepUpWindowMinutes: 30,
    };
  }
}

async function saveSessionPolicy() {
  const idle = Math.trunc(Number(sessionPolicyForm.value.sessionIdleMinutes));
  const maxH = Math.trunc(Number(sessionPolicyForm.value.sessionMaxHours));
  const stepMin = Math.trunc(Number(sessionPolicyForm.value.stepUpWindowMinutes));
  if (!Number.isFinite(idle) || (idle !== 0 && (idle < 5 || idle > 43200))) {
    showToast('空闲超时需填 0（不限制）或 5 至 43200 分钟');
    return;
  }
  if (!Number.isFinite(maxH) || maxH < 1 || maxH > 720) {
    showToast('最长登录有效期需在 1 至 720 小时（30 天）之间');
    return;
  }
  if (!Number.isFinite(stepMin) || stepMin < 1 || stepMin > 120) {
    showToast('二次验证窗口需在 1 至 120 分钟之间');
    return;
  }
  const summary = `空闲${idle === 0 ? '不限' : `${idle}分钟`} / 最长${maxH}小时`;
  const ok = await requestStepUp(`修改登录会话超时策略（${summary}）`);
  if (!ok) return;
  sessionPolicySaving.value = true;
  try {
    const updated = await apiRequest<SessionPolicyDto>('/api/admin/session-policy', {
      method: 'PUT',
      body: {
        sessionIdleMinutes: idle,
        sessionMaxHours: maxH,
        stepUpWindowMinutes: stepMin,
      },
    });
    hydrateSessionPolicyDraft(updated);
    await refreshSession();
    showToast(`登录会话策略已保存（${summary}）`);
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存会话策略失败');
  } finally {
    sessionPolicySaving.value = false;
  }
}

// URL & HTTP allowlist policy state
const savedPolicy = ref<UrlPolicyDto>({
  allowedHostPatterns: [],
  legacyHttpHosts: [],
  allowHttpForAllowedHosts: false,
  blockSensitiveUrlParams: false,
  allowProbeExternalHosts: true,
});
const allowedHostsText = ref('');
const legacyHttpText = ref('');
const allowHttpForAllowedHosts = ref(false);
const blockSensitiveUrlParams = ref(false);
const allowProbeExternalHosts = ref(true);
const policySaving = ref(false);
const testUrlInput = ref('http://127.0.0.1:3000');
const testUrlResult = ref<{
  allowed: boolean;
  host?: string;
  protocol?: string;
  isLegacyHttp?: boolean;
  error?: string;
} | null>(null);
const testingUrl = ref(false);

const adminTabs = computed(() => [
  { value: 'users', label: '平台账号', count: users.value.length },
  { value: 'teams', label: '团队配置', count: teams.value.length },
  { value: 'policy', label: '系统设置' },
  { value: 'status', label: '运行与备份' },
  { value: 'audit', label: '系统审计', count: sysAuditTotal.value || sysAudit.value.length },
]);

function hydrateBrandingDraft(b: BrandingDto) {
  savedBranding.value = { ...b };
  brandingForm.value = { ...b };
}

function hydrateSecurityPolicyDraft(p: SecurityPolicyDto) {
  savedSecurityPolicy.value = { ...p };
  securityPolicyForm.value = { ...p };
}

async function saveSecurityPolicy() {
  const ok = await requestStepUp('修改全局凭据取用与动态口令验证策略');
  if (!ok) return;
  securityPolicySaving.value = true;
  try {
    const updated = await apiRequest<SecurityPolicyDto>('/api/admin/security-policy', {
      method: 'PUT',
      body: {
        requireStepUpForReveal: securityPolicyForm.value.requireStepUpForReveal,
        requireTotpForSensitiveActions: securityPolicyForm.value.requireTotpForSensitiveActions,
      },
    });
    hydrateSecurityPolicyDraft(updated);
    await refreshSession();
    showToast('凭据验证策略已保存并全局生效');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存验证策略失败');
  } finally {
    securityPolicySaving.value = false;
  }
}

async function saveBranding() {
  const name = brandingForm.value.systemName.trim();
  if (!name) {
    showToast('系统名称不能为空');
    return;
  }
  const ok = await requestStepUp(`修改系统名称为「${name}」`);
  if (!ok) return;
  brandingSaving.value = true;
  try {
    const updated = await apiRequest<BrandingDto>('/api/admin/branding', {
      method: 'PUT',
      body: {
        systemName: name,
        systemSubtitle: brandingForm.value.systemSubtitle.trim(),
      },
    });
    hydrateBrandingDraft(updated);
    applyBranding(updated);
    showToast('系统名称已保存并立即生效');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存系统名称失败');
  } finally {
    brandingSaving.value = false;
  }
}

function parseLines(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function hydratePolicyDraft(p: UrlPolicyDto) {
  savedPolicy.value = p;
  allowedHostsText.value = p.allowedHostPatterns.join('\n');
  legacyHttpText.value = p.legacyHttpHosts.join('\n');
  allowHttpForAllowedHosts.value = p.allowHttpForAllowedHosts;
  blockSensitiveUrlParams.value = Boolean(p.blockSensitiveUrlParams);
  allowProbeExternalHosts.value = p.allowProbeExternalHosts ?? true;
}

function appendPatterns(target: 'allowed' | 'http', patterns: string[]) {
  const current = parseLines(target === 'allowed' ? allowedHostsText.value : legacyHttpText.value);
  const merged = Array.from(new Set([...current, ...patterns]));
  if (target === 'allowed') {
    allowedHostsText.value = merged.join('\n');
  } else {
    legacyHttpText.value = merged.join('\n');
  }
}

async function saveUrlPolicy() {
  const draft: UrlPolicyDto = {
    allowedHostPatterns: parseLines(allowedHostsText.value),
    legacyHttpHosts: parseLines(legacyHttpText.value),
    allowHttpForAllowedHosts: allowHttpForAllowedHosts.value,
    blockSensitiveUrlParams: blockSensitiveUrlParams.value,
    allowProbeExternalHosts: allowProbeExternalHosts.value,
  };
  const ok = await requestStepUp('更新入口域名与 HTTP 放行策略');
  if (!ok) return;
  policySaving.value = true;
  try {
    const updated = await apiRequest<UrlPolicyDto>('/api/admin/url-policy', {
      method: 'PUT',
      body: draft,
    });
    hydratePolicyDraft(updated);
    showToast('入口策略已保存并立即生效');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存入口策略失败');
  } finally {
    policySaving.value = false;
  }
}

async function runTestUrlPolicy() {
  if (!testUrlInput.value.trim()) return;
  testingUrl.value = true;
  try {
    testUrlResult.value = await apiRequest('/api/admin/url-policy/test', {
      method: 'POST',
      body: {
        url: testUrlInput.value.trim(),
        draftPolicy: {
          allowedHostPatterns: parseLines(allowedHostsText.value),
          legacyHttpHosts: parseLines(legacyHttpText.value),
          allowHttpForAllowedHosts: allowHttpForAllowedHosts.value,
          blockSensitiveUrlParams: blockSensitiveUrlParams.value,
          allowProbeExternalHosts: allowProbeExternalHosts.value,
        },
      },
    });
  } catch (err) {
    testUrlResult.value = {
      allowed: false,
      error: err instanceof Error ? err.message : '测试失败',
    };
  } finally {
    testingUrl.value = false;
  }
}

function selectTab(next: string) {
  if (VALID_TABS.includes(next as AdminTab)) {
    tab.value = next as AdminTab;
    void router.replace({ name: 'admin', query: next === 'users' ? {} : { tab: next } });
  }
}

watch(
  () => route.query.tab,
  (q) => {
    const s = typeof q === 'string' ? q : '';
    if (s === 'settings' || s === 'branding') {
      tab.value = 'policy';
    } else if (VALID_TABS.includes(s as AdminTab)) {
      tab.value = s as AdminTab;
    }
  },
  { immediate: true },
);

async function loadSysAudit() {
  const seq = ++sysAuditSeq;
  const params = new URLSearchParams({
    limit: String(sysAuditPageSize.value),
    offset: String((sysAuditPage.value - 1) * sysAuditPageSize.value),
  });
  const res = await apiRequest<{ events: AuditEventDto[]; total?: number }>(
    `/api/admin/audit?${params.toString()}`,
  );
  if (seq !== sysAuditSeq) return;
  sysAudit.value = res.events;
  sysAuditTotal.value = res.total ?? res.events.length;
}

watch([sysAuditPage, sysAuditPageSize], () => {
  void loadSysAudit();
});

async function loadAll() {
  const [uRes, tRes, brRes, secRes, sessRes, pRes, sRes, bRes, , pwRes] = await Promise.all([
    apiRequest<{ users: PlatformUserDto[] }>('/api/admin/users'),
    apiRequest<{ teams: typeof teams.value }>('/api/admin/teams'),
    apiRequest<BrandingDto>('/api/branding'),
    apiRequest<SecurityPolicyDto>('/api/admin/security-policy'),
    apiRequest<SessionPolicyDto>('/api/admin/session-policy'),
    apiRequest<UrlPolicyDto>('/api/admin/url-policy'),
    apiRequest<SystemStatusDto>('/api/admin/status'),
    apiRequest<{ backups: typeof backups.value }>('/api/admin/backups'),
    loadSysAudit(),
    apiRequest<PasswordPolicy>('/api/auth/password-policy'),
  ]);
  users.value = uRes.users;
  teams.value = tRes.teams;
  hydrateBrandingDraft(brRes);
  applyBranding(brRes);
  hydrateSecurityPolicyDraft(secRes);
  hydrateSessionPolicyDraft(sessRes);
  hydratePolicyDraft(pRes);
  status.value = sRes;
  backups.value = bRes.backups;
  passwordMinimum.value = passwordDraft.value = pwRes.minLength;
}

onMounted(() => void loadAll());

async function savePasswordPolicy() {
  if (passwordSaving.value || passwordDraft.value === passwordMinimum.value) return;
  const minLength = passwordDraft.value;
  passwordSaving.value = true;
  try {
    if (!(await requestStepUp(`将平台登录密码下限设为 ${minLength} 位`))) return;
    const policy = await apiRequest<PasswordPolicy>('/api/admin/password-policy', {
      method: 'PUT',
      body: { minLength },
    });
    passwordMinimum.value = passwordDraft.value = policy.minLength;
    showToast(`新设置的登录密码至少需要 ${policy.minLength} 位`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存密码策略失败');
  } finally {
    passwordSaving.value = false;
  }
}

async function finishAccountAction() {
  accountAction.value = null;
  await loadAll().catch(() => showToast('操作已完成，请刷新页面获取最新账号列表'));
}

async function copyActivation() {
  if (!issuedActivation.value) return;
  const ok = await copyToClipboard(issuedActivation.value.code);
  showToast(ok ? '已复制激活码' : '复制失败，请选中激活码手动复制');
}

const adminStats = computed(() => {
  const activeUsers = users.value.filter((u) => u.status === 'active').length;
  const pendingUsers = users.value.filter((u) => u.status === 'pending_activation').length;
  const totalMembers = teams.value.reduce((acc, t) => acc + t.memberCount, 0);
  const transferredBackups = backups.value.filter((b) => b.transferredAt).length;
  return { activeUsers, pendingUsers, totalMembers, transferredBackups };
});

const filteredUsers = computed(() => {
  const term = userSearch.value.trim().toLowerCase();
  return users.value.filter((u) => {
    if (userStatusFilter.value !== 'all' && u.status !== userStatusFilter.value) return false;
    if (!term) return true;
    return [u.displayName, u.username, u.jobTitle].join(' ').toLowerCase().includes(term);
  });
});

const pagedUsers = computed(() => {
  const maxPage = Math.max(1, Math.ceil(filteredUsers.value.length / userPageSize.value));
  const safe = Math.min(userPage.value, maxPage);
  const start = (safe - 1) * userPageSize.value;
  return filteredUsers.value.slice(start, start + userPageSize.value);
});

watch([userSearch, userStatusFilter], () => {
  userPage.value = 1;
});

const pagedTeams = computed(() => {
  const maxPage = Math.max(1, Math.ceil(teams.value.length / teamPageSize.value));
  const safe = Math.min(teamPage.value, maxPage);
  const start = (safe - 1) * teamPageSize.value;
  return teams.value.slice(start, start + teamPageSize.value);
});

const pagedBackups = computed(() => {
  const maxPage = Math.max(1, Math.ceil(backups.value.length / backupPageSize.value));
  const safe = Math.min(backupPage.value, maxPage);
  const start = (safe - 1) * backupPageSize.value;
  return backups.value.slice(start, start + backupPageSize.value);
});

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

async function createUser() {
  const ok = await requestStepUp(`创建平台账号 ${userForm.value.username}`);
  if (!ok) return;
  try {
    const res = await apiRequest<{
      user: PlatformUserDto;
      activationCode: string;
      expiresAt: number;
    }>('/api/admin/users', {
      method: 'POST',
      body: userForm.value,
    });
    userModalOpen.value = false;
    issuedActivation.value = {
      username: res.user.username,
      code: res.activationCode,
      expiresAt: res.expiresAt,
    };
    userForm.value = { username: '', displayName: '', jobTitle: '研发成员', isPlatformAdmin: false };
    await finishAccountAction();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '创建账号失败');
  }
}

async function freezeUser(u: PlatformUserDto) {
  const confirmed = await requestConfirm({
    title: `紧急冻结平台账号「${u.displayName}」`,
    message:
      '冻结后将立即注销其全部活跃会话、撤销所有团队凭据授权与 MCP 令牌，并在所属团队生成待交接清单。',
    confirmText: '确认冻结',
    tone: 'danger',
  });
  if (!confirmed) return;
  const ok = await requestStepUp(`冻结平台账号 ${u.displayName}`);
  if (!ok) return;
  try {
    await apiRequest(`/api/admin/users/${u.id}/freeze`, { method: 'POST' });
    showToast(`已冻结 ${u.displayName}`);
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '冻结失败');
  }
}

async function resetUser(u: PlatformUserDto) {
  if (resettingUserId.value) return;
  const pending = u.status === 'pending_activation';
  const confirmed = await requestConfirm({
    title: pending ? `为「${u.displayName}」重发激活码` : `重置账号「${u.displayName}」`,
    message: pending
      ? '原激活码将立即失效。请将新码交给成员，在登录页选择「账号激活」设置密码。'
      : '将清除密码与动态口令，注销所有会话并撤销恢复码、凭据授权和 MCP 连接。成员需用新激活码重新设置密码。',
    confirmText: '生成新激活码',
    tone: 'warn',
  });
  if (!confirmed) return;
  const ok = await requestStepUp(`重置平台账号 ${u.displayName}`);
  if (!ok) return;
  resettingUserId.value = u.id;
  try {
    const res = await apiRequest<{ activationCode: string; expiresAt: number }>(
      `/api/admin/users/${u.id}/reset`,
      { method: 'POST' },
    );
    issuedActivation.value = {
      username: u.username,
      code: res.activationCode,
      expiresAt: res.expiresAt,
    };
    await finishAccountAction();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重置失败');
  } finally {
    resettingUserId.value = '';
  }
}

async function createTeam() {
  const ok = await requestStepUp(`初始化团队「${teamForm.value.name}」`);
  if (!ok) return;
  try {
    await apiRequest('/api/admin/teams', {
      method: 'POST',
      body: teamForm.value,
    });
    teamModalOpen.value = false;
    showToast('团队初始化成功');
    await loadAll();
    await refreshSession();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '初始化团队失败');
  }
}

async function toggleTeamMcp(t: (typeof teams.value)[number]) {
  const ok = await requestStepUp(`修改团队「${t.name}」的 MCP 开关`);
  if (!ok) return;
  await apiRequest(`/api/teams/${t.id}/policy`, {
    method: 'PATCH',
    body: { mcpEnabled: !t.mcpEnabled },
  });
  showToast('团队策略已更新');
  await loadAll();
  await refreshSession();
}

async function triggerBackup() {
  const ok = await requestStepUp('执行在线加密快照备份');
  if (!ok) return;
  try {
    await apiRequest('/api/admin/backups', {
      method: 'POST',
      body: backupRecipient.value.trim()
        ? { recipientPublicKey: backupRecipient.value.trim() }
        : {},
    });
    showToast('已生成 age 公钥加密备份与清单');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '备份失败');
  }
}

async function markTransferred(backupId: string) {
  await apiRequest(`/api/admin/backups/${backupId}/transferred`, { method: 'POST' });
  showToast('已登记异机转存确认');
  await loadAll();
}

async function exitRecoveryMode() {
  const confirmed = await requestConfirm({
    title: '退出系统恢复模式',
    message: '请确认已完成所有账号、角色与授权复核，验证旧会话与被撤权人员无法访问后再开放服务。',
    confirmText: '确认退出恢复模式',
    tone: 'danger',
  });
  if (!confirmed) return;
  const ok = await requestStepUp('退出系统恢复模式');
  if (!ok) return;
  await apiRequest('/api/admin/recovery/exit', { method: 'POST' });
  showToast('已退出恢复模式');
  await loadAll();
  await refreshSession();
}
</script>

<template>
  <div>
    <div style="margin-bottom: 18px">
      <SlidingTabs
        :model-value="tab"
        :items="adminTabs"
        @update:model-value="selectTab"
      />
    </div>

    <div class="pagebar">
      <div>
        <h1>系统管理</h1>
        <p>管理平台账号与团队，配置登录和验证策略，查看运行状态与加密备份。平台管理员默认没有团队凭据取用权。</p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <button type="button" class="btn" @click="teamModalOpen = true">
          <Icon name="Plus" :size="14" />初始化团队
        </button>
        <button type="button" class="btn primary" @click="userModalOpen = true">
          <Icon name="UserPlus" :size="14" />创建平台账号
        </button>
      </div>
    </div>

    <div v-if="status?.recoveryMode" class="danger-banner">
      <Icon name="ShieldAlert" :size="18" />
      <span>系统当前处于<strong>恢复模式</strong>，常规成员登录与旧授权均已暂停。完成核验后方可退出恢复模式。</span>
      <div class="push" />
      <button type="button" class="btn danger sm" @click="exitRecoveryMode">退出恢复模式</button>
    </div>

    <!-- Admin Executive Overview Strip -->
    <div class="admin-overview-grid">
      <button
        type="button"
        class="admin-overview-card"
        :class="{ 'is-active': tab === 'users' }"
        @click="selectTab('users')"
      >
        <span class="admin-overview-icon" style="--tone: var(--hui-accent)">
          <Icon name="UsersRound" :size="18" />
        </span>
        <span class="admin-overview-body">
          <small>平台账号</small>
          <strong>{{ users.length }}</strong>
          <span>{{ adminStats.activeUsers }} 启用 · {{ adminStats.pendingUsers }} 待激活</span>
        </span>
      </button>

      <button
        type="button"
        class="admin-overview-card"
        :class="{ 'is-active': tab === 'teams' }"
        @click="selectTab('teams')"
      >
        <span class="admin-overview-icon" style="--tone: var(--hui-info)">
          <Icon name="Layers3" :size="18" />
        </span>
        <span class="admin-overview-body">
          <small>工作团队</small>
          <strong>{{ teams.length }}</strong>
          <span>共 {{ adminStats.totalMembers }} 人次有效成员</span>
        </span>
      </button>

      <button
        type="button"
        class="admin-overview-card"
        :class="{ 'is-active': tab === 'policy' }"
        @click="selectTab('policy')"
      >
        <span class="admin-overview-icon" style="--tone: var(--hui-success)">
          <Icon name="ShieldCheck" :size="18" />
        </span>
        <span class="admin-overview-body">
          <small>安全与入口策略</small>
          <strong style="font-size: 15px">
            {{ savedSecurityPolicy.requireTotpForSensitiveActions ? 'TOTP 强制' : '密码轻量模式' }}
          </strong>
          <span>
            取用验证{{ savedSecurityPolicy.requireStepUpForReveal ? '开' : '关' }} · 密码≥{{ passwordMinimum }}位
          </span>
        </span>
      </button>

      <button
        type="button"
        class="admin-overview-card"
        :class="{ 'is-active': tab === 'status' }"
        @click="selectTab('status')"
      >
        <span
          class="admin-overview-icon"
          :style="{ '--tone': status?.recoveryMode ? 'var(--hui-error)' : 'var(--hui-warn)' }"
        >
          <Icon name="HardDrive" :size="18" />
        </span>
        <span class="admin-overview-body">
          <small>运行与加密备份</small>
          <strong style="font-size: 15px">
            {{ status ? (status.recoveryMode ? '恢复模式' : `v${status.appVersion} 正常`) : '加载中…' }}
          </strong>
          <span>
            {{ backups.length ? `${backups.length} 份备份（已转存 ${adminStats.transferredBackups}）` : '暂无离线备份记录' }}
          </span>
        </span>
      </button>
    </div>

    <Transition name="hui-view" mode="out-in">
    <!-- Users Tab -->
    <section v-if="tab === 'users'" key="admin-users" class="sheet">
      <div class="filters">
        <label class="field">
          <Icon name="Search" :size="15" />
          <input v-model="userSearch" type="search" placeholder="搜索姓名、用户名或岗位" />
        </label>
        <div class="pill-group">
          <button
            type="button"
            class="filter-pill"
            :class="{ 'is-active': userStatusFilter === 'all' }"
            @click="userStatusFilter = 'all'"
          >
            全部 <small>{{ users.length }}</small>
          </button>
          <button
            type="button"
            class="filter-pill"
            :class="{ 'is-active': userStatusFilter === 'active' }"
            @click="userStatusFilter = 'active'"
          >
            启用 <small>{{ adminStats.activeUsers }}</small>
          </button>
          <button
            type="button"
            class="filter-pill"
            :class="{ 'is-active': userStatusFilter === 'pending_activation' }"
            @click="userStatusFilter = 'pending_activation'"
          >
            待激活 <small>{{ adminStats.pendingUsers }}</small>
          </button>
          <button
            type="button"
            class="filter-pill"
            :class="{ 'is-active': userStatusFilter === 'frozen' }"
            @click="userStatusFilter = 'frozen'"
          >
            已冻结
          </button>
        </div>
      </div>
      <div class="scroller">
      <table>
        <thead>
          <tr>
            <th>姓名 / 用户名</th>
            <th>岗位</th>
            <th>系统角色</th>
            <th>离线 TOTP</th>
            <th>状态</th>
            <th>最近登录</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in pagedUsers" :key="u.id">
            <td>
              <span class="person">
                <span class="avatar" :style="{ '--person': u.avatarColor }">{{ u.displayName[0] }}</span>
                <span class="title-block">
                  <b>{{ u.displayName }}</b>
                  <small>{{ u.username }}</small>
                </span>
              </span>
            </td>
            <td>{{ u.jobTitle }}</td>
            <td>
              <HuiBadge :tone="u.isPlatformAdmin ? 'accent' : 'muted'" size="sm">
                {{ u.isPlatformAdmin ? '平台管理员' : '普通账号' }}
              </HuiBadge>
            </td>
            <td>
              <HuiBadge :tone="u.totpEnabled ? 'success' : 'muted'" size="sm">
                {{ u.totpEnabled ? '已绑定' : '未绑定' }}
              </HuiBadge>
            </td>
            <td>
              <HuiBadge
                :tone="
                  u.status === 'active'
                    ? 'success'
                    : u.status === 'pending_activation'
                      ? 'warn'
                      : 'error'
                "
                size="sm"
              >
                {{
                  u.status === 'active'
                    ? '启用'
                    : u.status === 'pending_activation'
                      ? '待激活'
                      : u.status === 'frozen'
                        ? '已冻结'
                        : '恢复锁定'
                }}
              </HuiBadge>
            </td>
            <td>{{ formatDate(u.lastLoginAt, true) }}</td>
            <td>
              <small v-if="u.id === appStore.session.user?.id" style="color: var(--hui-muted)">当前账号</small>
              <div v-else class="table-action-group">
                <button
                  v-if="u.status === 'active' || u.status === 'pending_activation'"
                  type="button" class="action-chip" @click="accountAction = { user: u, action: 'password' }"
                >重置密码</button>
                <button type="button" class="action-chip" :disabled="Boolean(resettingUserId)" @click="resetUser(u)">
                  {{ resettingUserId === u.id ? '生成中…' : u.status === 'pending_activation' ? '重发激活码' : '重置激活' }}
                </button>
                <button
                  v-if="u.status !== 'frozen'"
                  type="button"
                  class="action-chip is-danger"
                  @click="freezeUser(u)"
                >
                  冻结
                </button>
                <button type="button" class="action-chip is-danger" @click="accountAction = { user: u, action: 'remove' }">
                  移除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      </div>
      <HuiPagination
        :page="userPage"
        :page-size="userPageSize"
        :total="filteredUsers.length"
        :page-size-options="[15, 30, 50]"
        @update:page="userPage = $event"
        @update:page-size="userPageSize = $event"
      />
    </section>

    <!-- Teams Tab -->
    <section v-else-if="tab === 'teams'" key="admin-teams" class="sheet scroller">
      <table>
        <thead>
          <tr>
            <th>团队名称</th>
            <th>标识</th>
            <th>有效成员</th>
            <th>MCP 接入</th>
            <th>创建时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in pagedTeams" :key="t.id">
            <td><b>{{ t.name }}</b></td>
            <td><code>{{ t.slug }}</code></td>
            <td>{{ t.memberCount }}</td>
            <td>
              <HuiSwitch
                :model-value="t.mcpEnabled"
                :label="t.mcpEnabled ? '已开启' : '已关闭'"
                @update:model-value="toggleTeamMcp(t)"
              />
            </td>
            <td>{{ formatDate(t.createdAt, true) }}</td>
          </tr>
        </tbody>
      </table>
      <HuiPagination
        v-if="teams.length > teamPageSize"
        :page="teamPage"
        :page-size="teamPageSize"
        :total="teams.length"
        :page-size-options="[15, 30, 50]"
        @update:page="teamPage = $event"
        @update:page-size="teamPageSize = $event"
      />
    </section>

    <!-- System Settings: Balanced 2-Column Bento Layout -->
    <div v-else-if="tab === 'policy'" key="admin-policy" class="settings-bento">
      <!-- Left Column: Brand + Auth & Verification Policy -->
      <div class="settings-col">
        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="Waypoints" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>系统名称与品牌标识</h2>
                <HuiBadge tone="success" size="sm" lamp style="margin-left: auto">实时生效</HuiBadge>
              </div>
              <p>自定义侧栏标题、登录页与标签页标题，并作为新绑定 TOTP 的发行方名称。</p>
            </div>
          </div>

          <form @submit.prevent="saveBranding">
            <div class="form-cols">
              <label class="form-group">
                <span>系统名称（1–40 字）</span>
                <input
                  v-model="brandingForm.systemName"
                  class="form-input"
                  maxlength="40"
                  required
                  placeholder="例如：PharosDeck / 研发服务中心"
                />
              </label>
              <label class="form-group">
                <span>系统副标题（选填）</span>
                <input
                  v-model="brandingForm.systemSubtitle"
                  class="form-input"
                  maxlength="80"
                  placeholder="例如：灯塔 · 团队内网服务中心"
                />
              </label>
            </div>

            <div class="brand-preview-strip">
              <small>实时预览</small>
              <span
                class="row"
                style="gap: 7px; font-size: 14.5px; font-weight: 650; color: var(--hui-text); letter-spacing: -0.02em"
              >
                <Icon name="Pharos" :size="18" style="color: var(--hui-accent)" />
                <span>{{ brandingForm.systemName.trim() || 'PharosDeck' }}</span>
              </span>
              <small v-if="brandingForm.systemSubtitle.trim()">
                · {{ brandingForm.systemSubtitle.trim() }}
              </small>
            </div>

            <div class="form-footer" style="margin-top: 10px">
              <button
                type="button"
                class="btn sm"
                @click="
                  brandingForm = {
                    systemName: 'PharosDeck',
                    systemSubtitle: '灯塔 · 团队内网服务中心',
                  }
                "
              >
                填入默认
              </button>
              <button type="submit" class="btn primary sm" :disabled="brandingSaving">
                <Icon name="Check" :size="14" />
                {{ brandingSaving ? '保存中…' : '保存品牌设置' }}
              </button>
            </div>
          </form>
        </section>

        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="ShieldCheck" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>凭据取用与验证策略</h2>
                <HuiBadge tone="accent" size="sm" style="margin-left: auto">全局开关</HuiBadge>
              </div>
              <p>统一控制取用凭据是否要求二次验证与动态口令；关闭后仍强制校验授权、自动隐藏与事务审计。</p>
            </div>
          </div>

          <div class="setting-item">
            <div class="setting-item-main">
              <b>取用凭据时要求二次验证</b>
              <small>开启后，查看或复制明文需在 5 分钟内完成二次验证；关闭后授权成员可直接取用。</small>
            </div>
            <HuiSwitch
              :model-value="securityPolicyForm.requireStepUpForReveal"
              :label="securityPolicyForm.requireStepUpForReveal ? '已开启' : '已关闭'"
              aria-label="取用凭据时要求二次验证开关"
              @update:model-value="securityPolicyForm.requireStepUpForReveal = $event"
            />
          </div>

          <div class="setting-item">
            <div class="setting-item-main">
              <b>敏感操作与凭据权限强制动态口令（TOTP）</b>
              <small>关闭后不强制绑定 6 位验证码，二次验证与改密仅校验平台登录密码。</small>
            </div>
            <HuiSwitch
              :model-value="securityPolicyForm.requireTotpForSensitiveActions"
              :label="securityPolicyForm.requireTotpForSensitiveActions ? '已开启' : '已关闭'"
              aria-label="敏感操作与凭据权限强制动态口令开关"
              @update:model-value="securityPolicyForm.requireTotpForSensitiveActions = $event"
            />
          </div>

          <div class="form-footer" style="margin-top: 14px">
            <button
              type="button"
              class="btn sm"
              @click="hydrateSecurityPolicyDraft(savedSecurityPolicy)"
            >
              还原
            </button>
            <button
              type="button"
              class="btn primary sm"
              :disabled="securityPolicySaving"
              @click="saveSecurityPolicy"
            >
              <Icon name="ShieldCheck" :size="14" />
              {{ securityPolicySaving ? '保存中…' : '保存验证策略' }}
            </button>
          </div>
        </section>

        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="Clock3" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>登录会话与超时策略</h2>
                <HuiBadge tone="success" size="sm" lamp style="margin-left: auto">实时生效</HuiBadge>
              </div>
              <p>自定义空闲自动注销与最长登录有效期，避免日常办公频繁掉线；保存后立即作用于所有活跃会话。</p>
            </div>
          </div>

          <div class="pill-group" style="margin-bottom: 10px">
            <button
              type="button"
              class="filter-pill"
              :class="{
                'is-active':
                  sessionPolicyForm.sessionIdleMinutes === 30 &&
                  sessionPolicyForm.sessionMaxHours === 8,
              }"
              @click="applySessionPreset('strict')"
            >
              严格安全
            </button>
            <button
              type="button"
              class="filter-pill"
              :class="{
                'is-active':
                  sessionPolicyForm.sessionIdleMinutes === 480 &&
                  sessionPolicyForm.sessionMaxHours === 168,
              }"
              @click="applySessionPreset('workday')"
            >
              常规办公（推荐）
            </button>
            <button
              type="button"
              class="filter-pill"
              :class="{
                'is-active':
                  sessionPolicyForm.sessionIdleMinutes === 0 &&
                  sessionPolicyForm.sessionMaxHours === 720,
              }"
              @click="applySessionPreset('intranet')"
            >
              内网长驻
            </button>
          </div>

          <form @submit.prevent="saveSessionPolicy">
            <div class="session-policy-grid">
              <label class="form-group">
                <span>空闲自动注销时长（分钟）</span>
                <input
                  v-model.number="sessionPolicyForm.sessionIdleMinutes"
                  class="form-input"
                  type="number"
                  min="0"
                  max="43200"
                  step="1"
                  required
                />
                <small style="color: var(--hui-muted)">填 0 表示不因空闲自动注销；正数范围 5 ~ 43200 分钟（30 天）</small>
              </label>

              <label class="form-group">
                <span>最长登录有效期（小时）</span>
                <input
                  v-model.number="sessionPolicyForm.sessionMaxHours"
                  class="form-input"
                  type="number"
                  min="1"
                  max="720"
                  step="1"
                  required
                />
                <small style="color: var(--hui-muted)">超过此时长须重新登录，范围 1 ~ 720 小时（30 天）</small>
              </label>

              <label class="form-group">
                <span>二次验证免重复窗口（分钟）</span>
                <input
                  v-model.number="sessionPolicyForm.stepUpWindowMinutes"
                  class="form-input"
                  type="number"
                  min="1"
                  max="120"
                  step="1"
                  required
                />
                <small style="color: var(--hui-muted)">通过二次验证后免重复输入密码/动态口令的时长（1 ~ 120 分钟）</small>
              </label>
            </div>

            <div class="form-footer" style="margin-top: 12px">
              <button
                type="button"
                class="btn sm"
                @click="hydrateSessionPolicyDraft(savedSessionPolicy)"
              >
                还原
              </button>
              <button type="submit" class="btn primary sm" :disabled="sessionPolicySaving">
                <Icon name="Clock3" :size="14" />
                {{ sessionPolicySaving ? '保存中…' : '保存会话策略' }}
              </button>
            </div>
          </form>
        </section>

        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="LockKeyhole" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <h2>平台登录密码长度</h2>
              <p>仅作用于之后设置、修改或重置的新密码，不强制字符类型组合。</p>
            </div>
          </div>

          <form class="setting-item" @submit.prevent="savePasswordPolicy">
            <div class="setting-item-main">
              <b>最短密码位数</b>
              <small>可配置范围 {{ MIN_PASSWORD_LENGTH }} 至 {{ MAX_PASSWORD_MINIMUM }} 位</small>
            </div>
            <input
              v-model.number="passwordDraft"
              class="form-input"
              style="width: 76px; text-align: center"
              type="number"
              :min="MIN_PASSWORD_LENGTH"
              :max="MAX_PASSWORD_MINIMUM"
              step="1"
              required
              :disabled="passwordSaving"
            />
            <button type="submit" class="btn primary sm" :disabled="passwordSaving || passwordDraft === passwordMinimum">
              <Icon name="Check" :size="14" />{{ passwordSaving ? '保存中…' : '保存' }}
            </button>
          </form>
        </section>
      </div>

      <!-- Right Column: Entry URL Policy + Live Rule Tester + Baseline -->
      <div class="settings-col">
        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="Globe" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>内网域名与 HTTP 放行策略</h2>
                <HuiBadge tone="success" size="sm" lamp style="margin-left: auto">免重启生效</HuiBadge>
              </div>
              <p>控制允许登记与跳转的内网主机、网段及 HTTP 协议放行规则。</p>
            </div>
          </div>

          <div class="setting-item">
            <div class="setting-item-main">
              <b>允许白名单内主机使用 HTTP 协议</b>
              <small>开启后命中「允许主机」的服务均支持 HTTP 与 HTTPS，打开 HTTP 时仍提示风险。</small>
            </div>
            <HuiSwitch
              :model-value="allowHttpForAllowedHosts"
              :label="allowHttpForAllowedHosts ? '已开启' : '仅白名单'"
              @update:model-value="allowHttpForAllowedHosts = $event"
            />
          </div>

          <div class="setting-item">
            <div class="setting-item-main">
              <b>严格拦截 URL 中的敏感参数名</b>
              <small>关闭时允许登记含 token / key / session 等参数的内网链接（后台探测仍不发查询串）。</small>
            </div>
            <HuiSwitch
              :model-value="blockSensitiveUrlParams"
              :label="blockSensitiveUrlParams ? '已开启' : '已关闭'"
              @update:model-value="blockSensitiveUrlParams = $event"
            />
          </div>

          <div class="setting-item" style="margin-bottom: 14px">
            <div class="setting-item-main">
              <b>允许检测公网与本机已放行入口存活</b>
              <small>开启后，命中允许主机策略的公网域名、外部 IP 与本机回环入口均可检测存活（始终拦截云元数据等高危地址）；关闭后仅测私有内网段。</small>
            </div>
            <HuiSwitch
              :model-value="allowProbeExternalHosts"
              :label="allowProbeExternalHosts ? '已开启' : '仅私网'"
              @update:model-value="allowProbeExternalHosts = $event"
            />
          </div>

          <label class="form-group">
            <span>允许的主机域名与网段（每行一条，支持 * 与 CIDR）</span>
            <textarea
              v-model="allowedHostsText"
              class="form-input"
              rows="4"
              placeholder="*.intra.example&#10;127.0.0.1&#10;192.168.0.0/16"
            />
          </label>
          <div class="pill-group" style="margin: -6px 0 14px">
            <button
              type="button"
              class="filter-pill"
              @click="appendPatterns('allowed', ['localhost', '127.0.0.1', '::1', '*.localhost'])"
            >
              + 本机回环
            </button>
            <button
              type="button"
              class="filter-pill"
              @click="appendPatterns('allowed', ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '*.local', '*.internal'])"
            >
              + 私有网段
            </button>
            <button
              type="button"
              class="filter-pill"
              @click="appendPatterns('allowed', ['*'])"
            >
              + 任意主机 (*)
            </button>
          </div>

          <label class="form-group">
            <span>
              单独放行的 HTTP 主机 / 网段
              <small v-if="allowHttpForAllowedHosts" style="margin-left: 4px">（上方总开关已开启，此为额外补充）</small>
            </span>
            <textarea
              v-model="legacyHttpText"
              class="form-input"
              rows="3"
              placeholder="127.0.0.1&#10;192.168.0.0/16&#10;legacy.intra.example"
            />
          </label>
          <div class="pill-group" style="margin: -6px 0 14px">
            <button
              type="button"
              class="filter-pill"
              @click="appendPatterns('http', ['localhost', '127.0.0.1', '::1', '*.localhost'])"
            >
              + 本机回环
            </button>
            <button
              type="button"
              class="filter-pill"
              @click="appendPatterns('http', ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '*.local', '*.internal'])"
            >
              + 私有网段
            </button>
            <button
              type="button"
              class="filter-pill"
              @click="legacyHttpText = ''"
            >
              清空（严格 HTTPS）
            </button>
          </div>

          <div class="form-footer" style="margin-top: 12px">
            <button type="button" class="btn sm" @click="hydratePolicyDraft(savedPolicy)">
              还原
            </button>
            <button
              type="button"
              class="btn primary sm"
              :disabled="policySaving"
              @click="saveUrlPolicy"
            >
              <Icon name="ShieldCheck" :size="14" />
              {{ policySaving ? '保存中…' : '保存入口策略' }}
            </button>
          </div>
        </section>

        <section class="sheet settings-card">
          <div class="settings-head" style="margin-bottom: 10px">
            <span class="settings-head-icon"><Icon name="Search" :size="15" /></span>
            <div style="flex: 1; min-width: 0">
              <h2>规则即时测试与安全基线</h2>
              <p>使用当前草稿规则即时验证任意待登记入口是否放行。</p>
            </div>
          </div>

          <form class="row" style="gap: 8px; margin-bottom: 12px" @submit.prevent="runTestUrlPolicy">
            <input
              v-model="testUrlInput"
              class="form-input"
              placeholder="http://orders.intra.example:8080/?token=dev"
              style="flex: 1"
            />
            <button type="submit" class="btn primary sm" :disabled="testingUrl">测试</button>
          </form>

          <div
            v-if="testUrlResult"
            :class="
              testUrlResult.allowed
                ? testUrlResult.isLegacyHttp
                  ? 'alert'
                  : 'hint'
                : 'danger-banner'
            "
            style="margin-bottom: 12px"
          >
            <Icon
              :name="
                testUrlResult.allowed
                  ? testUrlResult.isLegacyHttp
                    ? 'TriangleAlert'
                    : 'CircleCheck'
                  : 'CircleAlert'
              "
              :size="16"
            />
            <span v-if="testUrlResult.allowed">
              <strong>放行</strong>（{{ testUrlResult.host }} ·
              {{ testUrlResult.isLegacyHttp ? 'HTTP 明文入口' : 'HTTPS 加密入口' }}）
            </span>
            <span v-else>
              <strong>拦截：</strong>{{ testUrlResult.error }}
            </span>
          </div>

          <div class="baseline-row">
            <Icon name="ShieldCheck" :size="15" style="color: var(--hui-success); margin-top: 2px; flex: none" />
            <span>始终拦截 <code>javascript:</code>、<code>data:</code>、<code>file:</code> 等脚本与本地协议</span>
          </div>
          <div class="baseline-row">
            <Icon name="ShieldCheck" :size="15" style="color: var(--hui-success); margin-top: 2px; flex: none" />
            <span>始终拦截 URL 内嵌账号密码（如 <code>https://user:pass@host</code>）</span>
          </div>
          <div class="baseline-row">
            <Icon name="ShieldCheck" :size="15" style="color: var(--hui-success); margin-top: 2px; flex: none" />
            <span>打开 HTTP 入口前提示明文风险，新标签页严格隔离 <code>noopener</code></span>
          </div>
        </section>
      </div>
    </div>

    <!-- Status & Backup Tab -->
    <div v-else-if="tab === 'status' && status" key="admin-status">
      <div class="stat-grid">
        <div class="kpi-card">
          <div class="kpi-label">应用 / SQLite 版本</div>
          <div class="kpi-value" style="font-size: 18px">
            v{{ status.appVersion }} · {{ status.sqliteVersion }}
          </div>
          <div class="kpi-sub">Node.js {{ status.nodeVersion }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">活动主密钥编号</div>
          <div class="kpi-value" style="font-size: 15px; font-family: var(--hui-mono)">
            {{ status.masterKeyId }}
          </div>
          <div class="kpi-sub">安装标识 {{ status.installId }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">数据库 / WAL 体积</div>
          <div class="kpi-value" style="font-size: 18px">
            {{ fmtBytes(status.dbSizeBytes) }}
          </div>
          <div class="kpi-sub">WAL {{ fmtBytes(status.walSizeBytes) }}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">数据卷可用空间</div>
          <div class="kpi-value" style="font-size: 18px">{{ fmtBytes(status.diskFreeBytes) }}</div>
          <div class="kpi-sub">本地持久卷</div>
        </div>
      </div>

      <!-- Portable System Migration Export & Import -->
      <div class="settings-bento" style="margin-bottom: 18px">
        <!-- Export Card -->
        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="Download" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>导出系统迁移备份包</h2>
                <HuiBadge tone="accent" size="sm" style="margin-left: auto">跨机免主密钥</HuiBadge>
              </div>
              <p>
                将团队、服务、入口、自定义排序、凭据、授权、站点图标与系统设置以口令加密打包为
                <code>.srbak</code> 文件；迁移到新服务器导入时自动以目标主机主密钥重新加密。
              </p>
            </div>
          </div>

          <form @submit.prevent="exportMigrationPackage">
            <div class="form-cols">
              <label class="form-group">
                <span>设置备份加密口令（至少 8 位）</span>
                <div class="migration-input-wrap">
                  <input
                    v-model="exportPassphrase"
                    class="form-input"
                    :type="exportShowPassphrase ? 'text' : 'password'"
                    minlength="8"
                    maxlength="128"
                    autocomplete="new-password"
                    placeholder="用于加密与新机导入解密"
                    required
                  />
                  <button
                    type="button"
                    class="migration-eye-btn"
                    :aria-label="exportShowPassphrase ? '隐藏口令' : '显示口令'"
                    @click="exportShowPassphrase = !exportShowPassphrase"
                  >
                    <Icon :name="exportShowPassphrase ? 'EyeOff' : 'Eye'" :size="15" />
                  </button>
                </div>
              </label>
              <label class="form-group">
                <span>确认备份口令</span>
                <input
                  v-model="exportPassphraseConfirm"
                  class="form-input"
                  :type="exportShowPassphrase ? 'text' : 'password'"
                  minlength="8"
                  maxlength="128"
                  autocomplete="new-password"
                  placeholder="再次输入备份口令"
                  required
                />
              </label>
            </div>

            <div class="setting-item">
              <div class="setting-item-main">
                <b>包含已缓存的站点图标</b>
                <small>将本机缓存的网站 Favicon 一并打包，新机离线环境无需重新抓取。</small>
              </div>
              <HuiSwitch
                :model-value="exportIncludeFavicons"
                :label="exportIncludeFavicons ? '包含' : '跳过'"
                @update:model-value="exportIncludeFavicons = $event"
              />
            </div>

            <div class="setting-item">
              <div class="setting-item-main">
                <b>包含历史审计日志（最近 5000 条）</b>
                <small>保留操作追溯记录；如仅需迁移配置与数据可关闭以减小文件体积。</small>
              </div>
              <HuiSwitch
                :model-value="exportIncludeAudit"
                :label="exportIncludeAudit ? '包含' : '跳过'"
                @update:model-value="exportIncludeAudit = $event"
              />
            </div>

            <label class="form-group" style="margin-top: 10px; margin-bottom: 14px">
              <span>监控历史导出范围（文件上限 24 MiB，解压后上限 128 MiB）</span>
              <select v-model="exportProbeHistoryMode" class="form-input">
                <option value="24h">最近 24 小时原始明细 + 全量聚合（推荐，明细上限 50,000 条）</option>
                <option value="business_only">仅业务数据（保留监控配置与维护计划，排除探测、聚合、故障与通知记录）</option>
                <option value="rollups_only">仅迁移小时 / 每日聚合统计（不含原始明细）</option>
                <option value="7d">最近 7 天原始明细 + 全量聚合（明细上限 200,000 条）</option>
              </select>
            </label>

            <div
              v-if="exportPassphraseConfirm && exportPassphrase !== exportPassphraseConfirm"
              class="alert"
              style="margin-bottom: 12px"
            >
              <Icon name="TriangleAlert" :size="15" />
              <span>两次输入的备份口令不一致，请核对后再导出。</span>
            </div>

            <div v-if="lastExportSummary" class="hint" style="margin-bottom: 12px">
              <Icon name="CircleCheck" :size="16" />
              <span>
                已导出 <code>{{ lastExportSummary.fileName }}</code>（{{ fmtBytes(lastExportSummary.sizeBytes) }}）：
                {{ lastExportSummary.counts.teams }} 团队 · {{ lastExportSummary.counts.services }} 服务 ·
                {{ lastExportSummary.counts.entries }} 入口 · {{ lastExportSummary.counts.credentials }} 凭据 ·
                {{ lastExportSummary.counts.users }} 账号
                <template v-if="lastExportSummary.probeHistoryMeta">
                  · 监控历史（{{ probeHistoryModeLabel(lastExportSummary.probeHistoryMeta.mode) }}：原始
                  {{ lastExportSummary.probeHistoryMeta.exportedRawCount }} 条 / 聚合
                  {{ lastExportSummary.probeHistoryMeta.hourlyCount }} 小时 +
                  {{ lastExportSummary.probeHistoryMeta.dailyCount }} 日）
                </template>
              </span>
            </div>

            <div
              v-if="lastExportSummary?.probeHistoryMeta?.truncated"
              class="alert"
              style="margin-bottom: 12px"
            >
              <Icon name="TriangleAlert" :size="16" />
              <span>
                监控原始明细已截断：所选时间窗口内共有
                <strong>{{ lastExportSummary.probeHistoryMeta.totalRawCount }}</strong> 条原始探测记录，本次导出保留最新的
                <strong>{{ lastExportSummary.probeHistoryMeta.exportedRawCount }}</strong> 条；90 天小时聚合与 365 天每日聚合已完整打包。
              </span>
            </div>

            <div class="form-footer">
              <small style="margin-right: auto; color: var(--hui-muted)">AES-256-GCM + scrypt 端到端加密</small>
              <button
                type="submit"
                class="btn primary sm"
                :disabled="
                  exportingMigration ||
                  exportPassphrase.length < 8 ||
                  exportPassphrase !== exportPassphraseConfirm
                "
              >
                <Icon name="Download" :size="14" />
                {{ exportingMigration ? '正在加密打包…' : '导出加密迁移包 (.srbak)' }}
              </button>
            </div>
          </form>
        </section>

        <!-- Import Card -->
        <section class="sheet settings-card">
          <div class="settings-head">
            <span class="settings-head-icon"><Icon name="Upload" :size="16" /></span>
            <div style="flex: 1; min-width: 0">
              <div class="row" style="gap: 8px">
                <h2>导入系统迁移备份包</h2>
                <HuiBadge tone="success" size="sm" style="margin-left: auto">先预览再导入</HuiBadge>
              </div>
              <p>
                选择从源实例导出的 <code>.srbak</code> 文件并输入口令，核对包内清单后可选择全量替换或增量合并导入。
              </p>
            </div>
          </div>

          <div
            class="migration-dropzone"
            :class="{ 'is-dragging': importDragging, 'has-file': Boolean(importFileName) }"
            @dragover.prevent="importDragging = true"
            @dragleave.prevent="importDragging = false"
            @drop.prevent="onImportDrop"
          >
            <input
              ref="importFileInputRef"
              type="file"
              accept=".srbak,.json,application/json"
              @change="onImportFileChange"
            />
            <Icon :name="importFileName ? 'CircleCheck' : 'Upload'" :size="20" style="color: var(--hui-accent)" />
            <div class="migration-dropzone-title">
              {{ importFileName ? importFileName : '点击选择或拖放 .srbak 迁移备份文件' }}
            </div>
            <div class="migration-dropzone-sub">
              {{
                importFileName
                  ? `已读取 ${fmtBytes(importFileSize)} · 点击可重新选择`
                  : '支持最大 24 MiB 的 PharosDeck 加密迁移包'
              }}
            </div>
          </div>

          <form class="row" style="gap: 8px; margin-bottom: 10px" @submit.prevent="previewMigrationPackage">
            <div class="migration-input-wrap" style="flex: 1">
              <input
                v-model="importPassphrase"
                class="form-input"
                :type="importShowPassphrase ? 'text' : 'password'"
                autocomplete="current-password"
                placeholder="输入导出时设置的备份解密口令"
              />
              <button
                type="button"
                class="migration-eye-btn"
                :aria-label="importShowPassphrase ? '隐藏口令' : '显示口令'"
                @click="importShowPassphrase = !importShowPassphrase"
              >
                <Icon :name="importShowPassphrase ? 'EyeOff' : 'Eye'" :size="15" />
              </button>
            </div>
            <button
              v-if="importFileName"
              type="button"
              class="btn sm"
              @click="clearImportFile"
            >
              清除
            </button>
            <button
              type="submit"
              class="btn primary sm"
              :disabled="previewingMigration || !importBundleText || !importPassphrase"
            >
              <Icon name="Search" :size="14" />
              {{ previewingMigration ? '解密校验中…' : '解析预览' }}
            </button>
          </form>

          <!-- Decrypted Preview Panel -->
          <div v-if="migrationPreview" class="migration-preview-box">
            <div class="row" style="gap: 8px; flex-wrap: wrap">
              <strong style="font-size: 13px">
                {{ migrationPreview.sourceSystemName || 'PharosDeck' }}
                （v{{ migrationPreview.sourceAppVersion }}）
              </strong>
              <HuiBadge tone="success" size="sm">签名校验通过</HuiBadge>
              <small style="margin-left: auto; color: var(--hui-muted)">
                导出于 {{ formatDate(migrationPreview.exportedAt, true) }}
              </small>
            </div>

            <div class="migration-stat-chips">
              <div class="migration-stat-chip">
                <small>平台账号</small>
                <strong>{{ migrationPreview.counts.users }}</strong>
              </div>
              <div class="migration-stat-chip">
                <small>团队 / 环境</small>
                <strong>{{ migrationPreview.counts.teams }} / {{ migrationPreview.counts.environments }}</strong>
              </div>
              <div class="migration-stat-chip">
                <small>服务 / 入口</small>
                <strong>{{ migrationPreview.counts.services }} / {{ migrationPreview.counts.entries }}</strong>
              </div>
              <div class="migration-stat-chip">
                <small>加密凭据</small>
                <strong>{{ migrationPreview.counts.credentials }}</strong>
              </div>
              <div class="migration-stat-chip">
                <small>有效授权 / MCP</small>
                <strong>{{ migrationPreview.counts.grants }} / {{ migrationPreview.counts.mcpConnections }}</strong>
              </div>
              <div class="migration-stat-chip">
                <small>图标 / 审计</small>
                <strong>{{ migrationPreview.counts.favicons }} / {{ migrationPreview.counts.auditEvents }}</strong>
              </div>
            </div>

            <div v-if="migrationPreview.teams.length" class="pill-group" style="margin-bottom: 10px">
              <span v-for="t in migrationPreview.teams" :key="t.slug" class="filter-pill" style="cursor: default">
                {{ t.name }} <small>{{ t.serviceCount }} 服务 · {{ t.credentialCount }} 凭据</small>
              </span>
            </div>

            <div
              v-if="migrationPreview.probeHistoryMeta"
              :class="migrationPreview.probeHistoryMeta.truncated ? 'alert' : 'hint'"
              style="margin-bottom: 10px; font-size: 12px"
            >
              <Icon
                :name="migrationPreview.probeHistoryMeta.truncated ? 'TriangleAlert' : 'Activity'"
                :size="15"
              />
              <span v-if="migrationPreview.probeHistoryMeta.truncated">
                <strong>监控原始明细存在截断：</strong>该备份包模式为「{{ probeHistoryModeLabel(migrationPreview.probeHistoryMeta.mode) }}」，包含最新
                {{ migrationPreview.probeHistoryMeta.exportedRawCount }} / {{ migrationPreview.probeHistoryMeta.totalRawCount }} 条原始记录，以及
                {{ migrationPreview.probeHistoryMeta.hourlyCount }} 条小时聚合与
                {{ migrationPreview.probeHistoryMeta.dailyCount }} 条每日聚合。
              </span>
              <span v-else>
                监控历史（{{ probeHistoryModeLabel(migrationPreview.probeHistoryMeta.mode) }}）：原始明细
                {{ migrationPreview.probeHistoryMeta.exportedRawCount }} 条 · 小时聚合
                {{ migrationPreview.probeHistoryMeta.hourlyCount }} 桶 · 每日聚合
                {{ migrationPreview.probeHistoryMeta.dailyCount }} 桶（导入旧包如缺少聚合将自动补齐）。
              </span>
            </div>

            <div class="migration-mode-grid">
              <label
                class="migration-mode-card is-danger"
                :class="{ 'is-selected': importMode === 'replace' }"
              >
                <input v-model="importMode" type="radio" value="replace" />
                <span>
                  <b>全量替换迁移（新机推荐）</b>
                  <small>覆盖本机业务数据与系统设置，自动以本机主密钥重加密凭据并保持当前管理员在线。</small>
                </span>
              </label>
              <label
                class="migration-mode-card"
                :class="{ 'is-selected': importMode === 'merge' }"
              >
                <input v-model="importMode" type="radio" value="merge" />
                <span>
                  <b>增量合并导入（保留现有）</b>
                  <small>仅导入本机不存在的团队、服务、入口、凭据与账号，冲突项自动跳过。</small>
                </span>
              </label>
            </div>

            <div class="form-footer" style="margin-top: 8px">
              <small style="margin-right: auto; color: var(--hui-muted)">
                来源实例 <code>{{ migrationPreview.sourceInstallId }}</code>
              </small>
              <button
                type="button"
                class="btn sm"
                :class="importMode === 'replace' ? 'danger' : 'primary'"
                :disabled="importingMigration"
                @click="executeMigrationImport"
              >
                <Icon name="Upload" :size="14" />
                {{
                  importingMigration
                    ? '正在事务导入…'
                    : importMode === 'replace'
                      ? '执行全量替换导入'
                      : '执行增量合并导入'
                }}
              </button>
            </div>
          </div>

          <div v-if="lastImportResult" class="hint" style="margin-top: 10px">
            <Icon name="CircleCheck" :size="16" />
            <span>
              <strong>{{ lastImportResult.mode === 'replace' ? '全量迁移完成' : '增量合并完成' }}：</strong>
              已导入 {{ lastImportResult.imported.teams }} 团队、{{ lastImportResult.imported.services }} 服务、
              {{ lastImportResult.imported.entries }} 入口、{{ lastImportResult.imported.credentials }} 凭据、
              {{ lastImportResult.imported.users }} 账号、{{ lastImportResult.imported.favicons }} 图标
              <template
                v-if="
                  lastImportResult.mode === 'merge' &&
                  (lastImportResult.skipped.teams ||
                    lastImportResult.skipped.services ||
                    lastImportResult.skipped.credentials)
                "
              >
                （已跳过重复：{{ lastImportResult.skipped.teams }} 团队 / {{ lastImportResult.skipped.services }} 服务 /
                {{ lastImportResult.skipped.credentials }} 凭据）
              </template>
              <template v-if="lastImportResult.currentAdminStrategy === 'preserved_local_admin'">
                · 已保留当前本地管理员账号与会话防止失联。
              </template>
              <template v-else-if="lastImportResult.currentAdminStrategy === 'linked_same_username'">
                · 已将当前会话衔接至备份中的同名管理员账号。
              </template>
            </span>
          </div>
        </section>
      </div>

      <section class="sheet block">
        <div class="row" style="gap: 8px; flex-wrap: wrap; margin-bottom: 4px">
          <h2 style="margin: 0">宿主机底层快照（SQLite Online Backup + age 公钥）</h2>
          <small style="color: var(--hui-muted)">适合整库灾备与宿主机命令行恢复（需配合宿主机 master-key）</small>
        </div>
        <div class="row" style="margin: 12px 0 16px; flex-wrap: wrap">
          <input
            v-model="backupRecipient"
            class="form-input"
            placeholder="留空则使用配置目录中的 backup-recipient.pub，或填入 age1... 公钥"
            style="flex: 1; min-width: 240px"
          />
          <button
            type="button"
            class="btn"
            :disabled="generatingAgeKey"
            @click="generateAgeKeyPair"
          >
            <Icon name="KeyRound" :size="14" />
            {{ generatingAgeKey ? '生成中…' : '生成 age 密钥' }}
          </button>
          <button type="button" class="btn primary" @click="triggerBackup">
            <Icon name="HardDrive" :size="14" />立即创建快照
          </button>
        </div>

        <div class="scroller">
          <table>
            <thead>
              <tr>
                <th>备份文件</th>
                <th>体积</th>
                <th>创建时间</th>
                <th>异机转存状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!backups.length">
                <td colspan="5" style="text-align: center; color: var(--hui-muted); padding: 24px">
                  暂无宿主机 age 快照记录；日常系统迁移推荐使用上方「加密迁移包 (.srbak)」直接导入导出。
                </td>
              </tr>
              <tr v-for="b in pagedBackups" :key="b.id">
                <td><code>{{ b.fileName }}</code></td>
                <td>{{ fmtBytes(b.sizeBytes) }}</td>
                <td>{{ formatDate(b.createdAt, true) }}</td>
                <td>
                  <HuiBadge :tone="b.transferredAt ? 'success' : 'warn'" size="sm">
                    {{
                      b.transferredAt ? `已转存 (${formatDate(b.transferredAt, true)})` : '待移出宿主机'
                    }}
                  </HuiBadge>
                </td>
                <td>
                  <div class="table-action-group">
                    <button
                      type="button"
                      class="action-chip"
                      @click="downloadAgeBackupFile(b.id, b.fileName, 'backup')"
                    >
                      下载 .age
                    </button>
                    <button
                      type="button"
                      class="action-chip"
                      @click="downloadAgeBackupFile(b.id, b.fileName, 'manifest')"
                    >
                      清单
                    </button>
                    <button
                      v-if="!b.transferredAt"
                      type="button"
                      class="action-chip"
                      @click="markTransferred(b.id)"
                    >
                      确认已转存
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <HuiPagination
          v-if="backups.length > backupPageSize"
          :page="backupPage"
          :page-size="backupPageSize"
          :total="backups.length"
          :page-size-options="[10, 20, 50]"
          @update:page="backupPage = $event"
          @update:page-size="backupPageSize = $event"
        />
      </section>
    </div>

    <!-- System Audit Tab -->
    <section v-else key="admin-audit" class="sheet scroller">
      <table>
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
          <tr v-for="ev in sysAudit" :key="ev.id">
            <td>{{ formatDate(ev.createdAt, true) }}</td>
            <td>{{ ev.actorDisplayName }}</td>
            <td>{{ ev.action }}</td>
            <td>{{ ev.objectLabel }}</td>
            <td>
              <HuiBadge :tone="ev.result === 'success' ? 'success' : 'error'" size="sm">
                {{ ev.result }}
              </HuiBadge>
            </td>
            <td><small>{{ ev.requestId }}</small></td>
          </tr>
        </tbody>
      </table>
      <HuiPagination
        :page="sysAuditPage"
        :page-size="sysAuditPageSize"
        :total="sysAuditTotal"
        :page-size-options="[25, 50, 100]"
        @update:page="sysAuditPage = $event"
        @update:page-size="sysAuditPageSize = $event"
      />
    </section>
    </Transition>

    <AccountActionModal
      :target="accountAction" :minimum="passwordMinimum"
      @close="accountAction = null" @saved="finishAccountAction"
    />

    <!-- Create User Modal -->
    <Transition name="hui-modal">
      <div v-if="userModalOpen" class="modal-backdrop" @click.self="userModalOpen = false">
        <div ref="userModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="创建平台账号">
          <div class="modal-title">
            <h2>创建平台账号</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="userModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="createUser">
              <label class="form-group">
                <span>用户名（登录账号）</span>
                <input v-model="userForm.username" class="form-input" required autofocus />
              </label>
              <label class="form-group">
                <span>姓名</span>
                <input v-model="userForm.displayName" class="form-input" required />
              </label>
              <label class="form-group">
                <span>岗位 / 职责</span>
                <input v-model="userForm.jobTitle" class="form-input" />
              </label>
              <label class="radio" :class="{ checked: userForm.isPlatformAdmin }">
                <input v-model="userForm.isPlatformAdmin" type="checkbox" />
                <span>
                  <b>授予平台管理员角色</b>
                  <small style="display: block">负责账号与系统运维，无默认团队秘密读取权</small>
                </span>
              </label>
              <div class="form-footer">
                <button type="button" class="btn" @click="userModalOpen = false">取消</button>
                <button type="submit" class="btn primary">创建并生成一次性激活码</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Issued One-Time Activation Code Modal -->
    <Transition name="hui-modal">
      <div v-if="issuedActivation" class="modal-backdrop" @click.self="issuedActivation = null">
        <div ref="activationModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="一次性账号激活码">
          <div class="modal-title">
            <h2>一次性账号激活码</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="issuedActivation = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="alert">
              <Icon name="TriangleAlert" :size="17" />
              <span>请通过可信渠道发给本人，在 24 小时内到登录页选择「账号激活」。此码仅展示一次，重发后旧码立即失效。</span>
            </div>
            <div class="code-block">
              <div>用户名：{{ issuedActivation.username }}</div>
              <div>激活码：<code style="user-select: all; overflow-wrap: anywhere">{{ issuedActivation.code }}</code></div>
              <div>有效期至：{{ formatDate(issuedActivation.expiresAt, true) }}</div>
            </div>
            <div class="form-footer">
              <button type="button" class="btn" @click="issuedActivation = null">关闭</button>
              <button type="button" class="btn primary" @click="copyActivation">复制激活码</button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Generated age Backup Key Pair One-Time Modal -->
    <Transition name="hui-modal">
      <div v-if="generatedAgeKey" class="modal-backdrop" @click.self="generatedAgeKey = null">
        <div ref="ageKeyModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="age 备份密钥对已生成">
          <div class="modal-title">
            <h2>age 备份密钥对已生成</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="generatedAgeKey = null">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="alert">
              <Icon name="TriangleAlert" :size="17" />
              <span>
                公钥已保存至宿主机配置，可直接用于创建加密快照。下方<strong>解密私钥仅展示一次</strong>，服务端不留存，请立即下载或离线妥善保管！
              </span>
            </div>
            <div class="code-block">
              <div>公钥 (Recipient)：<code style="user-select: all; overflow-wrap: anywhere">{{ generatedAgeKey.recipient }}</code></div>
              <div style="margin-top: 8px">
                私钥 (Identity)：<code style="user-select: all; overflow-wrap: anywhere">{{ generatedAgeKey.identity }}</code>
              </div>
            </div>
            <div class="form-footer">
              <button type="button" class="btn" @click="generatedAgeKey = null">关闭</button>
              <button type="button" class="btn" @click="downloadGeneratedAgeIdentity">
                <Icon name="Download" :size="14" />下载私钥文件
              </button>
              <button type="button" class="btn primary" @click="copyGeneratedAgeIdentity">
                <Icon name="Copy" :size="14" />复制解密私钥
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Create Team Modal -->
    <Transition name="hui-modal">
      <div v-if="teamModalOpen" class="modal-backdrop" @click.self="teamModalOpen = false">
        <div ref="teamModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="初始化新团队">
          <div class="modal-title">
            <h2>初始化新团队</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="teamModalOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="createTeam">
              <label class="form-group">
                <span>团队名称</span>
                <input v-model="teamForm.name" class="form-input" placeholder="如 交易研发组" required autofocus />
              </label>
              <label class="form-group">
                <span>团队标识（slug）</span>
                <input v-model="teamForm.slug" class="form-input" placeholder="如 trading-rd" required />
              </label>
              <label class="form-group">
                <span>初始授权负责人</span>
                <select v-model="teamForm.initialManagerUserId" class="form-input" required>
                  <option value="">请选择成员账号…</option>
                  <option
                    v-for="u in users.filter((x) => x.status !== 'frozen')"
                    :key="u.id"
                    :value="u.id"
                  >
                    {{ u.displayName }} ({{ u.username }})
                  </option>
                </select>
              </label>
              <div class="form-footer">
                <button type="button" class="btn" @click="teamModalOpen = false">取消</button>
                <button type="submit" class="btn primary">创建团队</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>
