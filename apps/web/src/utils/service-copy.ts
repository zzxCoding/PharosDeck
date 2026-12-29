export interface ServiceCardCopyInput {
  teamId?: string;
  serviceId: string;
  serviceName: string;
  envId?: string;
  envName?: string;
  entryLabel?: string;
  entryUrl: string;
  groupName?: string;
  ownerDisplayName?: string;
  description?: string;
  allEnvNames?: string[];
  origin?: string;
}

export interface ServiceDetailCopyInput {
  teamId?: string;
  serviceId: string;
  serviceName: string;
  groupName?: string;
  ownerDisplayName?: string;
  description?: string;
  tags?: string[];
  envId?: string;
  envName?: string;
  entries: Array<{ label: string; url: string; envName?: string }>;
  allEnvNames?: string[];
  origin?: string;
}

export interface DetailEnvSelection {
  selectedEnvId: string;
  invalidEnvId: string;
  shouldReplaceQuery: boolean;
}

function formatEnvHeading(envName?: string): string {
  const clean = (envName ?? '').trim();
  if (!clean) return '';
  if (clean === '通用' || clean.endsWith('环境')) return clean;
  return `${clean}环境`;
}

/**
 * 构造服务详情页直达链接：统一携带 teamId（可选）与 envId，避免跨团队或环境参数不匹配。
 */
export function buildServiceDetailLink(
  origin: string | undefined,
  serviceId: string,
  envId?: string,
  teamId?: string,
): string {
  const base = (origin ?? '').trim().replace(/\/+$/, '');
  if (!base || !serviceId) return '';
  const params = new URLSearchParams();
  if (teamId?.trim()) params.set('teamId', teamId.trim());
  if (envId?.trim()) params.set('envId', envId.trim());
  const qs = params.toString();
  return `${base}/services/${encodeURIComponent(serviceId)}${qs ? `?${qs}` : ''}`;
}

/**
 * 与服务详情页共用的环境参数解析逻辑：
 * - URL 携带有效 envId 时精确定位；
 * - URL 携带无效 envId 时绝不静默回退到生产环境，返回 invalidEnvId 交由用户手动确认；
 * - URL 未指定 envId 时默认选择首个环境并标记回写查询参数。
 */
export function resolveServiceDetailEnv(
  environments: ReadonlyArray<{ envId: string }>,
  rawQueryEnvId: unknown,
): DetailEnvSelection {
  const queryEnvId = typeof rawQueryEnvId === 'string' ? rawQueryEnvId.trim() : '';
  if (queryEnvId) {
    const matched = environments.find((e) => e.envId === queryEnvId);
    if (matched) {
      return { selectedEnvId: matched.envId, invalidEnvId: '', shouldReplaceQuery: false };
    }
    return { selectedEnvId: '', invalidEnvId: queryEnvId, shouldReplaceQuery: false };
  }

  const fallback = environments[0]?.envId ?? '';
  return {
    selectedEnvId: fallback,
    invalidEnvId: '',
    shouldReplaceQuery: Boolean(fallback),
  };
}

/**
 * 生成服务卡片的一键复制结构化文本（仅包含目录公开元数据，绝不含凭据明文）。
 */
export function formatServiceEntryCardText(input: ServiceCardCopyInput): string {
  const lines: string[] = [];
  const envLabel = formatEnvHeading(input.envName);
  lines.push(envLabel ? `【${input.serviceName} · ${envLabel}】` : `【${input.serviceName}】`);

  const label = (input.entryLabel ?? '').trim() || '入口';
  lines.push(`${label}：${input.entryUrl}`);

  const metaParts: string[] = [];
  if (input.groupName?.trim()) metaParts.push(`分组：${input.groupName.trim()}`);
  if (input.ownerDisplayName?.trim() && input.ownerDisplayName.trim() !== '未指派') {
    metaParts.push(`负责人：${input.ownerDisplayName.trim()}`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' ｜ '));
  }

  const envs = (input.allEnvNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (envs.length > 1) {
    lines.push(`已登记环境：${envs.join(' / ')}`);
  }

  const desc = (input.description ?? '').trim();
  if (desc) {
    lines.push(`说明：${desc}`);
  }

  const detailUrl = buildServiceDetailLink(input.origin, input.serviceId, input.envId, input.teamId);
  if (detailUrl) {
    lines.push(`详情：${detailUrl}`);
  }

  return lines.join('\n');
}

/**
 * 生成服务卡片的 Markdown 文本（适合粘贴至 Wiki、工单或 AI 对话）。
 */
