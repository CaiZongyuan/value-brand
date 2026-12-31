import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { QuickJS } from 'quickjs-wasi'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApplication } from '../../apps/server/application.ts'
import { jsonPost } from '../contracts/index.ts'
import { widgetProtocol } from '../light-apps/widgets/protocol.ts'
import * as gateway from '../new-api/index.ts'

const path = '/api/light-apps/model'
const ask = { purpose: 'ask', prompt: 'private-question' }
const develop = { purpose: 'develop', prompt: widgetProtocol + '\n修改 <title>private-source</title>' }
const upstream = vi.fn<typeof fetch>()
const send = globalThis.fetch
const sse = { 'Content-Type': 'text/event-stream' }

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('MODULES', 'empty')
  vi.stubEnv('BETTER_AUTH_SECRET', '')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('CENTRIFUGO_API_KEY', '')
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  vi.stubEnv('MODEL_API_KEY', 'private-direct-key')
  vi.stubEnv('MODEL_ID', 'fast')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', cost: { input: 2, output: 5, requestUsd: 0.001 } }]))
  vi.stubGlobal('fetch', upstream.mockReset())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function server() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-widget-'))
  onTestFinished(() => dir.remove())
  const { app, services, close } = await createApplication(dir.path, false)
  const { db } = services
  onTestFinished(async () => { if (db.isOpen) await close() })
  const login = await app.request('/api/login', jsonPost({ email: 'user1@example.test', password: '123qwe' }))
  expect(login.status).toBe(200)
  const { token, user } = await login.json()
  const headers = { authorization: 'Bearer ' + token, 'X-Expected-User': user.id, 'Content-Type': 'application/json' }
  async function post(body: unknown, status = 200, signal?: AbortSignal) {
    const response = await app.request(path, { ...jsonPost(body), headers, signal })
    expect(response.status).toBe(status)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const data = await response.json()
    if (!response.ok) {
      expect(data).toEqual({ error: expect.any(String) })
      expect(data.error).not.toMatch(/private-|https?:/)
    }
    return data
  }
  function policy(overrides: object) {
    const policy = { enabled: true, version: 1, monthlyTokens: null, allowedModels: ['fast'], ...overrides }
    db.prepare('INSERT OR REPLACE INTO agent_policies VALUES(?,?)').run(user.id, JSON.stringify(policy))
  }
  function privateStorage() {
    for (const table of ['chat_messages', 'chat_runs', 'personal_entries', 'agent_runs', 'agent_round_content']) {
      expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, table).toBe(0)
    }
    expect(readdirSync(join(dir.path, 'agent'))).toEqual([])
    for (const file of readdirSync(dir.path).filter(name => name.startsWith('app.sqlite'))) {
      expect(readFileSync(join(dir.path, file)).includes('private-'), file).toBe(false)
    }
  }
  const calls = () => db.prepare('SELECT * FROM agent_model_calls ORDER BY id').all()
  return { app, user, headers, post, policy, calls, privateStorage, close, dir: dir.path }
}

function completion(content = 'private-result', finish_reason = 'stop') {
  const delta = { reasoning_content: 'private-thinking', content }
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
  return [{ choices: [{ index: 0, delta, finish_reason }] }, { choices: [], usage }]
    .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n'
}

test('requires the signed-in account and a bounded, strict JSON request before billing', async () => {
  const { app, post, headers, calls } = await server()
  expect((await app.request(path, jsonPost(ask))).status).toBe(401)
  const wrong = { ...headers, 'X-Expected-User': 'other' }
  expect((await app.request(path, { ...jsonPost(ask), headers: wrong })).status).toBe(401)
  expect((await app.request(path, { method: 'POST', headers, body: '{' })).status).toBe(400)
  await post({ ...ask, purpose: 'chat' }, 400)
  await post({ ...ask, prompt: '  ' }, 400)
  await post({ ...ask, model: 'other' }, 400)
  await post({ ...ask, prompt: '界'.repeat(56_000) }, 413)
  await post({ ...ask, extra: 'x'.repeat(200_000) }, 413)
  expect(calls()).toEqual([])
  expect(upstream).not.toHaveBeenCalled()
})

