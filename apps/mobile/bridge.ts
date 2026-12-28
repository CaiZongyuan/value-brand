import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { CalendarEvent } from '../../packages/contracts/index.ts'

type OpenRoom = (roomId: string) => void
interface DesktopHost {
  defaultServerUrl: string
  readSession(): Promise<string | null>
  saveSession(value: string | null): Promise<void>
  showNotification(roomId: string): Promise<boolean>
  onNotification(openRoom: OpenRoom): () => void
}

declare global {
  interface Window { valueBrand?: DesktopHost }
}

interface MobileHost {
  readSession(): Promise<{ value?: string }>
  saveSession(options: { value: string | null }): Promise<void>
  requestNotifications(): Promise<void>
  showNotification(options: { roomId: string }): Promise<{ shown: boolean }>
  addListener(name: 'notification', listener: () => void): Promise<PluginListenerHandle>
  takeNotification(): Promise<{ roomId?: string }>
}

const desktop = typeof window === 'undefined' ? undefined : window.valueBrand
const mobile = registerPlugin<MobileHost>('ValueBrand')
const documents = registerPlugin<{
  saveAttachment(file: { name: string; data: string }): Promise<void>
}>('ValueBrandDocuments')
const calendar = registerPlugin<{
  writeCalendar(event: Omit<CalendarEvent, 'start' | 'end'> & { start: number; end: number }): Promise<{ receipt: string }>
}>('ValueBrandCalendar')

export const platform = desktop ? 'desktop' : Capacitor.getPlatform() === 'android' ? 'android' : 'web'
const debugAndroid = platform === 'android' && location.protocol === 'http:'
export const defaultServerUrl: string = import.meta.env?.VITE_SERVER_URL || desktop?.defaultServerUrl ||
  (debugAndroid ? 'http://10.0.2.2:4310' : '')

export async function readSession(): Promise<string | null> {
  if (desktop) return desktop.readSession()
  if (platform === 'android') return (await mobile.readSession()).value ?? null
  return null
}

export async function saveSession(value: string | null): Promise<void> {
  if (desktop) return desktop.saveSession(value)
  if (platform === 'android') return mobile.saveSession({ value })
}

export async function saveAttachment(blob: Blob, name: string): Promise<void> {
  if (platform === 'android') {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(new Error('无法读取附件'))
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.readAsDataURL(blob)
    })
    return documents.saveAttachment({ name, data })
  }
  const anchor = document.createElement('a')
  const url = URL.createObjectURL(blob)
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 15_000)
}

export async function writeCalendar(event: CalendarEvent & { expires?: number }): Promise<string> {
  if (platform !== 'android') throw new Error('请在 Android 手机上确认写入日历')
  const start = Date.parse(event.start)
  const end = Date.parse(event.end)
  if (!event.id?.trim() || !event.title?.trim() || !(start < end)) {
    throw new Error('请检查日程编号、标题与起止时间')
  }
  if (event.expires !== undefined && !(event.expires > Date.now())) throw new Error('日程确认已过期')
  const { receipt } = await calendar.writeCalendar({ ...event, start, end })
  return receipt
}

export async function showNotification(roomId: string): Promise<boolean> {
  if (!roomId) return false
  try {
    if (desktop) return await desktop.showNotification(roomId)
    if (platform === 'android') return (await mobile.showNotification({ roomId })).shown
  } catch {
    return false
  }
  return false
}

export function onNotification(openRoom: OpenRoom): () => void {
  if (desktop) return desktop.onNotification(openRoom)
  if (platform !== 'android') return () => {}
  let active = true
  let subscription: PluginListenerHandle | undefined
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
  }).catch(() => {})
  return () => {
    active = false
    void subscription?.remove()
  }
}
