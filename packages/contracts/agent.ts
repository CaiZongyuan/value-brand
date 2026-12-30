import type { DailyUsage, Plan } from './membership.ts'

export const reasoningLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type Reasoning = (typeof reasoningLevels)[number]
export type ModelOption = { id: string; label: string; contextWindow: number; levels: Reasoning[] }
export type GatewayMode = 'mock' | 'direct' | 'new-api'
export type AgentPreferences = { model: string; reasoning: Reasoning }
export type ModelCost = {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  requestUsd?: number
  quotaPerUnit?: number
}
export type MonthlyUsage = {
  monthlyBudgetMicros?: number | null
  usedMicros?: number
  reservedMicros?: number
  unpricedCalls?: number
  reservedTokens?: number
}
export type AgentSettings = AgentPreferences & MonthlyUsage & {
  daily?: DailyUsage & Pick<Plan, 'dailyTokens' | 'dailyBudgetMicros'>
  models: ModelOption[]
  mode: GatewayMode
  enabled: boolean
  usedTokens: number
  monthlyTokens: number | null
  remainingQuota: number | null
  period: string
}

export type ContextUsage = { instructions: number; history: number; input: number; tools: number }
export type ContextItem = {
  kind: 'instructions' | 'toolSchema' | 'user' | 'assistant' | 'toolResult' | 'input' | 'toolCall'
  tokens: number
  name?: string
  count?: number
  body?: string
  truncated?: boolean
  withheld?: boolean
}
export type ModelRound = {
  index: number // One-based model request number in this run.
  status: 'running' | 'done' | 'failed' | 'stopped'
  offsetMs: number
  durationMs: number | null
  firstTokenMs?: number
  thinkingMs?: number
  thinkingActive?: boolean
  publicSummary?: string
  thinkingText?: string
  thinkingTruncated?: boolean
  thinkingWithheld?: boolean
  context: ContextUsage
  items?: ContextItem[] // Ordered structural metadata, populated on the single-run endpoint.
  response?: ContextItem[] // Ordered assistant text and calls, with ?content=1.
  toolNames: string[]
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  costUsd?: number
}
export type ToolInsight = {
  name: string
  status: 'running' | 'done' | 'failed'
  durationMs?: number
  offsetMs?: number
  round?: number
  inputBytes?: number
  outputBytes?: number
  resultCount?: number
  domains?: string[] // Public web sources, host names only.
}
export type PromptSources = {
  historyMessages: number
  historyExcluded: number
  attachments: number
  memoryCount?: number
  skillCount?: number
  goalCount?: number
  toolCount: number
  memoryEnabled?: boolean
}

export type RunInsights = {
  runId: string
  runtime?: 'server' | 'device' | 'handoff'
  model: string
  reasoning: Reasoning
  status: 'running' | 'succeeded' | 'failed' | 'stopped'
  contextWindow: number
  context: ContextUsage
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  durationMs: number
  firstTokenMs: number | null
  tools: ToolInsight[]
  rounds?: ModelRound[]
  sources?: PromptSources
  summary?: string
  errorCode?: string
}

export type ConversationRun = RunInsights & { replySeq: number; createdAt: number }
export type ConversationInsights = { runs: ConversationRun[]; more: boolean }
export type ContextPolicy = {
  version: number
  historyLimit: 0 | 6 | 12 | 24 | 48
  memoryEnabled: boolean
  afterSeq: number
}
export type ContextChange = Omit<ContextPolicy, 'afterSeq'> & { boundary: 'keep' | 'restart' | 'restore' }
export type DisplayMode = 'hidden' | 'folded' | 'open'
export type ActivityPreferences = {
  thinking: DisplayMode
  tools: DisplayMode
  context: boolean
  motion: boolean
}

// GET /api/conversations/:id/insights?limit=24&before=<exclusive replySeq>&thinking=1 → ConversationInsights (newest first)
// GET /api/conversations/:id/context → ContextPolicy, POST ContextChange → ContextPolicy (personal main/topic only)

export type ModelAccount = MonthlyUsage & {
  id: string
  name: string
  kind: 'user' | 'community' | 'operations'
  role?: 'user' | 'admin'
  enabled: boolean
  allowedModels: string[]
  monthlyTokens: number | null
  usedTokens: number
  remainingQuota: number | null
  version: number
}
export type AccountPolicy = Pick<ModelAccount, 'enabled' | 'allowedModels' | 'monthlyTokens' | 'monthlyBudgetMicros' | 'version'> & {
  operationId: string
  quotaDelta?: number
}
export type AccountReport = {
  mode: GatewayMode
  period: string
  models: (ModelOption & { cost?: ModelCost })[]
  accounts: ModelAccount[]
  quotaPerUnit?: number | null
}

// GET /api/agent/settings, POST AgentPreferences → AgentSettings
// GET /api/agent/runs/:runId?content=1 → RunInsights (requester only, omit content for metadata only)
// GET /api/admin/model-accounts → AccountReport
// POST /api/admin/model-accounts/:id with AccountPolicy → ModelAccount
