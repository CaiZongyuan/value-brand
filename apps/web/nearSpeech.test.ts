import { expect, test } from 'vitest'
import { NearSpeech } from './nearSpeech'

function block(level: number) {
  return new Float32Array(1600).fill(level)
}

test('通话忽略持续的低声、短促敲击和逐渐增大的环境声，保留近讲前一个音节', () => {
  const mic = new NearSpeech()
  const tap = block(0)
  tap.fill(0.4, 0, 320)
  expect(mic.filter(tap)).toBeUndefined()
  for (let i = 0; i < 40; i++) expect(mic.filter(block(0.01))).toBeUndefined()
  expect(mic.filter(block(0.02))).toBeUndefined()
  const start = mic.filter(block(0.05))!
  expect(start.length).toBe(3200)
  expect(start[0]).toBeCloseTo(0.02)
  expect(start[1600]).toBeCloseTo(0.05)
})

test('轻声收尾之后给识别器足够静音做断句，重新开口时能继续听', () => {
  const mic = new NearSpeech()
  expect(mic.filter(block(0.035))).toHaveLength(1600)
  for (let i = 0; i < 3; i++) expect(mic.filter(block(0.007))?.[0]).toBeCloseTo(0.007)
  for (let i = 0; i < 18; i++) expect(mic.filter(block(0.007))?.every(sample => !sample)).toBe(true)
  expect(mic.filter(block(0.007))).toBeUndefined()
  expect(mic.filter(block(0.035))).toHaveLength(3200)
})
