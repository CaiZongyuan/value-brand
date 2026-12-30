// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { AccountReport } from '../../../packages/contracts/agent.ts'
import type { ViewProps } from '../../../packages/contracts/index.ts'
import type { NewApiStatus } from '../../../packages/contracts/new-api.ts'
import { setLocale } from '../../../packages/ui/i18n'
import { ModelAccounts } from '../ModelAccounts.tsx'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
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

const path = '/api/admin/new-api'
const token = 'fake-upstream-token'
const edit = '编辑渠道 · Primary · 8'
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  approved = false
})

function setup() {
  const status: NewApiStatus = {
    consoleUrl: 'https://console.example.test/manage', canManage: true, autoSync: true, intervalSeconds: 300,
    lastSyncAt: Date.UTC(2026, 11, 28), error: null, models: ['alpha', 'beta', 'gamma', 'delta'], defaultModel: 'alpha',
    channels: [{ id: 8, revision: 'v1', name: 'Primary', provider: 'openai', baseUrl: 'https://upstream.test',
      enabled: true, editable: true, models: ['alpha', 'beta'] }],
  }
  const report: AccountReport = { mode: 'new-api', period: '2027-01', accounts: [], models: [] }
  const accounts = vi.fn(() => structuredClone(report))
  const read = vi.fn(async () => structuredClone(status))
  const post = vi.fn(async (url: string, body: object) => {
    if (url === path + '/settings') Object.assign(status, body)
    return structuredClone(status)
  })
  const view: ViewProps = {
    api: async <T,>(url: string, init?: RequestInit) => {
      if (url === '/api/admin/model-accounts') return accounts() as T
      if (url === path && !init?.method) return await read() as T
      if (init?.method === 'POST') return await post(url, JSON.parse(String(init.body))) as T
      throw new Error('Unexpected request ' + url)
    },
    user: { id: 'lin', role: 'admin', name: 'Lin', email: 'lin@example.test' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    community: false, revision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  return { view, report, status, accounts, read, post }
}

function Page({ view }: { view: ViewProps }) {
  const [revision, setRevision] = useState(0)
  return <ModelAccounts view={{ ...view, revision: view.revision + revision, refresh() {
    view.refresh()
    setRevision(value => value + 1)
  } }} />
}

function delayedStatus() {
  let resolve!: (status: NewApiStatus) => void
  let reject!: (error: Error) => void
  const promise = new Promise<NewApiStatus>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function controls(...labels: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['closed', 'more'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(labels))
  return entries
}

async function step(ref: string, action = 'press', ...args: (string | boolean)[]) {
  const result = await agent.act({ steps: [{ ref, action, args }] })
  expect(result.ok, result.error?.message).toBe(true)
}

async function refused(ref: string) {
  const result = await agent.act({ steps: [{ ref, action: 'press' }] })
  expect(result.ok).toBe(false)
}

test('空白模板可查看目录、修改默认模型和同步偏好，保存与立即同步都需要确认并刷新账户', async () => {
  const { view, status, post, accounts } = setup()
  const user = userEvent.setup()
  render(<Page view={view} />)
  const link = await screen.findByRole('link', { name: '打开控制台' })
  expect(link.getAttribute('href')).toBe(status.consoleUrl)
  expect(link.getAttribute('rel')).toContain('noreferrer')
  const entries = controls('打开控制台', '默认模型', '自动同步', '立即同步', '可用模型', '新增渠道', edit)
  expect(screen.getByText(/上次同步/)).toBeTruthy()
  expect(screen.getByText('每 5 分钟')).toBeTruthy()
  await step('可用模型', 'setOpen', true)
  expect(screen.getByText('alpha、beta、gamma、delta')).toBeTruthy()
  const models = entries.find(entry => entry.label === '默认模型')!.items!
  await step('默认模型', 'setValue', models[1].label)
  screen.getByRole('switch', { name: '自动同步' }).focus()
  await user.keyboard(' ')
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
  controls('撤销修改', '确认设置')
  await step('撤销修改')
  await step('自动同步', 'setChecked', false)
  await step('默认模型', 'setValue', models[1].label)
  await refused('确认设置')
  await refused('立即同步')
  expect(post).not.toHaveBeenCalled()
  approved = true
  await step('确认设置')
  expect(post).toHaveBeenCalledWith(path + '/settings', { defaultModel: 'beta', autoSync: false })
  await waitFor(() => expect(accounts).toHaveBeenCalledTimes(2))
  await step('立即同步')
  expect(post).toHaveBeenLastCalledWith(path + '/sync', {})
  await waitFor(() => expect(accounts).toHaveBeenCalledTimes(3))
})

test('新建 Anthropic 渠道，校验必填项、HTTPS 地址和模型，核对时密钥保密，保存后能单独重试同步', async () => {
  const { view, post, status } = setup()
  view.community = true
  render(<ModelAccounts view={view} />)
  await screen.findByText('新增渠道')
  await step('新增渠道', 'setOpen', true)
  const entries = controls('渠道名称', '渠道协议', '上游地址', '上游密钥', '模型列表', '启用渠道', '取消', '核对渠道')
  const review = screen.getByRole<HTMLButtonElement>('button', { name: '核对渠道' })
  const key = screen.getByLabelText<HTMLInputElement>('上游密钥')
  expect(key.type).toBe('password')
  expect(key.hasAttribute('data-agent-secret')).toBe(true)
  expect(key.autocomplete).toBe('off')
  expect(review.disabled).toBe(true)
  const protocols = entries.find(entry => entry.label === '渠道协议')!.items!
  await step('渠道协议', 'setValue', protocols[1].label)
  await step('上游地址', 'setValue', 'http://wrong.test')
  expect(screen.getByText(/请使用 HTTPS/)).toBeTruthy()
  await step('上游地址', 'setValue', 'https://provider.test')
  await step('上游密钥', 'setValue', token)
  await step('模型列表', 'setValue', 'first，second\nfirst')
  expect(review.disabled).toBe(true)
  await step('渠道名称', 'setValue', ' Assistant ')
  await step('模型列表', 'setValue', ' , ')
  expect(review.disabled).toBe(true)
  await step('模型列表', 'setValue', 'first，second\nfirst')
  await step('启用渠道', 'setChecked', false)
  await step('核对渠道')
  controls('返回修改', '确认保存渠道')
  expect(screen.getByRole('dialog').textContent).toContain('Assistant · Anthropic · 停用')
  expect(screen.getByRole('dialog').outerHTML).not.toContain(token)
  expect(JSON.stringify(agent.snapshot())).not.toContain(token)
  await step('返回修改')
  await step('核对渠道')
  await refused('确认保存渠道')
  expect(post).not.toHaveBeenCalled()
  approved = true
  status.error = '网关连接失败。'
  await step('确认保存渠道')
  expect(post).toHaveBeenCalledWith(path + '/channels', { operationId: expect.any(String), name: 'Assistant',
    provider: 'anthropic', baseUrl: 'https://provider.test', enabled: false, models: ['first', 'second'], apiKey: token })
  expect(await screen.findByText('渠道已保存，请重试同步。网关连接失败。')).toBeTruthy()
  expect(screen.queryByLabelText('上游密钥')).toBeNull()
  expect(screen.getByText('alpha、beta')).toBeTruthy()
  status.error = null
  await step('立即同步')
  expect(post).toHaveBeenLastCalledWith(path + '/sync', {})
  expect(screen.queryByRole('alert')).toBeNull()
})

test('编辑渠道可停用和保留原密钥，地址或协议变化必须重新录入，关闭后清空', async () => {
  const { view, post, status } = setup()
  const user = userEvent.setup()
  render(<ModelAccounts view={view} />)
  const trigger = await screen.findByRole('button', { name: edit })
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const key = screen.getByLabelText<HTMLInputElement>('上游密钥')
  expect(key.required).toBe(false)
  expect(key.value).toBe('')
  await step('上游密钥', 'setValue', token)
  await step('上游地址', 'setValue', 'https://new.test')
  expect(key.value).toBe('')
  expect(key.required).toBe(true)
  const review = screen.getByRole<HTMLButtonElement>('button', { name: '核对渠道' })
  expect(review.disabled).toBe(true)
  await step('上游密钥', 'setValue', token)
  await step('渠道协议', 'setValue', 'Anthropic')
  expect(key.value).toBe('')
  await step('上游地址', 'setValue', status.channels[0].baseUrl)
  expect(key.required).toBe(true)
  expect(review.disabled).toBe(true)
  await step('上游密钥', 'setValue', token)
  await step('取消')
  expect(key.isConnected).toBe(false)
  await step(edit, 'setOpen', true)
  expect(screen.getByLabelText<HTMLInputElement>('上游密钥').value).toBe('')
  screen.getByRole('checkbox', { name: '启用渠道' }).focus()
  await user.keyboard(' ')
  const submit = screen.getByRole('button', { name: '核对渠道' })
  await user.click(submit)
  expect(screen.getByText('保留原密钥')).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(submit))
  await user.click(submit)
  status.channels[0].enabled = false
  await user.click(screen.getByRole('button', { name: '确认保存渠道' }))
  expect(await screen.findByText('已停用')).toBeTruthy()
  expect(post.mock.calls[0]).toStrictEqual([path + '/channels', {
    id: 8, revision: 'v1', operationId: expect.any(String), name: 'Primary', provider: 'openai',
    baseUrl: 'https://upstream.test', models: ['alpha', 'beta'], enabled: false,
  }])
})

test('读取已保存渠道的上游模型，追加选择并保持其他 ID，变更地址后清除读取结果', async () => {
  const { view, post } = setup()
  render(<Page view={view} />)
  await screen.findByRole('button', { name: edit })
  await step(edit, 'setOpen', true)
  controls('读取上游模型')
  await refused('读取上游模型')
  expect(post).not.toHaveBeenCalled()
  approved = true
  await step('读取上游模型')
  expect(post).toHaveBeenCalledWith(path + '/upstream-models', { id: 8, revision: 'v1' })
  await step('gamma', 'setChecked', true)
  expect(screen.getByLabelText<HTMLTextAreaElement>('模型列表').value).toBe('alpha, beta, gamma')
  await step('上游地址', 'setValue', 'https://another.example.org')
  expect(screen.queryByRole('checkbox', { name: 'gamma' })).toBeNull()
  expect(screen.queryByRole('button', { name: '读取上游模型' })).toBeNull()
  await step('上游密钥', 'setValue', token)
  await step('读取上游模型')
  expect(post).toHaveBeenLastCalledWith(path + '/upstream-models', {
    baseUrl: 'https://another.example.org', provider: 'openai', apiKey: token,
  })
  expect(JSON.stringify(agent.snapshot())).not.toContain(token)
})

test('为已同步模型设置按次定价，要求明确确认', async () => {
  const { view, status, post } = setup()
  const api = view.api
  status.canPrice = true
  view.api = async <T,>(url: string, init?: RequestInit) => url.startsWith(path + '/price?')
    ? { priceUsd: null } as T : api<T>(url, init)
  render(<Page view={view} />)
  await screen.findByRole('button', { name: '按次定价' })
  await step('按次定价', 'setOpen', true)
  await screen.findByLabelText('单次价格（美元）')
  controls('计价模型', '单次价格（美元）')
  await step('单次价格（美元）', 'setValue', '0.007')
  await refused('保存单价')
  approved = true
  await step('保存单价')
  expect(post).toHaveBeenCalledExactlyOnceWith(path + '/price', { model: 'alpha', priceUsd: 0.007, previous: null })
})

test('密钥轮换回执丢失时复用同一操作，防止连点，冲突后重读渠道', async () => {
  const { view, post, status, read } = setup()
  const user = userEvent.setup()
  const pending = delayedStatus()
  post.mockImplementationOnce(() => pending.promise)
    .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
  render(<ModelAccounts view={view} />)
  await screen.findByRole('button', { name: edit })
  await step(edit, 'setOpen', true)
  await step('上游密钥', 'setValue', token)
  await step('核对渠道')
  approved = true
  const saving = step('确认保存渠道')
  await user.click(await screen.findByRole('button', { name: '保存中…' }))
  expect(post).toHaveBeenCalledTimes(1)
  pending.reject(new Error(token))
  await saving
  expect((await screen.findByRole('alert')).textContent).toContain('提交结果待核对')
  expect(document.body.textContent).not.toContain(token)
  expect(JSON.stringify(agent.snapshot())).not.toContain(token)
  status.channels[0].name = 'New channel'
  await step('重试同一操作')
  expect(post.mock.calls[1]).toEqual(post.mock.calls[0])
  expect(post.mock.calls[0][1]).toMatchObject({ apiKey: token, revision: 'v1' })
  await screen.findByText('New channel')
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByLabelText('上游密钥')).toBeNull()
  expect(view.toast).not.toHaveBeenCalled()
})

test('跨端更新时忽略旧回执、关闭版本过期的表单，撤销渠道权限后保留同步入口', async () => {
  const { view, read, status, accounts } = setup()
  const { rerender } = render(<ModelAccounts view={view} />)
  await screen.findByRole('button', { name: edit })
  await step(edit, 'setOpen', true)
  await step('上游密钥', 'setValue', token)
  await step('核对渠道')
  const stale = delayedStatus()
  const original = structuredClone(status)
  read.mockImplementationOnce(() => stale.promise)
  rerender(<ModelAccounts view={{ ...view, revision: 1 }} />)
  status.channels[0].revision = 'v2'
  status.defaultModel = 'delta'
  rerender(<ModelAccounts view={{ ...view, revision: 2 }} />)
  await screen.findByText(/渠道或权限已变化/)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByLabelText('上游密钥')).toBeNull()
  await act(async () => stale.resolve(original))
  expect(controls('默认模型').find(entry => entry.label === '默认模型')?.value).toBe('delta')
  expect(accounts).toHaveBeenCalledTimes(3)
  await step('新增渠道', 'setOpen', true)
  await step('上游密钥', 'setValue', token)
  status.canManage = false
  rerender(<ModelAccounts view={{ ...view, revision: 3 }} />)
  await screen.findByText('只读')
  expect(screen.queryByRole('button', { name: edit })).toBeNull()
  expect(screen.queryByLabelText('上游密钥')).toBeNull()
  controls('自动同步', '立即同步')
  read.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
  rerender(<ModelAccounts view={{ ...view, revision: 4 }} />)
  await waitFor(() => expect(screen.queryByRole('region', { name: 'New API' })).toBeNull())
})

