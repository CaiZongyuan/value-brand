import { createContext } from 'react'
import { speechLanguage } from '../../packages/contracts'
import type { VoiceService } from './speechService'
import { PcmOutput, PcmPlayback } from './pcmPlayback'

export const SpeechService = createContext<VoiceService | undefined>(undefined)

export function localVoice(text: string) {
  const language = speechLanguage(text)
  return voiceForLanguage(language === 'zh' ? 'zh-CN' : 'en-US')
}

function deviceVoices() {
  const synth = window.speechSynthesis
  if (!synth?.speak || !synth.cancel || typeof window.SpeechSynthesisUtterance !== 'function') return []
  try {
    return synth.getVoices().filter(voice => voice.localService)
  } catch {
    return []
  }
}

export function voiceForLanguage(language: string) {
  const voices = deviceVoices().filter(voice => voice.lang.split(/[-_]/)[0].toLowerCase() === language.slice(0, 2))
  return voices.find(voice => voice.lang === language) ?? voices[0]
}

export function subscribeVoices(update: () => void) {
  const synth = window.speechSynthesis
  synth?.addEventListener?.('voiceschanged', update)
  return () => synth?.removeEventListener?.('voiceschanged', update)
}

// SpeechSynthesis has one queue per window. Only its current owner may cancel it.
let owner: (() => void) | undefined

export function stopReading() {
  owner?.()
}

export function isReading() {
  return !!owner
}

type ReaderOptions = {
  service?: VoiceService
  speaker?: string
  audible?: (active: boolean) => void
  preview?: boolean
}

