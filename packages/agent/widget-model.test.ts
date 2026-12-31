import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { QuickJS } from 'quickjs-wasi'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApplication } from '../../apps/server/application.ts'
import { modelLines } from '../client-runtime/personal.ts'
import { jsonPost } from '../contracts/index.ts'
import type { AccountReport } from '../contracts/agent.ts'
import type { DirectSettings, PendingModelCall } from '../contracts/gateway.ts'
import { widgetProtocol } from '../light-apps/widgets/protocol.ts'
import { loadCatalog } from '../model-gateway/catalog.ts'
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

async function server(existing?: string) {
  const temp = existing ? undefined : mkdtempDisposableSync(join(tmpdir(), 'fioly-widget-'))
  if (temp) onTestFinished(() => temp.remove())
  const dir = { path: existing ?? temp!.path }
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
  async function stream() {
    const response = await app.request(path, {
      ...jsonPost(develop), headers: { ...headers, Accept: 'application/x-ndjson, application/json' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/x-ndjson')
    expect(response.headers.get('cache-control')).toBe('no-store')
    return response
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
      const data = readFileSync(join(dir.path, file))
      expect(data.includes('private-') || data.includes('provider-secret'), file).toBe(false)
    }
  }
  const calls = () => db.prepare('SELECT * FROM agent_model_calls ORDER BY id').all()
  async function administrator() {
    const login = await app.request('/api/login', jsonPost({ email: 'admin@example.test', password: '123qwe' }))
    const { token } = await login.json()
    return async <T = unknown>(route: string, body?: object, status = 200): Promise<T> => {
      const response = await app.request('/api/admin/' + route, {
        ...(body && jsonPost(body)), headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      })
      const text = await response.text()
      expect(text).not.toMatch(/private-|credential|apiKey|provider-secret/)
      expect(response.status, text).toBe(status)
      return JSON.parse(text)
    }
  }
  return { app, db, user, headers, post, stream, policy, calls, privateStorage, close, dir: dir.path, administrator }
}

function completion(content = 'private-result', finish_reason = 'stop') {
  const delta = { reasoning_content: 'private-thinking', content }
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
  return [{ choices: [{ index: 0, delta, finish_reason }] }, { choices: [], usage }]
    .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n'
}

type AdminReport = AccountReport & { direct: DirectSettings; pendingCalls: PendingModelCall[] }

test('routes same-name direct models to isolated channels, rotates keys and reconciles the historical price', async () => {
  const host = await server()
  const admin = await host.administrator()
  const channel = (name: string, price: number) => ({ id: randomUUID(), version: 0, name, enabled: true,
    baseUrl: 'https://' + name + '.example.com/v1', api: 'openai-completions', apiKey: 'provider-secret-' + name,
    models: [{ id: 'same', cost: { input: price, output: 2 * price } }] })
  const one = channel('first', 1)
  const two = channel('second', 4)
  expect((await host.app.request('/api/admin/model-channels', { ...jsonPost(one), headers: host.headers })).status).toBe(403)
  await admin('model-channels', one)
  await admin('model-channels', two)
  await admin('model-channels', two, 409)
  await admin('model-channels', { ...one, version: 1, apiKey: undefined, baseUrl: two.baseUrl }, 400)
  await admin('model-channels', { ...one, version: 1, apiKey: undefined, api: 'openai-responses' }, 400)
  const report = await admin<AdminReport>('model-accounts')
  const [legacy, a, b] = report.models
  expect(legacy.id).toBe('fast')
  expect(a.id).not.toBe(b.id)
  expect([a.label, b.label]).toEqual(['first · same', 'second · same'])
  const memberSettings = async () => (await host.app.request('/api/agent/settings', { headers: host.headers })).json()
  expect(JSON.stringify(await memberSettings())).not.toMatch(/same|provider-secret|example.com|cost/)
  await admin('model-channels/default', { version: report.direct.version, model: a.id })
  await admin('model-accounts/' + host.user.id, { enabled: true, version: 0, operationId: 'assign', allowedModels: [a.id, b.id], monthlyTokens: null })
  expect(await memberSettings()).toMatchObject({ model: a.id })
  upstream.mockResolvedValueOnce(new Response(completion(), { headers: sse })).mockRejectedValueOnce(new Error('private-disconnect'))
  await host.post(ask)
  const select = (model: string) => host.app.request('/api/agent/settings', { ...jsonPost({ model, reasoning: 'off' }), headers: host.headers })
  expect((await select(b.id)).status).toBe(200)
  const interrupted = { ...ask, requestId: randomUUID() }
  await host.post(interrupted, 409)
  await host.post(interrupted, 409)
  expect(upstream).toHaveBeenCalledTimes(2)
  for (const [index, item] of [one, two].entries()) {
    const [url, init] = upstream.mock.calls[index]
    expect(String(url)).toBe(item.baseUrl + '/chat/completions')
    expect(JSON.parse(String(init?.body)).model).toBe('same')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + item.apiKey)
    expect(new Headers(init?.headers).get('X-Client-Request-Id')).toBe(host.calls()[index].attemptId)
    expect(init?.redirect).toBe('error')
  }
  const changed = { ...two, version: 1, apiKey: 'provider-secret-rotated', models: [{ id: 'same', cost: { input: 9, output: 18 } }] }
  await admin('model-channels', changed)
  const [missing] = (await admin<AdminReport>('model-accounts')).pendingCalls
  expect(missing).toMatchObject({ channel: 'second', upstream: 'same', cost: { input: 4 }, hasResult: false })
  expect(missing.reservedMicros).toBeGreaterThan(0)
  await host.close()
  const reopened = await server(host.dir)
  const review = await reopened.administrator()
  await reopened.post(interrupted, 409)
  const receipt = { attemptId: missing.attemptId, receiptId: 'vendor-1', outcome: 'charged', input: 20, output: 10 }
  const settled = await review('model-receipts', receipt)
  expect(await review('model-receipts', receipt)).toEqual(settled)
  await review('model-receipts', { ...receipt, input: 40 }, 409)
  await review('model-receipts', { ...receipt, prompt: 'private-data' }, 400)
  expect(await reopened.post(interrupted, 409)).toMatchObject({ error: expect.stringContaining('结果缺失') })
  upstream.mockResolvedValueOnce(new Response(completion(), { headers: sse }))
  await reopened.post(ask)
  expect(new Headers(upstream.mock.calls[2][1]!.headers).get('authorization')).toBe('Bearer ' + changed.apiKey)
  expect(reopened.calls()).toMatchObject([{ model: a.id, costMicros: 40 }, { model: b.id, costMicros: 160, reserved: 0 },
    { model: b.id, costMicros: 360 }])
  expect(reopened.calls()[1].priceVersion).not.toBe(reopened.calls()[2].priceVersion)
  await review('model-channels', { ...changed, version: 2, apiKey: undefined, enabled: false })
  const settings = await reopened.app.request('/api/agent/settings', { headers: reopened.headers })
  expect(await settings.json()).toMatchObject({ model: a.id, models: [{ id: a.id }], usedMicros: 560, reservedMicros: 0 })
  expect((await reopened.app.request('/api/agent/settings', { ...jsonPost({ model: b.id, reasoning: 'off' }), headers: reopened.headers })).status).toBe(403)
  reopened.privateStorage()
})

test('queries only the original provider with its saved key, filters returned secrets and refuses an address change', async () => {
  const host = await server()
  const admin = await host.administrator()
  const route = { id: randomUUID(), version: 1, api: 'anthropic-messages', baseUrl: 'https://one.example.com' }
  await admin('model-channels', { ...route, name: 'One', version: 0, apiKey: 'provider-secret', enabled: true,
    models: [{ id: 'one' }] })
  upstream.mockResolvedValueOnce(Response.json({ data: [{ id: 'vision' }, { id: 'provider-secret' }, { id: 'text-embedding' }] }))
  expect(await admin('model-channels/models', route)).toEqual({ models: ['vision'] })
  const [url, init] = upstream.mock.calls[0]
  expect(url).toBe('https://one.example.com/v1/models')
  expect(new Headers(init?.headers).get('x-api-key')).toBe('provider-secret')
  expect(init?.redirect).toBe('error')
  await admin('model-channels/models', { ...route, baseUrl: 'https://two.example.com' }, 400)
  await admin('model-channels/models', { ...route, api: 'openai-completions' }, 400)
  expect(upstream).toHaveBeenCalledOnce()
  host.privateStorage()
})

test('reuses only authorized widget results, releases a verified hold once and blocks a different payload', async () => {
  const host = await server()
  const admin = await host.administrator()
  const request = { ...develop, requestId: randomUUID() }
  upstream.mockRejectedValueOnce(new Error('private-network')).mockResolvedValueOnce(new Response(completion(), { headers: sse }))
  await host.post(request, 409)
  const [pending] = (await admin<AdminReport>('model-accounts')).pendingCalls
  const receipt = { attemptId: pending.attemptId, receiptId: 'not-billed', outcome: 'not-charged' }
  expect((await host.app.request('/api/admin/model-receipts', { ...jsonPost(receipt), headers: host.headers })).status).toBe(403)
  expect(host.calls()[0].reserved).toBeGreaterThan(0)
  await admin('model-receipts', receipt)
  host.policy({ enabled: false })
  await host.post(request, 403)
  host.policy({ enabled: true })
  expect(await host.post(request)).toEqual({ text: 'private-result' })
  expect(await host.post(request)).toEqual({ text: 'private-result' })
  await host.post({ ...request, prompt: 'other' }, 409)
  await admin('model-receipts', receipt)
  host.policy({ enabled: false })
  await host.post(request, 403)
  expect(upstream).toHaveBeenCalledTimes(2)
  expect(host.calls()).toMatchObject([{ state: 'rejected', reserved: 0, reservedMicros: 0 }, { state: 'settled', totalTokens: 30 }])
  expect(host.calls()[0].callId).toBe(host.calls()[1].callId)
  expect(host.calls()[0].attemptId).not.toBe(host.calls()[1].attemptId)
  host.privateStorage()
})

test('limits application result recovery to the initiating login and meters each purpose once', async () => {
  const { app, headers, user, calls, privateStorage } = await server()
  const login = await app.request('/api/login', jsonPost({ email: user.email, password: '123qwe' }))
  const other = { ...headers, authorization: 'Bearer ' + (await login.json()).token }
  upstream.mockImplementation(async () => new Response(completion(), { headers: sse }))
  const purposes = ['project', 'develop', 'ask']
  for (const purpose of purposes) {
    const route = path + '?requestId=' + randomUUID()
    const input = jsonPost({ purpose, prompt: 'private-source' })
    const send = (auth: typeof headers) => app.request(route, { ...input, headers: auth })
    expect(await (await send(headers)).json()).toEqual({ text: 'private-result' })
    const foreign = await send(other)
    expect(foreign.status).toBe(409)
    expect(await foreign.text()).not.toContain('private-')
    expect(await (await send(headers)).json()).toEqual({ text: 'private-result' })
    expect((await app.request(route, { ...jsonPost({ purpose, prompt: 'changed' }), headers })).status).toBe(409)
  }
  expect(calls()).toMatchObject(purposes.map(purpose => ({ subject: user.id, state: 'settled', totalTokens: 30,
    costMicros: 1090, turn: expect.stringMatching('^widget:' + purpose + ':') })))
  expect(upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).max_tokens)).toEqual([16384, 16384, 2048])
  privateStorage()
})

