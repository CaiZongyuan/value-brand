import { createContext } from 'react'
import type { SpeechClip, VoiceService } from './speechService'
import { PcmOutput, PcmPlayback, wavLevels, type WatchLevel } from './pcmPlayback'
import { speechSegment, spokenText } from './speechText'

export const SpeechService = createContext<VoiceService | undefined>(undefined)

// On-device speech uses NeuTTS exclusively; OS/browser SpeechSynthesis is intentionally disabled.
export function localVoice(_text: string): undefined {
  return undefined
}

export function voiceForLanguage(_language: string): undefined {
  return undefined
}

export function subscribeVoices(_update: () => void) {
  return () => {}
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
  audible?: (active: boolean, watchLevel?: WatchLevel) => void
  preview?: boolean
}

export function createReader(playing: (active: boolean) => void, done: (failed: boolean) => void, options: ReaderOptions = {}) {
  const { service, speaker, audible } = options
  stopReading()
  const controller = new AbortController()
  const { signal } = controller
  let spoken = ''
  let body = ''
  let final = false
  let paused = false
  let player: HTMLAudioElement | PcmPlayback | undefined
  let device: SpeechClip | undefined
  let output: PcmOutput | undefined
  type Clip = { segment: string; wav?: Blob; pcm?: PcmPlayback; native?: SpeechClip; ready?: boolean; failed?: boolean }
  let queued: Clip | undefined

  function releaseAudio() {
    if (!player) return
    if (!(player instanceof PcmPlayback)) {
      player.onplaying = player.onwaiting = player.onended = player.onerror = null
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
    queued?.native?.stop()
    queued = undefined
    device?.stop()
    device = undefined
    releaseAudio()
    output?.stop()
    playing(false)
    audible?.(false)
    done(failed)
  }
  function stop() {
    finish()
  }
  async function synthesize(engine: VoiceService, clip: Clip) {
    try {
      const text = clip.segment.trim()
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(50000)])
      if (engine.onDevice && engine.openClip) {
        const native = engine.openClip({ text, speaker }, type => {
          if (signal.aborted) return
          if (type === 'error' && queued === clip) {
            clip.failed = true
            return next()
          }
          if (device !== native) return
          if (type === 'error') return finish(true)
          if (type === 'ended') {
            device = undefined
            return ended()
          }
          if (type === 'playing' && !paused) audible?.(true, native.watchLevel)
          else audible?.(false)
        })
        clip.native = native
        await native.ready
        clip.ready = true
      } else if (engine.onDevice) {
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
    } else if (type === 'playing' && !paused) audible?.(true, output?.watchLevel)
    else audible?.(false)
  }
  async function play(clip: Clip) {
    try {
      if (clip.failed) throw new Error()
      if (clip.native) {
        device = clip.native
        device.pause(false)
        next()
        return
      }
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
      const watchLevel = audible && wavLevels(audio, clip.wav)
      audio.onplaying = () => {
        if (player !== audio || paused) return
        audible?.(true, watchLevel)
        next()
      }
      audio.onwaiting = () => { if (player === audio) audible?.(false) }
      audio.onended = () => { if (player === audio) ended() }
      audio.onerror = () => { if (player === audio) finish(true) }
      await audio.play()
      if (player === audio) next()
    } catch {
      if (signal.aborted || paused && player && !clip.pcm) return
      releaseAudio()
      // Never fall back to OS/browser speechSynthesis; on-device TTS uses NeuTTS exclusively.
      return finish(true)
    }
  }
  function next() {
    if (paused || signal.aborted) return
    // At most one clip ahead. Never commit a prefetched sentence until it still matches the visible text.
    if (queued) {
      if (!queued.wav && !queued.pcm?.ready && !queued.ready && !queued.failed) return
      if (device) return
      // Hand the next sentence to the same output clock before the last render block drains.
      if (player && !(player instanceof PcmPlayback && player.ending && queued.pcm?.ready && !queued.failed)) return
      const clip = queued
      queued = undefined
      if (body.startsWith(clip.segment, spoken.length)) {
        spoken += clip.segment
        void play(clip)
        return
      }
      clip.native?.stop()
    }
    const rest = body.slice(spoken.length)
    if (!rest.trim()) {
      if (player || device) return
      if (final) finish()
      else playing(false)
      return
    }
    const segment = speechSegment(rest, final, !!audible, spoken.length)
    if (!segment) {
      if (!player && !device) playing(false)
      return
    }
    if (!/[\p{L}\p{N}]/u.test(segment)) {
      spoken += segment
      return queueMicrotask(next)
    }
    if (!service) {
      return finish(true)
    }
    playing(true)
    queued = { segment }
    void synthesize(service, queued)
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
      if (device) {
        device.pause(paused)
        if (!paused) next()
      } else if (output) {
        output.pause(paused)
        if (!paused) next()
      } else if (player && !(player instanceof PcmPlayback)) {
        if (paused) player.pause()
        else void player.play().catch(() => { if (!paused) finish(true) })
      } else if (!paused) next()
    },
    update(text: string, complete: boolean) {
      body = spokenText(text)
      if (!body.startsWith(spoken)) return stop()
      final = complete
      next()
    },
  }
}
