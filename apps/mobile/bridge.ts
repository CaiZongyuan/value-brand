import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { CalendarEvent } from '../../packages/contracts/index.ts'
import { getLocale, t } from '../../packages/ui/i18n'
import { clientProduct } from '../../products/client'
import { registerPush, type PushOptions } from './push'

type OpenRoom = (roomId: string) => void
interface DesktopApprovalHost {
  getPublicKey(): Promise<{
    keyId: string
    publicKeyPem: string
    fingerprintSha256: string
    algorithm: string
    deviceLabel: string
  }>
  confirmIsolated(request: CscapApprovalRequest): Promise<CscapApprovalResult>
}

interface DesktopSpeechHost {
  status(): Promise<OnDeviceSpeechStatus>
  synthesizeLocal(request: OnDeviceSpeechRequest): Promise<OnDeviceSpeechResult>
}

interface DesktopHost {
  defaultServerUrl: string
  platform?: string
  setDarkIcon?(dark: boolean): void
  updateAppearance?(options: { dark: boolean; background: string }): void
  readSession(): Promise<string | null>
  saveSession(value: string | null): Promise<void>
  delegateSql?(request: DelegateHeavySqlRequest): Promise<DelegatedSqlReceipt>
  showNotification(roomId: string, locale: string): Promise<boolean>
  onNotification(openRoom: OpenRoom): () => void
}

declare global {
  interface Window {
    valueBrand?: DesktopHost
    fiolyApproval?: DesktopApprovalHost
    fiolySpeech?: DesktopSpeechHost
  }
}

export interface CscapApprovalRequest {
  instanceId: string
  approvalId: string
  actorId: string
  commandId: string
  riskTier: 'R2' | 'R3' | string
  planDigest: string
  baseStateHash: string
  serverNonce: string
  expiresAt: number
  spokenSummary: string
  canonicalPlan?: Record<string, unknown>
  preview?: Record<string, unknown>
  diffLines?: string[]
}

export interface CscapApprovalResult {
  approved: boolean
  reason?: string
  fallbackRequired?: boolean
  transport?: 'desktop-isolated' | 'mobile-native' | 'web-portal-fallback'
  keyId?: string
  publicKeyPem?: string
  fingerprintSha256?: string
  signatureBase64?: string
  signatureRawBase64?: string
  challengeDigest?: string
  signedAt?: number
}

export interface DelegateHeavySqlRequest {
  datasetId: string
  sql: string
  targetDeviceId?: string
  requestId?: string
  maxRows?: number
  timeoutMs?: number
  signal?: AbortSignal
  /** Optional authenticated device relay dispatcher when Mobile delegates to a remote online Desktop. */
  dispatch?: (payload: {
    capability: 'analytics.delegate_sql'
    targetDeviceId?: string
    datasetId: string
    sql: string
    maxRows: number
    timeoutMs: number
    requestId: string
  }, signal: AbortSignal) => Promise<DelegatedSqlReceipt>
}

export interface DelegatedSqlReceipt {
  capability: 'analytics.delegate_sql'
  receiptId: string
  requestId: string
  datasetId: string
  status: 'completed'
  sql: string
  columns: Array<{ name: string; type: string }>
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated: boolean
  elapsedMs: number
  resultDigest: string
  executedAt: number
}

export interface OnDeviceSpeechStatus {
  ready: boolean
  engine: 'neutts-local' | 'os-speech-fallback' | 'avspeech-fallback' | 'unavailable'
  reason: string
  remoteCallsAllowed: false
  sampleRate?: number
  modelDir?: string | null
  missingFiles?: string[]
  invalidFiles?: Array<{ file: string; expected?: string; actual?: string }>
}

export interface OnDeviceSpeechRequest {
  text: string
  speaker?: string
  language?: 'zh' | 'en'
  format?: 'wav' | 'pcm_s16le'
  signal?: AbortSignal
}

export interface OnDeviceSpeechResult {
  ok: boolean
  engine: 'neutts-local' | 'os-speech-fallback' | 'avspeech-fallback' | 'web-speech-fallback' | 'unavailable'
  remoteCallsAllowed: false
  reason?: string
  fallbackText?: string
  sampleRate?: number
  channels?: number
  format?: string
  mime?: string
  byteLength?: number
  audioBase64?: string
}

