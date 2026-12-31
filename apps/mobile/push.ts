import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { Api } from '../../packages/contracts'
import type { MobileOwner } from './session'
import { getLocale } from '../../packages/ui/i18n'

type Registration = { enabled: boolean; generation?: string; token?: string }
interface PushPlugin {
  status(owner: MobileOwner): Promise<Registration>
  addListener(event: 'changed', listener: () => void): Promise<PluginListenerHandle>
}

export type PushOptions = MobileOwner & { api: Api; platforms?: ('android' | 'ios')[] }

let push: PushPlugin | undefined
export function registerPush(platform: 'ios' | 'android', options: PushOptions, active: (value: boolean) => void) {
  if (!options.platforms?.includes(platform) || !Capacitor.isPluginAvailable('FiolyPush')) return
  const host = push ??= registerPlugin<PushPlugin>('FiolyPush')
  const { api, server, serverId, userId } = options
  const lifetime = new AbortController()
  let listener: PluginListenerHandle | undefined
  let busy = false
  let queued = false
  let registered: string | undefined

  async function sync() {
    if (lifetime.signal.aborted || document.hidden) return
    if (busy) {
      queued = true
      return
    }
    busy = true
    try {
      const { token, generation, enabled } = await host.status({ server, serverId, userId })
      if (lifetime.signal.aborted || (enabled && (!token || !generation))) return
      const data = enabled ? JSON.stringify({ platform, locale: getLocale(), token, generation }) : ''
      if (registered === data) return
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      await api('/api/mobile/push', enabled
        ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: data, signal }
        : { method: 'DELETE', signal })
      if (!lifetime.signal.aborted) {
        registered = data
        active(enabled)
      }
    } catch {
      registered = undefined
      if (!lifetime.signal.aborted) active(false)
    } finally {
      busy = false
      if (queued) {
        queued = false
        void sync()
      }
    }
  }
  void host.addListener('changed', () => { void sync() }).then(handle => {
    if (lifetime.signal.aborted) return handle.remove()
    listener = handle
    void sync()
  }).catch(() => {})
  window.addEventListener('online', sync)
  document.addEventListener('visibilitychange', sync)
  return () => {
    lifetime.abort()
    void listener?.remove().catch(() => {})
    window.removeEventListener('online', sync)
    document.removeEventListener('visibilitychange', sync)
    active(false)
  }
}
