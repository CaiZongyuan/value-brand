// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { Profiler } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient, HttpError } from '../../packages/client-runtime'
import type { Message } from '../../packages/contracts'
import { setLocale } from '../../packages/ui/i18n'
import { ChatMessage } from './ChatMessage'
import { MessageAttachment } from './MessageAttachment'
import { createReader, SpeechService } from './localSpeech'
import { voiceService } from './speechService'
import { VoiceCall } from './VoiceCall'
import { VoicePreferences, VoiceSettings } from './VoiceSettings'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

const agent = createAgent({ allow: step => !step.confirm })
const button = (name: string) => screen.getByRole('button', { name })
const file = { id: 'voice-id', name: 'test.webm', size: 5, mime: 'audio/webm' }
const play = '播放 test.webm'
const transcribe = '在本机转写（中文）'

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  let count = 0
  URL.createObjectURL = vi.fn(() => 'blob:' + ++count)
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setLocale('zh-CN')
  localStorage.clear()
})

function recording() {
  const request = vi.fn(async (_path: string, init?: RequestInit) => new Response(init?.method === 'GET' ? 'voice' : null))
  const onError = vi.fn()
  const props = { file, request, onError, download: vi.fn() }
  const view = (scope: string) => <MessageAttachment {...props} scope={scope} />
  const page = render(view('alice'))
  return { ...page, request, onError, switchUser: () => page.rerender(view('bob')) }
}

function recognition(trackInput = true) {
  const input = { kind: 'audio', readyState: 'live', stop: vi.fn() }
  const output = { stream: { getAudioTracks: () => [input] } }
  const connect = vi.fn()
  const close = vi.fn(async () => {})
  const audio: HTMLAudioElement[] = []
  const started = vi.fn()
  const stop = vi.fn()
  const abort = vi.fn()
  const playAudio = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably')
  vi.stubGlobal('AudioContext', class {
    createMediaElementSource(element: HTMLAudioElement) {
      audio.push(element)
      return { connect }
    }
    createMediaStreamDestination() { return output }
    async resume() {}
    close = close
  })
  const sessions: Engine[] = []
  class Engine {
    static available = vi.fn(async () => 'available')
    private local = false
    get processLocally() { return this.local }
    set processLocally(value: boolean) { this.local = value }
    onstart?: () => void
    onerror?: () => void
    onend?: () => void
    onresult?: (event: { results: { isFinal: boolean; 0: { transcript: string } }[] }) => void
    start(track: unknown) {
      if (!trackInput) throw new DOMException('Detached', 'InvalidStateError')
      if (track !== input) throw new TypeError('Expected MediaStreamTrack')
      sessions.push(this)
      started(track)
      this.onstart?.()
    }
    stop = stop
    abort = abort
  }
  vi.stubGlobal('webkitSpeechRecognition', Engine)
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(window)
  function finish(text: string) {
    const current = sessions.at(-1)!
    current.onresult?.({ results: [{ isFinal: true, 0: { transcript: text } }, { isFinal: false, 0: { transcript: '临时结果' } }] })
    fireEvent.ended(audio.at(-1)!)
    current.onend?.()
  }
  return { available: Engine.available, sessions, started, input, output, playAudio, audio, connect, stop, abort, close, finish }
}

test.each(['missing', 'cloud', 'downloadable', 'mic only', 'codec', 'policy'])('能力不足时只保留播放和下载 · %s', async mode => {
  const engine = recognition(mode !== 'mic only')
  if (mode === 'missing') vi.stubGlobal('webkitSpeechRecognition', undefined)
  if (mode === 'cloud') vi.stubGlobal('webkitSpeechRecognition', class { start() {} })
  if (mode === 'downloadable') engine.available.mockResolvedValue('downloadable')
  if (mode === 'codec') vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue('')
  if (mode === 'policy') engine.available.mockRejectedValue(new Error('blocked'))
  recording()
  expect(button('下载 test.webm')).toBeTruthy()
  await act(async () => { fireEvent.click(button(play)) })
  expect(screen.getByLabelText(file.name, { selector: 'audio' }).getAttribute('src')).toBe('blob:1')
  expect(screen.queryByText(transcribe)).toBeNull()
  expect(engine.started).not.toHaveBeenCalled()
  expect(document.querySelector('iframe')).toBeNull()
})

