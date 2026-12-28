// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api, Message, ViewProps } from '../../../packages/contracts/index.ts'
import CommunityView, { Handoff } from '../view.tsx'
import { attachment, fixture } from './fixture.ts'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = function () {}
HTMLElement.prototype.hidePopover = function () {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = function () {}
Element.prototype.checkVisibility = () => true
Element.prototype.getClientRects = () => [] as unknown as DOMRectList
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover]{display:block!important}' }))
let approve = false
const agent = createAgent({ allow: step => !step.confirm || approve })
let env: ReturnType<typeof fixture>
beforeEach(() => { env = fixture() })
afterEach(() => {
  cleanup()
  env.db.close()
  approve = false
})

function props(id = 'an'): ViewProps {
  const api: Api = async (path, init) => {
    const response = await env.app.request(path, { ...init, headers: { ...init?.headers, account: id } })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error)
    return body
  }
  return { api, user: env.getUser(id), community: true, revision: 0, refresh: vi.fn(), toast: vi.fn(),
    openRoom: vi.fn(), writeCalendar: vi.fn(), profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false } }
}

function controls(...names: string[]) {
  const entries = agent.snapshot().filter(item => !item.offPage && !['closed', 'more'].includes(item.component))
  for (const entry of entries) expect(entry.label, `${entry.component} 缺少名称`).toBeTruthy()
  expect(entries.map(item => item.label)).toEqual(expect.arrayContaining(names))
}

async function step(ref: string, action = 'press', ...args: string[]) {
  const result = await agent.act({ steps: [{ ref, action, args }] })
  expect(result.ok, result.error?.message).toBe(true)
}

test('通过 UI SDK 预约、拒绝未授权提交并用键盘查看权益', async () => {
  const user = userEvent.setup()
  const view = props()
  render(<CommunityView {...view} section="services" />)
  const title = '预约席位 · 光的间隙 · 私人导览'
  await screen.findByRole('button', { name: title })
  controls('社群服务', '联系林顾问', title)
  await step(title)
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('策展人')
  controls('确认预约', '预约人数（含自己，最多 4 人）')
  await user.click(screen.getByRole('button', { name: '增加' }))
  expect((await agent.act({ steps: [{ ref: '确认预约', action: 'press', args: [] }] })).ok).toBe(false)
  expect(view.refresh).not.toHaveBeenCalled()
  approve = true
  await step('确认预约')
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect((await (await env.request('an')).json()).events[0].seats).toBe(2)
  const tab = screen.getByRole('tab', { name: '活动预约' })
  tab.focus()
  await user.keyboard('{ArrowRight}')
  expect(await screen.findByText('开幕前的私人预览')).toBeTruthy()
})

test('转交仅包含独立选中的引文、附件和最终摘要，跨 revision 保留输入', async () => {
  const user = userEvent.setup()
  const message = { id: 'm1', conversationId: 'private', sender: { id: 'an', name: '安然', kind: 'human' },
    status: 'sent', text: '私人健康信息', attachments: [attachment], seq: 1, version: 1, mentions: [], createdAt: 1 } satisfies Message
  const inputs = { ...props(), roomId: 'private', messages: [message, { ...message, id: 'm2', text: '周六下午' },
    { ...message, id: 'm3', conversationId: 'other', text: '另一会话' }], onClose: vi.fn() }
  const { rerender } = render(<Handoff {...inputs} />)
  await screen.findByLabelText('需求摘要')
  expect(screen.queryByText('另一会话')).toBeNull()
  controls('需求摘要', '预览转交内容')
  await step('需求摘要', 'setValue', '三人看展')
  for (const name of ['周六下午', '票根.pdf']) {
    const box = screen.getByRole('checkbox', { name })
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).toBe('true')
  }
  rerender(<Handoff {...inputs} revision={2} />)
  await user.click(screen.getByRole('button', { name: '预览转交内容' }))
  expect(screen.queryByText('私人健康信息')).toBeNull()
  expect(screen.getByText(/1 条引用 · 1 个附件/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '返回修改' }))
  await user.type(screen.getByLabelText('需求摘要'), '，无障碍通道')
  await user.click(screen.getByRole('button', { name: '预览转交内容' }))
  expect(env.sent.size).toBe(0)
  await user.click(screen.getByRole('button', { name: '确认转交给顾问' }))
  await waitFor(() => expect(inputs.onClose).toHaveBeenCalledTimes(1))
  const delivery = [...env.sent.values()][0]
  expect(delivery.draft.text).toContain('三人看展，无障碍通道')
  expect(delivery.draft.text).toContain('周六下午')
  expect(delivery.draft.text).not.toContain('私人健康信息')
  expect(delivery.draft.attachments).toEqual([attachment])
})

