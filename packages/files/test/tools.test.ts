import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createInsights } from '../../agent/insights.ts'
import type { ModelGateway } from '../../contracts/gateway.ts'
import type { Attachment } from '../../contracts/index.ts'
import { UserError } from '../../contracts/server.ts'
import { createAccounts } from '../../model-gateway/accounts.ts'
import { alice, bob, fixture, run } from './app.ts'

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
  vi.stubEnv('FILE_STORAGE', 'local')
  f = fixture()
  vi.stubEnv('WEB_SEARCH_PROVIDERS', undefined)
  vi.stubEnv('MCP_URL', undefined)
  vi.stubEnv('MCP_TOOLS', undefined)
  vi.stubEnv('MCP_TOKEN', 'synthetic-mcp-token')
  vi.stubEnv('MODEL_API_KEY', 'synthetic-model-key')
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', '')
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
  vi.restoreAllMocks()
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
  respond = () => reply('<head><title>skip</title></head><p>京都 &amp; 奈良</p><script>x()</script>日' + 'a'.repeat(14000), 'text/html; charset=UTF-8')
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

it('keeps Chinese pages within the agent byte limit and rejects script-only pages', async () => {
  const read = f.use('read_webpage')
  const input = { url: 'https://events.example.com/' }
  respond = () => reply('日'.repeat(14000), 'text/html')
  const output = await read(input)
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(24000)
  expect(JSON.parse(output)).toMatchObject({ source: input.url, truncated: true, text: expect.stringMatching(/^日{7000,}$/) })
  respond = () => reply('<script>document.write("hello")</script>', 'text/html')
  await expect(read(input)).rejects.toThrow('没有可读取的正文')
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

const proxy = { address: '198.18.0.187', family: 4 }
const rss = '<rss><item><title>Node.js</title><link>https://nodejs.org/</link></item></rss>'

it('pins proxy DNS only for exact search requests, including the Bing regional redirect', async () => {
  lookup.mockResolvedValue([proxy])
  respond = url => url.hostname === 'www.bing.com'
    ? reply('', 'text/html', 302, 'https://cn.bing.com/search?format=rss&q=Node.js%20docs')
    : reply(rss, 'text/xml')
  const result = JSON.parse(await f.use('web_search')({ query: 'Node.js docs' }))
  expect(result.source).toBe('Bing')
  expect(request.mock.calls.map(([url]) => url.href)).toEqual([
    'https://www.bing.com/search?format=rss&q=Node.js+docs', 'https://cn.bing.com/search?format=rss&q=Node.js+docs',
  ])
  for (const [target, options] of request.mock.calls) {
    expect(options).toMatchObject({ method: 'GET', agent: false, family: 4, rejectUnauthorized: true })
    const callback = vi.fn()
    options.lookup(target.hostname, {}, callback)
    expect(callback).toHaveBeenCalledWith(null, proxy.address, proxy.family)
    expect(options.headers).not.toHaveProperty('authorization')
  }
  await expect(f.use('read_webpage')({ url: request.mock.calls[0][0].href })).rejects.toMatchObject({ status: 403 })
  vi.stubEnv('MCP_URL', 'https://www.bing.com/search')
  vi.stubEnv('MCP_TOOLS', 'docs')
  await expect(f.use('mcp_list')({})).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  'https://127.0.0.1/', 'https://cn.bing.com/other?format=rss&q=x', 'http://cn.bing.com/search?format=rss&q=x',
  'https://user@cn.bing.com/search?format=rss&q=x', 'https://cn.bing.com/search?format=rss&q=other',
  'https://elsewhere.example.org/search?format=rss&q=x',
])('never follows an untrusted search redirect %s', async location => {
  vi.stubEnv('WEB_SEARCH_PROVIDERS', 'bing')
  lookup.mockResolvedValue([proxy])
  respond = () => reply('', 'text/html', 307, location)
  await expect(f.use('web_search')({ query: 'x' })).rejects.toThrow('HTTP 307')
  expect(request).toHaveBeenCalledTimes(1)
  expect(lookup).toHaveBeenCalledTimes(1)
})

it('blocks private and mixed DNS on search, and rechecks the regional host', async () => {
  vi.stubEnv('WEB_SEARCH_PROVIDERS', 'bing')
  const search = f.use('web_search')
  const local = { address: '127.0.0.1', family: 4 }
  for (const addresses of [[local], [proxy, local], [publicAnswer, proxy]]) {
    lookup.mockResolvedValueOnce(addresses)
    await expect(search({ query: 'x' })).rejects.toThrow('公开网站')
  }
  expect(request).not.toHaveBeenCalled()
  respond = () => reply('', 'text/html', 302, 'https://cn.bing.com/search?format=rss&q=x')
  lookup.mockResolvedValueOnce([proxy]).mockResolvedValueOnce([local])
  await expect(search({ query: 'x' })).rejects.toThrow('公开网站')
  expect(request).toHaveBeenCalledTimes(1)
})

it('falls back only on failed searches and extracts verifiable DuckDuckGo destinations', async () => {
  lookup.mockResolvedValue([proxy])
  const search = f.use('web_search')
  const link = '//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fdocs%2F&amp;rut=123'
  respond = url => url.hostname === 'www.bing.com' ? reply('<rss/>', 'text/xml') : reply(`
    <a rel="nofollow" class="result__a" href="${link}">Node.js <b>docs</b></a>
    <a class="result__snippet" href="${link}">Get &amp; read</a>
    <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1">bad</a>
    <a class="result__a" href="https://nodejs.org/docs/#fragment">duplicate</a>`, 'text/html')
  const result = JSON.parse(await search({ query: 'docs' }))
  expect(result.source).toBe('DuckDuckGo')
  expect(result.results).toEqual([{ title: 'Node.js docs', url: 'https://nodejs.org/docs/', snippet: 'Get & read' }])
  expect(result.failures[0]).toContain('Bing')
  expect(request.mock.calls[1][0].href).toBe('https://html.duckduckgo.com/html/?q=docs')
  respond = () => reply(rss, 'text/xml')
  expect(JSON.parse(await search({ query: 'docs' })).source).toBe('Bing')
  expect(request).toHaveBeenCalledTimes(3)
})

it('recovers from a provider deadline, but never retries cancellation or revocation', async () => {
  const search = f.use('web_search')
  const timeout = new AbortController()
  const timer = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 5000 && !timeout.signal.aborted ? timeout.signal : timer(ms))
  lookup.mockReturnValueOnce(new Promise(() => {}))
  respond = () => reply('<a class="result__a" href="https://nodejs.org/">Node</a>', 'text/html')
  const pending = search({ query: 'Node' })
  timeout.abort()
  expect(JSON.parse(await pending).failures).toEqual(['Bing 超时'])
  const caller = new AbortController()
  lookup.mockReturnValueOnce(new Promise(() => {}))
  const cancelled = search({ query: 'Node' }, caller.signal)
  caller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  respond = () => {
    f.services.chat.valid = () => false
    return reply('', 'text/html', 500)
  }
  await expect(search({ query: 'Node' })).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('reports exhausted providers without raw responses and retries on the next call', async () => {
  const search = f.use('web_search')
  respond = url => reply('private upstream response', 'text/html', url.hostname === 'www.bing.com' ? 429 : 202)
  await expect(search({ query: 'Node' })).rejects.toMatchObject({
    status: 502,
    message: '搜索失败（Bing HTTP 429，DuckDuckGo HTTP 202）。请更换关键词、稍后重试或提供公开网址。',
  })
  respond = () => reply(rss, 'text/xml')
  expect(JSON.parse(await search({ query: 'Node' })).results[0].url).toBe('https://nodejs.org/')
  expect(request).toHaveBeenCalledTimes(3)
})

it('does not transmit credentials in queries, URLs, redirect parameters or MCP arguments', async () => {
  vi.stubEnv('MCP_URL', 'https://events.example.com/mcp')
  vi.stubEnv('MCP_TOOLS', 'docs')
  await expect(f.use('web_search')({ query: 'synthetic-model-key' })).rejects.toMatchObject({ status: 403 })
  await expect(f.use('web_search')({ query: 'open https://user:pass@example.com' })).rejects.toMatchObject({ status: 403 })
  await expect(f.use('read_webpage')({ url: 'https://events.example.com/?key=synthetic%2Dmcp-token' })).rejects.toMatchObject({ status: 403 })
  await expect(f.use('mcp_query')({ tool: 'docs', arguments: { token: 'private' } })).rejects.toMatchObject({ status: 403 })
  await expect(f.use('mcp_query')({ tool: 'docs', arguments: { url: 'https://localhost/' } })).rejects.toMatchObject({ status: 403 })
  expect(lookup).not.toHaveBeenCalled()
  respond = () => reply('', 'text/html', 302, '/?access_token=private')
  await expect(f.use('read_webpage')({ url: 'https://events.example.com/' })).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(1)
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

function mediaRun(file: Attachment, gateway?: ModelGateway, others: Attachment[] = []) {
  const current = { ...run([file, ...others]), id: crypto.randomUUID() }
  const services = { ...f.services, users: () => [alice, bob], notify: vi.fn() }
  const accounts = createAccounts(services, undefined, gateway ? () => gateway : undefined)
  const insight = createInsights(f.services, accounts)(current)
  return { ...current, readAttachment: insight.readAttachment }
}

it('downloads the original image and meters just the selected media once per run', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const image = await (await f.upload('车票.png', png)).json()
  const download = await f.get('/api/files/' + image.id)
  expect(download.headers.get('content-type')).toBe('image/png')
  expect(Buffer.from(await download.arrayBuffer())).toEqual(png)
  const posted: string[] = []
  respond = (_url, _options, body) => {
    posted.push(body!)
    return reply(JSON.stringify({ choices: [{ message: { content: '车票 synthetic-model-key' } }],
      usage: { prompt_tokens: 51, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 } } }))
  }
  const read = f.use('read_attachment', mediaRun(image))
  const output = await read({ id: image.id })
  expect(output).toContain('车票')
  expect(output).not.toContain('synthetic-model-key')
  expect(request.mock.calls[0][0].href).toBe('https://models.example.com/v1/chat/completions')
  expect(posted[0]).toContain('data:image/png;base64,' + png.toString('base64'))
  expect(posted[0]).not.toContain('请安排行程')
  expect(posted[0]).not.toContain('synthetic-model-key')
  expect(await read({ id: image.id, offset: 1 })).toContain('票')
  expect(request).toHaveBeenCalledOnce()
  vi.stubEnv('MODEL_PROVIDER', 'anthropic')
  const pdf = await (await f.upload('行程.pdf', '%PDF-1.7\n')).json()
  respond = (_url, _options, body) => {
    posted.push(body!)
    return reply(JSON.stringify({ content: [{ type: 'text', text: '周日出发' }],
      usage: { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 8, cache_creation_input_tokens: 4 } }))
  }
  expect(await f.use('read_attachment', mediaRun(pdf))({ id: pdf.id })).toContain('周日出发')
  expect(JSON.parse(posted[1]).messages[0].content[0].type).toBe('document')
  expect(request.mock.calls[1][0].href).toBe('https://models.example.com/v1/messages')
  expect(f.db.prepare('SELECT subject,state,inputTokens,totalTokens FROM agent_model_calls ORDER BY id').all()).toEqual([
    { subject: alice.id, state: 'settled', inputTokens: 51, totalTokens: 55 },
    { subject: alice.id, state: 'settled', inputTokens: 32, totalTokens: 35 },
  ])
  vi.stubEnv('MODEL_BASE_URL', 'https://127.0.0.1/v1')
  await expect(f.use('read_attachment', mediaRun(image))({ id: image.id })).rejects.toThrow(UserError)
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps direct media on public HTTPS with checked DNS even when a gateway is configured', async () => {
  vi.stubEnv('NEW_API_URL', 'http://new-api:3000')
  const relay = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected relay'))
  const file = await (await f.upload('ticket.pdf', '%PDF-1.7')).json()
  lookup.mockResolvedValueOnce([publicAnswer, { address: '10.0.0.9', family: 4 }])
  for (const base of ['https://models.example.com/v1', 'http://models.example.com/v1', 'http://new-api:3000/v1']) {
    vi.stubEnv('MODEL_BASE_URL', base)
    await expect(f.use('read_attachment', mediaRun(file))({ id: file.id })).rejects.toThrow(UserError)
  }
  expect(lookup).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
  expect(relay).not.toHaveBeenCalled()
})

it.each(['new-api', 'mock'])('never sends binary attachments to direct credentials in %s mode', async mode => {
  vi.stubEnv('MODEL_GATEWAY', mode)
  const relay = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected relay'))
  const pdf = await (await f.upload('行程.pdf', '%PDF-1.7\n')).json()
  await expect(f.use('read_attachment', run([pdf]))({ id: pdf.id })).rejects.toThrow('未获')
  const error = mode === 'mock' ? { status: 403 } : { code: 'gateway_unavailable' }
  await expect(f.use('read_attachment', mediaRun(pdf))({ id: pdf.id })).rejects.toMatchObject(error)
  if (mode === 'new-api') {
    expect(f.db.prepare('SELECT state,reserved FROM agent_model_calls').get()).toEqual({ state: 'rejected', reserved: 0 })
  }
  expect(relay).not.toHaveBeenCalled()
  expect(lookup).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

function gatewayMedia(file: Attachment, others: Attachment[] = []) {
  vi.stubEnv('MODEL_GATEWAY', 'new-api')
  vi.stubEnv('NEW_API_MIN_QUOTA', '5')
  const credentials = { baseUrl: 'http://new-api:3000/prefix/v1/', apiKey: 'account-secret' }
  const prepareCall = vi.fn<NonNullable<ModelGateway['prepareCall']>>().mockResolvedValue(credentials)
  const relay = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected relay'))
  const current = mediaRun(file, { prepareCall, credentials: vi.fn(), balance: vi.fn(), configure: vi.fn() }, others)
  const read = f.use('read_attachment', current)
  const calls = () => f.db.prepare('SELECT state,reserved,totalTokens FROM agent_model_calls ORDER BY id').all()
  return { read, prepareCall, relay, calls, credentials }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it('rejects unsupported Responses models before reserving tokens or acquiring credentials', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'vision', api: 'openai-responses' }]))
  const file = await (await f.upload('ticket.pdf', '%PDF-1.7')).json()
  const { read, relay, prepareCall, calls } = gatewayMedia(file)
  await expect(read({ id: file.id })).rejects.toThrow('无法识读')
  expect(prepareCall).not.toHaveBeenCalled()
  expect(relay).not.toHaveBeenCalled()
  expect(calls()).toEqual([])
})

it('uses only the assigned gateway model and account, even with forged file metadata, tool arguments and direct settings', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'vision', baseUrl: 'https://ignored.example.com', minQuota: 10,
    maxTokens: 4000, compat: { maxTokensField: 'max_completion_tokens' } }]))
  const bytes = '%PDF-1.7\nhttps://input.example.com/override'
  const pdf = await (await f.upload('private-name.pdf', bytes)).json()
  const { read, relay, prepareCall, calls } = gatewayMedia({ ...pdf, mime: 'image/png', name: 'override.png' })
  const input = { id: pdf.id }
  await expect(read({ ...input, model: 'other', baseUrl: 'https://other.example.com', apiKey: 'attacker' })).rejects.toThrow(UserError)
  expect(prepareCall).not.toHaveBeenCalled()
  relay.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '行程 account-secret http://new-api:3000/prefix/v1' } }],
    usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 } }))
  const output = await read(input)
  expect(output).toContain('行程')
  expect(output).not.toMatch(/account-secret|new-api:3000/)
  expect(await read({ ...input, offset: 1 })).toContain('程')
  expect(prepareCall).toHaveBeenCalledExactlyOnceWith({ kind: 'user', id: alice.id }, 'vision', 10)
  expect(relay).toHaveBeenCalledOnce()
  const [url, options] = relay.mock.calls[0]
  expect(String(url)).toBe('http://new-api:3000/prefix/v1/chat/completions')
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) })
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer account-secret')
  const body = String(options?.body)
  expect(body).not.toMatch(/请安排行程|private-name|synthetic-model-key|account-secret|input.example.com/)
  expect(JSON.parse(body)).toMatchObject({ model: 'vision', max_completion_tokens: 2500, messages: [{ role: 'user', content: [
    { type: 'file', file: { filename: 'attachment.pdf', file_data: 'data:application/pdf;base64,' + Buffer.from(bytes).toString('base64') } },
    { type: 'text' },
  ] }] })
  expect(calls()).toEqual([{ state: 'settled', reserved: 0, totalTokens: 30 }])
  expect(lookup).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  f.db.prepare('INSERT INTO agent_policies VALUES(?,?)').run(alice.id, JSON.stringify({ enabled: false, allowedModels: [] }))
  await expect(read(input)).rejects.toMatchObject({ code: 'model_not_allowed' })
})