test('只在确认后把录音送入本机音轨，显示最终文字前复核，关闭即清除', async () => {
  const engine = recognition()
  const user = userEvent.setup()
  const { request } = recording()
  expect(engine.available).not.toHaveBeenCalled()
  await user.click(button(play))
  const action = await screen.findByRole('button', { name: transcribe })
  expect(engine.available).toHaveBeenCalledWith({ langs: ['zh-CN'], processLocally: true })
  expect(agent.snapshot().some(item => item.label === transcribe)).toBe(true)
  expect((await agent.act({ steps: [{ ref: transcribe, action: 'press' }] })).ok).toBe(false)
  expect(engine.started).not.toHaveBeenCalled()
  action.focus()
  await user.keyboard('{Enter}')
  expect(engine.started).toHaveBeenCalledWith(engine.input)
  expect(engine.sessions[0]).toMatchObject({ processLocally: true, lang: 'zh-CN', continuous: true })
  expect(engine.connect).toHaveBeenCalledWith(engine.output)
  expect(engine.playAudio).toHaveBeenCalledOnce()
  expect(engine.audio[0].src).toBe('blob:2')
  expect(URL.createObjectURL).toHaveBeenNthCalledWith(2, vi.mocked(URL.createObjectURL).mock.calls[0][0])
  await act(async () => engine.finish('明天见'))
  expect(screen.getByText('明天见')).toBeTruthy()
  expect(screen.queryByText(/临时结果/)).toBeNull()
  expect(request.mock.calls.map(([path, init]) => [path, init?.method])).toEqual([
    ['/api/files/voice-id', 'GET'], ['/api/files/voice-id', 'HEAD'], ['/api/files/voice-id', 'HEAD'],
  ])
  expect(engine.stop).toHaveBeenCalledOnce()
  expect(engine.input.stop).toHaveBeenCalledOnce()
  expect(engine.close).toHaveBeenCalledOnce()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByText('明天见')).toBeNull())
  expect(sessionStorage.length).toBe(0)
  expect(localStorage.getItem('draft')).toBeNull()
})

test('本机引擎失败、重试和取消均保留可播放的原件，忽略迟到结果', async () => {
  setLocale('en')
  const engine = recognition()
  const user = userEvent.setup()
  recording()
  await user.click(button('Play test.webm'))
  const action = await screen.findByRole('button', { name: 'Transcribe on device (English)' })
  await user.click(action)
  expect(engine.sessions[0]).toMatchObject({ lang: 'en-US' })
  await act(async () => engine.sessions[0].onerror?.())
  expect(screen.getByText(/Transcription failed/)).toBeTruthy()
  await user.click(action)
  const lateEnd = engine.sessions[1].onend
  await user.click(button('Cancel transcription'))
  expect(engine.abort).toHaveBeenCalledTimes(2)
  await act(async () => lateEnd?.())
  expect(screen.queryByText(/Transcription failed/)).toBeNull()
  expect(screen.getByLabelText(file.name, { selector: 'audio' }).getAttribute('src')).toBe('blob:1')
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:1')
})

test.each(['timeout', 'early end'])('识别超时或早于音频结束时释放资源，不展示残缺结果 · %s', async mode => {
  const engine = recognition()
  recording()
  vi.useFakeTimers()
  await act(async () => { fireEvent.click(button(play)) })
  await act(async () => { fireEvent.click(button(transcribe)) })
  const session = engine.sessions[0]
  session.onresult?.({ results: [{ isFinal: true, 0: { transcript: '前半段' } }] })
  if (mode === 'timeout') await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  else await act(async () => session.onend?.())
  expect(screen.getByText(/转写失败/)).toBeTruthy()
  expect(screen.queryByText(/前半段/)).toBeNull()
  expect(engine.input.stop).toHaveBeenCalledOnce()
  expect(engine.close).toHaveBeenCalledOnce()
  expect(screen.getByLabelText(file.name, { selector: 'audio' }).getAttribute('src')).toBe('blob:1')
})

