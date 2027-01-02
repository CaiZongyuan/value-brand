import {
  BUSINESS_ENDPOINTS,
  MAIN_ASSISTANT_SESSION_ID,
  type AgentTokenRecord,
  type ApprovalChallengeResponse,
  type ApprovalIntentView,
  type ApprovalKeyRecord,
  type AssistantProposal,
  type AssistantSessionDetailResponse,
  type AssistantSessionsResponse,
  type AssistantStreamDeltaEvent,
  type AssistantStreamDoneEvent,
  type AssistantStreamErrorEvent,
  type AssistantStreamMetaEvent,
  type AssistantStreamRequest,
  type AssistantStreamThinkingEvent,
  type AssistantStreamToolCallEvent,
  type AssistantStreamToolResultEvent,
  type BusinessAppointment,
  type BusinessAuditLogEntry,
  type BusinessCatalogResponse,
  type BusinessCommandExecuteRequest,
  type BusinessCommandExecuteResponse,
  type BusinessCommandId,
  type BusinessCommandPreviewResponse,
  type BusinessDescribe,
  type BusinessEmployee,
  type BusinessMember,
  type BusinessService,
  type BusinessTask,
  type CancelApprovalRequest,
  type ConfirmApprovalRequest,
  type ConfirmApprovalResponse,
  type CreateAgentTokenRequest,
  type CreateAgentTokenResponse,
  type RegisterApprovalKeyRequest,
  type ScenarioCatalogResponse,
  type ScenarioLoadResponse,
} from '../contracts/business.ts'
import { jsonPost, type Api } from '../contracts/index.ts'
import { t } from '../ui/i18n.ts'
import { HttpError } from './index.ts'

export type BusinessListQuery = Record<string, string | number | boolean | null | undefined>

export type AssistantStreamHandlers = {
  onMeta?: (event: AssistantStreamMetaEvent) => void
  onThinking?: (event: AssistantStreamThinkingEvent) => void
  onToolCall?: (event: AssistantStreamToolCallEvent) => void
  onToolResult?: (event: AssistantStreamToolResultEvent) => void
  onProposal?: (event: AssistantProposal) => void
  onDelta?: (event: AssistantStreamDeltaEvent) => void
  onDone?: (event: AssistantStreamDoneEvent) => void
  onError?: (event: AssistantStreamErrorEvent) => void
}

export type StreamAssistantOptions = {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  baseUrl?: string
}

function dispatchSseFrame(rawFrame: string, handlers: AssistantStreamHandlers) {
  let eventName = 'message'
  const dataLines: string[] = []
  for (const line of rawFrame.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon >= 0 ? line.slice(0, colon).trim() : line.trim()
    const rawValue = colon >= 0 ? line.slice(colon + 1) : ''
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue
    if (field === 'event') eventName = value
    else if (field === 'data') dataLines.push(value)
  }
  if (dataLines.length === 0) return
  const payloadText = dataLines.join('\n')
  let payload: unknown
  try {
    payload = JSON.parse(payloadText)
  } catch {
    return
  }
  switch (eventName) {
    case 'meta':
      handlers.onMeta?.(payload as AssistantStreamMetaEvent)
      break
    case 'thinking':
      handlers.onThinking?.(payload as AssistantStreamThinkingEvent)
      break
    case 'tool_call':
      handlers.onToolCall?.(payload as AssistantStreamToolCallEvent)
      break
    case 'tool_result':
      handlers.onToolResult?.(payload as AssistantStreamToolResultEvent)
      break
    case 'proposal':
      handlers.onProposal?.(payload as AssistantProposal)
      break
    case 'delta':
      handlers.onDelta?.(payload as AssistantStreamDeltaEvent)
      break
    case 'done':
      handlers.onDone?.(payload as AssistantStreamDoneEvent)
      break
    case 'error':
      handlers.onError?.(payload as AssistantStreamErrorEvent)
      break
  }
}

export async function streamBusinessAssistant(
  request: AssistantStreamRequest,
  handlers: AssistantStreamHandlers,
  options?: StreamAssistantOptions,
): Promise<void> {
  const fetcher = options?.fetchImpl ?? globalThis.fetch
  const url = `${options?.baseUrl ?? ''}${BUSINESS_ENDPOINTS.assistantStream}`
  const response = await fetcher(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(request),
    signal: options?.signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string; message?: string } | null
    const message = body?.error || body?.message || t('助手流式请求失败，请重试。', 'Assistant stream failed.')
    throw new HttpError(message, response.status)
  }
  if (!response.body) {
    const text = await response.text()
    const normalized = text.replace(/\r\n/g, '\n')
    for (const frame of normalized.split('\n\n')) {
      if (frame.trim()) dispatchSseFrame(frame, handlers)
    }
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        if (frame.trim()) dispatchSseFrame(frame, handlers)
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    for (const frame of buffer.split('\n\n')) {
      if (frame.trim()) dispatchSseFrame(frame, handlers)
    }
  } finally {
    reader.releaseLock()
  }
}