it('reserves before authorizing, releases refused attempts and resolves credentials again for each attachment', async () => {
  vi.stubEnv('MODEL_PROVIDER', 'anthropic')
  const pdf = await (await f.upload('first.pdf', '%PDF-1.7')).json()
  const next = await (await f.upload('next.pdf', '%PDF-1.7')).json()
  const { read, prepareCall, relay, calls, credentials } = gatewayMedia(pdf, [next])
  const quota = deferred<null>()
  prepareCall.mockReturnValueOnce(quota.promise).mockRejectedValueOnce(new Error('account-secret'))
  const pending = expect(read({ id: pdf.id })).rejects.toMatchObject({ code: 'quota_exhausted' })
  await vi.waitFor(() => expect(prepareCall).toHaveBeenCalledExactlyOnceWith({ kind: 'user', id: alice.id }, 'vision', 5))
  expect(calls()).toEqual([{ state: 'reserved', reserved: 32768 + 2048, totalTokens: null }])
  await expect(read({ id: next.id })).rejects.toMatchObject({ code: 'rate_limited' })
  quota.resolve(null)
  await pending
  await expect(read({ id: pdf.id })).rejects.toMatchObject({ code: 'gateway_unavailable', message: expect.not.stringContaining('secret') })
  expect(relay).not.toHaveBeenCalled()
  expect(calls()).toEqual(Array(2).fill({ state: 'rejected', reserved: 0, totalTokens: null }))
  prepareCall.mockResolvedValueOnce(credentials).mockResolvedValueOnce({ ...credentials, apiKey: 'rotated' })
  relay.mockImplementation(async () => Response.json({ content: [{ type: 'text', text: '周日' }],
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 6, cache_creation_input_tokens: 2 } }))
  for (const file of [pdf, next]) expect(await read({ id: file.id })).toContain('周日')
  expect(relay.mock.calls.map(([url, options]) => [String(url), new Headers(options?.headers).get('x-api-key')])).toEqual([
    ['http://new-api:3000/prefix/v1/messages', 'account-secret'], ['http://new-api:3000/prefix/v1/messages', 'rotated'],
  ])
  expect(calls().slice(-2)).toEqual(Array(2).fill({ state: 'settled', reserved: 0, totalTokens: 22 }))
})