test.each(['start', 'result'])('取消未完成的鉴权，迟到的许可不能启动或覆盖后一次转写 · %s', async stage => {
  const engine = recognition()
  const { request } = recording()
  const user = userEvent.setup()
  await user.click(button(play))
  const action = await screen.findByRole('button', { name: transcribe })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  if (stage === 'start') request.mockReturnValueOnce(pending)
  await user.click(action)
  if (stage === 'result') {
    request.mockReturnValueOnce(pending)
    await act(async () => engine.finish('旧结果'))
  }
  const signal = request.mock.calls.at(-1)![1]?.signal
  await user.click(button('取消转写'))
  expect(signal?.aborted).toBe(true)
  await user.click(action)
  await act(async () => engine.finish('新结果'))
  await act(async () => finish(new Response()))
  expect(screen.getByText('新结果')).toBeTruthy()
  expect(screen.queryByText('旧结果')).toBeNull()
  expect(engine.started).toHaveBeenCalledTimes(stage === 'start' ? 1 : 2)
})

test.each(['before', 'during', 'after', 'displayed', 'switch', 'offline', 'leave'])('撤权和离开时终止处理并清除派生内容 · %s', async phase => {
  const engine = recognition()
  const page = recording()
  vi.useFakeTimers()
  const revoke = () => page.request.mockRejectedValueOnce(new HttpError('revoked', 403))
  await act(async () => { fireEvent.click(button(play)) })
  if (phase === 'before') revoke()
  await act(async () => { fireEvent.click(button(transcribe)) })
  if (phase === 'before') expect(engine.started).not.toHaveBeenCalled()
  if (phase === 'after') revoke()
  if (phase === 'after' || phase === 'displayed') await act(async () => engine.finish('敏感内容'))
  if (phase === 'displayed') expect(screen.getByText('敏感内容')).toBeTruthy()
  if (phase === 'during' || phase === 'displayed') {
    revoke()
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  }
  if (phase === 'switch') page.switchUser()
  if (phase === 'offline') window.dispatchEvent(new Event('offline'))
  if (phase === 'leave') page.unmount()
  await act(async () => {})
  if (phase !== 'before') expect(engine.input.stop).toHaveBeenCalledOnce()
  expect(screen.queryByText('敏感内容')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
})

const reply: Message = {
  id: 'r1', conversationId: 'room', seq: 1, version: 1, createdAt: 123,
  sender: { id: 'agent:alice', kind: 'agent', name: 'Vivian' }, mentions: [], status: 'sent',
  text: '**明天**看[展览](https://example.test/secret)',
}

function voiceWav() {
  const bytes = Buffer.alloc(44 + 48000)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(24000, 24)
  bytes.writeUInt32LE(48000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(48000, 40)
  new Int16Array(bytes.buffer, bytes.byteOffset + 44, 24000).fill(-8192, 1200, 2400)
  return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } })
}

