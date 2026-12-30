import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Menu, MenuContent, MenuItemIndicator, MenuRadioGroup, MenuRadioItem, MenuTrigger } from '@ui-sdk/react/menu'
import { Companion, useCompanion } from '../../packages/companion'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { Button, IconButton } from '../../packages/ui/controls'
import { Check, ChevronDown, ChevronRight, Clock3, Moon, RefreshCw, Settings2, Sun, Sunrise, Sunset } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import { syncBars, usePreset } from './Preferences'
import { GardenPicker, Scenery } from './GardenPicker'
import { readScene, shuffleScene, type Scene } from './gardenScenes'
import { createReader, isReading, localVoice } from './localSpeech'
import { useVoicePreferences } from './VoiceSettings'
import './garden.css'

const lights = {
  morning: { Icon: Sunrise, hour: 8, top: '#a4c9e8', bottom: '#9fb695' },
  golden: { Icon: Sun, hour: 16, top: '#edd2a6', bottom: '#7b8849' },
  dusk: { Icon: Sunset, hour: 18, top: '#cc9eaf', bottom: '#796879' },
  night: { Icon: Moon, hour: 21, top: '#1b2035', bottom: '#090e19' },
}
type Light = keyof typeof lights
const phases = Object.keys(lights) as Light[]
type GardenChoice = Light | 'auto' | 'cycle'
export type GardenControls = NonNullable<ReturnType<typeof useGardenScene>> & {
  storageKey?: string
  continueChat: () => void
}

export function greeting(name: string, hour = new Date().getHours()) {
  if (hour < 5 || hour >= 23) return t('夜深了，', 'Good to see you, ') + name
  if (hour < 11) return t('早上好，', 'Good morning, ') + name
  if (hour < 14) return t('中午好，', 'Hello, ') + name
  if (hour < 18) return t('下午好，', 'Good afternoon, ') + name
  if (hour < 20) return t('傍晚好，', 'Good evening, ') + name
  return t('晚上好，', 'Good evening, ') + name
}

function daylight(hour: number, dark: boolean): Light {
  if (dark || hour < 5 || hour >= 20) return 'night'
  if (hour < 15) return 'morning'
  if (hour < 18) return 'golden'
  return 'dusk'
}

function environment() {
  return {
    now: new Date(),
    dark: document.documentElement.dataset.theme === 'dark',
    still: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    hidden: document.hidden,
  }
}

export function useGardenScene(obscured = false) {
  const preset = usePreset()
  const [choice, select] = useState<GardenChoice>('auto')
  const [env, update] = useState(environment)
  const automatic = daylight(env.now.getHours(), env.dark)
  const light = choice === 'auto' || choice === 'cycle' ? automatic : choice
  useEffect(() => {
    if (preset === 'classic') return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let timer: number
    function sync() {
      clearTimeout(timer)
      update(environment())
      const next = new Date()
      next.setMinutes(60, 0, 0)
      if (!document.hidden) timer = window.setTimeout(sync, next.getTime() - Date.now())
    }
    const theme = new MutationObserver(sync)
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pageshow', sync)
    motion.addEventListener('change', sync)
    sync()
    return () => {
      clearTimeout(timer)
      theme.disconnect()
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pageshow', sync)
      motion.removeEventListener('change', sync)
    }
  }, [preset])
  useLayoutEffect(() => {
    if (preset === 'classic') return
    const root = document.documentElement
    root.dataset.light = light
    if (!root.dataset.scene) syncBars()
    return () => { delete root.dataset.light }
  }, [preset, light])
  return preset === 'garden' ? { ...env, choice, select, light, obscured } : undefined
}

const idleAfter = 20_000

