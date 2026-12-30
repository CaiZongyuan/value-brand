import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  BloubBot, defineColor, defineExpression,
  type AvatarHandle, type ExpressionId, type RenderStatus, type StateId, type Theme,
} from '@meowsora/bloub-react'
import { Button } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import { avatars, type Activity, type Avatar } from './avatars'

const Bot = memo(BloubBot)
const coats = new Map(avatars.map(avatar => [avatar.shape, defineColor({
  name: avatar.en, body: avatar.light, eyes: '#4b291e',
  dark: { body: avatar.dark, eyes: '#4b291e' },
})]))
const buttonEyes = defineExpression({
  name: 'Bonbon', gap: 0.61, gaze: { yaw: 2, pitch: -2, roll: -4 },
  both: { width: 0.275, height: 0.335, oval: 1 }, motion: { amplitude: 0.85 },
})
const poses: Record<Activity, { state: StateId; expression?: ExpressionId }> = {
  idle: { state: 'idle' },
  listening: { state: 'listen' },
  thinking: { state: 'think' },
  speaking: { state: 'speak' },
  working: { state: 'work', expression: 'focus' },
  waiting: { state: 'listen', expression: 'curious' },
  error: { state: 'idle', expression: 'concern' },
  done: { state: 'idle', expression: 'smile' },
}

function theme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

type Props = { avatar: Avatar; state: Activity; size: number; visible: boolean; fallback: ReactNode; call?: boolean }

export default function Player({ avatar, state, size, visible, fallback, call }: Props) {
  useLocale()
  const bot = useRef<AvatarHandle>(null)
  const [palette, setPalette] = useState(theme)
  const [status, setStatus] = useState<RenderStatus>()
  const [plushFailed, setPlushFailed] = useState(false)
  const onPlushError = useCallback(() => setPlushFailed(true), [])
  const [resting, setResting] = useState(false)
  const [gesture, setGesture] = useState<{ action: Avatar['action'] }>()
  const touch = useRef(0)
  const failed = status === 'error' || status === 'unavailable' || plushFailed
  const ready = !failed && status === 'ready'

  useEffect(() => {
    const observer = new MutationObserver(() => setPalette(theme()))
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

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
  }, [visible, ready, avatar, state, gesture, palette, size])

  useEffect(() => {
    // Bloub ignores gestures until the child has applied paused=false.
    if (gesture) bot.current?.play(gesture.action)
  }, [gesture])

  if (failed) return fallback
  const pose = poses[state]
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
          const reactions = [avatar.action, 'wink', 'hop', 'tilt', 'laugh'] as const
          setGesture({ action: call ? reactions[touch.current++ % reactions.length] : avatar.action })
        }}
      >
        <Bot
          ref={bot}
          material="plush"
          size={size}
          shape={avatar.shape}
          color={coats.get(avatar.shape)}
          theme={palette}
          state={pose.state}
          expression={pose.expression ?? buttonEyes}
          paused={!visible || resting || status === 'lost'}
          onRenderStatus={setStatus}
          onMaterialError={onPlushError}
        />
      </Button>
    </>
  )
}
