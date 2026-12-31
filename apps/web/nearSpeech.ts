// TinyASR's Silero VAD detects speech at any distance. Check local level before it can
// produce a provisional transcript. The capture worklet supplies 100 ms of mono 16 kHz PCM.
export class NearSpeech {
  private floor = 0.002
  private previous?: Float32Array
  private open = false
  private quiet = 0
  private trailing = 0

  filter(samples: Float32Array) {
    // Require sustained energy in several 20 ms frames, so a tap can't open the mic.
    const threshold = Math.max(0.018, this.floor * 3)
    let strong = 0
    let energy = 0
    for (let start = 0; start + 320 <= samples.length; start += 320) {
      let power = 0
      for (let i = start; i < start + 320; i++) power += samples[i] * samples[i]
      if (power >= 320 * threshold * threshold) strong++
      energy += power
    }
    if (strong >= 3) {
      this.open = true
      this.quiet = 0
      this.trailing = 0
      if (!this.previous) return samples
      // Include the quiet consonant immediately before the first vowel.
      const onset = new Float32Array(this.previous.length + samples.length)
      onset.set(this.previous)
      onset.set(samples, this.previous.length)
      this.previous = undefined
      return onset
    }
    if (this.open) {
      this.quiet += samples.length
      if (this.quiet <= 4800) return samples
      this.open = false
      this.trailing = 28800 // let the recognizer finish its 1.6 s endpoint even in a noisy room
    }
    const rms = Math.sqrt(energy / samples.length)
    this.floor += 0.08 * (Math.min(rms, 0.01) - this.floor)
    this.previous = samples
    if (this.trailing > 0) {
      this.trailing -= samples.length
      return new Float32Array(samples.length)
    }
  }
}
