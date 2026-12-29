import { useEffect, useRef, useState } from 'react'
import { Button } from '../../packages/ui/controls'
import { t, useLocale } from '../../packages/ui/i18n'
import { localEngine, transcribe } from './localTranscription'
import './voice-transcript.css'

type Props = { blob: Blob; mime: string; verify: (signal: AbortSignal) => Promise<boolean> }
type Engine = Awaited<ReturnType<typeof localEngine>>

export function VoiceTranscript({ blob, mime, verify }: Props) {
  const lang = useLocale() === 'en' ? 'en-US' : 'zh-CN'
  const [engine, setEngine] = useState<Engine>()
  const [phase, setPhase] = useState<'idle' | 'running' | 'failed'>('idle')
  const [transcript, setTranscript] = useState('')
  const active = useRef<AbortController>(null)
  useEffect(() => {
    let current = true
    setEngine(undefined)
    setPhase('idle')
    setTranscript('')
    void localEngine(lang, mime).then(result => {
      if (current) setEngine(() => result)
    }).catch(() => {})
    return () => {
      current = false
      active.current?.abort()
      active.current = null
    }
  }, [lang, blob, mime])

  if (!engine) return null
  async function start() {
    if (!engine || active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setPhase('running')
    try {
      if (!await verify(signal)) return
      const text = await transcribe(engine, lang, blob, signal)
      if (!await verify(signal) || signal.aborted) return
      setTranscript(text)
      setPhase('idle')
    } catch {
      if (!signal.aborted) setPhase('failed')
    } finally {
      if (active.current === controller) active.current = null
    }
  }
  function cancel() {
    active.current?.abort()
    active.current = null
    setPhase('idle')
  }
  const running = phase === 'running'
  return (
    <div className="vb-voice-transcript">
      {transcript ? <p dir="auto" data-agent-hidden>{transcript}</p> : (
        <Button variant="ghost" onClick={running ? cancel : () => void start()}
          data-agent-confirm={running ? undefined : t('仅在本机转写这段录音', 'Transcribe this recording on this device')}>
          {running ? t('取消转写', 'Cancel transcription') : t('在本机转写（中文）', 'Transcribe on device (English)')}
        </Button>
      )}
      <span role="status">
        {running && t('正在转写…', 'Transcribing…')}
        {phase === 'failed' && t('转写失败，可重试或播放原音频。', 'Transcription failed. Retry or play the recording.')}
        {transcript && t('本机转写 · 关闭后清除', 'On-device transcript · Cleared on close')}
      </span>
    </div>
  )
}
