import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@ui-sdk/react/button'
import Mic from 'kubai-icons-react/line/icons/mic'
import Wave from 'kubai-icons-react/line/icons/audio-lines'
import type { Message } from '../../packages/contracts'
import { IconButton } from '../../packages/ui/controls'
import { Check, X } from '../../packages/ui/icons'
import { t, useLocale } from '../../packages/ui/i18n'
import type { useChatDraft } from './ChatDraft'
import { listen } from './localTranscription'
import { SpeechService, stopReading } from './localSpeech'
import { Elapsed, useDictationGesture, VoiceWave } from './VoiceInput'
import { VoiceCall } from './VoiceCall'
import { useVoicePreferences } from './VoiceSettings'
import { usePhoneInput, usePhoneLayout } from './PhoneInput'
import {
  applyVoiceDisambiguation,
  buildPrivacySpokenSummary,
  disambiguateVoiceIntent,
  speakPrivacySummaryLocally,
  stopPrivacySpeechLocally,
  type VoiceDisambiguationContext,
  type VoiceDisambiguationEntity,
  type VoiceDisambiguationResult,
} from './voice-disambiguation'
import './voice-chat.css'

export type VoiceOptions = {
  messages: Message[]
  approval: boolean
  approvalSummary?: string
  disambiguationContext?: VoiceDisambiguationContext
  assistant: string
  reduced: boolean
  modeChanged?(mode?: Mode): void
  begin(): void
  send(readReply?: boolean): Promise<Message | undefined>
  stop(message: Message): Promise<void>
}

type Mode = 'dictate' | 'live'
type Draft = ReturnType<typeof useChatDraft>
type Selection = { before: string; after: string; draft: Draft['state'] }
const empty = { stable: '', provisional: '', afterPause: false }
const stopPhraseExact = /^(?:停止|先别做|取消|不要发|stop|cancel)$/i
const stopPhraseTrailing = /(?:^|[\s,，。！？!?.、;；])(停止|先别做|取消|不要发|stop|cancel)$/i

export function isStopPhrase(text: string) {
  const cleaned = text.trim().replace(/[。！？!?,，、.…~～\s]+$/u, '').trim()
  if (!cleaned) return false
  return stopPhraseExact.test(cleaned) || stopPhraseTrailing.test(cleaned)
}

export function canDictate(state: Draft['state']) {
  return !state.pending && !state.uploading && !state.uploadError && !state.clientMessageId
}

export function emptyDraft(state: Draft['state']) {
  return !state.text && !state.replyTo && !state.attachments.length && !state.mentions.length &&
    canDictate(state)
}

