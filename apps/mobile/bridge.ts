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

const desktop = typeof window === 'undefined' ? undefined : window.valueBrand
const mobile = registerPlugin<MobileHost>('ValueBrand')
const documents = registerPlugin<{
  saveAttachment(file: { name: string; data: string }): Promise<void>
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

export async function saveAttachment(blob: Blob, name: string): Promise<void> {
  if (isMobile) return documents.saveAttachment({ name, data: await blobBase64(blob) })
  const anchor = document.createElement('a')
  const url = URL.createObjectURL(blob)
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
