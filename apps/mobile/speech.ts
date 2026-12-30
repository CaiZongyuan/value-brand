import { Capacitor, registerPlugin } from '@capacitor/core'
import { speechLanguage, type VoiceProfile } from '../../packages/contracts'
import { getLocale } from '../../packages/ui/i18n'
import type { VoiceService } from '../web/speechService'
import { blobBase64 } from './bridge'

type Job = { scope: string; job: string; language: string }
type AudioChunk = { pcm: string } | { done: true }
const speech = registerPlugin<{
  prepare(input: { scope: string; speaker: string; language: string }): Promise<void>
  stream(input: Job & { text: string; speaker: string }, callback: (event: AudioChunk, error?: Error) => void): Promise<string>
  cancel(input: { job: string }): Promise<void>
  list(input: { scope: string }): Promise<{ voices: VoiceProfile[] }>
  add(input: Job & VoiceProfile & { transcript: string; wav: string }): Promise<VoiceProfile>
  remove(input: { scope: string; id: string }): Promise<void>
}>('VivianSpeech')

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
