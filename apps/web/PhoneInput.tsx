import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import Keyboard from 'kubai-icons-react/line/icons/keyboard'
import Mic from 'kubai-icons-react/line/icons/mic'
import { platform } from '../mobile/bridge'
import { Button, IconButton } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import './phone-input.css'

type Action = 'send' | 'edit' | 'cancel'
type Touch = { id: number; x: number; y: number; timer: ReturnType<typeof setTimeout>; active: boolean }

export function usePhoneLayout() {
  const [query] = useState(() => window.matchMedia('(max-width: 800px) and (pointer: coarse)'))
  const [compact, setCompact] = useState(query.matches)
  useEffect(() => {
    const sync = () => setCompact(query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [query])
  return platform === 'android' || platform === 'ios' || (platform === 'web' && compact)
}

function actionFor(touch: Touch, x: number, y: number, send: boolean): Action {
  if (touch.y - y >= 48) return 'cancel'
  return !send || x - touch.x >= 56 ? 'edit' : 'send'
}

export function usePhoneInput({ input, enabled, canSend, start, finish, cancel, initialVoiceMode }: {
  input: RefObject<HTMLTextAreaElement | null>
  enabled: boolean
  initialVoiceMode?: boolean
  canSend: boolean
  start: () => void
  finish: (send: boolean) => void
  cancel: () => void
}) {
  const [voiceMode, setVoiceMode] = useState(enabled && !!initialVoiceMode)
  const [action, setAction] = useState<Action>()
  const touch = useRef<Touch>(null)
  const focus = useRef(false)
  const recording = action !== undefined
  useLayoutEffect(() => {
    if (focus.current && !voiceMode && !recording) {
      focus.current = false
      input.current?.focus()
    }
  }, [voiceMode, recording, input])

  function keyboard() {
    focus.current = true
    setVoiceMode(false)
  }
  const reset = useCallback(() => {
    clearTimeout(touch.current?.timer)
    touch.current = null
    setAction(undefined)
  }, [])
  const abandon = useCallback(() => {
    if (touch.current?.active) cancel()
    reset()
  }, [cancel, reset])
  useEffect(() => {
    if (!enabled) return reset()
    window.addEventListener('blur', abandon)
    window.addEventListener('pagehide', abandon)
    document.addEventListener('visibilitychange', abandon)
    return () => {
      clearTimeout(touch.current?.timer)
      window.removeEventListener('blur', abandon)
      window.removeEventListener('pagehide', abandon)
      document.removeEventListener('visibilitychange', abandon)
    }
  }, [enabled, reset, abandon])

  const gestures = {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!enabled || touch.current || event.button !== 0 || event.isPrimary === false) return
      const { pointerId: id, clientX: x, clientY: y } = event
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(id)
      const timer = setTimeout(() => {
        if (touch.current?.id !== id) return
        touch.current.active = true
        setAction(canSend ? 'send' : 'edit')
        start()
      }, 280)
      touch.current = { id, x, y, timer, active: false }
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const held = touch.current
      if (!held || held.id !== event.pointerId) return
      if (held.active) setAction(actionFor(held, event.clientX, event.clientY, canSend))
      else if (Math.hypot(event.clientX - held.x, event.clientY - held.y) > 14) reset()
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const held = touch.current
      if (!held || held.id !== event.pointerId) return
      reset()
      if (!held.active) {
        if (!voiceMode) input.current?.focus()
        return
      }
      const choice = actionFor(held, event.clientX, event.clientY, canSend)
      if (choice === 'cancel') return cancel()
      if (choice === 'edit') keyboard()
      finish(choice === 'send')
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (touch.current?.id === event.pointerId) abandon()
    },
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (touch.current?.id === event.pointerId) abandon()
    },
    onContextMenu(event: React.MouseEvent) { event.preventDefault() },
  }
  const switcher = <IconButton data-ui-round="" disabled={!enabled || recording}
    aria-label={voiceMode ? t('切换键盘输入', 'Switch to keyboard') : t('切换语音输入', 'Switch to voice input')}
    onClick={() => {
      if (voiceMode) keyboard()
      else {
        input.current?.blur()
        setVoiceMode(true)
      }
    }}>{voiceMode ? <Keyboard size={23} /> : <Mic size={22} />}</IconButton>
  const prompt = action === 'cancel' ? t('松开取消', 'Release to cancel')
    : action === 'edit' ? t('松开转文字', 'Release to edit') : t('松开发送', 'Release to send')
  const hold = <Button variant="plain" className="vb-hold-speak" {...gestures} disabled={!enabled}
    aria-label={t('按住说话', 'Hold to talk')} data-agent-confirm={t('启用麦克风听写', 'Start dictation')}
    onClick={event => {
      if (event.detail === 0 && !recording) { keyboard(); start() }
    }}>{recording ? t('正在听', 'Listening') : t('按住说话', 'Hold to talk')}</Button>
  const hint = canSend ? t('上滑取消 · 右滑转文字', 'Slide up to cancel · Right to edit') : t('上滑取消', 'Slide up to cancel')
  return { voiceMode, switcher, hold, gestures, action, prompt, hint, reset, keyboard }
}
