import type { PlanInput, Preferences } from './types.ts'

const minute = 60_000
const day = minute * 1440
const formats = new Map<string, Intl.DateTimeFormat>()

export function localAt(at: number, zone: string) {
  let format = formats.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    })
    formats.set(zone, format)
  }
  return format.format(at).replace(' ', 'T')
}

const wall = (local: string) => Date.parse(local + ':00Z')
const iso = (time: number) => new Date(time).toISOString().slice(0, 16)

export function instant(local: string, zone: string) {
  const target = wall(local)
  if (!Number.isFinite(target) || iso(target) !== local) throw new RangeError('无效日期')
  const offset = (at: number) => wall(localAt(at, zone)) - at
  const before = offset(target - day * 2)
  const after = offset(target + day * 2)
  // Prefer the first occurrence in a fold. In a gap advance to the first valid minute.
  for (let at = target; at <= target + day; at += minute) {
    if (wall(localAt(at - before, zone)) === at) return at - before
    if (before !== after && wall(localAt(at - after, zone)) === at) return at - after
  }
  throw new RangeError('时区无法解析')
}

export function nextAfter(plan: Pick<PlanInput, 'repeat' | 'start' | 'zone'>, now: number) {
  if (plan.repeat === 'once') return null
  const step = { hourly: 60 * minute, daily: day, weekly: 7 * day }[plan.repeat]
  const anchor = wall(plan.start)
  const elapsed = wall(localAt(now, plan.zone)) - anchor
  let slot = anchor + Math.max(0, Math.floor(elapsed / step)) * step
  let next = instant(iso(slot), plan.zone)
  while (next <= now) {
    slot += step
    next = instant(iso(slot), plan.zone)
  }
  return next
}

export function quietUntil(prefs: Preferences, now: number) {
  if (!prefs.quiet) return now
  const local = localAt(now, prefs.zone)
  const time = local.slice(11)
  const { from, until } = prefs
  const quiet = from < until ? time >= from && time < until : time >= from || time < until
  if (!quiet) return now
  const date = iso(wall(local) + (time >= until ? day : 0)).slice(0, 10)
  return instant(date + 'T' + until, prefs.zone)
}
