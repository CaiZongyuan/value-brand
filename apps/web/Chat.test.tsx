// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient, HttpError } from '../../packages/client-runtime'
import { AgentControlsProvider, AgentControlsSettings } from '../../packages/agent-ui'
import { CompanionProvider } from '../../packages/companion'
import { avatars } from '../../packages/companion/avatars'
import { DeviceProvider } from '../../packages/device-client'
import { fixture } from '../../packages/messaging/tests/fixture'
import type { Conversation, Draft, ViewProps } from '../../packages/contracts'
import type { AgentPreferences, AgentSettings, ConversationRun, RunInsights } from '../../packages/contracts/agent'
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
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
  function workspace(next: Conversation, instanceId: string, me = false) {
    const current = { ...view }
    const storageKey = [props.server, instanceId, view.user.id].join(':')
    return (
      <AgentControlsProvider view={current} storageKey={storageKey}>
        <DeviceProvider key={storageKey} view={current} storageKey={storageKey} signal={0}>
          <CompanionProvider storageKey={storageKey + ':companion'}>
            {me ? <AgentControlsSettings /> : <Chat {...props} view={current} room={next} instanceId={instanceId} />}
          </CompanionProvider>
        </DeviceProvider>
      </AgentControlsProvider>
    )
  }
  const page = render(workspace(room, props.instanceId))
  function show(next = room, instanceId = props.instanceId, me = false) {
    view.revision++
    page.rerender(workspace(next, instanceId, me))
  }
  return { ...page, show, view, drafts, receipt, files, read, openGroup: props.openGroup, user: userEvent.setup({ pointerEventsCheck: 0 }) }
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
  await screen.findByText('规划京都三日游')
  const controls = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component))
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining([
    '输入消息', '添加到对话', '添加附件', '执行位置', '发送', '周末去哪看展？', '规划京都三日游', '每周推荐新展',
  ]))
  expect((await agent.act({ steps: [{ ref: '输入消息', action: 'setValue', args: ['京都'] }] })).ok).toBe(true)
  setLocale('en')
  show()
  expect(screen.getByLabelText('Message')).toHaveProperty('value', '京都')
  expect(button('Run on').textContent).toBe('Server')
  expect(button('Add to conversation').getAttribute('aria-expanded')).toBe('false')
  const press = () => agent.act({ steps: [{ ref: 'Send', action: 'press' }] })
  expect((await press()).ok).toBe(false)
  expect(drafts).toHaveLength(0)
  approved = true
  expect((await press()).ok).toBe(true)
  await screen.findByText('Delivered')
  expect(drafts[0].text).toBe('京都')
})

test('按本地时段问候，空态宠物随输入响应，发送后输入区只保留操作', async () => {
  const hour = vi.spyOn(Date.prototype, 'getHours').mockReturnValue(12)
  localStorage.setItem('local:instance:alice:companion', JSON.stringify({ enabled: true, shape: avatars[0].shape }))
  const { view, show, user, container } = open(await f.create({ kind: 'main' }))
  const heading = await screen.findByRole('heading', { name: '中午好，alice' })
  expect(heading.querySelector<HTMLElement>('.companion')?.style.width).toBe('92px')
  hour.mockReturnValue(23)
  view.profile.nickname = '小夏'
  show()
  expect(heading.textContent).toBe('夜深了，小夏')
  await user.type(field(), '你好')
  expect(heading.querySelector('.companion')?.getAttribute('data-activity')).toBe('listening')
  await user.keyboard('{Enter}')
  await screen.findByText('已送达')
  expect(container.querySelector('.vb-dock .companion')).toBeNull()
})

