import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import Mic from 'kubai-icons-react/line/icons/mic'
import MicOff from 'kubai-icons-react/line/icons/mic-off'
import PhoneOff from 'kubai-icons-react/line/icons/phone-off'
import Subtitles from 'kubai-icons-react/line/icons/subtitles'
import { isQueued } from '../../packages/agent-ui'
import { Companion, type Activity } from '../../packages/companion'
import type { Message } from '../../packages/contracts'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, IconButton } from '../../packages/ui/controls'
import { Square } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { createReader, SpeechService } from './localSpeech'
import type { WatchLevel } from './pcmPlayback'
import { useVoicePreferences } from './VoiceSettings'
import { Elapsed, VoiceWave } from './VoiceInput'
import { Bloom } from './ui'
import './voice-call.css'

type Props = {
  assistant: string
  reduced: boolean
  energy: RefObject<number>
  preview: string
  sent?: string
  reply?: Message
  muted: boolean
  preparing: boolean
  sending: boolean
  toggleMute: () => void
  close: () => void
  failed: () => void
}

function SpeechAura({ watchLevel, reduced }: { watchLevel?: WatchLevel; reduced: boolean }) {
  const aura = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const element = aura.current
    if (!watchLevel || !element || reduced) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let unsubscribe: (() => void) | undefined
    let previous = ''
    const show = (rms: number) => {
      const level = Math.min(1, Math.sqrt(rms * 3)).toFixed(2)
      if (level === previous) return
      if (!previous) element.dataset.reactive = ''
      previous = level
      element.style.setProperty('--speech-level', level)
    }
    const reset = () => {
      unsubscribe?.()
      unsubscribe = undefined
      previous = ''
      delete element.dataset.reactive
      element.style.removeProperty('--speech-level')
    }
    const sync = () => {
      if (motion.matches) reset()
      else unsubscribe ??= watchLevel(show)
    }
    sync()
    motion.addEventListener('change', sync)
    return () => {
      motion.removeEventListener('change', sync)
      reset()
    }
  }, [watchLevel, reduced])
  return <span ref={aura} aria-hidden="true" className="vb-call-aura" />
}

export function VoiceText({ text }: { text: string }) {
  return <Markdown remarkPlugins={[gfm]} skipHtml disallowedElements={['a', 'img', 'input']} unwrapDisallowed>{text}</Markdown>
}

function SpokenReply({ reply, playing, audible, paused, stopped, failed, body }: {
  reply: Message
  body: RefObject<HTMLDivElement | null>
  playing: (active: boolean) => void
  audible: (active: boolean, watchLevel?: WatchLevel) => void
  paused: boolean
  stopped: boolean
  failed: () => void
}) {
  const service = useContext(SpeechService)
  const speaker = useRef(useVoicePreferences()?.speaker)
  const reader = useRef<ReturnType<typeof createReader>>(null)
  const onFailure = useEffectEvent(failed)
  useLayoutEffect(() => {
    if (stopped) return
    const output = createReader(playing, error => { if (error) onFailure() }, { service, speaker: speaker.current, audible })
    reader.current = output
    return () => {
      reader.current = null
      output.stop()
    }
  }, [playing, service, audible, stopped])
  useLayoutEffect(() => {
    reader.current?.pause(paused)
    reader.current?.update(body.current?.textContent?.trim() ?? '', reply.status === 'sent')
  }, [reply.text, reply.status, paused])
  return <div className="vb-call-answer" ref={body} dir="auto">
    <VoiceText text={reply.text} />
  </div>
}

