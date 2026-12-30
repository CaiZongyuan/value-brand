import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Mic from 'kubai-icons-react/line/icons/mic'
import { Button, IconButton, Modal } from '../../packages/ui/controls'
import { Square } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { byteLimit, limits } from './attachmentFiles'

declare global {
  interface Window { vivianMicrophone?: { begin(): boolean } }
}

const formats = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']
type Recording = { stream?: MediaStream; recorder?: MediaRecorder; timer?: ReturnType<typeof setInterval> }
type Props = {
  disabled: boolean
  maxSeconds?: number
  review: (files: File[]) => void
  toast: (message: string) => void
  children?: (start: () => void) => ReactNode
}

function release(session: Recording) {
  clearInterval(session.timer)
  const recorder = session.recorder
  if (recorder && recorder.state !== 'inactive') recorder.stop()
  session.stream?.getTracks().forEach(track => track.stop())
  session.stream = undefined
}

export function VoiceRecorder({ disabled, review, toast, children, maxSeconds }: Props) {
  const active = useRef<Recording>(null)
  const [phase, setPhase] = useState<'idle' | 'permission' | 'recording' | 'finishing'>('idle')
  const [seconds, setSeconds] = useState(0)
  const label = t('录制语音', 'Record voice')
  function cancel() {
    const session = active.current
    active.current = null
    if (session) release(session)
    setPhase('idle')
  }
  useEffect(() => {
    function background() {
      if (document.hidden && active.current?.stream) cancel()
    }
    document.addEventListener('visibilitychange', background)
    return () => {
      document.removeEventListener('visibilitychange', background)
      const session = active.current
      active.current = null
      if (session) release(session)
    }
  }, [])
  async function start() {
    if (disabled || active.current) return
    const mimeType = typeof MediaRecorder !== 'undefined' && formats.find(type => MediaRecorder.isTypeSupported(type))
    if (!navigator.mediaDevices?.getUserMedia || !mimeType) {
      toast(t('此环境无法录音，可添加已有音频文件', 'Recording is unavailable here. Attach an audio file instead.'))
      return
    }
    const session: Recording = {}
    active.current = session
    setPhase('permission')
    try {
      if (window.vivianMicrophone && !window.vivianMicrophone.begin()) throw new Error()
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      session.stream = stream
      if (session !== active.current) return release(session)
      if (document.hidden) return cancel()
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 })
      session.recorder = recorder
      const chunks: Blob[] = []
      let bytes = 0
      recorder.ondataavailable = event => {
        if (session !== active.current || !event.data.size) return
        bytes += event.data.size
        if (bytes > byteLimit) {
          cancel()
          toast(limits())
        } else chunks.push(event.data)
      }
      recorder.onerror = () => {
        if (session !== active.current) return
        cancel()
        toast(t('录音中断，请重试', 'Recording interrupted. Try again.'))
      }
      recorder.onstop = () => {
        if (session !== active.current) return
        cancel()
        if (!bytes) {
          toast(t('没有录到声音，请重试', 'No audio recorded. Try again.'))
          return
        }
        const type = mimeType.split(';')[0]
        const extension = type === 'audio/mp4' ? 'm4a' : type.split('/')[1]
        review([new File(chunks, 'voice-' + Date.now() + '.' + extension, { type })])
      }
      recorder.start(1000)
      setSeconds(0)
      const started = performance.now()
      session.timer = setInterval(() => {
        const elapsed = Math.floor((performance.now() - started) / 1000)
        setSeconds(elapsed)
        if (maxSeconds && elapsed >= maxSeconds) finish()
      }, 1000)
      setPhase('recording')
    } catch {
      if (session !== active.current) return
      cancel()
      toast(t('无法录音，请在系统或网站设置中允许麦克风后重试', 'Allow microphone access in system or site settings and try again.'))
    }
  }
  function finish() {
    const session = active.current
    if (!session?.recorder) return
    setPhase('finishing')
    release(session)
  }
  return (
    <>
      {children ? children(() => void start()) : <IconButton aria-label={label} disabled={disabled} onClick={() => void start()}
        data-agent-confirm={t('启用麦克风并开始录音', 'Use the microphone and start recording')}>
        <Mic size={20} strokeWidth={1.75} />
      </IconButton>}
      {phase !== 'idle' && createPortal(<Modal title={label} onClose={cancel}>
        <div className="vb-review-files">
          <p role="status">{phase === 'permission' ? t('等待麦克风权限…', 'Waiting for microphone access…')
            : phase === 'finishing' ? t('正在处理…', 'Processing…') : t('正在录音', 'Recording')}</p>
          {phase === 'recording' && <span className="vb-voice-time">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
          </span>}
          <div className="vb-attachment-actions">
            <Button onClick={cancel}>{t('取消录音', 'Cancel recording')}</Button>
            <Button variant="primary" disabled={phase !== 'recording'} onClick={finish}>
              <Square size={16} />{t('结束录音', 'Finish recording')}
            </Button>
          </div>
        </div>
      </Modal>, document.body)}
    </>
  )
}
