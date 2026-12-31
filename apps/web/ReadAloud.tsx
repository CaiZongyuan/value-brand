import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import Volume from 'kubai-icons-react/line/icons/volume-2'
import Pause from 'kubai-icons-react/line/icons/pause'
import Play from 'kubai-icons-react/line/icons/play'
import { Button, IconButton } from '../../packages/ui/controls'
import { Square } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { createReader, localVoice, SpeechService, subscribeVoices } from './localSpeech'
import { useVoicePreferences } from './VoiceSettings'
import { VoiceText } from './VoiceCall'

type Props = {
  automatic?: boolean
  answer: RefObject<HTMLDivElement | null>
  text: string
  seq: number
  toast: (message: string) => void
}

const unavailable = () => t('请安装匹配语言的朗读语音或启用 NeuTTS。', 'Install a matching local voice or enable NeuTTS.')
const failedReading = () => t('朗读失败，请重试', 'Could not read aloud. Try again.')

export function NativeReading({ text, paused, automatic, done }: {
  text: string; paused: boolean; automatic: boolean; done(error?: string): void
}) {
  const service = useContext(SpeechService)
  const speaker = useVoicePreferences()?.speaker
  const body = useRef<HTMLDivElement>(null)
  const reader = useRef<ReturnType<typeof createReader>>(null)
  const finish = useEffectEvent(done)
  useLayoutEffect(() => {
    const spoken = body.current?.textContent?.trim()
    if (!spoken || document.hidden) return finish()
    if (!service && !localVoice(spoken)) return finish(automatic ? undefined : unavailable())
    const output = createReader(() => {}, failed => {
      if (reader.current === output) finish(failed ? failedReading() : undefined)
    }, { service, speaker })
    reader.current = output
    output.update(spoken, true)
    return () => {
      reader.current = null
      output.stop()
    }
  }, [text, service, speaker, automatic])
  useLayoutEffect(() => { reader.current?.pause(paused) }, [paused])
  return <div ref={body} hidden data-agent-hidden=""><VoiceText text={text} /></div>
}

export function ReadAloud({ answer, text, seq, toast, automatic }: Props) {
  const service = useContext(SpeechService)
  const speaker = useVoicePreferences()?.speaker
  const available = useSyncExternalStore(subscribeVoices, () => !!service || !!localVoice(text), () => false)
  const [reading, setReading] = useState(false)
  const [paused, setPaused] = useState(false)
  const reader = useRef<ReturnType<typeof createReader>>(null)
  const attempted = useRef(false)
  const autoPlaying = useRef(false)
  useEffect(() => () => reader.current?.stop(), [text, available, service])
  const startAutomatic = useEffectEvent(() => {
    if (attempted.current || document.hidden || !automatic || !available) return
    autoPlaying.current = true
    toggle()
  })
  useEffect(() => {
    if (!automatic && autoPlaying.current) reader.current?.stop()
    if (!automatic || !available) return
    const timer = setTimeout(startAutomatic, 0)
    return () => clearTimeout(timer)
  }, [automatic, available])

  function toggle() {
    attempted.current = true
    if (reader.current) return reader.current.stop()
    const body = answer.current
    const spoken = (body?.innerText ?? body?.textContent)?.trim()
    if (!available) return toast(unavailable())
    if (!spoken) return
    const output = createReader(setReading, failed => {
      reader.current = null
      autoPlaying.current = false
      setPaused(false)
      if (failed) toast(failedReading())
    }, { service, speaker })
    reader.current = output
    output.update(spoken, true)
  }

  const label = reading ? t('停止朗读', 'Stop reading') : t('朗读回复', 'Read aloud')
  const pause = paused ? t('继续朗读', 'Resume reading') : t('暂停朗读', 'Pause reading')
  const suffix = ' · ' + seq.toLocaleString(getLocale())
  return <>
    {reading && <IconButton aria-label={pause + suffix} title={pause} onClick={() => {
      reader.current?.pause(!paused)
      setPaused(!paused)
    }}>{paused ? <Play size={16} /> : <Pause size={16} />}</IconButton>}
    <Button variant="ghost" className="vb-read-aloud" data-ui-round="" aria-label={label + suffix}
      title={service ? label + ' · NeuTTS' : label} onClick={toggle}
      data-agent-confirm={reading ? undefined : service && !service.onDevice ? t('使用实例的 NeuTTS 朗读回复', 'Read this reply with the instance’s NeuTTS')
        : t('在本机朗读这条回复', 'Read this reply aloud on this device')}>
      {reading ? <Square size={16} /> : <Volume size={16} strokeWidth={1.75} />}
      {reading ? t('停止', 'Stop') : t('朗读', 'Read aloud')}
    </Button>
  </>
}