test('实时通话只按 WAV 播放位置更新光圈，插话、减动和停止会取消采样', async () => {
  const service = voiceService('alice', async () => voiceWav())
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => motion)
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const commit = vi.fn()
  const mic = { current: 1 }
  const call = (preview = '', reduced = false) => <SpeechService value={service}>
    <Profiler id="call" onRender={commit}>
      <VoiceCall assistant="Vivian" energy={mic} preview={preview} reply={reply} muted={!preview} reduced={reduced}
        preparing={false} sending={false} toggleMute={vi.fn()} close={vi.fn()} failed={vi.fn()} />
    </Profiler>
  </SpeechService>
  const page = render(call())
  await waitFor(() => expect(play).toHaveBeenCalledOnce())
  const audio = play.mock.instances[0] as HTMLAudioElement
  const aura = () => document.querySelector<HTMLElement>('.vb-call-aura')
  const level = () => aura()?.style.getPropertyValue('--speech-level')
  expect(aura()).toBeNull()
  vi.useFakeTimers()
  audio.currentTime = .05
  await act(async () => { fireEvent.playing(audio) })
  expect(level()).toBe('0.00')
  expect(vi.getTimerCount()).toBe(1)
  commit.mockClear()
  mic.current = 0
  audio.currentTime = .1
  act(() => vi.advanceTimersByTime(50))
  expect(Number(level())).toBeGreaterThan(0)
  expect(commit).not.toHaveBeenCalled()
  motion.matches = true
  motion.dispatchEvent(new Event('change'))
  expect(level()).toBe('')
  expect(vi.getTimerCount()).toBe(0)
  motion.matches = false
  await act(async () => { motion.dispatchEvent(new Event('change')) })
  expect(vi.getTimerCount()).toBe(1)
  page.rerender(call('等一下'))
  expect(aura()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  page.rerender(call('', true))
  fireEvent.playing(audio)
  expect(level()).toBe('')
  expect(vi.getTimerCount()).toBe(0)
  expect(play).toHaveBeenCalledTimes(2)
  vi.useRealTimers()
  const clear = vi.spyOn(window, 'clearInterval')
  await act(async () => { page.rerender(call()) })
  expect(Number(level())).toBeGreaterThan(0)
  expect(play).toHaveBeenCalledTimes(2)
  expect(agent.snapshot().some(entry => entry.label === '停止播报')).toBe(true)
  await act(async () => {
    const result = await agent.act({ steps: [{ ref: '停止播报', action: 'press' }] })
    expect(result.ok, result.error?.message).toBe(true)
  })
  expect(aura()).toBeNull()
  expect(clear).toHaveBeenCalled()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
})

function neuTtsReader() {
  const voice = { name: 'Local', lang: 'zh-CN', localService: true }
  const synth = Object.assign(new EventTarget(), {
    getVoices: vi.fn(() => [voice]), speak: vi.fn(), cancel: vi.fn(),
  })
  vi.stubGlobal('speechSynthesis', synth)
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  const clips: Array<{
    text: string
    speaker?: string
    emit: (type: 'playing' | 'waiting' | 'ended' | 'error') => void
    pause: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }> = []
  const service = {
    onDevice: true as const,
    prepare: vi.fn(),
    list: vi.fn(async () => []),
    add: vi.fn(),
    remove: vi.fn(),
    stream: vi.fn(),
    openClip(input: { text: string; speaker?: string }, emit: (type: 'playing' | 'waiting' | 'ended' | 'error') => void) {
      const entry = { text: input.text, speaker: input.speaker, emit, pause: vi.fn(), stop: vi.fn() }
      clips.push(entry)
      return { ready: Promise.resolve(), pause: entry.pause, stop: entry.stop, watchLevel: () => () => {} }
    },
  }
  const props = { client: createClient('local'), userId: 'alice', names: new Map(), group: true, toast: vi.fn(), control: vi.fn() }
  const view = (message: Message, scope = 'alice', withService = true) => (
    withService
      ? <SpeechService value={service}><ChatMessage {...props} message={message} attachmentScope={scope} /></SpeechService>
      : <ChatMessage {...props} message={message} attachmentScope={scope} />
  )
  return { synth, clips, service, view, toast: props.toast }
}

