// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient, HttpError } from '../../packages/client-runtime'
import type { Message } from '../../packages/contracts'
import { setLocale } from '../../packages/ui/i18n'
import { ChatMessage } from './ChatMessage'
import { MessageAttachment } from './MessageAttachment'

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

function reader() {
  const voice = { name: 'Local', lang: 'zh-CN', localService: true }
  const remote = { ...voice, localService: false }
  const synth = Object.assign(new EventTarget(), {
    getVoices: vi.fn(() => [remote, voice]), speak: vi.fn(), cancel: vi.fn(),
  })
  vi.stubGlobal('speechSynthesis', synth)
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
  const props = { client: createClient('local'), userId: 'alice', names: new Map(), group: true, toast: vi.fn(), control: vi.fn() }
  const view = (message: Message, scope = 'alice') => <ChatMessage {...props} message={message} attachmentScope={scope} />
  return { synth, voice, remote, view, toast: props.toast }
}

test('朗读限完整助手回复和匹配的本机语音，动态加载后只读可见正文', async () => {
  const { synth, voice, remote, view } = reader()
  const user = userEvent.setup()
  const page = render(view({ ...reply, sender: { id: 'bob', name: 'Bob', kind: 'human' } }))
  expect(screen.queryByLabelText(/朗读/)).toBeNull()
  for (const status of ['streaming', 'stopped', 'failed'] as const) {
    page.rerender(view({ ...reply, status }))
    expect(screen.queryByLabelText(/朗读/)).toBeNull()
  }
  synth.getVoices.mockReturnValue([remote, { ...voice, lang: 'en-US' }])
  page.rerender(view(reply))
  expect(screen.queryByLabelText(/朗读/)).toBeNull()
  synth.getVoices.mockReturnValue([remote, voice])
  act(() => { synth.dispatchEvent(new Event('voiceschanged')) })
  const label = '朗读回复 · 1'
  expect((await agent.act({ steps: [{ ref: label, action: 'press' }] })).ok).toBe(false)
  expect(synth.speak).not.toHaveBeenCalled()
  await user.click(button(label))
  expect(synth.speak.mock.calls[0][0]).toMatchObject({ text: '明天看展览', lang: 'zh-CN', voice })
  await user.click(button('停止朗读 · 1'))
  expect(synth.cancel).toHaveBeenCalledOnce()
  await user.click(button(label))
  page.rerender(view(reply, 'bob'))
  expect(synth.cancel).toHaveBeenCalledTimes(2)
})

test('更换朗读目标、隐藏页面和退出时停止，过期回调不能打断新朗读', async () => {
  setLocale('en')
  const { synth, view, toast } = reader()
  const user = userEvent.setup()
  const page = render(<>{view({ ...reply, text: '下一句。'.repeat(100) })}{view({ ...reply, id: 'r2', seq: 2 })}</>)
  await user.click(button('Read aloud · 1'))
  const first = synth.speak.mock.calls[0][0]
  expect(first.text.length).toBeLessThan(200)
  act(() => first.onend())
  expect(synth.speak).toHaveBeenCalledTimes(2)
  await user.click(button('Read aloud · 2'))
  expect(synth.cancel).toHaveBeenCalledOnce()
  act(() => first.onerror())
  expect(toast).not.toHaveBeenCalled()
  expect(button('Stop reading · 2')).toBeTruthy()
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(synth.cancel).toHaveBeenCalledTimes(2)
  await user.click(button('Read aloud · 2'))
  act(() => synth.speak.mock.calls.at(-1)![0].onerror())
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Try again'))
  await user.click(button('Read aloud · 2'))
  page.unmount()
  expect(synth.cancel).toHaveBeenCalledTimes(3)
})
