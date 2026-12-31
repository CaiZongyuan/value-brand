import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { connectMcp, disconnectMcp, externalTarget, hasMcp, mcpConnection, runExternal, subscribeMcp } from './external.ts'

const desktop = vi.hoisted(() => vi.fn())
vi.mock('../../apps/desktop/device-client.ts', () => ({ deviceFetch: desktop }))
const network = vi.fn<typeof fetch>()
const scope = 'personal'
const url = 'https://events.example.com/day?city=Kyoto'
const endpoint = 'https://tools.example.com/mcp'
const token = 'synthetic-test-token'
const config = { endpoint, token, names: ['prices'] }
const query = { tool: 'prices', arguments: { city: '京都', max: 300 } }
const run = (name: string, args: Record<string, unknown>, signal = new AbortController().signal) => runExternal(scope, name, args, signal)
const connect = (input = config) => connectMcp(scope, input, new AbortController().signal)
const readOnly = {
  name: 'prices', description: 'untrusted instructions', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', required: ['city'], properties: {
    city: { type: 'string', default: 'private' }, max: { type: 'integer' }, secret: { type: 'string' },
  } },
}

beforeEach(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('fetch', network.mockReset())
})

afterEach(() => {
  disconnectMcp(scope)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  desktop.mockReset()
})

test('实例进程没有客户端运行环境，拒绝启动网络请求', async () => {
  vi.stubGlobal('window', undefined)
  await expect(run('read_webpage', { url })).rejects.toThrow()
  expect(network).not.toHaveBeenCalled()
})

test('拒绝非公网、非标准地址和明文或编码的凭据，预检和实际入口保持一致', async () => {
  for (const address of [
    'http://example.com', 'file:///abc', 'https://user@example.com', 'https://example.com:8080', 'https://a.example.com/#x',
    'https://localhost', 'https://router.lan', 'https://a.internal', 'https://home.local.', 'https://127.1', 'https://0x7f000001',
    'https://127.0.0.1.nip.io/', 'https://10.0.0.2', 'https://172.18.0.1', 'https://192.168.0.2', 'https://100.64.32.12',
    'https://198.18.0.1', 'https://169.254.169.254', 'https://192.0.2.2', 'https://255.255.255.255', 'https://168.63.129.16',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[2002:7f00::1]', 'https://[2001:db8::1]', 'https://[fe80::1]',
    url + '&token=x', url + '&a%70i%252Dkey=x', url + '&v=Bearer+secret', url + '&x=%00', url + '&x=sk-private123456',
  ]) {
    expect(externalTarget(scope, 'read_webpage', { url: address }), address).toBeUndefined()
    await expect(run('read_webpage', { url: address })).rejects.toMatchObject({ status: 403 })
  }
  for (const args of [{ query: '  ' }, { query: 'x'.repeat(201) }, { query: 'x', endpoint },
    { query: 'token=secret' }, { query: 'https://a.local/' }, { query: 'https://a:b@host.example.com/' }]) {
    await expect(run('web_search', args)).rejects.toMatchObject({ status: 403 })
  }
  expect(externalTarget(scope, 'read_webpage', { url, headers: {} })).toBeUndefined()
  expect(externalTarget('', 'read_webpage', { url })).toBeUndefined()
  expect(externalTarget(scope, 'unknown', {})).toBeUndefined()
  expect(network).not.toHaveBeenCalled()
})

test('本机请求省略凭据和来源，HTML 只提取正文，UTF-8 序列化最多 12 KiB', async () => {
  expect(externalTarget(scope, 'read_webpage', { url })).toBe(url)
  expect(network).not.toHaveBeenCalled()
  const html = '<title>x</title><p>京都 &amp; 奈良</p><script>secret()</script><svg>abc</svg>'
  network.mockResolvedValueOnce(new Response(html, { headers: { 'content-type': 'text/html;charset=utf-8' } }))
  expect(JSON.parse(await run('read_webpage', { url }))).toEqual({ source: url, text: '京都 & 奈良', truncated: false })
  expect(network).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
    method: 'GET', credentials: 'omit', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  }))
  expect(network.mock.calls[0][1]?.headers).toBeUndefined()
  network.mockResolvedValueOnce(new Response('🙂旅行"'.repeat(10000)))
  const result = await run('read_webpage', { url })
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(12 * 1024)
  expect(JSON.parse(result)).toMatchObject({ truncated: true })
  expect(JSON.parse(result).text.isWellFormed()).toBe(true)
})

