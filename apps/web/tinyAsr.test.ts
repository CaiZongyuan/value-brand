// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { downmixToMono16k, transcribeFileDetailed, type TinyAsrFileRuntime } from './tinyAsr'
import { transcribe, transcribeDetailed } from './localTranscription'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function stubAudioBuffer(channels: Float32Array[], sampleRate = 16000) {
  const length = channels[0]?.length ?? 0
  vi.stubGlobal('OfflineAudioContext', class {
    async decodeAudioData() {
      return {
        length,
        numberOfChannels: channels.length,
        sampleRate,
        getChannelData: (index: number) => channels[index],
      }
    }
  })
}

function makeBlob() {
  const blob = new Blob([new Uint8Array(8)], { type: 'audio/wav' })
  Object.defineProperty(blob, 'arrayBuffer', { value: async () => new ArrayBuffer(8) })
  return blob
}

test('downmixToMono16k averages all stereo/multi-channel inputs and resamples to 16 kHz', () => {
  const ch0 = new Float32Array([1.0, 0.0, -1.0, 0.5])
  const ch1 = new Float32Array([0.0, 1.0, 1.0, Number.NaN])
  const mono = downmixToMono16k({
    length: 4,
    numberOfChannels: 2,
    sampleRate: 16000,
    getChannelData: i => (i === 0 ? ch0 : ch1),
  })
  expect(Array.from(mono)).toEqual([0.5, 0.5, 0.0, 0.25])

  // 32 kHz -> 16 kHz downsampling halves length cleanly
  const hiRate = new Float32Array([0.0, 0.25, 0.5, 0.75, 1.0, 1.0])
  const resampled = downmixToMono16k({
    length: hiRate.length,
    numberOfChannels: 1,
    sampleRate: 32000,
    getChannelData: () => hiRate,
  })
  expect(resampled.length).toBe(3)
  expect(resampled[0]).toBeCloseTo(0.0, 5)
  expect(resampled[1]).toBeCloseTo(0.5, 5)
  expect(resampled[2]).toBeCloseTo(1.0, 5)
})

test('TinyASR file mode uses worker type:"file" protocol, downmixes stereo, handles >120s audio, and returns structured segments', async () => {
  // 130 seconds at 16 kHz (> 120s streaming SessionLimit) with stereo audio where voice is on ch1.
  const totalSamples = 130 * 16000
  const left = new Float32Array(totalSamples).fill(0.0)
  const right = new Float32Array(totalSamples).fill(0.6)
  stubAudioBuffer([left, right], 16000)

  const posted: Array<Record<string, unknown>> = []
  let terminated = false
  const workerScript = new TextEncoder().encode('if (m.type === "file") x.tinyasr_file_new();').buffer

  const runtime: TinyAsrFileRuntime = {
    async loadAssets() {
      return {
        directory: new URL('http://localhost/speech-runtime/build/tinyasr/'),
        modelFor: (language: string) => (language === 'zh-Hans' ? 'zh.tzf' : 'en-ru-uk.tzf'),
        verify: async (_name: string, bytes: ArrayBuffer) => bytes,
      }
    },
    async readAsset(url: URL) {
      if (url.pathname.endsWith('/worker.js')) return workerScript.slice(0)
      return new Uint8Array([1, 2, 3, 4]).buffer
    },
    createWorker() {
      const fakeWorker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        onmessageerror: null as ((event: MessageEvent) => void) | null,
        terminate() {
          terminated = true
        },
        postMessage(message: Record<string, unknown>) {
          posted.push(message)
          queueMicrotask(() => {
            if (terminated) return
            if (message.type === 'init') {
              fakeWorker.onmessage?.({ data: { type: 'ready', threads: 1 } } as MessageEvent)
            } else if (message.type === 'model') {
              fakeWorker.onmessage?.({ data: { type: 'loaded', file: message.file, ms: 1 } } as MessageEvent)
            } else if (message.type === 'file') {
              fakeWorker.onmessage?.({
                data: {
                  type: 'events',
                  ev: [{
                    type: 'commit',
                    words: [
                      { text: '你好', start: 0.1, end: 0.6 },
                      { text: '世界', start: 0.7, end: 1.2, join: true },
                    ],
                  }],
                },
              } as MessageEvent)
              fakeWorker.onmessage?.({ data: { type: 'progress', done: 0.5, lang: 'zh-Hans' } } as MessageEvent)
              fakeWorker.onmessage?.({
                data: {
                  type: 'events',
                  ev: [{
                    type: 'commit',
                    words: [{ text: '完成了', start: 125.0, end: 126.4 }],
                  }],
                },
              } as MessageEvent)
              fakeWorker.onmessage?.({ data: { type: 'progress', done: 1.0, lang: 'zh-Hans' } } as MessageEvent)
              fakeWorker.onmessage?.({ data: { type: 'filedone', rtf: 0.12, lang: 'zh-Hans' } } as MessageEvent)
            }
          })
        },
      }
      return fakeWorker as unknown as Worker
    },
  }

  const progress: number[] = []
  const detailed = await transcribeDetailed('tiny', 'zh-CN', makeBlob(), new AbortController().signal, {
    onProgress: value => progress.push(value),
    _runtime: runtime,
  })

  expect(detailed.text).toBe('你好世界 完成了')
  expect(detailed.lang).toBe('zh-Hans')
  expect(detailed.segments).toHaveLength(2)
  expect(detailed.segments?.[0]).toMatchObject({ text: '你好世界', start: 0.1, end: 1.2 })
  expect(detailed.segments?.[1]).toMatchObject({ text: '完成了', start: 125.0, end: 126.4 })
  expect(progress).toEqual([0.5, 1.0])
  expect(terminated).toBe(true)

  const fileMessage = posted.find(item => item.type === 'file')!
  expect(fileMessage.file).toBe('zh.tzf')
  expect(fileMessage.lang).toBe('zh-Hans')
  const pcm = fileMessage.x as Float32Array
  expect(pcm.length).toBe(totalSamples)
  // Stereo (0.0 + 0.6) / 2 = 0.3
  expect(pcm[0]).toBeCloseTo(0.3, 5)
  expect(pcm[totalSamples - 1]).toBeCloseTo(0.3, 5)

  // Backward-compatible transcribe() still returns plain text string
  terminated = false
  const plain = await transcribe('tiny', 'zh-CN', makeBlob(), new AbortController().signal, { _runtime: runtime })
  expect(plain).toBe('你好世界 完成了')
})

