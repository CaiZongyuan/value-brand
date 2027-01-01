import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Companion, useCompanion } from '../../packages/companion'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import type { NativeGarden } from '../../packages/contracts/native-chat'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { Button } from '../../packages/ui/controls'
import { Check, ChevronDown, ChevronRight, Moon, RefreshCw, Settings2, Sun, Sunrise, Sunset } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import { syncBars, usePreset } from './Preferences'
import { GardenPicker, Scenery } from './GardenPicker'
import { readScene, sceneForDay, selectedViews, type Scene } from './gardenScenes'
import { NativePage, type NativePageProps } from './useNativeChat'
import { petNames } from './NativeVoice'
import { createReader, isReading, localVoice } from './localSpeech'
import { useVoicePreferences } from './VoiceSettings'
import './garden.css'

const lights = {
  morning: { Icon: Sunrise, hour: 8, top: '#A7C8EE', bottom: '#F9FBFD' },
  golden: { Icon: Sun, hour: 16, top: '#EDC38F', bottom: '#FCFAF6' },
  dusk: { Icon: Sunset, hour: 18, top: '#D2A4C0', bottom: '#FBF9FC' },
  night: { Icon: Moon, hour: 21, top: '#121834', bottom: '#242A4B' },
}
type Light = keyof typeof lights
const phases = Object.keys(lights) as Light[]
type GardenChoice = Light | 'auto' | 'cycle'
export type GardenControls = NonNullable<ReturnType<typeof useGardenScene>> & {
  continueChat: () => void
  native?: NativePageProps & { prompts: NativeGarden['prompts']; choose(text: string): void }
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

export function useGardenScene(storageKey: string, obscured = false) {
  const preset = usePreset()
  const key = 'vb-garden:' + storageKey
  const [scene, setScene] = useState(() => readScene(key))
  const [choice, select] = useState<GardenChoice>('auto')
  const [cycle, setCycle] = useState<Light>('morning')
  const [env, update] = useState(environment)
  const layers = useMemo(() => sceneForDay(scene, env.now), [scene, env.now])
  const automatic = daylight(env.now.getHours(), env.dark)
  const mode = choice === 'cycle' && env.still ? 'auto' : choice
  const light = mode === 'cycle' ? cycle : mode === 'auto' ? automatic : mode
  const phase = layers.sky === 'stars' && mode === 'auto' ? 'night' : light
  function saveScene(next: Scene) {
    if (next.sky === 'stars' && choice !== 'auto' && choice !== 'night') select('night')
    setScene(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* session only */ }
  }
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
    root.dataset.light = phase
    if (!root.dataset.scene) syncBars()
    return () => { delete root.dataset.light }
  }, [preset, phase])
  return preset === 'garden' ? { ...env, mode, select, setCycle, light, phase, obscured, scene, layers, saveScene } : undefined
}

const idleAfter = 20_000

function useGardenMotion(enabled: boolean) {
  const landscape = useRef<HTMLDivElement>(null)
  const input = useRef<() => void>(null)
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
    input.current = wake
    wake()
    return () => {
      input.current = null
      events.abort()
      clearTimeout(timer)
    }
  }, [enabled, focused])
  function wakeFromNative() {
    if (!enabled || document.hidden) return
    // A native editor can take focus away from the WebView while the app stays in front.
    setFocused(true)
    input.current?.()
  }
  return { moving: enabled && focused && awake, visible: enabled && focused, landscape, wake: wakeFromNative }
}

function useGardenLight(controls: GardenControls, reduced: boolean, covered: boolean, picking: boolean) {
  const { mode, setCycle } = controls
  const still = controls.still || reduced
  const { moving: awake, visible, landscape, wake } = useGardenMotion(!still && !controls.hidden && !covered && !controls.obscured)
  const moving = awake && !picking
  useEffect(() => {
    if (mode !== 'cycle' || !moving) return
    const timer = setInterval(() => setCycle(current => phases[(phases.indexOf(current) + 1) % phases.length]), 5400)
    return () => clearInterval(timer)
  }, [mode, moving, setCycle])
  return { moving, still, visible: visible && !picking, previewMotion: awake, landscape, wake }
}

