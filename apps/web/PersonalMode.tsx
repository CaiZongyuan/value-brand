import { useEffect, useState } from 'react'
import { createClient, serverUrl, type ServerInfo } from '../../packages/client-runtime'
import type { PersonalSession } from '../../packages/client-runtime/personal'
import { Button, IconButton } from '../../packages/ui/controls'
import { ArrowLeft, ListChecks, RefreshCw, Settings2 } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { Preferences } from './Preferences'
import { PersonalChat } from './PersonalChat'
import { PersonalSetup, WidgetModelSetup } from './PersonalSetup'
import { LocalApps } from './LocalLists'
import { personalHost } from '../../packages/light-apps/widgets/client'
import { stopDevelopment } from '../../packages/light-apps/widgets/topics'
import { stopProjectJobs } from '../../packages/light-apps/projects/session'
import './personal.css'

export { WidgetModelSetup }

type Props = { scope: string; instance: string; onExit: () => void }

export function PersonalMode(props: Props) {
  const { instance, onExit, scope } = props
  useEffect(() => () => {
    stopDevelopment(scope)
    stopProjectJobs(scope)
  }, [scope])
  const [active, setActive] = useState<PersonalSession>()
  const [apps, showApps] = useState(false)
  const [appPrompt, setAppPrompt] = useState<string>()
  const [topic, setTopic] = useState<string>()
  const close = apps ? () => showApps(false) : onExit
  const [probe, setProbe] = useState<'checking' | 'online' | 'offline'>()
  useEffect(() => {
    function back(event: Event) {
      if (event.defaultPrevented || document.querySelector('[role="alertdialog"], [role="dialog"]')) return
      event.preventDefault()
      if (apps) showApps(false)
      else onExit()
    }
    function escape(event: KeyboardEvent) {
      if (!event.isComposing && event.key === 'Escape') back(event)
    }
    function removed(event: StorageEvent) {
      if ((event.key === scope || event.key === null) && event.newValue === null) onExit()
    }
    window.addEventListener('storage', removed)
    window.addEventListener('value-brand-back', back)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('storage', removed)
      window.removeEventListener('value-brand-back', back)
      window.removeEventListener('keydown', escape)
    }
  }, [apps, onExit, scope])

  async function reconnect() {
    setProbe('checking')
    try {
      const info = await createClient(serverUrl(instance)).api<ServerInfo>('/api/server-info', {
        signal: AbortSignal.timeout(6500),
      })
      setProbe(info.id && info.version === 1 ? 'online' : 'offline')
    } catch {
      setProbe('offline')
    }
  }
  const notice = {
    checking: t('正在检查实例连接…', 'Checking server connection…'),
    online: t('实例已可用，点击「返回实例」继续。', 'Server available. Choose “Back to server” to continue.'),
    offline: t('实例不可用，请稍后重试，或返回检查地址。', 'Server unavailable. Retry later or go back to check the address.'),
  }
  return (
    <main className="vb-direct">
      <header className="vb-topbar">
        <Button variant="ghost" onClick={close}><ArrowLeft />
          {apps ? t('个人模式', 'Personal mode') : t('返回实例', 'Back to server')}
        </Button>
        {!apps && instance && (
          <IconButton aria-label={t('重试实例连接', 'Retry server connection')} disabled={probe === 'checking'} onClick={reconnect}>
            <RefreshCw />
          </IconButton>
        )}
        <span className="vb-flex" />
        {!apps && <Button variant="ghost" className="vb-direct-apps" onClick={() => { setAppPrompt(undefined); setTopic(undefined); showApps(true) }}>
          <ListChecks />{t('应用', 'Apps')}
        </Button>}
        {!apps && active && (
          <IconButton aria-label={t('模型设置', 'Model settings')} onClick={() => setActive(undefined)}><Settings2 /></IconButton>
        )}
        <Preferences />
      </header>
      <div className="vb-direct-body" hidden={apps}>
        {probe && <p role="status" className="vb-warning">{notice[probe]}</p>}
        {active ? <PersonalChat {...active} scope={scope} hidden={apps}
          onBuild={prompt => { setAppPrompt(prompt); setTopic(undefined); showApps(true) }}
          onDevelopment={id => { setAppPrompt(undefined); setTopic(id); showApps(true) }} />
          : <PersonalSetup {...props} onStart={setActive} />}
      </div>
      {apps && <LocalApps host={personalHost(scope, active)} initialPrompt={appPrompt} initialTopic={topic} submitted={!!appPrompt}
        returnToChat={appPrompt !== undefined || topic ? () => showApps(false) : undefined} modelSetup={WidgetModelSetup} />}
    </main>
  )
}