test('快捷短句填入草稿并聚焦，键盘可开合菜单、选附件和发起群聊', async () => {
  const { user, drafts, openGroup, container } = open(await f.create({ kind: 'main' }))
  await user.click(await screen.findByRole('button', { name: '规划京都三日游' }))
  const input = field()
  expect(document.activeElement).toBe(input)
  expect(input.value).toContain('京都')
  const picker = vi.spyOn(container.querySelector<HTMLInputElement>('input[type=file]')!, 'click')
  const trigger = button('添加到对话')
  await user.tab()
  expect(document.activeElement).toBe(trigger)
  await user.keyboard('{ArrowDown}')
  const attach = await screen.findByRole('menuitem', { name: '添加附件' })
  expect(document.activeElement).toBe(attach)
  await user.keyboard('{ArrowDown}{ArrowUp}{Enter}')
  expect(picker).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  await user.keyboard('{Enter}{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(screen.queryByRole('menu')).toBeNull()
  await user.keyboard(' {ArrowDown}{Enter}')
  expect(openGroup).toHaveBeenCalledOnce()
  expect(drafts).toHaveLength(0)
  expect(field().value).toContain('京都')
})

test('代理可从加号菜单联系顾问，关闭社群后只保留通用操作', async () => {
  f.app.get('/api/community', c => c.json({ member: { advisor: null } }))
  const { view, user, show, openGroup, container } = open(await f.create({ kind: 'main' }))
  const picker = vi.spyOn(container.querySelector<HTMLInputElement>('input[type=file]')!, 'click')
  const select = (item: string) => agent.act({ steps: [{ ref: '添加到对话', action: 'press', args: [item] }] })
  const upload = await select('添加附件')
  expect(upload.ok, upload.error?.message).toBe(true)
  expect(picker).toHaveBeenCalledOnce()
  const result = await select('专属顾问')
  expect(result.ok, result.error?.message).toBe(true)
  await screen.findByRole('dialog', { name: '专属顾问' })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  view.community = false
  touch = true
  show()
  await user.pointer({ target: button('添加到对话'), keys: '[TouchA]' })
  expect(screen.getAllByRole('menuitem')).toHaveLength(2)
  expect(screen.queryByText('专属顾问')).toBeNull()
  const start = await select('发起群聊')
  expect(start.ok, start.error?.message).toBe(true)
  expect(openGroup).toHaveBeenCalledOnce()
})

test('对话选择的设备名始终可见，切换话题各自独立，真人和群聊保留直接附件入口', async () => {
  f.app.get('/api/devices', c => c.json([{ id: 'mac', name: '书房电脑', platform: 'desktop', online: true }]))
  const main = await f.create({ kind: 'main' })
  const topic = await f.create({ kind: 'topic', title: '读书' })
  const { user, show, drafts } = open(main)
  expect(button('执行位置').textContent).toBe('服务器')
  const result = await agent.act({ steps: [{ ref: '执行位置', action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getByRole('dialog').closest('form')).toBeNull()
  await user.click(await screen.findByRole('radio', { name: /书房电脑/ }))
  await user.click(button('应用到后续消息'))
  expect(button('执行位置').textContent).toBe('书房电脑')
  show(topic)
  expect(button('执行位置').textContent).toBe('服务器')
  show(main)
  expect(button('执行位置').textContent).toBe('书房电脑')
  await user.type(field(), '读取资料{Enter}')
  await screen.findByRole('button', { name: '重试发送' })
  const stored = localStorage.getItem(['vb', 'local', 'instance', 'alice', main.id, 'draft'].join(':'))
  expect(JSON.parse(stored!).execution).toEqual({ deviceId: 'mac', allowHandoff: false })
  for (const room of [await f.create({ kind: 'direct', peerId: 'bob' }), await group()]) {
    show(room)
    expect(screen.queryByRole('button', { name: '执行位置' })).toBeNull()
    expect(screen.queryByRole('button', { name: '添加到对话' })).toBeNull()
    expect(button('添加附件')).toBeDefined()
  }
  expect(button('提及成员')).toBeDefined()
  expect(drafts).toHaveLength(0)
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
  await screen.findByText('周末去哪看展？')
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

test('多次选择附件累计六件，拒绝空文件和超过 8 MiB 的文件，移除后可再加', async () => {
  const { user, files, container, view } = open(await f.create({ kind: 'main' }))
  files.mockImplementation(async file => ({ id: file.name, name: file.name, size: file.size, mime: file.type }))
  const picker = container.querySelector<HTMLInputElement>('input[type=file]')!
  const max = 8 * 1024 * 1024
  await user.upload(picker, [new File([], '空.txt'), new File([new Uint8Array(max + 1)], '过大.pdf')])
  expect(files).not.toHaveBeenCalled()
  expect(view.toast).toHaveBeenCalledWith(expect.stringContaining('8 MiB'))
  await user.upload(picker, new File([new Uint8Array(max)], '刚好.pdf'))
  await screen.findByRole('button', { name: '移除附件 刚好.pdf' })
  await user.upload(picker, Array.from({ length: 6 }, (_, index) => new File(['a'], index + '.txt')))
  await screen.findByRole('button', { name: '移除附件 4.txt' })
  expect(files).toHaveBeenCalledTimes(6)
  expect(view.toast).toHaveBeenLastCalledWith(expect.stringContaining('6'))
  await user.click(button('添加到对话'))
  expect(screen.getByRole('menuitem', { name: '添加附件' }).getAttribute('aria-disabled')).toBe('true')
  await user.keyboard('{Escape}')
  const rejected = vi.mocked(view.toast).mock.calls.length
  await user.click(field())
  fireEvent.paste(field(), { clipboardData: { files: [new File(['b'], '多余.txt')], types: ['Files'], getData: () => '' } })
  expect(files).toHaveBeenCalledTimes(6)
  expect(view.toast).toHaveBeenCalledTimes(rejected + 1)
  await user.click(button('移除附件 4.txt'))
  await user.upload(picker, new File(['b'], '补充.txt'))
  await screen.findByRole('button', { name: '移除附件 补充.txt' })
  expect(files).toHaveBeenCalledTimes(7)
})

test('旧草稿超限时所有附件可见，回车无法误发，移除超额附件后可继续', async () => {
  const room = await f.create({ kind: 'topic', title: '读书' })
  const key = ['vb', 'local', 'instance', 'alice', room.id, 'draft'].join(':')
  const attachments = Array.from({ length: 7 }, (_, id) => ({ id: String(id), name: id + '.txt', size: 1, mime: 'text/plain' }))
  attachments[1].size = 8 * 1024 * 1024 + 1
  localStorage.setItem(key, JSON.stringify({ text: '旧稿', attachments }))
  const { user, drafts } = open(room)
  expect(screen.getAllByRole('button', { name: /^移除附件/ })).toHaveLength(7)
  expect(screen.getByText(/最多 6 个附件/)).toBeDefined()
  expect(button('发送')).toHaveProperty('disabled', true)
  await user.type(field(), '{Enter}')
  expect(drafts).toHaveLength(0)
  await user.click(button('移除附件 0.txt'))
  expect(screen.getByRole('alert').textContent).toContain('8 MiB')
  expect(button('发送')).toHaveProperty('disabled', true)
  await user.click(button('移除附件 1.txt'))
  expect(button('发送')).toHaveProperty('disabled', false)
  expect(field().value).toBe('旧稿')
  expect(JSON.parse(localStorage.getItem(key)!).attachments).toEqual(attachments.slice(2))
})

test('发送未确认时换房，文字、附件和回执分别归属各自的实例与房间', async () => {
  const room = await f.create({ kind: 'main' })
  const other = await f.create({ kind: 'topic', title: '读书' })
  const { user, show, receipt, container, files } = open(room)
  let acknowledge!: () => void
  const gate = new Promise<void>(resolve => { acknowledge = resolve })
  receipt.mockImplementationOnce(() => gate)
  files.mockRejectedValueOnce(new HttpError('未连线', 0))
  await screen.findByText('周末去哪看展？')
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

test('单件 8 MiB、每条六件，限流后只重试失败项和未上传的文件', async () => {
  const { user, files, container, view } = open(await f.create({ kind: 'main' }))
  await screen.findByText('周末去哪看展？')
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  await user.upload(input, new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'big.txt'))
  expect(files).not.toHaveBeenCalled()
  expect(view.toast).toHaveBeenCalledWith(expect.stringContaining('8 MiB'))
  const batch = Array.from({ length: 7 }, (_, n) => new File(['abc'], n + '.txt', { type: 'text/plain' }))
  const succeed = async (file: File) => ({ id: file.name, name: file.name, size: file.size, mime: file.type })
  files.mockImplementation(succeed).mockImplementationOnce(succeed).mockRejectedValueOnce(new HttpError('', 429))
  await user.upload(input, batch)
  await screen.findByText(/请求过于频繁/)
  expect(button('发送')).toHaveProperty('disabled', true)
  await user.click(button('重试上传'))
  await screen.findByRole('button', { name: '移除附件 5.txt' })
  expect(files.mock.calls.map(([file]) => file.name)).toEqual(['0.txt', '1.txt', '1.txt', '2.txt', '3.txt', '4.txt', '5.txt'])
  await user.click(button('添加到对话'))
  expect(screen.getByRole('menuitem', { name: '添加附件' }).getAttribute('aria-disabled')).toBe('true')
  await user.keyboard('{Escape}')
  expect(button('录制语音')).toHaveProperty('disabled', true)
  await user.click(button('移除附件 1.txt'))
  await user.click(button('添加到对话'))
  expect(screen.getByRole('menuitem', { name: '添加附件' }).getAttribute('aria-disabled')).not.toBe('true')
  await user.keyboard('{Escape}')
  expect(button('发送')).toHaveProperty('disabled', false)
})

test('图片压缩可预览、键盘切回原图或取消，确认后才上传实际选择的文件', async () => {
  URL.createObjectURL = vi.fn(() => 'blob:local')
  URL.revokeObjectURL = vi.fn()
  const bitmap = { width: 3840, height: 2160, close: vi.fn() }
  vi.stubGlobal('createImageBitmap', async () => bitmap)
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) => callback(new Blob(['x'], { type })))
  const { user, files, container } = open(await f.create({ kind: 'main' }))
  await screen.findByText('周末去哪看展？')
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  const image = new File(['123456789'], 'photo.png', { type: 'image/png' })
  await user.upload(input, image)
  await screen.findByAltText('photo.webp')
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1920, 1080)
  expect(bitmap.close).toHaveBeenCalled()
  screen.getByRole('radio', { name: '压缩图片' }).focus()
  await user.keyboard('{ArrowRight}')
  await screen.findByAltText('photo.png')
  await user.keyboard('{Escape}')
  expect(files).not.toHaveBeenCalled()
  expect(URL.revokeObjectURL).toHaveBeenCalled()
  await user.upload(input, image)
  await user.click(await screen.findByRole('radio', { name: '原图' }))
  await user.click(button('上传附件'))
  await screen.findByRole('button', { name: '移除附件 photo.png' })
  expect(files.mock.calls[0][0]).toMatchObject({ size: 9, type: 'image/png' })
  await user.click(button('移除附件 photo.png'))
  await user.upload(input, image)
  await screen.findByAltText('photo.webp')
  const press = () => agent.act({ steps: [{ ref: '上传附件', action: 'press' }] })
  expect((await press()).ok).toBe(false)
  approved = true
  expect((await press()).ok).toBe(true)
  await screen.findByRole('button', { name: '移除附件 photo.webp' })
  expect(files.mock.calls[1][0]).toMatchObject({ size: 1, type: 'image/webp' })
})

test('麦克风只在用户要求时启动，拒绝可重试，取消释放音轨，试听后才上传', async () => {
  setLocale('en')
  URL.createObjectURL = vi.fn(() => 'blob:voice')
  URL.revokeObjectURL = vi.fn()
  const stop = vi.fn()
  const stream = { getTracks: () => [{ stop }] }
  const getUserMedia = vi.fn(async () => stream).mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported(type: string) { return type.includes('audio/webm') }
    state = 'inactive'
    ondataavailable?: (event: { data: Blob }) => void
    onstop?: () => void
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(['voice']) })
        this.onstop?.()
      })
    }
  })
  const { user, files, view, container } = open(await f.create({ kind: 'main' }))
  await screen.findByRole('button', { name: 'Record voice' })
  const record = () => agent.act({ steps: [{ ref: 'Record voice', action: 'press' }] })
  expect((await record()).ok).toBe(false)
  expect(getUserMedia).not.toHaveBeenCalled()
  approved = true
  expect((await record()).ok).toBe(true)
  expect(view.toast).toHaveBeenCalledWith(expect.stringContaining('microphone'))
  await user.click(button('Record voice'))
  await screen.findByText('Recording')
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
  await user.click(button('Cancel recording'))
  expect(stop).toHaveBeenCalledOnce()
  expect(files).not.toHaveBeenCalled()
  await user.click(button('Record voice'))
  await user.click(await screen.findByRole('button', { name: 'Finish recording' }))
  await screen.findByText('Review attachments')
  expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:voice')
  expect(files).not.toHaveBeenCalled()
  await user.click(button('Upload files'))
  await screen.findByRole('button', { name: /Remove attachment voice-/ })
  expect(files.mock.calls[0][0]).toMatchObject({ size: 5, type: 'audio/webm' })
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:voice')
  Reflect.deleteProperty(navigator, 'mediaDevices')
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
  await screen.findByText('正在使用工具…')
  expect(screen.queryByRole('button', { name: /调用详情|模型与用量/ })).toBeNull()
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

