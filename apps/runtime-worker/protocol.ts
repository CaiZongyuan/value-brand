export const PROTOCOL_VERSION = 1 as const
export const MAX_FRAME_BYTES = 16 * 1024 * 1024 // 16 MiB

export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]

export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
export type ModelApi = (typeof MODEL_APIS)[number]

export const MODEL_INPUT_MODALITIES = ['text', 'image'] as const
export type ModelInputModality = (typeof MODEL_INPUT_MODALITIES)[number]

export type GatewayMode = 'mock' | 'direct' | 'new-api'
export type DetectedRuntime = 'node' | 'bun'
export type WorkerRuntimePreference = 'node' | 'bun' | 'binary'
export type SqliteBackendKind = 'node:sqlite' | 'bun:sqlite'

export const RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RUN_NOT_FOUND: -32001,
  RUN_CONFLICT: -32002,
  RUN_CANCELLED: -32003,
  MODEL_ERROR: -32004,
  UNANSWERED_RUN: -32005,
  TOOL_ERROR: -32006,
  SHUTTING_DOWN: -32007,
} as const

export type JsonRpcId = string | number

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: M
  params?: P
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: '2.0'
  method: M
  params?: P
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: R
}

export interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: JsonRpcId | null
  error: JsonRpcErrorObject
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcFailure
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure

