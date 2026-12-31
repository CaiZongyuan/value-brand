import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../../auth/testing.ts'
import { jsonPost } from '../../contracts/index.ts'
import { mountWidgetPlugins, pluginBase } from './plugin-routes.ts'

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', async original => {
  const https = await original<typeof import('node:https')>()
  return { ...https, default: { ...https, request } }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test('旧版插件接口复核身份后只提示本机迁移，配置和旧票据均无法触发实例联网', async () => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('MCP_URL', 'https://tools.example.com/private/path')
  vi.stubEnv('MCP_TOOLS', 'exhibits')
  vi.stubEnv('MCP_TOKEN', 'synthetic-token')
  const instance = await testServer()
  onTestFinished(instance.close)
  const { app } = instance
  mountWidgetPlugins(app, instance)
  const account = await instance.login()
  const headers = { ...account.headers, 'X-Expected-User': account.user.id, 'content-type': 'application/json' }
  vi.stubGlobal('fetch', vi.fn())
  const web = { appId: 'trip', name: 'web', input: 'https://events.example.com/kyoto?day=2' }
  const mcp = { appId: 'trip', name: 'mcp', input: JSON.stringify({ tool: 'exhibits', arguments: {} }) }
  expect((await app.request(pluginBase + '/mcp')).status).toBe(401)
  expect((await app.request(pluginBase + '/approve', jsonPost(web))).status).toBe(401)
  expect((await app.request(pluginBase + '/mcp', { headers: { ...headers, 'X-Expected-User': 'other' } })).status).toBe(401)
  for (const [path, body] of [
    ['/mcp', undefined], ['/approve', web], ['/approve', mcp], ['/run', { ticket: crypto.randomUUID(), request: web }],
  ] as const) {
    const result = await app.request(pluginBase + path, { ...(body ? jsonPost(body) : {}), headers })
    expect(result.status).toBe(410)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.json()).toEqual({ error: expect.stringMatching(/更新客户端.*重新连接 MCP/) })
  }
  expect(lookup).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})
