import captureUrl from './voice-capture.js?url&no-inline'
import type { Listening } from './localTranscription'
import { NearSpeech } from './nearSpeech'

declare const __VB_TINY_ASR__: string[]

type Transcript = { stable: string; provisional: string; events?: { type: string; p?: number }[] }
type Recognizer = {
  push(samples: Float32Array): Promise<Transcript>
  finish(): Promise<Transcript>
  close(): void
}

export function hasTinyAsr(lang: string) {
  return typeof __VB_TINY_ASR__ !== 'undefined' && __VB_TINY_ASR__.includes(lang)
}

async function open(lang: string, signal: AbortSignal) {
  const url = new URL('./speech-runtime/browser.mjs', document.baseURI)
  const sdk: { openTinyAsr(options: { language: string }): Promise<Recognizer> } = await import(/* @vite-ignore */ url.href)
  signal.throwIfAborted()
  const session = await sdk.openTinyAsr({ language: lang === 'zh-CN' ? 'zh-Hans' : 'en' })
  if (signal.aborted) session.close()
  signal.throwIfAborted()
  const close = () => session.close()
  signal.addEventListener('abort', close, { once: true })
  return {
    push: (samples: Float32Array) => session.push(samples),
    async finish() {
      try {
        return await session.finish()
      } finally {
        signal.removeEventListener('abort', close)
      }
    },
    close() {
      signal.removeEventListener('abort', close)
      session.close()
    },
  }
}

export async function transcribeFile(lang: string, blob: Blob, signal: AbortSignal) {
  const decoder = new OfflineAudioContext(1, 1, 16000)
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer())
  signal.throwIfAborted()
  const samples = audio.getChannelData(0)
  const session = await open(lang, signal)
  try {
    for (let i = 0; i < samples.length; i += 5120) {
      signal.throwIfAborted()
      await session.push(samples.subarray(i, i + 5120))
    }
    const text = (await session.finish()).stable.trim()
    if (!text) throw new Error()
    return text
  } finally {
    session.close()
  }
}

function captureContext(live?: boolean) {
  // A silent sink keeps microphone capture from opening a competing speaker track.
  if (live && 'sinkId' in AudioContext.prototype) {
    const options = { latencyHint: 'balanced', sinkId: { type: 'none' } } as const
    try { return new AudioContext(options) } catch { /* Older WebViews only accept device IDs. */ }
  }
  return new AudioContext()
}

export async function listenTiny(lang: string, { signal, update, finish, fail, level, live }: Listening) {
  const context = captureContext(live)
  let stream: MediaStream | undefined
  let node: AudioWorkletNode | undefined
  function release() {
    node?.port.close()
    node?.disconnect()
    node = undefined
    stream?.getTracks().forEach(track => track.stop())
    stream = undefined
    if (context.state !== 'closed') void context.close().catch(() => {})
  }
  signal.addEventListener('abort', release, { once: true })
  if (!context.audioWorklet || !navigator.mediaDevices?.getUserMedia) throw new Error()
  // Electron checks transient user activation before granting microphone access.
  if (window.vivianMicrophone && !window.vivianMicrophone.begin()) throw new Error()
  const permission = navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: !live },
  }).then(input => {
    stream = input
    if (signal.aborted) release()
    signal.throwIfAborted()
    const track = input.getAudioTracks()[0]
    track.addEventListener('ended', fail, { signal })
    track.addEventListener('mute', fail, { signal })
    return input
  })
  const [input] = await Promise.all([permission, context.resume(), context.audioWorklet.addModule(captureUrl)])
  signal.throwIfAborted()
  if (context.sampleRate < 16000 || context.state !== 'running') throw new Error()
  node = new AudioWorkletNode(context, 'voice-capture', { channelCount: 1, channelCountMode: 'explicit' })
  node.onprocessorerror = fail
  node.port.onmessageerror = fail
  // Capture the beginning of a held utterance while the model opens. The SDK accepts one block at a time.
  let model = open(lang, signal)
  void model.catch(fail)
  let queued = 0
  let silence = 0
  let unfinished = false
  let prefix = ''
  const near = live ? new NearSpeech() : undefined
  let tail = Promise.resolve()
  node.port.onmessage = ({ data: input }: MessageEvent<Float32Array | null>) => {
    if (signal.aborted) return
    const data = input && near ? near.filter(input) : input
    if (data === undefined) {
      level?.(0)
      return
    }
    if (queued >= 30) return fail()
    queued++
    let rms = 0
    if (data && (level || live)) {
      let power = 0
      for (const sample of data) power += sample * sample
      rms = Math.sqrt(power / data.length)
      level?.(Math.log1p(40 * Math.max(0, rms - 0.003)) / Math.log(41))
    }
    if (!data) release()
    tail = tail.then(async () => {
      if (signal.aborted) return
      const session = await model
      if (signal.aborted) return
      if (data) {
        const result = await session.push(data)
        if (signal.aborted) return
        if (live) {
          if (rms > 0.005) unfinished = false
          silence = rms <= 0.005 ? silence + data.length : 0
          for (const event of result.events ?? []) {
            if (event.type === 'eou') unfinished = (event.p ?? 0) <= 0.5
          }
          // Keep listening through an unfinished clause. Don't leave a provisional transcript
          // stuck when the near-field gate stops delivering background silence.
          const endpoint = unfinished ? 25600 : 8000
          if (queued === 1 && silence >= endpoint && result.provisional.trim()) {
            const final = await session.finish()
            if (signal.aborted) return
            prefix += final.stable
            model = open(lang, signal)
            void model.catch(fail)
            unfinished = false
            update(prefix, '', true)
            queued--
            return
          }
        }
        update(prefix + result.stable, result.provisional, live && silence >= 8000 && !result.provisional)
      } else {
        const result = await session.finish()
        if (!signal.aborted) finish(prefix + result.stable)
      }
      queued--
    }).catch(fail)
  }
  context.createMediaStreamSource(input).connect(node)
  node.connect(context.destination)
  return () => node?.port.postMessage('finish')
}
