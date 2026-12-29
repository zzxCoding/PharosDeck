import {
  DEFAULT_MONITOR_POLICY,
  type EntryStatus,
  type MonitorPolicy,
  type MonitorSnapshot,
} from '@service-router/contracts';
import type { ServerConfig } from '../../config/index.js';
import type { AppDatabase } from '../../db/database.js';
import { EntryStatusChecker } from './entry-status.js';
import type { HealthService } from './health.service.js';

interface Target {
  id: string;
  url: string;
}

interface Schedule {
  policy: MonitorPolicy;
  timer?: NodeJS.Timeout;
  lastRunAt: number | null;
  nextRunAt: number | null;
  running: boolean;
  failedCount: number;
  results: Map<string, MonitorSnapshot['results'][number]>;
}

const PREFIX = 'entry_monitor:';
const MANUAL_TTL = 300_000;

// 仅扫描各环境首个未归档入口，排序与服务目录保持一致。
const TARGETS = `
  SELECT id, url FROM (
    SELECT en.id, en.url, ROW_NUMBER() OVER (
      PARTITION BY en.service_env_id ORDER BY en.sort_order, en.created_at, en.rowid
    ) AS position
    FROM entries en
    JOIN service_environments se ON se.id = en.service_env_id AND se.team_id = en.team_id
    JOIN services s ON s.id = se.service_id AND s.team_id = en.team_id
    WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
  ) WHERE position = 1`;

export class EntryMonitor {
  private readonly teams = new Map<string, Schedule>();
  // 同一入口正在进行的物理探测共享唯一一次持久化与状态机推进，防止定时+手动+MCP并发重复计数。
  private readonly inFlightChecks = new Map<string, Promise<EntryStatus>>();
  // 所有团队合计最多占用三个后台并发，为手动检测保留余量。
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private stopped = false;

  constructor(
    private readonly db: AppDatabase,
    private readonly config: ServerConfig,
    private readonly checker: Pick<EntryStatusChecker, 'check'> = new EntryStatusChecker(),
    private readonly health?: HealthService,
  ) {}

  start() {
    const allTeams = this.db.db.prepare('SELECT id FROM teams').all() as Array<{ id: string }>;
    for (const { id } of allTeams) {
      const policy = this.health
        ? this.health.getMonitorPolicy(id)
        : this.readFallbackPolicy(id);
      const schedule = this.get(id);
      // 启动时从持久化健康表预热最近一次检测状态，重启后不闪烁为空白
      if (this.health) {
        const persisted = this.health.loadLatestHealthySnapshotRows(id);
        const ttl = policy.enabled
          ? Math.max(MANUAL_TTL, policy.intervalMinutes * 120_000)
          : MANUAL_TTL;
        for (const item of persisted) {
          schedule.results.set(item.entryId, {
            entryId: item.entryId,
            url: item.url,
            status: item.status,
            expiresAt: item.status.checkedAt + ttl,
          });
        }
      }
      if (policy.enabled || this.db.getPlatformSetting(PREFIX + id)) {
        this.configure(id, policy);
      }
    }
  }

  private readFallbackPolicy(teamId: string): MonitorPolicy {
    const saved = this.db.getPlatformSetting<Partial<MonitorPolicy>>(PREFIX + teamId);
    if (!saved || typeof saved.enabled !== 'boolean' || typeof saved.intervalMinutes !== 'number') {
      return { ...DEFAULT_MONITOR_POLICY };
    }
    return { ...DEFAULT_MONITOR_POLICY, ...saved };
  }

  stop() {
    this.stopped = true;
    for (const schedule of this.teams.values()) clearTimeout(schedule.timer);
    this.teams.clear();
  }

  reload() {
    for (const schedule of this.teams.values()) clearTimeout(schedule.timer);
    this.teams.clear();
    if (!this.stopped) this.start();
  }

  static settingKey(teamId: string) {
    return PREFIX + teamId;
  }

  private get(teamId: string): Schedule {
    let schedule = this.teams.get(teamId);
    if (!schedule) {
      const policy = this.health
        ? this.health.getMonitorPolicy(teamId)
        : this.readFallbackPolicy(teamId);
      schedule = {
        policy,
        lastRunAt: null,
        nextRunAt: null,
        running: false,
        failedCount: 0,
        results: new Map(),
      };
      this.teams.set(teamId, schedule);
    }
    return schedule;
  }

  configure(
    teamId: string,
    rawPolicy: Pick<MonitorPolicy, 'enabled' | 'intervalMinutes'> & Partial<MonitorPolicy>,
  ) {
    const policy: MonitorPolicy = { ...DEFAULT_MONITOR_POLICY, ...rawPolicy };
    const previous = this.get(teamId);
    clearTimeout(previous.timer);
    // 更换调度对象，使旧批次即使晚返回也不能写入新计划。
    const schedule: Schedule = {
      policy,
      running: false,
      lastRunAt: previous.lastRunAt,
      nextRunAt: null,
      failedCount: 0,
      results: new Map(previous.results),
    };
    const ttl = policy.enabled
      ? Math.max(MANUAL_TTL, policy.intervalMinutes * 120_000)
      : MANUAL_TTL;
    for (const result of schedule.results.values()) {
      result.expiresAt = Math.min(result.expiresAt, result.status.checkedAt + ttl);
    }
    this.teams.set(teamId, schedule);
    if (policy.enabled) this.plan(teamId, schedule, 0);
  }

