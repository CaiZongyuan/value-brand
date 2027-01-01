import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { gardens } from './gardenScenes'
import { Scenery } from './GardenScenery'
import { syncBars, usePreset } from './Preferences'
import './garden.css'

type Light = 'morning' | 'golden' | 'dusk' | 'night'

const skyTop: Record<Light, string> = {
  morning: '#A7C8EE',
  golden: '#EDC38F',
  dusk: '#D2A4C0',
  night: '#121834',
}

function daylight(hour: number, dark: boolean): Light {
  if (dark || hour < 5 || hour >= 20) return 'night'
  if (hour < 15) return 'morning'
  if (hour < 18) return 'golden'
  return 'dusk'
}

function readEnvironment() {
  return {
    hour: new Date().getHours(),
    dark: document.documentElement.dataset.theme === 'dark',
    still: typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    hidden: document.hidden,
  }
}

const idleAfter = 20_000

export function LoginGarden() {
  const preset = usePreset()
  const stage = useRef<HTMLDivElement>(null)
  const [env, setEnv] = useState(readEnvironment)
  const [focused, setFocused] = useState(true)
  const [awake, setAwake] = useState(true)
  const phase = daylight(env.hour, env.dark)
  const moving = preset === 'garden' && !env.still && !env.hidden && focused && awake

  useEffect(() => {
    if (preset !== 'garden') return
    const motion = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    let timer: number | undefined
    function sync() {
      clearTimeout(timer)
      setEnv(readEnvironment())
      const next = new Date()
      next.setMinutes(60, 0, 0)
      if (!document.hidden) timer = window.setTimeout(sync, Math.max(1000, next.getTime() - Date.now()))
    }
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pageshow', sync)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    motion?.addEventListener?.('change', sync)
    sync()
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pageshow', sync)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      motion?.removeEventListener?.('change', sync)
    }
  }, [preset])

  useEffect(() => {
    if (preset !== 'garden' || env.still || env.hidden || !focused) return
    const events = new AbortController()
    const options = { signal: events.signal, passive: true, capture: true }
    let timer: number | undefined
    let lastInput = performance.now()
    function checkIdle() {
      const remaining = idleAfter - (performance.now() - lastInput)
      if (remaining > 0) timer = window.setTimeout(checkIdle, remaining)
      else {
        timer = undefined
        setAwake(false)
      }
    }
    function wake() {
      lastInput = performance.now()
      if (timer !== undefined) return
      setAwake(true)
      timer = window.setTimeout(checkIdle, idleAfter)
    }
    function drift(event: PointerEvent) {
      wake()
      const el = stage.current
      if (!el) return
      const x = Math.round((event.clientX / Math.max(1, window.innerWidth) - .5) * 24)
      const y = Math.round((event.clientY / Math.max(1, window.innerHeight) - .5) * 12)
      el.style.setProperty('--drift-x', x + 'px')
      el.style.setProperty('--drift-y', y + 'px')
    }
    window.addEventListener('pointerdown', drift, options)
    window.addEventListener('pointermove', drift, options)
    for (const event of ['keydown', 'input', 'wheel']) window.addEventListener(event, wake, options)
    wake()
    return () => {
      events.abort()
      clearTimeout(timer)
    }
  }, [preset, env.still, env.hidden, focused])

  useLayoutEffect(() => {
    if (preset !== 'garden') return
    const root = document.documentElement
    root.dataset.light = phase
    syncBars(skyTop[phase], phase === 'night')
    return () => {
      delete root.dataset.light
      syncBars()
    }
  }, [preset, phase])

  if (preset !== 'garden') return <div className="vb-login-photo" aria-hidden="true" />
  return (
    <div
      ref={stage}
      className="vb-login-photo vb-login-stage"
      data-light={phase}
      data-moving={moving || undefined}
      aria-hidden="true"
    >
      <div className="garden-layer" data-light={phase} />
      <div className="garden-sun" data-light={phase} />
      {phase === 'night' && <div className="garden-night-stars" />}
      <Scenery layers={gardens.calm} />
      <div className="garden-veil" />
      <div className="air-grain garden-grain" />
    </div>
  )
}
