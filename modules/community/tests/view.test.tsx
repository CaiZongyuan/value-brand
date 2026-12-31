// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { AccountPolicy, AccountReport, ModelAccount } from '../../../packages/contracts/agent.ts'
import type { Api, Message, ViewProps } from '../../../packages/contracts/index.ts'
import { setLocale } from '../../../packages/ui/i18n'
import CommunityView, { Handoff } from '../view.tsx'
import { ModelAccounts } from '../ModelAccounts.tsx'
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
  setLocale('zh-CN')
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

async function step(ref: string, action = 'press', ...args: (string | boolean)[]) {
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

test('英文活动页展示日期、地点和余席，触控联系顾问只打开私聊，权益咨询可编辑或取消', async () => {
  const view = props()
  const user = userEvent.setup()
  const direct = vi.fn((body: { peerId: string }) => ({ id: 'an-' + body.peerId }))
  const api: Api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/conversations') return direct(JSON.parse(String(init?.body))) as T
    return view.api<T>(path, init)
  }
  setLocale('en')
  render(<CommunityView {...view} api={api} section="services" />)
  const photo = await screen.findByRole('img', { name: 'Sunlit photography gallery' })
  const event = photo.closest('article')!
  expect(event.textContent).toContain('上海 · 西岸澄光艺术中心')
  expect(event.textContent).toContain('12 seats left')
  expect(event.textContent).toContain('03:30 PM')
  expect(event.querySelector('time')?.dateTime).toBeTruthy()
  controls('Community services', 'Contact 林顾问', 'Book seats · 光的间隙 · 私人导览')
  await user.pointer([{ keys: '[TouchA]', target: screen.getByRole('button', { name: 'Contact 林顾问' }) }])
  expect(direct).toHaveBeenCalledWith({ kind: 'direct', peerId: 'lin' })
  expect(view.openRoom).toHaveBeenCalledWith('an-lin')
  await step('Community services', 'setValue', 'Benefits')
  const trigger = screen.getByRole('button', { name: 'Ask about 开幕前的私人预览' })
  await user.click(trigger)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Request summary').value).toContain('开幕前的私人预览')
  await step('Request summary', 'setValue', 'Saturday afternoon')
  await step('Review request')
  expect(screen.getByText('Saturday afternoon')).toBeTruthy()
  expect(screen.getByText('0 quotes · 0 attachments')).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(env.sent.size).toBe(0)
})

test('转交仅包含独立选中的引文、附件和最终摘要，跨 revision 保留输入', async () => {
  const user = userEvent.setup()
  const view = props()
  const file = { ...attachment, localPath: 'private-cache' }
  const requests: unknown[] = []
  const api: Api = (path, init) => {
    if (path === '/api/community/requests') requests.push(JSON.parse(String(init?.body)))
    return view.api(path, init)
  }
  const message = { id: 'm1', conversationId: 'private', sender: { id: 'an', name: '安然', kind: 'human' },
    status: 'sent', text: '私人健康信息', attachments: [file], seq: 1, version: 1, mentions: [], createdAt: 1 } satisfies Message
  const inputs = { ...view, api, roomId: 'private', messages: [message, { ...message, id: 'm2', text: '周六下午', attachments: [] },
    { ...message, id: 'm3', conversationId: 'other', text: '另一会话' }], onClose: vi.fn() }
  const { rerender } = render(<Handoff {...inputs} />)
  await screen.findByLabelText('需求摘要')
  expect(screen.queryByText('另一会话')).toBeNull()
  controls('需求摘要', '预览转交内容')
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/私人健康信息|票根.pdf/)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '预览转交内容' }).disabled).toBe(true)
  await step('需求摘要', 'setValue', '三人看展')
  for (const name of ['周六下午', '票根.pdf']) {
    const box = screen.getByRole('checkbox', { name })
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).toBe('true')
  }
  rerender(<Handoff {...inputs} revision={2} />)
  const panel = screen.getByRole('dialog')
  await step('预览转交内容')
  expect(screen.queryByText('私人健康信息')).toBeNull()
  expect(screen.getByText(/1 条引用 · 1 个附件/)).toBeTruthy()
  expect(screen.getByText('票根.pdf')).toBeTruthy()
  controls('返回修改', '确认转交给顾问')
  await step('返回修改')
  await user.type(screen.getByLabelText('需求摘要'), '，无障碍通道')
  await user.click(screen.getByRole('button', { name: '预览转交内容' }))
  expect(screen.getByRole('dialog', { name: '确认转交' })).toBe(panel)
  expect((await agent.act({ steps: [{ ref: '确认转交给顾问', action: 'press', args: [] }] })).ok).toBe(false)
  expect(env.sent.size).toBe(0)
  approve = true
  await step('确认转交给顾问')
  expect(await screen.findByRole('dialog', { name: '转交成功' })).toBe(panel)
  expect(document.activeElement).toBe(panel)
  expect(screen.getByText('已转交给林顾问')).toBeTruthy()
  expect(screen.getByRole('status', { name: '服务进度' }).textContent).toContain('我的服务')
  expect(screen.queryByRole('button', { name: '确认转交给顾问' })).toBeNull()
  expect(inputs.onClose).not.toHaveBeenCalled()
  expect(inputs.openRoom).not.toHaveBeenCalled()
  controls('完成', '打开顾问私聊')
  await step('打开顾问私聊')
  expect(inputs.openRoom).toHaveBeenCalledWith('an-lin')
  expect(inputs.onClose).toHaveBeenCalledTimes(1)
  expect(requests).toEqual([{
    id: expect.any(String), advisorId: 'lin', confirmed: true, summary: '三人看展，无障碍通道',
    quotes: ['周六下午'], attachments: [attachment],
  }])
  const delivery = [...env.sent.values()][0]
  expect(delivery.draft.text).toContain('三人看展，无障碍通道')
  expect(delivery.draft.text).toContain('周六下午')
  expect(delivery.draft.text).not.toContain('私人健康信息')
  expect(delivery.draft.attachments).toEqual([attachment])
})

