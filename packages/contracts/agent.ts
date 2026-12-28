export type Reasoning = 'off' | 'low' | 'medium' | 'high'
export type ModelOption = { id: string; label: string; contextWindow: number; levels: Reasoning[] }
export type GatewayMode = 'mock' | 'direct' | 'new-api'
export type AgentPreferences = { model: string; reasoning: Reasoning }
export type AgentSettings = AgentPreferences & {
  models: ModelOption[]
  mode: GatewayMode
  enabled: boolean
  usedTokens: number
  monthlyTokens: number | null
  remainingQuota: number | null
  period: string
}

export type RunInsights = {
  runId: string
  runtime?: 'server' | 'device' | 'handoff'
  model: string
  reasoning: Reasoning
  status: 'running' | 'succeeded' | 'failed' | 'stopped'
  contextWindow: number
  context: { instructions: number; history: number; input: number; tools: number }
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  durationMs: number
  firstTokenMs: number | null
  tools: { name: string; status: 'running' | 'done' | 'failed'; durationMs?: number }[]
  summary?: string
  errorCode?: string
}

export type ModelAccount = {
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
export type AccountPolicy = Pick<ModelAccount, 'enabled' | 'allowedModels' | 'monthlyTokens' | 'version'> & {
  operationId: string
  quotaDelta?: number
}
export type AccountReport = { mode: GatewayMode; period: string; models: ModelOption[]; accounts: ModelAccount[] }

// GET /api/agent/settings, POST AgentPreferences → AgentSettings
// GET /api/agent/runs/:runId → RunInsights (requester only)
// GET /api/admin/model-accounts → AccountReport
// POST /api/admin/model-accounts/:id with AccountPolicy → ModelAccount