function agentRoutes() {
  const settings: AgentSettings = {
    enabled: true, mode: 'new-api', model: 'simple', reasoning: 'off',
    usedTokens: 1234, monthlyTokens: 40000, remainingQuota: 300, period: '2026-12',
    models: [
      { id: 'simple', label: 'Swift', contextWindow: 8000, levels: ['off'] },
      { id: 'analyst', label: 'Analyst', contextWindow: 32000, levels: ['medium', 'high'] },
    ],
  }
  const get = vi.fn(() => settings)
  const save = vi.fn((choice: AgentPreferences) => Object.assign(settings, choice))
  const report = (runId: string): RunInsights => ({
    runId, status: 'succeeded', model: 'simple', reasoning: 'off', summary: '已核对资料',
    firstTokenMs: 420, durationMs: 2000, inputTokens: 1300, outputTokens: 230, totalTokens: 1530,
    contextWindow: 8000, context: { instructions: 200, history: 800, input: 100, tools: 100 },
    tools: [{ name: 'web_search', status: 'done', durationMs: 190 }, { name: 'web_search', status: 'failed' }],
  })
  function thinkingRun(index: number, thinkingText: string, running = false): ConversationRun {
    const run = report(f.calls[index].id)
    return {
      ...run, replySeq: 2 * (index + 1), createdAt: Date.now(), status: running ? 'running' : 'succeeded',
      rounds: [{ index: 1, status: running ? 'running' : 'done', offsetMs: 0, durationMs: 100,
        context: run.context, inputTokens: null, outputTokens: null, toolNames: [], thinkingText, thinkingActive: running }],
    }
  }
  const inspect = vi.fn(async (id: string) => report(id))
  f.app.get('/api/agent/settings', c => c.json(get()))
  f.app.post('/api/agent/settings', async c => {
    const choice = await c.req.json<AgentPreferences>()
    if (!settings.enabled) return c.json({ error: 'private gateway error' }, 403)
    return c.json(save(choice))
  })
  f.app.get('/api/agent/runs/:id', async c => {
    const run = await inspect(c.req.param('id'))
    return c.json({ ...run, thinking: 'Private reasoning', systemPrompt: 'Private instructions', apiKey: 'secret' })
  })
  return { settings, get, save, inspect, report, thinkingRun }
}