test('never resubmits local materials to a different selected model on a retry', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast' }, { id: 'other' }]))
  const { app, headers, post, policy, calls, privateStorage } = await server()
  policy({ allowedModels: ['fast', 'other'] })
  const request = { purpose: 'project', prompt: 'private-source', requestId: randomUUID() }
  upstream.mockResolvedValueOnce(new Response('private-refusal', { status: 401 }))
    .mockResolvedValueOnce(new Response(completion(), { headers: sse }))
  await post(request, 502)
  const settings = jsonPost({ model: 'other', reasoning: 'off' })
  expect((await app.request('/api/agent/settings', { ...settings, headers })).status).toBe(200)
  await post(request, 409)
  expect(upstream).toHaveBeenCalledOnce()
  await post({ ...request, requestId: randomUUID() })
  expect(calls()).toMatchObject([{ model: 'fast', state: 'rejected' }, { model: 'other', state: 'settled' }])
  privateStorage()
})

test('a restarted instance keeps the charge and recipient binding without retaining project contents', async () => {
  const first = await server()
  const project = { purpose: 'project', prompt: 'private-source', requestId: randomUUID() }
  const rejected = { ...project, requestId: randomUUID() }
  upstream.mockResolvedValueOnce(new Response(completion(), { headers: sse }))
    .mockResolvedValueOnce(new Response('private-refusal', { status: 401 }))
  await first.post(project)
  await first.post(rejected, 502)
  await first.close()
  const reopened = await server(first.dir)
  expect((await reopened.post(project, 409)).error).toContain('结果缺失')
  await reopened.post({ ...project, purpose: 'ask' }, 409)
  await reopened.close()
  vi.stubEnv('MODEL_BASE_URL', 'https://private-replacement.example.com/v1')
  const changed = await server(first.dir)
  await changed.post(rejected, 409)
  expect(changed.calls()).toMatchObject([{ state: 'settled' }, { state: 'rejected' }])
  expect(upstream).toHaveBeenCalledTimes(2)
  changed.privateStorage()
})