interface MobileHost {
  readSession(): Promise<{ value?: string }>
  saveSession(options: { value: string | null }): Promise<void>
  requestNotifications(): Promise<void>
  showNotification(options: { roomId: string; locale: string }): Promise<{ shown: boolean }>
  updateAppearance(options: { dark: boolean; background: string; bottom?: string }): Promise<void>
  addListener(name: 'notification', listener: () => void): Promise<PluginListenerHandle>
  takeNotification(): Promise<{ roomId?: string }>
}

export interface StreamingAttachmentRequest {
  url: string
  headers?: HeadersInit
  filename: string
  mime?: string
  signal?: AbortSignal
}

export interface SaveAttachmentRemoteSource {
  url: string
  headers?: HeadersInit
  mime?: string
  signal?: AbortSignal
}

const desktop = typeof window === 'undefined' ? undefined : window.valueBrand
const mobile = registerPlugin<MobileHost>('ValueBrand')
const documents = registerPlugin<{
  saveAttachment(file: { name: string; data: string }): Promise<void>
  saveAttachmentFromUrl?(file: {
    url: string
    headers?: Record<string, string>
    filename: string
    mime?: string
  }): Promise<void>
}>('ValueBrandDocuments')
const calendar = registerPlugin<{
  writeCalendar(event: Omit<CalendarEvent, 'start' | 'end'> & { start: number; end: number; expires?: number }): Promise<{ receipt: string }>
}>('ValueBrandCalendar')
const approvalPlugin = registerPlugin<{
  confirmCscap?(request: CscapApprovalRequest): Promise<CscapApprovalResult>
}>('ValueBrandApproval')
const businessPlugin = registerPlugin<{
  delegateHeavySql?(request: {
    targetDeviceId?: string
    datasetId: string
    sql: string
    maxRows: number
    timeoutMs: number
    requestId: string
  }): Promise<DelegatedSqlReceipt>
}>('ValueBrandBusiness')
const speechPlugin = registerPlugin<{
  synthesizeLocal?(request: { text: string; speaker: string; language: string; format: string }): Promise<OnDeviceSpeechResult>
}>('ValueBrandSpeech')

const device = Capacitor.getPlatform()
export const platform = desktop ? 'desktop' : device === 'android' || device === 'ios' ? device : 'web'
const isMobile = platform === 'android' || platform === 'ios'
export const defaultServerUrl: string = import.meta.env?.VITE_SERVER_URL || desktop?.defaultServerUrl ||
  (platform === 'web' ? '' : clientProduct.defaultServerUrl)

export function updateAppearance(dark: boolean, background: string, bottom?: string) {
  if (desktop) desktop.updateAppearance?.({ dark, background })
  if (isMobile) void mobile.updateAppearance({ dark, background, bottom }).catch(() => {})
}

export async function readSession(): Promise<string | null> {
  if (desktop) return desktop.readSession()
  if (isMobile) return (await mobile.readSession()).value ?? null
  return null
}

export async function saveSession(value: string | null): Promise<void> {
  if (desktop) return desktop.saveSession(value)
  if (isMobile) return mobile.saveSession({ value })
}

export function blobBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(t('无法读取附件', 'Couldn’t read the attachment.')))
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(blob)
  })
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> | undefined {
  if (!headers) return undefined
  const entries = headers instanceof Headers
    ? Array.from(headers.entries())
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers)
  const result: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key && value !== undefined && value !== null) result[key] = String(value)
  }
  return Object.keys(result).length ? result : undefined
}

/**
 * Stream an authorized attachment URL directly to native storage on Android (SAF 64 KiB IO stream)
 * and iOS (`URLSession.shared.downloadTask` -> `UIDocumentPickerViewController`), avoiding full-RAM
 * JS `Blob` and Base64 bridge copies. Falls back cleanly on Web/Desktop or older native shells.
 */
