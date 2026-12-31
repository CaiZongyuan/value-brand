import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { deviceFetch } from './device-client.ts'

const require = createRequire(import.meta.url)
const { createNetwork } = require('./device-fetch.cjs')
type FetchInput = Parameters<typeof deviceFetch>[0]
const dns: { lookup(host: string, options: { all: true }): Promise<import('node:dns').LookupAddress[]> } = require('node:dns/promises')
const publicAnswer = { address: '93.184.216.34', family: 4 }
const synthetic = { address: '198.18.1.35', family: 4 }
const url = 'https://prices.example.org/quote'
const endpoint = 'https://tools.example.org/mcp'
const get = { url, method: 'GET' } as const
const auth = { Authorization: 'Bearer local-mcp-only', 'Mcp-Session-Id': 'this-session' }
const tool = { name: 'price', annotations: { readOnlyHint: true } }

function reply(body: string | Buffer[], headers: Record<string, string> = {}, statusCode = 200) {
  const chunks = typeof body === 'string' ? [Buffer.from(body)] : body
  return Object.assign(Readable.from(chunks), { statusCode, headers })
}

type Options = {
  signal: AbortSignal
  headers: Record<string, string>
  lookup: (host: string, options: object, callback: (err: unknown, address: string, family: number) => void) => void
}
type Request = (url: URL, options: Options, callback: (response: ReturnType<typeof reply>) => void) => EventEmitter
const https: { request: Request } = require('node:https')
const respond = vi.fn<(url: URL, options: Options, body?: string) => ReturnType<typeof reply>>()
let network: { fetch(key: string, input: FetchInput): ReturnType<typeof deviceFetch>; clear(): void }
const fetch = (input: FetchInput) => network.fetch(crypto.randomUUID(), input)

beforeEach(() => {
  network = createNetwork()
  vi.spyOn(dns, 'lookup').mockResolvedValue([publicAnswer])
  respond.mockReset().mockImplementation(() => { throw new Error('unexpected network request') })
  vi.spyOn(https, 'request').mockImplementation((target, options, callback) => Object.assign(new EventEmitter(), {
    end: (body?: string) => callback(respond(target, options, body)),
  }))
})

afterEach(() => {
  network.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  'file:///news', 'http://example.org/', 'https://user@example.org/', 'https://example.org:444/',
  'https://localhost/', 'https://router.local./', 'https://127.1/', 'https://0xa9fea9fe/', 'https://10.2.3.4/',
  'https://100.64.0.2/', 'https://172.17.1.1/', 'https://192.168.0.1/', 'https://198.18.1.35/',
  'https://203.0.113.1/', 'https://168.63.129.16/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/',
  'https://[64:ff9b::7f00:1]/', 'https://[fc00::1]/', 'https://[2001:db8::1]/', 'https://[2002::1]/',
  url + '?%74oken=abc', url + '?q=Bearer%20secret', url + '?q=api%5fkey%3Dsecret',
])('rejects unsafe destinations or data before lookup: %s', async target => {
  await expect(fetch({ ...get, url: target })).rejects.toThrow()
  expect(dns.lookup).not.toHaveBeenCalled()
  expect(https.request).not.toHaveBeenCalled()
})