test.each(['messages?localApp=1', 'message-receipt'])('rechecks the login after reading a slow %s body', async action => {
  const { app, db, headers } = await server()
  const topic = await app.request('/api/conversations', { ...jsonPost({ kind: 'topic' }), headers })
  const route = '/api/conversations/' + (await topic.json()).id + '/'
  const draft = { clientMessageId: 'travel', text: '做个旅行记账本' }
  const receipt = action === 'message-receipt'
  if (receipt) expect((await app.request(route + 'messages?localApp=1', { ...jsonPost(draft), headers })).status).toBe(200)
  const body = receipt ? { clientMessageId: draft.clientMessageId } : draft
  const request = new Request('http://localhost' + route + action, { ...jsonPost(body), headers })
  vi.spyOn(request, 'text').mockImplementationOnce(async () => {
    db.exec('DELETE FROM auth_session')
    return JSON.stringify(body)
  })
  const response = await app.request(request)
  expect(response.status).toBe(401)
  expect(db.prepare('SELECT count(*) AS n FROM chat_messages').get()?.n).toBe(Number(receipt))
  expect(db.prepare('SELECT * FROM chat_runs').all()).toEqual([])
  expect(upstream).not.toHaveBeenCalled()
})

test('a short edit can return a full app beyond 2048 tokens while an in-app question keeps the chat limit', async () => {
  const { post, calls, privateStorage } = await server()
  const html = '<title>private-result</title>' + '<p>内容</p>'.repeat(800)
  const limits: number[] = []
  upstream.mockImplementation(async (_url, init) => {
    const { max_tokens } = JSON.parse(String(init?.body))
    limits.push(max_tokens)
    const result = max_tokens <= 2048 ? completion('private-partial', 'length') : completion(html)
    return new Response(result, { headers: sse })
  })
  const edit = JSON.stringify({ request: '太简单了', html: '<title>private-source</title>' })
  expect(await post({ ...develop, prompt: widgetProtocol + '\n' + edit })).toEqual({ text: html })
  expect(await post(ask, 422)).toEqual({ error: expect.stringContaining('输出上限') })
  expect(limits).toEqual([16384, 2048])
  expect(calls()).toMatchObject([{ state: 'settled', reserved: 0 }, { state: 'settled', reserved: 0 }])
  privateStorage()
})