export async function saveAttachmentFromUrl(source: StreamingAttachmentRequest): Promise<void> {
  source.signal?.throwIfAborted()
  const headers = normalizeHeaders(source.headers)
  if (isMobile && typeof documents.saveAttachmentFromUrl === 'function') {
    return documents.saveAttachmentFromUrl({
      url: source.url,
      ...(headers ? { headers } : {}),
      filename: source.filename,
      ...(source.mime ? { mime: source.mime } : {}),
    })
  }
  const response = await fetch(source.url, {
    method: 'GET',
    headers,
    signal: source.signal,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
  })
  if (!response.ok) throw new Error(t('附件下载失败，请稍后重试', 'Couldn’t download the attachment.'))
  const blob = await response.blob()
  source.signal?.throwIfAborted()
  return saveAttachment(blob, source.filename)
}

export async function saveAttachment(
  blobOrSource: Blob | SaveAttachmentRemoteSource,
  name: string,
  remote?: SaveAttachmentRemoteSource,
): Promise<void> {
  const streamingSource = blobOrSource instanceof Blob ? remote : blobOrSource
  if (isMobile && streamingSource?.url && typeof documents.saveAttachmentFromUrl === 'function') {
    return saveAttachmentFromUrl({
      url: streamingSource.url,
      headers: streamingSource.headers,
      filename: name,
      mime: streamingSource.mime ?? (blobOrSource instanceof Blob ? blobOrSource.type || undefined : undefined),
      signal: streamingSource.signal,
    })
  }
  if (!(blobOrSource instanceof Blob)) {
    return saveAttachmentFromUrl({
      url: blobOrSource.url,
      headers: blobOrSource.headers,
      filename: name,
      mime: blobOrSource.mime,
      signal: blobOrSource.signal,
    })
  }
  if (isMobile) return documents.saveAttachment({ name, data: await blobBase64(blobOrSource) })
  const anchor = document.createElement('a')
  const url = URL.createObjectURL(blobOrSource)
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 15_000)
}

export async function writeCalendar(event: CalendarEvent & { expires?: number; claimExpires?: number }): Promise<string> {
  if (!isMobile) throw new Error(t('请在手机上确认写入日历', 'Confirm this calendar event on your phone.'))
  const start = Date.parse(event.start)
  const end = Date.parse(event.end)
  if (!event.id?.trim() || !event.title?.trim() || !(start < end)) {
    throw new Error(t('请检查日程编号、标题与起止时间', 'Check the event ID, title, start and end times.'))
  }
  const { claimExpires, ...appointment } = event
  const expires = claimExpires === undefined ? event.expires : Math.min(event.expires ?? claimExpires, claimExpires)
  if (expires !== undefined && !(expires > Date.now())) throw new Error(t('日程确认已过期', 'Calendar approval expired.'))
  const { receipt } = await calendar.writeCalendar({ ...appointment, start, end, expires })
  return receipt
}

export async function showNotification(roomId: string): Promise<boolean> {
  if (!roomId) return false
  try {
    if (desktop) return await desktop.showNotification(roomId, getLocale())
    if (isMobile) return (await mobile.showNotification({ roomId, locale: getLocale() })).shown
  } catch {
    return false
  }
  return false
}

export function onNotification(openRoom: OpenRoom, options?: PushOptions, registered?: (enabled: boolean) => void): () => void {
  if (desktop) return desktop.onNotification(openRoom)
  const system = platform
  if (system !== 'android' && system !== 'ios') return () => {}
  let active = true
  let subscription: PluginListenerHandle | undefined
  let stopPush: (() => void) | undefined
  async function receive() {
    if (!active) return
    const { roomId } = await mobile.takeNotification()
    if (active && roomId) openRoom(roomId)
  }
  void mobile.addListener('notification', () => { void receive().catch(() => {}) }).then(async handle => {
    if (!active) return handle.remove()
    subscription = handle
    await receive()
    if (active) await mobile.requestNotifications()
    if (active && options && registered) stopPush = registerPush(system, options, registered)
  }).catch(() => {})
  return () => {
    active = false
    stopPush?.()
    void subscription?.remove()
  }
}

