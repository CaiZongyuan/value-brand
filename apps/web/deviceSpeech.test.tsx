// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createAgent } from '@ui-sdk/react/agent'
import { VoicePreferences, useVoicePreferences } from './VoiceSettings'
import { ReadAloud } from './ReadAloud'
import { createReader, SpeechService } from './localSpeech'
import { voiceService } from './speechService'
import * as bridge from '../mobile/bridge'

const plugin = vi.hoisted(() => ({
  speak: vi.fn(async (_input: { job: string; text: string }, _callback: (data: { type: string; rms?: number }, error?: Error) => void) => 'native'),
  playback: vi.fn(async (_input: { job: string; paused: boolean }) => {}),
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
  vi.unstubAllEnvs()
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

test('native playback holds the next sentence until the first drains and never transfers PCM through JS', async () => {
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  const audio = audioDevice()
  const done = vi.fn()
  const level = vi.fn()
  const reader = createReader(vi.fn(), done, {
    service: voiceService('phone'), audible(active, watch) { if (active) watch?.(level) },
  })
  try {
    reader.update('周六看展。几点出发？', true)
    const [first, emit] = plugin.speak.mock.calls[0]
    expect(first.text).toBe('周六看展。')
    emit({ type: 'ready' })
    await waitFor(() => expect(plugin.speak).toHaveBeenCalledTimes(2))
    const [second, emitNext] = plugin.speak.mock.calls[1]
    expect(second.text).toBe('几点出发？')
    expect(plugin.playback).toHaveBeenCalledExactlyOnceWith({ job: first.job, paused: false })
    emit({ type: 'playing' })
    emit({ type: 'level', rms: 0.4 })
    expect(level).toHaveBeenCalledExactlyOnceWith(0.4)
    reader.pause(true)
    expect(plugin.playback).toHaveBeenLastCalledWith({ job: first.job, paused: true })
    emitNext({ type: 'ready' })
    await Promise.resolve()
    reader.pause(false)
    expect(plugin.playback).toHaveBeenLastCalledWith({ job: first.job, paused: false })
    emit({ type: 'ended' })
    expect(plugin.playback).toHaveBeenLastCalledWith({ job: second.job, paused: false })
    expect(done).not.toHaveBeenCalled()
    emitNext({ type: 'ended' })
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
    expect(audio.contexts).not.toHaveBeenCalled()
    expect(plugin.stream).not.toHaveBeenCalled()
  } finally { reader.stop() }
})

test('a replacement reader cancels both the playing and prefetched native jobs', async () => {
  vi.stubEnv('VITE_NATIVE_CHAT', '1')
  const done = vi.fn()
  const first = createReader(vi.fn(), done, { service: voiceService('phone') })
  first.update('第一句。第二句。', true)
  plugin.speak.mock.calls[0][1]({ type: 'ready' })
  await waitFor(() => expect(plugin.speak).toHaveBeenCalledTimes(2))
  const other = createReader(vi.fn(), vi.fn())
  try {
    for (const [options, emit] of plugin.speak.mock.calls) {
      expect(plugin.cancel).toHaveBeenCalledWith({ job: options.job })
      emit({ type: 'ended' })
    }
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
    expect(plugin.playback).toHaveBeenCalledTimes(1)
  } finally { other.stop() }
})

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

test('desktop voiceService uses on-device NeuTTS (fiolySpeech) exclusively and never falls back to browser speechSynthesis', async () => {
  vi.spyOn(bridge, 'platform', 'get').mockReturnValue('desktop')
  const audio = audioDevice()
  const osSpeak = vi.fn()
  vi.stubGlobal('speechSynthesis', {
    speak: osSpeak,
    cancel: vi.fn(),
    getVoices: () => [{ localService: true, lang: 'zh-CN' }],
  })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  const prevFiolySpeech = window.fiolySpeech
  const synthesizeLocal = vi.fn()
  window.fiolySpeech = {
    status: vi.fn(async () => ({ ready: true, engine: 'neutts-local' as const, reason: 'ready', remoteCallsAllowed: false as const })),
    synthesizeLocal,
  }
  try {
    const service = voiceService('desktop')
    expect(service?.onDevice).toBe(true)

    // 1. When NeuTTS local weights are staged -> streams 24 kHz PCM locally without OS TTS
    synthesizeLocal.mockResolvedValueOnce({
      ok: true,
      engine: 'neutts-local',
      remoteCallsAllowed: false,
      audioBase64: btoa('a'.repeat(15360)),
    })
    const doneOk = vi.fn()
    const readerOk = createReader(() => {}, doneOk, { service })
    readerOk.update('你好桌面端。', true)
    await waitFor(() => expect(audio.blocks()).toHaveLength(1))
    expect(synthesizeLocal).toHaveBeenCalledWith({
      text: '你好桌面端。',
      speaker: 'katy',
      language: 'zh',
      format: 'pcm_s16le',
    })
    audio.send('ended', 1)
    expect(doneOk).toHaveBeenCalledExactlyOnceWith(false)
    expect(osSpeak).not.toHaveBeenCalled()

    // 2. When NeuTTS weights are NOT staged -> fails cleanly and NEVER invokes window.speechSynthesis
    synthesizeLocal.mockResolvedValueOnce({
      ok: false,
      engine: 'neutts-unavailable',
      reason: 'model_not_staged',
      osSpeechFallback: false,
      remoteCallsAllowed: false,
    })
    const doneFail = vi.fn()
    const readerFail = createReader(() => {}, doneFail, { service })
    readerFail.update('测试不回退系统朗读。', true)
    await waitFor(() => expect(doneFail).toHaveBeenCalledExactlyOnceWith(true))
    expect(osSpeak).not.toHaveBeenCalled()
  } finally {
    window.fiolySpeech = prevFiolySpeech
  }
})