test('development honors a configured 2048 ceiling, context headroom and the account budget', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', maxTokens: 2048 }]))
  const limited = await server()
  upstream.mockImplementation(async () => new Response(completion(), { headers: sse }))
  await limited.post(develop)
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', contextWindow: 8192 }]))
  const small = await server()
  await small.post(develop)
  small.policy({ monthlyTokens: 4000 })
  await small.post(develop)
  const limits = upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).max_tokens)
  expect(limits[0]).toBe(2048)
  expect(limits[1]).toBeGreaterThan(2048)
  expect(limits[1]).toBeLessThan(4096)
  expect(limits[2]).toBeGreaterThan(0)
  expect(limits[2]).toBeLessThan(2048)
  expect(await small.post({ ...develop, prompt: 'x'.repeat(20_000) }, 422)).toMatchObject({ error: expect.stringContaining('上下文') })
  expect(upstream).toHaveBeenCalledTimes(3)
})

test('a normalized local Pi catalog preserves the distinction between default and explicit limits for Anthropic', async () => {
  vi.stubEnv('MODEL_PROVIDER', 'anthropic')
  const normalized = loadCatalog().models
  expect(normalized[0].maxTokens).toBe(2048)
  vi.stubEnv('MODEL_CATALOG', JSON.stringify(normalized))
  const { post, calls } = await server()
  const events = [
    { type: 'message_start', message: { id: 'a', model: 'fast', usage: { input_tokens: 12 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '<title>计时器</title>' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
  const body = events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('')
  upstream.mockResolvedValueOnce(new Response(body, { headers: sse }))
  expect(await post(develop)).toEqual({ text: '<title>计时器</title>' })
  expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({ max_tokens: 16384, stream: true })
  expect(calls()).toMatchObject([{ state: 'settled', totalTokens: 16, reserved: 0 }])
})

function pausedReply() {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller } })
  upstream.mockImplementationOnce(async (_url, init) => {
    init?.signal?.addEventListener('abort', () => source.error(new DOMException('private-stop', 'AbortError')))
    return new Response(body, { headers: sse })
  })
  const delta = { content: '你🌸', reasoning_content: 'private-thinking' }
  source.enqueue(Buffer.from('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n'))
  return () => {
    source.enqueue(Buffer.from(completion()))
    source.close()
  }
}

test('deduplicates a project request in flight and separates the same request ID on another account', async () => {
  const { app, user, headers, calls, privateStorage } = await server()
  const route = path + '?requestId=private-project'
  const request = jsonPost({ purpose: 'project', prompt: 'private-source' })
  const finish = pausedReply()
  const pending = app.request(route, { ...request, headers })
  await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce())
  expect((await app.request(route, { ...request, headers })).status).toBe(409)
  expect(calls()).toMatchObject([{ subject: user.id, state: 'reserved' }])
  finish()
  expect(await (await pending).json()).toEqual({ text: '你🌸private-result' })
  const login = await app.request('/api/login', jsonPost({ email: 'user2@example.test', password: '123qwe' }))
  const other = await login.json()
  upstream.mockResolvedValueOnce(new Response(completion('private-other'), { headers: sse }))
  const response = await app.request(route, { ...request, headers: {
    ...headers, authorization: 'Bearer ' + other.token, 'X-Expected-User': other.user.id,
  } })
  expect(await response.json()).toEqual({ text: 'private-other' })
  expect(upstream).toHaveBeenCalledTimes(2)
  expect(calls()).toMatchObject([{ subject: user.id, state: 'settled' }, { subject: other.user.id, state: 'settled' }])
  privateStorage()
})

