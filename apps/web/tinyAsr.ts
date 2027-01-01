import captureUrl from './voice-capture.js?url&no-inline'
import type { Listening } from './localTranscription'
import { NearSpeech } from './nearSpeech'

declare const __VB_TINY_ASR__: string[]

export type TranscriptWord = {
  text: string
  start?: number
  end?: number
  join?: boolean
}

export type TranscriptSegment = {
  text: string
  start?: number
  end?: number
  words?: TranscriptWord[]
}

export type FileTranscriptionResult = {
  text: string
  segments?: TranscriptSegment[]
  lang?: string
  mode: 'file' | 'stream'
}

export type FileTranscriptionOptions = {
  onProgress?: (done: number) => void
  /** Internal test hook overrides; production callers omit these. */
  _runtime?: TinyAsrFileRuntime
}

export type TinyAsrFileRuntime = {
  loadAssets?: () => Promise<{
    directory: URL
    modelFor(language: string): string
    verify(name: string, bytes: ArrayBuffer): Promise<ArrayBuffer>
  }>
  readAsset?: (url: URL, signal: AbortSignal) => Promise<ArrayBuffer>
  createWorker?: (script: ArrayBuffer) => Worker
  openStream?: (language: string, signal: AbortSignal) => Promise<Recognizer>
}

type TinyAsrEvent =
  | { type: 'commit'; words?: TranscriptWord[] }
  | { type: 'eou'; p?: number }
  | { type: string; p?: number; words?: TranscriptWord[] }

type Transcript = { stable: string; provisional: string; events?: TinyAsrEvent[] }
type Recognizer = {
  push(samples: Float32Array): Promise<Transcript>
  finish(): Promise<Transcript>
  close(): void
}

class FileModeUnsupportedError extends Error {
  constructor(message = 'TinyASR worker does not support file mode') {
    super(message)
    this.name = 'FileModeUnsupportedError'
  }
}

export function hasTinyAsr(lang: string) {
  return typeof __VB_TINY_ASR__ !== 'undefined' && __VB_TINY_ASR__.includes(lang)
}

function tinyLanguage(lang: string) {
  return lang === 'zh-CN' ? 'zh-Hans' : 'en'
}

function joinWords(words: TranscriptWord[], prefix = ''): string {
  let text = ''
  let previous = prefix
  for (const word of words) {
    if (previous && !previous.endsWith('\n') && !word.join && !word.text.startsWith('\n')) text += ' '
    text += word.text
    previous = word.text
  }
  return text
}

function segmentFromWords(words: TranscriptWord[]): TranscriptSegment | undefined {
  const text = joinWords(words).trim()
  if (!text) return undefined
  let start: number | undefined
  let end: number | undefined
  for (const word of words) {
    if (start === undefined && typeof word.start === 'number' && Number.isFinite(word.start)) {
      start = word.start
    }
    if (typeof word.end === 'number' && Number.isFinite(word.end)) {
      end = word.end
    }
  }
  return {
    text,
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    words,
  }
}

/**
 * Downmix any multi-channel AudioBuffer (e.g. stereo `(ch0 + ch1) / 2`) into finite mono
 * 16 kHz PCM samples suitable for TinyASR.
 */
export function downmixToMono16k(
  audio: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'getChannelData'> & { sampleRate?: number },
): Float32Array {
  const length = audio.length
  const channels = Math.max(1, audio.numberOfChannels || 1)
  const mono = new Float32Array(length)
  if (channels === 1) {
    const src = audio.getChannelData(0)
    for (let i = 0; i < length; i++) {
      const sample = src[i]
      mono[i] = Number.isFinite(sample) ? sample : 0
    }
  } else {
    const inputs = Array.from({ length: channels }, (_, channel) => audio.getChannelData(channel))
    const scale = 1 / channels
    for (let i = 0; i < length; i++) {
      let sum = 0
      for (let channel = 0; channel < channels; channel++) {
        const sample = inputs[channel][i]
        if (Number.isFinite(sample)) sum += sample
      }
      mono[i] = sum * scale
    }
  }
  const rate = audio.sampleRate
  if (!rate || !Number.isFinite(rate) || rate <= 0 || Math.round(rate) === 16000 || length === 0) {
    return mono
  }
  const targetLength = Math.max(1, Math.round((length * 16000) / rate))
  const resampled = new Float32Array(targetLength)
  const ratio = rate / 16000
  for (let i = 0; i < targetLength; i++) {
    const position = i * ratio
    const left = Math.floor(position)
    const right = Math.min(length - 1, left + 1)
    const fraction = position - left
    resampled[i] = mono[left] * (1 - fraction) + mono[right] * fraction
  }
  return resampled
}

