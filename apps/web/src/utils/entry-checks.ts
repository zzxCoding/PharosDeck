import {
  isAbnormalStatus,
  type EntryDto,
  type EntryHealthCardDto,
  type EntryStatus,
  type MonitorPolicy,
  type MonitorSnapshot,
} from '@service-router/contracts';
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch, type ComputedRef } from 'vue';
import { apiRequest, ApiClientError } from '../api/client';
import { appStore, getTeamDirectoryState } from '../stores/session';

export type CheckState = EntryStatus['state'] | 'idle' | 'checking' | 'failed';

export function useEntryChecks(entries: ComputedRef<EntryDto[]>) {
  const pending = reactive(new Set<string>());
  const failures = reactive(new Set<string>());
  const now = ref(Date.now());
  const clock = window.setInterval(() => { now.value = Date.now(); }, 15_000);
  let current: AbortController | undefined;
  const monitor = shallowRef<MonitorSnapshot>();
  const syncError = ref(false);
  let timer: number | undefined;
  let revision = 0;
  let saving = false;

  // 客户端只读快照，不依赖页面定时器发出探测。使用服务端时间计算剩余有效期。
  function accept(snapshot: MonitorSnapshot, teamId: string) {
    monitor.value = snapshot;
    syncError.value = false;
    const state = getTeamDirectoryState(teamId);
    const checks: typeof state.entryChecks = {};
    now.value = Date.now();
    for (const { entryId, url, status, expiresAt } of snapshot.results) {
      checks[entryId] = { url, status, expiresAt: now.value + expiresAt - snapshot.serverNow };
      const old = state.entryChecks[entryId];
      if (!old || old.status.checkedAt < status.checkedAt) failures.delete(entryId);
    }
    if (!current) state.entryChecks = checks;
    if (snapshot.healthByEntry) {
      state.entryHealth = snapshot.healthByEntry;
    }
    if (typeof snapshot.openIncidentCount === 'number' && teamId === appStore.activeTeamId) {
      appStore.openIncidentCount = snapshot.openIncidentCount;
    }
    if (typeof snapshot.activeMaintenanceCount === 'number' && teamId === appStore.activeTeamId) {
      appStore.activeMaintenanceCount = snapshot.activeMaintenanceCount;
    }
  }

  async function syncMonitor(policy?: MonitorPolicy) {
    const teamId = appStore.activeTeamId;
    if (!teamId || saving) return;
    const seq = ++revision;
    clearTimeout(timer);
    saving = Boolean(policy);
    let delay = 15_000;
    try {
      const snapshot = await apiRequest<MonitorSnapshot>(`/api/teams/${teamId}/monitor`, {
        method: policy ? 'PUT' : 'GET', body: policy, signal: AbortSignal.timeout(8000),
      });
      if (seq !== revision || teamId !== appStore.activeTeamId) return;
      accept(snapshot, teamId);
      if (snapshot.policy.enabled) {
        delay = snapshot.running ? 2000 : Math.min(delay, Math.max(700, (snapshot.nextRunAt ?? 0) - snapshot.serverNow + 500));
      } else delay = 60_000;
    } catch (error) {
      if (seq !== revision) return;
      if (policy) throw error;
      syncError.value = true;
      if (error instanceof ApiClientError && [401, 403, 404].includes(error.status)) {
        getTeamDirectoryState(teamId).entryChecks = {};
        monitor.value = undefined;
        delay = 0;
      }
    } finally {
      if (seq === revision) {
        saving = false;
        if (delay && !document.hidden) timer = window.setTimeout(() => void syncMonitor(), delay);
      }
    }
  }

  function onVisibility() {
    clearTimeout(timer);
    if (!document.hidden) void syncMonitor();
  }
  document.addEventListener('visibilitychange', onVisibility);
  watch(() => appStore.activeTeamId, () => {
    revision++;
    clearTimeout(timer);
    saving = false;
    monitor.value = undefined;
    syncError.value = false;
    void syncMonitor();
  }, { immediate: true });

  function cancel() {
    current?.abort();
    current = undefined;
    pending.clear();
    failures.clear();
  }

  // 切换团队、筛选条件或入口地址时，旧批次不能影响新的列表。
  watch(() => JSON.stringify([appStore.activeTeamId, entries.value.map(e => [e.id, e.url])]), cancel);
  onBeforeUnmount(() => {
    revision++;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    cancel();
    window.clearInterval(clock);
  });

  function savedStatus(entry: EntryDto) {
    const saved = getTeamDirectoryState(appStore.activeTeamId).entryChecks[entry.id];
    return saved && saved.url === entry.url && now.value < saved.expiresAt ? saved.status : undefined;
  }

  function healthFor(entry: EntryDto): EntryHealthCardDto | undefined {
    return getTeamDirectoryState(appStore.activeTeamId).entryHealth[entry.id];
  }

  function abnormal(entry: EntryDto) {
    // 复测期间保持异常行可见，等待有效的新结果再移除。
    const status = savedStatus(entry);
    if (status && isAbnormalStatus(status.state)) return true;
    return healthFor(entry)?.phase === 'down';
  }

  function statusFor(entry: EntryDto): { state: CheckState; status?: EntryStatus } {
    if (pending.has(entry.id)) return { state: 'checking' };
    if (failures.has(entry.id)) return { state: 'failed' };
    const status = savedStatus(entry);
    return status ? { state: status.state, status } : { state: 'idle' };
  }

  async function check(targets: EntryDto[]) {
    const teamId = appStore.activeTeamId;
    if (!teamId || !targets.length || current) return;
    const checks = getTeamDirectoryState(teamId).entryChecks;
    const batch = new AbortController();
    current = batch;
    for (const entry of targets) {
      failures.delete(entry.id);
      pending.add(entry.id);
    }
    let index = 0;
    async function worker() {
      while (!batch.signal.aborted && index < targets.length) {
        const entry = targets[index++]!;
        try {
          const status = await apiRequest<EntryStatus>(
            `/api/teams/${teamId}/entries/${entry.id}/status`,
            { method: 'POST', signal: AbortSignal.any([batch.signal, AbortSignal.timeout(8000)]) },
          );
          if (!batch.signal.aborted) {
            checks[entry.id] = { url: entry.url, status, expiresAt: Date.now() + 300_000 };
          }
        } catch {
          // 平台接口报错与被检测的业务入口不可达是两种状态。
          if (!batch.signal.aborted) failures.add(entry.id);
        } finally {
          if (!batch.signal.aborted) pending.delete(entry.id);
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    } finally {
      if (current === batch) {
        current = undefined;
        void syncMonitor();
      }
    }
  }

  const summary = computed(() => {
    const counts = { 异常: 0, 可达: 0, 跳过: 0, 未检测: 0, 检测中: 0, 检测失败: 0 };
    let latest = 0;
    for (const entry of entries.value) {
      const { state, status } = statusFor(entry);
      latest = Math.max(latest, status?.checkedAt ?? 0);
      if (state === 'idle') counts.未检测++;
      else if (state === 'checking') counts.检测中++;
      else if (state === 'failed') counts.检测失败++;
      else if (['blocked', 'example', 'unsupported'].includes(state)) counts.跳过++;
      else if (['reachable', 'auth', 'redirect'].includes(state)) counts.可达++;
      else counts.异常++;
    }
    if (counts.未检测 === entries.value.length) return '';
    const items = Object.entries(counts).filter(([, n]) => n).map(([name, n]) => name + ' ' + n);
    items.unshift(entries.value.length + ' 个入口');
    if (latest && !pending.size) items.push(new Date(latest).toLocaleTimeString('zh-CN', { hour12: false }));
    return items.join(' · ');
  });

  return {
    statusFor,
    healthFor,
    check,
    summary,
    abnormal,
    monitor,
    syncMonitor,
    syncError,
    checking: computed(() => pending.size > 0),
  };
}