test('转交中锁定重复点击和关闭，回执丢失后仅按原编号和已确认内容重试', async () => {
  const user = userEvent.setup()
  const view = props()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const requests: string[] = []
  const api: Api = async <T,>(path: string, init?: RequestInit) => {
    if (path !== '/api/community/requests') return view.api<T>(path, init)
    requests.push(String(init?.body))
    const result = await view.api<T>(path, init)
    if (requests.length === 1) {
      await pending
      throw Object.assign(new Error('offline'), { status: 0 })
    }
    return result
  }
  const close = vi.fn()
  render(<Handoff {...view} api={api} messages={[]} roomId="main" onClose={close} />)
  await screen.findByLabelText('需求摘要')
  await step('需求摘要', 'setValue', '预约三人')
  await step('预览转交内容')
  await user.click(screen.getByRole('button', { name: '确认转交给顾问' }))
  await user.click(screen.getByRole('button', { name: '转交中…' }))
  await user.keyboard('{Escape}')
  expect(close).not.toHaveBeenCalled()
  expect(requests).toHaveLength(1)
  release()
  expect((await screen.findByRole('alert')).textContent).toContain('回执')
  expect((await agent.act({ steps: [{ ref: '重试转交', action: 'press', args: [] }] })).ok).toBe(false)
  expect(requests).toHaveLength(1)
  approve = true
  await step('重试转交')
  await screen.findByText('转交成功')
  expect(requests).toEqual([requests[0], requests[0]])
  expect(JSON.parse(requests[0])).toEqual({
    id: expect.any(String), advisorId: 'lin', confirmed: true, summary: '预约三人', quotes: [], attachments: [],
  })
  expect(env.sent.size).toBe(1)
})

test('预览后引用被撤回时重新核对，新消息和非本人内容不会自动进入转交', async () => {
  const view = props()
  const user = userEvent.setup()
  const message: Message = {
    id: 'm1', conversationId: 'main', sender: { id: 'an', name: '安然', kind: 'human' },
    status: 'sent', text: '下午场', seq: 1, version: 1, mentions: [], createdAt: 1,
  }
  const inputs = { ...view, roomId: 'main', onClose: vi.fn() }
  const { rerender } = render(<Handoff {...inputs} messages={[
    message, { ...message, id: 'm2', text: '他人私信', sender: { id: 'xia', name: '小夏', kind: 'human' } },
    { ...message, id: 'm3', text: '失败的消息', status: 'failed', attachments: [attachment] },
  ]} />)
  await user.click(await screen.findByRole('checkbox', { name: '下午场' }))
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  await step('需求摘要', 'setValue', '保留三席')
  await step('预览转交内容')
  rerender(<Handoff {...inputs} messages={[{ ...message, id: 'm4', text: '新的私聊消息' }]} />)
  expect(screen.getByRole('alert').textContent).toContain('重新预览')
  expect(screen.queryByRole('button', { name: '确认转交给顾问' })).toBeNull()
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  await step('预览转交内容')
  expect(screen.getByText('0 条引用 · 0 个附件')).toBeTruthy()
  expect(screen.queryByText('新的私聊消息')).toBeNull()
  await user.click(screen.getByRole('button', { name: '确认转交给顾问' }))
  await screen.findByText('转交成功')
  expect([...env.sent.values()][0].draft).toMatchObject({ text: '服务请求\n\n保留三席', attachments: [] })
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
  expect(screen.getAllByRole('meter')).toHaveLength(2)
  expect(screen.getByRole('meter', { name: '展览 · 到场率' }).getAttribute('aria-valuetext')).toBe('80%')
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
  controls('运行统计时段')
  await step('运行统计时段', 'setValue', '7 天')
  const trend = await screen.findByRole('table', { name: '费用与用量趋势' })
  expect(trend.querySelectorAll('tbody tr')).toHaveLength(7)
  expect(trend.querySelector('tbody tr:last-child')?.textContent).toContain('20')
})

