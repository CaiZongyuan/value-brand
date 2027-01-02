import { jsonPost, speechLanguage, type SpeechInput, type VoiceProfile } from '../../packages/contracts'
import type { createClient } from '../../packages/client-runtime'
import { androidSpeech } from '../mobile/speech'
import { platform, synthesizeOnDevice } from '../mobile/bridge'
import type { WatchLevel } from './pcmPlayback'

export type RequestAudio = ReturnType<typeof createClient>['request']
export type VoiceSampleInput = VoiceProfile & { transcript: string; wav: Blob }
export type SpeechClip = {
  ready: Promise<void>
  pause(paused: boolean): void
  stop(): void
  watchLevel: WatchLevel
}
export type ClipEvent = 'playing' | 'waiting' | 'ended' | 'error'
export type VoiceService = {
  list(signal: AbortSignal): Promise<VoiceProfile[]>
  add(sample: VoiceSampleInput, signal: AbortSignal): Promise<VoiceProfile>
  remove(id: string): Promise<void>
} & ({
  onDevice: false
  synthesize(input: SpeechInput, signal: AbortSignal): Promise<Blob>
} | {
  onDevice: true
  prepare(speaker?: string): void
  openClip?(input: SpeechInput, event: (type: ClipEvent) => void): SpeechClip
  stream(input: SpeechInput, signal: AbortSignal, receive: (pcm: Float32Array) => void): Promise<void>
})

function decodePcm16Base64(base64: string): Float32Array {
  const binary = atob(base64)
  const samples = new Float32Array(Math.floor(binary.length / 2))
  for (let i = 0; i < samples.length; i++) {
    const value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8)
    samples[i] = (value >= 32768 ? value - 65536 : value) / 32768
  }
  return samples
}

function desktopNeuTtsSpeech(): VoiceService | undefined {
  const host = typeof window === 'undefined' ? undefined : window.fiolySpeech
  if (!host || typeof host.synthesizeLocal !== 'function') return undefined
  return {
    onDevice: true,
    prepare() {
      void host.status?.().catch(() => {})
    },
    async stream({ text, speaker = 'katy' }, signal, receive) {
      signal.throwIfAborted()
      const res = await host.synthesizeLocal({
        text,
        speaker,
        language: speechLanguage(text),
        format: 'pcm_s16le',
      })
      signal.throwIfAborted()
      if (!res.ok || res.engine !== 'neutts-local' || !res.audioBase64) {
        throw new Error(res.reason || 'neutts_unavailable')
      }
      const samples = decodePcm16Base64(res.audioBase64)
      if (!samples.length) throw new Error('neutts_empty_audio')
      receive(samples)
    },
    async list() {
      return []
    },
    async add() {
      throw new Error('Desktop local NeuTTS uses built-in voices')
    },
    async remove() {
      throw new Error('Desktop local NeuTTS uses built-in voices')
    },
  }
}

function iosNeuTtsSpeech(): VoiceService | undefined {
  if (platform !== 'ios') return undefined
  return {
    onDevice: true,
    prepare() {},
    async stream({ text, speaker = 'katy' }, signal, receive) {
      signal.throwIfAborted()
      const res = await synthesizeOnDevice({
        text,
        speaker,
        language: speechLanguage(text),
        format: 'pcm_s16le',
        signal,
      })
      signal.throwIfAborted()
      if (!res.ok || res.engine !== 'neutts-local' || !res.audioBase64) {
        throw new Error(res.reason || 'neutts_unavailable')
      }
      const samples = decodePcm16Base64(res.audioBase64)
      if (!samples.length) throw new Error('neutts_empty_audio')
      receive(samples)
    },
    async list() {
      return []
    },
    async add() {
      throw new Error('iOS local NeuTTS uses built-in voices')
    },
    async remove() {
      throw new Error('iOS local NeuTTS uses built-in voices')
    },
  }
}

export function voiceService(scope: string, request?: RequestAudio): VoiceService | undefined {
  if (platform === 'android') return androidSpeech(scope)
  if (platform === 'desktop') return desktopNeuTtsSpeech()
  if (platform === 'ios') return iosNeuTtsSpeech()
  if (!request) return
  return {
    onDevice: false,
    async synthesize(input, signal) {
      const response = await request('/api/speech', { ...jsonPost(input), signal })
      return response.blob()
    },
    async list(signal) {
      const response = await request('/api/speech/voices', { signal })
      return response.json()
    },
    async add({ id, name, transcript, wav }, signal) {
      const body = new FormData()
      body.set('id', id)
      body.set('name', name)
      body.set('transcript', transcript)
      body.set('reference', wav, 'reference.wav')
      const response = await request('/api/speech/voices', { method: 'POST', body, signal })
      return response.json()
    },
    async remove(id) {
      await request('/api/speech/voices/' + encodeURIComponent(id), { method: 'DELETE' })
    },
  }
}
