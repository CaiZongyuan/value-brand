"use client"

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { Api } from '../contracts/index.ts'
import { Button } from '../ui/controls.tsx'
import { t } from '../ui/i18n.ts'
import type { WidgetState } from './widgets/types.ts'

export const spacesPath = '/api/light-apps/spaces'
export type Access = 'editor' | 'viewer'
export type Summary = {
  id: string
  kind: 'list' | 'widget'
  title: string
  role: 'owner' | Access
  version: number
  updatedAt: number
}
export type Contact = { id: string; name: string }
export type Detail = Summary & {
  itemGrant?: string
  html?: string
  state: WidgetState
  members: (Contact & { role: Summary['role'] })[]
}

export function roleName(role: Summary['role']) {
  if (role === 'owner') return t('所有者', 'Owner')
  return role === 'editor' ? t('可编辑', 'Can edit') : t('只读', 'View only')
}

export function useSessionKey(api: Api) {
  const [session, setSession] = useState({ api, key: 0 })
  if (session.api !== api) setSession({ api, key: session.key + 1 })
  return session.key
}

function statusOf(error: unknown) {
  return typeof error === 'object' && error && 'status' in error && typeof error.status === 'number' ? error.status : 0
}

export function inaccessible(status: number) {
  return [401, 403, 404, 410].includes(status)
}

export function problem(status: number) {
  if (inaccessible(status)) return t('内容已删除或你已失去访问权限。', 'This content was deleted or you no longer have access.')
  if (status === 409) return t('内容有更新，请核对后重试。', 'The content changed. Review the latest version and try again.')
  if (status === 413 || status === 507) return t('存储空间不足，请减少上传内容后重试。', 'Storage limit reached. Reduce the upload and try again.')
  if (status === 429) return t('操作过于频繁，请稍后再试。', 'Too many requests. Try again later.')
  if (!status) return t('连接中断，请检查网络后重试。', 'Connection lost. Check your network and try again.')
  return t('操作失败，请重试。', 'Something went wrong. Try again.')
}

export function useSpaceData<T>(api: Api, path: string, revision: number, merge?: (previous: T, next: T) => T) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<number>()
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ revision: number; attempt: number }>()
  const request = useRef<AbortController | null>(null)

  function fail(status: number) {
    if (inaccessible(status)) {
      request.current?.abort()
      setData(undefined)
    }
    setError(status)
  }

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    api<T>(path, { cache: 'no-store', signal }).then(value => {
      if (controller.signal.aborted) return
      setData(previous => merge && previous !== undefined ? merge(previous, value) : value)
      setError(undefined)
      setLoaded({ revision, attempt })
    }).catch(reason => {
      if (!controller.signal.aborted) fail(statusOf(reason))
    })
    return () => controller.abort()
  }, [api, path, revision, attempt, merge])

  function reload() {
    request.current?.abort()
    setError(undefined)
    setAttempt(value => value + 1)
  }
  const refresh = useEffectEvent(reload)
  useEffect(() => {
    const online = () => refresh()
    const resume = () => { if (!document.hidden) refresh() }
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])
  const fresh = error === undefined && loaded?.revision === revision && loaded.attempt === attempt
  return { data, setData, error, fresh, reload, fail }
}

export function ReadNotice({ data, error, reload }: { data?: unknown; error?: number; reload: () => void }) {
  if (error !== undefined) return <div className="space-line vb-error" role="alert">
    {problem(error)}<Button onClick={reload}>{t('重新加载', 'Reload')}</Button>
  </div>
  if (data === undefined) return <p className="vb-muted" role="status">{t('正在加载…', 'Loading…')}</p>
  return null
}

export function useSpaceWrite(api: Api, onError?: (status: number) => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<number>()
  const active = useRef<AbortController | null>(null)
  const writing = useRef(false)
  const last = useRef<{ payload: string; id: string }>(undefined)
  useLayoutEffect(() => {
    const controller = new AbortController()
    active.current = controller
    return () => {
      controller.abort()
      active.current = null
    }
  }, [])

  function identified<T extends object>(body: T) {
    const payload = JSON.stringify(body)
    if (last.current?.payload !== payload) last.current = { payload, id: crypto.randomUUID() }
    return { ...body, requestId: last.current.id }
  }

  function available() {
    return !!active.current && !writing.current
  }

  async function send<T>(path: string, init: RequestInit, done: (result: T) => void) {
    const controller = active.current
    if (!controller || writing.current) return false
    writing.current = true
    setBusy(true)
    setError(undefined)
    try {
      const signal = AbortSignal.any([controller.signal, init.signal ?? AbortSignal.timeout(30000)])
      const result = await api<T>(path, { ...init, signal })
      if (controller.signal.aborted) return false
      last.current = undefined
      done(result)
      return true
    } catch (reason) {
      if (!controller.signal.aborted) {
        const status = statusOf(reason)
        setError(status)
        onError?.(status)
      }
      return false
    } finally {
      writing.current = false
      if (active.current) setBusy(false)
    }
  }
  return { send, identified, available, busy, error, setError, clear: () => setError(undefined) }
}