test('换账号后清空输入和确认，忽略上个管理员的迟到结果', async () => {
  const { view, status, post } = setup()
  const { rerender } = render(<ModelAccounts view={view} />)
  await screen.findByRole('button', { name: edit })
  await step(edit, 'setOpen', true)
  await step('上游密钥', 'setValue', token)
  await step('核对渠道')
  const pending = delayedStatus()
  post.mockImplementationOnce(() => pending.promise)
  fireEvent.click(screen.getByRole('button', { name: '确认保存渠道' }))
  expect(post).toHaveBeenCalledTimes(1)
  const next = setup()
  next.view.user.id = 'other'
  next.status.channels = []
  rerender(<ModelAccounts view={next.view} />)
  await screen.findByText('暂无渠道')
  expect(screen.queryByLabelText('上游密钥')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => pending.resolve(status))
  expect(screen.queryByText('Primary')).toBeNull()
  expect(view.refresh).not.toHaveBeenCalled()
  expect(view.toast).not.toHaveBeenCalled()
  await step('新增渠道', 'setOpen', true)
  expect(screen.getByLabelText<HTMLInputElement>('上游密钥').value).toBe('')
})

test('普通用户、直连、模拟和旧版服务端不会显示网关设置', async () => {
  const { view, report, accounts, read } = setup()
  const { rerender } = render(<ModelAccounts view={{ ...view, user: { ...view.user, role: 'user' } }} />)
  expect(accounts).not.toHaveBeenCalled()
  report.mode = 'mock'
  rerender(<ModelAccounts view={view} />)
  await screen.findByText(/模拟 · /)
  report.mode = 'direct'
  rerender(<ModelAccounts view={{ ...view, revision: 1 }} />)
  await screen.findByText(/直连 · /)
  expect(read).not.toHaveBeenCalled()
  report.mode = 'new-api'
  read.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }))
  rerender(<ModelAccounts view={{ ...view, revision: 2 }} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  expect(screen.queryByText('立即同步')).toBeNull()
  expect(screen.queryByText('重新读取')).toBeNull()
  expect(screen.getByText('刷新账户')).toBeTruthy()
})