it('pins one public address per request, leaves redirects to the caller and rechecks every answer', async () => {
  respond.mockReturnValueOnce(reply('discard', { location: '/next', 'set-cookie': 'sid=evil' }, 302))
  expect(await fetch(get)).toEqual({ status: 302, headers: { location: '/next' }, body: '' })
  expect(https.request).toHaveBeenCalledExactlyOnceWith(new URL(url), expect.objectContaining({
    method: 'GET', agent: false, family: 4, rejectUnauthorized: true,
  }), expect.any(Function))
  const [, options] = respond.mock.calls[0]
  const callback = vi.fn()
  options.lookup('prices.example.org', {}, callback)
  expect(callback).toHaveBeenCalledWith(null, publicAnswer.address, 4)
  expect(dns.lookup).toHaveBeenCalledExactlyOnceWith('prices.example.org', { all: true })
  vi.mocked(dns.lookup).mockResolvedValueOnce([publicAnswer, { address: 'fe80::1', family: 6 }])
  await expect(fetch({ ...get, url: new URL('/next', url).href })).rejects.toThrow('公开')
  expect(https.request).toHaveBeenCalledOnce()
  respond.mockReturnValueOnce(reply('{"price":10}', { 'content-type': 'application/json', 'set-cookie': 'sid=secret' }))
  expect(await fetch(get)).toEqual({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"price":10}' })
  expect(respond.mock.calls[1][1].headers).toEqual({ 'accept-encoding': 'identity', 'user-agent': 'ValueBrand/1.0' })
})

it('limits declared and streamed bytes, releases sockets and rejects unsupported encodings', async () => {
  const full = Buffer.alloc(1024 * 1024, 'a')
  respond.mockReturnValueOnce(reply([full]))
  expect((await fetch(get)).body).toHaveLength(full.length)
  for (const response of [reply('', { 'content-length': String(full.length + 1) }), reply([full, Buffer.from('!')])]) {
    respond.mockReturnValueOnce(response)
    await expect(fetch(get)).rejects.toThrow('1 MiB')
    expect(response.destroyed).toBe(true)
  }
  respond.mockReturnValueOnce(reply('', { 'content-encoding': 'gzip' }))
  await expect(fetch(get)).rejects.toThrow('压缩')
})

it.each([
  'https://www.bing.com/search?format=rss&q=Node.js', 'https://cn.bing.com/search?q=Node.js&format=rss',
  'https://html.duckduckgo.com/html/?q=Node.js',
])('resolves only the fixed provider name when a search gets synthetic DNS answers: %s', async target => {
  vi.mocked(dns.lookup).mockResolvedValue([synthetic, { address: '2001:2::101', family: 6 }])
  const record = (data: string) => reply(JSON.stringify({ Status: 0, Answer: [{ type: 1, data }] }))
  respond.mockReturnValueOnce(record(publicAnswer.address)).mockReturnValueOnce(reply('result'))
  expect((await fetch({ ...get, url: target })).body).toBe('result')
  const [resolver, provider] = respond.mock.calls
  const host = new URL(target).hostname
  const resolverName = host === 'cn.bing.com' ? 'dns.alidns.com' : 'doh.pub'
  expect(resolver[0].href).toBe('https://' + resolverName + '/resolve?type=A&name=' + host)
  expect(provider[0].href).toBe(target)
  const callback = vi.fn()
  provider[1].lookup(provider[0].hostname, {}, callback)
  expect(callback).toHaveBeenCalledWith(null, publicAnswer.address, 4)
  respond.mockReturnValueOnce(record('127.0.0.1'))
  await expect(fetch({ ...get, url: target })).rejects.toThrow('公开')
  await expect(fetch({ ...get, url: target + '&extra=1' })).rejects.toThrow('公开')
  await expect(fetch(get)).rejects.toThrow('公开')
  vi.mocked(dns.lookup).mockResolvedValue([synthetic, publicAnswer])
  await expect(fetch({ ...get, url: target })).rejects.toThrow('公开')
  expect(https.request).toHaveBeenCalledTimes(3)
})

function rpc(method: string, params = {}) {
  const id = method === 'notifications/initialized' ? undefined : 1
  return { method: 'POST' as const, url: endpoint, headers: auth, body: JSON.stringify({ jsonrpc: '2.0', method, id, params }) }
}
const list = rpc('tools/list')
const query = rpc('tools/call', { name: 'price', arguments: { city: '京都' } })
const result = (result: object) => JSON.stringify({ jsonrpc: '2.0', id: 1, result })

it('rejects ambient credentials, non-MCP posts and undiscovered tools before DNS', async () => {
  const invalid: FetchInput[] = [
    { ...get, headers: auth }, { ...get, headers: { Cookie: 'sid=secret' } }, { ...get, body: '{}' },
    { ...list, headers: { Host: 'localhost' } }, { ...list, headers: { authorization: 'Basic secret' } },
    { ...list, headers: { ...auth, authorization: 'Bearer also-secret' } }, { ...list, headers: { Cookie: 'sid=secret' } },
    { ...list, url: endpoint + '?q=1' }, { ...list, body: '[{}]' }, { ...list, body: '{"method":"tools/list"}' },
    rpc('resources/read'), rpc('notifications/cancelled'), rpc('tools/list', { cursor: 'page2' }), query,
  ]
  for (const input of invalid) await expect(fetch(input)).rejects.toThrow()
  expect(dns.lookup).not.toHaveBeenCalled()
  expect(https.request).not.toHaveBeenCalled()
})

it('binds a single read-only MCP call to completed JSON and SSE discovery, endpoint, session and Bearer', async () => {
  const first = result({ tools: [tool], nextCursor: 'more' })
  const second = result({ tools: [
    { name: 'unspecified' }, { name: 'write', annotations: { readOnlyHint: true, destructiveHint: true } },
    { ...tool, name: 'async', execution: { taskSupport: 'required' } },
  ] })
  respond.mockReturnValueOnce(reply(result({}), { 'mcp-session-id': 'this-session' }))
    .mockReturnValueOnce(reply('', {}, 202)).mockReturnValueOnce(reply(first))
    .mockReturnValueOnce(reply('event: message\r\ndata: ' + second + '\r\n\r\n', { 'content-type': 'text/event-stream' }))
    .mockReturnValueOnce(reply(result({ content: [] })))
  const init = await fetch(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Fioly' } }))
  expect(init.headers['mcp-session-id']).toBe('this-session')
  expect((await fetch(rpc('notifications/initialized'))).status).toBe(202)
  await fetch(list)
  await expect(fetch(query)).rejects.toThrow('只读')
  await fetch(rpc('tools/list', { cursor: 'more' }))
  for (const input of [
    { ...query, url: endpoint + '/other' }, { ...query, headers: { ...auth, 'Mcp-Session-Id': 'other' } },
    { ...query, headers: { ...auth, Authorization: 'Bearer other' } },
    ...['unspecified', 'write', 'async'].map(name => rpc('tools/call', { name })),
    ...[{ token: 'secret' }, { city: 'https://127.1/' }, { nested: {} }].map(args => rpc('tools/call', { name: 'price', arguments: args })),
  ]) await expect(fetch(input)).rejects.toThrow()
  expect((await fetch(query)).body).toBe(result({ content: [] }))
  await expect(fetch(query)).rejects.toThrow('只读')
  expect(respond).toHaveBeenCalledTimes(5)
  for (const [, options] of respond.mock.calls) expect(options.headers).toMatchObject({
    authorization: auth.Authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
  })
})

it('expires discoveries and fences duplicate names, echoed secrets and upstream failures', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  respond.mockReturnValueOnce(reply(result({ tools: [tool] }))).mockReturnValueOnce(reply(result({ tools: [tool, tool] })))
    .mockReturnValueOnce(reply('local-mcp-only')).mockImplementationOnce(() => { throw new Error('local-mcp-only') })
  await fetch(list)
  vi.setSystemTime(Date.now() + 31_000)
  await expect(fetch(query)).rejects.toThrow('只读')
  await expect(fetch(list)).rejects.toThrow('只读')
  await expect(fetch(query)).rejects.toThrow('只读')
  await expect(fetch(list)).rejects.toThrow('认证信息')
  await expect(fetch(list)).rejects.toThrow('连接或协议失败')
})

it('ignores an older discovery after a newer list withdraws the tool', async () => {
  let replyDNS!: () => void
  vi.mocked(dns.lookup).mockReturnValueOnce(new Promise(resolve => {
    replyDNS = () => resolve([publicAnswer])
  }))
  respond.mockReturnValueOnce(reply(result({ tools: [] }))).mockReturnValueOnce(reply(result({ tools: [tool] })))
  const older = fetch(list)
  await fetch(list)
  replyDNS()
  await expect(older).rejects.toThrow('只读')
  await expect(fetch(query)).rejects.toThrow('只读')
  expect(https.request).toHaveBeenCalledTimes(2)
})
