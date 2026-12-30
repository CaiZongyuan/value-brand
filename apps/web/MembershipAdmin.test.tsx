// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { HttpError } from '../../packages/client-runtime'
import type { ViewProps } from '../../packages/contracts'
import { membershipAdminPath, type Member, type MembershipAdmin as Report } from '../../packages/contracts/membership'
import { setLocale } from '../../packages/ui/i18n'
import { MembershipAdmin } from './MembershipAdmin'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
Element.prototype.getClientRects = () => [] as unknown as DOMRectList
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display:block !important }' }))

let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  approved = false
})

const admin = { id: 'admin', name: '管理员', email: 'admin@test.example', role: 'admin' } as const
const alice: Member = {
  user: { id: 'a/b', name: '艾琳', email: 'alice@test.example', role: 'user' },
  version: 3, level: 'free', expiresAt: null, managed: true,
  pending: { id: 'request-2', level: 'pro', requestedAt: Date.now() },
}
const bob: Member = {
  user: { id: 'b', name: '柏松', email: 'bob@test.example', role: 'user' },
  version: 7, level: 'vip', managed: true, expiresAt: Date.now() + 86400000, pending: null,
}
const path = membershipAdminPath
const uuid = expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)

function pendingReport() {
  let resolve!: (report: Report) => void
  const promise = new Promise<Report>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const report: Report = {
    mode: 'direct', members: [bob, alice, { ...alice, user: admin }],
    models: [
      { id: 'a', label: 'Alpha', contextWindow: 4000, levels: [], priced: true },
      { id: 'b', label: 'Beta', contextWindow: 8000, levels: [], priced: false },
    ],
    policy: {
      version: 4, enabled: false,
      plans: [
        { level: 'free', allowedModels: ['a'], dailyTokens: 100000, dailyBudgetMicros: null, priceMicros: 0 },
        { level: 'vip', allowedModels: ['a', 'b'], dailyTokens: 500000, dailyBudgetMicros: null, priceMicros: null },
        { level: 'pro', allowedModels: ['a'], dailyTokens: null, dailyBudgetMicros: 1000000, priceMicros: 10000000 },
      ],
    },
  }
  const api = vi.fn().mockResolvedValue(report)
  const view: ViewProps = {
    api, user: admin, revision: 0, community: false, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
    profile: { assistant: '', nickname: '', tone: '', instructions: '', autoMemory: false },
  }
  return { api, view, report, user: userEvent.setup() }
}

function controls(...names: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(names))
  return entries
}

async function step(ref: string, action = 'press', ...args: (string | boolean)[]) {
  const result = await agent.act({ steps: [{ ref, action, args }] })
  expect(result.ok, result.error?.message).toBe(true)
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

test('会员搜索和待审批筛选排除管理员，升级按申请等级提交，重试沿用同一操作', async () => {
  const { view, report, user, api } = setup()
  render(<MembershipAdmin view={view} />)
  await screen.findByText(alice.user.email)
  expect(api.mock.calls[0]).toEqual([path])
  expect(screen.queryByText(admin.email)).toBeNull()
  controls('会员管理', '搜索姓名、邮箱或 ID', '待审批 1', '调整 柏松 · bob@test.example', '刷新会员信息',
    '通过 艾琳 · alice@test.example', '拒绝 艾琳 · alice@test.example')
  await step('搜索姓名、邮箱或 ID', 'setValue', ' BOB@')
  expect(screen.queryByText(alice.user.email)).toBeNull()
  await step('搜索姓名、邮箱或 ID', 'setValue', '')
  screen.getByRole('checkbox', { name: '待审批 1' }).focus()
  await user.keyboard(' ')
  expect(screen.queryByText(bob.user.email)).toBeNull()
  const trigger = button('通过 艾琳 · alice@test.example')
  await user.click(trigger)
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).getByLabelText('批准天数')).toHaveProperty('value', '30')
  await step('批准天数', 'setValue', '3651')
  expect(button('确认提交').disabled).toBe(true)
  await step('批准天数', 'setValue', '365')
  expect(dialog.textContent).toContain('365 天')
  await user.click(button('取消'))
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  await step('通过 艾琳 · alice@test.example')
  await screen.findByRole('alertdialog')
  const denied = await agent.act({ steps: [{ ref: '通过升级申请？', action: 'press', args: ['确认提交'] }] })
  expect(denied.ok).toBe(false)
  expect(denied.error?.message).toContain('alice@test.example · 免费 · 开通 Pro · 30 天')
  expect(api).toHaveBeenCalledTimes(1)
  api.mockRejectedValueOnce(new HttpError('网络中断', 0)).mockResolvedValueOnce({ ...report, members: [bob] })
  approved = true
  await step('通过升级申请？', 'press', '确认提交')
  await screen.findByText('网络中断')
  await step('通过升级申请？', 'press', '重试同一操作')
  await screen.findByText('暂无待审批的升级申请')
  expect(api.mock.calls[1][0]).toBe(path + '/members/a%2Fb')
  expect(api.mock.calls[1][1].method).toBe('POST')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ operationId: uuid, version: 3,
    action: 'approve', level: 'pro', days: 30, requestId: 'request-2' })
  expect(api.mock.calls[2]).toEqual(api.mock.calls[1])
})