function useGardenGreeting(active: boolean, speak: boolean) {
  const [line, setLine] = useState('')
  const [greeted, setGreeted] = useState(false)
  const { service, speaker } = useVoicePreferences() ?? {}
  const locale = getLocale()
  useEffect(() => {
    if (!greeted) return
    const timer = window.setTimeout(() => setGreeted(false), 1150)
    return () => clearTimeout(timer)
  }, [greeted])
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
  return { line: greeted ? t('我在这儿呢。', 'I’m right here.') : line, greet: () => setGreeted(true) }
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
    <div className="garden-sun" data-light={phase} />
    {phase === 'night' && <div className="garden-night-stars" />}
  </>
}

type Props = {
  controls: GardenControls
  view: ViewProps
  room: Conversation
  header: HTMLElement
  loaded?: boolean
  latest?: Message['status']
  typing: boolean
  reduced: boolean
  covered: boolean
  notice?: string
  openProfile: (trigger: HTMLElement | null, followUps: boolean) => void
}

export function Garden({ controls, view, room, header, loaded = true, latest, typing, covered, reduced, notice, openProfile }: Props) {
  const { native, scene, layers, phase, mode, light, now } = controls
  const [picking, setPicking] = useState(false)
  const [lightOpen, setLightOpen] = useState(false)
  const { moving, still, visible, previewMotion, landscape, wake } = useGardenLight(controls, reduced, covered, picking)
  const pet = useCompanion()
  const { line: greetingLine, greet } = useGardenGreeting(!!pet && visible && !typing, scene.speak)
  function save(next: Scene) {
    controls.saveScene(next)
    setPicking(false)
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
  const day = now.toLocaleDateString(getLocale(), { month: 'long', day: 'numeric' })
  const weekday = now.toLocaleDateString(getLocale(), { weekday: 'long' })
  const date = day + ' · ' + weekday
  const displayDate = day + ' ' + weekday
  const name = view.profile.nickname || view.user.name
  const hello = greeting(name, mode === 'auto' ? now.getHours() : hour)
  const resume = latest && (latest === 'failed' ? t('回复未完成，查看对话', 'Reply incomplete · View chat') : t('继续主对话', 'Continue chat'))
  const statusTitle = notice ?? resume ?? t('继续主对话', 'Continue chat')
  const home: NativeGarden | undefined = native && {
    date, greeting: hello, phase, mode, moving, reduced: still,
    sky: layers.sky, views: selectedViews(layers.view), left: layers.left, right: layers.right, weather: layers.weather,
    pet: pet && petNames[pet.shape], petName: pet && t(pet.zh, pet.en), hint: greetingLine || undefined,
    notice, resume, prompts: native.prompts,
  }
  const handle: NativePageProps['handle'] = (action, showFull, close) => {
    if (!native || !home) return
    if (action.kind === 'edit' || action.kind === 'send' || action.kind === 'compose' || action.kind === 'refresh') {
      wake()
      return native.handle(action, showFull, close)
    }
    if (action.kind !== 'garden' || document.hidden) return
    wake()
    switch (action.op) {
      case 'wake': return
      case 'pet': return pet && greet()
      case 'light':
        if (action.mode !== 'cycle' || !still) controls.select(action.mode)
        return
      case 'prompt': {
        const prompt = home.prompts[action.index]
        if (prompt) native.choose(prompt.text)
        return
      }
      case 'continue':
        if (!resume) return
        close()
        return controls.continueChat()
      case 'style':
        close()
        return setPicking(true)
      case 'profile': case 'follow':
        close()
        return openProfile(null, action.op === 'follow')
      case 'topics':
        close()
        return native.route.topics()
      case 'newTopic':
        close()
        return native.route.newTopic()
    }
  }
  return <>
    {native && home && !picking && <NativePage {...native} view={{ ...native.view, home }} handle={handle} />}
    {!native && createPortal(<div ref={picking ? null : landscape} className="garden-landscape" data-light={phase}
      data-moving={moving || undefined} aria-hidden="true">
      <Sky phase={phase} moving={moving} />
      <Scenery layers={layers} />
      <div className="garden-veil" />
      <div className="air-grain garden-grain" />
    </div>, header)}
    <div className="garden-hero" data-moving={!native && moving || undefined} data-still={still || undefined}>
      <div className="garden-intro">
        {!native && <div className="garden-date-row">
        <Popover open={lightOpen} onOpenChange={setLightOpen} presentation="auto">
          <PopoverTrigger className="garden-date" aria-label={label} aria-description={choices[phase] + ' · ' + displayDate + ' · ' + choices[mode]}>
            <Icon size={15} /><span>{choices[phase]} · {displayDate}</span><ChevronDown size={14} />
          </PopoverTrigger>
          <PopoverContent className="garden-light-panel air-petal-strong" align="start" sideOffset={8} collisionPadding={12}>
            <div className="garden-light-head">
              <PopoverTitle>{label}</PopoverTitle>
              <span className="garden-light-now">{t('现在 · ', 'Now · ')}{choices[phase]}</span>
            </div>
            <RadioGroup<GardenChoice> className="garden-light-group" aria-label={label} value={mode}
              onValueChange={(value, details) => {
                if (!value) return
                controls.select(value)
                if (details.source !== 'keyboard') setLightOpen(false)
              }}>
              <div className="garden-light-tiles">
                {phases.map(value => (
                  <Radio key={value} value={value} className="garden-light-tile" data-phase={value} data-current={phase === value || undefined}>
                    <span className="garden-light-swatch" data-phase={value} aria-hidden="true">
                      {value === 'night' && <><i /><i /><i /></>}
                    </span>
                    <span className="garden-light-name">
                      <span>{choices[value]}</span>
                      {phase === value && <small>{t(' · 现在', ' · Now')}</small>}
                    </span>
                  </Radio>
                ))}
              </div>
              <div className="garden-light-modes">
                <Radio value="auto" className="garden-light-option">
                  <Sun size={18} />
                  <span>{choices.auto}</span>
                  {mode === 'auto' && <Check size={16} />}
                </Radio>
                {!still && (
                  <Radio value="cycle" className="garden-light-option">
                    <RefreshCw size={18} />
                    <span>{choices.cycle}</span>
                    {mode === 'cycle' ? <Check size={16} /> : <small>{t('依次换景', 'Rotate scenes')}</small>}
                  </Radio>
                )}
              </div>
            </RadioGroup>
            <Button variant="plain" className="garden-style-entry air-petal"
              aria-label={t('装扮花园', 'Style your garden')}
              aria-description={t('天气、天空、远景和花枝', 'Weather, sky, views and flowers')}
              aria-haspopup="dialog"
              onClick={() => { setLightOpen(false); setPicking(true) }}>
              <Settings2 size={18} />
              <span>
                <strong>{t('装扮花园', 'Style your garden')}</strong>
                <small>{t('天气、天空、远景和花枝', 'Weather, sky, views and flowers')}</small>
              </span>
              <ChevronRight size={16} />
            </Button>
          </PopoverContent>
        </Popover>
        </div>}
        {!native && <h1 key={phase}>{hello}</h1>}
        <div className="garden-links">
          {!native && loaded && <Button variant="plain" className="garden-status-chip air-petal"
            onClick={event => notice ? openProfile(event.currentTarget, true) : controls.continueChat()}>
            {notice && <span className="air-pollen-dot" aria-hidden="true" />}
            <span>{statusTitle}</span>
            <ChevronRight size={15} />
          </Button>}
          <span className="garden-proposal" style={{ display: 'contents' }}>
            <GroupProposal {...view} roomId={room.id} reviewInChat={controls.continueChat} />
          </span>
        </div>
      </div>
      {!native && <div className="garden-companion">
        <span className="garden-halo" aria-hidden="true" />
        {greetingLine && <span className="garden-greeting air-petal-strong">{greetingLine}</span>}
        <Companion size="hero" state={typing ? 'listening' : greetingLine ? 'done' : 'idle'} reduced={!visible} fallback={<Bloom />} />
      </div>}
    </div>
    {picking && createPortal(<GardenPicker scene={scene} now={now} light={light} save={save} pet={pet?.image}
      moving={previewMotion} close={() => setPicking(false)} />, document.body)}
  </>
}
