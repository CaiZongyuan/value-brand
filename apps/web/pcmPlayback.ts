import { voiceSampleRate } from '../../packages/contracts'

// A prefetched sentence buffers its first chunks until the reader has checked the visible text again.
export class PcmPlayback {
  private buffered: Float32Array[] = []
  private context?: AudioContext
  private endAt = 0
  private last?: AudioBufferSourceNode
  private complete = false
  onended?: () => void

  get ready() {
    // Some voices start with a 20 ms fragment followed by a much larger decoder block.
    return this.complete || this.buffered.length > 1 || this.buffered[0]?.length >= voiceSampleRate / 10
  }

  append(samples: Float32Array) {
    const context = this.context
    if (!context) {
      this.buffered.push(samples)
      return
    }
    const buffer = context.createBuffer(1, samples.length, voiceSampleRate)
    buffer.getChannelData(0).set(samples)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    source.onended = () => {
      if (this.last !== source) return
      this.last = undefined
      if (this.complete) this.onended?.()
    }
    const start = Math.max(context.currentTime, this.endAt)
    source.start(start)
    this.last = source
    this.endAt = start + buffer.duration
  }

  start(context: AudioContext) {
    this.context = context
    for (const samples of this.buffered) this.append(samples)
    this.buffered = []
  }

  end() {
    this.complete = true
    if (this.context && !this.last) this.onended?.()
  }
}
