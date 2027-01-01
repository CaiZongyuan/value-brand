import type { Api, SyncPage, User } from '../contracts/index.ts'
import type { NativeSyncPlugin } from '../contracts/native-sync.ts'
import { t } from '../ui/i18n.ts'
import { localizeError } from '../ui/errors.ts'
import { followEvents } from './events.ts'

export type ServerInfo = {
  id: string
  name: string
  version: number
  community: boolean
  development: boolean
  realtime: string | null
  model: string | null
  capabilities?: {
    realtimeSse?: boolean
    neuTts?: boolean; localOnly?: boolean; membership?: boolean; listShares?: boolean; messageReceipt?: boolean
    mobilePush?: ('android' | 'ios')[]
    lightSpaces?: boolean; widgetModel?: boolean; widgetPlugins?: boolean; lightWatches?: boolean
    appProjects?: boolean; projectFunctions?: boolean; projectSync?: boolean; widgetSync?: boolean; inlineApps?: boolean
    deviceTools?: boolean; communityAppointments?: boolean
  }
}
export type Session = { server: string; serverId: string; user: User; token: string }
export type Connection = 'online' | 'connecting' | 'offline' | 'sync'

const ipv4 = /^\d+\.\d+\.\d+\.\d+$/
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '10.0.2.2'])

function isDirectIp(url: URL) {
  return url.protocol === 'https:' && (ipv4.test(url.hostname) || url.hostname.startsWith('['))
}