test('按工单状态与时段筛选可处理列表，显示首响的有效样本', async () => {
  const view = props('lin')
  const input = { advisorId: 'lin', confirmed: true, quotes: [], attachments: [] }
  await env.request('an', '/requests', { ...input, id: 'request-one-0001', summary: '三人看展' })
  await env.request('an', '/requests', { ...input, id: 'request-two-0002', summary: '两人茶会' })
  await env.request('lin', '/admin/requests/request-two-0002/reply', { text: '收到', version: 1, confirmed: true })
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '服务请求')
  await screen.findByText('已记录 1 / 2 件', { exact: false })
  controls('请求统计时段', '筛选请求 · 待接手', '筛选请求 · 跟进中', '筛选请求 · 已办结')
  await step('请求统计时段', 'setValue', '30 天')
  await screen.findByText('已记录 1 / 2 件', { exact: false })
  await step('筛选请求 · 待接手')
  expect(screen.getByText('三人看展')).toBeTruthy()
  expect(screen.queryByText('两人茶会')).toBeNull()
  await step('筛选请求 · 已办结')
  expect(screen.getByText('筛选范围内暂无请求。')).toBeTruthy()
  await step('查看全部状态')
  expect(screen.getByText('两人茶会')).toBeTruthy()
})

function modelView(mode: AccountReport['mode'] = 'new-api') {
  const view = props('lin')
  const base = { enabled: true, allowedModels: ['a'], version: 3, usedTokens: 2, monthlyTokens: 100, remainingQuota: null }
  const report: AccountReport = {
    mode, period: '2027-01', models: ['a', 'b'].map(id => ({ id, label: id.toUpperCase(), levels: ['off'], contextWindow: 1000 })),
    accounts: [
      { ...base, id: 'user:lin', kind: 'user', name: '林顾问', role: 'admin' },
      { ...base, id: 'user:an', kind: 'user', name: '安然', role: 'user', monthlyTokens: null },
      { ...base, id: 'community', kind: 'community', name: '公共助手', remainingQuota: 0 },
      { ...base, id: 'operations', kind: 'operations', name: '运营助手', monthlyTokens: 0 },
    ],
  }
  const save = vi.fn(async (id: string, update: AccountPolicy): Promise<ModelAccount> => {
    const account = report.accounts.find(row => row.id === id)!
    return { ...account, ...update, version: update.version + 1 }
  })
  const read = vi.fn(() => structuredClone(report))
  const communityApi = view.api
  view.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/admin/model-accounts') return read() as T
    if (path.startsWith('/api/admin/model-accounts/') && init?.method === 'POST') {
      return await save(decodeURIComponent(path.split('/').at(-1)!), JSON.parse(String(init.body))) as T
    }
    return communityApi<T>(path, init)
  }
  return { view, report, save, read }
}

test('账户圆环显示已结算的最高限额占比，零限额和不限额不会显示虚假百分比', async () => {
  const { view, report } = modelView()
  Object.assign(report.accounts[0], { monthlyBudgetMicros: 2000000, usedMicros: 500000, reservedMicros: 500000 })
  Object.assign(report.accounts[2], { monthlyBudgetMicros: 500000, usedMicros: 10000, usedTokens: 90 })
  render(<ModelAccounts view={view} />)
  const monthly = await screen.findByRole('meter', { name: '月用量占比 · 林顾问 · user:lin' })
  expect(monthly.textContent).toBe('25%')
  expect(monthly.getAttribute('aria-valuetext')).toBe('25%')
  expect(screen.getByRole('meter', { name: '月用量占比 · 公共助手 · community' }).textContent).toBe('90%')
  expect(screen.getAllByRole('meter')).toHaveLength(2)
  expect(screen.getByText('已达月限额')).toBeTruthy()
  await step('搜索账户名称、编号或类型', 'setValue', '林顾问')
  expect(screen.getAllByRole('meter')).toHaveLength(1)
})

