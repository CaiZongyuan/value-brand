import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BloubBot, type AvatarHandle, type RenderStatus, type StateId, type Theme } from '@meowsora/bloub-react'
import { Button } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import type { Activity, Avatar } from './avatars'

const Bot = memo(BloubBot)
const states = {
  idle: 'idle', listening: 'listen', thinking: 'think', speaking: 'speak',
} satisfies Record<Activity, StateId>

function theme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function useDisplay(size: number) {
  const [palette, setPalette] = useState(theme)
  const [density, setDensity] = useState(window.devicePixelRatio || 1)
  useEffect(() => {
    const observer = new MutationObserver(() => setPalette(theme()))
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    const resolution = window.matchMedia('(resolution: ' + density + 'dppx)')
    const resize = () => setDensity(window.devicePixelRatio || 1)
    resolution.addEventListener('change', resize)
    return () => {
      observer.disconnect()
      resolution.removeEventListener('change', resize)
    }
  }, [density])

  // Bloub sizes its buffer from the actual canvas bounds and device pixel ratio.
  const side = Math.max(1, Math.min(size, Math.floor(192 / Math.max(1, density))))
  return { palette, side }
}

type Props = { avatar: Avatar; state: Activity; size: number; visible: boolean; fallback: ReactNode }

export default function Player({ avatar, state, size, visible, fallback }: Props) {
  useLocale()
  const bot = useRef<AvatarHandle>(null)
  const { palette, side } = useDisplay(size)
  const [status, setStatus] = useState<RenderStatus>()
  const [resting, setResting] = useState(false)
  const [gesture, setGesture] = useState<{ action: Avatar['action'] }>()
  const ready = status === 'ready'

  useEffect(() => {
    if (!visible || !ready) return
    setResting(false)
    // V3 owns the frame loop. Bound each burst on both slow and high-refresh displays.
    const deadline = performance.now() + (state === 'idle' ? 1600 : 3200)
    let frames = 0
    let id = requestAnimationFrame(tick)
    function tick(time: number) {
      if (++frames >= 144 || time >= deadline) setResting(true)
      else id = requestAnimationFrame(tick)
    }
    return () => cancelAnimationFrame(id)
  }, [visible, ready, avatar, state, gesture])

  useLayoutEffect(() => {
    if (gesture) bot.current?.play(gesture.action)
  }, [gesture])

  if (status === 'error' || status === 'unavailable') return fallback
  const name = t(avatar.zh, avatar.en)
  const label = t('摸摸' + name, 'Pet ' + name)
  return (
    <>
      {!ready && fallback}
      <Button
        variant="plain"
        className="companion-pet"
        aria-label={label}
        title={label}
        disabled={!ready}
        aria-hidden={!ready}
        onClick={() => {
          setResting(false)
          setGesture({ action: avatar.action })
        }}
      >
        <Bot
          ref={bot}
          material="flat"
          size={side}
          shape={avatar.shape}
          color={avatar[palette]}
          theme={palette}
          state={states[state]}
          paused={!visible || resting || status === 'lost'}
          onRenderStatus={setStatus}
        />
      </Button>
    </>
  )
}