const MAX_DELEGATED_SQL_ROWS = 200
const MAX_DELEGATED_SQL_TIMEOUT_MS = 30_000
const SAFE_DATASET_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/
const FORBIDDEN_DELEGATED_SQL_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|COPY|EXPORT|LOAD|INSTALL|SET|auth_user|auth_session|approval_intents|read_csv|read_parquet|read_json)\b/i

function pluginAvailable(name: string): boolean {
  try {
    return typeof Capacitor.isPluginAvailable === 'function' ? Capacitor.isPluginAvailable(name) : false
  } catch {
    return false
  }
}

function validateCscapRequest(request: CscapApprovalRequest): void {
  const required: Array<keyof CscapApprovalRequest> = [
    'instanceId', 'approvalId', 'actorId', 'commandId', 'riskTier', 'planDigest', 'baseStateHash', 'serverNonce',
  ]
  for (const field of required) {
    const val = request[field]
    if (typeof val !== 'string' || !val.trim() || val.includes('|') || val.includes('\0')) {
      throw new Error(t(`审批参数无效：${String(field)}`, `Invalid CSCAP approval field: ${String(field)}`))
    }
  }
  if (!Number.isFinite(request.expiresAt) || request.expiresAt <= Date.now()) {
    throw new Error(t('审批单已过期，请重新预览后再确认', 'Approval challenge expired; preview again before confirming.'))
  }
}

/**
 * Triggers hardware-isolated CSCAP confirmation & ECDSA P-256 signing:
 * - Desktop: `main.cjs` isolated modal `BrowserWindow` + `safeStorage` P-256 key (`window.fiolyApproval`).
 * - Mobile (Android/iOS): native Compose/SwiftUI sheet + AndroidKeyStore/Secure Enclave (`ValueBrandApproval`).
 * - Web / legacy shell: never auto-approves; returns `{ approved: false, fallbackRequired: true }` so the caller
 *   can fall back to the isolated Web Portal / Passkey flow.
 */
export async function confirmCscapNative(request: CscapApprovalRequest): Promise<CscapApprovalResult> {
  validateCscapRequest(request)
  const desktopApproval = typeof window === 'undefined' ? undefined : window.fiolyApproval
  if (desktopApproval && typeof desktopApproval.confirmIsolated === 'function') {
    const result = await desktopApproval.confirmIsolated(request)
    return { ...result, transport: 'desktop-isolated' }
  }
  if (isMobile && pluginAvailable('ValueBrandApproval') && typeof approvalPlugin?.confirmCscap === 'function') {
    const result = await approvalPlugin.confirmCscap(request)
    return { ...result, transport: 'mobile-native' }
  }
  return {
    approved: false,
    fallbackRequired: true,
    reason: 'native_approval_unavailable',
    transport: 'web-portal-fallback',
  }
}

/**
 * Explicitly delegates a bounded heavy read-only SQL query (`SELECT`/`WITH`, `<= 200` rows, `<= 30s` timeout)
 * over an authorized `datasetId` from Mobile to an online Desktop via `analytics.delegate_sql`.
 */
