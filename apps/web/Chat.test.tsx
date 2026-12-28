// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient, HttpError } from '../../packages/client-runtime'
import { fixture } from '../../packages/messaging/tests/fixture'
import type { Conversation, Draft, ViewProps } from '../../packages/contracts'
import { setLocale } from '../../packages/ui/i18n'
import { Chat } from './Chat'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))

let f: ReturnType<typeof fixture>
let approved = false
let touch = false
const agent = createAgent({ allow: step => !step.confirm || approved })
beforeEach(() => {
  f = fixture()
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('coarse') && touch,
    addEventListener() {}, removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  f.chat.close()
  f.db.close()
  localStorage.clear()
  vi.unstubAllGlobals()
  setLocale('zh-CN')
  approved = false
  touch = false
})

function open(room: Conversation) {
  const drafts: Draft[] = []
  const receipt = vi.fn(async () => {})
  const files = vi.fn(async (file: File) => ({ id: 'owned', name: file.name, size: file.size, mime: file.type }))
  const read = vi.fn()
  const view: ViewProps = {
    api: async <T,>(path: string, init?: RequestInit) => {
      if (path.startsWith('/api/personal/')) return [] as T
      if (path === '/api/files') return await files((init?.body as FormData).get('file') as File) as T
      if (path.endsWith('/read')) read(JSON.parse(String(init?.body)))
      const response = await f.app.request(path, init)
      const body = await response.json()
      if (!response.ok) throw new HttpError(body.error, response.status)
      if (path.endsWith('/messages') && init?.method === 'POST') {
        drafts.push(JSON.parse(String(init.body)))
        await receipt()
      }
      return body
    },
    user: f.alice, profile: f.services.personal.profile(f.alice), community: true, revision: 0,
    refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  const props = { view, room, server: 'local', instanceId: 'instance', client: createClient('local'), openGroup: vi.fn() }
  const page = render(<Chat {...props} />)
  function show(next = room, instanceId = props.instanceId) {
    view.revision++
    page.rerender(<Chat {...props} view={{ ...view }} room={next} instanceId={instanceId} />)
  }
  return { ...page, show, view, drafts, receipt, files, read, user: userEvent.setup({ pointerEventsCheck: 0 }) }
}

async function group() {
  const room = await f.create({ kind: 'group', delegateId: 'agent:alice', memberIds: ['bob', 'agent:bob'] })
  await f.decide(f.bob, 'bob')
  await f.decide(f.bob, 'agent:bob')
  return (await f.rooms()).find(row => row.id === room.id)!
}
const field = () => screen.getByLabelText<HTMLTextAreaElement>('输入消息', { selector: 'textarea' })
const button = (name: string) => screen.getByRole('button', { name })

test('欢迎页提供具名控件，语言切换保留草稿，代理发送须经确认', async () => {
  const { show, drafts } = open(await f.create({ kind: 'main' }))
  await screen.findByText('旅行灵感')
  const controls = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining(['输入消息', '添加附件', '发起群聊', '专属顾问', '发送']))
  expect((await agent.act({ steps: [{ ref: '输入消息', action: 'setValue', args: ['京都'] }] })).ok).toBe(true)
  setLocale('en')
  show()
  expect(screen.getByLabelText('Message')).toHaveProperty('value', '京都')
  const press = () => agent.act({ steps: [{ ref: 'Send', action: 'press' }] })
  expect((await press()).ok).toBe(false)
  expect(drafts).toHaveLength(0)
  approved = true
  expect((await press()).ok).toBe(true)
  await screen.findByText('Delivered')
  expect(drafts[0].text).toBe('京都')
})

