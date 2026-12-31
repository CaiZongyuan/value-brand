import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useCompanion } from '../../packages/companion'
import type { NativeChatAction, NativeChatRow, NativeVoice } from '../../packages/contracts/native-chat'
import type { useChatDraft } from './ChatDraft'
import type { WatchLevel } from './pcmPlayback'
import { NativeReading } from './ReadAloud'
import { useVoicePlayback } from './VoiceCall'
import { canDictate, emptyDraft, useVoiceSession, type VoiceOptions } from './VoiceChat'
import { useVoicePreferences } from './VoiceSettings'

export const petNames = { flower: 'bonbon', droplet: 'dew', spark: 'iris', octopus: 'coral' } as const

export type VoiceHost = {
  draft: ReturnType<typeof useChatDraft>
  options?: VoiceOptions
  automaticReply?: string
}

type Capture = { id: string; mode: NativeVoice['mode']; finishing?: boolean }
type Narration = { id: string; paused: boolean; automatic: boolean }

function useLevel(active: boolean, energy: RefObject<number>, watch?: WatchLevel) {
  const [level, setLevel] = useState(0)
  useEffect(() => {
    if (!active) return setLevel(0)
    let output = 0
    const unsubscribe = watch?.(value => { output = value })
    const tick = setInterval(() => {
      const value = watch ? output : energy.current
      setLevel(Number.isFinite(value) ? Math.round(Math.max(0, Math.min(value, 1)) * 100) / 100 : 0)
    }, 100)
    return () => {
      clearInterval(tick)
      unsubscribe?.()
    }
  }, [active, energy, watch])
  return level
}

function validOffset(text: string, index: number) {
  if (index > text.length) return false
  // Native selections and JS strings count UTF-16 code units. Never split a surrogate pair.
  const code = text.charCodeAt(index)
  return !(code >= 0xdc00 && code <= 0xdfff)
}