test('管理面板报表、草稿预览与真人修改后发送', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  const id = 'review-task-00001'
  await env.request('an', '/requests', { id, advisorId: 'lin', confirmed: true, summary: '三人看展', quotes: [], attachments: [] })
  const draft = env.context('lin', 'ops').tools.find(tool => tool.name === 'community_draft')!
  await draft.execute({ id, version: 1, draft: '我来确认。' }, new AbortController().signal)
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  expect(screen.getByText('数据不完整')).toBeTruthy()
  expect(screen.getByText('不适用')).toBeTruthy()
  expect(screen.getByText('到场率最低 · 沙龙 60%')).toBeTruthy()
  controls('运营助手', '管理面板', '统计月份')
  await step('管理面板', 'setValue', '服务请求')
  await user.click(await screen.findByRole('button', { name: '审阅草稿' }))
  await user.type(screen.getByLabelText('回复内容'), '稍后联系。')
  await user.click(screen.getByRole('button', { name: '预览回复' }))
  expect(env.sent.size).toBe(1)
  expect(screen.getByText('我来确认。稍后联系。')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '确认发送' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect([...env.sent.values()][1].draft.text).toBe('我来确认。稍后联系。')
})

test('普通会员和空白模板均不加载工作台', () => {
  const api = vi.fn()
  const { rerender } = render(<CommunityView {...props()} api={api} section="admin" />)
  rerender(<CommunityView {...props('lin')} api={api} community={false} section="admin" />)
  expect(api).not.toHaveBeenCalled()
})

test('触控进入助手配置，按字段查看来源、保存分组与个人配置并保留未提交输入', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  const { rerender } = render(<CommunityView {...view} section="admin" />)
  const touch = async (target: Element) => user.pointer([{ keys: '[TouchA]', target }])
  await touch(await screen.findByRole('tab', { name: '助手配置' }))
  const trigger = await screen.findByRole('button', { name: '编辑社群默认' })
  controls('编辑社群默认', '选择分组', '编辑分组模板', '新增分组模板', '选择用户', '编辑个人配置')
  await user.click(trigger)
  controls('助手名称', '沟通风格', '自定义指令', '保存助手配置')
  await step('助手名称', 'setValue', '小雅')
  await step('沟通风格', 'setValue', '克制')
  await step('自定义指令', 'setValue', '附上时间')
  rerender(<CommunityView {...view} section="admin" revision={1} />)
  expect((await agent.act({ steps: [{ ref: '保存助手配置', action: 'press', args: [] }] })).ok).toBe(false)
  expect(view.refresh).not.toHaveBeenCalled()
  approve = true
  await step('保存助手配置')
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect(env.services.personal.profile(env.getUser('an'))).toMatchObject({ assistant: '小雅', tone: '克制', instructions: '附上时间' })
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  await step('新增分组模板')
  await touch(screen.getByRole('button', { name: '保存助手配置' }))
  expect(view.refresh).toHaveBeenCalledTimes(1)
  await step('分组名称', 'setValue', '读书会')
  await step('沟通风格', 'setValue', '轻快')
  await touch(screen.getByRole('button', { name: '保存助手配置' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(2))
  rerender(<CommunityView {...view} section="admin" revision={2} />)
  await screen.findAllByText('小雅')
  expect(screen.getByRole('combobox', { name: '选择分组' }).textContent).toContain('雅集会员')
  expect(screen.queryByText('轻快')).toBeNull()
  await step('选择分组', 'setValue', '读书会')
  await step('编辑分组模板')
  expect(screen.getByDisplayValue('轻快')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '取消' }))
  await step('选择用户', 'setValue', '小夏')
  await step('编辑个人配置')
  controls('优先分组')
  await step('优先分组', 'setValue', '读书会')
  await step('助手名称', 'setValue', '夏夏')
  await step('保存助手配置')
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(3))
  rerender(<CommunityView {...view} section="admin" revision={3} />)
  expect(await screen.findByText('夏夏')).toBeTruthy()
  expect(screen.getByText('分组顺序 · 读书会 → 雅集会员')).toBeTruthy()
  expect(screen.getAllByText('分组 · 读书会')).toHaveLength(2)
  expect(env.services.personal.profile(env.getUser('xia')).tone).toBe('轻快')
  expect(env.services.personal.profile(env.getUser('an')).tone).toBe('克制')
})

