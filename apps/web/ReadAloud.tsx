import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import Volume from 'kubai-icons-react/line/icons/volume-2'
import { IconButton } from '../../packages/ui/controls'
import { Square } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'

type Props = {
  answer: RefObject<HTMLDivElement | null>
  text: string
  seq: number
  toast: (message: string) => void
}

function localVoice(text: string) {
  const synth = window.speechSynthesis
  if (!synth?.speak || !synth.cancel || typeof window.SpeechSynthesisUtterance !== 'function') return
  const language = /\p{Script=Han}/u.test(text) ? 'zh-CN' : 'en-US'
  try {
    const voices = synth.getVoices().filter(voice => voice.localService)
    return voices.find(voice => voice.lang === language) ??
      voices.find(voice => voice.lang.split(/[-_]/)[0].toLowerCase() === language.slice(0, 2))
  } catch {
    return undefined
  }
}

function subscribe(update: () => void) {
  const synth = window.speechSynthesis
  synth?.addEventListener?.('voiceschanged', update)
  return () => synth?.removeEventListener?.('voiceschanged', update)
}

// The speech queue belongs to the window. Only its current owner may cancel it.
let stopReading: (() => void) | undefined

export function ReadAloud({ answer, text, seq, toast }: Props) {
  const available = useSyncExternalStore(subscribe, () => !!localVoice(text), () => false)
  const [reading, setReading] = useState(false)
  const cancel = useRef<() => void>(null)
  useEffect(() => () => cancel.current?.(), [text, available])
  if (!available) return null

  function toggle() {
    if (cancel.current) return cancel.current()
    const body = answer.current
    const spoken = (body?.innerText ?? body?.textContent)?.trim()
    const voice = spoken && localVoice(spoken)
    const failure = t('本机朗读失败，请重试', 'Could not read aloud on this device. Try again.')
    if (!voice) return toast(failure)
    stopReading?.()
    const synth = window.speechSynthesis
    const chunks = spoken.match(/[\s\S]{1,160}(?:[。！？.!?\s]|$)|[\s\S]{1,160}/gu) ?? []
    let index = 0
    function finish() {
      stopReading = undefined
      cancel.current = null
      setReading(false)
      document.removeEventListener('visibilitychange', stop)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('offline', stop)
    }
    function stop() {
      if (stopReading !== stop) return
      finish()
      synth.cancel()
    }
    function fail() {
      if (stopReading !== stop) return
      finish()
      toast(failure)
    }
    const next = () => {
      if (stopReading !== stop) return
      if (index === chunks.length) return finish()
      try {
        const utterance = new SpeechSynthesisUtterance(chunks[index++])
        utterance.voice = voice
        utterance.lang = voice.lang
        utterance.onend = next
        utterance.onerror = fail
        synth.speak(utterance)
      } catch {
        fail()
      }
    }
    cancel.current = stop
    stopReading = stop
    setReading(true)
    document.addEventListener('visibilitychange', stop)
    window.addEventListener('pagehide', stop)
    window.addEventListener('offline', stop)
    next()
  }

  const label = reading ? t('停止朗读', 'Stop reading') : t('朗读回复', 'Read aloud')
  return (
    <IconButton aria-label={label + ' · ' + seq.toLocaleString(getLocale())} title={label} onClick={toggle}
      data-agent-confirm={reading ? undefined : t('在本机朗读这条回复', 'Read this reply aloud on this device')}>
      {reading ? <Square size={16} /> : <Volume size={16} strokeWidth={1.75} />}
    </IconButton>
  )
}
