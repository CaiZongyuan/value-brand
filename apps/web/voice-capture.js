// Keep the hardware clock and average each output interval into mono 16 kHz PCM.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Float32Array(1600)
    this.position = 0
    this.phase = 0
    this.sum = 0
    this.count = 0
    this.done = false
    this.port.onmessage = () => {
      this.done = true
      if (this.position) this.port.postMessage(this.block.slice(0, this.position))
      this.port.postMessage(null)
    }
  }

  process(inputs) {
    if (this.done) return false
    const samples = inputs[0][0]
    if (!samples) return true
    for (let i = 0; i < samples.length; i++) {
      this.sum += samples[i]
      this.count++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      this.block[this.position++] = this.sum / this.count
      this.sum = 0
      this.count = 0
      if (this.position === this.block.length) {
        this.port.postMessage(this.block)
        this.position = 0
      }
    }
    return true
  }
}

registerProcessor('voice-capture', VoiceCapture)
