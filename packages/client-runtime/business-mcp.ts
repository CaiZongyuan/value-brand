import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import {
  BUSINESS_ENDPOINTS,
  type ApprovalIntentView,
  type BusinessCatalogResponse,
  type BusinessCommandDescriptor,
  type BusinessCommandExecuteRequest,
  type BusinessCommandExecuteResponse,
  type BusinessCommandPreviewResponse,
  type BusinessDescribe,
  type BusinessRiskTier,
} from '../contracts/business.ts'
import {
  getBusinessSkill,
  listBusinessSkills,
} from '../skills/business-skills.ts'

// --- Constants & Deterministic Exit Codes ---

export const DEFAULT_BUSINESS_BASE_URL = 'http://127.0.0.1:4173'
export const AGENT_TOKEN_PREFIX = 'vba_'
export const BUSINESS_MCP_SERVER_NAME = 'value-brand-business'
export const BUSINESS_MCP_SERVER_VERSION = '1.0.0'

export const BUSINESS_EXIT_CODES = {
  OK: 0,
  RUNTIME_ERROR: 1,
  INVALID_ARGS: 2,
  FORBIDDEN: 3,
  CONFLICT: 4,
  NEEDS_CONFIRMATION: 5,
} as const

export type BusinessExitCode =
  (typeof BUSINESS_EXIT_CODES)[keyof typeof BUSINESS_EXIT_CODES]

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '10.0.2.2'])
const AGENT_TOKEN_RE = /^vba_[A-Za-z0-9._-]{1,256}$/
const SAFE_COMMAND_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i
const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

const BUILTIN_APPROVAL_TOOL_NAMES = new Set([
  'vb_approvals_list',
  'vb_approval_get',
  'vb_approval_cancel',
])

const SENSITIVE_KEY_NEEDLES = [
  'token',
  'secret',
  'password',
  'passwd',
  'nonce',
  'private_key',
  'privatekey',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'signature',
]

// --- Secret Redaction ---

export function redactSecrets(input: string): string {
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[REDACTED_PRIVATE_KEY]',
    )
    .replace(/\bvba_[A-Za-z0-9._-]+/g, '[REDACTED_AGENT_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
    .replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (lower === 'tokenid' || lower === 'token_id' || lower === 'tokenprefix' || lower === 'token_prefix') {
    return false
  }
  return SENSITIVE_KEY_NEEDLES.some((needle) => lower.includes(needle))
}

export function redactValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '[CIRCULAR]' as T
  }
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen)) as T
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactValue(v, seen)
    }
  }
  return out as T
}

// --- Error Model ---

export class BusinessCliError extends Error {
  readonly exitCode: BusinessExitCode
  readonly code: string
  readonly status?: number
  readonly details?: unknown

  constructor(
    message: string,
    options: {
      exitCode: BusinessExitCode
      code: string
      status?: number
      details?: unknown
    },
  ) {
    super(redactSecrets(message))
    this.name = 'BusinessCliError'
    this.exitCode = options.exitCode
    this.code = options.code
    this.status = options.status
    this.details = options.details !== undefined ? redactValue(options.details) : undefined
  }

  toJSON(): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      error: this.message,
      code: this.code,
      exitCode: this.exitCode,
    }
    if (this.status !== undefined) payload.status = this.status
    if (this.details !== undefined) payload.details = this.details
    return payload
  }
}

function exitCodeForHttpStatus(status: number, code?: string): BusinessExitCode {
  if (status === 401 || status === 403) return BUSINESS_EXIT_CODES.FORBIDDEN
  if (status === 409 || status === 410 || status === 412) return BUSINESS_EXIT_CODES.CONFLICT
  if (status === 400 || status === 422) return BUSINESS_EXIT_CODES.INVALID_ARGS
  if (status === 404 && code === 'unknown_business_command') return BUSINESS_EXIT_CODES.INVALID_ARGS
  return BUSINESS_EXIT_CODES.RUNTIME_ERROR
}

// --- Strict Token, Base URL & Forbidden Command Guards ---

export function assertAgentToken(
  rawToken: string | undefined,
  options?: { env?: NodeJS.ProcessEnv; mode?: 'cli' | 'mcp' },
): string {
  const modeLabel = options?.mode === 'mcp' ? 'MCP server' : 'Business CLI'
  const env = options?.env

  if (!rawToken || !rawToken.trim()) {
    if (env?.VIVIAN_EMAIL || env?.VIVIAN_PASSWORD) {
      throw new BusinessCliError(
        `${modeLabel} forbids raw email/password login (HumanInteractive privilege). Set VIVIAN_AGENT_TOKEN with a delegated vba_* token instead.`,
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'human_auth_forbidden' },
      )
    }
    if (env?.VIVIAN_TOKEN) {
      throw new BusinessCliError(
        `${modeLabel} rejects VIVIAN_TOKEN (HumanInteractive session token). Provide a delegated vba_* token via VIVIAN_AGENT_TOKEN.`,
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'human_session_token_forbidden' },
      )
    }
    throw new BusinessCliError(
      `Missing VIVIAN_AGENT_TOKEN. ${modeLabel} requires a delegated agent token starting with "${AGENT_TOKEN_PREFIX}".`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'missing_agent_token' },
    )
  }

  const trimmed = rawToken.trim()
  if (/\s/.test(trimmed) || trimmed.includes(':') || trimmed.includes('@')) {
    throw new BusinessCliError(
      `Invalid VIVIAN_AGENT_TOKEN: raw credentials or malformed tokens are rejected. Provide a delegated "${AGENT_TOKEN_PREFIX}*" token.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_agent_token_format' },
    )
  }

  if (!trimmed.startsWith(AGENT_TOKEN_PREFIX)) {
    throw new BusinessCliError(
      `Rejected non-${AGENT_TOKEN_PREFIX}* token in ${modeLabel}. HumanInteractive session tokens are forbidden; issue a delegated "${AGENT_TOKEN_PREFIX}*" agent token.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_agent_token_prefix' },
    )
  }

  if (!AGENT_TOKEN_RE.test(trimmed)) {
    throw new BusinessCliError(
      `Invalid VIVIAN_AGENT_TOKEN format. Expected "${AGENT_TOKEN_PREFIX}<alphanumeric/url-safe characters>".`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_agent_token_format' },
    )
  }

  return trimmed
}

