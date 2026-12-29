import { Capacitor, registerPlugin } from '@capacitor/core'
import { createContext, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { UpdateAction, UpdateHost, UpdateStatus } from '../contracts/updates'

declare global {
  interface Window { vivianUpdates?: UpdateHost & { onChange?(listener: () => void): () => void } }
}

interface AndroidUpdates {
  update(options: { action: UpdateAction; enabled?: boolean }): Promise<UpdateStatus>
}

let plugin: AndroidUpdates | undefined
const android: UpdateHost = {
  update(action, enabled) {
    plugin ??= registerPlugin<AndroidUpdates>('VivianUpdates')
    return plugin.update(enabled === undefined ? { action } : { action, enabled })
  },
}

function useNativeUpdates() {
  const desktop = typeof window !== 'undefined' && window.vivianUpdates
  const host = desktop || (Capacitor.getPlatform() === 'android' ? android : undefined)
  const [status, setStatus] = useState<UpdateStatus>()
  const [failed, setFailed] = useState<UpdateAction>()
  const [pending, setPending] = useState(false)
  const request = useRef(0)
  const run = useCallback(async (action: UpdateAction, enabled?: boolean) => {
    if (!host) return
    const id = ++request.current
    setPending(action !== 'status')
    try {
      const next = await host.update(action, enabled)
      if (request.current !== id) return
      setStatus({ ...next })
      setFailed(undefined)
    } catch {
      if (request.current === id) setFailed(action)
    } finally {
      if (request.current === id) setPending(false)
    }
  }, [host])

  useEffect(() => {
    if (!host) return
    function refresh() {
      if (!document.hidden) void run('status')
    }
    refresh()
    const unsubscribe = desktop && desktop.onChange?.(refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      request.current++
      if (unsubscribe) unsubscribe()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [desktop, host, run])

  const phase = status?.phase
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing'
  useEffect(() => {
    if (!busy || pending || failed || document.hidden) return
    const timer = setTimeout(() => {
      if (!document.hidden) void run('status')
    }, 1500)
    return () => clearTimeout(timer)
  }, [busy, pending, failed, status, run])

  useEffect(() => {
    if (!desktop || desktop.onChange || phase !== 'idle') return
    // Older desktop hosts have no event for their delayed startup check.
    const timer = setTimeout(() => {
      if (!document.hidden) void run('status')
    }, 35_000)
    return () => clearTimeout(timer)
  }, [desktop, phase, run])

  return { host, status, failed, busy, pending, run, mobile: host === android }
}

export const UpdateContext = createContext<ReturnType<typeof useNativeUpdates> | null>(null)

export function UpdateProvider({ children }: { children: ReactNode }) {
  const updates = useNativeUpdates()
  return <UpdateContext value={updates}>{children}</UpdateContext>
}