  private plan(teamId: string, schedule: Schedule, delay: number) {
    if (this.stopped || this.teams.get(teamId) !== schedule) return;
    schedule.nextRunAt = Date.now() + delay;
    schedule.timer = setTimeout(() => void this.run(teamId, schedule), delay);
    schedule.timer.unref();
  }

  private async withSlot(work: () => Promise<void>) {
    if (this.active < 3) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  async check(
    teamId: string,
    entry: Target,
    schedule = this.get(teamId),
    fromSchedule = false,
  ): Promise<EntryStatus> {
    const inflightKey = `${teamId}:${entry.id}:${entry.url}`;
    const existing = this.inFlightChecks.get(inflightKey);
    if (existing) return existing;

    const task = (async () => {
      const status = await this.checker.check(teamId, entry.url, this.config);
      // 后台定时任务返回时，若监控已停止、已切换新计划或已关闭，缓存与健康历史均不得写入。
      if (this.stopped || this.db.isRecoveryMode()) return status;
      const activeSchedule = this.teams.get(teamId);
      if (fromSchedule && (activeSchedule !== schedule || !schedule.policy.enabled)) {
        return status;
      }

      const targetSchedule = activeSchedule ?? schedule;
      const ttl = targetSchedule.policy.enabled
        ? Math.max(MANUAL_TTL, targetSchedule.policy.intervalMinutes * 120_000)
        : MANUAL_TTL;
      // 探测返回后再次确认该入口未被归档或改址，避免并发修改导致旧结果回写缓存与故障状态。
      const stillMatches = Boolean(
        this.db.db
          .prepare(
            `SELECT 1 FROM entries en
             JOIN service_environments se ON se.id = en.service_env_id
             JOIN services s ON s.id = se.service_id AND s.team_id = en.team_id
             WHERE en.team_id = ? AND en.id = ? AND en.url = ?
               AND en.archived_at IS NULL AND s.archived_at IS NULL`,
          )
          .get(teamId, entry.id, entry.url),
      );
      if (!stillMatches) return status;

      // 缓存更新与健康历史持久化遵循同一有效性检查
      if (this.teams.get(teamId) === targetSchedule) {
        targetSchedule.results.set(entry.id, {
          entryId: entry.id,
          url: entry.url,
          status,
          expiresAt: status.checkedAt + ttl,
        });
      }
      this.health?.recordProbeResult(teamId, entry.id, status);
      return status;
    })().finally(() => {
      if (this.inFlightChecks.get(inflightKey) === task) {
        this.inFlightChecks.delete(inflightKey);
      }
    });

    this.inFlightChecks.set(inflightKey, task);
    return task;
  }

  private async run(teamId: string, schedule: Schedule) {
    schedule.running = true;
    schedule.nextRunAt = null;
    schedule.failedCount = 0;
    const started = Date.now();
    try {
      if (this.db.isRecoveryMode()) return;
      const targets = this.db.db.prepare(TARGETS).all(teamId) as unknown as Target[];
      const current = this.db.db.prepare(`SELECT 1 FROM entries en
        JOIN service_environments se ON se.id = en.service_env_id
        JOIN services s ON s.id = se.service_id
        WHERE en.team_id = ? AND en.id = ? AND en.url = ?
          AND en.archived_at IS NULL AND s.archived_at IS NULL`);
      let index = 0;
      const worker = async () => {
        while (index < targets.length && this.teams.get(teamId) === schedule) {
          const entry = targets[index++]!;
          await this.withSlot(async () => {
            if (this.teams.get(teamId) !== schedule || this.db.isRecoveryMode()) return;
            if (!current.get(teamId, entry.id, entry.url)) return;
            try {
              await this.check(teamId, entry, schedule, true);
            } catch {
              // 平台繁忙等检测失败单独计数，避免把基础设施问题当作业务故障。
              schedule.failedCount++;
            }
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker));
      schedule.lastRunAt = Date.now();
      this.prune(schedule);
    } catch {
      schedule.failedCount++;
    } finally {
      schedule.running = false;
      const interval = schedule.policy.intervalMinutes * 60_000;
      const elapsed = Date.now() - started;
      // 慢批次跳过错过的时点，避免任务叠加或连续补跑。
      this.plan(teamId, schedule, interval - (Math.max(0, elapsed) % interval));
    }
  }

  private prune(schedule: Schedule) {
    const now = Date.now();
    for (const [id, row] of schedule.results) {
      if (row.expiresAt <= now) schedule.results.delete(id);
    }
  }

  snapshot(teamId: string): MonitorSnapshot {
    const schedule = this.get(teamId);
    this.prune(schedule);
    const results: MonitorSnapshot['results'] = [];
    if (schedule.results.size) {
      // 入口改址、归档或移除后，旧地址和结果不再返回给浏览器。
      const rows = this.db.db
        .prepare(
          `SELECT en.id, en.url FROM entries en
           JOIN service_environments se ON se.id = en.service_env_id
           JOIN services s ON s.id = se.service_id AND s.team_id = en.team_id
           WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
        )
        .all(teamId) as unknown as Target[];
      for (const row of rows) {
        const saved = schedule.results.get(row.id);
        if (saved?.url === row.url) results.push(saved);
      }
    }
    const { running, lastRunAt, nextRunAt, failedCount } = schedule;
    const policy = this.health ? this.health.getMonitorPolicy(teamId) : schedule.policy;
    return { policy, serverNow: Date.now(), running, lastRunAt, nextRunAt, failedCount, results };
  }
}
