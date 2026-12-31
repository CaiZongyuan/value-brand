// One mono stream keeps the resampler and output clock continuous across TTS blocks.
class VoicePlayback extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.chunks = []
    this.offset = 0
    this.frames = 0
    this.rendered = 0
    this.boundaries = []
    this.id = 0
    this.paused = false
    this.stopping = false
    this.sealed = false
    this.ending = false
    this.playing = false
    this.fade = Math.round(sampleRate * 0.005)
    this.gain = 0
    this.reserve = processorOptions.reserve
    this.meter = false
    this.windowFrames = Math.ceil(sampleRate / 20)
    this.resetLevel()
    this.port.onmessage = ({ data }) => {
      if (data.stop) this.stopping = true
      else if (data.meter !== undefined) {
        this.meter = data.meter
        this.resetLevel()
      } else if (data.paused !== undefined) {
        this.paused = data.paused
        if (this.paused) this.resetLevel()
        // A provisional interruption may be retracted before the next render quantum.
        if (!this.paused && this.playing) this.notify('playing')
      } else if (data.pcm) {
        if (data.id !== this.id) {
          this.id = data.id
          this.ending = false
          this.sealed = false
        }
        this.chunks.push(data.pcm)
        this.frames += data.pcm.length
      } else if (data.end === this.id) {
        this.sealed = true
        if (this.frames) this.boundaries.push(this.rendered + this.frames)
      }
    }
  }

  notify(type) {
    this.port.postMessage({ type, id: this.id })
  }

  resetLevel() {
    this.power = 0
    this.measured = 0
  }

  measure(output) {
    // Measure after the fades, once per render block, off the sample-copy path.
    let power = 0
    for (let i = 0; i < output.length; i++) power += output[i] * output[i]
    this.power += power
    this.measured += output.length
    if (this.measured < this.windowFrames) return
    this.port.postMessage({ type: 'level', id: this.id, rms: Math.sqrt(this.power / this.measured) })
    this.resetLevel()
  }

  process(_inputs, outputs) {
    const output = outputs[0][0]
    const hold = this.paused || this.stopping
    if (!hold && !this.playing && (this.frames >= this.reserve || (this.sealed && this.frames))) {
      this.playing = true
      this.notify('playing')
    }
    if (this.playing) {
      for (let i = 0; i < output.length && this.frames; i++) {
        if (hold && !this.gain) break
        const chunk = this.chunks[0]
        // Fade only at a real boundary, never at a seam between consecutive chunks.
        const remaining = this.boundaries.length ? this.boundaries[0] - this.rendered : this.frames
        this.gain = Math.min(this.gain + (hold ? -1 : 1), this.fade, remaining - 1)
        output[i] = chunk[this.offset++] * (this.gain / this.fade)
        this.rendered++
        if (this.rendered === this.boundaries[0]) this.boundaries.shift()
        this.frames--
        if (this.offset === chunk.length) {
          this.chunks.shift()
          this.offset = 0
        }
      }
      if (this.meter && !hold) this.measure(output)
      if (!this.frames || (hold && !this.gain)) {
        this.playing = false
        this.resetLevel()
        if (!this.sealed || this.frames) this.notify('waiting')
      }
    }
    if (this.stopping && !this.playing) {
      this.notify('stopped')
      return false
    }
    if (this.sealed && !this.frames) {
      this.sealed = false
      this.notify('ended')
    } else if (this.sealed && !hold && !this.ending && this.frames <= this.reserve) {
      this.ending = true
      this.notify('ending')
    }
    return true
  }
}

registerProcessor('voice-playback', VoicePlayback)
