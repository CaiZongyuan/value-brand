// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createAgent } from '@ui-sdk/react/agent'
import { VoicePreferences, useVoicePreferences } from './VoiceSettings'
import { ReadAloud } from './ReadAloud'
import { createReader, SpeechService } from './localSpeech'
import { voiceService } from './speechService'

const plugin = vi.hoisted(() => ({
  list: vi.fn(async () => ({ voices: [] })),
  stream: vi.fn(async (_input: unknown, _callback: (data: { pcm?: string; done?: boolean }) => void) => '1'),
  prepare: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'VivianSpeech' },
  registerPlugin: (name: string) => name === 'VivianSpeech' ? plugin : {},
}))

function Reply() {
  const settings = useVoicePreferences()
  const answer = document.createElement('div')
  answer.textContent = '今天见。'
  return <SpeechService value={settings?.service}>
    <ReadAloud answer={{ current: answer }} text={answer.textContent} seq={1} toast={vi.fn()} />
  </SpeechService>
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function audioDevice() {
  const start = vi.fn()
  const suspend = vi.fn(async () => {})
  const resume = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const sources: { onended?: () => void }[] = []
  vi.stubGlobal('speechSynthesis', undefined)
  vi.stubGlobal('AudioContext', class {
    currentTime = 0
    resume = resume
    suspend = suspend
    close = close
    createBuffer(_channels: number, frames: number, rate: number) {
      return { duration: frames / rate, getChannelData: () => new Float32Array(frames) }
    }
    createBufferSource() {
      const node = { connect() {}, start, onended: undefined }
      sources.push(node)
      return node
    }
  })
  return { start, suspend, resume, close, sources }
}

const chunk = { pcm: btoa('a'.repeat(4800)) }

test.each([false, true])('Android 有无实例合成能力都走本机，停止时取消合成 · %s', async enabled => {
  const audio = audioDevice()
  const request = vi.fn()
  render(<VoicePreferences storageKey="phone" service={enabled ? request : undefined}><Reply /></VoicePreferences>)
  const button = (name: string) => screen.getByRole('button', { name })
  const agent = createAgent({ allow: step => !step.confirm })
  expect((await agent.act({ steps: [{ ref: '朗读回复 · 1', action: 'press' }] })).ok).toBe(false)
  fireEvent.click(button('朗读回复 · 1'))
  await waitFor(() => expect(plugin.stream).toHaveBeenCalledOnce())
  const [options, emit] = plugin.stream.mock.calls[0]
  expect(options).toMatchObject({ scope: 'phone', speaker: 'katy', text: '今天见。' })
  emit(chunk)
  await waitFor(() => expect(audio.start).toHaveBeenCalledOnce())
  fireEvent.click(button('暂停朗读 · 1'))
  expect(audio.suspend).toHaveBeenCalledOnce()
  emit(chunk)
  fireEvent.click(button('继续朗读 · 1'))
  await waitFor(() => expect(audio.start).toHaveBeenCalledTimes(2))
  expect(audio.start.mock.calls[1][0] - audio.start.mock.calls[0][0]).toBeCloseTo(.1)
  fireEvent.click(button('停止朗读 · 1'))
  emit(chunk)
  emit({ done: true })
  expect(audio.start).toHaveBeenCalledTimes(2)
  expect(audio.close).toHaveBeenCalledOnce()
  expect(plugin.cancel).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
})

test('实时对话在首个完整分句开始流式播报，末块播完再结束', async () => {
  const audio = audioDevice()
  const done = vi.fn()
  const reader = createReader(() => {}, done, { service: voiceService('phone'), audible: vi.fn() })
  try {
    reader.update('今天天气很好，', false)
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledOnce())
    const emit = plugin.stream.mock.calls[0][1]
    emit(chunk)
    await waitFor(() => expect(audio.start).toHaveBeenCalledOnce())
    reader.update('今天天气很好，我们去散步吧。', true)
    emit({ done: true })
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledTimes(2))
    const [options, more] = plugin.stream.mock.calls[1]
    expect(options).toMatchObject({ text: '我们去散步吧。' })
    more(chunk)
    more({ done: true })
    expect(audio.start).toHaveBeenCalledOnce()
    audio.sources[0].onended?.()
    await waitFor(() => expect(audio.start).toHaveBeenCalledTimes(2))
    expect(done).not.toHaveBeenCalled()
    audio.sources[1].onended?.()
    await waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(false))
  } finally {
    reader.stop()
  }
})