async function open(lang: string, signal: AbortSignal, openStream?: TinyAsrFileRuntime['openStream']) {
  const language = tinyLanguage(lang)
  const session = openStream
    ? await openStream(language, signal)
    : await (async () => {
        const url = new URL('./speech-runtime/browser.mjs', document.baseURI)
        const sdk: { openTinyAsr(options: { language: string }): Promise<Recognizer> } = await import(/* @vite-ignore */ url.href)
        signal.throwIfAborted()
        return sdk.openTinyAsr({ language })
      })()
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

async function defaultReadAsset(url: URL, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { mode: 'same-origin', signal })
  if (!response.ok) throw new Error(`Local asset fetch failed (${response.status}) for ${url}`)
  return response.arrayBuffer()
}

function defaultCreateWorker(script: ArrayBuffer): Worker {
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
  try {
    return new Worker(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function transcribeWithFileWorker(
  lang: string,
  samples: Float32Array,
  signal: AbortSignal,
  options?: FileTranscriptionOptions,
): Promise<FileTranscriptionResult> {
  const runtime = options?._runtime
  const language = tinyLanguage(lang)
  let assets: {
    directory: URL
    modelFor(language: string): string
    verify(name: string, bytes: ArrayBuffer): Promise<ArrayBuffer>
  }
  try {
    assets = runtime?.loadAssets
      ? await runtime.loadAssets()
      : await import(/* @vite-ignore */ new URL('./speech-runtime/tinyasr-assets.mjs', document.baseURI).href)
  } catch {
    throw new FileModeUnsupportedError('TinyASR assets module unavailable')
  }
  signal.throwIfAborted()
  if (typeof assets?.modelFor !== 'function' || typeof assets?.verify !== 'function' || !assets?.directory) {
    throw new FileModeUnsupportedError('TinyASR assets module incomplete')
  }

  const read = runtime?.readAsset ?? defaultReadAsset
  const load = async (name: string) => {
    const raw = await read(new URL(name, assets.directory), signal)
    signal.throwIfAborted()
    return assets.verify(name, raw)
  }

  const script = await load('worker.js')
  const workerSource = new TextDecoder().decode(script)
  // Older worker builds only implement streaming session messages without `tinyasr_file_new`.
  if (!workerSource.includes('tinyasr_file_new')) {
    throw new FileModeUnsupportedError('TinyASR worker build lacks file mode')
  }

  const modelFile = assets.modelFor(language)
  const [engine, vad, model] = await Promise.all([load('tinyasr.wasm'), load('silero_vad.onnx'), load(modelFile)])
  signal.throwIfAborted()

  const createWorker = runtime?.createWorker ?? defaultCreateWorker
  const worker = createWorker(script)
  let closed = false

  return new Promise<FileTranscriptionResult>((resolve, reject) => {
    let stage: 'ready' | 'loaded' | 'filedone' = 'ready'
    let fullText = ''
    const segments: TranscriptSegment[] = []

    function cleanup() {
      if (closed) return
      closed = true
      signal.removeEventListener('abort', onAbort)
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      worker.terminate()
    }

    function fail(error: unknown) {
      cleanup()
      reject(error)
    }

    function onAbort() {
      fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) return onAbort()

    worker.onerror = event => fail(new Error(event.message || 'TinyASR worker error'))
    worker.onmessageerror = () => fail(new Error('TinyASR message transfer failed'))
    worker.onmessage = ({ data: message }: MessageEvent<{
      type?: string
      text?: string
      ev?: TinyAsrEvent[]
      done?: number
      lang?: string
    }>) => {
      if (closed) return
      if (!message || typeof message.type !== 'string') {
        return fail(new Error('Unexpected TinyASR worker reply'))
      }
      if (message.type === 'error') {
        const text = message.text || 'TinyASR file error'
        if (stage === 'filedone' && /tinyasr_file|unknown|unsupported/i.test(text)) {
          return fail(new FileModeUnsupportedError(text))
        }
        return fail(new Error(text))
      }
      if (stage === 'ready') {
        if (message.type !== 'ready') return fail(new Error('Unexpected TinyASR init reply'))
        stage = 'loaded'
        worker.postMessage({ type: 'model', file: modelFile, buf: model }, [model])
        return
      }
      if (stage === 'loaded') {
        if (message.type !== 'loaded') return fail(new Error('Unexpected TinyASR model reply'))
        stage = 'filedone'
        // Copy samples so the caller's PCM buffer remains intact if fallback is needed.
        const copy = new Float32Array(samples)
        worker.postMessage({ type: 'file', file: modelFile, lang: language, x: copy }, [copy.buffer])
        return
      }
      if (message.type === 'events') {
        for (const event of message.ev ?? []) {
          if (event.type === 'commit' && Array.isArray(event.words) && event.words.length > 0) {
            fullText += joinWords(event.words, fullText)
            const segment = segmentFromWords(event.words)
            if (segment) segments.push(segment)
          }
        }
        return
      }
      if (message.type === 'progress') {
        if (typeof message.done === 'number' && Number.isFinite(message.done)) {
          options?.onProgress?.(Math.max(0, Math.min(1, message.done)))
        }
        return
      }
      if (message.type === 'filedone') {
        const text = fullText.trim()
        cleanup()
        if (!text) return reject(new Error('Empty transcript'))
        resolve({
          text,
          ...(segments.length ? { segments } : {}),
          lang: message.lang || language,
          mode: 'file',
        })
        return
      }
      fail(new Error('Unexpected TinyASR file reply'))
    }

    worker.postMessage({ type: 'init', wasm: engine, vad, threads: 1 }, [engine, vad])
  })
}

async function transcribeWithStreamingFallback(
  lang: string,
  samples: Float32Array,
  signal: AbortSignal,
  options?: FileTranscriptionOptions,
): Promise<FileTranscriptionResult> {
  const session = await open(lang, signal, options?._runtime?.openStream)
  const segments: TranscriptSegment[] = []
  const collectEvents = (events?: TinyAsrEvent[]) => {
    for (const event of events ?? []) {
      if (event.type === 'commit' && Array.isArray(event.words) && event.words.length > 0) {
        const segment = segmentFromWords(event.words)
        if (segment) segments.push(segment)
      }
    }
  }
  try {
    for (let i = 0; i < samples.length; i += 5120) {
      signal.throwIfAborted()
      const res = await session.push(samples.subarray(i, i + 5120))
      collectEvents(res.events)
      if (samples.length > 0) {
        options?.onProgress?.(Math.min(1, (i + 5120) / samples.length))
      }
    }
    const final = await session.finish()
    collectEvents(final.events)
    const text = final.stable.trim()
    if (!text) throw new Error()
    return {
      text,
      ...(segments.length ? { segments } : {}),
      lang: tinyLanguage(lang),
      mode: 'stream',
    }
  } finally {
    session.close()
  }
}

/**
 * Offline file transcription using TinyASR's `type: "file"` worker protocol (5s chunked
 * `tinyasr_file_new/push/next`, timed word offsets, progress callbacks, no 120s SessionLimit).
 * Gracefully falls back to streaming session mode when an older worker build lacks `file` mode.
 */
export async function transcribeFileDetailed(
  lang: string,
  blob: Blob,
  signal: AbortSignal,
  options?: FileTranscriptionOptions,
): Promise<FileTranscriptionResult> {
  const decoder = new OfflineAudioContext(1, 1, 16000)
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer())
  signal.throwIfAborted()
  const samples = downmixToMono16k(audio)
  try {
    return await transcribeWithFileWorker(lang, samples, signal, options)
  } catch (error) {
    if (signal.aborted || !(error instanceof FileModeUnsupportedError)) throw error
    return transcribeWithStreamingFallback(lang, samples, signal, options)
  }
}

export async function transcribeFile(
  lang: string,
  blob: Blob,
  signal: AbortSignal,
  options?: FileTranscriptionOptions,
) {
  return (await transcribeFileDetailed(lang, blob, signal, options)).text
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
