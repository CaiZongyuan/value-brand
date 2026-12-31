import { useSyncExternalStore } from 'react'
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
