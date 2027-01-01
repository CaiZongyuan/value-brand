import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { CalendarEvent } from '../../packages/contracts/index.ts'
import { getLocale, t } from '../../packages/ui/i18n'
import { clientProduct } from '../../products/client'
import { registerPush, type PushOptions } from './push'

type OpenRoom = (roomId: string) => void
interface DesktopHost {
  defaultServerUrl: string
  platform?: string
  setDarkIcon?(dark: boolean): void
  updateAppearance?(options: { dark: boolean; background: string }): void
  readSession(): Promise<string | null>
  saveSession(value: string | null): Promise<void>
  showNotification(roomId: string, locale: string): Promise<boolean>
  onNotification(openRoom: OpenRoom): () => void
}

declare global {
  interface Window { valueBrand?: DesktopHost }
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