test('New API 会员开通需要网关价格，Token 模式也排除未定价模型', async () => {
  const { view, api, report } = setup()
  api.mockResolvedValueOnce({ ...report, mode: 'new-api' })
  render(<MembershipAdmin view={view} />)
  await screen.findByText(bob.user.name)
  await step('会员管理', 'setValue', '套餐设置')
  expect(screen.getByRole('checkbox', { name: '免费 · Beta · b' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('checkbox', { name: 'VIP · Beta · b' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('checkbox', { name: 'VIP · Alpha · a' })).toHaveProperty('disabled', false)
})

test('套餐单位、价格和模型一并校验，金额精确到微美元，覆盖既有账号需确认', async () => {
  const { view, api, user, report } = setup()
  render(<MembershipAdmin view={view} />)
  await screen.findByText(bob.user.name)
  await step('会员管理', 'setValue', '套餐设置')
  controls('免费 额度单位', 'VIP 额度单位', 'Pro 额度单位', '免费 每日额度', 'VIP 每日额度', 'Pro 每日额度',
    'VIP 30 天价格 (USD)', 'Pro 30 天价格 (USD)', '应用全部套餐', '同步覆盖所有既有普通会员',
    '免费 · Alpha · a', 'VIP · Alpha · a', 'Pro · Alpha · a', '免费 · Beta · b', 'VIP · Beta · b', 'Pro · Beta · b')
  const coverage = screen.getByRole('checkbox', { name: '同步覆盖所有既有普通会员' })
  expect(coverage.getAttribute('aria-checked')).toBe('false')
  for (const element of screen.getAllByRole('checkbox')) {
    if (element.hasAttribute('disabled')) continue
    const initial = element.getAttribute('aria-checked')
    element.focus()
    await user.keyboard(' ')
    expect(element.getAttribute('aria-checked')).not.toBe(initial)
    await user.keyboard(' ')
  }
  await step('免费 每日额度', 'setValue', '')
  expect(button('应用全部套餐').disabled).toBe(true)
  await step('免费 每日额度', 'setValue', '0')
  await step('免费 · Alpha · a', 'setChecked', false)
  expect(button('应用全部套餐').disabled).toBe(true)
  await step('免费 · Beta · b', 'setChecked', true)
  await step('VIP 额度单位', 'setValue', 'USD')
  expect(screen.getByRole('checkbox', { name: 'VIP · Beta · b' })).toHaveProperty('disabled', true)
  await step('VIP 每日额度', 'setValue', '1.0000001')
  expect(button('应用全部套餐').disabled).toBe(true)
  await step('VIP 每日额度', 'setValue', '1.000001')
  await step('VIP 30 天价格 (USD)', 'setValue', '-3')
  expect(button('应用全部套餐').disabled).toBe(true)
  await step('VIP 30 天价格 (USD)', 'setValue', '9.99')
  await step('Pro 30 天价格 (USD)', 'setValue', '')
  await step('同步覆盖所有既有普通会员', 'setChecked', true)
  await step('应用全部套餐')
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog.textContent).toContain('覆盖所有普通会员')
  expect(api).toHaveBeenCalledTimes(1)
  const confirm = { ref: '确认应用三档套餐？', action: 'press', args: ['确认提交'] }
  expect((await agent.act({ steps: [confirm] })).ok).toBe(false)
  expect(api).toHaveBeenCalledTimes(1)
  approved = true
  api.mockRejectedValueOnce(new HttpError('连接中断', 503))
  await step(confirm.ref, 'press', '确认提交')
  await screen.findByText('连接中断')
  await step(confirm.ref, 'press', '重试同一操作')
  expect(api.mock.calls[2]).toEqual(api.mock.calls[1])
  expect(api.mock.calls[1][0]).toBe(path + '/policy')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ operationId: uuid, version: 4, enabled: true, plans: [
    { level: 'free', dailyTokens: 0, dailyBudgetMicros: null, priceMicros: 0, allowedModels: ['b'] },
    { level: 'vip', dailyTokens: null, dailyBudgetMicros: 1000001, priceMicros: 9990000, allowedModels: ['a'] },
    { ...report.policy.plans[2], priceMicros: null },
  ] })
})

test('调整等级或重新计算有效期，同级可续期，降级清零天数，每次都按最新版本提交', async () => {
  const { api, report, view, user } = setup()
  render(<MembershipAdmin view={view} />)
  await screen.findByText(bob.user.name)
  await step('调整 柏松 · bob@test.example', 'setOpen', true)
  const entries = controls('有效天数', '会员等级', '续期', '从现在起设置')
  const choices = entries.find(entry => entry.label === '会员等级')?.items
  expect(choices?.map(item => item.label)).toEqual(['免费', 'VIP', 'Pro'])
  for (const days of ['', '0', '3651', '1.5']) {
    await step('有效天数', 'setValue', days)
    expect(button('续期').disabled).toBe(true)
    expect(button('从现在起设置').disabled).toBe(true)
  }
  await step('有效天数', 'setValue', '3650')
  await user.click(button('续期'))
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog.textContent).toContain('从原到期时间续期')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(button('续期')))
  expect(api).toHaveBeenCalledTimes(1)
  const pending = pendingReport()
  api.mockReturnValueOnce(pending.promise)
  await step('续期')
  await user.dblClick(button('确认提交'))
  await user.keyboard('{Escape}')
  expect(screen.getByRole('alertdialog')).toBeTruthy()
  expect(api).toHaveBeenCalledTimes(2)
  expect(api.mock.calls[1][0]).toBe(path + '/members/b')
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ version: 7, level: 'vip', days: 3650, action: 'extend', operationId: uuid })
  await act(async () => pending.resolve({ ...report, members: [{ ...bob, version: 8 }] }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  api.mockResolvedValueOnce({ ...report, members: [{ ...bob, level: 'pro', version: 9 }] })
  approved = true
  await step('会员等级', 'setValue', choices!.find(item => item.value === 'pro')!.label)
  expect(screen.queryByRole('button', { name: '续期' })).toBeNull()
  await step('有效天数', 'setValue', '1')
  await step('从现在起设置')
  await step('确认调整会员？', 'press', '确认提交')
  expect(JSON.parse(api.mock.calls[2][1].body)).toEqual({ version: 8, level: 'pro', days: 1, action: 'set', operationId: uuid })
  await step('会员等级', 'setValue', '免费')
  expect(screen.queryByLabelText('有效天数')).toBeNull()
  await step('降为免费')
  await step('确认调整会员？', 'press', '确认提交')
  expect(JSON.parse(api.mock.calls[3][1].body)).toEqual({ version: 9, level: 'free', days: 0, action: 'set', operationId: uuid })
  expect(new Set(api.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body).operationId)).size).toBe(3)
})