test('金额预算按微美元提交，按网关单位一次补足差额，保留已有 Token 硬限额', async () => {
  const { view, report, save } = modelView()
  report.quotaPerUnit = 500000
  report.models[0].cost = { input: 1, output: 2 }
  Object.assign(report.accounts[0], { monthlyTokens: 2000, monthlyBudgetMicros: 2000000, usedMicros: 500000, remainingQuota: 750000 })
  render(<ModelAccounts view={view} />)
  await screen.findByText('林顾问')
  await step('配置账户 · 林顾问 · user:lin')
  controls('每月预算（美元）', '调整网关余额（美元）', '每月 Token 限额')
  await step('每月预算（美元）', 'setValue', '3.0000001')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '核对变更' }).disabled).toBe(true)
  await step('每月预算（美元）', 'setValue', '3.25')
  await step('B · b', 'setChecked', true)
  expect(screen.getByText(/移除未计价模型/)).toBeTruthy()
  await step('B · b', 'setChecked', false)
  await userEvent.setup().click(screen.getByRole('button', { name: /一次补足本月预算/ }))
  await step('核对变更')
  approve = true
  await step('确认应用配置')
  expect(save).toHaveBeenCalledWith('user:lin', { enabled: true, allowedModels: ['a'], monthlyBudgetMicros: 3250000,
    monthlyTokens: 2000, quotaDelta: 625000, version: 3, operationId: expect.any(String) })
})

test('管理员个人模型、启停、零月限额及负额度经二次核对并确认，双击只提交一次', async () => {
  const { view, save } = modelView()
  const user = userEvent.setup()
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '模型账户')
  await screen.findByText('个人 · 管理员 · user:lin')
  expect(screen.getAllByText('网关余额 · 待核对')).toHaveLength(3)
  expect(screen.getByText('网关余额 · 0 Quota')).toBeTruthy()
  controls('刷新账户', '搜索账户名称、编号或类型', '配置账户 · 安然 · user:an', '配置账户 · 公共助手 · community', '配置账户 · 运营助手 · operations')
  const trigger = screen.getByRole('button', { name: '配置账户 · 林顾问 · user:lin' })
  await user.click(trigger)
  controls('启用模型访问', 'A · a', 'B · b', '每月 Token 限额', '调整网关额度（Quota）', '核对变更')
  for (const name of ['启用模型访问', 'A · a', 'B · b']) {
    screen.getByRole('checkbox', { name }).focus()
    await user.keyboard(' ')
  }
  await step('每月 Token 限额', 'setValue', '-1')
  expect(screen.getByText('请输入非负整数。')).toBeTruthy()
  await step('每月 Token 限额', 'setValue', '0')
  await step('调整网关额度（Quota）', 'setValue', '2.5')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '核对变更' }).disabled).toBe(true)
  await step('调整网关额度（Quota）', 'setValue', '-20')
  await step('核对变更')
  expect(screen.getByText('已启用 → 已停用')).toBeTruthy()
  expect(screen.getByText('a → b')).toBeTruthy()
  await step('返回修改')
  expect(screen.getByDisplayValue('-20')).toBeTruthy()
  await step('核对变更')
  controls('确认应用配置')
  expect((await agent.act({ steps: [{ ref: '确认应用配置', action: 'press', args: [] }] })).ok).toBe(false)
  expect(save).not.toHaveBeenCalled()
  approve = true
  let complete!: (account: ModelAccount) => void
  save.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const saving = step('确认应用配置')
  await user.click(await screen.findByRole('button', { name: '提交中…' }))
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith('user:lin', {
    enabled: false, allowedModels: ['b'], version: 3, monthlyTokens: 0, quotaDelta: -20, operationId: expect.any(String),
  })
  complete({ id: 'user:lin', name: '林顾问', kind: 'user', enabled: false, allowedModels: ['b'],
    monthlyTokens: 0, usedTokens: 2, remainingQuota: null, version: 4 })
  await saving
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(document.activeElement).toBe(trigger))
})