function useGardenMotion(enabled: boolean) {
  const landscape = useRef<HTMLDivElement>(null)
  const [awake, setAwake] = useState(true)
  const [focused, setFocused] = useState(true)
  useEffect(() => {
    const focus = () => setFocused(true)
    const blur = () => setFocused(false)
    window.addEventListener('focus', focus)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('focus', focus)
      window.removeEventListener('blur', blur)
    }
  }, [])
  useEffect(() => {
    if (!enabled || !focused) return
    const events = new AbortController()
    const options = { signal: events.signal, passive: true, capture: true }
    let timer: number | undefined
    let lastInput: number
    function sleep() {
      clearTimeout(timer)
      timer = undefined
      setAwake(false)
    }
    function checkIdle() {
      const remaining = idleAfter - (performance.now() - lastInput)
      if (remaining > 0) timer = window.setTimeout(checkIdle, remaining)
      else sleep()
    }
    function wake() {
      lastInput = performance.now()
      if (timer !== undefined) return
      setAwake(true)
      timer = window.setTimeout(checkIdle, idleAfter)
    }
    function drift(event: PointerEvent) {
      wake()
      const layer = landscape.current
      if (!layer) return
      const x = Math.round((event.clientX / window.innerWidth - .5) * 28)
      const y = Math.round((event.clientY / window.innerHeight - .5) * 14)
      layer.style.setProperty('--drift-x', x + 'px')
      layer.style.setProperty('--drift-y', y + 'px')
    }
    window.addEventListener('pointerdown', drift, options)
    window.addEventListener('pointermove', drift, options)
    for (const event of ['keydown', 'input', 'wheel']) window.addEventListener(event, wake, options)
    wake()
    return () => {
      events.abort()
      clearTimeout(timer)
    }
  }, [enabled, focused])
  return { moving: enabled && focused && awake, visible: enabled && focused, landscape }
}

function useGardenLight(controls: GardenControls, reduced: boolean, covered: boolean, picking: boolean) {
  const [cycle, setCycle] = useState<Light>('morning')
  const still = controls.still || reduced
  const { moving: awake, visible, landscape } = useGardenMotion(!still && !controls.hidden && !covered && !controls.obscured)
  const moving = awake && !picking
  const mode = controls.choice === 'cycle' && still ? 'auto' : controls.choice
  const phase = mode === 'cycle' ? cycle : controls.light
  useEffect(() => {
    if (mode !== 'cycle' || !moving) return
    const timer = setInterval(() => setCycle(current => phases[(phases.indexOf(current) + 1) % phases.length]), 5400)
    return () => clearInterval(timer)
  }, [mode, moving])
  return { phase, mode, moving, still, visible: visible && !picking, previewMotion: awake, now: controls.now, landscape }
}

function useGardenGreeting(active: boolean, speak: boolean) {
  const [line, setLine] = useState('')
  const { service, speaker } = useVoicePreferences() ?? {}
  const locale = getLocale()
  useEffect(() => {
    if (!active) return
    const lines = [t('今天想聊点什么？', 'What’s on your mind?'), t('一起伸个懒腰吧。', 'Let’s stretch a little.'),
      t('我在这儿呢。', 'I’m right here.'), t('要不要歇一会儿？', 'Time for a little break?')]
    let index = Math.floor(Math.random() * lines.length)
    let clear: number | undefined
    let reader: ReturnType<typeof createReader> | undefined
    let timer = window.setTimeout(greet, 9500)
    function greet() {
      timer = window.setTimeout(greet, 42000 + Math.random() * 18000)
      if (isReading() || document.hidden || document.querySelector('[role="dialog"], .vb-voice-row, .vb-phone-feedback, textarea:focus')) return
      const text = lines[index++ % lines.length]
      setLine(text)
      clear = window.setTimeout(() => setLine(''), 3300)
      if (speak && (service?.onDevice || localVoice(text))) {
        reader = createReader(() => {}, () => {}, { service: service?.onDevice ? service : undefined, speaker })
        reader.update(text, true)
      }
    }
    return () => {
      clearTimeout(timer)
      clearTimeout(clear)
      reader?.stop()
      setLine('')
    }
  }, [active, speak, service, speaker, locale])
  return line
}

function Sky({ phase, moving }: { phase: Light; moving: boolean }) {
  const [previous, setPrevious] = useState(phase)
  const fade = moving && phase !== previous
  useEffect(() => {
    if (!moving) setPrevious(phase)
  }, [moving, phase])
  return <>
    {fade && <div className="garden-layer" data-light={previous} />}
    <div key={phase} className="garden-layer" data-light={phase} data-fade={fade || undefined}
      onAnimationEnd={() => setPrevious(phase)} />
  </>
}

type Props = {
  controls: GardenControls
  view: ViewProps
  room: Conversation
  header: HTMLElement
  latest?: Message['status']
  typing: boolean
  reduced: boolean
  covered: boolean
  notice?: string
  follow: (trigger: HTMLElement) => void
}