test('拒绝操作携带申请编号，冲突后先刷新并核对最新状态', async () => {
  const { api, report, view, user } = setup()
  render(<MembershipAdmin view={view} />)
  await screen.findByText(alice.user.name)
  api.mockRejectedValueOnce(new HttpError('版本冲突', 409)).mockResolvedValueOnce({
    ...report, members: [{ ...alice, version: 4, pending: null, managed: false }],
  })
  await step('拒绝 艾琳 · alice@test.example')
  expect(screen.queryByLabelText('有效天数')).toBeNull()
  await user.click(button('确认提交'))
  await screen.findByText('数据已变更，请刷新后重新核对。')
  expect(screen.queryByRole('button', { name: '确认提交' })).toBeNull()
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ operationId: uuid, version: 3, level: 'pro',
    days: 0, action: 'decline', requestId: 'request-2' })
  await user.click(button('刷新并核对'))
  await screen.findByText('沿用原配置')
  expect(api.mock.calls[2]).toEqual([path])
  expect(screen.queryByText('拒绝')).toBeNull()
  await step('调整 艾琳 · alice@test.example', 'setOpen', true)
  await step('应用免费套餐')
  await user.click(button('确认提交'))
  expect(JSON.parse(api.mock.calls[3][1].body)).toEqual({ operationId: uuid, version: 4, action: 'set', level: 'free', days: 0 })
})