export type StoredApprovalKey = {
  keyId: string
  deviceLabel: string
  fingerprintSha256: string
  publicKeyPem: string
  keyPair: CryptoKeyPair
}

export type ConfirmApprovalOptions = {
  challenge: ApprovalChallengeResponse
  actorId: string
  scopeKey?: string
  keyId?: string
  privateKey?: CryptoKey
  confirmationMode?: 'p256' | 'portal'
}

const CSCAP_PREFIX = 'vb-approve-v1'
const memoryApprovalKeys = new Map<string, StoredApprovalKey>()
const IDB_NAME = 'vb-cscap-keys'
const IDB_STORE = 'keys'

function withQuery(path: string, query?: BusinessListQuery): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const encoded = params.toString()
  return encoded ? `${path}?${encoded}` : path
}

function unwrapList<T>(payload: unknown, keys: readonly string[]): T[] {
  if (Array.isArray(payload)) return payload as T[]
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    for (const key of keys) {
      if (Array.isArray(record[key])) return record[key] as T[]
    }
  }
  return []
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error(t('当前环境不支持 WebCrypto 密钥签名。', 'WebCrypto subtle API is unavailable in this environment.'))
  }
  return subtle
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const subtle = requireSubtle()
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const digest = await subtle.digest('SHA-256', bytes as BufferSource)
  return bytesToHex(new Uint8Array(digest))
}

export async function generateApprovalKeyPair(): Promise<CryptoKeyPair> {
  const subtle = requireSubtle()
  return subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
}

