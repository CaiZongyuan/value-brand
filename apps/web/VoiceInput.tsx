import { useEffect, useEffectEvent, useRef, useState, type PointerEvent as ReactPointer, type RefObject } from 'react'
import { platform } from '../mobile/bridge'
import { t } from '../../packages/ui/i18n'

const supportsShortcut = platform === 'web' || platform === 'desktop'
const holdMs = 320

export function useDictationGesture(input: RefObject<HTMLTextAreaElement | null>, enabled: boolean, active: boolean,
  start: () => void, finish: () => void, cancel: () => void) {
  const press = useRef<{ key: number | 'keyboard'; time: number }>(null)
  const begin = useEffectEvent((event: KeyboardEvent) => {
    if (!enabled || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey || !event.altKey) return
    if (event.code !== 'KeyS' && event.key.toLowerCase() !== 's') return
    const target = document.activeElement
    if (target !== input.current && target?.closest('input, textarea, select, [contenteditable=true]')) return
    if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) return
    event.preventDefault()
    if (event.repeat || press.current) return
    if (active) return finish()
    press.current = { key: 'keyboard', time: performance.now() }
    start()
  })
  const release = useEffectEvent((key: number | 'keyboard', lost = false) => {
    const held = press.current
    if (held?.key !== key) return
    press.current = null
    if (lost) cancel()
    else if (performance.now() - held.time >= holdMs) finish()
  })
  useEffect(() => {
    if (!supportsShortcut || !enabled) return
    function keyUp(event: KeyboardEvent) {
      if (event.code === 'KeyS' || event.key.toLowerCase() === 's' || event.key === 'Alt') release('keyboard')
    }
    function up(event: PointerEvent) { release(event.pointerId, event.type === 'pointercancel') }
    function blur() {
      if (press.current) release(press.current.key, true)
    }
    window.addEventListener('keydown', begin)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    window.addEventListener('blur', blur)
    return () => {
      press.current = null
      window.removeEventListener('keydown', begin)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [enabled])
  return {
    'aria-keyshortcuts': supportsShortcut ? 'Alt+S' : undefined,
    title: supportsShortcut ? t('听写 · 按住 Alt + S 说话，或轻按开始和结束', 'Dictate · Hold Alt + S to talk, or tap to start and finish') : undefined,
    onPointerDown(event: ReactPointer<HTMLButtonElement>) {
      if (!supportsShortcut || !enabled || event.button !== 0 || event.isPrimary === false || press.current) return
      press.current = { key: event.pointerId, time: performance.now() }
      start()
    },
  }
}

export function VoiceWave({ energy, reduced }: { energy: RefObject<number>; reduced: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const surface = canvas.current
    if (!surface || reduced || typeof CanvasRenderingContext2D === 'undefined') return
    const ctx = surface.getContext('2d')
    if (!ctx) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let amplitude = 0
    let last = 0
    let phase = 0
    const draw = (time: number) => {
      if (motion.matches) return
      frame = requestAnimationFrame(draw)
      if (time - last < 30) return
      if (last && energy.current === 0 && amplitude === 0) return
      const delta = Math.min(100, time - last)
      last = time
      const target = energy.current
      amplitude += (target - amplitude) * (1 - Math.exp(-delta / (target > amplitude ? 65 : 240)))
      if (amplitude < .002 && !target) amplitude = 0
      phase += delta * (.002 + amplitude * .005)
      const width = surface.width
      const middle = surface.height / 2
      ctx.clearRect(0, 0, width, middle * 2)
      for (let i = 0; i < 3; i++) {
        ctx.beginPath()
        for (let x = 0; x <= width; x += 3) {
          const p = x / width
          const taper = Math.sin(p * Math.PI) ** 2
          const drift = .7 + .3 * Math.sin(p * 12 + phase * .5 + i)
          const y = Math.sqrt(amplitude) * middle * taper * drift * Math.sin(p * 22 - phase + i * 1.35)
          ctx.lineTo(x, middle + y)
        }
        ctx.lineWidth = i ? 2 : 3
        ctx.globalAlpha = 1 - i * .25
        ctx.stroke()
      }
    }
    const reset = () => {
      cancelAnimationFrame(frame)
      last = 0
      const style = getComputedStyle(surface)
      const gradient = ctx.createLinearGradient(0, 0, surface.width, 0)
      gradient.addColorStop(0, 'transparent')
      gradient.addColorStop(.23, style.color)
      gradient.addColorStop(.5, style.getPropertyValue('--voice-center').trim() || style.color)
      gradient.addColorStop(.77, style.color)
      gradient.addColorStop(1, 'transparent')
      ctx.strokeStyle = gradient
      if (!motion.matches) frame = requestAnimationFrame(draw)
    }
    reset()
    motion.addEventListener('change', reset)
    return () => {
      cancelAnimationFrame(frame)
      motion.removeEventListener('change', reset)
    }
  }, [energy, reduced])
  return <canvas className="vb-voice-wave" width="600" height="64" ref={canvas} aria-hidden="true" />
}

export function Elapsed() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const started = performance.now()
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [])
  return <span className="vb-voice-elapsed" aria-hidden="true">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
}