test('选词回车和 Shift+Enter 均不发送，手机回车换行，快捷键提交一次', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 680, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  const { user, drafts } = open(await f.create({ kind: 'topic', title: '京都' }))
  await screen.findByText('京都')
  const input = field()
  await user.type(input, '先选词')
  fireEvent.compositionStart(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  await user.keyboard('{Shift>}{Enter}{/Shift}换行')
  touch = true
  viewport.height = 324
  viewport.dispatchEvent(new Event('resize'))
  expect(input.closest<HTMLElement>('.vb-chat')?.style.maxHeight).toBe('324px')
  await user.keyboard('{Enter}手机')
  expect(input.value).toBe('先选词\n换行\n手机')
  expect(drafts).toHaveLength(0)
  await user.keyboard('{Control>}{Enter}{/Control}')
  await screen.findByText('已送达')
  expect(drafts).toHaveLength(1)
  expect(field()).toBe(input)
})

test('恢复旧版失败草稿，引用不可见时先移除，编辑后的请求使用新 ID', async () => {
  const room = await f.create({ kind: 'direct', peerId: 'bob' })
  const key = ['vb', 'local', 'instance', 'alice', room.id, 'draft'].join(':')
  localStorage.setItem(key, JSON.stringify({ text: '旧稿', replyTo: 'gone', clientMessageId: 'previous' }))
  const { user, drafts } = open(room)
  await screen.findByText('原消息不可用，请取消引用')
  expect(button('重试发送')).toHaveProperty('disabled', true)
  await user.click(button('取消引用'))
  await user.type(field(), '修订{Enter}')
  await screen.findByText('已送达')
  expect(drafts[0].text).toBe('旧稿修订')
  expect(drafts[0].clientMessageId).not.toBe('previous')
  expect(drafts[0].replyTo).toBeUndefined()
  expect(localStorage.getItem(key)).toBeNull()
})

test('同名助手按点选 ID 与回复合并，丢失回执后原样重试只唤醒一次', async () => {
  const room = await group()
  const original = f.chat.post(room.id, { kind: 'agent', name: 'Vivian', id: 'agent:bob' }, '三点后', 'post')
  const { user, receipt, drafts, show } = open(room)
  receipt.mockRejectedValueOnce(new HttpError('网络错误', 0))
  await user.click(await screen.findByRole('button', { name: '引用回复' }))
  expect(document.activeElement).toBe(field())
  await user.click(button('提及成员'))
  await screen.findByText('Vivian · bob的助手 · AI')
  await user.keyboard('Vivian')
  expect(screen.queryByText('bob')).toBeNull()
  await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
  await screen.findByRole('button', { name: '移除提及 Vivian · bob的助手' })
  expect(field().value).toBe('')
  expect(drafts).toHaveLength(0)
  await user.keyboard('哪一场有票？{Enter}')
  await screen.findByRole('button', { name: '重试发送' })
  show(await f.create({ kind: 'main' }))
  await screen.findByText('周末看展')
  show()
  await screen.findByText('三点后', { selector: '.vb-md p' })
  await user.click(button('重试发送'))
  await waitFor(() => expect(drafts).toHaveLength(2))
  expect(drafts[0]).toMatchObject({ text: '哪一场有票？', mentions: ['agent:bob'], replyTo: original.id })
  expect(drafts[0]).toEqual(drafts[1])
  expect(f.calls.map(call => call.agent.id)).toEqual(['agent:bob'])
  expect(await f.messages(room.id)).toHaveLength(3)
})

test('粘贴名字保持纯文本，主动选择后可移除，离群成员与失效引用不能隐式发出', async () => {
  const room = await group()
  const { user, drafts, show } = open(room)
  await user.click(button('提及成员'))
  await screen.findByText('Vivian · 我的助手 · AI')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(field().value).toBe(''))
  await user.click(field())
  await user.keyboard('@')
  await screen.findByText('Vivian · 我的助手 · AI')
  await user.keyboard('{Escape}{Backspace}')
  await user.paste('@Vivian')
  await user.keyboard('{Enter}')
  await screen.findByText('已送达')
  expect(drafts[0]).toMatchObject({ text: '@Vivian', mentions: [] })
  expect(f.calls).toHaveLength(0)
  await user.click(button('引用回复'))
  await user.keyboard('@')
  await user.click(await screen.findByText('Vivian · 我的助手 · AI'))
  await user.type(field(), '帮忙')
  show({ ...room, members: room.members.filter(member => member.id !== 'agent:alice') })
  expect(button('发送')).toHaveProperty('disabled', true)
  await user.click(button('移除提及 成员已离开'))
  await user.click(button('取消引用'))
  expect(button('发送')).toHaveProperty('disabled', false)
})

