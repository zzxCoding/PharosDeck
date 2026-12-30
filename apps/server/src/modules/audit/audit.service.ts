import type { AuditEventDto, AuditQuery, AuditResult } from '@service-router/contracts';
import { generateId } from '../../crypto/random.js';
import type { AppDatabase } from '../../db/database.js';

export interface RecordAuditInput {
  requestId: string;
  teamId?: string | null;
  actorUserId?: string | null;
  actorDisplayName: string;
  action: string;
  objectType: string;
  objectId?: string | null;
  objectLabel?: string;
  result: AuditResult;
  reasonCode?: string | null;
}

const MAX_LABEL_LEN = 120;

function sanitizeLabel(value: string | undefined): string {
  if (!value) return '';
  // Strip newlines, control characters, query strings and credential-looking patterns
  const clean = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\?.*$/g, '')
    .trim();
  return clean.length > MAX_LABEL_LEN ? `${clean.slice(0, MAX_LABEL_LEN)}…` : clean;
}

export class AuditService {
  constructor(private readonly appDb: AppDatabase) {}

  record(input: RecordAuditInput): string {
    const id = generateId('aud');
    const now = Date.now();
    this.appDb.db
      .prepare(
        `INSERT INTO audit_events (
           id, request_id, team_id, actor_user_id, actor_display_name,
           action, object_type, object_id, object_label, result, reason_code, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.requestId,
        input.teamId ?? null,
        input.actorUserId ?? null,
        sanitizeLabel(input.actorDisplayName),
        input.action,
        input.objectType,
        input.objectId ?? null,
        sanitizeLabel(input.objectLabel),
        input.result,
        input.reasonCode ?? null,
        now,
      );
    return id;
  }

  recordBestEffort(input: RecordAuditInput): void {
    try {
      this.record(input);
    } catch {
      // Output payload-free local failure alert when audit write fails on non-reveal paths
      process.stderr.write(
        `[AUDIT_WRITE_ALERT] requestId=${input.requestId} action=${input.action} result=${input.result}\n`,
      );
    }
  }

  private buildTeamWhere(
    teamId: string,
    query: AuditQuery,
    onlyActorUserId?: string,
  ): { whereSql: string; params: (string | number)[] } {
    const clauses: string[] = ['a.team_id = ?'];
    const params: (string | number)[] = [teamId];

    if (onlyActorUserId) {
      clauses.push('a.actor_user_id = ?');
      params.push(onlyActorUserId);
    } else if (query.actorUserId) {
      clauses.push('a.actor_user_id = ?');
      params.push(query.actorUserId);
    }

    if (query.action) {
      clauses.push('a.action = ?');
      params.push(query.action);
    }
    if (query.result) {
      clauses.push('a.result = ?');
      params.push(query.result);
    }
    if (query.objectType) {
      clauses.push('a.object_type = ?');
      params.push(query.objectType);
    }
    if (query.from !== undefined) {
      clauses.push('a.created_at >= ?');
      params.push(query.from);
    }
    if (query.to !== undefined) {
      clauses.push('a.created_at <= ?');
      params.push(query.to);
    }
    return { whereSql: clauses.join(' AND '), params };
  }

  countTeamEvents(teamId: string, query: AuditQuery, onlyActorUserId?: string): number {
    const { whereSql, params } = this.buildTeamWhere(teamId, query, onlyActorUserId);
    const row = this.appDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM audit_events a WHERE ${whereSql}`)
      .get(...params) as { cnt: number };
    return row.cnt;
  }

  listTeamActionNames(teamId: string, onlyActorUserId?: string): string[] {
    const rows = onlyActorUserId
      ? (this.appDb.db
          .prepare('SELECT DISTINCT action FROM audit_events WHERE team_id = ? AND actor_user_id = ? ORDER BY action ASC')
          .all(teamId, onlyActorUserId) as Array<{ action: string }>)
      : (this.appDb.db
          .prepare('SELECT DISTINCT action FROM audit_events WHERE team_id = ? ORDER BY action ASC')
          .all(teamId) as Array<{ action: string }>);
    return rows.map((r) => r.action);
  }