export async function delegateHeavySqlToDesktop(request: DelegateHeavySqlRequest): Promise<DelegatedSqlReceipt> {
  request.signal?.throwIfAborted()
  const datasetId = request.datasetId?.trim() ?? ''
  if (!SAFE_DATASET_ID_RE.test(datasetId)) {
    throw new Error(t('分析数据集编号无效', 'Invalid analytics datasetId.'))
  }
  const rawSql = (request.sql ?? '').trim()
  const sql = rawSql.endsWith(';') ? rawSql.slice(0, -1).trim() : rawSql
  if (!sql || sql.includes(';') || !/^(SELECT|WITH)\b/i.test(sql) || FORBIDDEN_DELEGATED_SQL_RE.test(sql)) {
    throw new Error(t('委派查询仅允许单条只读 SELECT/WITH 语句', 'Delegated SQL must be a single read-only SELECT/WITH statement.'))
  }
  const maxRows = Math.max(1, Math.min(MAX_DELEGATED_SQL_ROWS, Math.trunc(request.maxRows ?? MAX_DELEGATED_SQL_ROWS)))
  const timeoutMs = Math.max(1000, Math.min(MAX_DELEGATED_SQL_TIMEOUT_MS, Math.trunc(request.timeoutMs ?? MAX_DELEGATED_SQL_TIMEOUT_MS)))
  const requestId = request.requestId?.trim() || `dsql_${crypto.randomUUID()}`

  const desktopHost = typeof window === 'undefined' ? undefined : window.valueBrand
  if (desktopHost && typeof desktopHost.delegateSql === 'function') {
    const receipt = await desktopHost.delegateSql({ datasetId, sql, maxRows, timeoutMs, requestId, targetDeviceId: request.targetDeviceId })
    return {
      ...receipt,
      rows: receipt.rows.slice(0, maxRows),
      rowCount: Math.min(receipt.rowCount, maxRows),
    }
  }

  if (isMobile && pluginAvailable('ValueBrandBusiness') && typeof businessPlugin?.delegateHeavySql === 'function') {
    const receipt = await businessPlugin.delegateHeavySql({
      targetDeviceId: request.targetDeviceId,
      datasetId,
      sql,
      maxRows,
      timeoutMs,
      requestId,
    })
    return {
      ...receipt,
      rows: receipt.rows.slice(0, maxRows),
      rowCount: Math.min(receipt.rowCount, maxRows),
    }
  }

  if (typeof request.dispatch === 'function') {
    const controller = new AbortController()
    const onAbort = () => controller.abort(request.signal?.reason)
    request.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error(t('桌面端委派 SQL 超时', 'Delegated Desktop SQL timed out.'))), timeoutMs)
    try {
      const receipt = await request.dispatch({
        capability: 'analytics.delegate_sql',
        targetDeviceId: request.targetDeviceId,
        datasetId,
        sql,
        maxRows,
        timeoutMs,
        requestId,
      }, controller.signal)
      return {
        ...receipt,
        rows: receipt.rows.slice(0, maxRows),
        rowCount: Math.min(receipt.rowCount, maxRows),
      }
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
    }
  }

  throw new Error(t('当前设备未连接在线桌面端，无法委派重型 SQL 查询', 'No online Desktop target available for heavy SQL delegation.'))
}

/**
 * 100% on-device speech synthesis across Desktop (`neutts-local.cjs`), Mobile (`SpeechEngine.kt` / `NeuTtsEngine.swift`),
 * and Web (`speechSynthesis` fallback). Never calls any remote or cloud TTS API.
 */
export async function synthesizeOnDevice(request: OnDeviceSpeechRequest): Promise<OnDeviceSpeechResult> {
  request.signal?.throwIfAborted()
  const text = (request.text ?? '').trim()
  if (!text || text.length > 2000) {
    throw new Error(t('朗读文本不能为空且需在 2000 字以内', 'Speech text must be between 1 and 2000 characters.'))
  }
  const speaker = request.speaker?.trim() || 'katy'
  const language = request.language === 'en' ? 'en' : 'zh'
  const format = request.format === 'pcm_s16le' ? 'pcm_s16le' : 'wav'

  const desktopSpeech = typeof window === 'undefined' ? undefined : window.fiolySpeech
  if (desktopSpeech && typeof desktopSpeech.synthesizeLocal === 'function') {
    const res = await desktopSpeech.synthesizeLocal({ text, speaker, language, format })
    return { ...res, remoteCallsAllowed: false }
  }

  if (isMobile && pluginAvailable('ValueBrandSpeech') && typeof speechPlugin?.synthesizeLocal === 'function') {
    const res = await speechPlugin.synthesizeLocal({ text, speaker, language, format })
    return { ...res, remoteCallsAllowed: false }
  }

  if (typeof window !== 'undefined' && typeof window.speechSynthesis?.speak === 'function' && typeof SpeechSynthesisUtterance !== 'undefined') {
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = language === 'en' ? 'en-US' : 'zh-CN'
    window.speechSynthesis.speak(utterance)
    return {
      ok: true,
      engine: 'web-speech-fallback',
      remoteCallsAllowed: false,
      fallbackText: text,
    }
  }

  return {
    ok: false,
    engine: 'unavailable',
    reason: 'on_device_speech_unavailable',
    remoteCallsAllowed: false,
    fallbackText: text,
  }
}