test('空白模板拒绝普通成员，直连与模拟模式隐藏 Quota，过期版本无法确认', async () => {
  const { view, save, read, report } = modelView('direct')
  view.community = false
  setLocale('en')
  const { rerender } = render(<ModelAccounts view={{ ...view, user: env.getUser('an') }} />)
  expect(read).not.toHaveBeenCalled()
  rerender(<ModelAccounts view={view} />)
  await screen.findByText('Direct · 2027-01 · Monthly tokens used / limit')
  await step('Search by account, ID or type', 'setValue', 'community')
  expect(screen.queryByText('安然')).toBeNull()
  await step('Configure account · 公共助手 · community')
  expect(screen.queryByText(/quota|balance/i)).toBeNull()
  await step('Monthly token limit', 'setValue', '')
  await step('Review changes')
  expect(screen.getByText('100 → Unlimited')).toBeTruthy()
  report.accounts[2].version++
  report.mode = 'mock'
  rerender(<ModelAccounts view={{ ...view, revision: 1 }} />)
  await screen.findByText(/The models or account settings changed/)
  expect(screen.queryByRole('button', { name: 'Confirm changes' })).toBeNull()
  await step('Back to accounts')
  await step('Configure account · 公共助手 · community')
  expect(screen.queryByText(/quota|balance/i)).toBeNull()
  await step('Cancel')
  expect(save).not.toHaveBeenCalled()
})

test('网关回执未知时须人工重试同一操作，冲突后关闭旧提交入口', async () => {
  const { view, save } = modelView()
  save.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
  render(<ModelAccounts view={view} />)
  await screen.findByText('已达月限额')
  await step('配置账户 · 运营助手 · operations')
  await step('调整网关额度（Quota）', 'setValue', '+500')
  await step('核对变更')
  approve = true
  await step('确认应用配置')
  expect((await screen.findByRole('alert')).textContent).toContain('提交结果待核对')
  expect(save).toHaveBeenCalledTimes(1)
  await step('重试同一操作')
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0])
  expect(save.mock.calls[1][1].quotaDelta).toBe(500)
  expect(screen.queryByRole('button', { name: '重试同一操作' })).toBeNull()
  expect(view.toast).not.toHaveBeenCalled()
})

