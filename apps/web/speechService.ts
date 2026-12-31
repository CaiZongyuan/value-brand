import { jsonPost, type SpeechInput, type VoiceProfile } from '../../packages/contracts'
import type { createClient } from '../../packages/client-runtime'
import { androidSpeech } from '../mobile/speech'
import { platform } from '../mobile/bridge'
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

export function voiceService(scope: string, request?: RequestAudio): VoiceService | undefined {
  if (platform === 'android') return androidSpeech(scope)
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
