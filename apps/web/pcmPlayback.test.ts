import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import { voiceSampleRate } from '../../packages/contracts'

const source = readFileSync(new URL('./voice-playback.js', import.meta.url), 'utf8')

// Exercise the shipped worklet one render quantum at a time, without Web Audio mocks scheduling playback.
function speaker(reserve = 5760) {
  const events: string[] = []
  const levels: number[] = []
  const port = {
    onmessage: (_event: { data: unknown }) => {},
    postMessage({ type, id, rms }: { type: string; id: number; rms: number }) {
      if (type === 'level') levels.push(rms)
      else events.push(type + id)
    },
  }
  type Processor = { process(inputs: never[], outputs: Float32Array[][]): boolean }
  let processor: Processor
  runInNewContext(source, {
    sampleRate: voiceSampleRate,
    AudioWorkletProcessor: class { port = port },
    registerProcessor(name: string, Worklet: new (options: unknown) => Processor) {
      expect(name).toBe('voice-playback')
      processor = new Worklet({ processorOptions: { reserve } })
    },
  })
  function send(data: unknown) { port.onmessage({ data }) }
  function append(length: number, id = 1, value = 1) {
    send({ pcm: new Float32Array(length).fill(value), id })
  }
  function render(blocks = 1) {
    const output = new Float32Array(128 * blocks)
    for (let i = 0; i < output.length; i += 128) {
      if (!processor.process([], [[output.subarray(i, i + 128)]])) break
    }
    return output
  }
  return { send, append, render, events, levels }
}

test('光圈只取实际输出，每秒最多 20 次，采样不改变音频或话轮事件', () => {
  const plain = speaker()
  const live = speaker()
  live.send({ meter: true })
  for (const sink of [plain, live]) {
    sink.append(1280, 1, -0.25)
    sink.render(10)
    expect(sink.levels).toHaveLength(0)
    sink.append(1280, 1, 0)
    sink.append(voiceSampleRate, 1, 0.5)
  }
  const audio = live.render(188)
  expect(audio).toEqual(plain.render(188))
  expect(plain.levels).toEqual([])
  expect(live.levels.length).toBeLessThanOrEqual(20)
  const power = audio.subarray(0, 1280).reduce((sum, value) => sum + value * value, 0)
  expect(live.levels[0]).toBeCloseTo(Math.sqrt(power / 1280), 6)
  expect(live.levels.slice(1, 3)).toEqual([0, 0.5])
  const count = live.levels.length
  live.send({ meter: false })
  expect(live.render(25)).toEqual(plain.render(25))
  expect(live.levels).toHaveLength(count)
  expect(live.events).toEqual(plain.events)
})

test('插话暂停和缓冲耗尽后，恢复播放的静音段不混入之前的音量', () => {
  const sink = speaker(1)
  sink.send({ meter: true })
  sink.append(640)
  sink.render(5)
  sink.append(640)
  sink.append(3000, 1, 0)
  sink.render(5)
  sink.send({ paused: true })
  sink.render(20)
  expect(sink.levels).toEqual([])
  sink.send({ paused: false })
  sink.render(10)
  expect(sink.levels).toEqual([0])
  sink.send({ stop: true })
  sink.render(20)
  expect(sink.levels).toEqual([0])
})

test('20 + 160 ms 的短首包不足以连续播放，普通分块之间保持原始波形', () => {
  const { append, render, events } = speaker()
  append(480)
  append(3840)
  expect(render(40).every(value => value === 0)).toBe(true)
  append(7680)
  const samples = render(94)
  expect(samples.slice(120, 11880).every(value => value === 1)).toBe(true)
  expect(samples[11999]).toBe(0)
  expect(events).toEqual(['playing1', 'waiting1'])
  append(480)
  expect(render().every(value => value === 0)).toBe(true)
})

test('插话和停止用 5 ms 淡出，停顿时保留剩余样本，恢复时淡入', () => {
  const { append, send, render, events } = speaker()
  append(248)
  append(7000, 1, 0.5)
  expect(render().at(-1)).toBe(1)
  send({ paused: true })
  const pause = render(20)
  expect(pause[0]).toBeCloseTo(119 / 120)
  expect(pause.subarray(119).every(value => value === 0)).toBe(true)
  send({ paused: false })
  const resumed = render()
  expect(resumed[0]).toBeCloseTo(0.5 / 120)
  expect(resumed[119]).toBe(0.5)
  send({ stop: true })
  const stop = render()
  expect(stop[0]).toBeCloseTo(0.5 * 119 / 120)
  expect(stop[119]).toBe(0)
  expect(events.at(-1)).toBe('stopped1')
})

test('预取句与前一句方向相反时也平滑衔接，短尾完整播完才结束', () => {
  const { append, send, render, events } = speaker()
  append(800)
  send({ end: 1 })
  render()
  expect(events).toEqual(['playing1', 'ending1'])
  append(320, 2, -1)
  send({ end: 2 })
  const joined = render(8)
  expect(joined[551]).toBe(1)
  expect(joined[671]).toBe(0)
  expect(joined[672]).toBeCloseTo(-1 / 120)
  expect(joined[800]).toBe(-1)
  expect(joined[991]).toBeCloseTo(0, 6)
  expect(events).toEqual(['playing1', 'ending1', 'ending2', 'ended2'])
})