test('直连模式保存个人账户不限额且省略 Quota，撤权刷新清除账户列表及编辑框', async () => {
  const { view, save } = modelView('direct')
  const { rerender } = render(<ModelAccounts view={view} />)
  await screen.findByText('林顾问')
  await step('配置账户 · 林顾问 · user:lin')
  await step('每月 Token 限额', 'setValue', '')
  await step('核对变更')
  approve = true
  await step('确认应用配置')
  expect(save.mock.calls[0][1]).toStrictEqual({ operationId: expect.any(String), version: 3, enabled: true, allowedModels: ['a'], monthlyTokens: null })
  await step('配置账户 · 安然 · user:an')
  const revoked = async () => { throw Object.assign(new Error('仅管理员可访问。'), { status: 403 }) }
  rerender(<ModelAccounts view={{ ...view, api: revoked, revision: 1 }} />)
  await screen.findByText('仅管理员可访问。')
  expect(screen.queryByText('林顾问')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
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

test('转交加载及刷新失败可直接重试，切换语言保留草稿，顾问变化必须重新预览', async () => {
  const user = userEvent.setup()
  const view = props()
  let offline = true
  const api: Api = (path, init) => offline ? Promise.reject(new Error('暂时无法连接服务，请检查网络后重试')) : view.api(path, init)
  const inputs = { ...view, api, roomId: 'main', messages: [], onClose: vi.fn() }
  const { rerender } = render(<Handoff {...inputs} />)
  await screen.findByRole('alert')
  offline = false
  await user.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByLabelText('需求摘要')
  await step('需求摘要', 'setValue', '中文原文')
  offline = true
  setLocale('en')
  rerender(<Handoff {...inputs} revision={1} />)
  expect((await screen.findByRole('alert')).textContent).toContain('connection')
  expect(screen.getByLabelText<HTMLTextAreaElement>('Request summary').value).toBe('中文原文')
  offline = false
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await user.click(screen.getByRole('button', { name: 'Review request' }))
  expect(screen.getByText(/To 林顾问/)).toBeTruthy()
  await env.request('lin', '/admin/members/an', { advisorId: 'wu', version: 0, groupName: '雅集会员' })
  rerender(<Handoff {...inputs} revision={2} />)
  await screen.findByText(/recipient or content changed/)
  expect(screen.queryByRole('button', { name: 'Send to advisor' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Review request' }))
  expect(screen.getByText(/To 吴顾问/)).toBeTruthy()
  expect(env.sent.size).toBe(0)
  await user.click(screen.getByRole('button', { name: 'Send to advisor' }))
  await screen.findByText('Sent to 吴顾问')
  const [ticket] = (await (await env.request('an')).json()).tickets
  await env.request('wu', '/admin/requests/' + ticket.id + '/status', { status: '跟进中', version: ticket.version })
  await env.request('lin', '/admin/members/an', { advisorId: 'lin', version: 1, groupName: '雅集会员' })
  rerender(<Handoff {...inputs} revision={3} />)
  await screen.findByText('In progress')
  expect(screen.getByText('Sent to 吴顾问')).toBeTruthy()
  expect(screen.getByRole('status', { name: 'Request status' }).textContent).toContain('My requests')
  await step('Done')
  expect(inputs.onClose).toHaveBeenCalledTimes(1)
  expect([...env.sent.values()][0]).toMatchObject({ roomId: 'an-wu', draft: { text: '服务请求\n\n中文原文' } })
})

test('分别限制 8 条引用与 5 个附件，超过服务消息长度时无法确认', async () => {
  const messages: Message[] = Array.from({ length: 9 }, (_, index) => ({
    id: 'm' + index, conversationId: 'main', sender: { id: 'an', kind: 'human', name: '安然' },
    status: 'sent', seq: index + 1, createdAt: 1, mentions: [], version: 1,
    text: '消息' + index + (index > 6 ? '长'.repeat(1997) : ''),
    attachments: [{ ...attachment, id: 'f' + index, name: index + '.pdf' }],
  }))
  render(<Handoff {...props()} roomId="main" messages={messages} onClose={vi.fn()} />)
  await screen.findByLabelText('需求摘要')
  await step('需求摘要', 'setValue', '三人')
  const boxes = screen.getAllByRole('checkbox')
  for (const box of [...boxes.slice(0, 8), ...boxes.slice(9, 14)]) fireEvent.click(box)
  expect(boxes[8].hasAttribute('data-disabled')).toBe(true)
  expect(boxes[14].hasAttribute('data-disabled')).toBe(true)
  expect(screen.getByRole('alert').textContent).toContain('减少引用')
  const preview = screen.getByRole<HTMLButtonElement>('button', { name: '预览转交内容' })
  expect(preview.disabled).toBe(true)
  fireEvent.click(boxes[0])
  fireEvent.click(boxes[9])
  expect(boxes[8].hasAttribute('data-disabled')).toBe(false)
  expect(boxes[14].hasAttribute('data-disabled')).toBe(false)
  fireEvent.click(preview)
  expect(screen.getByText(/7 条引用 · 4 个附件/)).toBeTruthy()
  expect(env.sent.size).toBe(0)
})

test('从取消预约确认页返回保留调整人数，确认后才释放席位', async () => {
  const user = userEvent.setup()
  const view = props()
  await env.request('an', '/events/gallery/book', { seats: 1, version: 0 })
  render(<CommunityView {...view} section="services" />)
  await user.click(await screen.findByRole('button', { name: /已约 1 席/ }))
  await user.click(screen.getByRole('button', { name: '增加' }))
  await user.click(screen.getByRole('button', { name: '取消这场预约' }))
  await user.click(screen.getByRole('button', { name: '返回修改' }))
  expect(screen.getByLabelText<HTMLInputElement>(/预约人数/).value).toBe('2')
  expect(view.refresh).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '取消这场预约' }))
  await user.click(screen.getByRole('button', { name: '确认取消预约' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect((await (await env.request('an')).json()).events[0].seats).toBe(0)
})

test('英文报表保留活动名称，服务办结可取消且需真人确认才能清除草稿', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  const id = 'resolve-task-0001'
  await env.request('an', '/requests', { id, advisorId: 'lin', confirmed: true, summary: '三人看展', quotes: [], attachments: [] })
  await env.request('lin', '/admin/requests/' + id + '/status', { status: '跟进中', version: 1 })
  const draft = env.context('lin', 'ops').tools.find(tool => tool.name === 'community_draft')!
  await draft.execute({ id, version: 2, draft: '待审阅。' }, new AbortController().signal)
  setLocale('en')
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table', { name: 'Registrations and attendance by category' })
  expect(screen.getByText('Incomplete data')).toBeTruthy()
  expect(screen.getByText('Lowest attendance · 沙龙 60%')).toBeTruthy()
  await step('Admin panel', 'setValue', 'Requests')
  await user.click(screen.getByRole('button', { name: 'Resolve' }))
  expect(screen.getByText(/unsent draft/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect((await (await env.request('lin', '/admin')).json()).tickets[0].draft).toBe('待审阅。')
  await user.click(screen.getByRole('button', { name: 'Resolve' }))
  controls('Confirm resolution')
  expect((await agent.act({ steps: [{ ref: 'Confirm resolution', action: 'press', args: [] }] })).ok).toBe(false)
  expect(view.refresh).not.toHaveBeenCalled()
  approve = true
  await step('Confirm resolution')
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  const ticket = (await (await env.request('lin', '/admin')).json()).tickets[0]
  expect(ticket.status).toBe('已办结')
  expect(ticket.draft).toBeUndefined()
})

test('活动表单拦截空白和过期时间，助手配置拦截重复分组并支持在原表单切换语言', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  const { rerender } = render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '内容配置')
  await step('新增活动')
  await step('活动名称', 'setValue', '    ')
  fireEvent.input(screen.getByLabelText('开场时间（北京时间）'), { target: { value: '2020-01-01T12:00' } })
  expect(screen.getByText('请填写有效内容。')).toBeTruthy()
  expect(screen.getByText('请设置未来的活动时间。')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '取消' }))
  await step('管理面板', 'setValue', '助手配置')
  await screen.findByRole('button', { name: '编辑个人配置' })
  await step('编辑个人配置')
  await step('优先分组', 'setValue', '社群 A\n社群 A')
  setLocale('en')
  rerender(<CommunityView {...view} section="admin" />)
  expect(screen.getByLabelText<HTMLTextAreaElement>('Group priority').value).toBe('社群 A\n社群 A')
  await user.click(screen.getByRole('button', { name: 'Save assistant settings' }))
  expect(screen.getByText('Remove duplicate group names.')).toBeTruthy()
  expect(view.refresh).not.toHaveBeenCalled()
  await step('Group priority', 'setValue', '社群 A')
  await user.click(screen.getByRole('button', { name: 'Save assistant settings' }))
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
})

test('长正文可展开，扩大内部资料可见范围需重新核对最终受众', async () => {
  const view = props('lin')
  const user = userEvent.setup()
  const body = '会员资料'.repeat(200)
  await env.request('lin', '/admin/entries', { id: 'private-guide', title: '内部指引', kind: 'guide', audience: 'internal',
    groupName: '', body, version: 0 })
  render(<CommunityView {...view} section="admin" />)
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '内容配置')
  const trigger = screen.getByRole('button', { name: '展开全文 · 内部指引' })
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText(body)).toBeTruthy()
  await step('编辑 · 内部指引')
  await step('可见范围', 'setValue', '指定分组')
  await step('授权分组', 'setValue', '藏家')
  const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存内容' })
  expect(save.disabled).toBe(true)
  await user.click(screen.getByRole('checkbox', { name: /藏家/ }))
  expect(save.disabled).toBe(false)
  await step('可见范围', 'setValue', '社群公开')
  expect(save.disabled).toBe(true)
  expect(await (await env.request('an')).text()).not.toContain('内部指引')
  screen.getByRole('checkbox', { name: /所有社群成员/ }).focus()
  await user.keyboard(' ')
  await user.click(save)
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect(await (await env.request('an')).text()).toContain(body)
})

test('缺失签到不可留空提交，核实为零后才记入统计', async () => {
  const view = props('lin')
  const user = userEvent.setup()
  render(<CommunityView {...view} section="admin" />)
  await user.click(await screen.findByRole('button', { name: '核对签到 · 湖畔观鸟' }))
  const save = screen.getByRole('button', { name: '保存签到人数' })
  await user.click(save)
  expect(view.refresh).not.toHaveBeenCalled()
  await user.type(screen.getByLabelText('有效签到人数'), '0')
  await user.click(save)
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1))
  expect((await (await env.request('lin', '/admin')).json()).report.missingEvents).toBe(0)
})

