import {
  Component, createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Button } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import { avatars, bonbon, type Activity, type Avatar } from './avatars'
import listening from './bonbon-listening.webp'
import thinking from './bonbon-thinking.webp'
import working from './bonbon-working.webp'
import waiting from './bonbon-waiting.webp'
import speaking from './bonbon-speaking.webp'
import concern from './bonbon-error.webp'
import './companion.css'

export type { Activity } from './avatars'

type Preference = { enabled: boolean; avatar: Avatar }
const initial: Preference = { enabled: true, avatar: bonbon }
const CompanionContext = createContext<(Preference & { save: (value: Preference) => void }) | null>(null)
const Player = lazy(() => import('./Player'))

function readPreference(key: string): Preference {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    const previous = new Map([['pebble', 'droplet'], ['cloud', 'spark'], ['ghost', 'octopus']])
    const shape = previous.get(saved?.shape) ?? saved?.shape
    const avatar = avatars.find(item => item.shape === shape) ?? bonbon
    return { enabled: saved?.enabled !== false, avatar }
  } catch {
    return initial
  }
}

export function CompanionProvider({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const [current, setCurrent] = useState({ key: storageKey, value: initial })
  useLayoutEffect(() => {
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

export function useCompanion() {
  const current = useContext(CompanionContext)
  return current?.enabled ? current.avatar : undefined
}

function Portrait({ avatar }: { avatar: Avatar }) {
  return <img className="companion-portrait" data-shape={avatar.shape} src={avatar.image} draggable={false} alt="" />
}

export function CompanionSettings({ reduced, preview = true }: { reduced?: boolean; preview?: boolean }) {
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
          {preview && <Companion state="idle" size={64} reduced={reduced} fallback={null} />}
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

const expressions: Record<Activity, string> = {
  idle: bonbon.image, listening, thinking, working, waiting, speaking, error: concern, done: bonbon.laugh,
}
type Placement = 'header' | 'hero' | 'call'
type Props = { state: Activity; fallback: ReactNode; size?: number | Placement; reduced?: boolean }

export function Companion({ state, fallback, size = 44, reduced = false }: Props) {
  const avatar = useCompanion()
  if (!avatar) return fallback
  if (typeof size === 'string' && size !== 'call') {
    return <PlushPet key={avatar.shape} avatar={avatar} state={state} placement={size} reduced={reduced} />
  }
  const side = typeof size === 'number' && Number.isFinite(size)
    ? Math.max(24, Math.min(96, Math.round(size)))
    : 144
  return <VisiblePet avatar={avatar} state={state} size={side} reduced={reduced} call={size === 'call'} />
}

function PlushPet({ avatar, state, placement, reduced }: { avatar: Avatar; state: Activity; placement: Placement; reduced: boolean }) {
  useLocale()
  const [greeting, setGreeting] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!greeting) return
    const timer = window.setTimeout(() => setGreeting(false), 1150)
    return () => clearTimeout(timer)
  }, [greeting])
  const label = t('摸摸' + avatar.zh, 'Pet ' + avatar.en)
  const expression = avatar === bonbon && placement !== 'hero' ? expressions[state] : avatar.image
  return <span className="companion companion-bonbon" data-placement={placement} data-activity={state} data-shape={avatar.shape}
    data-reduced={reduced || undefined}>
    {failed ? <Portrait avatar={avatar} /> : (
      <Button variant="plain" className="companion-pet" aria-label={label} title={label}
        onClick={() => setGreeting(true)} data-greeting={greeting || undefined}>
        <img src={greeting || state === 'done' ? avatar.laugh : expression} alt="" draggable={false} onError={() => setFailed(true)} />
      </Button>
    )}
  </span>
}

class PlayerBoundary extends Component<{ fallback: ReactNode; children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function useCanvasSize(size: number) {
  const [density, setDensity] = useState(() => globalThis.devicePixelRatio || 1)
  useEffect(() => {
    const resolution = window.matchMedia?.('(resolution: ' + density + 'dppx)')
    const resize = () => setDensity(window.devicePixelRatio || 1)
    resolution?.addEventListener?.('change', resize)
    return () => resolution?.removeEventListener?.('change', resize)
  }, [density])

  // High-density screens need a larger buffer to keep the full-size plush portrait legible.
  const pixels = size === 144 ? 384 : size >= 92 ? 256 : 192
  return Math.max(1, Math.min(size, Math.floor(pixels / Math.max(1, density))))
}

function VisiblePet({ avatar, state, size, reduced, call }: { avatar: Avatar; state: Activity; size: number; reduced: boolean; call: boolean }) {
  const target = useRef<HTMLSpanElement>(null)
  const side = useCanvasSize(size)
  const [mode, setMode] = useState<'static' | 'active' | 'paused'>('static')
  useEffect(() => {
    if (reduced || !window.matchMedia || !window.IntersectionObserver || !window.ResizeObserver) {
      setMode('static')
      return
    }
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let onScreen = false
    function update() {
      if (motion.matches || !window.WebGL2RenderingContext) setMode('static')
      else if (onScreen && !document.hidden) setMode('active')
      else setMode(previous => previous === 'static' ? 'static' : 'paused')
    }
    const observer = new IntersectionObserver(entries => {
      onScreen = entries.at(-1)?.isIntersecting ?? false
      update()
    })
    observer.observe(target.current!)
    motion.addEventListener?.('change', update)
    document.addEventListener('visibilitychange', update)
    update()
    return () => {
      observer.disconnect()
      motion.removeEventListener?.('change', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [reduced])

  const portrait = call
    ? <PlushPet avatar={avatar} state={state} placement="call" reduced={reduced} /> : <Portrait avatar={avatar} />
  const style = { width: size, height: size, '--companion-side': side + 'px' } as CSSProperties
  return (
    <span className="companion" ref={target} style={style} data-activity={state}>
      {reduced || mode === 'static' ? portrait : (
        <PlayerBoundary fallback={portrait}>
          <Suspense fallback={portrait}>
            <Player avatar={avatar} state={state} size={side} visible={mode === 'active'} fallback={portrait} call={call} />
          </Suspense>
        </PlayerBoundary>
      )}
    </span>
  )
}