test('键盘进入运行与用量，按模型显示已返回的令牌，未知金额留空', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  const { rerender } = render(<CommunityView {...view} section="admin" />)
  const tab = await screen.findByRole('tab', { name: '活动报表' })
  tab.focus()
  await user.keyboard('{End}')
  await screen.findByText('此期间暂无已结束的助手运行。')
  controls('刷新用量')
  env.module.recordUsage!({ model: 'openai/test', runId: '1', status: 'succeeded', inputTokens: 15, outputTokens: 5,
    totalTokens: 20, cost: null })
  await step('刷新用量')
  expect(view.refresh).toHaveBeenCalledTimes(1)
  rerender(<CommunityView {...view} section="admin" revision={1} />)
  expect(await screen.findByText('openai/test')).toBeTruthy()
  expect(screen.getByText('令牌总量').nextElementSibling?.textContent).toBe('20')
  expect(screen.getByText('费用（美元）').nextElementSibling?.textContent).toBe('')
})

test('运营人员配置指定分组资料，取消与保存都可操作', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '会员管理')
  await step('配置会员 · 安然')
  controls('权益分组', '专属顾问', '保存会员配置')
  await step('权益分组', 'setValue', '藏家')
  await step('专属顾问', 'setValue', '吴顾问')
  await user.click(screen.getByRole('button', { name: '保存会员配置' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect((await (await env.request('an')).json()).member).toMatchObject({ groupName: '藏家', advisor: { id: 'wu' } })
  await step('管理面板', 'setValue', '内容配置')
  await step('新增活动')
  controls('活动名称', '活动类别', '开场时间（北京时间）', '地点', '总席位', '活动介绍', '发布活动')
  await user.click(screen.getByRole('button', { name: '发布活动' }))
  expect(view.refresh).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: '取消' }))
  await step('新增内容')
  await step('可见范围', 'setValue', '指定分组')
  await step('授权分组', 'setValue', '藏家')
  await step('标题', 'setValue', '藏家专享展览')
  await step('正文', 'setValue', '可提前进场')
  await user.click(screen.getByRole('button', { name: '保存内容' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(2))
  expect(await (await env.request('an')).text()).toContain('藏家专享展览')
  expect(await (await env.request('xia')).text()).not.toContain('藏家专享展览')
})

test('取消转交不产生请求，关闭活动对话框后焦点回到预约入口', async () => {
  const user = userEvent.setup()
  const view = props()
  const { unmount } = render(<CommunityView {...view} section="services" />)
  const trigger = await screen.findByRole('button', { name: /预约席位 · 光的间隙/ })
  await user.click(trigger)
  await screen.findByRole('dialog')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  unmount()
  const close = vi.fn()
  render(<Handoff {...view} messages={[]} roomId="main" onClose={close} />)
  await user.click(await screen.findByRole('button', { name: '取消' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(env.sent.size).toBe(0)
})