export function serverAddress(raw: string) {
  let value = raw.trim()
  if (/^[a-f\d:.]+$/i.test(value) && value.indexOf(':') !== value.lastIndexOf(':')) value = '[' + value + ']'
  const parts = /^(https?:\/\/)?(\[[a-f\d:.]+\]|[^:/\\\s%?#@]+)(?::(\d{1,5}))?\/?$/i.exec(value)
  if (!parts) return
  const [, scheme, host, port] = parts
  if (port && Number(port) === 0) return
  let url: URL
  try {
    url = new URL(scheme ? value : 'https://' + value)
  } catch {
    return
  }
  const direct = isDirectIp(url)
  if (!scheme && !direct) return
  // URL accepts octal and abbreviated IPv4 literals that can point to a different host.
  if (ipv4.test(url.hostname) && host !== url.hostname) return
  if (url.protocol === 'http:' && !localHosts.has(url.hostname)) return
  return { origin: url.origin, direct }
}

export function serverUrl(raw: string) {
  const address = serverAddress(raw)
  if (!address) throw new Error(t('请填写 HTTPS 站点地址或 IP，可附端口', 'Enter an HTTPS origin or IP address, optionally with a port.'))
  return address.origin
}

export function realtimeUrl(server: string, info: Pick<ServerInfo, 'development' | 'realtime'>) {
  const base = new URL(server)
  const path = '/connection/websocket'
  if (isDirectIp(base)) return 'wss://' + base.host + path
  const url = new URL(info.realtime || path, base)
  if (info.development && !info.realtime && ['4310', '5173'].includes(url.port)) url.port = '8000'
  url.protocol = base.protocol === 'https:' || ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:'
  return url.href
}

export class HttpError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}
export function createClient(server: string, token?: string, onExpire?: () => void, expectedUser?: string) {
  const request = async (path: string, init: RequestInit = {}) => {
    if (!path.startsWith('/api/')) throw new Error(t('无效的服务请求', 'Invalid request.'))
    const headers = new Headers(init.headers)
    if (expectedUser) headers.set('X-Expected-User', expectedUser)
    if (token) headers.set('Authorization', 'Bearer ' + token)
    const signal = init.signal ?? AbortSignal.timeout(30000)
    let response: Response
    try {
      response = await fetch(server + path, {
        ...init,
        headers,
        signal,
        credentials: 'same-origin',
        redirect: 'error',
      })
    } catch (error) {
      if (init.signal?.aborted) throw error
      throw new HttpError(localizeError('暂时无法连接服务，请检查网络后重试'), 0)
    }
    if (!response.ok) {
      if (response.status === 401 && !init.signal?.aborted) onExpire?.()
      const body = await response.json().catch(() => null)
      const message = body?.error?.message || body?.error || body?.message
      const description = typeof message === 'string' ? message : '操作未完成，请重试'
      throw new HttpError(localizeError(description), response.status)
    }
    return response
  }
  const api: Api = async <T>(path: string, init?: RequestInit) => {
    const response = await request(path, init)
    if (response.status === 204 || init?.method === 'HEAD') return null as T
    return (await response.json()) as T
  }
  return { api, request }
}

export function follow(
  api: Api,
  session: Session,
  info: ServerInfo,
  onChange: (kinds: Set<string>, keys?: Map<string, Set<string>>) => void,
  onStatus: (status: Connection) => void,
  backgroundNotifications = false,
  native?: { host: NativeSyncPlugin; expire(): void },
) {
  const cursorKey = ['vb.sync', session.server, info.id, session.user.id].join(':')
  const lifetime = new AbortController()
  const owner = { server: session.server, serverId: info.id, userId: session.user.id }
  let generation: string | undefined
  const saved = native ? 0 : Number(localStorage.getItem(cursorKey))
  let cursor = Number.isSafeInteger(saved) && saved > 0 ? saved : 0
  let connected = false
  let offline = navigator.onLine === false
  let busy = false
  let required = false
  let hinted = 0
  let failures = 0
  let pending: ReturnType<typeof setTimeout> | undefined
  let check: ReturnType<typeof setTimeout> | undefined
  function requestOptions() {
    return { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]) }
  }
  function active() {
    return !lifetime.signal.aborted && !offline && (!document.hidden || backgroundNotifications)
  }
  async function readPage(after: number) {
    if (!native || !generation) return api<SyncPage>('/api/sync?after=' + after + '&compact=1', requestOptions())
    const result = await native.host.syncPage({ ...owner, generation, after })
    if (result.status === 200) return result.page
    if (result.status === 401 && !lifetime.signal.aborted) native.expire()
    throw new HttpError('无法同步', result.status)
  }
  async function checkpoint(next: number) {
    if (native && generation) {
      const result = await native.host.commitSync({ ...owner, generation, expected: cursor, cursor: next })
      if (!result.committed) {
        generation = undefined
        return false
      }
    } else if (next === 0) localStorage.removeItem(cursorKey)
    else localStorage.setItem(cursorKey, String(next))
    cursor = next
    return true
  }
  function schedule(seq?: number) {
    if (!active()) return
    if (seq === undefined) required = true
    else {
      if (seq <= cursor) return
      hinted = Math.max(hinted, seq)
    }
    if (busy || pending || (failures && check)) return
    clearTimeout(check)
    check = undefined
    pending = setTimeout(pull, 120)
  }
  async function pull() {
    pending = undefined
    if (!active()) return
    required = false
    const target = hinted
    busy = true
    try {
      if (native && !generation) {
        const opened = await native.host.openSync(owner)
        if (!active()) return
        if (!opened.generation || !Number.isSafeInteger(opened.cursor) || opened.cursor < 0) throw new Error('Invalid sync state')
        generation = opened.generation
        cursor = opened.cursor
      }
      const keys = new Map<string, Set<string>>()
      let more = true
      let next = cursor
      while (more) {
        const page = await readPage(next)
        if (!active()) return
        // Compaction may skip sequence numbers, but the cursor must identify the last delivered change.
        if (typeof page.more !== 'boolean' || !Array.isArray(page.changes) ||
          page.cursor !== (page.changes.at(-1)?.seq ?? next) || (page.more && page.cursor === next)) {
          throw new Error('Invalid sync cursor')
        }
        for (const change of page.changes) {
          if (!Number.isSafeInteger(change.seq) || change.seq <= next ||
            typeof change.kind !== 'string' || typeof change.key !== 'string') throw new Error('Invalid sync change')
          next = change.seq
          let values = keys.get(change.kind)
          if (!values) {
            values = new Set()
            keys.set(change.kind, values)
          }
          values.add(change.key)
        }
        more = page.more
      }
      if (keys.size) onChange(new Set(keys.keys()), keys)
      if (next !== cursor && !(await checkpoint(next))) {
        if (active()) onChange(new Set())
        throw new Error('Sync checkpoint changed')
      }
      if (!active()) return
      // A successful but lagging page must not retire the last notification, even in the background.
      if (cursor < target && hinted >= target) throw new Error('Sync target not reached')
      failures = 0
      onStatus(connected ? 'online' : 'sync')
    } catch (error) {
      if (!active()) return
      if (error instanceof HttpError && error.status === 401) return stop()
      failures++
      if (error instanceof HttpError && error.status === 409 && cursor > 0) {
        onChange(new Set())
        hinted = 0
        required = await checkpoint(0).catch(() => false)
        if (required) failures = 0
      }
      if (!active()) return
      onStatus('offline')
    } finally {
      busy = false
      if (active()) {
        // A publication received mid-page may already be covered by the response.
        if (!failures && (required || hinted > cursor)) schedule()
        else if (failures || !document.hidden) {
          const delay = failures ? Math.min(30000, 4000 * 2 ** (failures - 1)) : connected ? 30000 : 4000
          check = setTimeout(() => {
            check = undefined
            schedule()
          }, delay)
        }
      }
    }
  }
  function subscribed(seq = 0) {
    connected = true
    hinted = seq
    schedule()
  }
  function disconnected() {
    connected = false
    if (!document.hidden) schedule()
  }
  function realtime() {
    if (info.capabilities?.realtimeSse === true) {
      const { request } = createClient(session.server, session.token, () => {
        if (!native) return schedule() // Revalidate through the owner's API and its session expiry callback.
        stop()
        native.expire()
      }, session.user.id)
      return followEvents(signal => request('/api/realtime/events', {
        signal, cache: 'no-store', headers: { Accept: 'text/event-stream' },
      }), subscribed, schedule, disconnected)
    }
    let active = false
    let client: import('centrifuge').Centrifuge | undefined
    let loading: Promise<void> | undefined
    return {
      connect() {
        active = true
        if (client) return client.connect()
        if (loading) return
        loading = import('centrifuge').then(({ Centrifuge }) => {
          if (lifetime.signal.aborted) return
          const centrifuge = new Centrifuge(realtimeUrl(session.server, info), {
            getToken: async () => (await api<{ token: string }>('/api/realtime/token', requestOptions())).token,
            minReconnectDelay: 600,
            maxReconnectDelay: 8000,
          })
          centrifuge.on('connected', () => subscribed())
          centrifuge.on('disconnected', disconnected)
          centrifuge.on('connecting', disconnected)
          centrifuge.on('subscribed', () => schedule())
          centrifuge.on('publication', ({ data }) => {
            schedule(Number.isSafeInteger(data?.seq) && data.seq > 0 ? data.seq : undefined)
          })
          client = centrifuge
          if (active) centrifuge.connect()
        }, () => {
          loading = undefined
          if (active) disconnected()
        })
      },
      disconnect() {
        active = false
        client?.disconnect()
      },
    }
  }
  const transport = realtime()
  const resume = (event?: Event) => {
    if (event?.type === 'offline') offline = true
    if (event?.type === 'online') offline = false
    const hidden = document.hidden && backgroundNotifications && event?.type === 'visibilitychange'
    if (!hidden || !failures) {
      clearTimeout(check)
      check = undefined
    }
    if (!active()) {
      clearTimeout(pending)
      pending = undefined
      connected = false
      transport.disconnect()
      if (offline) onStatus('offline')
    } else if (!hidden) {
      transport.connect()
      if (!document.hidden || event?.type === 'online') schedule()
    }
  }
  function stop() {
    lifetime.abort()
    window.removeEventListener('offline', resume)
    window.removeEventListener('online', resume)
    document.removeEventListener('visibilitychange', resume)
    clearTimeout(pending)
    clearTimeout(check)
    transport.disconnect()
  }
  resume()
  window.addEventListener('offline', resume)
  window.addEventListener('online', resume)
  document.addEventListener('visibilitychange', resume)
  return stop
}
