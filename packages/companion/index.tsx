import {
  Component, createContext, lazy, Suspense, useContext, useEffect, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { t, useLocale } from '../ui/i18n'
import { avatars, type Activity, type Avatar } from './avatars'
import './companion.css'

type Preference = { enabled: boolean; avatar: Avatar }
const initial: Preference = { enabled: false, avatar: avatars[0] }
const CompanionContext = createContext<(Preference & { save: (value: Preference) => void }) | null>(null)
const Player = lazy(() => import('./Player'))

function readPreference(key: string): Preference {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    const avatar = avatars.find(item => item.shape === saved?.shape)
    if (avatar) return { enabled: saved.enabled === true, avatar }
  } catch {
    // A blocked or damaged local store should leave the pet off.
  }
  return initial
}

export function CompanionProvider({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const [current, setCurrent] = useState({ key: storageKey, value: initial })
  useEffect(() => {
    function sync(event?: StorageEvent) {
      if (event?.key && event.key !== storageKey) return
      setCurrent({ key: storageKey, value: readPreference(storageKey) })
    }
    sync()
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [storageKey])

  function save(value: Preference) {
    setCurrent({ key: storageKey, value })
    try {
      localStorage.setItem(storageKey, JSON.stringify({ enabled: value.enabled, shape: value.avatar.shape }))
    } catch {
      // The preference still applies to this session when storage is full.
    }
  }

  const preference = current.key === storageKey ? current.value : initial
  return <CompanionContext.Provider value={{ ...preference, save }}>{children}</CompanionContext.Provider>
}

function Portrait({ avatar }: { avatar: Avatar }) {
  return <span
    aria-hidden="true"
    className="companion-portrait"
    data-shape={avatar.shape}
    style={{ '--coat': avatar.light, '--night-coat': avatar.dark } as CSSProperties}
  />
}

export function CompanionSettings() {
  useLocale()
  const preference = useContext(CompanionContext)
  if (!preference) return null
  const { enabled, avatar, save } = preference
  const label = t('助手宠物', 'Assistant pet')
  return (
    <div className="companion-settings">
      <label className="companion-toggle">
        <span>
          {label}
          {enabled && <small>{t('轻点宠物，打个招呼', 'Tap your pet to say hello')}</small>}
        </span>
        <Switch aria-label={label} checked={enabled} onCheckedChange={checked => save({ enabled: checked, avatar })}>
          <SwitchThumb />
        </Switch>
      </label>
      {enabled && (
        <div className="companion-picker">
          <Companion state="idle" size={64} fallback={<Portrait avatar={avatar} />} />
          <RadioGroup<Avatar['shape']>
            aria-label={t('宠物形象', 'Pet appearance')}
            className="vb-segments"
            value={avatar.shape}
            onValueChange={shape => {
              const next = avatars.find(item => item.shape === shape)
              if (next) save({ enabled, avatar: next })
            }}
          >
            {avatars.map(item => (
              <Radio key={item.shape} value={item.shape}>
                <Portrait avatar={item} />
                {t(item.zh, item.en)}
              </Radio>
            ))}
          </RadioGroup>
        </div>
      )}
    </div>
  )
}

type Props = { state: Activity; fallback: ReactNode; size?: number }

export function Companion({ state, fallback, size = 44 }: Props) {
  const preference = useContext(CompanionContext)
  if (!preference?.enabled) return fallback
  const side = Number.isFinite(size) ? Math.max(24, Math.min(96, Math.round(size))) : 44
  return <VisiblePet avatar={preference.avatar} state={state} size={side} fallback={fallback} />
}

class PlayerBoundary extends Component<{ fallback: ReactNode; children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function VisiblePet({ avatar, state, size, fallback }: Props & { avatar: Avatar; size: number }) {
  const target = useRef<HTMLSpanElement>(null)
  const [mode, setMode] = useState<'waiting' | 'static' | 'active' | 'paused'>('waiting')
  useEffect(() => {
    if (!window.matchMedia || !window.IntersectionObserver || !window.ResizeObserver) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let onScreen = false
    function update() {
      if (motion.matches) setMode('static')
      else if (onScreen && !document.hidden && window.WebGL2RenderingContext) setMode('active')
      else setMode(previous => previous === 'paused' || previous === 'active' ? 'paused' : 'waiting')
    }
    const observer = new IntersectionObserver(entries => {
      onScreen = entries.at(-1)?.isIntersecting ?? false
      update()
    })
    observer.observe(target.current!)
    motion.addEventListener('change', update)
    document.addEventListener('visibilitychange', update)
    update()
    return () => {
      observer.disconnect()
      motion.removeEventListener('change', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [])

  return (
    <span className="companion" ref={target} style={{ width: size, height: size }} data-activity={state}>
      {mode === 'waiting' && fallback}
      {mode === 'static' && <Portrait avatar={avatar} />}
      {(mode === 'active' || mode === 'paused') && (
        <PlayerBoundary fallback={fallback}>
          <Suspense fallback={fallback}>
            <Player avatar={avatar} state={state} size={size} visible={mode === 'active'} fallback={fallback} />
          </Suspense>
        </PlayerBoundary>
      )}
    </span>
  )
}
