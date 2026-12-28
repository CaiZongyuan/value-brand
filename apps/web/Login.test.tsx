// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { Login } from './Login.tsx'

const agent = createAgent()
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
test('a developer can select a fixture or type credentials and sign into the displayed instance', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ version: 1, id: 'instance', development: true }))
    .mockResolvedValueOnce(Response.json({ user: { id: 'u' }, token: 'test-only' }))
  vi.stubGlobal('fetch', fetchMock)
  const onLogin = vi.fn()
  render(<Login initial="http://localhost:4310" onLogin={onLogin} />)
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
