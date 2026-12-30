import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { version } from '../../package.json'
import type { ViewProps } from '../contracts'
import type { ActivityPreferences } from '../contracts/agent'
import { Button } from '../ui/controls'
import { ChevronRight, Clock3, Eye, Settings2, Workflow } from '../ui/icons'
import { t } from '../ui/i18n'
import { ModelControl } from './ModelControl'
import { DisplaySettings, displayModeLabel, savedDisplay } from './display'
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
    setShowDisplay(false)
    setMode(next)
    try {
      localStorage.setItem(key, next)
      if (!unlocked) view.toast(t('已在本机开启高级控制', 'Advanced controls enabled on this device'))
    } catch {
      view.toast(t('当前设备无法保存高级控制设置', 'This device couldn’t save your advanced controls.'))
    }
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

export function DisplayButton({ detailed = false }: { detailed?: boolean }) {
  const controls = useContext(Controls)
  if (!controls?.enabled) return null
  const title = t('对话展示', 'Conversation display')
  const { thinking, tools, context } = controls.display
  return <Button variant="ghost" className="vb-display-button" aria-label={title} title={title} aria-haspopup="dialog" onClick={controls.configure}>
    <Eye size={18} />
    <span>{title}{detailed && <small>
      {t('思考 ', 'Thinking ') + displayModeLabel(thinking)} · {t('工具 ', 'Tools ') + displayModeLabel(tools)} · {context
        ? t('显示上下文', 'Context on') : t('隐藏上下文', 'Context off')}
    </small>}</span>
    {detailed && <ChevronRight size={16} />}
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
  const remaining = countTaps(7 - taps)
  function tap() {
    if (taps < 6) return setTaps(taps + 1)
    setTaps(0)
    toggle(true)
  }
  return (
    <section className="vb-agent-settings" aria-label={label}>
      {unlocked ? (
        <>
          <label className="vb-advanced-toggle">
            <Settings2 />
            <span>{label}<small>{release}{!enabled && t(' · 设置模型、对话展示和工具连接', ' · Model, conversation display and tool connections')}</small></span>
            <Switch checked={enabled} onCheckedChange={value => { setShowTools(false); toggle(value) }} aria-label={label}><SwitchThumb /></Switch>
          </label>
          {enabled && <div className="vb-advanced-options">
            <DisplayButton detailed />
            <ModelControl view={view} />
            <Button variant="ghost" aria-haspopup="dialog" onClick={() => setShowTools(true)}>
              <Workflow size={16} />{t('工具连接', 'Tool connections')}<ChevronRight size={16} />
            </Button>
          </div>}
          {enabled && showTools && <Suspense fallback={<span role="status">{t('加载中…', 'Loading…')}</span>}>
            <ToolStatus api={view.api} close={() => setShowTools(false)} />
          </Suspense>}
        </>
      ) : (
        <Button className="vb-advanced-toggle" variant="ghost" onClick={tap} aria-label={release} aria-description={label + ' · ' + remaining}>
          <Settings2 />
          <span>{label}<small role="status">{remaining}</small></span>
          <span className="vb-agent-release">{release}</span>
        </Button>
      )}
    </section>
  )
}

function countTaps(remaining: number) {
  if (remaining === 7) return t('连续轻点版本号 7 次解锁', 'Tap the version 7 times to unlock')
  return t('再轻点 ' + remaining + ' 次', remaining === 1 ? '1 more tap' : remaining + ' more taps')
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
