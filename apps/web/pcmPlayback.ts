import { voiceSampleRate } from '../../packages/contracts'
import playbackUrl from './voice-playback.js?url&no-inline'

// NeuTTS can deliver just 20 + 160 ms before its first long decode.
const prebuffer = voiceSampleRate * 0.24

type LevelListener = (rms: number) => void
export type WatchLevel = (receive: LevelListener) => () => void

// Read NeuTTS's mono PCM16 directly so the HTML player keeps its own audio route.
async function wavSamples(wav: Blob) {
  const bytes = await wav.arrayBuffer()
  const view = new DataView(bytes)
  const header = String.fromCharCode(...new Uint8Array(bytes, 0, 44))
  if (!header.startsWith('RIFF') || !header.startsWith('WAVEfmt ', 8) || !header.startsWith('data', 36) ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 ||
      view.getUint32(24, true) !== voiceSampleRate || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== bytes.byteLength - 44) return
  return new Int16Array(bytes, 44)
}

export function wavLevels(audio: HTMLAudioElement, wav: Blob): WatchLevel {
  let samples: ReturnType<typeof wavSamples> | undefined
  return receive => {
    let stopped = false
    let timer: number | undefined
    samples ??= wavSamples(wav).catch(() => undefined)
    void samples.then(pcm => {
      if (stopped || !pcm) return
      const measure = () => {
        const end = Math.min(pcm.length, Math.floor(audio.currentTime * voiceSampleRate))
        const start = Math.max(0, end - voiceSampleRate / 20)
        let power = 0
        for (let i = start; i < end; i++) power += pcm[i] * pcm[i]
        receive(audio.muted || end === start ? 0 : Math.sqrt(power / (end - start)) * audio.volume / 32768)
      }
      measure()
      timer = window.setInterval(measure, 50)
    })
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }
}

// Keep one sink for the entire reply, including pauses and sentence handoffs.
export class PcmOutput {
  private context = new AudioContext({ sampleRate: voiceSampleRate, latencyHint: 'playback' })
  private node?: AudioWorkletNode
  private sequence = 0
  private stopped = false
  private paused = false
  private shutdown?: number
  private level?: LevelListener

  constructor(private event: (type: 'playing' | 'waiting' | 'ending' | 'ended' | 'error') => void) {}

  async open() {
    await Promise.all([this.context.audioWorklet.addModule(playbackUrl), this.context.resume()])
    if (this.stopped) return
    // Some Android sinks pull several batches together when the stream starts.
    const batch = Math.ceil((this.context.baseLatency || 0) * voiceSampleRate)
    const node = new AudioWorkletNode(this.context, 'voice-playback', {
      numberOfInputs: 0,
      outputChannelCount: [1],
      processorOptions: { reserve: Math.max(prebuffer, batch * 3) },
    })
    this.node = node
    node.port.onmessage = ({ data }) => {
      if (data.type === 'stopped') {
        // The sink can still be playing the render batch that contains the fade-out.
        clearTimeout(this.shutdown)
        this.shutdown = window.setTimeout(() => this.close(), this.context.baseLatency * 1000)
        return
      }
      if (this.stopped || data.id !== this.sequence) return
      if (data.type === 'level') {
        if (!this.paused) this.level?.(data.rms)
      } else this.event(data.type)
    }
    node.onprocessorerror = () => { if (!this.stopped) this.event('error') }
    if (this.paused) node.port.postMessage({ paused: true })
    node.connect(this.context.destination)
  }

  watchLevel: WatchLevel = receive => {
    this.level = receive
    this.node?.port.postMessage({ meter: true })
    return () => {
      this.level = undefined
      if (!this.stopped) this.node?.port.postMessage({ meter: false })
    }
  }

  begin() {
    this.sequence++
  }

  write(pcm: Float32Array) {
    this.node?.port.postMessage({ id: this.sequence, pcm }, [pcm.buffer as ArrayBuffer])
  }

  end() {
    this.node?.port.postMessage({ end: this.sequence })
  }

  pause(paused: boolean) {
    this.paused = paused
    this.node?.port.postMessage({ paused })
  }

  stop() {
    this.stopped = true
    if (!this.node) return this.close()
    this.node.port.postMessage({ stop: true })
    // A suspended or backgrounded worklet may never get another render quantum.
    this.shutdown = window.setTimeout(() => this.close(), 500)
  }

  private close() {
    clearTimeout(this.shutdown)
    this.node?.port.close()
    this.node?.disconnect()
    this.node = undefined
    void this.context.close().catch(() => {})
  }
}

// A prefetched sentence stays here until the reader checks the visible text again.
export class PcmPlayback {
  private buffered: Float32Array[] = []
  private frames = 0
  private output?: PcmOutput
  private complete = false
  ending = false

  get ready() {
    return this.complete || this.frames >= prebuffer
  }

  append(samples: Float32Array) {
    this.frames += samples.length
    if (this.output) this.output.write(samples)
    else this.buffered.push(samples)
  }

  start(output: PcmOutput) {
    this.output = output
    output.begin()
    for (const samples of this.buffered) output.write(samples)
    this.buffered = []
    if (this.complete) output.end()
  }

  end() {
    this.complete = true
    this.output?.end()
  }
}
