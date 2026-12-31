import { Capacitor, registerPlugin } from '@capacitor/core'
import { speechLanguage, type VoiceProfile } from '../../packages/contracts'
import { getLocale } from '../../packages/ui/i18n'
import type { ClipEvent, SpeechClip, VoiceService } from '../web/speechService'
import { blobBase64 } from './bridge'

type Job = { scope: string; job: string; language: string }
type AudioChunk = { pcm: string } | { done: true }
type PlaybackEvent = { type: 'ready' | 'playing' | 'waiting' | 'ended' } | { type: 'level'; rms: number }
const speech = registerPlugin<{
  prepare(input: { scope: string; speaker: string; language: string }): Promise<void>
  stream(input: Job & { text: string; speaker: string }, callback: (event: AudioChunk, error?: Error) => void): Promise<string>
  speak(input: Job & { text: string; speaker: string }, callback: (event: PlaybackEvent, error?: Error) => void): Promise<string>
  playback(input: { job: string; paused: boolean }): Promise<void>
  cancel(input: { job: string }): Promise<void>
  list(input: { scope: string }): Promise<{ voices: VoiceProfile[] }>
  add(input: Job & VoiceProfile & { transcript: string; wav: string }): Promise<VoiceProfile>
  remove(input: { scope: string; id: string }): Promise<void>
}>('VivianSpeech')

function nativeClip(scope: string, text: string, speaker: string, event: (type: ClipEvent) => void): SpeechClip {
  const job = crypto.randomUUID()
  let stopped = false
  let meter: ((level: number) => void) | undefined
  let ready = false
  let settle!: () => void
  let reject!: (reason: unknown) => void
  const prepared = new Promise<void>((resolve, fail) => { settle = resolve; reject = fail })
  const timeout = setTimeout(() => fail(new Error('Speech timed out')), 50000)
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timeout)
    meter = undefined
    void speech.cancel({ job }).catch(() => {})
    if (!ready) reject(new DOMException('Stopped', 'AbortError'))
  }
  function fail(reason: unknown) {
    if (stopped) return
    if (!ready) reject(reason)
    stop()
    if (ready) event('error')
  }
  void speech.speak({ scope, text, speaker, language: speechLanguage(text), job }, (data, error) => {
    if (stopped) return
    if (error || !data) return fail(error)
    if (data.type === 'ready') {
      ready = true
      clearTimeout(timeout)
      settle()
    } else if (data.type === 'level') {
      meter?.(data.rms)
    } else {
      if (data.type === 'ended') {
        stopped = true
        meter = undefined
      }
      event(data.type)
    }
  }).catch(fail)
  return {
    ready: prepared,
    pause(paused) { if (!stopped) void speech.playback({ job, paused }).catch(fail) },
    stop,
    watchLevel(listener) {
      meter = listener
      return () => { if (meter === listener) meter = undefined }
    },
  }
}

async function run<T>(signal: AbortSignal, start: (job: string) => Promise<T>) {
  signal.throwIfAborted()
  const job = crypto.randomUUID()
  const cancel = () => { void speech.cancel({ job }).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await start(job)
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export function androidSpeech(scope: string): VoiceService | undefined {
  if (!Capacitor.isPluginAvailable('VivianSpeech')) return
  return {
    onDevice: true,
    openClip: import.meta.env?.VITE_NATIVE_CHAT === '1'
      ? ({ text, speaker = 'katy' }, event) => nativeClip(scope, text, speaker, event)
      : undefined,
    prepare(speaker = 'katy') {
      void speech.prepare({ scope, speaker, language: getLocale() === 'en' ? 'en' : 'zh' }).catch(() => {})
    },
    stream({ text, speaker = 'katy' }, signal, receive) {
      return run<void>(signal, job => new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        const input = { scope, job, text, speaker, language: speechLanguage(text) }
        void speech.stream(input, (event, error) => {
          if (signal.aborted) return
          if (error || 'done' in event) {
            signal.removeEventListener('abort', abort)
            if (error) reject(error)
            else resolve()
            return
          }
          try {
            const binary = atob(event.pcm)
            const samples = new Float32Array(binary.length / 2)
            for (let i = 0; i < samples.length; i++) {
              const value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8)
              samples[i] = (value >= 32768 ? value - 65536 : value) / 32768
            }
            receive(samples)
          } catch (reason) {
            reject(reason)
          }
        }).catch(reject)
      }))
    },
    async list(signal) {
      const { voices } = await speech.list({ scope })
      signal.throwIfAborted()
      return voices
    },
    async add({ id, name, transcript, wav }, signal) {
      const data = await blobBase64(wav)
      return run(signal, job => speech.add({ scope, job, id, name, transcript, language: speechLanguage(transcript), wav: data }))
    },
    remove: id => speech.remove({ scope, id }),
  }
}
