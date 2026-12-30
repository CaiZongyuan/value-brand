import { Capacitor, registerPlugin } from '@capacitor/core'
import { speechLanguage, type VoiceProfile } from '../../packages/contracts'
import type { VoiceService } from '../web/speechService'
import { blobBase64 } from './bridge'

type Job = { scope: string; job: string; language: string }
const speech = registerPlugin<{
  synthesize(input: Job & { text: string; speaker: string }): Promise<{ wav: string }>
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
    async synthesize({ text, speaker = 'katy' }, signal) {
      const { wav } = await run(signal, job => speech.synthesize({ scope, job, text, speaker, language: speechLanguage(text) }))
      const binary = atob(wav)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < bytes.length; index++) bytes[index] = binary.charCodeAt(index)
      return new Blob([bytes], { type: 'audio/wav' })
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