export function resolveBusinessBaseUrl(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = (
    explicit?.trim() ||
    env.VIVIAN_URL?.trim() ||
    env.VIVIAN_SERVER?.trim() ||
    DEFAULT_BUSINESS_BASE_URL
  )

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new BusinessCliError(
      `Invalid base URL "${redactSecrets(raw)}". Expected an HTTP(S) origin such as ${DEFAULT_BUSINESS_BASE_URL}.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_base_url' },
    )
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BusinessCliError(
      `Unsupported URL protocol "${url.protocol}". Use http:// locally or https:// for remote control planes.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_base_url' },
    )
  }
  if (url.username || url.password) {
    throw new BusinessCliError(
      'Base URL must not embed credentials. Authenticate exclusively with VIVIAN_AGENT_TOKEN (vba_*).',
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_base_url' },
    )
  }
  if (url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new BusinessCliError(
      'Base URL must be a bare origin without path, query, or fragment.',
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_base_url' },
    )
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
    throw new BusinessCliError(
      `Refusing plaintext HTTP for non-local host "${url.hostname}". Use HTTPS for remote servers.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'insecure_base_url' },
    )
  }

  return url.origin
}

function normalizeIdentifier(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
}

/**
 * Defense-in-depth CSCAP filter (ADR 0028):
 * Even if a buggy or hostile server advertises `approval.confirm`, `approval.challenge`,
 * `approval.keys`, or `auth.agent_tokens` in `/api/business/catalog`, CLI and MCP
 * strip and forbid them unconditionally.
 */
export function isForbiddenBusinessCommand(commandId: string): boolean {
  const trimmed = commandId.trim()
  if (!trimmed || !SAFE_COMMAND_ID_RE.test(trimmed) || trimmed.includes('..')) {
    return true
  }
  const norm = normalizeIdentifier(trimmed)
  if (!norm) return true

  const segments = norm.split('.')
  const joined = segments.join('.')

  // Explicitly forbid approval confirmation, challenge, and key management
  if (
    joined === 'approval.confirm' ||
    joined === 'approvals.confirm' ||
    joined.startsWith('approval.confirm.') ||
    joined.startsWith('approvals.confirm.') ||
    joined.includes('approval.confirm') ||
    joined.includes('approvals.confirm') ||
    joined.includes('confirm.approval') ||
    joined.includes('confirm.approvals') ||
    joined.includes('approval.challenge') ||
    joined.includes('approvals.challenge') ||
    joined.includes('approval.key') ||
    joined.includes('approvals.key')
  ) {
    return true
  }

  // Explicitly forbid agent token minting/revocation and raw auth endpoints
  if (
    joined === 'auth.agent.tokens' ||
    joined === 'auth.agent.token' ||
    joined.startsWith('auth.agent.token.') ||
    joined.startsWith('auth.agent.tokens.') ||
    joined.includes('agent.token') ||
    joined === 'auth.login' ||
    joined === 'auth.session'
  ) {
    return true
  }

  return false
}

export function isForbiddenMcpToolName(toolName: string): boolean {
  const trimmed = toolName.trim()
  if (!trimmed) return true
  const withoutPrefix = trimmed.toLowerCase().startsWith('vb_')
    ? trimmed.slice(3)
    : trimmed
  return isForbiddenBusinessCommand(withoutPrefix)
}

export function assertAllowedCommandId(commandId: string): string {
  const trimmed = commandId.trim()
  if (!trimmed) {
    throw new BusinessCliError('Command ID is required.', {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'missing_command_id',
    })
  }
  if (isForbiddenBusinessCommand(trimmed)) {
    throw new BusinessCliError(
      `Command "${trimmed}" is forbidden for delegated agents under CSCAP (ADR 0028).`,
      { exitCode: BUSINESS_EXIT_CODES.FORBIDDEN, code: 'forbidden_command' },
    )
  }
  return trimmed
}

export function commandIdToMcpToolName(commandId: string): string {
  const cleaned = commandId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `vb_${cleaned}`
}

function assertSafeEntityId(id: string, label: string): string {
  const trimmed = id.trim()
  if (!trimmed || !SAFE_ENTITY_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new BusinessCliError(`Invalid ${label} "${redactSecrets(id)}".`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: `invalid_${label}`,
    })
  }
  return trimmed
}

// --- Shared HTTP Gateway Adapter ---

export interface BusinessGatewayConfig {
  baseUrl?: string
  agentToken?: string
  env?: NodeJS.ProcessEnv
  mode?: 'cli' | 'mcp'
  fetchImpl?: typeof fetch
  timeoutMs?: number
  defaultSource?: string
}

export interface ExecuteCommandOptions {
  input?: Record<string, unknown>
  idempotencyKey?: string
  expectedRevision?: number
  source?: string
}

export interface ListApprovalsOptions {
  status?: string
  limit?: number
}

export interface BusinessGatewayClient {
  readonly baseUrl: string
  readonly defaultSource: string
  catalog(): Promise<BusinessCatalogResponse>
  describe(): Promise<BusinessDescribe>
  previewCommand(
    commandId: string,
    input?: Record<string, unknown>,
  ): Promise<BusinessCommandPreviewResponse>
  executeCommand(
    commandId: string,
    options?: ExecuteCommandOptions,
  ): Promise<BusinessCommandExecuteResponse>
  listApprovals(
    options?: ListApprovalsOptions,
  ): Promise<{ approvals: ApprovalIntentView[] }>
  getApproval(approvalId: string): Promise<ApprovalIntentView>
  cancelApproval(
    approvalId: string,
    reason?: string,
  ): Promise<Record<string, unknown>>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidRiskTier(value: unknown): value is BusinessRiskTier {
  return value === 'R0' || value === 'R1' || value === 'R2' || value === 'R3'
}

function sanitizeCatalogDescriptors(raw: unknown): BusinessCommandDescriptor[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.commands)) {
    throw new BusinessCliError('Control plane returned an invalid catalog payload.', {
      exitCode: BUSINESS_EXIT_CODES.RUNTIME_ERROR,
      code: 'invalid_catalog_response',
    })
  }
  const seen = new Set<string>()
  const filtered: BusinessCommandDescriptor[] = []
  for (const item of raw.commands) {
    if (!isPlainObject(item)) continue
    const commandId = typeof item.commandId === 'string' ? item.commandId.trim() : ''
    if (!commandId || isForbiddenBusinessCommand(commandId)) continue
    const toolName = commandIdToMcpToolName(commandId)
    if (isForbiddenMcpToolName(toolName)) continue
    if (seen.has(commandId)) continue
    seen.add(commandId)

    const riskTier: BusinessRiskTier = isValidRiskTier(item.riskTier) ? item.riskTier : 'R2'
    const title = typeof item.title === 'string' ? item.title : commandId
    const description = typeof item.description === 'string' ? item.description : title
    const idempotent = typeof item.idempotent === 'boolean' ? item.idempotent : true
    const parametersSchema = isPlainObject(item.parametersSchema)
      ? item.parametersSchema
      : { type: 'object', properties: {} }

    filtered.push({
      commandId,
      title,
      description,
      riskTier,
      idempotent,
      parametersSchema,
    })
  }
  return filtered
}

export function createBusinessGatewayClient(
  config: BusinessGatewayConfig = {},
): BusinessGatewayClient {
  const env = config.env ?? process.env
  const mode = config.mode ?? 'cli'
  const token = assertAgentToken(config.agentToken ?? env.VIVIAN_AGENT_TOKEN, {
    env,
    mode,
  })
  const baseUrl = resolveBusinessBaseUrl(config.baseUrl, env)
  const fetchImpl = config.fetchImpl ?? globalThis.fetch
  const timeoutMs = config.timeoutMs ?? 30_000
  const defaultSource = config.defaultSource ?? (mode === 'mcp' ? 'mcp' : 'cli')

  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!path.startsWith('/api/')) {
      throw new BusinessCliError('Invalid API path.', {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'invalid_api_path',
      })
    }

    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    headers.set('Accept', 'application/json')
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    let response: Response
    try {
      response = await fetchImpl(baseUrl + path, {
        ...init,
        headers,
        redirect: 'error',
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new BusinessCliError(
        `Failed to reach control plane at ${baseUrl}: ${redactSecrets(detail)}`,
        { exitCode: BUSINESS_EXIT_CODES.RUNTIME_ERROR, code: 'network_error' },
      )
    }

    const rawText = await response.text()
    let parsed: unknown = null
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = null
      }
    }

    if (!response.ok) {
      const errObj = isPlainObject(parsed) ? parsed : null
      const code =
        typeof errObj?.code === 'string' && errObj.code.trim()
          ? errObj.code.trim()
          : `http_${response.status}`
      const message =
        typeof errObj?.error === 'string' && errObj.error.trim()
          ? errObj.error
          : typeof errObj?.message === 'string' && errObj.message.trim()
            ? errObj.message
            : `Request failed with HTTP ${response.status}`
      throw new BusinessCliError(message, {
        exitCode: exitCodeForHttpStatus(response.status, code),
        code,
        status: response.status,
      })
    }

    return redactValue(parsed as T)
  }

  return {
    baseUrl,
    defaultSource,

    async catalog(): Promise<BusinessCatalogResponse> {
      const raw = await requestJson<unknown>(BUSINESS_ENDPOINTS.catalog, { method: 'GET' })
      return { commands: sanitizeCatalogDescriptors(raw) }
    },

    async describe(): Promise<BusinessDescribe> {
      return requestJson<BusinessDescribe>(BUSINESS_ENDPOINTS.describe, { method: 'GET' })
    },

    async previewCommand(
      commandId: string,
      input: Record<string, unknown> = {},
    ): Promise<BusinessCommandPreviewResponse> {
      const allowedId = assertAllowedCommandId(commandId)
      if (!isPlainObject(input)) {
        throw new BusinessCliError('Command input must be a JSON object.', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'invalid_input',
        })
      }
      return requestJson<BusinessCommandPreviewResponse>(
        BUSINESS_ENDPOINTS.commandPreview(allowedId),
        {
          method: 'POST',
          body: JSON.stringify({ input }),
        },
      )
    },

    async executeCommand(
      commandId: string,
      options: ExecuteCommandOptions = {},
    ): Promise<BusinessCommandExecuteResponse> {
      const allowedId = assertAllowedCommandId(commandId)
      const input = options.input ?? {}
      if (!isPlainObject(input)) {
        throw new BusinessCliError('Command input must be a JSON object.', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'invalid_input',
        })
      }

      if (options.expectedRevision !== undefined) {
        if (
          !Number.isSafeInteger(options.expectedRevision) ||
          options.expectedRevision <= 0
        ) {
          throw new BusinessCliError(
            'expectedRevision must be a positive integer.',
            { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_expected_revision' },
          )
        }
      }

      let idempotencyKey: string
      if (options.idempotencyKey !== undefined) {
        const trimmed = options.idempotencyKey.trim()
        if (!trimmed || trimmed.length > 160) {
          throw new BusinessCliError(
            'idempotencyKey must be between 1 and 160 non-empty characters.',
            { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'invalid_idempotency_key' },
          )
        }
        idempotencyKey = trimmed
      } else {
        idempotencyKey = randomUUID()
      }

      const source = options.source?.trim() || defaultSource
      const payload: BusinessCommandExecuteRequest = {
        input,
        idempotencyKey,
        source,
        ...(options.expectedRevision !== undefined
          ? { expectedRevision: options.expectedRevision }
          : {}),
      }

      return requestJson<BusinessCommandExecuteResponse>(
        BUSINESS_ENDPOINTS.commandExecute(allowedId),
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      )
    },

    async listApprovals(
      options: ListApprovalsOptions = {},
    ): Promise<{ approvals: ApprovalIntentView[] }> {
      const params = new URLSearchParams()
      if (options.status !== undefined) {
        const status = options.status.trim()
        if (status) params.set('status', status)
      }
      if (options.limit !== undefined) {
        if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200) {
          throw new BusinessCliError('limit must be an integer between 1 and 200.', {
            exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
            code: 'invalid_limit',
          })
        }
        params.set('limit', String(options.limit))
      }
      const query = params.toString()
      const path = query ? `${BUSINESS_ENDPOINTS.approvals}?${query}` : BUSINESS_ENDPOINTS.approvals
      return requestJson<{ approvals: ApprovalIntentView[] }>(path, { method: 'GET' })
    },

    async getApproval(approvalId: string): Promise<ApprovalIntentView> {
      const safeId = assertSafeEntityId(approvalId, 'approval_id')
      return requestJson<ApprovalIntentView>(BUSINESS_ENDPOINTS.approvalById(safeId), {
        method: 'GET',
      })
    },

    async cancelApproval(
      approvalId: string,
      reason?: string,
    ): Promise<Record<string, unknown>> {
      const safeId = assertSafeEntityId(approvalId, 'approval_id')
      const body = reason !== undefined ? { reason } : {}
      return requestJson<Record<string, unknown>>(
        BUSINESS_ENDPOINTS.approvalCancel(safeId),
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      )
    },
  }
}

// --- Dynamic MCP Server (@modelcontextprotocol/sdk) ---

function riskTierGuidance(riskTier: BusinessRiskTier): string {
  switch (riskTier) {
    case 'R0':
      return 'Read-only (R0).'
    case 'R1':
      return 'Bounded write (R1); supports dryRun=true preview and idempotencyKey.'
    case 'R2':
      return 'High-risk write (R2); execute creates a CSCAP needs_confirmation proposal for human approval (never auto-confirmed). Use dryRun=true to preview diff first.'
    case 'R3':
      return 'Critical write (R3); requires human CSCAP cryptographic approval (never auto-confirmed). Use dryRun=true to preview diff first.'
  }
}

function buildMcpInputSchema(
  parametersSchema: Record<string, unknown>,
): Tool['inputSchema'] {
  const baseProperties = isPlainObject(parametersSchema.properties)
    ? { ...(parametersSchema.properties as Record<string, object>) }
    : {}

  baseProperties.dryRun = {
    type: 'boolean',
    description:
      'When true, calls /preview without mutating business state and returns server-computed diff/warnings.',
  }
  baseProperties.idempotencyKey = {
    type: 'string',
    minLength: 1,
    maxLength: 160,
    description:
      'Optional caller-provided idempotency key preserved on retries (UUID auto-generated when omitted).',
  }
  baseProperties.expectedRevision = {
    type: 'integer',
    minimum: 1,
    description: 'Optional optimistic concurrency revision guard.',
  }

  const required = Array.isArray(parametersSchema.required)
    ? parametersSchema.required.filter((item): item is string => typeof item === 'string')
    : undefined

  return {
    type: 'object',
    properties: baseProperties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

export function descriptorToMcpTool(descriptor: BusinessCommandDescriptor): Tool {
  return {
    name: commandIdToMcpToolName(descriptor.commandId),
    description: `[${descriptor.riskTier}] ${descriptor.title}: ${descriptor.description} ${riskTierGuidance(descriptor.riskTier)}`,
    inputSchema: buildMcpInputSchema(descriptor.parametersSchema),
    annotations: {
      title: descriptor.title,
      readOnlyHint: descriptor.riskTier === 'R0',
      destructiveHint: descriptor.riskTier === 'R2' || descriptor.riskTier === 'R3',
      idempotentHint: descriptor.idempotent,
      openWorldHint: false,
    },
  }
}

export function builtInApprovalMcpTools(): Tool[] {
  return [
    {
      name: 'vb_approvals_list',
      description:
        '[R0] List CSCAP approval intents visible to this agent token (read-only; server nonces are never exposed).',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'consumed', 'cancelled', 'expired'],
            description: 'Optional approval intent status filter.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Maximum number of approval intents to return (default 50).',
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: 'List CSCAP Approvals',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: 'vb_approval_get',
      description:
        '[R0] Read a single CSCAP approval intent by approvalId (read-only; agents cannot read challenges or confirm approvals).',
      inputSchema: {
        type: 'object',
        required: ['approvalId'],
        properties: {
          approvalId: {
            type: 'string',
            minLength: 1,
            description: 'Approval intent ID (e.g. apr_...).',
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: 'Get CSCAP Approval',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: 'vb_approval_cancel',
      description:
        '[R1] Cancel a pending CSCAP approval intent proposed by this actor. Agents may withdraw proposals, never confirm them.',
      inputSchema: {
        type: 'object',
        required: ['approvalId'],
        properties: {
          approvalId: {
            type: 'string',
            minLength: 1,
            description: 'Pending approval intent ID to cancel.',
          },
          reason: {
            type: 'string',
            maxLength: 500,
            description: 'Optional cancellation reason.',
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: 'Cancel CSCAP Approval',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ]
}

function makeMcpJsonResult(payload: unknown, isError = false): CallToolResult {
  const sanitized = redactValue(payload)
  const structured = isPlainObject(sanitized)
    ? sanitized
    : { result: sanitized }
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitized, null, 2) }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  }
}

export interface BusinessMcpServerOptions extends BusinessGatewayConfig {
  client?: BusinessGatewayClient
  serverName?: string
  serverVersion?: string
}

export function createBusinessMcpServer(options: BusinessMcpServerOptions = {}): {
  server: Server
  client: BusinessGatewayClient
} {
  const client =
    options.client ??
    createBusinessGatewayClient({
      ...options,
      mode: 'mcp',
      defaultSource: 'mcp',
    })

  const server = new Server(
    {
      name: options.serverName ?? BUSINESS_MCP_SERVER_NAME,
      version: options.serverVersion ?? BUSINESS_MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'Value Brand Unified Business Command Gateway MCP Server. Authenticates exclusively with delegated vba_* tokens. High-risk R2/R3 commands return needs_confirmation and require human CSCAP confirmation; approval.confirm is intentionally absent.',
    },
  )

  const toolDescriptorCache = new Map<string, BusinessCommandDescriptor>()

  async function refreshCatalogTools(): Promise<Tool[]> {
    const { commands } = await client.catalog()
    toolDescriptorCache.clear()
    const tools: Tool[] = []

    for (const descriptor of commands) {
      if (isForbiddenBusinessCommand(descriptor.commandId)) continue
      const toolName = commandIdToMcpToolName(descriptor.commandId)
      if (isForbiddenMcpToolName(toolName)) continue
      if (BUILTIN_APPROVAL_TOOL_NAMES.has(toolName)) continue
      toolDescriptorCache.set(toolName, descriptor)
      tools.push(descriptorToMcpTool(descriptor))
    }

    for (const approvalTool of builtInApprovalMcpTools()) {
      tools.push(approvalTool)
    }
    return tools
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await refreshCatalogTools()
    return { tools }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name
    const rawArgs = request.params.arguments ?? {}

    try {
      if (!isPlainObject(rawArgs)) {
        return makeMcpJsonResult(
          {
            code: 'invalid_arguments',
            error: 'Tool arguments must be a JSON object.',
          },
          true,
        )
      }

      if (isForbiddenMcpToolName(toolName)) {
        return makeMcpJsonResult(
          {
            code: 'forbidden_tool',
            error: `Tool "${toolName}" is forbidden under CSCAP (ADR 0028). Agents can never confirm approvals or manage agent tokens.`,
          },
          true,
        )
      }

      if (toolName === 'vb_approvals_list') {
        const status =
          rawArgs.status === undefined
            ? undefined
            : typeof rawArgs.status === 'string'
              ? rawArgs.status
              : (() => {
                  throw new BusinessCliError('status must be a string.', {
                    exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
                    code: 'invalid_arguments',
                  })
                })()
        const limit =
          rawArgs.limit === undefined
            ? undefined
            : typeof rawArgs.limit === 'number'
              ? rawArgs.limit
              : (() => {
                  throw new BusinessCliError('limit must be an integer.', {
                    exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
                    code: 'invalid_arguments',
                  })
                })()
        const result = await client.listApprovals({ status, limit })
        return makeMcpJsonResult(result)
      }

      if (toolName === 'vb_approval_get') {
        if (typeof rawArgs.approvalId !== 'string' || !rawArgs.approvalId.trim()) {
          throw new BusinessCliError('approvalId must be a non-empty string.', {
            exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
            code: 'invalid_arguments',
          })
        }
        const result = await client.getApproval(rawArgs.approvalId)
        return makeMcpJsonResult(result)
      }

      if (toolName === 'vb_approval_cancel') {
        if (typeof rawArgs.approvalId !== 'string' || !rawArgs.approvalId.trim()) {
          throw new BusinessCliError('approvalId must be a non-empty string.', {
            exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
            code: 'invalid_arguments',
          })
        }
        if (rawArgs.reason !== undefined && typeof rawArgs.reason !== 'string') {
          throw new BusinessCliError('reason must be a string.', {
            exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
            code: 'invalid_arguments',
          })
        }
        const result = await client.cancelApproval(
          rawArgs.approvalId,
          rawArgs.reason as string | undefined,
        )
        return makeMcpJsonResult(result)
      }

      let descriptor = toolDescriptorCache.get(toolName)
      if (!descriptor) {
        await refreshCatalogTools()
        descriptor = toolDescriptorCache.get(toolName)
      }
      if (!descriptor) {
        return makeMcpJsonResult(
          {
            code: 'unknown_tool',
            error: `Unknown business tool "${toolName}". Call tools/list to discover active catalog tools.`,
          },
          true,
        )
      }

      const {
        dryRun,
        idempotencyKey,
        expectedRevision,
        ...commandInput
      } = rawArgs

      if (dryRun !== undefined && typeof dryRun !== 'boolean') {
        throw new BusinessCliError('dryRun must be a boolean.', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'invalid_arguments',
        })
      }
      if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') {
        throw new BusinessCliError('idempotencyKey must be a string.', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'invalid_arguments',
        })
      }
      if (expectedRevision !== undefined && typeof expectedRevision !== 'number') {
        throw new BusinessCliError('expectedRevision must be a positive integer.', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'invalid_arguments',
        })
      }

      if (dryRun === true) {
        const preview = await client.previewCommand(descriptor.commandId, commandInput)
        return makeMcpJsonResult(preview)
      }

      const executed = await client.executeCommand(descriptor.commandId, {
        input: commandInput,
        idempotencyKey,
        expectedRevision,
        source: 'mcp',
      })
      return makeMcpJsonResult(executed)
    } catch (error) {
      if (error instanceof BusinessCliError) {
        return makeMcpJsonResult(error.toJSON(), true)
      }
      const message = error instanceof Error ? error.message : String(error)
      return makeMcpJsonResult(
        {
          code: 'runtime_error',
          error: redactSecrets(message),
        },
        true,
      )
    }
  })

  return { server, client }
}

export interface BusinessMcpStdioOptions extends BusinessMcpServerOptions {
  stdin?: Readable
  stdout?: Writable
}

export async function startBusinessMcpStdioServer(
  options: BusinessMcpStdioOptions = {},
): Promise<{ server: Server; transport: StdioServerTransport }> {
  const { server } = createBusinessMcpServer(options)
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const transport = new StdioServerTransport(stdin, stdout)
  await server.connect(transport)
  stdin.once('end', () => {
    void server.close().catch(() => {})
  })
  return { server, transport }
}

// --- Unified Business CLI Argument Parser & Runner ---

export const BUSINESS_CLI_HELP = `Usage:
  pnpm fioly business <subcommand> [options]
  pnpm fioly mcp [--base-url URL]

Business Subcommands:
  business catalog [--json]
  business describe [--json]
  business preview <commandId> [--input <file|json>] [--json]
  business exec <commandId> [--input <file|json>] [--idempotency-key <key>] [--expected-revision <n>] [--json]
  business approvals [list|get <id>|cancel <id>] [--status <state>] [--limit <n>] [--reason <text>] [--json]
  business skills [list|show <id>] [--json]

Ergonomic Aliases (routed through CommandGateway):
  business member search [--query <text>] [--tier <tier>] [--status <status>] [--owner <id>] [--limit <n>] [--json]
  business employee create --input <file|json> [--name <name>] [--role <role>] [--dry-run] [--json]
  business service list [--status <status>] [--module-key <key>] [--json]
  business task list [--status <status>] [--assignee <id>] [--member-id <id>] [--priority <p>] [--json]

Authentication & Endpoint:
  Requires VIVIAN_AGENT_TOKEN starting with "${AGENT_TOKEN_PREFIX}" (HumanInteractive tokens and raw passwords are rejected).
  Endpoint: --base-url <url> or VIVIAN_URL (default: ${DEFAULT_BUSINESS_BASE_URL}).

Exit Codes:
  0 = success
  1 = runtime error
  2 = invalid arguments or invalid/missing vba_* token
  3 = denied / forbidden (including CSCAP forbidden commands)
  4 = conflict / stale revision / expired approval
  5 = needs_confirmation (R2/R3 proposal created; awaits human CSCAP confirmation)`

export type ParsedBusinessCliAction =
  | { kind: 'help'; json: boolean }
  | { kind: 'mcp'; baseUrl?: string }
  | { kind: 'catalog'; baseUrl?: string; json: boolean }
  | { kind: 'describe'; baseUrl?: string; json: boolean }
  | {
      kind: 'preview'
      commandId: string
      input: Record<string, unknown>
      baseUrl?: string
      json: boolean
    }
  | {
      kind: 'exec'
      commandId: string
      input: Record<string, unknown>
      idempotencyKey?: string
      expectedRevision?: number
      baseUrl?: string
      json: boolean
    }
  | {
      kind: 'approvals_list'
      status?: string
      limit?: number
      baseUrl?: string
      json: boolean
    }
  | {
      kind: 'approvals_get'
      approvalId: string
      baseUrl?: string
      json: boolean
    }
  | {
      kind: 'approvals_cancel'
      approvalId: string
      reason?: string
      baseUrl?: string
      json: boolean
    }
  | {
      kind: 'skills_list'
      json: boolean
    }
  | {
      kind: 'skills_show'
      skillId: string
      json: boolean
    }

const VALUE_FLAGS = new Set([
  '--base-url',
  '--server',
  '--input',
  '--idempotency-key',
  '--expected-revision',
  '--status',
  '--limit',
  '--reason',
  '--query',
  '--tier',
  '--owner',
  '--owner-employee-id',
  '--expiring-before',
  '--role',
  '--team-id',
  '--name',
  '--name-en',
  '--phone',
  '--email',
  '--account-id',
  '--module-key',
  '--description',
  '--unit-minutes',
  '--default-capacity',
  '--price-cents',
  '--assignee',
  '--assignee-employee-id',
  '--member-id',
  '--employee-id',
  '--service-id',
  '--coach-employee-id',
  '--appointment-id',
  '--task-id',
  '--priority',
  '--title',
  '--notes',
  '--expires-on',
  '--start-at',
  '--end-at',
  '--seats',
  '--from',
  '--to',
  '--due-at',
  '--command-id',
  '--actor-user-id',
  '--target-kind',
  '--demo',
])

const BOOLEAN_FLAGS = new Set([
  '--json',
  '--dry-run',
  '--help',
  '-h',
  '--unbound-only',
  '--require-approval',
])

export function parseJsonInputSpec(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new BusinessCliError('--input cannot be empty.', {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_input_json',
    })
  }

  let jsonText: string
  if (trimmed.startsWith('@')) {
    const filePath = trimmed.slice(1).trim()
    if (!filePath || !existsSync(filePath)) {
      throw new BusinessCliError(`Input file not found: ${filePath || '(empty)'}`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'input_file_not_found',
      })
    }
    jsonText = readFileSync(filePath, 'utf8')
  } else if (trimmed.startsWith('{')) {
    jsonText = trimmed
  } else if (existsSync(trimmed)) {
    if (/\.(sqlite|sqlite3|db)$/i.test(trimmed)) {
      throw new BusinessCliError('Direct SQLite database access is forbidden.', {
        exitCode: BUSINESS_EXIT_CODES.FORBIDDEN,
        code: 'direct_sqlite_forbidden',
      })
    }
    jsonText = readFileSync(trimmed, 'utf8')
  } else {
    jsonText = trimmed
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BusinessCliError(`Failed to parse --input JSON: ${detail}`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_input_json',
    })
  }

  if (!isPlainObject(parsed)) {
    throw new BusinessCliError('--input JSON must be a JSON object.', {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_input_json',
    })
  }
  return parsed
}

function parsePositiveIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new BusinessCliError(`${flagName} must be a positive integer.`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_integer_flag',
    })
  }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new BusinessCliError(`${flagName} must be a positive integer.`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_integer_flag',
    })
  }
  return value
}

function parseNonNegativeIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new BusinessCliError(`${flagName} must be a non-negative integer.`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_integer_flag',
    })
  }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BusinessCliError(`${flagName} must be a non-negative integer.`, {
      exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
      code: 'invalid_integer_flag',
    })
  }
  return value
}

function tokenizeCliArgs(argv: readonly string[]): {
  positionals: string[]
  flags: Map<string, string>
  booleans: Set<string>
} {
  const positionals: string[] = []
  const flags = new Map<string, string>()
  const booleans = new Set<string>()

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j])
      break
    }

    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=')
      const key = token.slice(0, eq)
      const val = token.slice(eq + 1)
      if (VALUE_FLAGS.has(key)) {
        flags.set(key, val)
        continue
      }
      if (BOOLEAN_FLAGS.has(key)) {
        if (val === 'true' || val === '1') booleans.add(key)
        else if (val !== 'false' && val !== '0') {
          throw new BusinessCliError(`Invalid boolean value for ${key}: ${val}`, {
            exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
            code: 'invalid_flag_value',
          })
        }
        continue
      }
      throw new BusinessCliError(`Unknown option "${key}".`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unknown_option',
      })
    }

    if (BOOLEAN_FLAGS.has(token)) {
      booleans.add(token)
      continue
    }

    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1]
      if (next === undefined) {
        throw new BusinessCliError(`Option "${token}" requires a value.`, {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'missing_option_value',
        })
      }
      flags.set(token, next)
      i++
      continue
    }

    if (token.startsWith('-')) {
      throw new BusinessCliError(`Unknown option "${token}".`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unknown_option',
      })
    }

    positionals.push(token)
  }

  return { positionals, flags, booleans }
}

const ERGONOMIC_ALIAS_COMMANDS: Readonly<Record<string, string>> = {
  'member:search': 'member.search',
  'member:create': 'member.create',
  'member:update': 'member.update',
  'member:archive': 'member.archive',
  'member:batch_assign': 'member.batch_assign',
  'member:import_csv': 'member.import_csv',
  'employee:search': 'employee.search',
  'employee:create': 'employee.create',
  'employee:update': 'employee.update',
  'employee:archive': 'employee.archive',
  'service:list': 'service.list',
  'service:create': 'service.create',
  'appointment:list': 'appointment.list',
  'appointment:book': 'appointment.book',
  'appointment:cancel': 'appointment.cancel',
  'task:list': 'task.list',
  'task:create': 'task.create',
  'task:complete': 'task.complete',
  'audit:list': 'audit.list',
}

function buildAliasInput(
  commandId: string,
  baseInput: Record<string, unknown>,
  flags: Map<string, string>,
  booleans: Set<string>,
  trailingPositionals: readonly string[],
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...baseInput }

  const stringFlagMap: readonly [string, string][] = [
    ['--query', 'query'],
    ['--tier', 'tier'],
    ['--status', 'status'],
    ['--owner', 'ownerEmployeeId'],
    ['--owner-employee-id', 'ownerEmployeeId'],
    ['--expiring-before', 'expiringBefore'],
    ['--role', 'role'],
    ['--team-id', 'teamId'],
    ['--name', 'name'],
    ['--name-en', 'nameEn'],
    ['--phone', 'phone'],
    ['--email', 'email'],
    ['--account-id', 'accountId'],
    ['--module-key', 'moduleKey'],
    ['--description', 'description'],
    ['--assignee', 'assigneeEmployeeId'],
    ['--assignee-employee-id', 'assigneeEmployeeId'],
    ['--member-id', 'memberId'],
    ['--employee-id', 'employeeId'],
    ['--service-id', 'serviceId'],
    ['--coach-employee-id', 'coachEmployeeId'],
    ['--appointment-id', 'appointmentId'],
    ['--task-id', 'taskId'],
    ['--priority', 'priority'],
    ['--title', 'title'],
    ['--notes', 'notes'],
    ['--expires-on', 'expiresOn'],
    ['--reason', 'reason'],
    ['--command-id', 'commandId'],
    ['--actor-user-id', 'actorUserId'],
    ['--target-kind', 'targetKind'],
  ]

  for (const [flag, field] of stringFlagMap) {
    const val = flags.get(flag)
    if (val !== undefined) input[field] = val
  }

  const positiveIntFlags: readonly [string, string][] = [
    ['--limit', 'limit'],
    ['--unit-minutes', 'unitMinutes'],
    ['--default-capacity', 'defaultCapacity'],
    ['--seats', 'seats'],
  ]
  for (const [flag, field] of positiveIntFlags) {
    const val = flags.get(flag)
    if (val !== undefined) input[field] = parsePositiveIntFlag(val, flag)
  }

  const nonNegIntFlags: readonly [string, string][] = [
    ['--price-cents', 'priceCents'],
    ['--start-at', 'startAt'],
    ['--end-at', 'endAt'],
    ['--from', 'from'],
    ['--to', 'to'],
    ['--due-at', 'dueAt'],
  ]
  for (const [flag, field] of nonNegIntFlags) {
    const val = flags.get(flag)
    if (val !== undefined) input[field] = parseNonNegativeIntFlag(val, flag)
  }

  if (booleans.has('--unbound-only')) input.unboundOnly = true
  if (booleans.has('--require-approval')) input.requireApproval = true

  if (trailingPositionals.length > 0) {
    if ((commandId === 'member.search' || commandId === 'employee.search') && input.query === undefined) {
      input.query = trailingPositionals.join(' ')
    } else if (commandId === 'task.complete' && trailingPositionals.length === 1 && input.taskId === undefined) {
      input.taskId = trailingPositionals[0]
    } else if (commandId === 'appointment.cancel' && trailingPositionals.length === 1 && input.appointmentId === undefined) {
      input.appointmentId = trailingPositionals[0]
    } else {
      throw new BusinessCliError(
        `Unexpected positional argument(s): ${trailingPositionals.join(' ')}`,
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'unexpected_positionals' },
      )
    }
  }

  return input
}

export function isBusinessOrMcpInvocation(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') return false
    if (token.startsWith('--') && token.includes('=')) continue
    if (
      token === '--base-url' ||
      token === '--server' ||
      token === '--demo' ||
      token === '--device' ||
      token === '--reasoning' ||
      token === '--request-id'
    ) {
      i++
      continue
    }
    if (token.startsWith('-')) continue
    return (
      token === 'business' ||
      token === 'mcp' ||
      token === 'member' ||
      token === 'employee' ||
      token === 'service' ||
      token === 'task' ||
      token === 'appointment' ||
      token === 'audit'
    )
  }
  return false
}

export function parseBusinessCliArgs(argv: readonly string[]): ParsedBusinessCliAction {
  const { positionals, flags, booleans } = tokenizeCliArgs(argv)
  const json = booleans.has('--json')

  if (flags.has('--demo')) {
    throw new BusinessCliError(
      '--demo is forbidden for business and mcp commands. Authenticate with a delegated vba_* token via VIVIAN_AGENT_TOKEN.',
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'human_auth_forbidden' },
    )
  }

  const baseUrl = flags.get('--base-url') ?? flags.get('--server')
  const [root, ...rest] = positionals

  if (!root || booleans.has('--help') || booleans.has('-h') || root === 'help') {
    return { kind: 'help', json }
  }

  if (root === 'mcp') {
    if (rest.length > 0) {
      throw new BusinessCliError(
        `Unexpected argument(s) for mcp: ${rest.join(' ')}`,
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'unexpected_positionals' },
      )
    }
    return { kind: 'mcp', baseUrl }
  }

  // Normalize top-level aliases (`member search`, `employee create`, `service list`, `task list`, etc.)
  const subTokens = root === 'business' ? rest : [root, ...rest]
  const [sub, ...subRest] = subTokens
  if (!sub || sub === 'help') {
    return { kind: 'help', json }
  }

  if (sub === 'catalog') {
    if (subRest.length > 0) {
      throw new BusinessCliError(`Unexpected argument(s) for catalog: ${subRest.join(' ')}`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unexpected_positionals',
      })
    }
    return { kind: 'catalog', baseUrl, json }
  }

  if (sub === 'describe') {
    if (subRest.length > 0) {
      throw new BusinessCliError(`Unexpected argument(s) for describe: ${subRest.join(' ')}`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unexpected_positionals',
      })
    }
    return { kind: 'describe', baseUrl, json }
  }

  if (sub === 'skills') {
    const [skillsAction, skillId, ...extra] = subRest
    if (!skillsAction || skillsAction === 'list') {
      if (skillId) {
        throw new BusinessCliError(`Unexpected argument for skills list: ${skillId}`, {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'unexpected_positionals',
        })
      }
      return { kind: 'skills_list', json }
    }
    if (skillsAction === 'show' || skillsAction === 'get') {
      if (!skillId || extra.length > 0) {
        throw new BusinessCliError('Usage: business skills show <skillId> [--json]', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'missing_skill_id',
        })
      }
      return { kind: 'skills_show', skillId, json }
    }
    throw new BusinessCliError(
      `Unknown skills action "${skillsAction}". Use "list" or "show <id>".`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'unknown_subcommand' },
    )
  }

  if (sub === 'preview') {
    const [commandId, ...extra] = subRest
    if (!commandId) {
      throw new BusinessCliError(
        'Usage: business preview <commandId> [--input <file|json>] [--json]',
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'missing_command_id' },
      )
    }
    if (extra.length > 0) {
      throw new BusinessCliError(`Unexpected positional argument(s): ${extra.join(' ')}`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unexpected_positionals',
      })
    }
    assertAllowedCommandId(commandId)
    const rawInput = flags.get('--input')
    const input = rawInput !== undefined ? parseJsonInputSpec(rawInput) : {}
    return { kind: 'preview', commandId: commandId.trim(), input, baseUrl, json }
  }

  if (sub === 'exec' || sub === 'execute') {
    const [commandId, ...extra] = subRest
    if (!commandId) {
      throw new BusinessCliError(
        'Usage: business exec <commandId> [--input <file|json>] [--idempotency-key <key>] [--expected-revision <n>] [--json]',
        { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'missing_command_id' },
      )
    }
    if (extra.length > 0) {
      throw new BusinessCliError(`Unexpected positional argument(s): ${extra.join(' ')}`, {
        exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
        code: 'unexpected_positionals',
      })
    }
    assertAllowedCommandId(commandId)
    const rawInput = flags.get('--input')
    const input = rawInput !== undefined ? parseJsonInputSpec(rawInput) : {}
    const idempotencyKey = flags.get('--idempotency-key')
    const rawExpectedRev = flags.get('--expected-revision')
    const expectedRevision =
      rawExpectedRev !== undefined
        ? parsePositiveIntFlag(rawExpectedRev, '--expected-revision')
        : undefined
    if (booleans.has('--dry-run')) {
      return { kind: 'preview', commandId: commandId.trim(), input, baseUrl, json }
    }
    return {
      kind: 'exec',
      commandId: commandId.trim(),
      input,
      idempotencyKey,
      expectedRevision,
      baseUrl,
      json,
    }
  }

  if (sub === 'approvals' || sub === 'approval') {
    const [action, targetId, ...extra] = subRest
    if (!action || action === 'list') {
      if (targetId) {
        throw new BusinessCliError(`Unexpected argument for approvals list: ${targetId}`, {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'unexpected_positionals',
        })
      }
      const rawLimit = flags.get('--limit')
      const limit = rawLimit !== undefined ? parsePositiveIntFlag(rawLimit, '--limit') : undefined
      return {
        kind: 'approvals_list',
        status: flags.get('--status'),
        limit,
        baseUrl,
        json,
      }
    }
    if (action === 'confirm' || action === 'challenge') {
      throw new BusinessCliError(
        `approvals ${action} is forbidden for delegated agents under CSCAP (ADR 0028). HumanInteractive confirmation is required.`,
        { exitCode: BUSINESS_EXIT_CODES.FORBIDDEN, code: 'forbidden_command' },
      )
    }
    if (action === 'get') {
      if (!targetId || extra.length > 0) {
        throw new BusinessCliError('Usage: business approvals get <approvalId> [--json]', {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'missing_approval_id',
        })
      }
      return { kind: 'approvals_get', approvalId: targetId, baseUrl, json }
    }
    if (action === 'cancel') {
      if (!targetId || extra.length > 0) {
        throw new BusinessCliError(
          'Usage: business approvals cancel <approvalId> [--reason <text>] [--json]',
          { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'missing_approval_id' },
        )
      }
      return {
        kind: 'approvals_cancel',
        approvalId: targetId,
        reason: flags.get('--reason'),
        baseUrl,
        json,
      }
    }
    throw new BusinessCliError(
      `Unknown approvals action "${action}". Supported actions: list, get <id>, cancel <id>.`,
      { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'unknown_subcommand' },
    )
  }

  // Ergonomic domain aliases (e.g. `member search`, `employee create`, `service list`, `task list`)
  const [verb, ...aliasRest] = subRest
  if (verb) {
    const aliasKey = `${sub.toLowerCase()}:${verb.toLowerCase()}`
    const mappedCommandId = ERGONOMIC_ALIAS_COMMANDS[aliasKey]
    if (mappedCommandId) {
      assertAllowedCommandId(mappedCommandId)
      const rawInput = flags.get('--input')
      const baseInput = rawInput !== undefined ? parseJsonInputSpec(rawInput) : {}
      const input = buildAliasInput(mappedCommandId, baseInput, flags, booleans, aliasRest)
      if (booleans.has('--dry-run')) {
        return { kind: 'preview', commandId: mappedCommandId, input, baseUrl, json }
      }
      const idempotencyKey = flags.get('--idempotency-key')
      const rawExpectedRev = flags.get('--expected-revision')
      const expectedRevision =
        rawExpectedRev !== undefined
          ? parsePositiveIntFlag(rawExpectedRev, '--expected-revision')
          : undefined
      return {
        kind: 'exec',
        commandId: mappedCommandId,
        input,
        idempotencyKey,
        expectedRevision,
        baseUrl,
        json,
      }
    }
  }

  throw new BusinessCliError(
    `Unknown business subcommand "${subTokens.join(' ')}". Run "pnpm fioly business --help" for usage.`,
    { exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS, code: 'unknown_subcommand' },
  )
}

export interface BusinessCliIo {
  stdout(chunk: string): void
  stderr(chunk: string): void
}

export interface RunBusinessCliOptions {
  env?: NodeJS.ProcessEnv
  io?: BusinessCliIo
  client?: BusinessGatewayClient
  fetchImpl?: typeof fetch
  startMcpServer?: (options: BusinessMcpServerOptions) => Promise<unknown>
}

function defaultCliIo(): BusinessCliIo {
  return {
    stdout(chunk: string) {
      process.stdout.write(chunk)
    },
    stderr(chunk: string) {
      process.stderr.write(chunk)
    },
  }
}

function formatHumanOutput(action: ParsedBusinessCliAction, data: unknown): string {
  if (action.kind === 'catalog' && isPlainObject(data) && Array.isArray(data.commands)) {
    const lines = data.commands.map((cmd) => {
      const c = cmd as BusinessCommandDescriptor
      return `${c.commandId.padEnd(22)} [${c.riskTier}] ${c.title} — ${c.description}`
    })
    return lines.join('\n')
  }
  if (action.kind === 'exec' && isPlainObject(data) && data.status === 'needs_confirmation') {
    const lines = [
      `NEEDS_CONFIRMATION [${String(data.riskTier ?? 'R2')}] ${String(data.commandId ?? action.commandId)}`,
      `Approval ID : ${String(data.approvalId ?? '')}`,
      `Summary     : ${String(data.spokenSummary ?? '')}`,
      `Expires At  : ${String(data.expiresAt ?? '')}`,
      'Action      : Confirm in a trusted HumanInteractive CSCAP client (Passkey/Biometric/Portal).',
    ]
    return lines.join('\n')
  }
  return JSON.stringify(data, null, 2)
}

export async function runBusinessCli(
  argv: readonly string[],
  options: RunBusinessCliOptions = {},
): Promise<BusinessExitCode> {
  const io = options.io ?? defaultCliIo()
  const env = options.env ?? process.env

  try {
    const action = parseBusinessCliArgs(argv)

    if (action.kind === 'help') {
      if (action.json) {
        io.stdout(JSON.stringify({ help: BUSINESS_CLI_HELP }, null, 2) + '\n')
      } else {
        io.stdout(BUSINESS_CLI_HELP + '\n')
      }
      return BUSINESS_EXIT_CODES.OK
    }

    if (action.kind === 'skills_list') {
      const skills = listBusinessSkills()
      io.stdout(JSON.stringify({ skills }, null, 2) + '\n')
      return BUSINESS_EXIT_CODES.OK
    }

    if (action.kind === 'skills_show') {
      const skill = getBusinessSkill(action.skillId)
      if (!skill) {
        throw new BusinessCliError(`Unknown business skill "${action.skillId}".`, {
          exitCode: BUSINESS_EXIT_CODES.INVALID_ARGS,
          code: 'unknown_skill',
        })
      }
      io.stdout(JSON.stringify(skill, null, 2) + '\n')
      return BUSINESS_EXIT_CODES.OK
    }

    if (action.kind === 'mcp') {
      // Strictly validate vba_* token and baseUrl before starting stdio transport.
      const mcpOptions: BusinessMcpServerOptions = {
        baseUrl: action.baseUrl,
        env,
        mode: 'mcp',
        defaultSource: 'mcp',
        fetchImpl: options.fetchImpl,
        client: options.client,
      }
      if (!options.client) {
        assertAgentToken(env.VIVIAN_AGENT_TOKEN, { env, mode: 'mcp' })
        resolveBusinessBaseUrl(action.baseUrl, env)
      }
      const starter = options.startMcpServer ?? startBusinessMcpStdioServer
      await starter(mcpOptions)
      io.stderr(
        `[vivian-mcp] Business MCP stdio server ready (${resolveBusinessBaseUrl(action.baseUrl, env)})\n`,
      )
      return BUSINESS_EXIT_CODES.OK
    }

    const client =
      options.client ??
      createBusinessGatewayClient({
        baseUrl: action.baseUrl,
        env,
        mode: 'cli',
        defaultSource: 'cli',
        fetchImpl: options.fetchImpl,
      })

    let result: unknown
    let exitCode: BusinessExitCode = BUSINESS_EXIT_CODES.OK

    switch (action.kind) {
      case 'catalog':
        result = await client.catalog()
        break
      case 'describe':
        result = await client.describe()
        break
      case 'preview':
        result = await client.previewCommand(action.commandId, action.input)
        break
      case 'exec': {
        const execResult = await client.executeCommand(action.commandId, {
          input: action.input,
          idempotencyKey: action.idempotencyKey,
          expectedRevision: action.expectedRevision,
          source: 'cli',
        })
        result = execResult
        if (execResult.status === 'needs_confirmation') {
          exitCode = BUSINESS_EXIT_CODES.NEEDS_CONFIRMATION
          io.stderr(
            `Approval required (${execResult.approvalId ?? 'pending'}): confirm via trusted HumanInteractive CSCAP client.\n`,
          )
        }
        break
      }
      case 'approvals_list':
        result = await client.listApprovals({
          status: action.status,
          limit: action.limit,
        })
        break
      case 'approvals_get':
        result = await client.getApproval(action.approvalId)
        break
      case 'approvals_cancel':
        result = await client.cancelApproval(action.approvalId, action.reason)
        break
    }

    const sanitized = redactValue(result)
    if (action.json) {
      io.stdout(JSON.stringify(sanitized, null, 2) + '\n')
    } else {
      io.stdout(formatHumanOutput(action, sanitized) + '\n')
    }
    return exitCode
  } catch (error) {
    const cliError =
      error instanceof BusinessCliError
        ? error
        : new BusinessCliError(
            error instanceof Error ? error.message : String(error),
            { exitCode: BUSINESS_EXIT_CODES.RUNTIME_ERROR, code: 'runtime_error' },
          )
    io.stderr(JSON.stringify(cliError.toJSON()) + '\n')
    return cliError.exitCode
  }
}
