import { afterEach, expect, test, vi } from 'vitest'
import type { ServerInfo, Session } from '../../client-runtime'
import { appRequest, instanceHost, personalHost } from './client'

const server = 'https://demo.example.test'
const session: Session = { token: 'local', server, serverId: 'sample', user: { id: 'alice', name: 'Alice', role: 'user', email: 'a@example.test' } }
const info: ServerInfo = { id: 'sample', name: 'Example', version: 1, community: false, development: true, realtime: null, model: null }
const ready = { ...info, capabilities: { widgetModel: true } }
const ndjson = { 'Content-Type': 'application/x-ndjson; charset=utf-8' }

afterEach(() => vi.unstubAllGlobals())

test('only deliberate app requests open the local editor', () => {
  for (const text of ['帮我做一个旅行预算计算器', '做一个轻应用，记录睡眠', 'Build a running app', '帮我写个小程序', '帮我做一个记账应用', '给我开发一款健身 App']) {
    expect(appRequest(text)).toBe(text)
  }
  for (const text of ['不要做一个计算器', '怎么开发一个小程序？', '制作轻应用只有四个示例，为什么？', '你能介绍一下制作轻应用的功能吗？', 'What do I pack for a trip?', '给我做一份出行清单', '/application', 'How can I build an app?']) {
    expect(appRequest(text)).toBeUndefined()
  }
  expect(appRequest('/app')).toBe('')
  expect(appRequest('/app  记录咖啡开支')).toBe('记录咖啡开支')
})

test('uses the shared creation intent and keeps explicit runtime commands for the project selector', () => {
  for (const text of ['做一个带休息倒计时的健身教练', '做个旅行记账本', 'I need a habit tracker', '/web  hello', '/react', '/plugin test']) {
    expect(appRequest('  ' + text + '  ')).toBe(text)
  }
  expect(appRequest('  /APP   record workout  ')).toBe('record workout')
  for (const text of ['再记一笔', '你做的应用怎么用', '加上多人分账', 'Don’t make an app', '/reactive build an app']) {
    expect(appRequest(text)).toBeUndefined()
  }
})

test('the instance advertises development, collaboration, watches, sync and appointments separately', async () => {
  const api = vi.fn().mockResolvedValue({ text: 'ok' })
  const legacy = instanceHost('demo', session, { ...info, capabilities: { projectFunctions: true, widgetPlugins: true } }, api)
  expect(legacy.develop).toBeUndefined()
  expect(legacy.collaborative).toBe(false)
  expect(legacy).toMatchObject({ projectSync: false, communityAppointments: false })
  const capabilities = { widgetModel: true, lightSpaces: true, lightWatches: true, projectSync: true, communityAppointments: true }
  const host = instanceHost('demo', session, { ...info, capabilities }, api)
  expect(host).toMatchObject({ projectSync: true, communityAppointments: true, collaborative: true, watches: true })
  const signal = new AbortController().signal
  expect(api).not.toHaveBeenCalled()
  await expect(host.develop!('Make a widget',signal)).resolves.toBe('ok')
  await expect(host.model!('Explain this',signal)).resolves.toBe('ok')
  expect(api.mock.calls.map(([url, options]) => [url,JSON.parse(options.body),options.signal])).toEqual([
    [expect.stringMatching(/^\/api\/light-apps\/model\?requestId=.+/), { purpose: 'develop', prompt: 'Make a widget' }, signal],
    [expect.stringMatching(/^\/api\/light-apps\/model\?requestId=.+/), { purpose: 'ask', prompt: 'Explain this' }, signal],
  ])
})

test('a lost widget response reuses its private request identifier across reconnect, then starts a fresh call', async () => {
  const ids = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => ids.get(key), setItem: (key: string, value: string) => ids.set(key, value),
    removeItem: (key: string) => ids.delete(key) })
  const api = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue({ text: 'ok' })
  const send = () => instanceHost('demo', session, ready, api).develop!('private-source', new AbortController().signal)
  await expect(send()).rejects.toThrow('lost')
  expect(JSON.stringify([...ids])).not.toContain('private-source')
  expect(ids.size).toBe(1)
  expect(await send()).toBe('ok')
  expect(ids.size).toBe(0)
  expect(await send()).toBe('ok')
  const [first, retry, next] = api.mock.calls.map(([path]) => path)
  expect(retry).toBe(first)
  expect(next).not.toBe(first)
})

test('the authenticated developer receives counts before completion across split lines and split UTF-8', async () => {
  const api = vi.fn()
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller } })
  const request = vi.fn().mockResolvedValue(new Response(body, { headers: ndjson }))
  vi.stubGlobal('fetch', request)
  const signal = new AbortController().signal
  const progress = vi.fn()
  const pending = instanceHost('demo', session, ready, api).develop!('太简单了', signal, progress)
  source.enqueue(Buffer.from('{"charac'))
  source.enqueue(Buffer.from('ters":1}\n{"characters":3}\r\n'))
  await vi.waitFor(() => expect(progress.mock.calls).toEqual([[1], [3]]))
  const final = Buffer.from('{"text":"你好🌸"}\n')
  source.enqueue(final.subarray(0, 11))
  source.enqueue(final.subarray(11))
  source.close()
  await expect(pending).resolves.toBe('你好🌸')
  expect(progress.mock.calls).toEqual([[1], [3]])
  expect(api).not.toHaveBeenCalled()
  const [url, init] = request.mock.calls[0]
  expect(url).toContain(server + '/api/light-apps/model?requestId=')
  expect(init).toMatchObject({ signal, method: 'POST', cache: 'no-store', redirect: 'error' })
  expect(init.headers.get('Accept')).toContain('application/x-ndjson')
  expect(init.headers.get('X-Expected-User')).toBe(session.user.id)
  expect(init.headers.get('Authorization')).toBe('Bearer ' + session.token)
  expect(JSON.parse(init.body)).toEqual({ purpose: 'develop', prompt: '太简单了' })
})