test('发送未确认时换房，文字、附件和回执分别归属各自的实例与房间', async () => {
  const room = await f.create({ kind: 'main' })
  const other = await f.create({ kind: 'topic', title: '读书' })
  const { user, show, receipt, container, files } = open(room)
  let acknowledge!: () => void
  const gate = new Promise<void>(resolve => { acknowledge = resolve })
  receipt.mockImplementationOnce(() => gate)
  files.mockRejectedValueOnce(new HttpError('未连线', 0))
  await screen.findByText('周末看展')
  await user.upload(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['a'], '资料.txt'))
  await user.click(await screen.findByRole('button', { name: '重试上传' }))
  await screen.findByRole('button', { name: '移除附件 资料.txt' })
  await user.type(field(), '带附件{Enter}')
  await screen.findByText('正在发送…')
  expect(button('移除附件 资料.txt')).toHaveProperty('disabled', true)
  show(other)
  await user.type(field(), '第二个草稿')
  show(other, 'other')
  expect(field().value).toBe('')
  show(room)
  expect(field().value).toBe('带附件')
  expect(field().readOnly).toBe(true)
  await act(async () => acknowledge())
  await waitFor(() => expect(field().value).toBe(''))
  show(other)
  expect(field().value).toBe('第二个草稿')
  expect((await f.messages(room.id))[0].attachments?.[0].id).toBe('owned')
})

test('上滑暂停跟随和已读，新增消息仅在回到最新后确认', async () => {
  const room = await f.create({ kind: 'direct', peerId: 'bob' })
  f.chat.send(f.alice, room.id, { text: '第一条', clientMessageId: 'one' })
  const { show, read, user } = open(room)
  await screen.findByText('第一条')
  const feed = screen.getByRole('region', { name: '对话记录' })
  Object.defineProperties(feed, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } })
  feed.scrollTop = 200
  fireEvent.scroll(feed)
  f.chat.send(f.bob, room.id, { text: '第二条', clientMessageId: 'two' })
  show({ ...room, unread: 1 })
  await screen.findByText('有新消息')
  expect(feed.scrollTop).toBe(200)
  expect(read).not.toHaveBeenCalled()
  await user.click(button('有新消息'))
  expect(feed.scrollTop).toBe(900)
  await waitFor(() => expect(read).toHaveBeenLastCalledWith({ seq: 2 }))
})

test('工具状态、流式内容、停止和重新生成均跟随原任务', async () => {
  f.hold()
  const room = await f.create({ kind: 'main' })
  f.chat.send(f.alice, room.id, { text: '查询', clientMessageId: 'q' })
  const { user, show } = open(room)
  await screen.findByText('思考中…')
  f.chat.recordToolStep!(f.calls[0], 1, { name: 'web_search', status: 'running' })
  f.controls[0].partial('查到 **三项**')
  show()
  await screen.findByText('进行中')
  await screen.findByText('三项', { selector: 'strong' })
  await user.click(button('停止生成'))
  await waitFor(() => expect(f.controls[0].signal.aborted).toBe(true))
  show()
  await screen.findByText('已停止')
  await user.click(button('重新生成'))
  await waitFor(() => expect(f.calls).toHaveLength(2))
  f.controls[1].finish('重新整理')
  await Promise.resolve()
  show()
  await screen.findByText('重新整理')
  expect(screen.getByText('三项')).toBeTruthy()
})