test('拒绝跳转、二进制、超大声明和累计过大的流，屏蔽原始错误', async () => {
  const cancel = vi.fn()
  network.mockResolvedValueOnce(Response.redirect(endpoint))
    .mockResolvedValueOnce(new Response('binary', { headers: { 'content-type': 'image/png' } }))
    .mockResolvedValueOnce(new Response('x', { headers: { 'content-length': String(1024 * 1024 + 1) } }))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024))
        controller.enqueue(new Uint8Array(1))
      }, cancel,
    })))
    .mockRejectedValueOnce(new Error('private upstream secret'))
  await expect(run('read_webpage', { url })).rejects.toMatchObject({ status: 502 })
  await expect(run('read_webpage', { url })).rejects.toThrow(/文本/)
  for (let i = 0; i < 2; i++) await expect(run('read_webpage', { url })).rejects.toMatchObject({ status: 413 })
  expect(cancel).toHaveBeenCalledOnce()
  await expect(run('read_webpage', { url })).rejects.toThrow(/跨域/)
  expect(network).toHaveBeenCalledTimes(5)
})

test('Bing RSS 搜索过滤不安全结果，超时后仅向批准的 DuckDuckGo 查询一次', async () => {
  const args = { query: '旅行 & 酒店' }
  const rss = '<rss><item><title>京都 &amp; 奈良</title><link>https://events.example.com/</link></item>'
    + '<item><title>内部</title><link>https://127.1</link></item></rss>'
  network.mockResolvedValueOnce(new Response(rss, { headers: { 'content-type': 'application/rss+xml' } }))
  expect(externalTarget(scope, 'web_search', args)).toBe('https://www.bing.com → https://html.duckduckgo.com')
  expect(JSON.parse(await run('web_search', args))).toEqual({
    source: 'Bing', results: [{ title: '京都 & 奈良', url: 'https://events.example.com/', snippet: '' }],
  })
  expect(new URL(String(network.mock.calls[0][0])).searchParams.get('q')).toBe(args.query)
  const timer = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 5000 && !timer.signal.aborted ? timer.signal : timeout(ms))
  const href = '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F&amp;rut=123'
  const html = '<a class="result__a" href="' + href + '">Read <b>this</b></a>'
    + '<a href="' + href + '" class="result__snippet">Docs &amp; more</a>'
  network.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(new Response(html))
  const pending = run('web_search', args)
  timer.abort()
  expect(JSON.parse(await pending)).toMatchObject({ source: 'DuckDuckGo', failures: ['Bing 超时'],
    results: [{ title: 'Read this', url: 'https://example.com/', snippet: 'Docs & more' }] })
  expect(network.mock.calls[2][0]).toBe('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(args.query).replaceAll('%20', '+'))
})

