import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { version } from '../../package.json'
import type { ViewProps } from '../contracts'
import type { ActivityPreferences } from '../contracts/agent'
import { Button } from '../ui/controls'
import { Clock3 } from '../ui/icons'
import { t } from '../ui/i18n'
import { ModelControl } from './ModelControl'
import { DisplaySettings, savedDisplay } from './display'
import './agent.css'

const ToolStatus = lazy(() => import('./ToolStatus'))

export { RunHistory, conversationRuns } from './RunHistory'
export { ToolProgress, isQueued, streamingStatus } from './tools'

type ProviderProps = { view: ViewProps; storageKey: string; children: ReactNode }
const Controls = createContext<{
  view: ViewProps
  enabled: boolean
  unlocked: boolean
  toggle: (enabled: boolean) => void
  display: ActivityPreferences
  configure: () => void
} | null>(null)

export function AgentControlsProvider(props: ProviderProps) {
  return <AccountControls key={props.storageKey} {...props} />
}

function AccountControls({ view, storageKey, children }: ProviderProps) {
  const key = storageKey + ':agent-controls'
  const displayKey = key + ':display'
  const [display, setDisplay] = useState(() => savedDisplay(displayKey))
  const [showDisplay, setShowDisplay] = useState(false)
  const [mode, setMode] = useState(() => localStorage.getItem(key))
  const enabled = mode === 'on'
  const unlocked = view.user.role === 'admin' || enabled || mode === 'off'
  function toggle(value: boolean) {
    const next = value ? 'on' : 'off'
    localStorage.setItem(key, next)
    setMode(next)
  }
  function change(next: ActivityPreferences) {
    setDisplay(next)
    try { localStorage.setItem(displayKey, JSON.stringify(next)) }
    catch { view.toast(t('当前设备无法保存展示偏好', 'This device couldn’t save your display preferences.')) }
  }
  return <Controls.Provider value={{ view, enabled, unlocked, toggle, display, configure: () => setShowDisplay(true) }}>
    {children}
    {enabled && showDisplay && <DisplaySettings values={display} change={change} close={() => setShowDisplay(false)} />}
  </Controls.Provider>
}

export function useConversationDisplay() {
  const controls = useContext(Controls)
  return controls?.enabled ? controls.display : undefined
}

export function DisplayButton() {
  const controls = useContext(Controls)
  if (!controls?.enabled) return null
  return <Button variant="ghost" className="vb-display-button" aria-haspopup="dialog" onClick={controls.configure}>
    {t('对话展示', 'Conversation display')}
  </Button>
}

export function useAdvancedControls() {
  return useContext(Controls)?.enabled ?? false
}

export function AgentControlsSettings() {
  const controls = useContext(Controls)
  const [taps, setTaps] = useState(0)
  const [showTools, setShowTools] = useState(false)
  useEffect(() => {
    if (!taps) return
    const timer = setTimeout(() => setTaps(0), 2500)
    return () => clearTimeout(timer)
  }, [taps])
  if (!controls) return null
  const { enabled, unlocked, toggle, view } = controls
  const label = t('高级控制', 'Advanced controls')
  const release = t('版本 ', 'Version ') + version
  function tap() {
    if (taps < 6) return setTaps(taps + 1)
    setTaps(0)
    toggle(true)
    view.toast(t('已在本机开启高级控制', 'Advanced controls enabled on this device'))
  }
  return (
    <div className="vb-agent-settings">
      {unlocked ? (
        <>
          <label>
            {label}
            <Switch checked={enabled} onCheckedChange={toggle} aria-label={label}><SwitchThumb /></Switch>
          </label>
          {enabled && <ModelControl view={view} />}
          <DisplayButton />
          {enabled && <Button variant="ghost" onClick={() => setShowTools(true)}>{t('工具连接', 'Tool connections')}</Button>}
          {enabled && showTools && <Suspense fallback={<span role="status">{t('加载中…', 'Loading…')}</span>}>
            <ToolStatus api={view.api} close={() => setShowTools(false)} />
          </Suspense>}
          <span>{release}</span>
        </>
      ) : (
        <Button variant="ghost" onClick={tap} aria-label={release}>
          {release}
          {taps >= 4 && <span role="status">{t('再轻点 ' + (7 - taps) + ' 次', (7 - taps) + ' more taps')}</span>}
        </Button>
      )}
    </div>
  )
}

export function AgentBar({ onLastRun }: { onLastRun?: () => void }) {
  const controls = useContext(Controls)
  if (!controls?.enabled) return null
  const label = t('上次调用', 'Last run')
  return (
    <div className="vb-agent-bar">
      <ModelControl view={controls.view} />
      {onLastRun && (
        <Button variant="ghost" className="vb-agent-last" aria-haspopup="dialog" aria-label={label} title={label} onClick={onLastRun}>
          <Clock3 size={16} /><span>{label}</span>
        </Button>
      )}
    </div>
  )
}