export function isJsonRpcRequest(msg: unknown): msg is JsonRpcRequest {
  return typeof msg === 'object' && msg !== null &&
    (msg as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
    typeof (msg as { method?: unknown }).method === 'string' &&
    'id' in msg &&
    (typeof (msg as { id?: unknown }).id === 'string' || typeof (msg as { id?: unknown }).id === 'number')
}

export function isJsonRpcNotification(msg: unknown): msg is JsonRpcNotification {
  return typeof msg === 'object' && msg !== null &&
    (msg as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
    typeof (msg as { method?: unknown }).method === 'string' &&
    !('id' in msg)
}

export function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
  return typeof msg === 'object' && msg !== null &&
    (msg as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
    !('method' in msg) &&
    'id' in msg &&
    ('result' in msg || 'error' in msg)
}

export interface ThinkingLevelMap {
  off?: string | null
  minimal?: string | null
  low?: string | null
  medium?: string | null
  high?: string | null
  xhigh?: string | null
  max?: string | null
}

export interface ModelCompatConfig {
  supportsReasoningEffort?: boolean
  forceAdaptiveThinking?: boolean
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
}

export interface MockToolCallSpec {
  id?: string
  name: string
  arguments: Record<string, unknown>
}

export interface MockScriptStep {
  text?: string
  thinking?: string
  toolCalls?: MockToolCallSpec[]
  stopReason?: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'
  errorMessage?: string
}

export interface ModelConfig {
  mode?: GatewayMode
  id: string
  label?: string
  upstream?: string
  api?: ModelApi
  input?: ModelInputModality[]
  inputModalities?: ModelInputModality[]
  baseUrl?: string
  apiKey?: string
  contextWindow?: number
  maxTokens?: number
  usesDefaultMaxTokens?: boolean
  levels?: ReasoningLevel[]
  reasoning?: boolean
  thinkingLevelMap?: ThinkingLevelMap
  compat?: ModelCompatConfig
  disableThinking?: boolean | string
  headers?: Record<string, string>
  mockResponse?: string
  mockThinking?: string
  mockToolCalls?: MockToolCallSpec[]
  mockScript?: MockScriptStep[]
  mockTokensPerSecond?: number
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  replay?: 'safe' | 'unsafe'
  maxOutputBytes?: number
}

export interface ToolCallPayload {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface UsageSummary {
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens?: number
  totalTokens: number
  costUsd: number | null
  costFromProvider?: boolean
}

export type TurnTextBlock = { type: 'text'; text: string }
export type TurnImageBlock = { type: 'image'; data: string; mimeType: string }
export type ContentBlock = TurnTextBlock | TurnImageBlock
export type RunInput = string | ContentBlock[]
export type TurnThinkingBlock = { type: 'thinking'; thinking: string; thinkingSignature?: string; redacted?: boolean }
export type TurnToolCallBlock = { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> }

export type TurnMessage =
  | {
    role: 'user'
    content: string | Array<TurnTextBlock | TurnImageBlock>
    timestamp?: number
  }
  | {
    role: 'assistant'
    content: string | Array<TurnTextBlock | TurnThinkingBlock | TurnToolCallBlock>
    api?: string
    provider?: string
    model?: string
    stopReason?: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'
    timestamp?: number
  }
  | {
    role: 'toolResult'
    toolCallId: string
    toolName: string
    content: string | Array<TurnTextBlock | TurnImageBlock>
    isError?: boolean
    timestamp?: number
  }

// ============================================================================
// Worker -> Host Startup Notification
// ============================================================================

export interface WorkerReadyParams {
  protocolVersion: typeof PROTOCOL_VERSION
  runtime: DetectedRuntime
  runtimeVersion: string
  pid: number
}

// ============================================================================
// Host -> Worker RPC Requests & Results
// ============================================================================

export interface HandshakeParams {
  protocolVersion?: number
  clientName?: string
  clientVersion?: string
  agentDir?: string
}

export interface HandshakeResult {
  protocolVersion: typeof PROTOCOL_VERSION
  runtime: DetectedRuntime
  runtimeVersion: string
  pid: number
  sqliteBackend: SqliteBackendKind
  capabilities: string[]
}

export interface PingParams {
  ts?: number
}

export interface PingResult {
  ok: true
  ts: number
  echoTs?: number
  uptimeMs: number
  activeRuns: number
  activeTurns: number
}

export type TurnPurpose = 'device' | 'widget-develop' | 'widget-project' | 'widget-ask' | 'chat'

export interface TurnStreamParams {
  runId: string
  model: ModelConfig
  reasoning?: ReasoningLevel
  systemPrompt?: string
  messages: TurnMessage[]
  tools?: ToolDefinition[]
  purpose?: TurnPurpose
  clampToContext?: boolean
  maxOutputBytes?: number
  maxTokens?: number
  timeoutMs?: number
  requestId?: string
  headers?: Record<string, string>
  stripReplyHeader?: boolean
}

export interface TurnStreamResult {
  runId: string
  kind: 'done'
  text: string
  thinking?: string
  toolCalls: ToolCallPayload[]
  stopReason: string
  usage: UsageSummary
  model: string
}

export interface RunStartParams {
  runId: string
  runToken: string
  agentDir?: string
  sqlitePath?: string
  binding: string
  contextDigest: string
  model: ModelConfig
  reasoning?: ReasoningLevel
  instructions?: string
  input: RunInput
  history?: TurnMessage[]
  tools?: ToolDefinition[]
  maxTurns?: number
  maxToolCalls?: number
  maxOutputBytes?: number
  maxToolInputBytes?: number
  maxToolOutputBytes?: number
  timeoutMs?: number
  streamTimeoutMs?: number
  partialIntervalMs?: number
  resumeReleaseId?: string
  stripReplyHeader?: boolean
  calendarRequest?: boolean
}

export interface RunStartResult {
  runId: string
  status: 'done' | 'unanswered' | 'cancelled'
  text?: string
  usage: UsageSummary
  model: string
  replayed: boolean
  resumed: boolean
  reason?: string
  detail?: string
  recoverable?: boolean
  sqlitePath: string
}

export interface RunCancelParams {
  runId: string
  reason?: string
}

export interface RunCancelResult {
  ok: true
  runId: string
  cancelled: boolean
}

export interface CatalogModelsParams {
  provider?: 'zai' | 'all'
  validate?: ModelConfig[]
}

export interface CatalogBuiltinModel {
  id: string
  name: string
  api: string
  provider: string
  baseUrl: string
  reasoning: boolean
  input: string[]
  contextWindow: number
  maxTokens: number
  thinkingLevelMap?: ThinkingLevelMap
  compat?: Record<string, unknown>
  cost: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
}

export interface CatalogValidationItem {
  id: string
  valid: boolean
  api?: ModelApi
  input?: ModelInputModality[]
  baseUrl?: string
  levels?: ReasoningLevel[]
  contextWindow?: number
  maxTokens?: number
  thinkingLevelMap?: ThinkingLevelMap
  error?: string
}

export interface CatalogModelsResult {
  protocolVersion: typeof PROTOCOL_VERSION
  supportedApis: readonly ModelApi[]
  reasoningLevels: readonly ReasoningLevel[]
  builtinProviders: {
    zai: CatalogBuiltinModel[]
  }
  validated?: CatalogValidationItem[]
}

export interface ShutdownParams {
  timeoutMs?: number
}

export interface ShutdownResult {
  ok: true
  drainedRuns: number
  drainedTurns: number
}

// ============================================================================
// Worker -> Host Notifications
// ============================================================================

export interface RunDeltaNotification {
  runId: string
  kind: 'delta'
  delta: string
  text: string
  contentIndex?: number
}

export interface RunThinkingNotification {
  runId: string
  kind: 'thinking'
  delta: string
  thinking: string
  contentIndex?: number
}

export interface RunToolCallNotification {
  runId: string
  kind: 'tool_call'
  call: ToolCallPayload
}

export interface RunUsageNotification {
  runId: string
  kind: 'usage'
  usage: UsageSummary
}

export type RunStatusPhase =
  | 'started'
  | 'resuming'
  | 'replayed'
  | 'tool_running'
  | 'tool_done'
  | 'tool_failed'
  | 'cancelling'
  | 'unanswered'
  | 'completed'

export interface RunStatusNotification {
  runId: string
  kind: 'status'
  status: RunStatusPhase
  turn?: number
  reason?: string
  detail?: string
  recoverable?: boolean
  tool?: {
    callId: string
    name: string
    state: 'running' | 'done' | 'failed'
    error?: string
  }
}

export interface RunDoneNotification {
  runId: string
  kind: 'done'
  text: string
  thinking?: string
  toolCalls: ToolCallPayload[]
  stopReason?: string
  usage: UsageSummary
  model: string
  replayed?: boolean
  resumed?: boolean
}

export interface RunErrorNotification {
  runId: string
  kind: 'error'
  code: string
  message: string
  status?: number
  reason?: string
  recoverable?: boolean
}

export type WorkerNotificationMap = {
  'worker.ready': WorkerReadyParams
  'run.delta': RunDeltaNotification
  'run.thinking': RunThinkingNotification
  'run.tool_call': RunToolCallNotification
  'run.usage': RunUsageNotification
  'run.status': RunStatusNotification
  'run.done': RunDoneNotification
  'run.error': RunErrorNotification
}

export type WorkerNotificationMethod = keyof WorkerNotificationMap

export type RunStreamEvent =
  | RunDeltaNotification
  | RunThinkingNotification
  | RunToolCallNotification
  | RunUsageNotification
  | RunStatusNotification
  | RunDoneNotification
  | RunErrorNotification

// ============================================================================
// Worker -> Host Bidirectional RPC Request
// ============================================================================

export interface HostToolCallParams {
  runId: string
  callId: string
  name: string
  arguments: Record<string, unknown>
  runToken: string
}

export interface HostToolCallResult {
  ok: boolean
  content?: string
  contentBlocks?: ContentBlock[]
  error?: string | null
}

// ============================================================================
// Typed RPC Maps
// ============================================================================

export type HostToWorkerMethods = {
  handshake: { params: HandshakeParams | undefined; result: HandshakeResult }
  ping: { params: PingParams | undefined; result: PingResult }
  'turn.stream': { params: TurnStreamParams; result: TurnStreamResult }
  'run.start': { params: RunStartParams; result: RunStartResult }
  'run.cancel': { params: RunCancelParams; result: RunCancelResult }
  'catalog.models': { params: CatalogModelsParams | undefined; result: CatalogModelsResult }
  shutdown: { params: ShutdownParams | undefined; result: ShutdownResult }
}

export type WorkerToHostMethods = {
  'host.tool_call': { params: HostToolCallParams; result: HostToolCallResult }
}

export class RpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.data = data
  }
}