test('朗读限完整助手回复和 NeuTTS 引擎，绝不回退系统朗读，只读可见正文', async () => {
  const { synth, clips, view } = neuTtsReader()
  const user = userEvent.setup()
  const page = render(view({ ...reply, sender: { id: 'bob', name: 'Bob', kind: 'human' } }))
  expect(screen.queryByLabelText(/朗读/)).toBeNull()
  for (const status of ['streaming', 'stopped', 'failed'] as const) {
    page.rerender(view({ ...reply, status }))
    expect(screen.queryByLabelText(/朗读/)).toBeNull()
  }
  // Without NeuTTS service, OS speechSynthesis must NEVER be invoked even when browser voices exist.
  page.rerender(view(reply, 'alice', false))
  await user.click(button('朗读回复 · 1'))
  expect(synth.speak).not.toHaveBeenCalled()
  page.rerender(view(reply, 'alice', true))
  const label = '朗读回复 · 1'
  expect((await agent.act({ steps: [{ ref: label, action: 'press' }] })).ok).toBe(false)
  expect(clips).toHaveLength(0)
  await user.click(button(label))
  await waitFor(() => expect(clips).toHaveLength(1))
  expect(clips[0].text).toBe('明天看展览')
  expect(synth.speak).not.toHaveBeenCalled()
  await user.click(button('停止朗读 · 1'))
  expect(clips[0].stop).toHaveBeenCalledOnce()
  await user.click(button(label))
  await waitFor(() => expect(clips).toHaveLength(2))
  page.rerender(view(reply, 'bob', true))
  expect(clips[1].stop).toHaveBeenCalledOnce()
  expect(synth.speak).not.toHaveBeenCalled()
})

test('没有系统音色也能用 NeuTTS 朗读可见正文，暂停、继续、取消和释放迟到的音频', async () => {
  const { view, synth } = neuTtsReader()
  synth.getVoices.mockReturnValue([])
  const playAudio = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const response = () => new Response(new Uint8Array(100), { headers: { 'Content-Type': 'audio/wav' } })
  const request = vi.fn(async (_path: string, _init?: RequestInit) => response())
  const user = userEvent.setup()
  render(<SpeechService value={voiceService('alice', request)}>{view(reply, 'alice', false)}</SpeechService>)
  await user.click(button('朗读回复 · 1'))
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(request.mock.calls[0][0]).toBe('/api/speech')
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ text: '明天看展览' })
  await user.click(button('暂停朗读 · 1'))
  expect(pause).toHaveBeenCalledOnce()
  await user.click(button('继续朗读 · 1'))
  expect(playAudio).toHaveBeenCalledTimes(2)
  await user.click(button('停止朗读 · 1'))
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  let deliver!: (value: Response) => void
  request.mockReturnValueOnce(new Promise(resolve => { deliver = resolve }))
  await user.click(button('朗读回复 · 1'))
  await user.click(button('停止朗读 · 1'))
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true)
  await act(async () => deliver(response()))
  expect(playAudio).toHaveBeenCalledTimes(2)
  expect(URL.createObjectURL).toHaveBeenCalledOnce()
  expect(synth.speak).not.toHaveBeenCalled()
})

