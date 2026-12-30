// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { Login } from './Login.tsx'

let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
afterEach(() => {
  approved = false
  cleanup()
  vi.unstubAllGlobals()
})

const preset = 'https://instance.test'
const ip = '203.0.113.8:8443'
const direct = 'https://' + ip

test('changing to an IP verifies the destination, clears the password and requires an explicit sign-in', async () => {
  const user = userEvent.setup()
  const info = { id: 'instance', name: '测试社群', version: 1 }
  const requests = vi.fn().mockResolvedValueOnce(Response.json(info)).mockResolvedValueOnce(Response.json(info))
    .mockResolvedValueOnce(Response.json({ user: { id: 'member' }, token: 'new-session' }))
  vi.stubGlobal('fetch', requests)
  const onLogin = vi.fn()
  render(<Login initial={preset} preset={preset} onLogin={onLogin} onPersonal={vi.fn()} />)
  const trigger = await screen.findByTitle('已连接')
  await user.type(screen.getByLabelText('邮箱'), 'member@example.test')
  await user.type(screen.getByLabelText('密码'), 'old-password')
  trigger.focus()
  await user.keyboard('{Enter}')
  const field = screen.getByLabelText('服务地址')
  await user.tab()
  expect(document.activeElement).toBe(field)
  const edit = await agent.act({ steps: [{ ref: '服务地址', action: 'setValue', args: [ip] }] })
  expect(edit.ok, edit.error?.message).toBe(true)
  expect(screen.getByLabelText('密码')).toHaveProperty('value', '')
  await screen.findByText(info.name)
  expect(screen.getByText(direct)).toBeTruthy()
  const controls = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component))
  for (const item of controls) expect(item.label, item.component).toBeTruthy()
  expect(controls.map(item => item.label)).toEqual(expect.arrayContaining(['服务地址', '恢复默认地址', '登录']))
  await user.type(screen.getByLabelText('密码'), 'fresh-password')
  const signIn = () => agent.act({ steps: [{ ref: '登录', action: 'press' }] })
  expect((await signIn()).ok).toBe(false)
  expect(requests.mock.calls.map(([url]) => url)).toEqual([preset + '/api/server-info', direct + '/api/server-info'])
  for (const [, request] of requests.mock.calls) {
    expect(request.headers.has('Authorization')).toBe(false)
    expect(request.body).toBeUndefined()
    expect(request.redirect).toBe('error')
  }
  approved = true
  expect((await signIn()).ok).toBe(true)
  await waitFor(() => expect(onLogin).toHaveBeenCalledWith({
    server: direct, serverId: info.id, token: 'new-session', user: { id: 'member' },
  }, info))
  const [url, request] = requests.mock.calls[2]
  expect(url).toBe(direct + '/api/login')
  expect(JSON.parse(request.body)).toEqual({ email: 'member@example.test', password: 'fresh-password' })
})

test('a failed direct connection only returns to the preset on request, without carrying over credentials', async () => {
  const requests = vi.fn().mockRejectedValueOnce(new TypeError('TLS failure'))
    .mockResolvedValueOnce(Response.json({ version: 1, id: 'instance' }))
  vi.stubGlobal('fetch', requests)
  render(<Login initial={direct} preset={preset} onLogin={vi.fn()} onPersonal={vi.fn()} />)
  expect((await screen.findByRole('alert')).textContent).toContain('HTTPS 证书')
  expect(requests).toHaveBeenCalledTimes(1)
  await userEvent.type(screen.getByLabelText('密码'), 'test-password')
  const reset = await agent.act({ steps: [{ ref: '恢复默认地址', action: 'press' }] })
  expect(reset.ok, reset.error?.message).toBe(true)
  await screen.findByTitle('已连接')
  expect(screen.getByLabelText('服务地址')).toHaveProperty('value', preset)
  expect(screen.getByLabelText('密码')).toHaveProperty('value', '')
  expect(requests.mock.calls.map(([url]) => url)).toEqual([direct + '/api/server-info', preset + '/api/server-info'])
})

test('personal mode remains available while the shared server is offline', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
  const onPersonal = vi.fn()
  render(<Login initial="https://instance.test" onLogin={vi.fn()} onPersonal={onPersonal} />)
  await screen.findByText(/群聊和同步暂不可用/)
  expect((await agent.act({ steps: [{ ref: '个人模式', action: 'press' }] })).ok).toBe(true)
  expect(onPersonal).toHaveBeenCalledWith('https://instance.test')
})

test('a developer can select a fixture or type credentials and sign into the displayed instance', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ version: 1, id: 'instance', development: true }))
    .mockResolvedValueOnce(Response.json({ user: { id: 'u' }, token: 'test-only' }))
  vi.stubGlobal('fetch', fetchMock)
  const onLogin = vi.fn()
  render(<Login initial="http://localhost:4310" onLogin={onLogin} onPersonal={vi.fn()} />)
  await screen.findByText('用户一')
  const labels = agent.snapshot().map((entry) => entry.label)
  expect(labels).toContain('邮箱')
  expect(labels).toContain('登录')
  await agent.act({ steps: [{ ref: '邮箱', action: 'setValue', args: ['user1@example.test'] }] })
  expect(screen.getByLabelText('邮箱')).toHaveProperty('value', 'user1@example.test')
  screen.getByText('用户一').click()
  const result = await agent.act({ steps: [{ ref: '登录', action: 'press' }] })
  expect(result.ok).toBe(true)
  await waitFor(() =>
    expect(onLogin).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: 'instance', user: { id: 'u' } }),
      expect.anything(),
    ),
  )
})
