import { z } from 'zod';
import {
  IdSchema,
  McpProposalKindSchema,
  McpToolNameSchema,
  ProposalStatusSchema,
} from './common.js';

export const McpConnectionDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  clientName: z.string(),
  allowedTools: z.array(McpToolNameSchema),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
  lastUsedAt: z.number().nullable(),
});
export type McpConnectionDto = z.infer<typeof McpConnectionDtoSchema>;

export const CreateMcpConnectionRequestSchema = z.object({
  clientName: z.string().trim().min(1).max(60),
  allowedTools: z.array(McpToolNameSchema).min(1),
  ttlHours: z.number().int().min(1).max(8760).nullable().default(24),
});
export type CreateMcpConnectionRequest = z.infer<typeof CreateMcpConnectionRequestSchema>;

export const UpdateMcpConnectionToolsRequestSchema = z.object({
  allowedTools: z.array(McpToolNameSchema).min(1),
});
export type UpdateMcpConnectionToolsRequest = z.infer<
  typeof UpdateMcpConnectionToolsRequestSchema
>;

export const McpProposalDtoSchema = z.object({
  id: IdSchema,
  code: z.string(),
  kind: McpProposalKindSchema.default('create_service'),
  teamId: IdSchema,
  connectionId: IdSchema.nullable(),
  submittedByDisplayName: z.string(),
  serviceName: z.string(),
  envId: IdSchema,
  envName: z.string(),
  entryUrl: z.string(),
  groupName: z.string(),
  description: z.string(),
  payload: z.record(z.unknown()).default({}),
  status: ProposalStatusSchema,
  reviewedByDisplayName: z.string().nullable(),
  createdAt: z.number(),
  reviewedAt: z.number().nullable(),
});
export type McpProposalDto = z.infer<typeof McpProposalDtoSchema>;

export const TestMcpToolRequestSchema = z.object({
  tool: McpToolNameSchema,
  args: z.record(z.unknown()).default({}),
});
export type TestMcpToolRequest = z.infer<typeof TestMcpToolRequestSchema>;

export const ReviewMcpProposalRequestSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  groupName: z.string().trim().min(1).max(32).optional(),
  description: z.string().trim().max(200).optional(),
});
export type ReviewMcpProposalRequest = z.infer<typeof ReviewMcpProposalRequestSchema>;

export const McpLogDtoSchema = z.object({
  id: IdSchema,
  requestId: z.string(),
  actorDisplayName: z.string(),
  clientName: z.string(),
  toolName: z.string(),
  objectId: z.string().nullable(),
  result: z.enum(['success', 'denied', 'error']),
  reasonCode: z.string().nullable(),
  createdAt: z.number(),
});
export type McpLogDto = z.infer<typeof McpLogDtoSchema>;