test('普通账号连按七次版本解锁，切换身份与实例隔离，键盘关闭后保留解锁状态', async () => {
  const { get } = agentRoutes()
  const room = await f.create({ kind: 'main' })
  const { user, view, show } = open(room)
  await screen.findByText('周末去哪看展？')
  show(room, 'instance', true)
  const version = screen.getByRole('button', { name: /^版本 / })
  for (let i = 0; i < 6; i++) await user.click(version)
  expect(screen.queryByRole('switch')).toBeNull()
  expect(get).not.toHaveBeenCalled()
  await user.click(version)
  await screen.findByText('Swift · 关闭')
  const toggle = () => screen.getByRole('switch', { name: '高级控制' })
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  show(room, 'other', true)
  expect(screen.queryByRole('switch')).toBeNull()
  view.user = f.bob
  show(room, 'instance', true)
  expect(screen.queryByRole('switch')).toBeNull()
  view.user = f.alice
  show(room, 'instance', true)
  toggle().focus()
  await user.keyboard(' ')
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  show()
  await screen.findByText('周末去哪看展？')
  expect(screen.queryByRole('button', { name: '模型与用量' })).toBeNull()
  show(room, 'instance', true)
  expect(toggle().getAttribute('aria-checked')).toBe('false')
})

test('管理员可直接启用，代理只能选择分配的模型和匹配强度，保存需确认', async () => {
  const { get, save } = agentRoutes()
  const room = await f.create({ kind: 'main' })
  const { show, view, user } = open(room)
  view.user = f.admin
  show(room, 'instance', true)
  const toggle = await agent.act({ steps: [{ ref: '高级控制', action: 'toggle' }] })
  expect(toggle.ok, toggle.error?.message).toBe(true)
  await screen.findByText('Swift · 关闭')
  show()
  await screen.findByText('周末去哪看展？')
  await user.type(field(), '草稿')
  const modelButton = button('模型与用量')
  await user.click(modelButton)
  await screen.findByText('1,234 / 40,000')
  expect(screen.getByRole('dialog').closest('form')).toBeNull()
  expect(screen.getByText('2026年12月')).toBeTruthy()
  expect(screen.getByText('300 Quota')).toBeTruthy()
  expect(screen.queryByRole('radio', { name: '高' })).toBeNull()
  expect(button('保存选择')).toHaveProperty('disabled', true)
  const components = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component))
  for (const entry of components) expect(entry.label, entry.component).toBeTruthy()
  expect(components.map(entry => entry.label)).toEqual(expect.arrayContaining(['模型与用量', '模型', '思考强度', '保存选择']))
  const model = components.find(entry => entry.label === '模型')!
  const analyst = model.items?.find(item => item.label.startsWith('Analyst'))
  expect(analyst).toBeDefined()
  const change = await agent.act({ steps: [
    { ref: model.ref, action: 'setValue', args: [analyst!.label] },
    { ref: '思考强度', action: 'setValue', args: ['高'] },
  ] })
  expect(change.ok, change.error?.message).toBe(true)
  expect(screen.queryByRole('radio', { name: '关闭' })).toBeNull()
  const press = () => agent.act({ steps: [{ ref: '保存选择', action: 'press' }] })
  expect((await press()).ok).toBe(false)
  expect(save).not.toHaveBeenCalled()
  approved = true
  expect((await press()).ok).toBe(true)
  await screen.findByText('Analyst · 高')
  expect(save.mock.calls).toEqual([[{ model: 'analyst', reasoning: 'high' }]])
  expect(field().value).toBe('草稿')
  expect(get).toHaveBeenCalledTimes(3)
  await user.click(modelButton)
  await screen.findByText('保存选择')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(modelButton))
})

