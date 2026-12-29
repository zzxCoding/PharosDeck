import { z } from 'zod';
import {
  EntryDtoSchema,
  EntryStatusSchema,
  OpenQuickLinkResponseSchema,
  ServiceQuickLinkDtoSchema,
} from './catalog.js';
import { IdSchema } from './common.js';

export const WorkspaceScopeSchema = z.enum(['personal', 'team']);
export type WorkspaceScope = z.infer<typeof WorkspaceScopeSchema>;

export const WorkspaceChecklistItemSchema = z.object({
  id: z.string().trim().min(1).max(40),
  text: z.string().trim().min(1).max(160),
});
export type WorkspaceChecklistItem = z.infer<typeof WorkspaceChecklistItemSchema>;

export const WorkspaceEntryItemSchema = z.object({
  entryId: IdSchema,
  sortOrder: z.number().int().nonnegative(),
  note: z.string().max(120),
  entry: EntryDtoSchema,
  status: EntryStatusSchema.nullable(),
  envMismatch: z.boolean().default(false),
});
export type WorkspaceEntryItemDto = z.infer<typeof WorkspaceEntryItemSchema>;

export const WorkspaceHealthSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  healthy: z.number().int().nonnegative(),
  abnormal: z.number().int().nonnegative(),
  unchecked: z.number().int().nonnegative(),
});
export type WorkspaceHealthSummary = z.infer<typeof WorkspaceHealthSummarySchema>;

export const WorkspaceDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  scope: WorkspaceScopeSchema,
  ownerUserId: IdSchema,
  ownerDisplayName: z.string(),
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  color: z.string(),
  envId: IdSchema.nullable(),
  envName: z.string().nullable(),
  isProduction: z.boolean(),
  runbookMd: z.string(),
  checklist: z.array(WorkspaceChecklistItemSchema),
  sortOrder: z.number().int(),
  entries: z.array(WorkspaceEntryItemSchema),
  quickLinks: z.array(ServiceQuickLinkDtoSchema).default([]),
  envMismatchCount: z.number().int().nonnegative().default(0),
  health: WorkspaceHealthSummarySchema,
  canEdit: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type WorkspaceDto = z.infer<typeof WorkspaceDtoSchema>;

export const WorkspaceEntryInputSchema = z.object({
  entryId: IdSchema,
  note: z.string().trim().max(120).default(''),
});
export type WorkspaceEntryInput = z.infer<typeof WorkspaceEntryInputSchema>;

export const CreateWorkspaceRequestSchema = z.object({
  scope: WorkspaceScopeSchema.default('personal'),
  name: z.string().trim().min(1, '请输入工作空间名称').max(48, '工作空间名称最多 48 字'),
  description: z.string().trim().max(200).default(''),
  icon: z.string().trim().min(1).max(60).default('LayoutDashboard'),
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, '色标须为标准十六进制颜色')
    .default('#7b61ff'),
  envId: IdSchema.nullable().optional(),
  runbookMd: z.string().max(50000, '操作步骤文档最多 50000 字').default(''),
  checklist: z.array(WorkspaceChecklistItemSchema).max(30).default([]),
  entries: z.array(WorkspaceEntryInputSchema).max(40).default([]),
  quickLinkIds: z.array(IdSchema).max(30).default([]),
});
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const UpdateWorkspaceRequestSchema = z.object({
  scope: WorkspaceScopeSchema.optional(),
  name: z.string().trim().min(1).max(48).optional(),
  description: z.string().trim().max(200).optional(),
  icon: z.string().trim().min(1).max(60).optional(),
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, '色标须为标准十六进制颜色')
    .optional(),
  envId: IdSchema.nullable().optional(),
  runbookMd: z.string().max(50000).optional(),
  checklist: z.array(WorkspaceChecklistItemSchema).max(30).optional(),
  entries: z.array(WorkspaceEntryInputSchema).max(40).optional(),
  quickLinkIds: z.array(IdSchema).max(30).optional(),
});
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;

export const OpenWorkspaceResponseSchema = z.object({
  workspaceId: IdSchema,
  workspaceName: z.string(),
  entries: z.array(
    z.object({
      entryId: IdSchema,
      serviceName: z.string(),
      envName: z.string(),
      label: z.string(),
      url: z.string(),
      host: z.string(),
      isLegacyHttp: z.boolean(),
      warning: z.string().nullable(),
    }),
  ),
  skippedCount: z.number().int().nonnegative(),
  envMismatchSkippedCount: z.number().int().nonnegative().default(0),
});
export type OpenWorkspaceResponse = z.infer<typeof OpenWorkspaceResponseSchema>;

export const OpenWorkspaceQuickLinksRequestSchema = z.object({
  params: z.record(z.string(), z.string().max(160)).default({}),
  quickLinkIds: z.array(IdSchema).max(30).optional(),
});
export type OpenWorkspaceQuickLinksRequest = z.infer<typeof OpenWorkspaceQuickLinksRequestSchema>;

export const OpenWorkspaceQuickLinksResponseSchema = z.object({
  workspaceId: IdSchema,
  workspaceName: z.string(),
  items: z.array(OpenQuickLinkResponseSchema),
  skippedCount: z.number().int().nonnegative(),
  envMismatchSkippedCount: z.number().int().nonnegative().default(0),
});
export type OpenWorkspaceQuickLinksResponse = z.infer<typeof OpenWorkspaceQuickLinksResponseSchema>;