export function formatServiceEntryMarkdown(input: ServiceCardCopyInput): string {
  const lines: string[] = [];
  const envLabel = formatEnvHeading(input.envName);
  lines.push(envLabel ? `### ${input.serviceName}（${envLabel}）` : `### ${input.serviceName}`);
  lines.push('');

  const label = (input.entryLabel ?? '').trim() || '入口';
  lines.push(`- **${label}**：${input.entryUrl}`);

  const metaParts: string[] = [];
  if (input.groupName?.trim()) metaParts.push(`**分组**：${input.groupName.trim()}`);
  if (input.ownerDisplayName?.trim() && input.ownerDisplayName.trim() !== '未指派') {
    metaParts.push(`**负责人**：${input.ownerDisplayName.trim()}`);
  }
  if (metaParts.length > 0) {
    lines.push(`- ${metaParts.join(' ｜ ')}`);
  }

  const envs = (input.allEnvNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (envs.length > 1) {
    lines.push(`- **已登记环境**：${envs.join(' / ')}`);
  }

  const desc = (input.description ?? '').trim();
  if (desc) {
    lines.push(`- **说明**：${desc}`);
  }

  const detailUrl = buildServiceDetailLink(input.origin, input.serviceId, input.envId, input.teamId);
  if (detailUrl) {
    lines.push(`- **详情**：[查看服务详情](${detailUrl})`);
  }

  return lines.join('\n');
}

/**
 * 生成服务详情页的一键复制结构化文本（仅覆盖当前有效环境的入口与服务元数据，绝不含凭据明文）。
 */
export function formatServiceDetailCardText(input: ServiceDetailCopyInput): string {
  const lines: string[] = [];
  const envLabel = formatEnvHeading(input.envName);
  lines.push(envLabel ? `【${input.serviceName} · ${envLabel}】` : `【${input.serviceName}】`);

  for (const entry of input.entries) {
    const label = entry.label.trim() || '入口';
    const prefix = !input.envName && entry.envName ? `[${entry.envName}] ${label}` : label;
    lines.push(`${prefix}：${entry.url}`);
  }

  const metaParts: string[] = [];
  if (input.groupName?.trim()) metaParts.push(`分组：${input.groupName.trim()}`);
  if (input.ownerDisplayName?.trim() && input.ownerDisplayName.trim() !== '未指派') {
    metaParts.push(`负责人：${input.ownerDisplayName.trim()}`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' ｜ '));
  }

  const envs = (input.allEnvNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (envs.length > 1) {
    lines.push(`已登记环境：${envs.join(' / ')}`);
  }

  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0) {
    lines.push(`标签：${tags.join(' / ')}`);
  }

  const desc = (input.description ?? '').trim();
  if (desc) {
    lines.push(`说明：${desc}`);
  }

  const detailUrl = buildServiceDetailLink(input.origin, input.serviceId, input.envId, input.teamId);
  if (detailUrl) {
    lines.push(`详情：${detailUrl}`);
  }

  return lines.join('\n');
}

/**
 * 生成服务详情页的 Markdown 文本（适合粘贴至 Wiki、工单或 AI 对话）。
 */
export function formatServiceDetailMarkdown(input: ServiceDetailCopyInput): string {
  const lines: string[] = [];
  const envLabel = formatEnvHeading(input.envName);
  lines.push(envLabel ? `### ${input.serviceName}（${envLabel}）` : `### ${input.serviceName}`);
  lines.push('');

  for (const entry of input.entries) {
    const label = entry.label.trim() || '入口';
    const prefix = !input.envName && entry.envName ? `[${entry.envName}] ${label}` : label;
    lines.push(`- **${prefix}**：${entry.url}`);
  }

  const metaParts: string[] = [];
  if (input.groupName?.trim()) metaParts.push(`**分组**：${input.groupName.trim()}`);
  if (input.ownerDisplayName?.trim() && input.ownerDisplayName.trim() !== '未指派') {
    metaParts.push(`**负责人**：${input.ownerDisplayName.trim()}`);
  }
  if (metaParts.length > 0) {
    lines.push(`- ${metaParts.join(' ｜ ')}`);
  }

  const envs = (input.allEnvNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (envs.length > 1) {
    lines.push(`- **已登记环境**：${envs.join(' / ')}`);
  }

  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0) {
    lines.push(`- **标签**：${tags.join(' / ')}`);
  }

  const desc = (input.description ?? '').trim();
  if (desc) {
    lines.push(`- **说明**：${desc}`);
  }

  const detailUrl = buildServiceDetailLink(input.origin, input.serviceId, input.envId, input.teamId);
  if (detailUrl) {
    lines.push(`- **详情**：[查看服务详情](${detailUrl})`);
  }

  return lines.join('\n');
}