test('a legacy JSON reply reports its final size without a second generation request', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ text: '应用🌸' }))
    .mockResolvedValueOnce(Response.json({ error: '今日剩余额度不足' }, { status: 429 }))
  vi.stubGlobal('fetch', request)
  const host = instanceHost('demo', session, ready, vi.fn())
  const signal = new AbortController().signal
  const progress = vi.fn()
  await expect(host.develop!('edit', signal, progress)).resolves.toBe('应用🌸')
  expect(progress.mock.calls).toEqual([[3]])
  expect(request).toHaveBeenCalledOnce()
  await expect(host.develop!('edit', signal, progress)).rejects.toMatchObject({ message: '今日剩余额度不足', status: 429 })
  expect(request).toHaveBeenCalledTimes(2)
})

test('an interrupted, invalid or refused stream never succeeds with a partial document or retries', async () => {
  const prefix = '{"characters":5}\n'
  const request = vi.fn().mockResolvedValueOnce(new Response(prefix, { headers: ndjson }))
    .mockResolvedValueOnce(new Response(prefix + 'private-fragment', { headers: ndjson }))
    .mockResolvedValueOnce(new Response(prefix + '{"error":"模型达到输出上限","status":422}\n', { headers: ndjson }))
  vi.stubGlobal('fetch', request)
  const host = instanceHost('demo', session, ready, vi.fn())
  const generate = () => host.develop!('edit', new AbortController().signal, vi.fn())
  await expect(generate()).rejects.toThrow(/中断/)
  await expect(generate()).rejects.toThrow(/格式异常/)
  await expect(generate()).rejects.toMatchObject({ message: '模型达到输出上限', status: 422 })
  expect(request).toHaveBeenCalledTimes(3)
})

test('stopping progress cancels the pending response reader', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('{"characters":5}\n')) }, cancel,
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: ndjson })))
  const host = instanceHost('demo', session, ready, vi.fn())
  const stop = new AbortController()
  await expect(host.develop!('edit', stop.signal, () => stop.abort())).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
})

test('direct model requests include only explicitly supplied material and no previous personal messages', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' } }] }))
  vi.stubGlobal('fetch', request)
  const host = personalHost('alice', {
    config: { provider: 'openai', model: 'model', baseUrl: 'https://provider.test/chat/completions' },
    turns: [{id: 'private', prompt: 'Secret note', answer: 'Private answer'}], secret: 'fake-secret-key',
  })
  const signal = new AbortController().signal
  expect(personalHost('alice').model).toBeUndefined()
  expect(host.api).toBeUndefined()
  await expect(host.develop!('Create a travel checklist app',signal)).resolves.toBe('ok')
  expect(JSON.parse(request.mock.calls[0][1].body).messages).toEqual([{role: 'user', content:'Create a travel checklist app'}])
  await expect(host.model!('fake-secret-key',signal)).rejects.toThrow()
  expect(request).toHaveBeenCalledOnce()
})

test('a direct model reports real progress and surfaces truncation without disclosing a key or unfinished app', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller } })
  const request = vi.fn().mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'private-partial' }, finish_reason: 'length' }] }))
    .mockResolvedValueOnce(new Response('private-error', { status: 401 }))
  vi.stubGlobal('fetch', request)
  const host = personalHost('alice', {
    config: { provider: 'openai', model: 'model', baseUrl: 'https://provider.test/chat/completions' },
    turns: [], secret: 'fake-secret-key',
  })
  const signal = new AbortController().signal
  const progress = vi.fn()
  const pending = host.develop!('edit', signal, progress)
  source.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"你🌸"}}]}\n\n'))
  await vi.waitFor(() => expect(progress.mock.calls).toEqual([[2]]))
  source.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"fake-secret-key"}}]}\n\ndata: [DONE]\n\n'))
  source.close()
  await expect(pending).resolves.toBe('你🌸•••')
  expect(progress.mock.calls).toEqual([[2], [17]])
  await expect(host.develop!('edit', signal, progress)).rejects.toThrow(/输出上限/)
  await expect(host.develop!('edit', signal, progress)).rejects.toThrow(/认证失败/)
  expect(request).toHaveBeenCalledTimes(3)
})

test('rechecking a legacy server requires the same instance and sends no draft', async () => {
  const api = vi.fn()
  const host = instanceHost('demo', session, info, api)
  const signal = new AbortController().signal
  api.mockResolvedValueOnce(info).mockResolvedValueOnce({ ...ready, id: 'another' }).mockResolvedValueOnce(ready)
  await expect(host.recheckModel!(signal)).rejects.toThrow(/升级/)
  await expect(host.recheckModel!(signal)).rejects.toThrow(/变更/)
  const connected = await host.recheckModel!(signal)
  expect(connected.modelLabel).toBe(server)
  expect(api.mock.calls).toEqual(Array(3).fill(['/api/server-info', { signal, cache: 'no-store' }]))
  api.mockResolvedValueOnce({ text: 'ready' })
  await expect(connected.develop('request', signal)).resolves.toBe('ready')
})