export function useVoiceSession(voice: VoiceOptions | undefined, draft: Draft, toast: (text: string) => void,
  input?: RefObject<HTMLTextAreaElement | null>, onClose?: () => void) {
  const lang = useLocale() === 'en' ? 'en-US' : 'zh-CN'
  const service = useContext(SpeechService)
  const speaker = useVoicePreferences()?.speaker
  const [mode, setMode] = useState<Mode>()
  const [phase, setPhase] = useState<'preparing' | 'listening' | 'finishing' | 'ended' | 'muted'>('preparing')
  const [result, setResult] = useState(empty)
  const [submitted, setSubmitted] = useState('')
  const [sending, setSending] = useState(false)
  const [source, setSource] = useState<string>()
  const [pendingDisambiguation, setPendingDisambiguation] = useState<{
    result: VoiceDisambiguationResult
    selectedEntities: Record<string, VoiceDisambiguationEntity>
    selectedDates: Record<string, string>
  } | null>(null)
  const session = useRef(0)
  const capture = useRef<AbortController>(null)
  const flush = useRef<() => void>(null)
  const awaitingFocus = useRef(false)
  const selection = useRef<Selection>(null)
  const caretAfterInsert = useRef<number | null>(null)
  const energy = useRef(0)
  const finishOnReady = useRef(false)
  const sendOnFinish = useRef(false)
  const ended = useRef<string>(null)
  const pausedByApproval = useRef(false)
  const lastStoppedToken = useRef('')
  const enabled = !!voice
  const modeChanged = voice?.modeChanged
  useLayoutEffect(() => {
    modeChanged?.(mode)
    return () => modeChanged?.(undefined)
  }, [mode, modeChanged])
  const live = mode === 'live'
  const approvalPaused = live && !!voice?.approval
  const muted = phase === 'muted'
  const reply = source ? voice?.messages.find(row => row.replyTo === source && row.sender.kind === 'agent' && row.runId) : undefined
  const pending = result.stable.slice(submitted.length).trim()
  const preview = [pending, result.provisional.trim()].join(lang === 'en-US' ? ' ' : '').trim()

  const release = useCallback(() => {
    capture.current?.abort()
    capture.current = null
    flush.current = null
    awaitingFocus.current = false
    energy.current = 0
    finishOnReady.current = false
    sendOnFinish.current = false
    ended.current = null
    lastStoppedToken.current = ''
    setResult(empty)
    setSubmitted('')
  }, [])
  const close = useCallback(() => {
    session.current++
    pausedByApproval.current = false
    stopPrivacySpeechLocally()
    release()
    setPendingDisambiguation(null)
    setMode(undefined)
    setSource(undefined)
    setSending(false)
    onClose?.()
  }, [release, onClose])
  useLayoutEffect(() => () => {
    session.current++
    capture.current?.abort()
    stopPrivacySpeechLocally()
  }, [])
  useLayoutEffect(() => {
    if (!mode && (input || !enabled)) return
    if (!enabled) return close()
    // Dictation closes when an approval opens; live calls pause instead of tearing down the call.
    if (voice?.approval && mode !== 'live') return close()
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !voice?.approval) close()
    }
    function blur() {
      if (voice?.approval && mode === 'live') return
      // A system microphone prompt can blur a visible WebView before getUserMedia settles.
      if (capture.current && !flush.current && !document.hidden) awaitingFocus.current = true
      else close()
    }
    function focus() { awaitingFocus.current = false }
    if (mode) document.addEventListener('keydown', escape)
    document.addEventListener('visibilitychange', close)
    window.addEventListener('pagehide', close)
    window.addEventListener('offline', close)
    if (!input) {
      window.addEventListener('blur', blur)
      window.addEventListener('focus', focus)
    }
    return () => {
      document.removeEventListener('keydown', escape)
      document.removeEventListener('visibilitychange', close)
      window.removeEventListener('pagehide', close)
      window.removeEventListener('offline', close)
      window.removeEventListener('blur', blur)
      window.removeEventListener('focus', focus)
    }
  }, [mode, enabled, voice?.approval, close, input])
  useLayoutEffect(() => { close() }, [lang, close])
  useLayoutEffect(() => {
    const caret = caretAfterInsert.current
    if (mode || caret === null) return
    caretAfterInsert.current = null
    input?.current?.focus()
    input?.current?.setSelectionRange(caret, caret)
  }, [mode, input])

  function fail(message: string) {
    close()
    toast(message)
  }
  const captureError = t('请检查麦克风权限和本机语音模型后重试。', 'Check microphone permissions and the local recognition model, then try again.')
  const voiceError = service?.onDevice ? t('本机 NeuTTS 语音合成失败，请检查端侧模型后重试。', 'On-device NeuTTS synthesis failed. Check the local model and try again.')
    : t('请先启用端侧 NeuTTS 语音引擎。', 'Enable on-device NeuTTS to use voice playback.')
  function insert(text: string) {
    const range = selection.current
    if (!range || draft.snapshot() !== range.draft) return fail(t('草稿已变更，请重新听写。', 'Draft changed. Dictate again.'))
    const prefix = range.before + text.trim()
    const send = sendOnFinish.current && emptyDraft(draft.snapshot())
    if (!send) caretAfterInsert.current = prefix.length
    draft.edit({ text: prefix + range.after })
    close()
    if (send) void voice?.send(true)
  }
  async function start(choice: Mode, range?: { start: number; end: number }) {
    if (capture.current || !voice || document.hidden || voice.approval) return
    if (choice === 'live') {
      if (!service) return fail(voiceError)
      if (!mode && !emptyDraft(draft.snapshot())) return
    } else {
      const current = draft.snapshot()
      const original = current.text
      const box = input?.current
      const start = range?.start ?? box?.selectionStart ?? original.length
      const end = range?.end ?? box?.selectionEnd ?? start
      let before = original.slice(0, start)
      let after = original.slice(end)
      if (lang === 'en-US' && /[\p{L}\p{N}]$/u.test(before)) before += ' '
      if (lang === 'en-US' && /^[\p{L}\p{N}]/u.test(after)) after = ' ' + after
      selection.current = { before, after, draft: current }
    }
    if (!mode) {
      voice.begin()
      stopReading()
      if (choice === 'live' && service?.onDevice) service.prepare(speaker)
    }
    const controller = new AbortController()
    capture.current = controller
    const { signal } = controller
    setMode(choice)
    setPhase('preparing')
    let requested = false
    const timeout = setTimeout(() => fail(captureError), 60000)
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    try {
      const end = await listen(lang, {
        signal,
        live: choice === 'live',
        level(value) { if (!signal.aborted) energy.current = value },
        update(stable, provisional, afterPause = false) {
          if (signal.aborted) return
          setResult(previous => previous.stable === stable && previous.provisional === provisional && previous.afterPause === afterPause
            ? previous : { stable, provisional, afterPause })
        },
        finish(text) {
          if (signal.aborted) return
          if (awaitingFocus.current || document.hidden) return close()
          if (choice === 'live') return fail(t('麦克风已断开，请重新开始。', 'Microphone disconnected. Start again.'))
          if (!text.trim()) return fail(t('没有听清，请再试一次。', 'No speech detected. Try again.'))
          if (requested || finishOnReady.current) return insert(text)
          ended.current = text
          setResult({ ...empty, stable: text })
          setPhase('ended')
        },
        fail() { if (!signal.aborted) fail(captureError) },
      })
      clearTimeout(timeout)
      if (signal.aborted) return
      if (awaitingFocus.current || document.hidden) return close()
      if (!end) return fail(t('请安装离线语音包或启用 TinyASR。', 'Install an on-device recognition pack or enable TinyASR.'))
      flush.current = () => {
        requested = true
        end()
      }
      if (finishOnReady.current) flush.current()
      else setPhase(current => current === 'preparing' ? 'listening' : current)
    } catch {
      if (!signal.aborted) fail(captureError)
    }
  }
  function writeDraft(send = false) {
    if (!capture.current) return
    sendOnFinish.current = send
    if (ended.current) return insert(ended.current)
    if (!flush.current) {
      finishOnReady.current = true
      setPhase('finishing')
      return
    }
    setPhase('finishing')
    try {
      flush.current()
    } catch {
      fail(captureError)
    }
  }

  const resumeLive = useEffectEvent(() => {
    void start('live')
  })
  const safeApprovalSummary = voice?.approvalSummary
    ? buildPrivacySpokenSummary(voice.approvalSummary, { maskPii: true })
    : ''

  useLayoutEffect(() => {
    if (mode !== 'live') {
      pausedByApproval.current = false
      return
    }
    if (voice?.approval) {
      if (capture.current || phase !== 'muted') {
        pausedByApproval.current = true
        release()
        setPhase('muted')
        if (safeApprovalSummary) {
          speakPrivacySummaryLocally(safeApprovalSummary, lang)
        }
      }
    } else if (pausedByApproval.current) {
      pausedByApproval.current = false
      stopPrivacySpeechLocally()
      resumeLive()
    }
  }, [mode, voice?.approval, phase, release, safeApprovalSummary, lang])

  const dispatchVoiceText = useEffectEvent(async (textToSend: string) => {
    const turn = session.current
    setSending(true)
    setSource(undefined)
    if (reply?.status === 'streaming') await voice?.stop(reply)
    if (turn !== session.current) return
    if (!emptyDraft(draft.snapshot())) return fail(t('请先处理现有草稿。', 'Review the current draft first.'))
    draft.edit({ text: textToSend, voiceCall: true })
    const sent = await voice?.send()
    if (turn !== session.current) return
    if (!sent) return close()
    setSource(sent.id)
    setSending(false)
  })

  const submit = useEffectEvent(async (candidate: typeof result) => {
    const signal = capture.current?.signal
    if (!voice || voice.approval || !signal || signal.aborted || candidate !== result || sending) return
    if (isStopPhrase(pending)) return
    setSubmitted(result.stable)
    if (voice.disambiguationContext) {
      const check = disambiguateVoiceIntent(pending, voice.disambiguationContext)
      if (check.ambiguous) {
        setPendingDisambiguation({ result: check, selectedEntities: {}, selectedDates: {} })
        return
      }
    }
    await dispatchVoiceText(pending)
  })
  const stopCandidate = isStopPhrase(result.provisional)
    ? result.provisional
    : isStopPhrase(pending)
      ? pending
      : ''
  useEffect(() => {
    if (!live || phase !== 'listening' || !stopCandidate) return
    const token = `${result.stable}\u0000${result.provisional}`
    if (lastStoppedToken.current === token) return
    lastStoppedToken.current = token
    stopReading()
    if (result.stable.length > submitted.length) setSubmitted(result.stable)
    if (reply?.status === 'streaming') void voice?.stop(reply)
    toast(t('已停止当前语音操作', 'Stopped current voice action'))
  }, [live, phase, stopCandidate, result.stable, result.provisional, submitted.length, reply, voice, toast])
  useEffect(() => {
    if (!live || phase !== 'listening' || sending || voice?.approval || result.provisional.trim() || !/[\p{L}\p{N}]/u.test(pending)) return
    if (isStopPhrase(pending)) return
    const timer = setTimeout(() => void submit(result), result.afterPause ? 80 : 550)
    return () => clearTimeout(timer)
  }, [live, phase, result, pending, sending, voice?.approval])

  const status = approvalPaused ? t('已暂停收音，等待人工确认', 'Listening paused for manual confirmation')
    : phase === 'preparing' ? t('正在准备麦克风…', 'Preparing microphone…')
    : phase === 'finishing' ? t('正在整理文字…', 'Finishing transcript…')
    : phase === 'ended' ? t('听写已结束', 'Dictation ended') : t('正在听', 'Listening')
  const range = selection.current
  const text = mode === 'dictate' && range && preview ? range.before + preview + range.after : draft.state.text
  const callProps = {
    energy, preview, reply, muted: muted || approvalPaused, preparing: phase === 'preparing', sending,
    sent: approvalPaused
      ? safeApprovalSummary || t('高风险操作需手动确认，语音收音已暂停', 'Manual confirmation required · voice listening paused')
      : source ? voice?.messages.find(row => row.id === source)?.text : undefined,
    failed: () => fail(voiceError),
    toggleMute() {
      if (approvalPaused) {
        toast(t('请先手动完成或取消待确认操作。', 'Confirm or cancel the pending approval manually first.'))
        return
      }
      if (muted) void start('live')
      else {
        release()
        setPhase('muted')
      }
    },
  }
  return {
    mode,
    phase,
    status,
    text,
    start,
    writeDraft,
    close,
    callProps,
    approvalPaused,
    safeApprovalSummary,
    pendingDisambiguation,
    setPendingDisambiguation,
    confirmDisambiguation() {
      if (!pendingDisambiguation) return
      const applied = applyVoiceDisambiguation(pendingDisambiguation.result.transcript, {
        entities: pendingDisambiguation.selectedEntities,
        dates: pendingDisambiguation.selectedDates,
      })
      setPendingDisambiguation(null)
      void dispatchVoiceText(applied.text)
    },
  }
}