test('第一句播放时只预合成下一句，暂停保持顺序，停止丢弃预取音频', async () => {
  const played: HTMLAudioElement[] = []
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLAudioElement) {
    played.push(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const requested: string[] = []
  const service = vi.fn(async (_path: string, init?: RequestInit) => {
    requested.push(JSON.parse(String(init?.body)).text)
    return new Response(new Uint8Array(100), { headers: { 'Content-Type': 'audio/wav' } })
  })
  const done = vi.fn()
  const reader = createReader(() => {}, done, { service: voiceService('alice', service), speaker: 'katy' })
  try {
    reader.update('我在听。接下来', false)
    await waitFor(() => expect(played).toHaveLength(1))
    expect(requested).toEqual(['我在听。'])
    reader.update('我在听。接下来呢？第三句。第四句。', true)
    await waitFor(() => expect(requested).toEqual(['我在听。', '接下来呢？']))
    expect(played).toHaveLength(1)
    reader.pause(true)
    fireEvent.ended(played[0])
    expect(played).toHaveLength(1)
    reader.pause(false)
    await waitFor(() => expect(played).toHaveLength(2))
    await waitFor(() => expect(requested).toHaveLength(3))
    expect(requested[2]).toBe('第三句。')
    reader.stop()
    fireEvent.ended(played[1])
    expect(service.mock.calls[2][1]?.signal?.aborted).toBe(true)
    expect(played).toHaveLength(2)
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
  } finally {
    reader.stop()
  }
})

test('已预取的后一句被修订时丢弃旧音频，重播队列只采用最新正文', async () => {
  const played: HTMLAudioElement[] = []
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLAudioElement) {
    played.push(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const service = vi.fn(async (_path: string, init?: RequestInit) => {
    const { text } = JSON.parse(String(init?.body))
    return new Response(new Uint8Array(text === '旧时间。' ? 100 : 200), { headers: { 'Content-Type': 'audio/wav' } })
  })
  const done = vi.fn()
  const reader = createReader(() => {}, done, { service: voiceService('alice', service), speaker: 'rick' })
  try {
    reader.update('明天见。旧时间。', false)
    await waitFor(() => expect(service).toHaveBeenCalledTimes(2))
    reader.update('明天见。新时间。', true)
    fireEvent.ended(played[0])
    await waitFor(() => expect(played).toHaveLength(2))
    expect(service).toHaveBeenCalledTimes(3)
    expect(vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => (blob as Blob).size)).toEqual([200, 200])
    fireEvent.ended(played[1])
    expect(done).toHaveBeenCalledExactlyOnceWith(false)
  } finally {
    reader.stop()
  }
})

test('设置只列出 Katy 和 Rick，两种语言使用同一音色，按账号保存选择', async () => {
  const user = userEvent.setup()
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const speakers: string[] = []
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/voices')) return Response.json([])
    speakers.push(JSON.parse(String(init?.body)).speaker)
    return new Response(new Uint8Array(200), { headers: { 'Content-Type': 'audio/wav' } })
  })
  const ui = (name: string) => <VoicePreferences key={name} storageKey={name} service={request}>
    <VoiceSettings />
  </VoicePreferences>
  const page = render(ui('alice'))
  await user.click(button('音色与朗读'))
  const toggle = () => screen.getByRole('switch', { name: '自动朗读新回复' })
  // Auto-read TTS must be OFF by default.
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  toggle().focus()
  await user.keyboard(' ')
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(screen.getAllByRole('radio')).toHaveLength(2)
  await user.click(screen.getByRole('radio', { name: 'Rick' }))
  expect(agent.snapshot().some(entry => entry.label === '试听 Rick')).toBe(true)
  await user.click(button('试听 Rick'))
  await waitFor(() => expect(play).toHaveBeenCalledOnce())
  await user.click(button('试听 Katy'))
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2))
  expect(speakers).toEqual(['rick', 'katy'])
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  await user.keyboard('{Escape}')
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2')
  expect(JSON.parse(localStorage.getItem('alice')!)).toEqual({ automatic: true, speaker: 'rick' })
  page.rerender(ui('bob'))
  await user.click(button('音色与朗读'))
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('radio', { name: 'Katy' }).getAttribute('aria-checked')).toBe('true')
  page.rerender(ui('alice'))
  await user.click(button('音色与朗读'))
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('radio', { name: 'Rick' }).getAttribute('aria-checked')).toBe('true')
})

test('音频文件新增音色，保存前可试听和修改，删除后回到 Katy', async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const profiles: { id: string; name: string }[] = []
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const form = init.body as FormData
      expect(form.get('transcript')).toBe('今天天气不错')
      expect(form.get('reference')).toMatchObject({ type: 'audio/wav', size: 48044 })
      const profile = { id: String(form.get('id')), name: String(form.get('name')) }
      profiles.push(profile)
      return Response.json(profile)
    }
    if (init?.method === 'DELETE') {
      expect(path).toBe('/api/speech/voices/' + profiles[0].id)
      profiles.pop()
      return new Response(null, { status: 204 })
    }
    return Response.json(profiles)
  })
  vi.stubGlobal('OfflineAudioContext', class {
    async decodeAudioData() {
      return { length: 24000, numberOfChannels: 1, getChannelData: () => new Float32Array(24000).fill(.5) }
    }
  })
  render(<VoicePreferences storageKey="mine" service={request}><VoiceSettings /></VoicePreferences>)
  await user.click(button('音色与朗读'))
  await user.click(button('新增音色'))
  expect(button('录制样本')).toBeTruthy()
  const file = new File(['test'], 'voice.mp3', { type: 'audio/mpeg' })
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(4) })
  const picker = document.querySelector<HTMLInputElement>('input[type=file]')!
  const show = vi.spyOn(picker, 'click')
  await user.click(button('选择音频文件'))
  expect(show).toHaveBeenCalledOnce()
  await user.upload(picker, file)
  expect(await screen.findByLabelText('播放原音')).toBeTruthy()
  await user.type(screen.getByLabelText('音色名称'), '新声音')
  await user.type(screen.getByLabelText('录音原文'), '今天天气不错')
  expect(profiles).toHaveLength(0)
  await user.click(button('保存并使用'))
  const choice = await screen.findByRole('radio', { name: '新声音' })
  expect(choice.getAttribute('aria-checked')).toBe('true')
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  await user.click(button('删除音色 新声音'))
  await user.click(button('确认删除'))
  expect(profiles).toHaveLength(0)
  expect(screen.getByRole('radio', { name: 'Katy' }).getAttribute('aria-checked')).toBe('true')
})