test('撤销模型、零额度及未取得网关余额均可恢复，隐藏原始错误', async () => {
  const { settings } = agentRoutes()
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { user, show } = open(await f.create({ kind: 'topic', title: '旅行' }))
  await user.click(await screen.findByRole('button', { name: '模型与用量' }))
  await user.click(await screen.findByRole('radio', { name: /Analyst/ }))
  expect(screen.getByRole('radio', { name: '中' }).getAttribute('aria-checked')).toBe('true')
  settings.enabled = false
  settings.monthlyTokens = 0
  settings.remainingQuota = 0
  await user.click(button('保存选择'))
  await screen.findByText('保存未确认，请重新读取可用模型')
  expect(screen.queryByText(/private gateway error/)).toBeNull()
  await user.click(button('重新加载'))
  await screen.findByText('模型访问已停用')
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.getByText('本月 Token 额度已用尽')).toBeTruthy()
  expect(screen.getByText('网关额度已用尽')).toBeTruthy()
  await user.click(button('关闭'))
  setLocale('en')
  show()
  Object.assign(settings, { enabled: true, models: [], monthlyTokens: null, remainingQuota: null })
  await user.click(button('Model and usage'))
  await screen.findByText('No models assigned')
  expect(screen.getByText('1,234 / Unlimited')).toBeTruthy()
  expect(screen.getByText('Unavailable')).toBeTruthy()
})

