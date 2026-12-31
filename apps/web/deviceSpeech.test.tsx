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
  const suspend = vi.fn(async () => {})
  const resume = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const contexts = vi.fn()
  const postMessage = vi.fn()
  const port = { postMessage, close: vi.fn(), onmessage: (_event: { data: unknown }) => {} }
  const send = (type: string, id = 1, rms?: number) => port.onmessage({ data: { type, id, rms } })
  vi.stubGlobal('speechSynthesis', undefined)
  vi.stubGlobal('AudioContext', class {
    constructor(options: AudioContextOptions) { contexts(options) }
    audioWorklet = { addModule: vi.fn(async () => {}) }
    baseLatency = 0.008
    resume = resume
    suspend = suspend
    close = close
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = port
    connect() {}
    disconnect() {}
  })
  const blocks = () => postMessage.mock.calls.filter(([data]) => data.pcm)
  return { postMessage, blocks, send, suspend, close, contexts }
}

const chunk = { pcm: btoa('a'.repeat(15360)) }

test('通话先合成短停顿，流式正文中的表情和波浪号只在朗读副本清除', async () => {
  const audio = audioDevice()
  const reader = createReader(() => {}, vi.fn(), { service: voiceService('phone'), audible: vi.fn() })
  try {
    reader.update('可以～👩🏻‍💻，', false)
    expect(plugin.stream.mock.calls[0]?.[0]).toMatchObject({ text: '可以，' })
    const emit = plugin.stream.mock.calls[0][1]
    emit(chunk)
    emit({ done: true })
    await waitFor(() => expect(audio.blocks()).toHaveLength(1))
    reader.update('可以～👩🏻‍💻， ^_^ 下午3~5点试试 compression 🇨🇳。', true)
    expect(plugin.stream.mock.calls[1]?.[0]).toMatchObject({ text: '下午3到5点试试 compression。' })
  } finally {
    reader.stop()
  }
})

test('没有标点的长开场在回答结束前就触发合成，首段和续段完整拼回原文', async () => {
  const audio = audioDevice()
  const reader = createReader(() => {}, vi.fn(), { service: voiceService('phone'), audible: vi.fn() })
  try {
    const body = '我们可以先把手机上的实时对话打开然后试着说一句话'
    reader.update(body, false)
    expect(plugin.stream).toHaveBeenCalledOnce()
    const [first, emit] = plugin.stream.mock.calls[0]
    expect(first).toMatchObject({ text: expect.stringMatching(/^.{6,18}$/u) })
    emit(chunk)
    emit({ done: true })
    await waitFor(() => expect(audio.blocks()).toHaveLength(1))
    reader.update(body + '。', true)
    const texts = plugin.stream.mock.calls.map(([input]) => (input as { text: string }).text)
    expect(texts.join('')).toBe(body + '。')
  } finally {
    reader.stop()
  }
})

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
  await waitFor(() => expect(audio.blocks()).toHaveLength(1))
  expect(audio.contexts).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 24000, latencyHint: 'playback' }))
  audio.send('playing')
  fireEvent.click(button('暂停朗读 · 1'))
  expect(audio.suspend).not.toHaveBeenCalled()
  expect(audio.postMessage).toHaveBeenCalledWith({ paused: true })
  emit(chunk)
  fireEvent.click(button('继续朗读 · 1'))
  expect(audio.postMessage).toHaveBeenCalledWith({ paused: false })
  fireEvent.click(button('停止朗读 · 1'))
  emit(chunk)
  emit({ done: true })
  expect(audio.blocks()).toHaveLength(2)
  expect(audio.postMessage).toHaveBeenCalledWith({ stop: true })
  audio.send('stopped')
  await waitFor(() => expect(audio.close).toHaveBeenCalledOnce())
  expect(plugin.cancel).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
})

test('实时对话在首个完整分句开始流式播报，末块播完再结束', async () => {
  const audio = audioDevice()
  const done = vi.fn()
  const level = vi.fn()
  const reader = createReader(() => {}, done, {
    service: voiceService('phone'),
    audible(active, watchLevel) { if (active) watchLevel?.(level) },
  })
  try {
    reader.update('今天天气很好，', false)
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledOnce())
    const emit = plugin.stream.mock.calls[0][1]
    emit(chunk)
    await waitFor(() => expect(audio.blocks()).toHaveLength(1))
    expect(audio.postMessage).not.toHaveBeenCalledWith({ meter: true })
    audio.send('playing')
    expect(audio.postMessage).toHaveBeenCalledWith({ meter: true })
    audio.send('level', 1, 0.1)
    reader.update('今天天气很好，我们去散步吧。', true)
    emit({ done: true })
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledTimes(2))
    const [options, more] = plugin.stream.mock.calls[1]
    expect(options).toMatchObject({ text: '我们去散步吧。' })
    more(chunk)
    more({ done: true })
    expect(audio.blocks()).toHaveLength(1)
    audio.send('ending')
    await waitFor(() => expect(audio.blocks()).toHaveLength(2))
    expect(audio.contexts).toHaveBeenCalledOnce()
    audio.send('level', 1, 0.7)
    audio.send('level', 2, 0.2)
    audio.send('ended', 1)
    expect(done).not.toHaveBeenCalled()
    audio.send('ended', 2)
    audio.send('level', 2, 0.9)
    expect(level.mock.calls).toEqual([[0.1], [0.2]])
    await waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(false))
  } finally {
    reader.stop()
  }
})

test('插话时前句恰好结束，临时识别撤回后仍能播放修订后的下一句', async () => {
  const audio = audioDevice()
  const done = vi.fn()
  const reader = createReader(() => {}, done, { service: voiceService('phone'), audible: vi.fn() })
  try {
    reader.update('你好。出门吧。', false)
    const first = plugin.stream.mock.calls[0][1]
    first(chunk)
    first({ done: true })
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledTimes(2))
    const original = plugin.stream.mock.calls[1][1]
    original(chunk)
    original({ done: true })
    reader.pause(true)
    audio.send('ended')
    reader.update('你好。改天见。', true)
    reader.pause(false)
    await waitFor(() => expect(plugin.stream).toHaveBeenCalledTimes(3))
    const [options, revised] = plugin.stream.mock.calls[2]
    expect(options).toMatchObject({ text: '改天见。' })
    expect(audio.blocks()).toHaveLength(1)
    expect(audio.postMessage).toHaveBeenCalledWith({ paused: false })
    revised({ pcm: btoa('a'.repeat(960)) })
    revised({ done: true })
    await waitFor(() => expect(audio.blocks()).toHaveLength(2))
    audio.send('ended', 2)
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
  } finally {
    reader.stop()
  }
})
