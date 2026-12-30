import { Centrifuge } from 'centrifuge'
import type { Api, SyncPage, User } from '../contracts/index.ts'
import { t } from '../ui/i18n.ts'
import { localizeError } from '../ui/errors.ts'

export type ServerInfo = {
  id: string
  name: string
  version: number
  community: boolean
  development: boolean
  realtime: string | null
  model: string | null
  capabilities?: { neuTts?: boolean; localOnly?: boolean }
}
export type Session = { server: string; serverId: string; user: User; token: string }
export type Connection = 'online' | 'connecting' | 'offline' | 'sync'

export function serverUrl(raw: string) {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error(t('请填写完整的服务地址', 'Enter the full server address.'))
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(t('请使用 HTTP 或 HTTPS 站点地址', 'Enter an HTTP or HTTPS origin without a path.'))
  if (
    url.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]', '10.0.2.2'].includes(url.hostname) &&
    !import.meta.env?.DEV
  )
    throw new Error(t('远程服务请使用 HTTPS', 'Use HTTPS for a remote server.'))
  return url.origin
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
      if (response.status === 401) onExpire?.()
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
  onChange: (kinds: Set<string>) => void,
  onStatus: (status: Connection) => void,
) {
  const cursorKey = ['vb.sync', session.server, info.id, session.user.id].join(':')
  let stopped = false,
    busy = false,
    dirty = false,
    connected = false,
    cursor = Number(localStorage.getItem(cursorKey)) || 0
  let pending: ReturnType<typeof setTimeout> | undefined
  const url = new URL(info.realtime || '/connection/websocket', session.server)
  if (info.development && !info.realtime && ['4310', '5173'].includes(url.port)) url.port = '8000'
  url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:'
  const centrifuge = new Centrifuge(url.href, {
    getToken: async () => (await api<{ token: string }>('/api/realtime/token')).token,
    minReconnectDelay: 600,
    maxReconnectDelay: 8000,
  })
  async function pull() {
    if (stopped) return
    if (busy) {
      dirty = true
      return
    }
    busy = true
    try {
      const changes = new Set<string>()
      let more = true
      let next = cursor
      while (more && !stopped) {
        const page = await api<SyncPage>('/api/sync?after=' + next)
        for (const change of page.changes) changes.add(change.kind)
        more = page.more && page.cursor > next
        next = page.cursor
      }
      if (!stopped) {
        if (changes.size) onChange(changes)
        if (next !== cursor) localStorage.setItem(cursorKey, String(next))
        cursor = next
        onStatus(connected ? 'online' : 'sync')
      }
    } catch (error) {
      if (error instanceof HttpError && error.status === 409 && cursor > 0) {
        cursor = 0
        localStorage.removeItem(cursorKey)
        onChange(new Set())
        dirty = true
      }
      if (!stopped) onStatus('offline')
    } finally {
      busy = false
      if (dirty) {
        dirty = false
        schedule()
      }
    }
  }
  function schedule() {
    if (pending || stopped) return
    pending = setTimeout(() => {
      pending = undefined
      void pull()
    }, 120)
  }
  centrifuge.on('connected', () => {
    connected = true
    schedule()
  })
  centrifuge.on('disconnected', () => {
    connected = false
    schedule()
  })
  centrifuge.on('connecting', () => {
    connected = false
    schedule()
  })
  centrifuge.on('subscribed', schedule)
  centrifuge.on('publication', schedule)
  centrifuge.connect()
  const timer = setInterval(() => {
    if (!document.hidden) schedule()
  }, 4000)
  const resume = () => {
    if (!document.hidden) {
      schedule()
      onChange(new Set())
    }
  }
  window.addEventListener('online', resume)
  document.addEventListener('visibilitychange', resume)
  return () => {
    stopped = true
    window.removeEventListener('online', resume)
    document.removeEventListener('visibilitychange', resume)
    clearTimeout(pending)
    clearInterval(timer)
    centrifuge.disconnect()
  }
}