test('streams only character counts before the final authorized text and settles one model call', async () => {
  const { stream, calls, privateStorage } = await server()
  const finish = pausedReply()
  const lines = modelLines(await stream(), new AbortController().signal)
  expect(JSON.parse((await lines.next()).value!)).toEqual({ characters: 2 })
  expect(calls()).toMatchObject([{ state: 'reserved' }])
  finish()
  const frames = []
  for await (const line of lines) frames.push(JSON.parse(line))
  expect(frames.pop()).toEqual({ text: '你🌸private-result' })
  for (const frame of frames) expect(frame).toEqual({ characters: 16 })
  expect(calls()).toMatchObject([{ state: 'settled', totalTokens: 30, reserved: 0 }])
  privateStorage()
})

test('stream cancellation reaches the provider and a revoked session gets no completed app', async () => {
  const { app, headers, stream, calls, privateStorage } = await server()
  pausedReply()
  const reader = (await stream()).body!.getReader()
  await reader.read()
  await reader.cancel()
  await vi.waitFor(() => expect(calls()).toMatchObject([{ state: 'unknown' }]))
  expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(true)

  const finish = pausedReply()
  const lines = modelLines(await stream(), new AbortController().signal)
  expect(JSON.parse((await lines.next()).value!)).toEqual({ characters: 2 })
  await app.request('/api/logout', { method: 'POST', headers })
  // Make the next delta eligible for progress before the periodic authorization check runs.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 200)
  finish()
  const result = []
  for await (const line of lines) result.push(JSON.parse(line))
  expect(JSON.stringify(result)).not.toMatch(/private-|"text"/)
  expect(result).toEqual([{ error: '请重新登录', status: 401 }])
  expect(calls().at(-1)).toMatchObject({ state: 'settled' })
  privateStorage()
})