export async function exportPublicKeySpkiPem(publicKey: CryptoKey): Promise<string> {
  const subtle = requireSubtle()
  const spki = await subtle.exportKey('spki', publicKey)
  const b64 = bytesToBase64(new Uint8Array(spki))
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`
}

export async function exportPublicKeySec1Hex(publicKey: CryptoKey): Promise<string> {
  const subtle = requireSubtle()
  const raw = await subtle.exportKey('raw', publicKey)
  return bytesToHex(new Uint8Array(raw))
}

export function buildCscapChallengeMessage(params: {
  instanceId: string
  approvalId: string
  actorId: string
  planDigest: string
  baseStateHash: string
  serverNonce: string
}): string {
  return [
    CSCAP_PREFIX,
    params.instanceId,
    params.approvalId,
    params.actorId,
    params.planDigest,
    params.baseStateHash,
    params.serverNonce,
  ].join('|')
}

export async function signCscapChallenge(
  privateKey: CryptoKey,
  challenge: ApprovalChallengeResponse,
  actorId: string,
): Promise<{ signature: string; challengeMessage: string; challengeDigest: string }> {
  const subtle = requireSubtle()
  const message = challenge.challengeMessage?.trim()
    ? challenge.challengeMessage
    : buildCscapChallengeMessage({
        instanceId: challenge.instanceId,
        approvalId: challenge.approvalId,
        actorId,
        planDigest: challenge.planDigest,
        baseStateHash: challenge.baseStateHash,
        serverNonce: challenge.serverNonce,
      })

  const requiredTokens = [
    CSCAP_PREFIX,
    challenge.instanceId,
    challenge.approvalId,
    challenge.planDigest,
    challenge.baseStateHash,
    challenge.serverNonce,
  ]
  for (const token of requiredTokens) {
    if (token && !message.includes(token)) {
      throw new Error(t('审批挑战报文校验失败，请重新获取审批单。', 'Approval challenge message integrity check failed.'))
    }
  }

  const computedDigest = await sha256Hex(message)
  if (challenge.challengeDigest && challenge.challengeDigest.toLowerCase() !== computedDigest) {
    throw new Error(t('审批挑战摘要与服务端不一致，已拒绝签名。', 'Approval challenge digest mismatch.'))
  }

  const rawSignature = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(message),
  )
  return {
    signature: bytesToBase64(new Uint8Array(rawSignature)),
    challengeMessage: message,
    challengeDigest: computedDigest,
  }
}

function openKeyDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function saveStoredApprovalKey(scopeKey: string, record: StoredApprovalKey): Promise<void> {
  memoryApprovalKeys.set(scopeKey, record)
  const db = await openKeyDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(record, scopeKey)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    } finally {
      db.close()
    }
  })
}

export async function loadStoredApprovalKey(scopeKey: string): Promise<StoredApprovalKey | null> {
  const cached = memoryApprovalKeys.get(scopeKey)
  if (cached) return cached
  const db = await openKeyDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(scopeKey)
      req.onsuccess = () => {
        const found = (req.result as StoredApprovalKey | undefined) ?? null
        if (found) memoryApprovalKeys.set(scopeKey, found)
        resolve(found)
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    } finally {
      db.close()
    }
  })
}

export async function clearStoredApprovalKey(scopeKey: string): Promise<void> {
  memoryApprovalKeys.delete(scopeKey)
  const db = await openKeyDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(scopeKey)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    } finally {
      db.close()
    }
  })
}

export function createBusinessClient(api: Api) {
  return {
    describe() {
      return api<BusinessDescribe>(BUSINESS_ENDPOINTS.describe)
    },

    catalog() {
      return api<BusinessCatalogResponse>(BUSINESS_ENDPOINTS.catalog)
    },

    commandPreview(commandId: BusinessCommandId | string, input: Record<string, unknown> = {}) {
      return api<BusinessCommandPreviewResponse>(
        BUSINESS_ENDPOINTS.commandPreview(commandId),
        jsonPost({ input }),
      )
    },

    commandExecute(
      commandId: BusinessCommandId | string,
      request: Partial<BusinessCommandExecuteRequest> & { input?: Record<string, unknown> } = {},
    ) {
      const body: BusinessCommandExecuteRequest = {
        input: request.input ?? {},
        ...(request.expectedRevision !== undefined ? { expectedRevision: request.expectedRevision } : {}),
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        ...(request.source ? { source: request.source } : { source: 'web_console' }),
      }
      return api<BusinessCommandExecuteResponse>(
        BUSINESS_ENDPOINTS.commandExecute(commandId),
        jsonPost(body),
      )
    },

    async listEmployees(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.employees, query))
      return unwrapList<BusinessEmployee>(raw, ['employees', 'items', 'data'])
    },

    async listMembers(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.members, query))
      return unwrapList<BusinessMember>(raw, ['members', 'items', 'data'])
    },

    async listServices(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.services, query))
      return unwrapList<BusinessService>(raw, ['services', 'items', 'data'])
    },

    async listAppointments(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.appointments, query))
      return unwrapList<BusinessAppointment>(raw, ['appointments', 'items', 'data'])
    },

    async listTasks(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.tasks, query))
      return unwrapList<BusinessTask>(raw, ['tasks', 'items', 'data'])
    },

    async listAudit(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.audit, query))
      return unwrapList<BusinessAuditLogEntry>(raw, ['entries', 'audit', 'items', 'data'])
    },

    async listApprovals(query?: BusinessListQuery) {
      const raw = await api<unknown>(withQuery(BUSINESS_ENDPOINTS.approvals, query))
      return unwrapList<ApprovalIntentView>(raw, ['approvals', 'items', 'data'])
    },

    getApproval(approvalId: string) {
      return api<ApprovalIntentView>(BUSINESS_ENDPOINTS.approvalById(approvalId))
    },

    getApprovalChallenge(approvalId: string) {
      return api<ApprovalChallengeResponse>(BUSINESS_ENDPOINTS.approvalChallenge(approvalId))
    },

    async confirmApproval(approvalId: string, options: ConfirmApprovalOptions) {
      const { challenge, actorId, scopeKey } = options
      let keyId = options.keyId
      let privateKey = options.privateKey
      if (!privateKey && scopeKey) {
        const stored = await loadStoredApprovalKey(scopeKey)
        if (stored) {
          keyId = stored.keyId
          privateKey = stored.keyPair.privateKey
        }
      }

      const body: ConfirmApprovalRequest = {
        serverNonce: challenge.serverNonce,
        planDigest: challenge.planDigest,
        baseStateHash: challenge.baseStateHash,
      }

      if (privateKey && keyId) {
        const signed = await signCscapChallenge(privateKey, challenge, actorId)
        body.signature = signed.signature
        body.keyId = keyId
        body.confirmationMode = options.confirmationMode ?? 'p256'
      } else if (challenge.requiresSignature) {
        throw new Error(
          t(
            '此审批需要本设备的 P-256 审批密钥签名。请先在「设置与模板」注册设备密钥。',
            'This approval requires a P-256 device signature. Register a device approval key in Settings first.',
          ),
        )
      } else {
        body.confirmationMode = options.confirmationMode ?? 'portal'
      }

      return api<ConfirmApprovalResponse>(
        BUSINESS_ENDPOINTS.approvalConfirm(approvalId),
        jsonPost(body),
      )
    },

    cancelApproval(approvalId: string, reason?: string) {
      const body: CancelApprovalRequest = reason ? { reason } : {}
      return api<{ status: string; approvalId: string }>(
        BUSINESS_ENDPOINTS.approvalCancel(approvalId),
        jsonPost(body),
      )
    },

    async listApprovalKeys() {
      const raw = await api<unknown>(BUSINESS_ENDPOINTS.approvalKeys)
      return unwrapList<ApprovalKeyRecord>(raw, ['keys', 'items', 'data'])
    },

    registerApprovalKey(request: RegisterApprovalKeyRequest) {
      return api<ApprovalKeyRecord>(BUSINESS_ENDPOINTS.approvalKeys, jsonPost(request))
    },

    async generateAndRegisterApprovalKey(deviceLabel: string, scopeKey: string) {
      const keyPair = await generateApprovalKeyPair()
      const publicKey = await exportPublicKeySpkiPem(keyPair.publicKey)
      const registered = await api<ApprovalKeyRecord>(
        BUSINESS_ENDPOINTS.approvalKeys,
        jsonPost({ deviceLabel, publicKey }),
      )
      const stored: StoredApprovalKey = {
        keyId: registered.keyId,
        deviceLabel: registered.deviceLabel,
        fingerprintSha256: registered.fingerprintSha256,
        publicKeyPem: registered.publicKeyPem,
        keyPair,
      }
      await saveStoredApprovalKey(scopeKey, stored)
      return { registered, stored }
    },

    async revokeApprovalKey(keyId: string, scopeKey?: string) {
      const res = await api<unknown>(BUSINESS_ENDPOINTS.approvalKeyById(keyId), { method: 'DELETE' })
      if (scopeKey) {
        const stored = await loadStoredApprovalKey(scopeKey)
        if (stored?.keyId === keyId) await clearStoredApprovalKey(scopeKey)
      }
      return res
    },

    async listAgentTokens() {
      const raw = await api<unknown>(BUSINESS_ENDPOINTS.agentTokens)
      return unwrapList<AgentTokenRecord>(raw, ['tokens', 'items', 'data'])
    },

    createAgentToken(request: CreateAgentTokenRequest) {
      return api<CreateAgentTokenResponse>(BUSINESS_ENDPOINTS.agentTokens, jsonPost(request))
    },

    revokeAgentToken(tokenId: string) {
      return api<unknown>(BUSINESS_ENDPOINTS.agentTokenById(tokenId), { method: 'DELETE' })
    },

    listScenarios() {
      return api<ScenarioCatalogResponse>(BUSINESS_ENDPOINTS.scenarios)
    },

    loadScenario(packId: string) {
      return api<ScenarioLoadResponse>(BUSINESS_ENDPOINTS.scenarioLoad(packId), jsonPost({}))
    },

    resetScenario() {
      return api<ScenarioLoadResponse>(BUSINESS_ENDPOINTS.scenarioReset, jsonPost({}))
    },

    listAssistantSessions() {
      return api<AssistantSessionsResponse>(BUSINESS_ENDPOINTS.assistantSessions)
    },

    getMainAssistantSession() {
      return api<AssistantSessionDetailResponse>(
        BUSINESS_ENDPOINTS.assistantSession(MAIN_ASSISTANT_SESSION_ID),
      )
    },

    getAssistantSession(sessionId: string) {
      return api<AssistantSessionDetailResponse>(BUSINESS_ENDPOINTS.assistantSession(sessionId))
    },

    deleteAssistantSession(sessionId: string) {
      return api<unknown>(BUSINESS_ENDPOINTS.assistantSession(sessionId), { method: 'DELETE' })
    },

    cancelAssistantRun(runId: string) {
      return api<unknown>(BUSINESS_ENDPOINTS.assistantCancel, jsonPost({ runId }))
    },

    streamAssistant(
      request: AssistantStreamRequest,
      handlers: AssistantStreamHandlers,
      options?: StreamAssistantOptions,
    ) {
      return streamBusinessAssistant(request, handlers, options)
    },
  }
}

export type BusinessClient = ReturnType<typeof createBusinessClient>
