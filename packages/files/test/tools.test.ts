import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UserError } from '../../contracts/server.ts'
import { fixture, run } from './app.ts'

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', () => ({ default: { request } }))
vi.mock('node:http', async importOriginal => {
  const http = await importOriginal<typeof import('node:http')>()
  return { ...http, default: { ...http, request } }
})

function reply(body: string, type = 'application/json', statusCode = 200, location?: string) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: { 'content-type': type, location } })
}

let f: ReturnType<typeof fixture>
const publicAnswer = { address: '93.184.216.34', family: 4 }
let respond: (url: URL, options: RequestOptions, body?: string) => ReturnType<typeof reply>

beforeEach(() => {
  f = fixture()
  vi.stubEnv('MCP_URL', undefined)
  vi.stubEnv('MCP_TOKEN', 'synthetic-mcp-token')
  vi.stubEnv('MODEL_API_KEY', 'synthetic-model-key')
  vi.stubEnv('MODEL_BASE_URL', 'https://models.example.com/v1')
  vi.stubEnv('MODEL_ID', 'vision')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  lookup.mockReset().mockResolvedValue([publicAnswer])
  respond = () => { throw new Error('unexpected request') }
  request.mockReset().mockImplementation((url: URL, options: RequestOptions, callback: (res: Readable) => void) => {
    return Object.assign(new EventEmitter(), { end: (body?: string) => callback(respond(url, options, body)) })
  })
})
afterEach(() => {
  f.close()
  vi.unstubAllEnvs()
})

