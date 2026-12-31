import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Menu, MenuContent, MenuItemIndicator, MenuRadioGroup, MenuRadioItem, MenuTrigger } from '@ui-sdk/react/menu'
import { Companion, useCompanion } from '../../packages/companion'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import type { NativeGarden } from '../../packages/contracts/native-chat'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { Button, IconButton } from '../../packages/ui/controls'
import { Check, ChevronDown, ChevronRight, Clock3, Moon, RefreshCw, Settings2, Sun, Sunrise, Sunset } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import { syncBars, usePreset } from './Preferences'
import { GardenPicker, Scenery } from './GardenPicker'
import { readScene, sceneForDay, selectedViews, type Scene } from './gardenScenes'
import { NativePage, type NativePageProps } from './useNativeChat'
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
const petNames = { flower: 'bonbon', droplet: 'dew', spark: 'iris', octopus: 'coral' } as const
type GardenChoice = Light | 'auto' | 'cycle'
export type GardenControls = NonNullable<ReturnType<typeof useGardenScene>> & {
  storageKey?: string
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
  const [cycle, setCycle] = useState<Light>('morning')
  const still = controls.still || reduced
  const { moving: awake, visible, landscape, wake } = useGardenMotion(!still && !controls.hidden && !covered && !controls.obscured)
  const moving = awake && !picking
  const mode = controls.choice === 'cycle' && still ? 'auto' : controls.choice
  const phase = mode === 'cycle' ? cycle : controls.light
  useEffect(() => {
    if (mode !== 'cycle' || !moving) return
    const timer = setInterval(() => setCycle(current => phases[(phases.indexOf(current) + 1) % phases.length]), 5400)
    return () => clearInterval(timer)
  }, [mode, moving])
  return { phase, mode, moving, still, visible: visible && !picking, previewMotion: awake, now: controls.now, landscape, wake }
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
  openProfile: (trigger: HTMLElement | null, followUps: boolean) => void
}

export function Garden({ controls, view, room, header, latest, typing, covered, reduced, notice, openProfile }: Props) {
  const key = 'vb-garden:' + (controls.storageKey ?? view.user.id)
  const { native } = controls
  const [scene, setScene] = useState(() => readScene(key))
  const [picking, setPicking] = useState(false)
  const { phase: light, mode, moving, still, visible, previewMotion, now, landscape, wake } = useGardenLight(controls, reduced, covered, picking)
  const layers = useMemo(() => sceneForDay(scene, now), [scene, now])
  const phase = layers.sky === 'stars' && mode === 'auto' ? 'night' : light
  const pet = useCompanion()
  const { line: greetingLine, greet } = useGardenGreeting(!!pet && visible && !typing, scene.speak)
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
  const hello = greeting(name, mode === 'auto' ? now.getHours() : hour)
  const resume = latest && (latest === 'failed' ? t('回复未完成，查看对话', 'Reply incomplete · View chat') : t('继续主对话', 'Continue chat'))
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
    </div>, header)}
    <div className="garden-hero" data-moving={!native && moving || undefined} data-still={still || undefined}>
      <div className="garden-intro">
        {!native && <div className="garden-date-row">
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
        </div>}
        {!native && <h1 key={phase}>{hello}</h1>}
        <div className="garden-links">
          {!native && notice && <Button variant="plain" onClick={event => openProfile(event.currentTarget, true)}>
            {notice}<ChevronRight size={16} />
          </Button>}
          <span className="garden-proposal" style={{ display: 'contents' }}>
            <GroupProposal {...view} roomId={room.id} reviewInChat={controls.continueChat} />
          </span>
          {!native && resume && <Button variant="plain" onClick={controls.continueChat}>
            {resume}
            <ChevronRight size={16} />
          </Button>}
        </div>
      </div>
      {!native && <div className="garden-companion">
        {greetingLine && <span className="garden-greeting">{greetingLine}</span>}
        <Companion size="hero" state={typing ? 'listening' : greetingLine ? 'done' : 'idle'} reduced={!visible} fallback={<Bloom />} />
      </div>}
    </div>
    {picking && createPortal(<GardenPicker scene={scene} now={now} light={light} save={save} pet={pet?.image}
      moving={previewMotion} close={() => setPicking(false)} />, document.body)}
  </>
}