export function useVoiceChat(voice: VoiceOptions | undefined, draft: Draft, input: RefObject<HTMLTextAreaElement | null>,
  toast: (text: string) => void, initialVoiceMode = false) {
  const {
    mode,
    phase,
    status,
    text,
    start,
    writeDraft,
    close,
    callProps,
    approvalPaused,
    safeApprovalSummary,
    pendingDisambiguation,
    setPendingDisambiguation,
    confirmDisambiguation,
  } = useVoiceSession(voice, draft, toast, input)
  const { energy, preview } = callProps
  const compact = usePhoneLayout()
  const enabled = !!voice
  const live = mode === 'live'
  const disabled = !canDictate(draft.state)
  const gesture = useDictationGesture(input, !compact && enabled && !live && !disabled, mode === 'dictate',
    () => void start('dictate'), () => writeDraft(), close)
  const phone = usePhoneInput({
    input, initialVoiceMode, enabled: compact && enabled && !disabled && !live,
    canSend: emptyDraft(draft.state), start: () => void start('dictate'), finish: writeDraft, cancel: close,
  })
  useLayoutEffect(() => { if (!mode) phone.reset() }, [mode, phone.reset])
  const recording = compact && phone.action && mode === 'dictate'
  const disambiguationReady = Boolean(
    pendingDisambiguation &&
      pendingDisambiguation.result.entityDisambiguations.every((g) => Boolean(pendingDisambiguation.selectedEntities[g.query])) &&
      pendingDisambiguation.result.dateDisambiguations.every((g) => Boolean(pendingDisambiguation.selectedDates[g.phrase])),
  )
  const disambiguationCard = pendingDisambiguation && (
    <div className="vb-voice-row" role="region" aria-label={t('语音消歧确认卡', 'Voice disambiguation card')} data-testid="vc-disambiguation-card" style={{ flexWrap: 'wrap', gap: '8px' }}>
      <span style={{ fontSize: '12.5px', fontWeight: 500 }}>
        {t('请确认精确对象与时段后再执行：', 'Confirm exact match before sending:')}
      </span>
      {pendingDisambiguation.result.entityDisambiguations.map((group) =>
        group.candidates.map((cand) => {
          const selected = pendingDisambiguation.selectedEntities[group.query]?.id === cand.id
          return (
            <Button
              key={`${cand.kind}:${cand.id}`}
              type="button"
              aria-pressed={selected}
              aria-label={`${t('选择候选', 'Select candidate')} ${cand.name}`}
              onClick={() =>
                setPendingDisambiguation((prev) =>
                  prev ? { ...prev, selectedEntities: { ...prev.selectedEntities, [group.query]: cand } } : null,
                )
              }
            >
              {cand.name}
            </Button>
          )
        }),
      )}
      {pendingDisambiguation.result.dateDisambiguations.map((group) =>
        group.slots.map((slot) => {
          const selected = pendingDisambiguation.selectedDates[group.phrase] === slot
          return (
            <Button
              key={slot}
              type="button"
              aria-pressed={selected}
              aria-label={`${t('选择时段', 'Select slot')} ${slot}`}
              onClick={() =>
                setPendingDisambiguation((prev) =>
                  prev ? { ...prev, selectedDates: { ...prev.selectedDates, [group.phrase]: slot } } : null,
                )
              }
            >
              {slot}
            </Button>
          )
        }),
      )}
      <Button type="button" disabled={!disambiguationReady} onClick={confirmDisambiguation}>
        {t('确认发送', 'Confirm & Send')}
      </Button>
      <Button type="button" onClick={() => setPendingDisambiguation(null)}>
        {t('取消', 'Cancel')}
      </Button>
    </div>
  )
  const controls = live && voice
    ? approvalPaused
      ? <div className="vb-voice-row vb-voice-paused" data-voice-approval-paused="" data-reduced={voice.reduced || undefined}>
          <span role="status">
            {t('实时通话已暂停 · 请手动确认后自动恢复', 'Voice call paused · confirm manually to resume')}
            {safeApprovalSummary ? ` · ${safeApprovalSummary}` : ''}
          </span>
          <IconButton variant="danger" data-ui-round="" aria-label={t('结束对话', 'End conversation')} onClick={close}>
            <X />
          </IconButton>
        </div>
      : <>
          {disambiguationCard}
          <VoiceCall {...callProps} assistant={voice.assistant} reduced={voice.reduced} close={close} />
        </>
    : mode === 'dictate' && !recording && <div className="vb-voice-row" data-reduced={voice?.reduced || undefined}>
      <IconButton data-ui-round="" aria-label={t('取消听写', 'Cancel dictation')} onClick={close}><X /></IconButton>
      <span role="status" className={phase === 'listening' ? 'vb-chat-sr' : undefined}>{status}</span>
      {phase === 'listening' && <>
        <VoiceWave energy={energy} reduced={!!voice?.reduced} />
        <Elapsed />
      </>}
      <IconButton variant="primary" data-ui-round="" disabled={phase === 'preparing' || phase === 'finishing'}
        aria-label={t('完成听写', 'Finish dictation')} onClick={() => writeDraft()}><Check /></IconButton>
    </div>
  const dictate = <IconButton aria-label={t('开始听写', 'Start dictation')} className="vb-dictate" data-ui-round=""
    {...gesture} onClick={() => void start('dictate')} onMouseDown={event => event.preventDefault()}
    disabled={disabled} data-agent-confirm={t('打开麦克风听写', 'Use the microphone for dictation')}>
    <Mic size={20} strokeWidth={1.75} />
  </IconButton>
  const hint = t('开始实时对话，停顿后自动发送并朗读回复', 'Start voice conversation, send after pauses and read replies aloud')
  const startCall = () => void start('live')
  const call = <IconButton variant="primary" className="vb-submit vb-call" data-ui-round=""
    aria-label={t('开始实时对话', 'Start voice conversation')} title={hint} aria-description={hint} data-agent-confirm={hint}
    onClick={startCall}><Wave size={20} strokeWidth={2} /></IconButton>
  const feedback = recording && createPortal(<div className="vb-phone-feedback" data-action={phone.action} data-reduced={voice?.reduced || undefined}>
    {preview && <p data-agent-hidden dir="auto">{preview}</p>}
    <VoiceWave energy={energy} reduced={!!voice?.reduced} />
    <strong role="status">{phase === 'preparing' ? status : phone.prompt}</strong>
    <small>{phone.hint}</small>
  </div>, document.body)
  return { mode, text, controls, dictate, startCall, call: emptyDraft(draft.state) && call, phone: compact ? phone : undefined, feedback }
}
