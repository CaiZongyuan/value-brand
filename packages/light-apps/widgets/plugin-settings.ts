import { useSyncExternalStore } from 'react'
import { disconnectMcp, mcpConnection, subscribeMcp } from '../../device-client/external.ts'
import type { WidgetHost } from './types.ts'

const changed = 'fioly-plugin-setting'
const blocked = new Set<string>()

export function settingKey(host: WidgetHost, name: string) {
  return 'fioly:plugins:' + JSON.stringify([host.scope, host.server, host.instance, name])
}

// A fresh revision on re-enable also invalidates in-flight calls in other windows.
export function permission(key: string) {
  if (blocked.has(key)) return ''
  try {
    const saved = localStorage.getItem(key)
    if (saved === null) return 'ask'
    return saved.startsWith('ask:') ? saved : ''
  } catch {
    return ''
  }
}

export function setPermission(key: string, enabled: boolean) {
  try {
    localStorage.setItem(key, enabled ? 'ask:' + crypto.randomUUID() : 'off')
    blocked.delete(key)
    return true
  } catch {
    blocked.add(key)
    return false
  } finally {
    window.dispatchEvent(new Event(changed))
  }
}

function subscribe(update: () => void) {
  window.addEventListener('storage', update)
  window.addEventListener(changed, update)
  return () => {
    window.removeEventListener('storage', update)
    window.removeEventListener(changed, update)
  }
}

export function usePermission(key: string) {
  return useSyncExternalStore(subscribe, () => permission(key), () => '')
}

export function useMcp(scope: string) {
  return useSyncExternalStore(subscribeMcp, () => mcpConnection(scope), () => undefined)
}

const mcpKey = (scope: string) => 'fioly:mcp:' + scope

export function savedMcp(scope: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(mcpKey(scope)) || 'null')
    if (typeof saved?.endpoint === 'string' && typeof saved.names === 'string') {
      return { endpoint: saved.endpoint as string, names: saved.names as string }
    }
  } catch {
    return
  }
}

export function rememberMcp(host: WidgetHost, revision: string) {
  const { scope } = host
  const key = settingKey(host, 'mcp')
  const info = mcpConnection(scope)
  if (!info) return
  const saved = JSON.stringify({ endpoint: info.endpoint, names: info.names.join(', ') })
  try {
    localStorage.setItem(mcpKey(scope), saved)
  } catch {
    disconnectMcp(scope)
    throw new Error()
  }
  const stop = () => disconnectMcp(scope)
  function check() {
    try {
      if (permission(key) !== revision || localStorage.getItem(mcpKey(scope)) !== saved) stop()
    } catch {
      stop()
    }
  }
  const unsubscribe = subscribe(check)
  window.addEventListener('pagehide', stop)
  const release = subscribeMcp(() => {
    if (mcpConnection(scope) === info) return
    release()
    unsubscribe()
    window.removeEventListener('pagehide', stop)
  })
  check()
}