test('新增音色可以直接录制，停止后释放麦克风，取消时不上传', async () => {
  const user = userEvent.setup()
  const stop = vi.fn()
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }))
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported(type: string) { return type.includes('webm') }
    state = 'inactive'
    ondataavailable?: (event: { data: Blob }) => void
    onstop?: () => void
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(['sample']) })
        this.onstop?.()
      })
    }
  })
  vi.stubGlobal('File', class extends File { async arrayBuffer() { return new ArrayBuffer(16) } })
  vi.stubGlobal('OfflineAudioContext', class {
    async decodeAudioData() {
      return { length: 24000, numberOfChannels: 1, getChannelData: () => new Float32Array(24000).fill(.5) }
    }
  })
  const request = vi.fn(async (_path: string, _init?: RequestInit) => Response.json([]))
  try {
    render(<VoicePreferences storageKey="mine" service={request}><VoiceSettings /></VoicePreferences>)
    await user.click(button('音色与朗读'))
    await user.click(button('新增音色'))
    expect(getUserMedia).not.toHaveBeenCalled()
    await user.click(button('录制样本'))
    await user.click(await screen.findByRole('button', { name: '结束录音' }))
    expect(await screen.findByLabelText('播放原音')).toBeTruthy()
    expect(stop).toHaveBeenCalledOnce()
    await user.click(button('取消'))
    expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  } finally {
    Reflect.deleteProperty(navigator, 'mediaDevices')
  }
})

test('更换朗读目标、隐藏页面和退出时停止，过期回调不能打断新朗读', async () => {
  setLocale('en')
  const { synth, clips, view, toast } = neuTtsReader()
  const user = userEvent.setup()
  const page = render(<>{view({ ...reply, text: '下一句。'.repeat(100) })}{view({ ...reply, id: 'r2', seq: 2 })}</>)
  await user.click(button('Read aloud · 1'))
  await waitFor(() => expect(clips.length).toBeGreaterThanOrEqual(1))
  const first = clips[0]
  expect(first.text.length).toBeLessThan(200)
  await waitFor(() => expect(clips).toHaveLength(2))
  act(() => first.emit('ended'))
  await waitFor(() => expect(clips).toHaveLength(3))
  await user.click(button('Read aloud · 2'))
  expect(clips[1].stop).toHaveBeenCalledOnce()
  act(() => first.emit('error'))
  expect(toast).not.toHaveBeenCalled()
  expect(button('Stop reading · 2')).toBeTruthy()
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(clips[3].stop).toHaveBeenCalledOnce()
  await user.click(button('Read aloud · 2'))
  await waitFor(() => expect(clips).toHaveLength(5))
  act(() => clips[4].emit('error'))
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('try again'))
  await user.click(button('Read aloud · 2'))
  await waitFor(() => expect(clips).toHaveLength(6))
  page.unmount()
  expect(clips[5].stop).toHaveBeenCalledOnce()
  expect(synth.speak).not.toHaveBeenCalled()
})
