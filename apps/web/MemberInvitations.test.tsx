// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../../packages/ui/i18n'
import { Login } from './Login'
import { MemberInvitations } from './MemberInvitations'

HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display:block !important }' }))

let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const code = 'sample-invitation-code'
const server = 'https://vivian.example.test'
const info = { id: 'instance', name: '测试社群', version: 1 }
const fragment = '#join=' + code + '&instance=' + info.id
const policy = { minPasswordLength: 12, maxPasswordLength: 128 }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  approved = false
})
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/')
  setLocale('zh-CN')
  vi.unstubAllGlobals()
})

function controls(...names: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(names))
  expect(JSON.stringify(entries)).not.toContain(code)
}

async function press(ref: string, allowed = true) {
  const result = await agent.act({ steps: [{ ref, action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(allowed)
}

async function fill(ref: string, value: string) {
  const result = await agent.act({ steps: [{ ref, action: 'setValue', args: [value] }] })
  expect(result.ok, result.error?.message).toBe(true)
}

test('管理员查看、生成、复制和撤销入驻邀请，敏感动作需要本人确认', async () => {
  const user = userEvent.setup()
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const item = { id: 'a1b2c3d4', createdAt: Date.now(), expiresAt: Date.now() + 86400000, status: 'active' }
  const api = vi.fn().mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('暂时无法连接服务，请检查网络后重试'))
    .mockResolvedValueOnce({ ...item, code, instanceId: info.id })
    .mockResolvedValueOnce([item]).mockResolvedValueOnce({ ...item, status: 'revoked' })
  render(<MemberInvitations api={api} server={server} />)
  controls('邀请会员')
  await press('邀请会员')
  await screen.findByText('还没有入驻邀请')
  controls('创建邀请', '刷新邀请列表')
  await press('创建邀请', false)
  expect(api).toHaveBeenCalledTimes(1)
  approved = true
  await press('创建邀请')
  await screen.findByRole('alert')
  await press('创建邀请')
  await screen.findByText(server + '/' + fragment)
  expect(api.mock.calls[1][1].body).toBe(api.mock.calls[2][1].body)
  controls('复制链接', '复制邀请码', '撤销邀请 a1b2c3d4')
  await press('复制链接')
  await press('复制邀请码')
  expect(clipboard.mock.calls).toEqual([[server + '/' + fragment], [code]])
  await press('刷新邀请列表')
  approved = false
  await press('撤销邀请 a1b2c3d4', false)
  expect(api).toHaveBeenCalledTimes(4)
  approved = true
  await press('撤销邀请 a1b2c3d4')
  await screen.findByText('已撤销')
  expect(api.mock.calls.at(-1)?.[0]).toBe('/api/admin/member-invitations/a1b2c3d4/revoke')
  expect(screen.queryByText(code)).toBeNull()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(screen.getByText('邀请会员')))
})

test('打开入驻链接时使用本站并清除片段，确认实例后才允许创建账号与登录', async () => {
  history.replaceState(null, '', '/' + fragment)
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(info)).mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ token: 'session', user: { id: 'member', role: 'user' } }))
  vi.stubGlobal('fetch', fetchMock)
  const onLogin = vi.fn()
  render(<Login initial={server} onLogin={onLogin} onPersonal={vi.fn()} />)
  expect(location.hash).toBe('')
  await screen.findByText(info.name)
  expect(fetchMock.mock.calls[0][0]).toBe(location.origin + '/api/server-info')
  expect(screen.queryByLabelText('新密码')).toBeNull()
  controls('入驻邀请码', '服务地址', '确认实例并继续', '返回登录')
  await press('确认实例并继续', false)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  approved = true
  await press('确认实例并继续')
  await screen.findByLabelText('姓名')
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ instanceId: info.id, code })
  controls('姓名', '邮箱', '新密码', '创建账号并登录')
  await press('创建账号并登录')
  expect(fetchMock).toHaveBeenCalledTimes(2)
  await fill('姓名', '陈月')
  await fill('邮箱', 'moon@example.test')
  const password = 'new-member-password'
  await fill('新密码', password)
  expect(JSON.stringify(agent.snapshot())).not.toContain(password)
  approved = false
  await press('创建账号并登录', false)
  approved = true
  await press('创建账号并登录')
  await waitFor(() => expect(onLogin).toHaveBeenCalledWith({
    server: location.origin, serverId: info.id, token: 'session', user: { id: 'member', role: 'user' },
  }, info))
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    '/api/server-info', '/api/member-invitations/verify', '/api/member-invitations/claim', '/api/login',
  ].map(path => location.origin + path))
  expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
    name: '陈月', email: 'moon@example.test', password, code, instanceId: info.id, requestId: expect.any(String),
  })
  expect(JSON.parse(fetchMock.mock.calls[3][1].body)).toEqual({ email: 'moon@example.test', password })
})

test('客户端可粘贴链接或单独输入邀请码，实例变更阻止发送，退出表单清除邀请', async () => {
  setLocale('en')
  approved = true
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(info))
    .mockResolvedValueOnce(Response.json({ ...info, id: 'changed' }))
    .mockResolvedValueOnce(Response.json({}, { status: 410 }))
  vi.stubGlobal('fetch', fetchMock)
  render(<Login initial="https://old.example.test" onLogin={vi.fn()} onPersonal={vi.fn()} />)
  await press('Join with an invitation')
  await screen.findByText(info.name)
  await fill('Invitation code', server + '/' + fragment)
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  await screen.findByText(info.name)
  expect(screen.getByLabelText('Server address')).toHaveProperty('value', server)
  await press('Confirm server and continue')
  await screen.findByText(/different server/)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  await fill('Invitation code', 'another-invitation-123')
  await press('Confirm server and continue')
  await screen.findByText(/expired or revoked/)
  await press('Back to sign in')
  await screen.findByText('Welcome back')
  await press('Join with an invitation')
  expect(screen.getByLabelText('Invitation code')).toHaveProperty('value', '')
})

test('提交时断网可用原请求重试，创建后登录失败可返回普通登录', async () => {
  approved = true
  const user = userEvent.setup()
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(info)).mockResolvedValueOnce(Response.json(policy))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ error: '登录服务暂时不可用' }, { status: 503 }))
  vi.stubGlobal('fetch', fetchMock)
  const onLogin = vi.fn()
  render(<Login initial={server} onLogin={onLogin} onPersonal={vi.fn()} />)
  await press('使用入驻邀请')
  await screen.findByText(info.name)
  await fill('入驻邀请码', code)
  await press('确认实例并继续')
  await user.type(await screen.findByLabelText('姓名'), 'May')
  await user.type(screen.getByLabelText('邮箱'), 'may@example.test')
  await user.type(screen.getByLabelText('新密码'), 'member-test-password{Enter}')
  await screen.findByText(/请检查网络/)
  await press('创建账号并登录')
  await screen.findByText(/账号已创建/)
  expect(fetchMock.mock.calls[2][1].body).toBe(fetchMock.mock.calls[3][1].body)
  expect(onLogin).not.toHaveBeenCalled()
  await press('返回登录')
  expect(screen.getByLabelText('密码')).toHaveProperty('value', '')
})