test('英文界面可重试断线，空目录保留自动同步，隐藏不安全控制台链接和不可编辑渠道的操作', async () => {
  const { view, status, read, post } = setup()
  setLocale('en')
  status.models = []
  status.defaultModel = null
  status.lastSyncAt = null
  status.consoleUrl = 'https://user:password@console.test'
  status.channels[0].provider = 'other'
  status.channels.push({ ...status.channels[0], id: 9, name: 'Secondary', provider: 'openai', editable: false })
  read.mockRejectedValueOnce(new Error(token))
  post.mockRejectedValueOnce(new Error(token))
  render(<ModelAccounts view={view} />)
  await screen.findByText('Reload settings')
  await step('Reload settings')
  expect(await screen.findByText('No available models')).toBeTruthy()
  expect(screen.getByText('Never synced')).toBeTruthy()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button', { name: /Edit channel/ })).toBeNull()
  controls('Auto-sync', 'Add channel', 'Sync now')
  await step('Auto-sync', 'setChecked', false)
  approved = true
  await step('Apply settings')
  expect(screen.getByRole('alert').textContent).toContain('Settings could not be saved')
  expect(document.body.textContent).not.toContain(token)
  await step('Apply settings')
  expect(post).toHaveBeenLastCalledWith(path + '/settings', { autoSync: false })
  expect(screen.queryByRole('alert')).toBeNull()
})
