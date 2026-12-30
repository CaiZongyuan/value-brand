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
  for (const [url, init] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe(expected + '/api/server-info')
    expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  }
})