export function Garden({ controls, view, room, header, latest, typing, covered, reduced, notice, follow }: Props) {
  const key = 'vb-garden:' + (controls.storageKey ?? view.user.id)
  const [scene, setScene] = useState(() => readScene(key))
  const [picking, setPicking] = useState(false)
  const { phase: light, mode, moving, still, visible, previewMotion, now, landscape } = useGardenLight(controls, reduced, covered, picking)
  const day = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000
  const layers = scene.daily ? shuffleScene(Math.imul(day, 2654435761)) : scene
  const phase = layers.sky === 'stars' && mode === 'auto' ? 'night' : light
  const pet = useCompanion()
  const greetingLine = useGardenGreeting(!!pet && visible && !typing, scene.speak)
  function save(next: Scene) {
    if (next.sky === 'stars' && controls.choice !== 'auto' && controls.choice !== 'night') controls.select('night')
    setScene(next)
    setPicking(false)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* session only */ }
  }
  const { Icon, hour, top, bottom } = lights[phase]
  useLayoutEffect(() => {
    document.documentElement.dataset.scene = phase
    if (covered) syncBars()
    else syncBars(top, phase === 'night', bottom)
    return () => { delete document.documentElement.dataset.scene }
  }, [phase, top, bottom, covered])
  useLayoutEffect(() => () => syncBars(), [])
  const label = t('花园光线', 'Garden light')
  const choices = {
    auto: t('跟随时间', 'Time of day'), morning: t('清晨', 'Morning'), golden: t('金色时刻', 'Golden hour'),
    dusk: t('暮色', 'Dusk'), night: t('夜晚', 'Night'), cycle: t('循环播放', 'Cycle through scenes'),
  }
  const date = now.toLocaleDateString(getLocale(), { month: 'long', day: 'numeric' })
    + ' · ' + now.toLocaleDateString(getLocale(), { weekday: 'long' })
  const name = view.profile.nickname || view.user.name
  return <>
    {createPortal(<div ref={landscape} className="garden-landscape" data-light={phase}
      data-moving={moving || undefined} aria-hidden="true">
      <Sky phase={phase} moving={moving} />
      <Scenery layers={layers} />
    </div>, header)}
    <div className="garden-hero" data-moving={moving || undefined} data-still={still || undefined}>
      <div className="garden-intro">
        <div className="garden-date-row">
        <Menu>
          <MenuTrigger className="garden-date" aria-label={label} aria-description={date + ' · ' + choices[mode]}>
            <Icon size={18} /><span>{date}</span><ChevronDown size={14} />
          </MenuTrigger>
          <MenuContent className="garden-light-menu" align="start" sideOffset={4} collisionPadding={12}>
            <MenuRadioGroup<GardenChoice> aria-label={label} value={mode} onValueChange={controls.select}>
              {(Object.keys(choices) as GardenChoice[]).map(value => {
                if (still && value === 'cycle') return null
                const Mark = value === 'auto' ? Clock3 : value === 'cycle' ? RefreshCw : lights[value].Icon
                return <MenuRadioItem key={value} value={value} closeOnSelect>
                  <Mark size={17} />{choices[value]}<MenuItemIndicator><Check size={16} /></MenuItemIndicator>
                </MenuRadioItem>
              })}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
        <IconButton aria-label={t('装扮花园', 'Style your garden')} aria-haspopup="dialog" onClick={() => setPicking(true)}>
          <Settings2 size={17} />
        </IconButton>
        </div>
        <h1 key={phase}>{greeting(name, mode === 'auto' ? now.getHours() : hour)}</h1>
        <div className="garden-links">
          {notice && <Button variant="plain" onClick={event => follow(event.currentTarget)}>
            {notice}<ChevronRight size={16} />
          </Button>}
          <GroupProposal {...view} roomId={room.id} reviewInChat={controls.continueChat} />
          {latest && <Button variant="plain" onClick={controls.continueChat}>
            {latest === 'failed' ? t('回复未完成，查看对话', 'Reply incomplete · View chat') : t('继续主对话', 'Continue chat')}
            <ChevronRight size={16} />
          </Button>}
        </div>
      </div>
      <div className="garden-companion">
        {greetingLine && <span className="garden-greeting">{greetingLine}</span>}
        <Companion size="hero" state={typing ? 'listening' : greetingLine ? 'done' : 'idle'} reduced={!visible} fallback={<Bloom />} />
      </div>
    </div>
    {picking && createPortal(<GardenPicker scene={{ ...scene, ...layers }} light={light} save={save} pet={pet?.image}
      moving={previewMotion} close={() => setPicking(false)} />, document.body)}
  </>
}