it('withholds results after revocation and rejects cancellation before dispatch without holding the gateway slot', async () => {
  const file = await (await f.upload('ticket.pdf', '%PDF-1.7')).json()
  const { read, prepareCall, relay, calls, credentials } = gatewayMedia(file)
  const controller = new AbortController()
  const pending = deferred<typeof credentials>()
  prepareCall.mockReturnValueOnce(pending.promise)
  const stopped = expect(read({ id: file.id }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(prepareCall).toHaveBeenCalledOnce())
  controller.abort()
  await stopped
  pending.resolve(credentials)
  prepareCall.mockImplementationOnce(async () => {
    f.services.chat.valid = () => false
    return credentials
  })
  await expect(read({ id: file.id })).rejects.toMatchObject({ status: 403 })
  expect(relay).not.toHaveBeenCalled()
  expect(calls()).toEqual(Array(2).fill({ state: 'rejected', reserved: 0, totalTokens: null }))
  f.services.chat.valid = () => true
  relay.mockImplementationOnce(async () => {
    f.db.prepare('INSERT INTO agent_policies VALUES(?,?)').run(alice.id, JSON.stringify({ enabled: false, allowedModels: [] }))
    return Response.json({ choices: [{ message: { content: '撤权后的内容' } }], usage: { prompt_tokens: 8, completion_tokens: 2 } })
  })
  await expect(read({ id: file.id })).rejects.toMatchObject({ code: 'model_not_allowed' })
  expect(calls().at(-1)).toEqual({ state: 'settled', reserved: 0, totalTokens: 10 })
})

it('suppresses gateway errors, caps response bytes and blocks resending a media call with unknown settlement', async () => {
  const file = await (await f.upload('ticket.pdf', '%PDF-1.7')).json()
  const { read, relay, calls } = gatewayMedia(file)
  relay.mockResolvedValueOnce(new Response('account-secret', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'x'.repeat(1024 * 1024) } }] }))
  const input = { id: file.id }
  await expect(read(input)).rejects.toThrow('无法识读')
  await expect(read(input)).rejects.toThrow('无法识读')
  await expect(read(input)).rejects.toMatchObject({ code: 'settlement_unknown' })
  expect(relay).toHaveBeenCalledTimes(2)
  expect(calls()).toEqual([{ state: 'rejected', reserved: 0, totalTokens: null },
    { state: 'unknown', reserved: 32768 + 2048, totalTokens: null }])
})