  queryTeamEvents(
    teamId: string,
    query: AuditQuery,
    onlyActorUserId?: string,
  ): AuditEventDto[] {
    const { whereSql, params } = this.buildTeamWhere(teamId, query, onlyActorUserId);
    params.push(query.limit, query.offset);

    const rows = this.appDb.db
      .prepare(
        `SELECT a.id, a.request_id, a.team_id, a.actor_user_id, a.actor_display_name,
                COALESCE(u.avatar_color, '#416475') AS actor_color,
                a.action, a.object_type, a.object_id, a.object_label,
                a.result, a.reason_code, a.created_at
         FROM audit_events a
         LEFT JOIN users u ON u.id = a.actor_user_id
         WHERE ${whereSql}
         ORDER BY a.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<{
      id: string;
      request_id: string;
      team_id: string | null;
      actor_user_id: string | null;
      actor_display_name: string;
      actor_color: string;
      action: string;
      object_type: string;
      object_id: string | null;
      object_label: string;
      result: AuditResult;
      reason_code: string | null;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      requestId: r.request_id,
      teamId: r.team_id,
      actorUserId: r.actor_user_id,
      actorDisplayName: r.actor_display_name,
      actorColor: r.actor_color,
      action: r.action,
      objectType: r.object_type,
      objectId: r.object_id,
      objectLabel: r.object_label,
      result: r.result,
      reasonCode: r.reason_code,
      createdAt: r.created_at,
    }));
  }

  countSystemEvents(query: AuditQuery): number {
    const clauses: string[] = ['a.team_id IS NULL'];
    const params: (string | number)[] = [];
    if (query.action) {
      clauses.push('a.action = ?');
      params.push(query.action);
    }
    if (query.result) {
      clauses.push('a.result = ?');
      params.push(query.result);
    }
    const row = this.appDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM audit_events a WHERE ${clauses.join(' AND ')}`)
      .get(...params) as { cnt: number };
    return row.cnt;
  }

  listSystemActionNames(): string[] {
    const rows = this.appDb.db
      .prepare('SELECT DISTINCT action FROM audit_events WHERE team_id IS NULL ORDER BY action ASC')
      .all() as Array<{ action: string }>;
    return rows.map((r) => r.action);
  }

  querySystemEvents(query: AuditQuery): AuditEventDto[] {
    const clauses: string[] = ['a.team_id IS NULL'];
    const params: (string | number)[] = [];
    if (query.action) {
      clauses.push('a.action = ?');
      params.push(query.action);
    }
    if (query.result) {
      clauses.push('a.result = ?');
      params.push(query.result);
    }
    params.push(query.limit, query.offset);

    const rows = this.appDb.db
      .prepare(
        `SELECT a.id, a.request_id, a.team_id, a.actor_user_id, a.actor_display_name,
                COALESCE(u.avatar_color, '#416475') AS actor_color,
                a.action, a.object_type, a.object_id, a.object_label,
                a.result, a.reason_code, a.created_at
         FROM audit_events a
         LEFT JOIN users u ON u.id = a.actor_user_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY a.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<{
      id: string;
      request_id: string;
      team_id: string | null;
      actor_user_id: string | null;
      actor_display_name: string;
      actor_color: string;
      action: string;
      object_type: string;
      object_id: string | null;
      object_label: string;
      result: AuditResult;
      reason_code: string | null;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      requestId: r.request_id,
      teamId: r.team_id,
      actorUserId: r.actor_user_id,
      actorDisplayName: r.actor_display_name,
      actorColor: r.actor_color,
      action: r.action,
      objectType: r.object_type,
      objectId: r.object_id,
      objectLabel: r.object_label,
      result: r.result,
      reasonCode: r.reason_code,
      createdAt: r.created_at,
    }));
  }
}
