import { z } from 'zod'
import type { DeviceInfo } from '../../contracts/device.ts'

export const path = '/api/light-apps/watches'
export const devicePath = path + '/device'
export const capability = 'public-json-v1'
export const minute = 60_000
export const lifetime = 30 * 1440 * minute
export const historySize = 8

const publicParameters = /^(id|sku|product_?id|hotel_?id|room_?id|currency|date|check_?in|check_?out|guests|adults|children|rooms|lang|locale)$/i
const privatePart = /(?:^|[./_-])(?:api[_-]?key|auth|secret|password|token|signature|cookie|session|bearer|sk|ghp)(?:$|[./_-])/i

export function publicSource(input: string) {
  try {
    if (!/^https:\/\/[a-z0-9.-]+(?:[/?]|$)/i.test(input) || /[\\#\s\p{C}]/u.test(input)) return false
    if (/\/\.{1,2}(?:\/|\?|$)/.test(decodeURIComponent(input))) return false
    const url = new URL(input)
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(url.hostname)
      || /\.(localhost|local|lan|internal|home|arpa|onion|invalid|test|localdomain|nip\.io|sslip\.io)$/.test(url.hostname)) return false
    const pathname = decodeURIComponent(url.pathname)
    if (!/^\/[\p{L}\p{N}./_-]*$/u.test(pathname) || privatePart.test(pathname) || /[A-Za-z0-9_-]{48}/.test(pathname)) return false
    for (const [key, value] of url.searchParams) {
      if (!publicParameters.test(key) || !/^[\p{L}\p{N}._-]{1,40}$/u.test(value) || privatePart.test(value)) return false
    }
    return url.href.length <= 1024
  } catch {
    return false
  }
}

export function amount(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return
  if (!/^(0|[1-9]\d{0,8})(\.\d{1,2})?$/.test(String(value)) || Number(value) <= 0) return
  return Number(value)
}

const currencies = new Set(Intl.supportedValuesOf('currency'))
const fieldPath = /^([A-Za-z_][A-Za-z0-9_-]*)(\.[A-Za-z_][A-Za-z0-9_-]*){0,5}$/
export const configuration = z.strictObject({
  url: z.string().max(1024).refine(publicSource),
  field: z.string().max(96).refine(value => !value || (fieldPath.test(value) && !privatePart.test(value)
    && !value.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part)))),
  currency: z.string().refine(code => currencies.has(code)),
  target: z.number().refine(value => amount(value) !== undefined),
  intervalMinutes: z.int().min(15).max(1440),
  deadline: z.int().positive(),
  zone: z.string().min(1).max(64).refine(zone => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone })
      return true
    } catch {
      return false
    }
  }),
  locale: z.enum(['zh-CN', 'en']),
})

const requestId = z.union([z.uuid(), z.string().regex(/^\d{1,10}(-\d{1,10}){3}$/)])
const device = z.strictObject({ deviceId: z.uuid(), grant: z.uuid() })
export const creation = configuration.extend({ requestId, authorize: z.literal('private-main'), device })
const operation = z.strictObject({ requestId, version: z.int().positive() })
export const command = z.discriminatedUnion('action', [
  operation.extend({ action: z.enum(['check', 'pause', 'resume', 'cancel', 'revoke']) }),
  operation.extend({ action: z.literal('bind'), device }),
])
export const client = z.strictObject({ deviceId: z.uuid(), capability: z.literal(capability) })
export const lease = z.strictObject({
  deviceId: z.uuid(), id: z.uuid(), runId: z.uuid(), token: z.uuid(), version: z.int().positive(),
})
export const source = configuration.pick({ url: true, field: true, currency: true })
export const receipt = lease.extend({ result: z.union([
  z.strictObject({ price: z.number().refine(value => amount(value) !== undefined) }),
  z.strictObject({ error: z.enum(['quote', 'network', 'timeout', 'blocked', 'size']) }),
  z.strictObject({ error: z.literal('http'), status: z.int().min(100).max(599) }),
]) })
export type Selection = z.infer<typeof device>
export type Destination = Pick<DeviceInfo, 'id' | 'name' | 'platform'>
export type WatchDevice = Destination & { grant: string; local: boolean; online: boolean }
export type Lease = z.infer<typeof lease>
export type Receipt = z.infer<typeof receipt>
export type Source = z.infer<typeof source>
export type Configuration = z.infer<typeof configuration>
export type Command = z.infer<typeof command>
export type Result = Receipt['result']
export type Check = Result & { at: number; device?: string }
export type Watch = Configuration & {
  id: string
  state: 'active' | 'paused' | 'cancelled' | 'expired' | 'matched'
  version: number
  next: number | null
  hit: number | null
  reason: 'permission' | 'delivery' | 'limit' | 'device' | null
  device?: Destination
  progress?: 'waiting' | 'checking'
  notifiedAt?: number
  history: Check[]
  checks: number
}