it.each([
  'file:///etc/hosts', 'data:text/plain,hi', 'http://localhost/', 'http://host.local/', 'http://127.1/',
  'http://0/', 'http://0xa9fea9fe/', 'http://10.0.0.8/', 'http://100.64.90.8/', 'http://172.31.255.1/',
  'http://192.168.5.5/', 'http://198.18.0.1/', 'http://203.0.113.1/', 'http://239.0.0.5/', 'https://[::1]/',
  'https://[::ffff:127.0.0.1]/', 'https://[fc00::5]/', 'https://[2001:db8::1]/', 'https://[2002:7f00:1::]/',
  'https://[64:ff9b::a00:1]/', 'https://user:pass@example.com/', 'https://example.com:9000/',
])('blocks non-public or non-standard address %s before connecting', async url => {
  await expect(f.use('read_webpage')({ url })).rejects.toMatchObject({ status: 403 })
  expect(lookup).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('rejects mixed public/private DNS, including a re-resolution on redirect', async () => {
  const read = f.use('read_webpage')
  const url = 'https://events.example.com/'
  const mixed = [publicAnswer, { address: 'fe80::1', family: 6 }]
  lookup.mockResolvedValueOnce(mixed)
  await expect(read({ url })).rejects.toMatchObject({ status: 403 })
  expect(request).not.toHaveBeenCalled()
  respond = () => reply('', 'text/html', 302, '/other')
  lookup.mockResolvedValueOnce([publicAnswer]).mockResolvedValueOnce(mixed)
  await expect(read({ url })).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(1)
  respond = () => reply('', 'text/html', 301, '//169.254.169.254/')
  await expect(read({ url })).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('pins a checked address, preserves the website hostname and reduces HTML to bounded text', async () => {
  const url = 'https://events.example.com/weekend'
  respond = () => reply('<head><title>skip</title></head><p>京都 &amp; 奈良</p><script>x()</script>' + '日'.repeat(14000), 'text/html; charset=UTF-8')
  const output = JSON.parse(await f.use('read_webpage')({ url }))
  expect(output.source).toBe(url)
  expect(output.text).toHaveLength(12000)
  expect(output.text.startsWith('京都 & 奈良 日')).toBe(true)
  expect(output.truncated).toBe(true)
  const [target, options] = request.mock.calls[0]
  expect(target.hostname).toBe('events.example.com')
  expect(options).toMatchObject({ method: 'GET', agent: false, family: 4 })
  expect(options.headers).not.toHaveProperty('authorization')
  const callback = vi.fn()
  options.lookup(target.hostname, {}, callback)
  expect(callback).toHaveBeenCalledWith(null, publicAnswer.address, 4)
  expect(lookup).toHaveBeenCalledTimes(1)
})

it('returns structured public results with title, link and snippet for a Chinese search', async () => {
  respond = () => reply(`<rss><channel>
    <item><title>京都展览</title><link>https://events.example.com/?a=b&amp;c=d</link><description>周六 &amp; 周日</description></item>
    <item><title>不可访问</title><link>https://localhost/</link></item></channel></rss>`, 'application/rss+xml')
  const search = f.use('web_search')
  const result = JSON.parse(await search({ query: '京都 3人 & 交通' }))
  expect(result.results).toEqual([{ title: '京都展览', url: 'https://events.example.com/?a=b&c=d', snippet: '周六 & 周日' }])
  expect(request.mock.calls[0][0].searchParams.get('q')).toBe('京都 3人 & 交通')
  await expect(search({ query: '旅游', endpoint: 'https://example.com' })).rejects.toThrow(UserError)
})

it('caps responses, rejects binary pages and rechecks access after DNS and before returning data', async () => {
  const read = f.use('read_webpage', { ...run(), scope: 'group' })
  const input = { url: 'https://events.example.com' }
  respond = () => reply('a'.repeat(1024 * 1024 + 1), 'text/plain')
  await expect(read(input)).rejects.toMatchObject({ status: 413 })
  respond = () => reply('binary', 'application/octet-stream')
  await expect(read(input)).rejects.toThrow(UserError)
  respond = () => {
    f.services.chat.valid = () => false
    return reply('撤权后的结果', 'text/plain')
  }
  await expect(read(input)).rejects.toMatchObject({ status: 403 })
  f.services.chat.valid = () => true
  lookup.mockImplementationOnce(() => {
    f.services.chat.valid = () => false
    return [publicAnswer]
  })
  await expect(read(input)).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(3)
})

it('cancels DNS promptly and suppresses provider errors containing credentials', async () => {
  const read = f.use('read_webpage')
  const input = { url: 'https://events.example.com' }
  const controller = new AbortController()
  lookup.mockReturnValueOnce(new Promise(() => {}))
  const reading = read(input, controller.signal)
  controller.abort()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
  respond = () => { throw new Error('synthetic-model-key') }
  await expect(read(input)).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining('synthetic-model-key') })
})

it('downloads the original image and passes just the selected media to the configured model', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const image = await (await f.upload('车票.png', png)).json()
  const download = await f.get('/api/files/' + image.id)
  expect(download.headers.get('content-type')).toBe('image/png')
  expect(Buffer.from(await download.arrayBuffer())).toEqual(png)
  const posted: string[] = []
  respond = (_url, _options, body) => {
    posted.push(body!)
    return reply(JSON.stringify({ choices: [{ message: { content: '车票 synthetic-model-key' } }] }))
  }
  const read = f.use('read_attachment', run([image]))
  const output = await read({ id: image.id })
  expect(output).toContain('车票')
  expect(output).not.toContain('synthetic-model-key')
  expect(request.mock.calls[0][0].href).toBe('https://models.example.com/v1/chat/completions')
  expect(posted[0]).toContain('data:image/png;base64,' + png.toString('base64'))
  expect(posted[0]).not.toContain('请安排行程')
  expect(posted[0]).not.toContain('synthetic-model-key')
  vi.stubEnv('MODEL_PROVIDER', 'anthropic')
  const pdf = await (await f.upload('行程.pdf', '%PDF-1.7\n')).json()
  respond = (_url, _options, body) => {
    posted.push(body!)
    return reply(JSON.stringify({ content: [{ type: 'text', text: '周日出发' }] }))
  }
  expect(await f.use('read_attachment', run([pdf]))({ id: pdf.id })).toContain('周日出发')
  expect(JSON.parse(posted[1]).messages[0].content[0].type).toBe('document')
  expect(request.mock.calls[1][0].href).toBe('https://models.example.com/v1/messages')
  vi.stubEnv('MODEL_BASE_URL', 'https://127.0.0.1/v1')
  await expect(read({ id: image.id })).rejects.toThrow(UserError)
  expect(request).toHaveBeenCalledTimes(2)
})

it('checks the MCP allowlist and read-only annotation on real SDK calls, and redacts echoed tokens', async () => {
  expect(f.files.context(run()).tools.some(t => t.name === 'mcp_query')).toBe(false)
  vi.stubEnv('MCP_URL', 'https://events.example.com/mcp')
  vi.stubEnv('MCP_TOOLS', 'exhibits')
  const context = f.files.context(run())
  expect(JSON.stringify(context)).not.toContain('synthetic-mcp-token')
  expect(JSON.stringify(context)).not.toContain('events.example.com')
  expect(f.files.context({ ...run(), scope: 'group' }).tools.some(t => t.name === 'mcp_query')).toBe(false)
  const query = f.use('mcp_query')
  const input = { tool: 'exhibits', arguments: { city: '京都' } }
  await expect(query({ ...input, tool: 'write' })).rejects.toThrow(UserError)
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['field' + i, 'x']))
  await expect(query({ ...input, arguments: many })).rejects.toThrow(UserError)
  expect(request).not.toHaveBeenCalled()
  let readOnlyHint = false
  const calls: string[] = []
  respond = (_url, _options, body) => {
    const { method, params, id } = JSON.parse(body!)
    calls.push(method)
    const rpc = (result: object) => reply(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    if (method === 'notifications/initialized') return reply('', 'application/json', 202)
    if (method === 'tools/list') return rpc({ tools: [{
      name: 'exhibits', annotations: { readOnlyHint }, inputSchema: { type: 'object' },
    }] })
    return rpc({ content: [{ type: 'text', text: '周六 synthetic-mcp-token' }] })
  }
  await expect(query(input)).rejects.toMatchObject({ status: 403 })
  expect(calls).not.toContain('tools/call')
  readOnlyHint = true
  const result = await query(input)
  expect(result).toContain('周六')
  expect(result).not.toContain('synthetic-mcp-token')
  expect(calls.filter(method => method === 'tools/call')).toHaveLength(1)
  expect(request.mock.calls.at(-1)?.[1].headers.authorization).toBe('Bearer synthetic-mcp-token')
  vi.stubEnv('MCP_TOOLS', '')
  await expect(query(input)).rejects.toMatchObject({ status: 403 })
  expect(calls.filter(method => method === 'tools/call')).toHaveLength(1)
})
