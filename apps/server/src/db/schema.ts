export const CURRENT_SCHEMA_VERSION = 1;

export const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS install_meta (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  install_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  master_key_id TEXT NOT NULL,
  canary_json TEXT NOT NULL,
  recovery_mode INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  job_title TEXT NOT NULL DEFAULT '',
  avatar_color TEXT NOT NULL DEFAULT '#187d70',
  password_hash TEXT,
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending_activation', 'active', 'frozen', 'recovery_locked')),
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_seed_envelope TEXT,
  totp_seed_version INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER,
  totp_pending_envelope TEXT,
  totp_pending_version INTEGER NOT NULL DEFAULT 0,
  failed_login_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_login_at INTEGER,
  removed_at INTEGER CHECK (removed_at IS NULL OR status = 'frozen')
);

CREATE TABLE IF NOT EXISTS activation_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('activate', 'reset')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activation_user ON activation_codes(user_id);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_user ON recovery_codes(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  verified_until INTEGER,
  revoked_at INTEGER,
  user_agent_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  mcp_enabled INTEGER NOT NULL DEFAULT 1,
  require_totp_for_all INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_memberships (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
  service_access_mode TEXT NOT NULL DEFAULT 'all' CHECK (service_access_mode IN ('all', 'selected')),
  joined_at INTEGER NOT NULL,
  removed_at INTEGER,
  UNIQUE(id, team_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_membership
  ON team_memberships(team_id, user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_membership_user ON team_memberships(user_id);

CREATE TABLE IF NOT EXISTS team_member_roles (
  membership_id TEXT NOT NULL REFERENCES team_memberships(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('member', 'directory_maintainer', 'grant_manager', 'auditor')),
  PRIMARY KEY (membership_id, role)
);

CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_production INTEGER NOT NULL DEFAULT 0,
  is_general INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL,
  UNIQUE(team_id, name),
  UNIQUE(id, team_id)
);

CREATE TABLE IF NOT EXISTS service_groups (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#7b61ff',
  sort_order INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL,
  UNIQUE(team_id, name)
);
CREATE INDEX IF NOT EXISTS idx_service_groups_team ON service_groups(team_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  group_name TEXT NOT NULL DEFAULT '业务系统',
  description TEXT NOT NULL DEFAULT '',
  runbook_md TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'Globe',
  color TEXT NOT NULL DEFAULT '#366be6',
  owner_membership_id TEXT REFERENCES team_memberships(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  UNIQUE(id, team_id)
);
CREATE INDEX IF NOT EXISTS idx_services_team ON services(team_id);

CREATE TABLE IF NOT EXISTS service_environments (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  env_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(service_id, env_id),
  UNIQUE(id, team_id),
  UNIQUE(id, team_id, env_id),
  FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (env_id, team_id) REFERENCES environments(id, team_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_service_env_team ON service_environments(team_id, env_id);

CREATE TABLE IF NOT EXISTS user_service_orders (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, team_id, service_id),
  FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_user_service_orders_lookup
  ON user_service_orders(user_id, team_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS member_service_access (
  membership_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  granted_by_membership_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (membership_id, service_id),
  FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_member_service_access_team
  ON member_service_access(team_id, membership_id);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  service_env_id TEXT NOT NULL REFERENCES service_environments(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER,
  protocol TEXT NOT NULL,
  is_legacy_http INTEGER NOT NULL DEFAULT 0,
  icon TEXT NOT NULL DEFAULT 'Globe',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_entries_se ON entries(service_env_id);
CREATE INDEX IF NOT EXISTS idx_entries_team ON entries(team_id);

CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, entry_id)
);

CREATE TABLE IF NOT EXISTS recent_entries (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  opened_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_recent_user_time ON recent_entries(user_id, opened_at DESC);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'team')),
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'LayoutDashboard',
  color TEXT NOT NULL DEFAULT '#7b61ff',
  env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
  runbook_md TEXT NOT NULL DEFAULT '',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(id, team_id)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_team_scope ON workspaces(team_id, scope, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_user_id, team_id);

CREATE TABLE IF NOT EXISTS workspace_entries (
  workspace_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, entry_id),
  FOREIGN KEY (workspace_id, team_id) REFERENCES workspaces(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_entries_order ON workspace_entries(workspace_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS service_quick_links (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  url_template TEXT NOT NULL,
  host TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(id, team_id),
  FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_quick_links_service
  ON service_quick_links(team_id, service_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS workspace_quick_links (
  workspace_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  quick_link_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, quick_link_id),
  FOREIGN KEY (workspace_id, team_id) REFERENCES workspaces(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (quick_link_id, team_id) REFERENCES service_quick_links(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_quick_links_order
  ON workspace_quick_links(workspace_id, sort_order ASC);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  env_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('password', 'api_key', 'token', 'ssh_key')),
  purpose TEXT NOT NULL DEFAULT '',
  owner_membership_id TEXT REFERENCES team_memberships(id),
  expires_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  current_version INTEGER NOT NULL DEFAULT 1,
  available_fields_json TEXT NOT NULL,
  payload_envelope_json TEXT NOT NULL,
  master_key_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE(id, team_id, env_id),
  UNIQUE(id, team_id),
  FOREIGN KEY (env_id, team_id) REFERENCES environments(id, team_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_credentials_team_env ON credentials(team_id, env_id);

CREATE TABLE IF NOT EXISTS credential_bindings (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  env_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  service_env_id TEXT NOT NULL,
  usage_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(credential_id, service_env_id),
  FOREIGN KEY (credential_id, team_id) REFERENCES credentials(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (service_env_id, team_id) REFERENCES service_environments(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bindings_se ON credential_bindings(service_env_id);
CREATE INDEX IF NOT EXISTS idx_bindings_cred ON credential_bindings(credential_id);

CREATE TABLE IF NOT EXISTS credential_grants (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('reveal', 'update')),
  expires_at INTEGER,
  granted_by_membership_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by_user_id TEXT,
  FOREIGN KEY (credential_id, team_id) REFERENCES credentials(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (granted_by_membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_grants_lookup ON credential_grants(credential_id, membership_id, action);
CREATE INDEX IF NOT EXISTS idx_grants_member ON credential_grants(membership_id);

CREATE TABLE IF NOT EXISTS credential_rotations (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  note TEXT NOT NULL DEFAULT '',
  started_by_user_id TEXT NOT NULL REFERENCES users(id),
  old_value_revoked_confirmed INTEGER NOT NULL DEFAULT 0,
  snapshot_binding_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  FOREIGN KEY (credential_id, team_id) REFERENCES credentials(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rotations_cred ON credential_rotations(credential_id, created_at DESC);

CREATE TABLE IF NOT EXISTS credential_rotation_targets (
  id TEXT PRIMARY KEY,
  rotation_id TEXT NOT NULL REFERENCES credential_rotations(id) ON DELETE CASCADE,
  service_env_id TEXT NOT NULL,
  service_name_snapshot TEXT NOT NULL,
  env_name_snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'switched', 'verified', 'reconfirm_required')),
  note TEXT NOT NULL DEFAULT '',
  updated_by_user_id TEXT REFERENCES users(id),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS handover_checklists (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL REFERENCES users(id),
  target_display_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'completed')),
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_handover_team ON handover_checklists(team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  allowed_tools_json TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_conn_member ON mcp_connections(membership_id);

CREATE TABLE IF NOT EXISTS mcp_proposals (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  connection_id TEXT REFERENCES mcp_connections(id) ON DELETE SET NULL,
  submitted_by_user_id TEXT NOT NULL REFERENCES users(id),
  submitted_by_membership_id TEXT NOT NULL REFERENCES team_memberships(id),
  service_name TEXT NOT NULL,
  env_id TEXT NOT NULL,
  entry_url TEXT NOT NULL,
  group_name TEXT NOT NULL DEFAULT '研发工具',
  description TEXT NOT NULL DEFAULT '通过 MCP 建议添加',
  proposal_kind TEXT NOT NULL DEFAULT 'create_service',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by_user_id TEXT REFERENCES users(id),
  created_service_id TEXT,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  UNIQUE(team_id, code),
  FOREIGN KEY (env_id, team_id) REFERENCES environments(id, team_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_mcp_proposals_team ON mcp_proposals(team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  team_id TEXT,
  actor_user_id TEXT,
  actor_display_name TEXT NOT NULL,
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT,
  object_label TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'error')),
  reason_code TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_team_time ON audit_events(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_events(actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events(action);

CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  created_at INTEGER NOT NULL,
  transferred_at INTEGER,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by_user_id TEXT REFERENCES users(id),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entry_probe_history (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  service_env_id TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER,
  error_message TEXT NOT NULL DEFAULT '',
  cert_expires_at INTEGER,
  cert_days_remaining INTEGER,
  in_maintenance INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_probe_history_entry_time
  ON entry_probe_history(entry_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_probe_history_team_time
  ON entry_probe_history(team_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS entry_probe_hourly (
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  bucket_start INTEGER NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  total_checks INTEGER NOT NULL DEFAULT 0,
  up_checks INTEGER NOT NULL DEFAULT 0,
  failed_checks INTEGER NOT NULL DEFAULT 0,
  maint_checks INTEGER NOT NULL DEFAULT 0,
  latency_sum INTEGER NOT NULL DEFAULT 0,
  latency_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, bucket_start)
);
CREATE INDEX IF NOT EXISTS idx_probe_hourly_team_bucket
  ON entry_probe_hourly(team_id, bucket_start DESC);

CREATE TABLE IF NOT EXISTS entry_probe_daily (
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  day_start INTEGER NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  total_checks INTEGER NOT NULL DEFAULT 0,
  up_checks INTEGER NOT NULL DEFAULT 0,
  failed_checks INTEGER NOT NULL DEFAULT 0,
  maint_checks INTEGER NOT NULL DEFAULT 0,
  latency_sum INTEGER NOT NULL DEFAULT 0,
  latency_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, day_start)
);
CREATE INDEX IF NOT EXISTS idx_probe_daily_team_day
  ON entry_probe_daily(team_id, day_start DESC);

CREATE TABLE IF NOT EXISTS entry_health_states (
  entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  service_env_id TEXT NOT NULL,
  entry_url TEXT NOT NULL,
  health_phase TEXT NOT NULL DEFAULT 'unknown' CHECK (health_phase IN ('healthy', 'degraded', 'down', 'maintenance', 'unknown')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_successes INTEGER NOT NULL DEFAULT 0,
  last_state TEXT NOT NULL DEFAULT 'reachable',
  last_http_status INTEGER,
  last_latency_ms INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_checked_at INTEGER NOT NULL,
  last_abnormal_at INTEGER,
  cert_expires_at INTEGER,
  cert_days_remaining INTEGER,
  cert_last_notified_at INTEGER,
  active_incident_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_health_states_team
  ON entry_health_states(team_id, service_id);

CREATE TABLE IF NOT EXISTS health_incidents (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  service_env_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  service_name_snapshot TEXT NOT NULL,
  env_name_snapshot TEXT NOT NULL,
  is_production_snapshot INTEGER NOT NULL DEFAULT 0,
  entry_label_snapshot TEXT NOT NULL,
  entry_url_snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  trigger_state TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  failure_count INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL,
  last_failed_at INTEGER NOT NULL,
  resolved_at INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  claimed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  claimed_by_name TEXT,
  claimed_at INTEGER,
  resolution_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_team_status
  ON health_incidents(team_id, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_entry
  ON health_incidents(entry_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_service
  ON health_incidents(team_id, service_id, started_at DESC);

CREATE TABLE IF NOT EXISTS incident_updates (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES health_incidents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('detected', 'claimed', 'note', 'resolved', 'recovered', 'reopened')),
  message TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_updates_incident
  ON incident_updates(incident_id, created_at ASC);

CREATE TABLE IF NOT EXISTS maintenance_windows (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope_type TEXT NOT NULL CHECK (scope_type IN ('all', 'services')),
  service_ids_json TEXT NOT NULL DEFAULT '[]',
  env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  pause_notifications INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'active', 'completed', 'cancelled')),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_maintenance_team_time
  ON maintenance_windows(team_id, start_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('incident_opened', 'incident_recovered', 'incident_claimed', 'cert_expiring', 'maintenance_started')),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info', 'success')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  service_id TEXT,
  incident_id TEXT,
  entry_id TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_team
  ON notifications(user_id, team_id, read_at, created_at DESC);
`;