export function useNativeVoice({ draft, options, automaticReply }: VoiceHost, rows: NativeChatRow[], enhanced: boolean) {
  const prefs = useVoicePreferences()
  const enabled = enhanced && !!options && !!prefs
  const pet = useCompanion()
  const [{ reading, error }, setOutput] = useState<{ reading?: Narration; error?: string }>({})
  const capture = useRef<Capture>(null)
  const used = useRef(new Set<string>())
  const reset = useCallback(() => { capture.current = null }, [])
  const session = useVoiceSession(enabled ? options : undefined, draft, error => setOutput({ error }), undefined, reset)
  const { mode, phase, callProps } = session
  const playback = useVoicePlayback(callProps)
  const level = useLevel(!!mode && (phase === 'listening' || playback.speaking), callProps.energy, playback.watchLevel)
  const [motion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)'))
  const [still, setStill] = useState(motion.matches)
  useEffect(() => {
    if (!enabled) return
    const update = () => setStill(motion.matches)
    update()
    motion.addEventListener('change', update)
    return () => motion.removeEventListener('change', update)
  }, [enabled, motion])

  const readable = useMemo(() => {
    const messages = new Map<string, string>()
    if (!options || !rows.length) return messages
    for (const row of options.messages) {
      if (row.sender.kind === 'agent' && row.status === 'sent' && row.text.trim()) messages.set(row.id, row.text)
    }
    return messages
  }, [options?.messages, rows.length])
  // A complete reply inherited from the full editor has already had its auto-read opportunity there.
  const [inheritedReply] = useState(() => automaticReply && readable.has(automaticReply) ? automaticReply : undefined)
  const automatic = prefs?.automatic
  useEffect(() => {
    if (!automatic || !automaticReply || !readable.has(automaticReply) || document.hidden || capture.current) return
    options?.begin()
    if (automaticReply === inheritedReply) return
    setOutput({ reading: { id: automaticReply, automatic: true, paused: false } })
  }, [automatic, automaticReply, inheritedReply, readable, options])
  const current = reading && readable.has(reading.id) && (!reading.automatic || automatic) ? reading : undefined
  useLayoutEffect(() => {
    if (!current && reading) setOutput({})
  }, [current, reading])
  const projected = useMemo(() => {
    if (!enabled || !readable.size) return rows
    return rows.map<NativeChatRow>(row => {
      if (!readable.has(row.id)) return row
      const narration = row.id !== current?.id ? 'idle' : current.paused ? 'paused' : 'playing'
      return { ...row, narration }
    })
  }, [rows, readable, current, enabled])

  function handle(action: NativeChatAction) {
    if (!enabled) return false
    const active = capture.current
    if (action.kind === 'edit') {
      if (active?.mode === 'live') return true
      if (active) session.close()
      if (error) setOutput({})
      return false
    }
    if (action.kind === 'automatic') {
      if (!document.hidden) prefs.save({ automatic: action.enabled, speaker: prefs.speaker })
      return true
    }
    if (action.kind === 'call') {
      if (active?.mode !== 'live' || action.id !== active.id) return true
      if (action.op === 'end') session.close()
      if (action.op === 'stop') playback.stop()
      if (action.op === 'mute' && !callProps.muted || action.op === 'unmute' && callProps.muted && !document.hidden) {
        callProps.toggleMute()
      }
      return true
    }
    if (action.kind === 'dictate' && action.op !== 'start') {
      if (active?.mode !== 'dictate' || action.id !== active.id) return true
      if (action.op === 'cancel' || document.hidden) session.close()
      else if (!active.finishing) {
        active.finishing = true
        session.writeDraft(action.op === 'send')
      }
      return true
    }
    if (active) return true
    if (action.kind === 'narrate') {
      if (document.hidden || !readable.has(action.id)) return true
      setOutput(previous => {
        const target = previous.reading
        if (action.op === 'start') {
          if (target?.id === action.id) return previous
          return { reading: { id: action.id, automatic: false, paused: false } }
        }
        if (target?.id !== action.id) return previous
        if (action.op === 'stop') return {}
        return { reading: { ...target, paused: action.op === 'pause' } }
      })
      return true
    }
    if (action.kind === 'compose' && action.tool === 'voice') return true
    if (action.kind !== 'dictate' && !(action.kind === 'compose' && action.tool === 'call')) return false
    const state = draft.snapshot()
    if (document.hidden || options.approval || state.restoring || !canDictate(state)) return true
    if (action.kind === 'dictate' && action.op === 'start') {
      if (used.current.has(action.id) || !validOffset(state.text, action.start) || !validOffset(state.text, action.end)) return true
      setOutput({})
      used.current.add(action.id)
      capture.current = { id: action.id, mode: 'dictate' }
      void session.start('dictate', action)
    } else {
      if (!emptyDraft(state) || options.messages.some(row => row.status === 'streaming')) return true
      setOutput({})
      capture.current = { id: crypto.randomUUID(), mode: 'live' }
      void session.start('live')
    }
    return true
  }

  function frame() {
    const active = capture.current
    const voice: NativeVoice | undefined = active && mode ? {
      id: active.id, mode, phase, level, reduced: !!still || !!options?.reduced,
      status: mode === 'live' ? playback.status : session.status,
      pet: pet && petNames[pet.shape], preview: callProps.preview, sent: callProps.sent,
      reply: playback.body.current?.textContent?.trim() || undefined,
      playing: playback.playing, speaking: playback.speaking,
    } : undefined
    return enabled ? { rows: projected, automatic, voice } : { rows }
  }

  const content = current ? <NativeReading key={current.id} text={readable.get(current.id)!}
    paused={current.paused} automatic={current.automatic} done={reason => {
      setOutput(previous => previous.reading?.id === current.id ? { error: reason } : previous)
    }} /> : playback.answer && <div hidden data-agent-hidden="">{playback.answer}</div>
  function cancel() {
    if (capture.current) session.close()
  }
  return { frame, handle, cancel, content, error }
}