test('runs all three development examples in QuickJS and meters the mock plugin response locally', async () => {
  vi.stubEnv('MODEL_GATEWAY', 'mock')
  const { post, calls, privateStorage } = await server()
  const wasm = readFileSync(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))
  async function run(prompt: string, markup: string, input: string) {
    const { text } = await post({ purpose: 'develop',
      prompt: widgetProtocol + ' Different client revision. Example: calculator.\n' + JSON.stringify({ request: prompt }),
    })
    expect(text).toMatch(/^<title>[^<]+<\/title>/)
    expect(text).toContain('开发示例')
    expect(text).toContain(markup)
    const scripts = [...text.matchAll(/<script>([\s\S]+?)<\/script>/g)]
    expect(scripts).toHaveLength(1)
    using vm = await QuickJS.create({ wasm })
    using result = vm.evalCode([scripts[0][1], 'const s = {}', 'update(s, {type:"init"})', input, 's'].join('\n'))
    return vm.dump(result)
  }
  expect(await run('四则计算器', '运算<select', 's.op = "/"; update(s, {type:"input"})')).toMatchObject({ result: 4 })
  expect(await run('图表', '<progress', 's.reading = "99"; update(s, {type:"init"})')).toMatchObject({ reading: '99', exercise: '45' })
  expect(await run('登记表单', '保存到本机', 's.name = "小夏"; update(s, {type:"action", name:"save"})')).toMatchObject({ saved: '小夏' })
  expect(await post(ask)).toEqual({ text: '【开发示例 · 回显】private-question' })
  expect(calls()).toHaveLength(4)
  expect(calls().every(row => row.state === 'settled' && Number(row.totalTokens) > 0)).toBe(true)
  expect(upstream).not.toHaveBeenCalled()
  privateStorage()
})

test('sends only approved material to a loopback upstream and bills the selected model without archiving', async () => {
  let payload = ''
  let authorization: string | undefined
  await using local = createServer(async (req, res) => {
    authorization = req.headers.authorization
    for await (const chunk of req) payload += chunk
    res.writeHead(200, sse)
    res.end(completion('<title>private-result</title>'))
  })
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  const address = local.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback port')
  const base = 'http://127.0.0.1:' + address.port + '/v1'
  vi.stubEnv('MODEL_BASE_URL', base)
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([
    { id: 'fast' }, { id: 'chosen', levels: ['off', 'low'], cost: { input: 2, output: 5, requestUsd: 0.001 } },
  ]))
  const { app, policy, user, headers, post, calls, privateStorage } = await server()
  policy({ allowedModels: ['fast', 'chosen'], monthlyBudgetMicros: 12_000 })
  const settings = '/api/agent/settings'
  const preference = { model: 'chosen', reasoning: 'low' }
  expect((await app.request(settings, { ...jsonPost(preference), headers })).status).toBe(200)
  upstream.mockImplementationOnce((url, init) => {
    if (String(url) !== base + '/chat/completions') throw new Error('unexpected destination')
    return send(url, init)
  })
  expect(await post(develop)).toEqual({ text: '<title>private-result</title>' })
  expect(authorization).toBe('Bearer private-direct-key')
  const data = JSON.parse(payload)
  expect(data).toMatchObject({ model: 'chosen', reasoning_effort: 'low', stream: true })
  expect(data.messages).toEqual([{ role: 'system', content: expect.stringContaining('HTML') }, { role: 'user', content: develop.prompt }])
  expect(data.tools).toBeUndefined()
  expect(data.max_tokens).toBeGreaterThan(0)
  expect(data.max_tokens).toBeLessThan(2200)
  expect(calls()).toMatchObject([{ subject: user.id, turn: 'widget:develop', state: 'settled', totalTokens: 30,
    costMicros: 1090, reserved: 0, reservedMicros: 0 }])
  expect(await (await app.request(settings, { headers })).json()).toMatchObject({ usedTokens: 30, usedMicros: 1090 })
  policy({ monthlyTokens: 30 })
  await post(ask, 429)
  policy({ enabled: false })
  await post(ask, 403)
  expect(upstream).toHaveBeenCalledOnce()
  privateStorage()
})

test('keeps Responses reasoning summaries, signatures and source material out of storage', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', api: 'openai-responses', levels: ['low'] }]))
  const { post, calls, privateStorage } = await server()
  const reasoning = { type: 'reasoning', id: 'r', encrypted_content: 'private-signature',
    summary: [{ type: 'summary_text', text: 'private-summary' }] }
  const message = { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'private-answer' }] }
  const events = [
    { type: 'response.output_item.added', item: { type: 'reasoning', id: 'r' }, output_index: 0 },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'private-delta' },
    { type: 'response.output_item.done', item: reasoning, output_index: 0 },
    { type: 'response.output_item.done', item: message, output_index: 1 },
    { type: 'response.completed', response: { status: 'completed', output: [reasoning, message],
      usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21 } } },
  ]
  const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
  upstream.mockResolvedValueOnce(new Response(body, { headers: sse }))
  expect(await post(develop)).toEqual({ text: 'private-answer' })
  expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({ store: false })
  expect(calls()).toMatchObject([{ state: 'settled', totalTokens: 21 }])
  privateStorage()
})

