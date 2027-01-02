import { z } from 'zod'

// --- Risk Tiers, Principals & Command Identifiers ---

export const businessRiskTierSchema = z.enum(['R0', 'R1', 'R2', 'R3'])
export type BusinessRiskTier = z.infer<typeof businessRiskTierSchema>

export const agentTokenMaxRiskTierSchema = z.enum(['R0', 'R1', 'R2_PROPOSE'])
export type AgentTokenMaxRiskTier = z.infer<typeof agentTokenMaxRiskTierSchema>

export const principalKindLabelSchema = z.enum([
  'human_interactive',
  'agent_delegated',
  'pi_server_run',
])
export type PrincipalKindLabel = z.infer<typeof principalKindLabelSchema>

export const businessTemplateIdSchema = z.enum(['vivian_club', 'blank'])
export type BusinessTemplateId = z.infer<typeof businessTemplateIdSchema>

/**
 * Canonical MVP Business Command IDs registered in `GET /api/business/catalog`.
 * `approval.confirm` is intentionally NEVER part of this catalog (CSCAP ADR 0028).
 */
export const businessCommandIdSchema = z.enum([
  'business.describe',
  'template.install',
  'employee.search',
  'employee.create',
  'employee.update',
  'employee.archive',
  'member.search',
  'member.create',
  'member.update',
  'member.batch_assign',
  'member.archive',
  'member.import_csv',
  'service.list',
  'service.create',
  'appointment.list',
  'appointment.book',
  'appointment.cancel',
  'task.list',
  'task.create',
  'task.complete',
  'audit.list',
])
export type BusinessCommandId = z.infer<typeof businessCommandIdSchema>

// --- HTTP Endpoints Constants (Shared by Web, Desktop, Mobile, CLI, MCP) ---

export const BUSINESS_ENDPOINTS = {
  // Agent Delegated Tokens (HumanInteractive ONLY; non-human returns 403)
  agentTokens: '/api/auth/agent-tokens',
  agentTokenById: (id: string) => `/api/auth/agent-tokens/${encodeURIComponent(id)}`,
  // CSCAP P-256 Approval Keys (HumanInteractive ONLY; non-human returns 403)
  approvalKeys: '/api/approvals/keys',
  approvalKeyById: (id: string) => `/api/approvals/keys/${encodeURIComponent(id)}`,
  // CSCAP Approvals
  approvals: '/api/approvals',
  approvalById: (id: string) => `/api/approvals/${encodeURIComponent(id)}`,
  approvalCancel: (id: string) => `/api/approvals/${encodeURIComponent(id)}/cancel`,
  approvalChallenge: (id: string) => `/api/approvals/${encodeURIComponent(id)}/challenge`,
  approvalConfirm: (id: string) => `/api/approvals/${encodeURIComponent(id)}/confirm`,
  // Unified Business Command Gateway
  catalog: '/api/business/catalog',
  commandPreview: (commandId: string) =>
    `/api/business/commands/${encodeURIComponent(commandId)}/preview`,
  commandExecute: (commandId: string) =>
    `/api/business/commands/${encodeURIComponent(commandId)}/execute`,
  // Ergonomic R0 read-only wrappers backed by the exact same gateway queries
  describe: '/api/business/describe',
  employees: '/api/business/employees',
  members: '/api/business/members',
  services: '/api/business/services',
  appointments: '/api/business/appointments',
  tasks: '/api/business/tasks',
  audit: '/api/business/audit',
  // Golden Scenario Packs
  scenarios: '/api/business/scenarios',
  scenarioLoad: (packId: string) =>
    `/api/business/scenarios/${encodeURIComponent(packId)}/load`,
  scenarioReset: '/api/business/scenarios/reset',
  // Business AI Assistant (SSE streaming & persisted sessions)
  assistantSessions: '/api/business/assistant/sessions',
  assistantSession: (sessionId: string) =>
    `/api/business/assistant/sessions/${encodeURIComponent(sessionId)}`,
  assistantStream: '/api/business/assistant/stream',
  assistantCancel: '/api/business/assistant/cancel',
} as const