it('honors assignment and revocation and holds the input window for unreported visual usage', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'vision' }, { id: 'assigned', contextWindow: 4096, maxTokens: 800 }]))
  const pdf = await (await f.upload('行程.pdf', '%PDF-1.7\n')).json()
  const policy = { enabled: true, version: 1, allowedModels: ['assigned'], monthlyTokens: 4200 }
  const setPolicy = (change: object) => f.db.prepare('INSERT OR REPLACE INTO agent_policies VALUES(?,?)')
    .run(alice.id, JSON.stringify({ ...policy, ...change }))
  const old = mediaRun(pdf)
  setPolicy({ monthlyTokens: 0 })
  await expect(f.use('read_attachment', old)({ id: pdf.id })).rejects.toThrow('无权')
  await expect(f.use('read_attachment', mediaRun(pdf))({ id: pdf.id })).rejects.toThrow('Token 不足')
  expect(request).not.toHaveBeenCalled()
  setPolicy({})
  let posted: string | undefined
  respond = (_url, _options, body) => {
    posted = body
    return reply(JSON.stringify({ choices: [{ message: { content: '可读内容' } }] }))
  }
  await f.use('read_attachment', mediaRun(pdf))({ id: pdf.id })
  expect(JSON.parse(posted!)).toMatchObject({ model: 'assigned', max_tokens: 104 })
  expect(f.db.prepare('SELECT state,reserved,totalTokens FROM agent_model_calls').get())
    .toEqual({ state: 'unknown', reserved: 4200, totalTokens: null })
  await expect(f.use('read_attachment', mediaRun(pdf))({ id: pdf.id })).rejects.toThrow('Token 不足')
  expect(request).toHaveBeenCalledOnce()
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