test('扫码定位登录账号的活动，核销后刷新，转发和换号不继承资格', async () => {
  await env.request('an', '/events/gallery/book', { version: 0, seats: 3 })
  history.replaceState(null, '', '/?event=gallery')
  try {
    const { rerender } = render(<CommunityView {...props()} section="services" />)
    await screen.findByText('参与条件')
    expect(screen.getByText(/请向现场管理员出示/)).toBeTruthy()
    controls('刷新签到状态', '返回活动列表')
    await env.request('lin', '/admin/events/gallery/checkin', { userId: 'an', attendees: 2, confirmed: true })
    await step('刷新签到状态')
    await screen.findByText('已约 3 席，到场 2 人。')
    rerender(<CommunityView {...props('xia')} section="services" />)
    await screen.findByText(/此账号没有有效预约/)
    expect(screen.queryByText('已签到')).toBeNull()
    await step('返回活动列表')
    await screen.findByRole('tab', { name: '活动预约' })
    expect(location.search).toBe('')
    rerender(<CommunityView {...props()} section="services" />)
    const access = '进入现场 · 光的间隙 · 私人导览'
    await screen.findByRole('button', { name: access })
    await step(access)
    await screen.findByText('已签到')
  } finally {
    history.replaceState(null, '', '/')
  }
})

async function selectEvent(title: string) {
  await screen.findByRole('table')
  await step('管理面板', 'setValue', '活动现场')
  await screen.findByText('选择活动')
  controls('选择活动')
  const field = agent.snapshot().find(item => !item.offPage && item.label === '选择活动')
  const option = field?.items?.find(item => item.label.startsWith(title))
  expect.assert(option)
  await step('选择活动', 'setValue', option.label)
}