test('falls back gracefully to streaming session mode when worker build lacks tinyasr_file_new', async () => {
  const ch0 = new Float32Array(6000).fill(0.4)
  const ch1 = new Float32Array(6000).fill(0.8)
  stubAudioBuffer([ch0, ch1], 16000)

  const pushed: Float32Array[] = []
  const legacyWorkerScript = new TextEncoder().encode('// legacy streaming-only worker').buffer
  const createWorker = vi.fn()

  const runtime: TinyAsrFileRuntime = {
    async loadAssets() {
      return {
        directory: new URL('http://localhost/speech-runtime/build/tinyasr/'),
        modelFor: () => 'en-ru-uk.tzf',
        verify: async (_name: string, bytes: ArrayBuffer) => bytes,
      }
    },
    async readAsset() {
      return legacyWorkerScript.slice(0)
    },
    createWorker,
    async openStream(language: string) {
      expect(language).toBe('en')
      return {
        async push(samples: Float32Array) {
          pushed.push(new Float32Array(samples))
          return { stable: 'hello', provisional: '' }
        },
        async finish() {
          return {
            stable: 'hello world',
            provisional: '',
            events: [{ type: 'commit', words: [{ text: 'hello', start: 0, end: 0.2 }, { text: 'world', start: 0.25, end: 0.4 }] }],
          }
        },
        close() {},
      }
    },
  }

  const result = await transcribeFileDetailed('en-US', makeBlob(), new AbortController().signal, { _runtime: runtime })
  expect(createWorker).not.toHaveBeenCalled()
  expect(result.mode).toBe('stream')
  expect(result.text).toBe('hello world')
  expect(result.segments?.[0]).toMatchObject({ text: 'hello world', start: 0, end: 0.4 })
  // Confirm stereo downmix (0.4 + 0.8) / 2 = 0.6 was passed to fallback stream too
  expect(pushed.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(6000)
  expect(pushed[0][0]).toBeCloseTo(0.6, 5)
})

test('aborting file mode terminates worker immediately without falling back', async () => {
  stubAudioBuffer([new Float32Array(1600)], 16000)
  const controller = new AbortController()
  let terminated = false
  const openStream = vi.fn()
  const workerScript = new TextEncoder().encode('x.tinyasr_file_new').buffer

  const runtime: TinyAsrFileRuntime = {
    async loadAssets() {
      return {
        directory: new URL('http://localhost/speech-runtime/build/tinyasr/'),
        modelFor: () => 'zh.tzf',
        verify: async (_name: string, bytes: ArrayBuffer) => bytes,
      }
    },
    async readAsset(url: URL) {
      if (url.pathname.endsWith('/worker.js')) return workerScript.slice(0)
      return new Uint8Array(4).buffer
    },
    createWorker() {
      return {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        terminate() {
          terminated = true
        },
        postMessage() {
          controller.abort(new DOMException('Cancelled', 'AbortError'))
        },
      } as unknown as Worker
    },
    openStream,
  }

  await expect(transcribeFileDetailed('zh-CN', makeBlob(), controller.signal, { _runtime: runtime })).rejects.toThrow()
  expect(terminated).toBe(true)
  expect(openStream).not.toHaveBeenCalled()
})