test('保留语言切换前的套餐草稿，模型目录为空时禁止应用，刷新后可搜索配置', async () => {
  const { view, api, report } = setup()
  api.mockResolvedValueOnce({ ...report, models: [] })
  render(<MembershipAdmin view={view} />)
  await screen.findByText(bob.user.name)
  await step('会员管理', 'setValue', '套餐设置')
  expect(button('应用全部套餐').disabled).toBe(true)
  await step('Pro 每日额度', 'setValue', '0.000001')
  act(() => setLocale('en'))
  expect(screen.getByRole('textbox', { name: 'Pro Daily limit' })).toHaveProperty('value', '0.000001')
  expect(screen.getByText(/Configure models in Model accounts/)).toBeTruthy()
  api.mockResolvedValueOnce({ ...report, models: [...report.models, ...Array.from({ length: 5 }, (_, index) => ({
    ...report.models[0], id: 'other-' + index, label: 'Other ' + index,
  }))] })
  await step('Refresh memberships')
  await screen.findByLabelText('Filter models')
  await step('Filter models', 'setValue', 'other-3')
  expect(screen.getByRole('checkbox', { name: 'Pro · Other 3 · other-3' })).toBeTruthy()
  expect(screen.queryByText('Alpha')).toBeNull()
  expect(button('Apply all plans').disabled).toBe(false)
  await step('Apply all plans')
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog.textContent).toContain('0.000001')
  expect(dialog.textContent).toContain('only to new members')
})

test('权限和会话变化立即清理会员资料，忽略上个会话迟到的响应', async () => {
  const { view, api, report, user } = setup()
  const { rerender } = render(<MembershipAdmin view={{ ...view, user: alice.user }} />)
  expect(api).not.toHaveBeenCalled()
  const pending = pendingReport()
  api.mockReturnValueOnce(pending.promise)
  rerender(<MembershipAdmin view={view} />)
  const next = vi.fn().mockRejectedValueOnce(new HttpError('暂时不可用', 503))
    .mockResolvedValueOnce({ ...report, members: [bob] }).mockRejectedValueOnce(new HttpError('权限已撤销', 403))
  rerender(<MembershipAdmin view={{ ...view, api: next }} />)
  await screen.findByText('暂时不可用')
  await user.click(button('重新加载'))
  await screen.findByText(bob.user.email)
  await act(async () => pending.resolve(report))
  expect(screen.queryByText(alice.user.email)).toBeNull()
  await step('调整 柏松 · bob@test.example', 'setOpen', true)
  await step('续期')
  await user.click(button('确认提交'))
  await screen.findByText('权限已撤销')
  expect(screen.queryByText(bob.user.email)).toBeNull()
  expect(screen.queryByRole('alertdialog')).toBeNull()
})