test('活动现场核对二维码、按账号查找和确认实际到场人数，代理需要人工批准', async () => {
  const user = userEvent.setup()
  const view = props('lin')
  await env.request('an', '/events/gallery/book', { version: 0, seats: 3 })
  const { rerender } = render(<CommunityView {...view} section="admin" />)
  await selectEvent('光的间隙 · 私人导览')
  const action = '核销签到 · 安然 · an'
  await screen.findByRole('button', { name: action })
  controls('活动二维码', '刷新名单', '查找报名会员', action)
  await step('活动二维码')
  const code = await screen.findByRole('dialog')
  expect(code.querySelector('svg.cm-event-qr path')).toBeTruthy()
  expect(new URL(screen.getByRole<HTMLAnchorElement>('link').href).search).toBe('?event=gallery')
  await user.keyboard('{Escape}')
  await step('刷新名单')
  await step('查找报名会员', 'setValue', 'an')
  await step(action)
  controls('实际到场人数（含本人）', '确认签到')
  await user.click(screen.getByRole('button', { name: '取消' }))
  await step(action)
  await user.click(screen.getByRole('button', { name: '增加' }))
  expect((await agent.act({ steps: [{ ref: '确认签到', action: 'press', args: [] }] })).ok).toBe(false)
  expect(view.refresh).not.toHaveBeenCalled()
  approve = true
  await step('确认签到')
  await waitFor(() => expect(view.refresh).toHaveBeenCalledOnce())
  rerender(<CommunityView {...view} section="admin" revision={1} />)
  await screen.findByText('已签到 2 人')
  expect(screen.queryByRole('button', { name: action })).toBeNull()
})

test('下载最新会后报告，编辑跟进草稿并人工确认，草稿只在本人工作台可见', async () => {
  const view = props('lin')
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const create = vi.fn((_blob: Blob | MediaSource) => 'blob:report')
  const revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  try {
    render(<CommunityView {...view} section="admin" />)
    await selectEvent('湖畔观鸟')
    await screen.findByRole('button', { name: '会后报告' })
    await step('会后报告')
    await screen.findByText(/签到人数 · 未记录/)
    controls('下载报告', '生成跟进草稿')
    await step('下载报告')
    await waitFor(() => expect(click).toHaveBeenCalledOnce())
    expect(click.mock.instances[0]).toMatchObject({ download: 'Vivian-archive-4.txt' })
    const file = create.mock.calls[0][0]
    expect.assert(file instanceof Blob)
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(file)
    })
    expect(content).toContain('签到人数 · 未记录')
    expect(content).toContain('数据不完整')
    expect(content).not.toContain('demo:guests')
    await step('生成跟进草稿')
    await screen.findByLabelText('跟进内容')
    controls('跟进内容', '确认保存计划')
    expect(screen.getByLabelText<HTMLTextAreaElement>('跟进内容').value).toContain('补齐到场记录')
    await step('跟进内容', 'setValue', '下周核实时间。')
    expect((await agent.act({ steps: [{ ref: '确认保存计划', action: 'press', args: [] }] })).ok).toBe(false)
    expect(view.refresh).not.toHaveBeenCalled()
    approve = true
    await step('确认保存计划')
    await waitFor(() => expect(view.refresh).toHaveBeenCalledOnce())
    await step('会后报告')
    await screen.findByText('下周核实时间。')
    expect(screen.queryByText('生成跟进草稿')).toBeNull()
    expect(env.sent.size).toBe(0)
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:report'), { timeout: 2000 })
  } finally {
    click.mockRestore()
    vi.unstubAllGlobals()
  }
})

test('预览后签到变更需重新核对，撤权后无法从旧预览生成计划', async () => {
  const view = props('lin')
  render(<CommunityView {...view} section="admin" />)
  await selectEvent('纸上花园')
  await screen.findByRole('button', { name: '会后报告' })
  await step('会后报告')
  await screen.findByText(/签到人数 · 9/)
  await env.request('wu', '/admin/events/archive-0/attendance', { checkedIn: 10, version: 1 })
  await step('生成跟进草稿')
  await screen.findByText(/签到人数 · 10/)
  expect(screen.queryByLabelText('跟进内容')).toBeNull()
  env.getUser('lin').role = 'user'
  await step('生成跟进草稿')
  await screen.findByRole('alert')
  expect(screen.queryByText(/签到人数 · 10/)).toBeNull()
  expect(screen.queryByLabelText('跟进内容')).toBeNull()
})
