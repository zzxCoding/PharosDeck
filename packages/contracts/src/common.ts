import { z } from 'zod';

export const TeamRoleSchema = z.enum([
  'member',
  'directory_maintainer',
  'grant_manager',
  'auditor',
]);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const ServiceAccessModeSchema = z.enum(['all', 'selected']);
export type ServiceAccessMode = z.infer<typeof ServiceAccessModeSchema>;

export const CredentialKindSchema = z.enum([
  'password',
  'api_key',
  'token',
  'ssh_key',
]);
export type CredentialKind = z.infer<typeof CredentialKindSchema>;

export const CREDENTIAL_KIND_LABELS: Record<CredentialKind, string> = {
  password: '账号密码',
  api_key: 'API Key',
  token: 'Token',
  ssh_key: 'SSH 私钥',
};

export const CredentialStatusSchema = z.enum(['active', 'disabled']);
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

export const GrantActionSchema = z.enum(['reveal', 'update']);
export type GrantAction = z.infer<typeof GrantActionSchema>;

export const RevealFieldSchema = z.enum([
  'username',
  'password',
  'secret',
  'privateKey',
  'passphrase',
]);
export type RevealField = z.infer<typeof RevealFieldSchema>;

export const RevealIntentSchema = z.enum(['view', 'copy']);
export type RevealIntent = z.infer<typeof RevealIntentSchema>;

export const RotationStatusSchema = z.enum(['in_progress', 'completed', 'cancelled']);
export type RotationStatus = z.infer<typeof RotationStatusSchema>;

export const RotationTargetStatusSchema = z.enum([
  'pending',
  'switched',
  'verified',
  'reconfirm_required',
]);
export type RotationTargetStatus = z.infer<typeof RotationTargetStatusSchema>;

export const ProposalStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const McpProposalKindSchema = z.enum([
  'create_service',
  'update_prod_entry',
  'move_service_env',
  'delete_service_group',
]);
export type McpProposalKind = z.infer<typeof McpProposalKindSchema>;

export const McpToolNameSchema = z.enum([
  'search_services',
  'get_service',
  'check_service_status',
  'list_service_groups',
  'update_service',
  'manage_service_group',
  'list_expiring_credentials',
  'propose_service',
  'get_proposal_status',
]);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

export const AuditResultSchema = z.enum(['success', 'denied', 'error']);
export type AuditResult = z.infer<typeof AuditResultSchema>;

export const DEFAULT_SERVICE_GROUPS: ReadonlyArray<{
  name: string;
  color: string;
  sortOrder: number;
}> = [
  { name: '业务系统', color: '#4484e9', sortOrder: 10 },
  { name: '研发工具', color: '#8866d3', sortOrder: 20 },
  { name: '监控运维', color: '#22a887', sortOrder: 30 },
  { name: '知识文档', color: '#e9a03a', sortOrder: 40 },
];
export const SERVICE_GROUPS = ['业务系统', '研发工具', '监控运维', '知识文档'] as const;
export const ServiceGroupSchema = z.string().trim().min(1).max(32);

export const IdSchema = z.string().trim().min(1).max(64);

export const ApiErrorSchema = z.object({
  error: z.string(),
  code: z.string(),
  requestId: z.string().optional(),
  details: z.record(z.unknown()).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
