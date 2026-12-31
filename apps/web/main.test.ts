// @vitest-environment jsdom
import { screen } from '@testing-library/dom'
import { afterEach, expect, test, vi } from 'vitest'
import { clientProduct } from '../../products/client'

vi.mock('react-dom/client', { spy: true })

afterEach(async () => {
  const { createRoot } = await import('react-dom/client')
  vi.mocked(createRoot).mock.results.at(-1)?.value.unmount()
  document.body.replaceChildren()
  localStorage.clear()
  vi.doUnmock('../mobile/bridge')
  vi.unstubAllGlobals()
  vi.resetModules()
})

const preset = clientProduct.defaultServerUrl
const local = 'http://127.0.0.1:4310'
const team = 'https://team.example.org'

test.each(['offline', 'revoked', 'changed'] as const)('Android cached session with server %s gates local apps', async status => {
  document.body.innerHTML = '<div id="root"></div>'
  localStorage.setItem('vb-server', team)
  const owner = JSON.stringify([team, 'known', 'alice'])
  const { openList, saveList } = await import('../../packages/light-apps/store')
  for (const [scope, title] of [[owner, '行前清单'], ['vb.personal:' + owner, '个人模式清单'], ['other', '别人的清单']]) {
    const data = await openList(scope, 'trip', { title, items: ['车票'] })
    await saveList(scope, { ...data!, saved: true })
  }
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  const saveSession = vi.fn().mockResolvedValue(undefined)
  vi.doMock('../mobile/bridge', () => ({
    platform: 'android', defaultServerUrl: preset, updateAppearance: vi.fn(), saveSession,
    readSession: async () => JSON.stringify({ server: team, serverId: 'known', token: 'test-only', user: { id: 'alice' } }),
  }))
  const request = vi.fn(async (url: string) => {
    if (status === 'offline') throw new TypeError('disconnected')
    if (url.endsWith('/api/me')) return Response.json({}, { status: 401 })
    return Response.json({ id: status === 'changed' ? 'replacement' : 'known', version: 1 })
  })
  vi.stubGlobal('fetch', request)
  await import('./main')
  if (status !== 'offline') {
    await screen.findByTitle('已连接')
    expect(screen.queryByText('离线打开本机应用')).toBeNull()
    expect(saveSession).toHaveBeenCalledWith(null)
    return
  }
  const offline = await screen.findByText('离线打开本机应用')
  offline.click()
  await screen.findByText('行前清单')
  expect(screen.queryByText('别人的清单')).toBeNull()
  expect(screen.queryByText('个人模式清单')).toBeNull()
  screen.getByText('个人模式应用').click()
  await screen.findByText('个人模式清单')
  expect(screen.queryByText('行前清单')).toBeNull()
  expect(request.mock.calls.every(([url]) => url.endsWith('/api/server-info'))).toBe(true)
})

test.each([
  { platform: 'desktop', previous: local, expected: preset },
  { platform: 'android', previous: 'http://10.0.2.2:4310', expected: preset },
  { platform: 'android', previous: local, expected: preset },
  { platform: 'desktop', previous: team, expected: team },
  { platform: 'android', previous: 'https://203.0.113.8:8443', expected: 'https://203.0.113.8:8443' },
  { platform: 'android', previous: local, expected: local, confirmed: true },
  { platform: 'desktop', previous: local, expected: local, defaultServerUrl: '' },
  { platform: 'web', previous: local, expected: local, defaultServerUrl: '' },
])('$platform startup after using $previous connects to $expected', async ({
  platform, previous, expected, confirmed, defaultServerUrl = preset,
}) => {
  document.body.innerHTML = '<div id="root"></div>'
  localStorage.setItem('vb-server', previous)
  if (confirmed) localStorage.setItem('vb-server-preset', preset)
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  vi.doMock('../mobile/bridge', () => ({
    platform, defaultServerUrl,
    readSession: async () => JSON.stringify({ server: previous, serverId: 'old', token: 'old-token' }),
    saveSession: vi.fn(),
    updateAppearance: vi.fn(),
  }))
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ version: 1, id: 'current' })))

  await import('./main')
  await screen.findByText(expected)
  await screen.findByTitle('已连接')
  const brand = screen.getByText('fioly')
  expect(brand.querySelector('img')?.getAttribute('src')).toBe('fioly-web.png')
  expect(document.title).toContain('Fioly')
  for (const [url, init] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe(expected + '/api/server-info')
    expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  }
})
