import { Capacitor, registerPlugin } from '@capacitor/core'
import { t } from '../../packages/ui/i18n'
import { platform, readSession } from './bridge'
import { healthStatus, readHealthToday, requestHealthAccess, type HealthSummary } from './health'

type Interval = { start: number; end: number }
interface CalendarReader {
  readBusy(options: { date: string }): Promise<{ busy: Interval[] }>
}

// The host bridge registers this same plugin for confirmed writes at startup.
const { Plugins } = Capacitor as typeof Capacitor & { Plugins?: { ValueBrandCalendar?: CalendarReader } }
const calendar = Plugins?.ValueBrandCalendar ?? registerPlugin<CalendarReader>('ValueBrandCalendar')

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

function localDate(date: Date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return year + '-' + month + '-' + String(date.getDate()).padStart(2, '0')
}

async function deviceRead<T>(read: (check: () => Promise<void>) => Promise<T>): Promise<T> {
  if ((platform !== 'android' && platform !== 'ios') || typeof document === 'undefined') {
    throw failure('UNAVAILABLE', t('请在手机上读取', 'Open this on your phone.'))
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const today = localDate(new Date())
  let hidden = document.hidden
  function onVisibility() { hidden ||= document.hidden }
  function checkForeground() {
    if (hidden || document.hidden || zone !== Intl.DateTimeFormat().resolvedOptions().timeZone || today !== localDate(new Date())) {
      throw failure('READ_INTERRUPTED', t('读取已中断，请重新确认', 'Read interrupted. Please confirm again.'))
    }
  }

  document.addEventListener('visibilitychange', onVisibility)
  try {
    checkForeground()
    const session = await readSession()
    checkForeground()
    if (!session) throw failure('SESSION_CHANGED', t('请先登录', 'Sign in first.'))
    async function check() {
      checkForeground()
      if (await readSession() !== session) {
        throw failure('SESSION_CHANGED', t('登录状态已改变，请重新确认', 'Your session changed. Please confirm again.'))
      }
      checkForeground()
    }
    const result = await read(check)
    await check()
    return result
  } finally {
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

export async function readBusy(date = localDate(new Date())): Promise<{ start: string; end: string }[]> {
  if (typeof date !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) || date.startsWith('0000') ||
      localDate(new Date(date + 'T00:00:00')) !== date) {
    throw failure('INVALID_DATE', t('请按 YYYY-MM-DD 填写有效的本地日期', 'Enter a valid local date in YYYY-MM-DD format.'))
  }
  if (!Capacitor.isPluginAvailable('ValueBrandCalendar')) {
    throw failure('UNAVAILABLE', t('此设备无法读取日历', 'Calendar access is unavailable on this device.'))
  }
  return deviceRead(async () => {
    const { busy } = await calendar.readBusy({ date })
    const merged: Interval[] = []
    for (const { start, end } of busy.sort((a, b) => a.start - b.start)) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end ||
          localDate(new Date(start)) !== date || localDate(new Date(end - 1)) !== date) {
        throw failure('READ_INTERRUPTED', t('无法核实日历时间，请重试', 'Could not verify the calendar times. Try again.'))
      }
      const last = merged.at(-1)
      if (last && start <= last.end) last.end = Math.max(last.end, end)
      else merged.push({ start, end })
    }
    return merged.map(({ start, end }) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }))
  })
}

export async function readToday(): Promise<HealthSummary> {
  return deviceRead(async check => {
    let { available, granted } = await healthStatus()
    if (!available) throw failure('UNAVAILABLE', t('此设备无法读取健康数据', 'Health data is unavailable on this device.'))
    await check()
    if (!granted) {
      granted = (await requestHealthAccess()).granted
      await check()
    }
    // HealthKit deliberately makes denied read access indistinguishable from no samples.
    if (!granted && platform === 'android') {
      throw failure('PERMISSION_DENIED', t('未获得健康数据读取权限', 'Health access was denied.'))
    }
    const summary: HealthSummary = {}
    if (granted) {
      const data = await readHealthToday()
      for (const field of ['steps', 'distanceMeters', 'sleepMinutes'] as const) {
        const value = data[field]
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) summary[field] = value
      }
    }
    if (!Object.keys(summary).length) {
      throw failure('NO_DATA', t('今天暂无可见的健康记录，请检查数据与读取权限', 'No visible records today. Check your data and read permissions.'))
    }
    return summary
  })
}