// --- Error Contract ---

export const businessErrorResponseSchema = z
  .object({
    error: z.string(),
    code: z.string(),
  })
  .passthrough()
export type BusinessErrorResponse = z.infer<typeof businessErrorResponseSchema>

// --- Core Business SaaS Entities ---

export const businessEmployeeStatusSchema = z.enum(['active', 'inactive', 'archived'])
export type BusinessEmployeeStatus = z.infer<typeof businessEmployeeStatusSchema>

export const businessEmployeeSchema = z.strictObject({
  employeeId: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  role: z.string(),
  teamId: z.string().nullable(),
  phone: z.string(),
  email: z.string(),
  status: businessEmployeeStatusSchema,
  custom: z.record(z.string(), z.unknown()),
  revision: z.number().int().positive(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessEmployee = z.infer<typeof businessEmployeeSchema>

export const businessMemberStatusSchema = z.enum(['active', 'paused', 'expired', 'archived'])
export type BusinessMemberStatus = z.infer<typeof businessMemberStatusSchema>

export const businessMemberSchema = z.strictObject({
  memberId: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  phone: z.string(),
  email: z.string(),
  tier: z.string(),
  status: businessMemberStatusSchema,
  ownerEmployeeId: z.string().nullable(),
  expiresOn: z.string().nullable(),
  notes: z.string(),
  custom: z.record(z.string(), z.unknown()),
  revision: z.number().int().positive(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessMember = z.infer<typeof businessMemberSchema>

export const businessServiceSchema = z.strictObject({
  serviceId: z.string(),
  name: z.string(),
  nameEn: z.string(),
  moduleKey: z.string(),
  description: z.string(),
  unitMinutes: z.number().int().positive(),
  defaultCapacity: z.number().int().positive(),
  priceCents: z.number().int().nonnegative(),
  status: z.enum(['active', 'archived']),
  universalId: z.string().nullable(),
  origin: z.enum(['template', 'custom']),
  custom: z.record(z.string(), z.unknown()),
  revision: z.number().int().positive(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessService = z.infer<typeof businessServiceSchema>

export const businessAppointmentStatusSchema = z.enum([
  'scheduled',
  'completed',
  'cancelled',
  'no_show',
])
export type BusinessAppointmentStatus = z.infer<typeof businessAppointmentStatusSchema>

export const businessAppointmentSchema = z.strictObject({
  appointmentId: z.string(),
  serviceId: z.string(),
  memberId: z.string(),
  coachEmployeeId: z.string(),
  startAt: z.number().int(),
  endAt: z.number().int(),
  capacity: z.number().int().positive(),
  seatsBooked: z.number().int().positive(),
  status: businessAppointmentStatusSchema,
  notes: z.string(),
  cancelReason: z.string().nullable(),
  revision: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessAppointment = z.infer<typeof businessAppointmentSchema>

export const businessTaskStatusSchema = z.enum([
  'open',
  'in_progress',
  'completed',
  'cancelled',
])
export type BusinessTaskStatus = z.infer<typeof businessTaskStatusSchema>

export const businessTaskPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent'])
export type BusinessTaskPriority = z.infer<typeof businessTaskPrioritySchema>

export const businessTaskSchema = z.strictObject({
  taskId: z.string(),
  title: z.string(),
  description: z.string(),
  status: businessTaskStatusSchema,
  priority: businessTaskPrioritySchema,
  assigneeEmployeeId: z.string().nullable(),
  memberId: z.string().nullable(),
  dueAt: z.number().int().nullable(),
  completedAt: z.number().int().nullable(),
  completedBy: z.string().nullable(),
  revision: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type BusinessTask = z.infer<typeof businessTaskSchema>

export const businessAuditLogEntrySchema = z.strictObject({
  auditId: z.string(),
  commandId: z.string(),
  riskTier: z.string(),
  actorUserId: z.string(),
  principalKind: principalKindLabelSchema,
  source: z.string(),
  approvalId: z.string().nullable(),
  receiptId: z.string().nullable(),
  targetKind: z.string(),
  targetId: z.string(),
  summary: z.string(),
  diff: z.unknown(),
  status: z.string(),
  createdAt: z.number().int(),
})
export type BusinessAuditLogEntry = z.infer<typeof businessAuditLogEntrySchema>

export const businessTemplateInstallRecordSchema = z.strictObject({
  installId: z.string(),
  templateId: z.string(),
  templateVersion: z.string(),
  definitionRevision: z.number().int().positive(),
  installedBy: z.string(),
  installedAt: z.number().int(),
})
export type BusinessTemplateInstallRecord = z.infer<typeof businessTemplateInstallRecordSchema>

export const businessDescribeSchema = z.strictObject({
  instanceId: z.string(),
  definitionRevision: z.number().int().nonnegative(),
  definition: z.record(z.string(), z.unknown()),
  installs: z.array(businessTemplateInstallRecordSchema),
  counts: z.strictObject({
    teams: z.number().int().nonnegative(),
    employees: z.number().int().nonnegative(),
    members: z.number().int().nonnegative(),
    services: z.number().int().nonnegative(),
    appointments: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
  }),
  catalogCount: z.number().int().nonnegative(),
})
export type BusinessDescribe = z.infer<typeof businessDescribeSchema>

// --- Unified Command Gateway Contracts ---

export const businessCommandDescriptorSchema = z.strictObject({
  commandId: z.string(),
  title: z.string(),
  description: z.string(),
  riskTier: businessRiskTierSchema,
  idempotent: z.boolean(),
  parametersSchema: z.record(z.string(), z.unknown()),
})
export type BusinessCommandDescriptor = z.infer<typeof businessCommandDescriptorSchema>

export const businessCatalogResponseSchema = z.strictObject({
  commands: z.array(businessCommandDescriptorSchema),
})
export type BusinessCatalogResponse = z.infer<typeof businessCatalogResponseSchema>

export const businessCommandPreviewRequestSchema = z.strictObject({
  input: z.record(z.string(), z.unknown()).default({}),
})
export type BusinessCommandPreviewRequest = z.infer<typeof businessCommandPreviewRequestSchema>

export const businessCommandPreviewResponseSchema = z.strictObject({
  commandId: z.string(),
  riskTier: businessRiskTierSchema,
  effectiveRiskTier: businessRiskTierSchema,
  needsConfirmation: z.boolean(),
  affectedCount: z.number().int().nonnegative(),
  before: z.unknown(),
  after: z.unknown(),
  diff: z.unknown(),
  warnings: z.array(z.string()),
  collisions: z.array(z.unknown()),
  baseStateHash: z.string(),
  spokenSummary: z.string(),
  data: z.unknown().optional(),
})
export type BusinessCommandPreviewResponse = z.infer<typeof businessCommandPreviewResponseSchema>

export const businessCommandExecuteRequestSchema = z.strictObject({
  input: z.record(z.string(), z.unknown()).default({}),
  expectedRevision: z.number().int().positive().optional(),
  idempotencyKey: z.string().min(1).max(160).optional(),
  source: z.string().min(1).max(64).optional(),
})
export type BusinessCommandExecuteRequest = z.infer<typeof businessCommandExecuteRequestSchema>

export const businessCommandExecuteResponseSchema = z.strictObject({
  status: z.enum(['executed', 'needs_confirmation']),
  commandId: z.string(),
  riskTier: businessRiskTierSchema,
  receiptId: z.string().optional(),
  auditId: z.string().optional(),
  replayed: z.boolean().optional(),
  data: z.unknown().optional(),
  approvalId: z.string().optional(),
  digest: z.string().optional(),
  baseStateHash: z.string().optional(),
  expiresAt: z.number().int().optional(),
  preview: z.unknown().optional(),
  spokenSummary: z.string().optional(),
  escalatedBySalami: z.boolean().optional(),
})
export type BusinessCommandExecuteResponse = z.infer<typeof businessCommandExecuteResponseSchema>

// --- CSCAP Agent Tokens, P-256 Approval Keys & Approval Intents ---

export const createAgentTokenRequestSchema = z.strictObject({
  label: z.string().min(1).max(120),
  maxRiskTier: agentTokenMaxRiskTierSchema.optional(),
  ttlSeconds: z.number().int().min(60).max(90 * 86400).optional(),
})
export type CreateAgentTokenRequest = z.infer<typeof createAgentTokenRequestSchema>

export const createAgentTokenResponseSchema = z.strictObject({
  tokenId: z.string(),
  token: z.string().startsWith('vba_'),
  tokenPrefix: z.string(),
  label: z.string(),
  maxRiskTier: agentTokenMaxRiskTierSchema,
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
})
export type CreateAgentTokenResponse = z.infer<typeof createAgentTokenResponseSchema>

export const agentTokenRecordSchema = z.strictObject({
  tokenId: z.string(),
  label: z.string(),
  tokenPrefix: z.string(),
  maxRiskTier: agentTokenMaxRiskTierSchema,
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
})
export type AgentTokenRecord = z.infer<typeof agentTokenRecordSchema>

export const registerApprovalKeyRequestSchema = z.strictObject({
  deviceLabel: z.string().min(1).max(120),
  publicKey: z.string().min(1),
})
export type RegisterApprovalKeyRequest = z.infer<typeof registerApprovalKeyRequestSchema>

export const approvalKeyRecordSchema = z.strictObject({
  keyId: z.string(),
  deviceLabel: z.string(),
  keyFormat: z.enum(['spki_pem', 'sec1_hex', 'sec1_b64', 'spki_der_b64']),
  publicKeyPem: z.string(),
  fingerprintSha256: z.string(),
  createdAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
})
export type ApprovalKeyRecord = z.infer<typeof approvalKeyRecordSchema>

export const approvalStatusSchema = z.enum(['pending', 'consumed', 'cancelled', 'expired'])
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>

export const approvalIntentViewSchema = z.strictObject({
  approvalId: z.string(),
  commandId: z.string(),
  riskTier: z.enum(['R2', 'R3']),
  proposerUserId: z.string(),
  proposerPrincipal: principalKindLabelSchema,
  source: z.string(),
  status: approvalStatusSchema,
  planDigest: z.string(),
  baseStateHash: z.string(),
  preview: z.unknown(),
  spokenSummary: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  consumedAt: z.number().int().nullable(),
  consumedBy: z.string().nullable(),
  cancelledAt: z.number().int().nullable(),
  cancelledBy: z.string().nullable(),
  receiptId: z.string().nullable(),
})
export type ApprovalIntentView = z.infer<typeof approvalIntentViewSchema>

export const approvalChallengeResponseSchema = z.strictObject({
  approvalId: z.string(),
  instanceId: z.string(),
  commandId: z.string(),
  riskTier: z.enum(['R2', 'R3']),
  canonicalPlan: z.unknown(),
  planDigest: z.string(),
  baseStateHash: z.string(),
  expiresAt: z.number().int(),
  serverNonce: z.string(),
  challengeMessage: z.string(),
  challengeDigest: z.string(),
  preview: z.unknown(),
  spokenSummary: z.string(),
  requiresSignature: z.boolean(),
  registeredKeysCount: z.number().int().nonnegative(),
})
export type ApprovalChallengeResponse = z.infer<typeof approvalChallengeResponseSchema>

export const confirmApprovalRequestSchema = z.strictObject({
  serverNonce: z.string().min(1),
  signature: z.string().optional(),
  keyId: z.string().optional(),
  planDigest: z.string().optional(),
  baseStateHash: z.string().optional(),
  confirmationMode: z.enum(['p256', 'portal']).optional(),
})
export type ConfirmApprovalRequest = z.infer<typeof confirmApprovalRequestSchema>

export const confirmApprovalResponseSchema = z.strictObject({
  status: z.literal('executed'),
  approvalId: z.string(),
  commandId: z.string(),
  receiptId: z.string(),
  auditId: z.string(),
  data: z.unknown(),
})
export type ConfirmApprovalResponse = z.infer<typeof confirmApprovalResponseSchema>

export const cancelApprovalRequestSchema = z.strictObject({
  reason: z.string().max(500).optional(),
})
export type CancelApprovalRequest = z.infer<typeof cancelApprovalRequestSchema>

// --- Golden Scenario Packs Contracts ---

export const scenarioEntityCountsSchema = z.strictObject({
  teams: z.number().int().nonnegative(),
  employees: z.number().int().nonnegative(),
  members: z.number().int().nonnegative(),
  services: z.number().int().nonnegative(),
  appointments: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  knowledgeDocs: z.number().int().nonnegative(),
  analyticsArtifacts: z.number().int().nonnegative(),
  pendingApprovals: z.number().int().nonnegative(),
  intakeRecords: z.number().int().nonnegative(),
  rules: z.number().int().nonnegative(),
})
export type ScenarioEntityCounts = z.infer<typeof scenarioEntityCountsSchema>

export const scenarioStarterPromptSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  labelEn: z.string(),
  prompt: z.string(),
})
export type ScenarioStarterPrompt = z.infer<typeof scenarioStarterPromptSchema>

export const scenarioPackDescriptorSchema = z.strictObject({
  packId: z.string(),
  title: z.string(),
  titleEn: z.string(),
  badge: z.string(),
  badgeEn: z.string(),
  summary: z.string(),
  summaryEn: z.string(),
  highlights: z.array(z.string()),
  estimatedCounts: scenarioEntityCountsSchema,
  starterPrompts: z.array(scenarioStarterPromptSchema),
})
export type ScenarioPackDescriptor = z.infer<typeof scenarioPackDescriptorSchema>

export const scenarioCatalogResponseSchema = z.strictObject({
  activePackId: z.string().nullable(),
  activeLoadedAt: z.number().int().nullable(),
  liveCounts: scenarioEntityCountsSchema,
  packs: z.array(scenarioPackDescriptorSchema),
})
export type ScenarioCatalogResponse = z.infer<typeof scenarioCatalogResponseSchema>

export const scenarioLoadResponseSchema = z.strictObject({
  ok: z.boolean(),
  packId: z.string(),
  title: z.string(),
  loadedAt: z.number().int(),
  counts: scenarioEntityCountsSchema,
  preservedAuthAndKeys: z.boolean(),
})
export type ScenarioLoadResponse = z.infer<typeof scenarioLoadResponseSchema>

// --- Business Assistant SSE & Session Contracts ---

export const assistantRuntimeModeSchema = z.enum(['llm', 'fallback'])
export type AssistantRuntimeMode = z.infer<typeof assistantRuntimeModeSchema>

export const assistantToolTraceSchema = z.strictObject({
  callId: z.string(),
  name: z.string(),
  label: z.string(),
  riskTier: businessRiskTierSchema,
  readOnly: z.boolean(),
  status: z.enum(['running', 'done', 'error']),
  arguments: z.record(z.string(), z.unknown()),
  summary: z.string().optional(),
  outputPreview: z.string().optional(),
})
export type AssistantToolTrace = z.infer<typeof assistantToolTraceSchema>

export const assistantProposalSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['approval', 'analytics', 'citation', 'navigate', 'refresh']),
  title: z.string(),
  summary: z.string().optional(),
  riskTier: businessRiskTierSchema.optional(),
  approvalId: z.string().optional(),
  section: z.string().optional(),
  sql: z.string().optional(),
  chartKind: z.enum(['table', 'bar', 'line', 'pie', 'metric']).optional(),
  docId: z.string().optional(),
  relPath: z.string().optional(),
  heading: z.string().optional(),
  lineStart: z.number().int().optional(),
  lineEnd: z.number().int().optional(),
  highlightSelector: z.string().optional(),
})
export type AssistantProposal = z.infer<typeof assistantProposalSchema>

export const assistantMentionSchema = z.strictObject({
  kind: z.enum(['member', 'employee', 'service']),
  id: z.string(),
  name: z.string(),
})
export type AssistantMention = z.infer<typeof assistantMentionSchema>

export const MAIN_ASSISTANT_SESSION_ID = 'main' as const

export const assistantMessageRecordSchema = z.strictObject({
  messageId: z.string(),
  sessionId: z.string().optional(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  thinking: z.string().nullable().optional(),
  mode: assistantRuntimeModeSchema,
  model: z.string(),
  toolCalls: z.array(assistantToolTraceSchema),
  proposals: z.array(assistantProposalSchema),
  createdAt: z.number().int(),
})
export type AssistantMessageRecord = z.infer<typeof assistantMessageRecordSchema>

export const assistantSessionSummarySchema = z.strictObject({
  sessionId: z.string(),
  actorId: z.string().optional(),
  title: z.string(),
  activeSection: z.string(),
  messageCount: z.number().int().nonnegative(),
  lastMode: assistantRuntimeModeSchema,
  lastModel: z.string().optional(),
  updatedAt: z.number().int(),
  createdAt: z.number().int(),
  isMain: z.boolean().optional(),
  mainRoomId: z.string().nullable().optional(),
})
export type AssistantSessionSummary = z.infer<typeof assistantSessionSummarySchema>

export const assistantSessionsResponseSchema = z.strictObject({
  sessions: z.array(assistantSessionSummarySchema),
  runtimeMode: assistantRuntimeModeSchema,
  model: z.string(),
})
export type AssistantSessionsResponse = z.infer<typeof assistantSessionsResponseSchema>

export const assistantSessionDetailResponseSchema = z.strictObject({
  session: assistantSessionSummarySchema,
  messages: z.array(assistantMessageRecordSchema),
})
export type AssistantSessionDetailResponse = z.infer<typeof assistantSessionDetailResponseSchema>

export const assistantStreamRequestSchema = z.strictObject({
  sessionId: z.string().nullable().optional(),
  message: z.string().min(1),
  activeSection: z.string().optional(),
  selectedEntity: z
    .strictObject({
      kind: z.enum(['member', 'employee']),
      id: z.string(),
      name: z.string(),
    })
    .nullable()
    .optional(),
  mentions: z.array(assistantMentionSchema).optional(),
})
export type AssistantStreamRequest = z.infer<typeof assistantStreamRequestSchema>

export type AssistantStreamMetaEvent = {
  sessionId: string
  runId: string
  mode: AssistantRuntimeMode
  model: string
  title: string
}

export type AssistantStreamThinkingEvent = {
  delta: string
}

export type AssistantStreamToolCallEvent = {
  callId: string
  name: string
  label: string
  riskTier: BusinessRiskTier
  readOnly: boolean
  arguments: Record<string, unknown>
}

export type AssistantStreamToolResultEvent = {
  callId: string
  name: string
  label: string
  ok: boolean
  summary?: string
  outputPreview?: string
}

export type AssistantStreamDeltaEvent = {
  delta: string
}

export type AssistantStreamDoneEvent = {
  sessionId: string
  runId: string
  messageId: string
  text: string
  mode: AssistantRuntimeMode
  model: string
  toolCalls: AssistantToolTrace[]
  proposals: AssistantProposal[]
}

export type AssistantStreamErrorEvent = {
  code: string
  message: string
}