test('stream errors are explicit and never include partial source, upstream diagnostics or credentials', async () => {
  const { stream, policy, calls, privateStorage } = await server()
  upstream.mockResolvedValueOnce(new Response(completion('private-incomplete', 'length'), { headers: sse }))
    .mockResolvedValueOnce(new Response('private-upstream-error', { status: 401 }))
    .mockResolvedValueOnce(new Response(completion('private-direct-key'), { headers: sse }))
    .mockResolvedValueOnce(new Response(completion('界'.repeat(45000)), { headers: sse }))
  async function failure(status: number, message: RegExp) {
    const body = await (await stream()).text()
    expect(body).not.toMatch(/private-|"text"|界/)
    expect(JSON.parse(body.trim().split('\n').at(-1)!)).toEqual({ status, error: expect.stringMatching(message) })
  }
  await failure(422, /输出上限/)
  await failure(502, /认证/)
  await failure(502, /未能完成/)
  await failure(422, /128 KiB/)
  policy({ monthlyTokens: 1 })
  await failure(429, /额度/)
  expect(upstream).toHaveBeenCalledTimes(4)
  expect(calls().every(call => call.state !== 'reserved')).toBe(true)
  privateStorage()
})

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

test('a retried inline ledger is billed once, then the revision uses its source to add splitting', async () => {
  vi.stubEnv('MODEL_GATEWAY', 'mock')
  const { post, calls, privateStorage } = await server()
  const generate = (request: string, requestId: string, html?: string) => post({
    purpose: 'develop', requestId, prompt: widgetProtocol + '\n' + JSON.stringify({ request, html }),
  })
  const id = randomUUID()
  const first = await generate('做个旅行记账本', id)
  expect(first.text).toContain('data-bind="ledgerTotal"')
  expect(first.text).not.toContain('data-bind="share"')
  expect(await generate('做个旅行记账本', id)).toEqual(first)
  const revised = await generate('加上多人分账', randomUUID(), first.text)
  expect(revised.text).toContain('data-bind="share"')
  expect(calls().map(row => row.state)).toEqual(['settled', 'settled'])
  privateStorage()
})

test('the project developer accepts multi-file sources separately from ordinary chat and retains no source', async () => {
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'fast', contextWindow: 1_000_000 }]))
  const { post, privateStorage } = await server()
  upstream.mockImplementation(async () => new Response(completion('private-result'), { headers: sse }))
  const prompt = 'private-source ' + 'a'.repeat(200_000)
  await post({ purpose: 'develop', prompt }, 413)
  expect(await post({ purpose: 'project', prompt })).toEqual({ text: 'private-result' })
  const { messages } = JSON.parse(String(upstream.mock.calls[0][1]?.body))
  expect(messages[0].content).toContain('dedicated application developer')
  expect(messages[1].content).toBe(prompt)
  expect(upstream).toHaveBeenCalledOnce()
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
  expect(await post(ask, 409)).toMatchObject({ error: expect.stringContaining('费用待核对') })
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
