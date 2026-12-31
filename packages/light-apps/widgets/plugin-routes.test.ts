import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../../auth/testing.ts'
import { jsonPost } from '../../contracts/index.ts'
import { pluginBase } from './plugin-input.ts'
import { mountWidgetPlugins } from './plugin-routes.ts'

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', async original => {
  const https = await original<typeof import('node:https')>()
  return { ...https, default: { ...https, request } }
})

const web = { appId: 'trip', name: 'web', input: 'https://events.example.com/kyoto?day=2' }
const mcp = { appId: 'trip', name: 'mcp', input: JSON.stringify({ tool: 'exhibits', arguments: { city: '京都' } }) }
function reply(body: string, type = 'application/json', statusCode = 200, location?: string) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: { 'content-type': type, location } })
}
let upstream: (body?: string) => ReturnType<typeof reply>

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubEnv('MCP_URL', 'https://tools.example.com/private/path')
  vi.stubEnv('MCP_TOOLS', 'exhibits')
  vi.stubEnv('MCP_TOKEN', 'synthetic-token')
  vi.stubEnv('MODEL_API_KEY', 'synthetic-model-key')
  lookup.mockReset().mockResolvedValue([{ family: 4, address: '93.184.216.34' }])
  upstream = () => { throw new Error('unexpected request') }
  request.mockReset().mockImplementation((_url: URL, _options: RequestOptions, done: (response: Readable) => void) => {
    return Object.assign(new EventEmitter(), { end: (body?: string) => done(upstream(body)) })
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function server() {
  const instance = await testServer()
  onTestFinished(instance.close)
  const { app } = instance
  mountWidgetPlugins(app, instance)
  async function login(email?: string) {
    const account = await instance.login(email)
    const headers = { ...account.headers, 'X-Expected-User': account.user.id, 'content-type': 'application/json' }
    async function send(path: string, body?: unknown, status = 200) {
      const result = await app.request(pluginBase + path, { ...(body ? jsonPost(body) : {}), headers })
      expect(result.status).toBe(status)
      if (status === 200) expect(result.headers.get('cache-control')).toBe('no-store')
      return result.json()
    }
    return {
      headers,
      connection: () => send('/mcp'),
      approve: async (body: unknown, status = 200) => (await send('/approve', body, status)).ticket,
      run: (ticket: string, body: unknown, status = 200) => send('/run', { ticket, request: body }, status),
    }
  }
  return { ...instance, login }
}

test('只有当前会话能使用与应用和实际参数匹配的本次授权，并发重放只执行一次', async () => {
  const { app, login } = await server()
  const user = await login()
  const another = await login()
  const other = await login('user2@example.test')
  expect((await app.request(pluginBase + '/mcp')).status).toBe(401)
  expect((await app.request(pluginBase + '/approve', jsonPost(web))).status).toBe(401)
  expect((await app.request(pluginBase + '/mcp', { headers: { ...user.headers, 'X-Expected-User': 'other' } })).status).toBe(401)
  const ticket = await user.approve(web)
  await another.run(ticket, web, 403)
  await other.run(ticket, web, 403)
  await user.run(ticket, { ...web, appId: 'another' }, 403)
  await user.run(ticket, { ...web, input: web.input + 'x' }, 403)
  expect(lookup).not.toHaveBeenCalled()
  upstream = () => reply('<head><title>x</title></head><p>京都 &amp; 奈良</p><script>secret()</script>', 'text/html')
  const run = () => app.request(pluginBase + '/run', { ...jsonPost({ ticket, request: web }), headers: user.headers })
  const responses = await Promise.all([run(), run()])
  expect(responses.map(response => response.status).sort()).toEqual([200, 403])
  expect(await responses.find(response => response.ok)!.json()).toEqual({ value: '京都 & 奈良' })
  expect(request).toHaveBeenCalledOnce()
  const [url, options] = request.mock.calls[0]
  expect(url.href).toBe(web.input)
  expect(options).toMatchObject({ method: 'GET', agent: false, rejectUnauthorized: true })
  expect(options.headers).not.toHaveProperty('authorization')
  await user.run(ticket, web, 403)
})

test('拒绝过期、额外字段、超长和非公网 HTTPS，按账号限频', async () => {
  const { login } = await server()
  const user = await login()
  await user.approve({ ...web, name: 'device' }, 400)
  await user.approve({ ...web, headers: {} }, 400)
  await user.approve({ ...web, input: 'a'.repeat(17000) }, 413)
  for (const input of ['http://example.com', 'https://name:password@example.com', 'https://example.com:8080', 'a'.repeat(4001)]) {
    await user.approve({ ...web, input }, 400)
  }
  for (const input of ['https://127.1/', 'https://home.local/', 'https://example.com/?token=abc']) {
    await user.approve({ ...web, input }, 403)
  }
  const ticket = await user.approve(web)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31000)
  await user.run(ticket, web, 403)
  for (let i = 1; i < 16; i++) await user.approve(web)
  await user.approve(web, 429)
  await (await login('user2@example.test')).approve(web)
  clock.mockReturnValue(now + 61000)
  await user.approve(web)
  expect(request).not.toHaveBeenCalled()
})

test('检查 DNS、拒绝跳转和二进制及超限响应，授权撤回后阻止回传', async () => {
  const { login, db } = await server()
  const user = await login()
  lookup.mockResolvedValueOnce([{ family: 4, address: '10.1.1.1' }])
  await user.run(await user.approve(web), web, 403)
  expect(request).not.toHaveBeenCalled()
  upstream = () => reply('', 'text/html', 302, 'https://elsewhere.example.com')
  await user.run(await user.approve(web), web, 502)
  expect(request).toHaveBeenCalledOnce()
  upstream = () => reply('binary', 'image/png')
  await user.run(await user.approve(web), web, 415)
  upstream = () => reply('a'.repeat(1024 * 1024 + 1))
  await user.run(await user.approve(web), web, 413)
  upstream = () => reply('x'.repeat(15000), 'text/plain')
  expect((await user.run(await user.approve(web), web)).value).toBe('x'.repeat(12000) + '…')
  upstream = () => {
    db.exec('DELETE FROM auth_session')
    return reply('private', 'text/plain')
  }
  expect(await user.run(await user.approve(web), web, 401)).not.toHaveProperty('value')
})

test('MCP 复核配置和上游只读声明，仅传指定参数，过滤凭据和认证失败', async () => {
  const { login } = await server()
  const user = await login()
  const info = await user.connection()
  expect(info).toEqual({ origin: 'https://tools.example.com', connection: expect.any(String) })
  const call = { ...mcp, connection: info.connection }
  await user.approve(mcp, 403)
  await user.approve({ ...call, input: '{' }, 400)
  await user.approve({ ...call, input: JSON.stringify({ tool: 'exhibits', arguments: { x: {} } }) }, 400)
  await user.approve({ ...call, input: JSON.stringify({ tool: 'other', arguments: {} }) }, 403)
  const secret = { ...call, input: JSON.stringify({ tool: 'exhibits', arguments: { token: 'x' } }) }
  await user.run(await user.approve(secret), secret, 403)
  const ticket = await user.approve(call)
  vi.stubEnv('MCP_URL', 'https://tools.example.com/another')
  await user.run(ticket, call, 403)
  expect(request).not.toHaveBeenCalled()
  vi.stubEnv('MCP_URL', 'https://tools.example.com/private/path')
  const calls: unknown[] = []
  let readOnlyHint = false
  upstream = body => {
    const { method, id, params } = JSON.parse(body!)
    const rpc = (result: object) => reply(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    if (method === 'notifications/initialized') return reply('', 'application/json', 202)
    if (method === 'tools/list') return rpc({ tools: [{
      name: 'exhibits', annotations: { readOnlyHint }, inputSchema: { type: 'object' },
    }] })
    calls.push(params)
    return rpc({ content: [{ type: 'text', text: '周六 synthetic-token synthetic-model-key' }] })
  }
  await user.run(await user.approve(call), call, 403)
  expect(calls).toEqual([])
  readOnlyHint = true
  expect(await user.run(await user.approve(call), call)).toEqual({ value: '周六 [已隐藏] [已隐藏]' })
  expect(calls).toEqual([{ name: 'exhibits', arguments: { city: '京都' } }])
  expect(request.mock.calls.at(-1)?.[1].headers.authorization).toBe('Bearer synthetic-token')
  upstream = () => reply('synthetic-token', 'text/plain', 401)
  expect(JSON.stringify(await user.run(await user.approve(call), call, 502))).not.toContain('synthetic-token')
})