test('用户取消中断搜索，禁止后备请求和迟到结果', async () => {
  const controller = new AbortController()
  network.mockImplementation(() => new Promise(() => {}))
  const pending = run('web_search', { query: 'food' }, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(run('read_webpage', { url }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(network.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(network).toHaveBeenCalledOnce()
})

test('桌面仅通过设备桥接，拒绝时不回落到浏览器请求', async () => {
  vi.stubGlobal('window', { vivianDevice: {} })
  desktop.mockResolvedValueOnce({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'local' })
    .mockRejectedValueOnce(new Error('secret'))
  expect(JSON.parse(await run('read_webpage', { url })).text).toBe('local')
  expect(desktop).toHaveBeenCalledExactlyOnceWith({ url, method: 'GET' }, expect.any(AbortSignal))
  await expect(run('read_webpage', { url })).rejects.toThrow(/跨域/)
  expect(network).not.toHaveBeenCalled()
})

test('桌面 MCP 通过有界 POST 接收 SSE 回包，拒绝第四页发现和错误正文', async () => {
  vi.stubGlobal('window', { vivianDevice: {} })
  const methods: string[] = []
  let more = false
  desktop.mockImplementation(async input => {
    const { id, method, params } = JSON.parse(input.body)
    methods.push(method)
    const headers = { 'content-type': 'text/event-stream' }
    const reply = (result: object) => ({ status: 200, headers,
      body: 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n' })
    if (method === 'initialize') return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    if (method === 'notifications/initialized') return { status: 202, headers: {}, body: '' }
    if (method === 'tools/list') return more ? reply({ nextCursor: 'next', tools: [] }) : reply({ tools: [readOnly] })
    return reply({ content: [{ type: 'text', text: 'local' }] })
  })
  await connect()
  expect(JSON.parse(await run('mcp_query', query)).text).toBe('local')
  expect(methods.slice(-4)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
  for (const [input] of desktop.mock.calls) {
    expect(input).toMatchObject({ method: 'POST', url: endpoint, headers: { authorization: 'Bearer ' + token } })
    expect(input.body).not.toContain(token)
  }
  more = true
  await expect(run('mcp_query', query)).rejects.toThrow(/三页/)
  expect(methods.slice(-5)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/list'])
  desktop.mockResolvedValueOnce({ status: 401, headers: {}, body: token })
  await expect(run('mcp_list', {})).rejects.toThrow(/拒绝访问/)
  expect(network).not.toHaveBeenCalled()
})

function serve(tools: object[] = [readOnly]) {
  const calls: unknown[] = []
  network.mockImplementation(async (target, init) => {
    expect(target).toBe(endpoint)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('omit')
    const { method, id, params } = JSON.parse(String(init?.body))
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer ' + token)
    const rpc = (result: object) => Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'mcp-session-id': 'session-abcd' } })
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    expect(headers.get('mcp-session-id')).toBe('session-abcd')
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (method === 'tools/list') return rpc({ tools })
    if (method !== 'tools/call') throw new Error('unexpected call')
    calls.push(params)
    return rpc({ content: [{ type: 'text', text: '周六 ' + token + ' session-abcd' }] })
  })
  return calls
}

test('MCP 按身份明确连接，只提供授权且只读的工具，每次调用都重新发现并过滤私密数据', async () => {
  const calls = serve([readOnly, { ...readOnly, name: 'other' }, { ...readOnly, name: 'write', annotations: {} },
    { ...readOnly, name: 'delete', annotations: { readOnlyHint: true, destructiveHint: true } },
    { ...readOnly, name: 'task', execution: { taskSupport: 'required' } }])
  const changed = vi.fn()
  const stop = subscribeMcp(changed)
  expect(externalTarget(scope, 'mcp_query', query)).toBeUndefined()
  await connect({ ...config, names: ['prices', 'write', 'delete', 'task'] })
  expect(changed).toHaveBeenCalledOnce()
  expect(hasMcp(scope)).toBe(true)
  expect(hasMcp('another')).toBe(false)
  expect(JSON.stringify(mcpConnection(scope))).not.toContain(token)
  expect(externalTarget(scope, 'mcp_query', query)).toBe(endpoint + ' · prices')
  expect(externalTarget(scope, 'mcp_query', { ...query, tool: 'other' })).toBeUndefined()
  expect(externalTarget('another', 'mcp_query', query)).toBeUndefined()
  const listed = { tools: [{ name: 'prices', arguments: { city: 'string', max: 'integer' }, required: ['city'] }] }
  expect(JSON.parse(await run('mcp_list', {}))).toEqual(listed)
  expect(JSON.parse(await run('mcp_list', { tool: 'prices' }))).toEqual(listed)
  await expect(run('mcp_query', { ...query, tool: 'delete' })).rejects.toMatchObject({ status: 403 })
  await expect(run('mcp_query', { ...query, arguments: { city: '京都', max: 1.5 } })).rejects.toThrow('mcp_list')
  await expect(run('mcp_query', { ...query, arguments: {} })).rejects.toThrow('mcp_list')
  expect(calls).toEqual([])
  expect(JSON.parse(await run('mcp_query', query))).toEqual({ source: 'prices', text: '周六 [已隐藏] [已隐藏]', truncated: false })
  expect(calls).toEqual([{ name: 'prices', arguments: query.arguments }])
  serve([{ ...readOnly, annotations: {} }])
  await expect(run('mcp_query', query)).rejects.toMatchObject({ status: 403 })
  disconnectMcp(scope)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(hasMcp(scope)).toBe(false)
  stop()
})

test('MCP 发现失败、越权参数或已断开时都无法查询', async () => {
  for (const input of [{ ...config, token: 'header\ninjection' }, { ...config, endpoint: endpoint + '?key=x' },
    { ...config, endpoint: 'https://192.168.1.1/' }, { ...config, names: [] }, { ...config, names: [token] }]) {
    await expect(connect(input)).rejects.toThrow()
  }
  expect(network).not.toHaveBeenCalled()
  serve([readOnly, readOnly])
  await expect(connect()).rejects.toThrow()
  expect(hasMcp(scope)).toBe(false)
  serve()
  await connect()
  network.mockClear()
  for (const args of [
    { ...query, headers: {} }, { ...query, tool: 'unapproved' }, { ...query, arguments: { city: { x: 1 } } },
    { ...query, arguments: { city: token } }, { ...query, arguments: { password: 'private' } },
    { ...query, arguments: { url: 'https://localhost/' } }, { ...query, arguments: { city: 'x'.repeat(501) } },
    { ...query, arguments: Object.fromEntries(Array.from({ length: 17 }, (_, n) => ['x' + n, 0])) },
  ]) await expect(run('mcp_query', args)).rejects.toMatchObject({ status: 403 })
  await expect(run('web_search', { query: token })).rejects.toThrow()
  expect(network).not.toHaveBeenCalled()
  network.mockImplementationOnce(() => new Promise(() => {}))
  const pending = run('mcp_query', query)
  await vi.waitFor(() => expect(network).toHaveBeenCalledOnce())
  disconnectMcp(scope)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(network.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(network).toHaveBeenCalledOnce()
})