export function createReader(playing: (active: boolean) => void, done: (failed: boolean) => void, options: ReaderOptions = {}) {
  const { service, speaker, audible, preview } = options
  stopReading()
  const synth = window.speechSynthesis
  const controller = new AbortController()
  const { signal } = controller
  let spoken = ''
  let body = ''
  let final = false
  let paused = false
  let current: SpeechSynthesisUtterance | undefined
  let player: HTMLAudioElement | PcmPlayback | undefined
  let output: PcmOutput | undefined
  type Clip = { segment: string; wav?: Blob; pcm?: PcmPlayback; failed?: boolean }
  let queued: Clip | undefined

  function releaseAudio() {
    if (!player) return
    if (!(player instanceof PcmPlayback)) {
      player.onplaying = player.onended = player.onerror = null
      player.pause()
      URL.revokeObjectURL(player.src)
      player.removeAttribute('src')
    }
    player = undefined
  }
  function finish(failed = false) {
    if (owner !== stop) return
    owner = undefined
    controller.abort()
    queued = undefined
    releaseAudio()
    output?.stop()
    if (current) {
      synth.cancel()
      if (paused) synth.resume?.()
    }
    playing(false)
    audible?.(false)
    done(failed)
  }
  function stop() {
    finish()
  }
  function speakLocal(segment: string) {
    const voice = localVoice(body)
    if (!voice) return finish(true)
    try {
      const utterance = new SpeechSynthesisUtterance(segment)
      current = utterance
      utterance.voice = voice
      utterance.lang = voice.lang
      utterance.onstart = () => { if (!signal.aborted && current === utterance) audible?.(true) }
      utterance.onend = () => {
        if (signal.aborted || current !== utterance) return
        audible?.(false)
        current = undefined
        next()
      }
      utterance.onerror = () => {
        if (current !== utterance) return
        current = undefined
        finish(true)
      }
      synth.speak(utterance)
    } catch {
      finish(true)
    }
  }
  async function synthesize(engine: VoiceService, clip: Clip) {
    try {
      const text = clip.segment.trim()
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(50000)])
      if (engine.onDevice) {
        await engine.stream({ text, speaker }, timeout, samples => {
          if (signal.aborted || !samples.length) return
          if (queued !== clip && (!clip.pcm || player !== clip.pcm)) return
          clip.pcm ??= new PcmPlayback()
          clip.pcm.append(samples)
          if (queued === clip && clip.pcm.ready) next()
        })
        if (!clip.pcm) throw new Error()
        clip.pcm.end()
      } else {
        const wav = await engine.synthesize({ text, speaker }, timeout)
        if (wav.type !== 'audio/wav' || wav.size <= 44) throw new Error()
        clip.wav = wav
      }
    } catch {
      if (clip.pcm && player === clip.pcm) return finish(true)
      clip.failed = true
    }
    if (!signal.aborted) next()
  }
  function ended() {
    audible?.(false)
    releaseAudio()
    next()
  }
  function playbackEvent(type: 'playing' | 'waiting' | 'ending' | 'ended' | 'error') {
    if (signal.aborted) return
    if (type === 'error') return finish(true)
    if (!(player instanceof PcmPlayback)) return
    if (type === 'ended') return ended()
    if (type === 'ending') {
      player.ending = true
      next()
    } else audible?.(type === 'playing' && !paused)
  }
  async function play(clip: Clip) {
    try {
      if (clip.failed) throw new Error()
      if (clip.pcm) {
        player = clip.pcm
        if (!output) {
          output = new PcmOutput(playbackEvent)
          await output.open()
          if (signal.aborted || player !== clip.pcm) return
        }
        clip.pcm.start(output)
        next()
        return
      }
      if (!clip.wav) throw new Error()
      const audio = new Audio()
      player = audio
      audio.src = URL.createObjectURL(clip.wav)
      audio.onplaying = () => {
        if (player !== audio || paused) return
        audible?.(true)
        next()
      }
      audio.onended = () => { if (player === audio) ended() }
      audio.onerror = () => { if (player === audio) finish(true) }
      await audio.play()
      if (player === audio) next()
    } catch {
      if (signal.aborted || paused && player && !clip.pcm) return
      releaseAudio()
      if (service?.onDevice || preview || speaker) return finish(true)
      speakLocal(clip.segment.trim())
    }
  }
  function next() {
    if (paused || current || signal.aborted) return
    // At most one clip ahead. Never commit a prefetched sentence until it still matches the visible text.
    if (queued) {
      if (!queued.wav && !queued.pcm?.ready && !queued.failed) return
      // Hand the next sentence to the same output clock before the last render block drains.
      if (player && !(player instanceof PcmPlayback && player.ending && queued.pcm?.ready && !queued.failed)) return
      const clip = queued
      queued = undefined
      if (body.startsWith(clip.segment, spoken.length)) {
        spoken += clip.segment
        void play(clip)
        return
      }
    }
    const rest = body.slice(spoken.length)
    if (!rest.trim()) {
      if (player) return
      if (final) finish()
      else playing(false)
      return
    }
    let segment = rest.match(/^[\s\S]{1,159}?(?:[。！？!?\n]|\.(?=\s))/u)?.[0]
    if (!segment && audible && !final) {
      segment = rest.match(/^[\s\S]{5,79}?(?:[，；：]|[,;:](?=\s))/u)?.[0]
    }
    if (!segment && (final || rest.length >= 160)) {
      segment = rest.match(/^[\s\S]{1,159}(?:\s|$)|^[\s\S]{1,160}/u)?.[0]
    }
    if (!segment) {
      if (!player) playing(false)
      return
    }
    if (!/[\p{L}\p{N}]/u.test(segment)) {
      spoken += segment
      return queueMicrotask(next)
    }
    playing(true)
    if (service) {
      queued = { segment }
      void synthesize(service, queued)
    } else {
      spoken += segment
      speakLocal(segment.trim())
    }
  }
  owner = stop
  document.addEventListener('visibilitychange', stop, { signal })
  window.addEventListener('pagehide', stop, { signal })
  window.addEventListener('offline', stop, { signal })
  return {
    stop,
    pause(value: boolean) {
      if (signal.aborted || paused === value) return
      paused = value
      if (paused) audible?.(false)
      if (output) {
        output.pause(paused)
        if (!paused) next()
      } else if (player && !(player instanceof PcmPlayback)) {
        if (paused) player.pause()
        else void player.play().catch(() => { if (!paused) finish(true) })
      } else if (current) {
        if (paused) synth.pause?.()
        else {
          synth.resume?.()
          audible?.(true)
        }
      } else if (!paused) next()
    },
    update(text: string, complete: boolean) {
      if (!text.startsWith(spoken)) return stop()
      body = text
      final = complete
      next()
    },
  }
}
