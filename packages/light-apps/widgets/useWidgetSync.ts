import { useEffect, useState } from 'react'
import { t } from '../../ui/i18n'
import type { Widget, WidgetHost } from './types'

export function useWidgetSync(host: WidgetHost, app?: Widget, paused = false) {
  const [issue, setIssue] = useState('')
  const enabled = host.widgetSync && !!app?.sync && Object.keys(app.sync).length > 0
  useEffect(() => {
    if (!app || !enabled || paused) return
    const id = app.id
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function synchronize() {
      try {
        const { supportsSync } = await import('../projects/sync')
        if (!supportsSync(host) || signal.aborted) return
        const { syncWidgetChanges } = await import('./sync')
        await syncWidgetChanges(host, id, signal, false)
        if (!signal.aborted) setIssue('')
      } catch {
        if (!signal.aborted) setIssue(t('已保存在本机。请在「个人同步」核对其他设备的更改。', 'Saved locally. Check changes in Personal sync.'))
      }
    }
    function schedule() {
      clearTimeout(timer)
      timer = setTimeout(() => void synchronize(), 500)
    }
    window.addEventListener('online', schedule)
    window.addEventListener('focus', schedule)
    schedule()
    return () => {
      controller.abort()
      clearTimeout(timer)
      window.removeEventListener('online', schedule)
      window.removeEventListener('focus', schedule)
    }
  }, [host.scope, host.api, enabled, app?.id, app?.revision, paused])
  return enabled ? issue : ''
}