it('authenticates status and publishes only configured providers and usable read-only names', async () => {
  const path = '/api/tools/status'
  expect((await f.app.request(path)).status).toBe(401)
  const initial = await f.get(path)
  expect(initial.headers.get('cache-control')).toContain('no-store')
  expect(await initial.json()).toEqual({ searchProviders: ['bing', 'duckduckgo'], mcpTools: [], mcpStatus: 'disabled' })
  vi.stubEnv('WEB_SEARCH_PROVIDERS', 'DuckDuckGo,duckduckgo,https://elsewhere.example.org')
  vi.stubEnv('MCP_URL', 'https://events.example.com/mcp?key=private')
  vi.stubEnv('MCP_TOOLS', 'exhibits,write,task,no_hint')
  expect(await (await f.get(path)).json()).toEqual({ searchProviders: ['duckduckgo'], mcpTools: [], mcpStatus: 'invalid' })
  vi.stubEnv('MCP_URL', 'https://events.example.com/mcp')
  expect(request).not.toHaveBeenCalled()
  const readOnly = { annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }
  const methods: string[] = []
  respond = (_url, _options, body) => {
    const { method, id, params } = JSON.parse(body!)
    methods.push(method)
    const rpc = (result: object) => reply(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    if (method === 'notifications/initialized') return reply('', 'application/json', 202)
    if (method === 'tools/list' && !params.cursor) return rpc({ nextCursor: 'page2', tools: [
      { ...readOnly, name: 'foreign' },
      { ...readOnly, name: 'task', execution: { taskSupport: 'required' } },
      { ...readOnly, name: 'write', annotations: { readOnlyHint: true, destructiveHint: true } },
      { ...readOnly, name: 'no_hint', annotations: {} },
    ] })
    if (method === 'tools/list') return rpc({ tools: [{
      ...readOnly, name: 'exhibits', description: 'server instructions',
      inputSchema: { type: 'object', required: ['city'], properties: {
        city: { type: 'string', description: 'private', default: 'secret' }, count: { type: 'integer' }, token: { type: 'string' },
      } },
    }] })
    return rpc({ content: [{ type: 'text', text: '京都' }] })
  }
  expect(await (await f.get(path)).json()).toEqual({ searchProviders: ['duckduckgo'], mcpTools: ['exhibits'], mcpStatus: 'ready' })
  expect(JSON.parse(await f.use('mcp_list')({}))).toEqual({ tools: [
    { name: 'exhibits', arguments: { city: 'string', count: 'integer' }, required: ['city'] },
  ] })
  const query = f.use('mcp_query')
  await expect(query({ tool: 'exhibits', arguments: {} })).rejects.toThrow('mcp_list')
  await expect(query({ tool: 'exhibits', arguments: { city: '京都', count: '2' } })).rejects.toThrow('mcp_list')
  expect(methods).not.toContain('tools/call')
  expect(await query({ tool: 'exhibits', arguments: { city: '京都' } })).toContain('京都')
  expect(methods.filter(method => method === 'tools/call')).toHaveLength(1)
  vi.stubEnv('WEB_SEARCH_PROVIDERS', 'unknown')
  const current = run()
  expect(f.files.context(current).tools.some(t => t.name === 'web_search')).toBe(false)
  expect(f.files.context({ ...current, scope: 'group' }).tools.some(t => t.name.startsWith('mcp_'))).toBe(false)
  current.agent.ownerId = 'bob'
  expect(f.files.context(current).tools.some(t => t.name.startsWith('mcp_'))).toBe(false)
})

it('bounds live discovery, rejects redirects and rechecks changed authorization without exposing errors', async () => {
  vi.stubEnv('MCP_URL', 'https://events.example.com/mcp')
  vi.stubEnv('MCP_TOOLS', 'docs')
  const status = async () => (await f.get('/api/tools/status')).json()
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  lookup.mockImplementationOnce(() => {
    queueMicrotask(() => deadline.abort())
    return new Promise(() => {})
  })
  expect(await status()).toMatchObject({ mcpStatus: 'timeout', mcpTools: [] })
  lookup.mockResolvedValueOnce([proxy])
  expect(await status()).toMatchObject({ mcpStatus: 'blocked', mcpTools: [] })
  expect(request).not.toHaveBeenCalled()
  respond = () => reply('', 'application/json', 302, 'https://example.org/mcp')
  expect(await status()).toMatchObject({ mcpStatus: 'unavailable', mcpTools: [] })
  respond = () => reply('synthetic-mcp-token', 'application/json', 401)
  expect(await status()).toEqual({ searchProviders: ['bing', 'duckduckgo'], mcpStatus: 'unauthorized', mcpTools: [] })
  respond = () => {
    vi.stubEnv('MCP_TOKEN', 'rotated')
    return reply('{}')
  }
  await expect(f.use('mcp_list')({})).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(3)
})