export function useVoicePlayback({ preview, sent, reply, muted, preparing, sending, failed }:
  Pick<Props, 'preview' | 'sent' | 'reply' | 'muted' | 'preparing' | 'sending' | 'failed'>) {
  const [playing, setPlaying] = useState(false)
  const [audible, setAudible] = useState<{ watchLevel?: WatchLevel }>()
  const onAudible = useCallback((active: boolean, watchLevel?: WatchLevel) => {
    setAudible(active ? { watchLevel } : undefined)
  }, [])
  const [finished, setFinished] = useState(false)
  const [stopped, setStopped] = useState<string>()
  const body = useRef<HTMLDivElement>(null)
  const previous = useRef(false)
  const interrupted = !!reply && reply.id === stopped
  const speaking = !!audible && !preview && !interrupted
  const waiting = !!sent && (!reply || reply.status === 'streaming')
  const working = reply?.status === 'streaming' && reply.toolSteps?.some(step => step.status === 'running')
  useEffect(() => {
    const done = previous.current && !playing && !interrupted && reply?.status === 'sent'
    previous.current = playing
    setFinished(done)
    if (!done) return
    const timer = setTimeout(() => setFinished(false), 1200)
    return () => clearTimeout(timer)
  }, [playing, interrupted, reply?.status])

  function presence(): [Activity, string] {
    if (preview) return ['listening', t('正在听', 'Listening')]
    if (speaking) return ['speaking', t('正在说话', 'Speaking')]
    if (preparing) return ['waiting', t('正在准备麦克风…', 'Preparing microphone…')]
    if (muted) return ['waiting', t('麦克风已静音', 'Microphone muted')]
    if (reply?.status === 'failed') return ['error', t('回复失败，可以再说一次', 'Reply failed. Try speaking again.')]
    if (working) return ['working', t('正在处理', 'Working')]
    if (sending || waiting || playing) return ['thinking', t('正在思考', 'Thinking')]
    if (finished) return ['done', t('正在听', 'Listening')]
    return ['listening', t('正在听', 'Listening')]
  }
  const [activity, status] = presence()
  const answer = reply && !isQueued(reply) && (reply.status === 'streaming' || reply.status === 'sent') && (
    <SpokenReply key={reply.id} body={body} reply={reply} playing={setPlaying} audible={onAudible}
      paused={!!preview} stopped={interrupted} failed={failed} />
  )
  function stop() {
    if (reply && playing) setStopped(reply.id)
  }
  return { activity, status, playing, speaking, watchLevel: audible?.watchLevel, answer, body, stop }
}

export function VoiceCall(props: Props) {
  const { assistant, reduced, energy, preview, sent, reply, muted, toggleMute, close } = props
  const { activity, status, playing, speaking, watchLevel, answer, stop } = useVoicePlayback(props)
  const [captions, setCaptions] = useState(true)
  const transcript = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const area = transcript.current
    if (area) area.scrollTop = area.scrollHeight
  }, [preview, sent, reply?.text, captions])
  return createPortal(<Dialog open presentation="dialog" onOpenChange={open => { if (!open) close() }}>
    <DialogBackdrop />
    <DialogContent className="vb-voice-call" initialFocus="content" data-reduced={reduced || undefined}>
      <header>
        <DialogTitle>{assistant} · {t('实时对话', 'Voice conversation')}</DialogTitle>
        <Elapsed />
        <IconButton aria-label={t('通话字幕', 'Call captions')} aria-pressed={captions} data-ui-round=""
          onClick={() => setCaptions(value => !value)}><Subtitles /></IconButton>
      </header>
      <div className="vb-call-stage" data-activity={activity}>
        <div className="vb-call-pet">
          <span className="vb-call-ring vb-call-ring-1" aria-hidden="true" />
          <span className="vb-call-ring vb-call-ring-2" aria-hidden="true" />
          <span className="vb-call-ring vb-call-ring-3" aria-hidden="true" />
          {speaking && <SpeechAura watchLevel={watchLevel} reduced={reduced} />}
          <Companion size="call" state={activity} reduced={reduced} fallback={<Bloom />} />
        </div>
        <div className="vb-call-state" data-activity={activity} role="status">{status}</div>
        <VoiceWave energy={energy} reduced={reduced} />
      </div>
      <div className="vb-call-captions" ref={transcript} data-agent-hidden hidden={!captions}>
        {sent && <p dir="auto">{sent}</p>}
        {answer}
        {preview && <p className="vb-call-provisional" dir="auto">{preview}</p>}
      </div>
      <footer>
        <IconButton aria-label={muted ? t('取消静音', 'Unmute') : t('麦克风静音', 'Mute microphone')} data-ui-round=""
          data-muted={muted || undefined} data-agent-confirm={muted ? t('恢复收音和自动发送', 'Resume microphone and automatic sending') : undefined}
          onClick={toggleMute}>{muted ? <MicOff size={24} /> : <Mic size={24} />}</IconButton>
        {playing && reply && <IconButton aria-label={t('停止播报', 'Stop speaking')} data-ui-round=""
          onClick={stop}><Square size={20} /></IconButton>}
        <IconButton variant="danger" data-ui-round="" aria-label={t('结束对话', 'End conversation')} onClick={close}>
          <PhoneOff size={24} />
        </IconButton>
      </footer>
    </DialogContent>
  </Dialog>, document.body)
}