test('New API checks live quota, rejects preflight failures and uses only account credentials', async () => {
  vi.stubEnv('MODEL_GATEWAY', 'new-api')
  vi.stubEnv('NEW_API_MIN_QUOTA', '5')
  vi.stubEnv('NEW_API_URL', 'http://127.0.0.1:9000')
  const balance = vi.fn(async () => 10).mockResolvedValueOnce(4)
  const credentials = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:9001/v1', apiKey: 'private-gateway-key' }))
  vi.spyOn(gateway, 'openNewApi').mockReturnValue({ balance, credentials, configure: vi.fn() })
  const { user, post, calls, privateStorage } = await server()
  await post(ask, 429)
  expect(credentials).not.toHaveBeenCalled()
  credentials.mockRejectedValueOnce(new Error('private-gateway-error'))
  await post(ask, 503)
  const client = new AbortController()
  let finish!: (value: { apiKey: string; baseUrl: string }) => void
  credentials.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = post(ask, 499, client.signal)
  await vi.waitFor(() => expect(credentials).toHaveBeenCalledTimes(2))
  await post(ask, 429)
  client.abort()
  await pending
  finish({ baseUrl: 'http://127.0.0.1:9001/v1', apiKey: 'private-stale-key' })
  expect(upstream).not.toHaveBeenCalled()
  upstream.mockResolvedValueOnce(new Response(completion(), { headers: sse }))
  expect(await post(ask)).toEqual({ text: 'private-result' })
  expect(credentials).toHaveBeenLastCalledWith({ id: user.id, kind: 'user' }, 'fast')
  const [url, init] = upstream.mock.calls[0]
  expect(String(url)).toBe('http://127.0.0.1:9001/v1/chat/completions')
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-gateway-key')
  expect(calls()).toMatchObject([
    { state: 'rejected', reserved: 0, reservedMicros: 0 },
    { state: 'rejected', reserved: 0, reservedMicros: 0 },
    { state: 'rejected', reserved: 0, reservedMicros: 0 },
    { state: 'settled', costMicros: 1090, turn: 'widget:ask' },
  ])
  privateStorage()
})

test('sanitizes provider refusals, rejects truncated or empty replies and retains ambiguous charges', async () => {
  const { post, calls, privateStorage } = await server()
  upstream.mockResolvedValueOnce(new Response('private-key private-question', { status: 401 }))
    .mockResolvedValueOnce(new Response(completion('private-incomplete', 'length'), { headers: sse }))
    .mockResolvedValueOnce(new Response(completion(''), { headers: sse }))
    .mockRejectedValueOnce(new Error('private-network-error'))
  await post(ask, 502)
  await post(develop, 422)
  await post(ask, 502)
  await post(ask, 502)
  expect(calls()).toMatchObject([{ state: 'rejected', reserved: 0 }, { state: 'settled' }, { state: 'settled' }, { state: 'unknown' }])
  expect(Number(calls().at(-1)?.reserved)).toBeGreaterThan(0)
  expect(upstream).toHaveBeenCalledTimes(4)
  privateStorage()
})

test('limits concurrent calls, propagates cancellation, releases slots and rechecks the session on delivery', async () => {
  const { app, headers, post, calls, privateStorage } = await server()
  upstream.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('private-cancel', 'AbortError')))
  }))
  const client = new AbortController()
  const pending = Promise.all(Array.from({ length: 4 }, () => post(ask, 499, client.signal)))
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(4))
  expect(calls().every(row => row.state === 'reserved')).toBe(true)
  await post(ask, 429)
  client.abort()
  await pending
  expect(calls().every(row => row.state === 'unknown')).toBe(true)
  upstream.mockImplementationOnce(async () => {
    await app.request('/api/logout', { method: 'POST', headers })
    return new Response(completion(), { headers: sse })
  })
  await post(ask, 401)
  expect(calls().at(-1)).toMatchObject({ state: 'settled', totalTokens: 30 })
  privateStorage()
})

test('shuts down the active widget stream before closing SQLite', async () => {
  const { post, close, dir } = await server()
  upstream.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('private-stop', 'AbortError')))
  }))
  const pending = post(develop, 503)
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce())
  await close()
  await pending
  expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(true)
  using reopened = new DatabaseSync(join(dir, 'app.sqlite'), { readOnly: true })
  expect(reopened.prepare('SELECT state, reserved FROM agent_model_calls').get()).toMatchObject({
    state: 'unknown', reserved: expect.any(Number),
  })
})