test('对话展示的独立选项可恢复，隐藏用量后 /context 仍只在本机打开', async () => {
  const { report } = agentRoutes()
  const requests = vi.fn()
  f.app.get('/api/conversations/:id/insights', c => {
    requests(c.req.query('thinking'))
    const run = { ...report(f.calls[0].id), replySeq: 2, createdAt: Date.now() }
    return c.json({ runs: [run], more: false })
  })
  const room = await f.create({ kind: 'main' })
  await f.request(f.alice, 'conversations/' + room.id + '/messages', { text: '查资料', clientMessageId: 'search' })
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { user, show, drafts } = open(room)
  await screen.findByRole('button', { name: /思考内容与处理过程/ })
  expect(requests.mock.calls).toEqual([['1']])
  await user.click(button('对话展示'))
  const result = await agent.act({ steps: [
    { ref: '思考内容', action: 'setValue', args: ['隐藏'] },
    { ref: '工具调用', action: 'setValue', args: ['展开'] },
    { ref: '显示上下文用量', action: 'toggle' },
    { ref: '对话动效', action: 'toggle' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  await user.click(button('完成'))
  expect(requests).toHaveBeenLastCalledWith(undefined)
  show(room, 'other')
  await screen.findByText('查资料')
  expect(screen.queryByRole('button', { name: '对话展示' })).toBeNull()
  show()
  const tools = await screen.findByRole('button', { name: /工具调用 · 消息/ })
  expect(tools.getAttribute('aria-expanded')).toBe('true')
  expect(tools.closest('.vb-activity')?.hasAttribute('data-motion')).toBe(false)
  expect(screen.queryByRole('button', { name: /思考内容|上下文管理/ })).toBeNull()
  await user.type(field(), '/context{Enter}')
  await screen.findByRole('tab', { name: '历史' })
  expect(drafts).toHaveLength(0)
  await user.click(button('在对话中定位回复 #2'))
  await waitFor(() => expect(document.activeElement).toBe(tools.closest('article')))
  expect(field().value).toBe('')
})

test('话题按页批量读取思考正文，折叠或展开沿用同一响应', async () => {
  const { thinkingRun, inspect } = agentRoutes()
  const requests = vi.fn()
  f.app.get('/api/conversations/:id/insights', c => {
    requests(c.req.query())
    if (c.req.query('before')) return c.json({ runs: [thinkingRun(0, '第一条思考')], more: false })
    return c.json({ runs: [thinkingRun(2, '第三条思考'), thinkingRun(1, '第二条思考')], more: true })
  })
  const room = await f.create({ kind: 'topic', title: '行程' })
  for (const text of ['一', '二', '三']) {
    await f.request(f.alice, 'conversations/' + room.id + '/messages', { text, clientMessageId: text })
  }
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { user } = open(room)
  await user.click(await screen.findByRole('button', { name: '思考内容与处理过程 · 消息 6' }))
  await screen.findByText('第三条思考')
  expect(screen.queryByText('第二条思考')).toBeNull()
  await user.click(button('对话展示'))
  const result = await agent.act({ steps: [{ ref: '思考内容', action: 'setValue', args: ['展开'] }] })
  expect(result.ok, result.error?.message).toBe(true)
  await user.click(button('完成'))
  await screen.findByText('第二条思考')
  expect(requests.mock.calls).toEqual([[{ limit: '24', thinking: '1' }]])
  expect(inspect).not.toHaveBeenCalled()
  const earlier = await agent.act({ steps: [{ ref: '加载更早的思考内容', action: 'press' }] })
  expect(earlier.ok, earlier.error?.message).toBe(true)
  expect(requests).toHaveBeenLastCalledWith({ limit: '24', before: '4', thinking: '1' })
  await screen.findByText('第一条思考')
  expect(screen.queryByRole('button', { name: '加载更早的思考内容' })).toBeNull()
  expect(inspect).not.toHaveBeenCalled()
})

test('隐藏思考时取消未完成的翻页，重新展开后忽略旧响应', async () => {
  const { thinkingRun } = agentRoutes()
  let resolve!: () => void
  const late = new Promise<void>(done => { resolve = done })
  let signal: AbortSignal | undefined
  f.app.get('/api/conversations/:id/insights', async c => {
    if (c.req.query('before')) {
      signal = c.req.raw.signal
      await late
      return c.json({ runs: [thinkingRun(0, '已经取消的正文')], more: false })
    }
    const text = c.req.query('thinking') ? '本轮正文' : ''
    return c.json({ runs: [thinkingRun(1, text)], more: true })
  })
  const room = await f.create({ kind: 'main' })
  for (const text of ['一', '二']) {
    await f.request(f.alice, 'conversations/' + room.id + '/messages', { text, clientMessageId: text })
  }
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  localStorage.setItem('local:instance:alice:agent-controls:display', JSON.stringify({ thinking: 'open' }))
  const { user } = open(room)
  await screen.findByText('本轮正文')
  await user.click(button('加载更早的思考内容'))
  expect(signal?.aborted).toBe(false)
  await user.click(button('对话展示'))
  const setThinking = (value: string) => agent.act({ steps: [{ ref: '思考内容', action: 'setValue', args: [value] }] })
  expect((await setThinking('隐藏')).ok).toBe(true)
  await waitFor(() => expect(signal?.aborted).toBe(true))
  expect(screen.queryByText('本轮正文')).toBeNull()
  expect((await setThinking('展开')).ok).toBe(true)
  await user.click(button('完成'))
  await screen.findByText('本轮正文')
  await act(async () => resolve())
  expect(screen.queryByText('已经取消的正文')).toBeNull()
  expect(button('加载更早的思考内容')).toBeTruthy()
})

test('读取历史时失去权限会清除正文并丢弃并发刷新的迟到结果', async () => {
  const { thinkingRun } = agentRoutes()
  let resolve!: () => void
  const late = new Promise<void>(done => { resolve = done })
  let loaded = false
  let signal: AbortSignal | undefined
  f.app.get('/api/conversations/:id/insights', async c => {
    if (c.req.query('before')) return c.json({ error: '权限已变更' }, 403)
    if (loaded) {
      signal = c.req.raw.signal
      await late
    }
    loaded = true
    return c.json({ runs: [thinkingRun(0, '授权时的思考正文')], more: true })
  })
  const room = await f.create({ kind: 'main' })
  await f.request(f.alice, 'conversations/' + room.id + '/messages', { text: '资料', clientMessageId: 'search' })
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  localStorage.setItem('local:instance:alice:agent-controls:display', JSON.stringify({ thinking: 'open' }))
  const { user } = open(room)
  await screen.findByText('授权时的思考正文')
  fireEvent(window, new Event('online'))
  await user.click(button('加载更早的思考内容'))
  await screen.findByRole('button', { name: '重新读取调用' })
  expect(signal?.aborted).toBe(true)
  await act(async () => resolve())
  expect(screen.queryByText('授权时的思考正文')).toBeNull()
})

test('主对话按批刷新进行中的正文，切换账号时取消迟到请求', async () => {
  const { thinkingRun } = agentRoutes()
  f.hold()
  let resolve!: () => void
  const late = new Promise<void>(done => { resolve = done })
  const requests = vi.fn()
  f.app.get('/api/conversations/:id/insights', async c => {
    requests(c.req.query(), c.req.raw.signal)
    const n = requests.mock.calls.length
    if (n === 3) await late
    return c.json({ runs: [thinkingRun(0, '正在核对 ' + n, true)], more: false })
  })
  const room = await f.create({ kind: 'main' })
  await f.request(f.alice, 'conversations/' + room.id + '/messages', { text: '行程', clientMessageId: 'work' })
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { view, show } = open(room)
  await screen.findByText('正在核对 1')
  await screen.findByText('正在核对 2', {}, { timeout: 2500 })
  expect(requests.mock.calls[1][0]).toEqual({ limit: '4', thinking: '1' })
  await waitFor(() => expect(requests).toHaveBeenCalledTimes(3), { timeout: 2500 })
  const signal = requests.mock.calls[2][1]
  view.user = f.bob
  show()
  expect(signal.aborted).toBe(true)
  await act(async () => resolve())
  expect(screen.queryByText(/正在核对/)).toBeNull()
  f.controls[0].finish('完成')
})

test('上次调用只按需读取，历史切换隔离迟到结果，估算、实测和工具耗时分开显示', async () => {
  const { inspect, report } = agentRoutes()
  const room = await f.create({ kind: 'main' })
  for (const text of ['消息一', '消息二', '消息三']) {
    await f.request(f.alice, 'conversations/' + room.id + '/messages', { text, clientMessageId: text })
  }
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { user, show } = open(room)
  await screen.findByText('消息三')
  const latest = button('添加到对话')
  await user.click(latest)
  expect(inspect).not.toHaveBeenCalled()
  await user.click(await screen.findByRole('menuitem', { name: '上次调用' }))
  await screen.findByText('已核对资料')
  expect(inspect.mock.calls).toEqual([[f.calls[2].id]])
  expect(screen.getByText('1,530')).toBeTruthy()
  expect(screen.getByText('1,200 / 8,000 Token')).toBeTruthy()
  expect(screen.getByText('15%')).toBeTruthy()
  expect(screen.getByRole('meter', { name: /估算/ }).getAttribute('aria-valuenow')).toBe('1200')
  expect(screen.getAllByText('搜索网页')).toHaveLength(2)
  expect(screen.getByText(/190.*毫秒/)).toBeTruthy()
  expect(screen.queryByText(/Private|secret/)).toBeNull()
  let resolve!: (run: RunInsights) => void
  inspect.mockReturnValueOnce(new Promise<RunInsights>(done => { resolve = done }))
  await user.click(button('较早一次'))
  await screen.findByText('正在读取调用记录…')
  inspect.mockResolvedValueOnce({ ...report(f.calls[0].id), totalTokens: null, firstTokenMs: null, summary: '早先记录' })
  await user.click(button('较早一次'))
  await screen.findByText('早先记录')
  await act(async () => resolve({ ...report(f.calls[1].id), summary: '迟到记录' }))
  expect(screen.queryByText('迟到记录')).toBeNull()
  expect(screen.getAllByText('未提供')).toHaveLength(2)
  expect(button('较早一次')).toHaveProperty('disabled', true)
  setLocale('en')
  show()
  await screen.findByText('Context breakdown (estimated)')
  expect(inspect).toHaveBeenCalledTimes(3)
  await user.click(button('Next run'))
  await screen.findByText('已核对资料')
  await user.click(button('Close'))
  await waitFor(() => expect(document.activeElement).toBe(latest))
})

test('运行时读公开状态，结束时刷新，切换实例后关闭详情', async () => {
  const { inspect, report } = agentRoutes()
  f.hold()
  const room = await f.create({ kind: 'main' })
  await f.request(f.alice, 'conversations/' + room.id + '/messages', { text: '资料', clientMessageId: 'work' })
  const id = f.calls[0].id
  inspect.mockResolvedValueOnce({ ...report(id), status: 'running', summary: '查阅中', tools: [{ name: 'web_search', status: 'running' }] })
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  const { user, show } = open(room)
  await user.click(await screen.findByRole('button', { name: /调用详情/ }))
  await screen.findByText('查阅中')
  f.controls[0].finish('完成检索')
  await Promise.resolve()
  show()
  await screen.findByText('已核对资料')
  expect(inspect).toHaveBeenCalledTimes(2)
  show(room, 'elsewhere')
  expect(screen.queryByText('已核对资料')).toBeNull()
  await screen.findByText('完成检索')
  expect(screen.queryByRole('button', { name: /调用详情/ })).toBeNull()
})

test('代理按需查询上次调用，错配的响应隐藏，重试后只显示当前执行的公开错误', async () => {
  const { inspect, report } = agentRoutes()
  const room = await f.create({ kind: 'main' })
  await f.request(f.alice, 'conversations/' + room.id + '/messages', { text: '你好', clientMessageId: 'a' })
  const id = f.calls[0].id
  inspect.mockResolvedValueOnce({ ...report('unrelated'), summary: '其他账号的记录' })
  inspect.mockResolvedValueOnce({ ...report(id), status: 'failed', errorCode: 'model_denied', summary: '访问被拒绝' })
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  open(room)
  await screen.findByText('你好')
  const result = await agent.act({ steps: [{ ref: '添加到对话', action: 'press', args: ['上次调用'] }] })
  expect(result.ok, result.error?.message).toBe(true)
  await screen.findByText('暂时无法查看这次调用')
  expect(screen.queryByText('其他账号的记录')).toBeNull()
  expect((await agent.act({ steps: [{ ref: '重试', action: 'press' }] })).ok).toBe(true)
  await screen.findByText('访问被拒绝')
  expect(screen.getByText('调用失败')).toBeTruthy()
  expect(screen.getByText('错误代码 model_denied')).toBeTruthy()
  expect(inspect.mock.calls).toEqual([[id], [id]])
})

test('群聊仅本人唤醒的回复可查看运行信息', async () => {
  const { get, inspect, thinkingRun } = agentRoutes()
  const requests = vi.fn()
  f.app.get('/api/conversations/:id/insights', c => {
    requests(c.req.query('thinking'))
    return c.json({ runs: [thinkingRun(1, '未请求的思考正文')], more: false })
  })
  const room = await group()
  for (const person of [f.bob, f.alice]) {
    await f.request(person, 'conversations/' + room.id + '/messages', {
      text: person.id, mentions: ['agent:bob'], clientMessageId: person.id,
    })
  }
  localStorage.setItem('local:instance:alice:agent-controls', 'on')
  localStorage.setItem('local:instance:alice:agent-controls:display', JSON.stringify({ thinking: 'open' }))
  const { user } = open(room)
  const own = await screen.findByRole('button', { name: /调用详情/ })
  await screen.findByText('第 1 轮')
  expect(screen.queryByText('未请求的思考正文')).toBeNull()
  expect(requests.mock.calls).toEqual([[undefined]])
  expect(get).not.toHaveBeenCalled()
  await user.click(own)
  await screen.findByText('已核对资料')
  expect(inspect.mock.calls).toEqual([[f.calls[1].id]])
  expect(button('较早一次')).toHaveProperty('disabled', true)
})
