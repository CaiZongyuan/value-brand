import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message, User } from '../contracts/index.ts'
import { type Run, type Services, type ToolSpec, UserError } from '../contracts/server.ts'
import { fixture as messaging } from '../messaging/tests/fixture.ts'
import { createAgent } from './index.ts'

const user: User = { id: 'u', role: 'admin', name: '小夏', email: 'u@example.com' }
const source: Message = {
  id: 'm5', sender: { kind: 'human', id: user.id, name: user.name }, conversationId: 'room',
  seq: 5, version: 1, status: 'sent', createdAt: Date.now(), mentions: [], text: '查一下活动',
}
const run: Run = {
  id: 'test/run', conversationId: 'room', requester: user, scope: 'private',
  agent: { kind: 'agent', id: 'agent:u', name: 'Vivian', ownerId: 'u' },
  source, audienceVersion: 1, history: [],
}
const signal = new AbortController().signal
const tool = (name: string): ToolSpec => ({
  name, description: '根据活动名称查询',
  parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
  execute: vi.fn(async ({ name }) => '活动：' + name),
})

function setup() {
  const dir = mkdtempDisposableSync(join(import.meta.dirname, '.test-'))
  const search = tool('search')
  const memory = tool('remember')
  const report = tool('report')
  const valid = vi.fn(() => true)
  const observe = vi.fn()
  const personal = vi.fn(() => ({ instructions: '偏好标记', tools: [memory] }))
  const community = vi.fn(({ scope }: Run) => scope === 'ops'
    ? { instructions: '内部标记', tools: [report] }
    : { instructions: '公开标记', tools: [search] })
  const services = {
    db: new DatabaseSync(':memory:'), dir: dir.path, community: true, users: () => [user], chat: { valid },
    personal: { context: personal, observe }, communityModule: { context: community },
    files: { context: () => ({ instructions: '附件标记', tools: [] }) },
  } as unknown as Services
  const agent = createAgent(services)
  const onText = vi.fn<(text: string) => void>()
  return { agent, services, search, memory, report, valid, observe, personal, community, onText, dir }
}

let fixture: ReturnType<typeof setup>
const request = vi.fn<typeof fetch>()
beforeEach(() => {
  vi.stubEnv('MODEL_GATEWAY', '')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1/')
  vi.stubEnv('MODEL_ID', 'Qwen-local-v2.Q4_K_M.gguf')
  vi.stubEnv('MODEL_API_KEY', '')
  vi.stubEnv('MODEL_DISABLE_THINKING', '')
  vi.stubGlobal('fetch', request.mockReset())
  fixture = setup()
})
afterEach(async () => {
  await fixture.agent.close()
  fixture.services.db.close()
  fixture.dir.remove()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function restart() {
  await fixture.agent.close()
  fixture.agent = createAgent(fixture.services)
  return fixture.agent
}

const headers = { 'Content-Type': 'text/event-stream' }
function chunk(delta: object, finish_reason: string | null = null) {
  return 'data: ' + JSON.stringify({ id: 'completion', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
}
function response(text: string) {
  return new Response(chunk({ content: text }, 'stop') + 'data: [DONE]\n\n', { headers })
}
function invocation(name: string, args: object, content?: string) {
  const tool_calls = [{ index: 0, id: 'c-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  return new Response(chunk({ content, tool_calls }, 'tool_calls') + 'data: [DONE]\n\n', { headers })
}
function payload(index = 0) {
  return JSON.parse(String(request.mock.calls[index][1]?.body))
}

it('checks a claimed calendar proposal before displaying it and repairs it once', async () => {
  const {agent, personal, onText} = fixture
  const calendar = tool('propose_calendar')
  personal.mockReturnValue({instructions:'',tools:[calendar]})
  request.mockResolvedValueOnce(response('日历卡片已生成'))
    .mockResolvedValueOnce(invocation('propose_calendar', {name:'展览'}))
    .mockResolvedValueOnce(response('请核对确认卡'))
  const calendarRun = {...run, source:{...source,text:'把周六展览加进日历'}}
  expect(await agent.respond(calendarRun, onText, signal)).toBe('请核对确认卡')
  expect(calendar.execute).toHaveBeenCalledTimes(1)
  expect(onText.mock.calls).toEqual([['请核对确认卡']])
})

it('persists only authorized tool names and status on the private reply, including nested and failed calls', async () => {
  const chat = messaging()
  const { agent, services, search } = fixture
  services.chat = chat.chat
  chat.services.respond = agent.respond
  let finish!: (text: string) => void
  search.execute = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
  const room = (await chat.create({ kind: 'topic', title: '看展' })).id
  const path = 'conversations/' + room
  const plan = { title: '画展', memberIds: ['bob', 'agent:events'], firstMessage: '只在确认后发送' }
  request.mockResolvedValueOnce(invocation('search', { name: '私密查询' }))
    .mockResolvedValueOnce(invocation('codemode', { code: 'text(await tools.list_contacts({}))' }))
    .mockResolvedValueOnce(invocation('propose_group', { ...plan, memberIds: ['agent:ops'] }))
    .mockResolvedValueOnce(invocation('propose_group', plan))
    .mockResolvedValueOnce(response('请核对建群卡片。'))
  try {
    chat.chat.send(chat.alice, room, { text: '请准备看展群', clientMessageId: '1' })
    await vi.waitFor(() => expect(search.execute).toHaveBeenCalledOnce())
    const [source, reply] = await chat.messages(room)
    expect(source.toolSteps).toBeUndefined()
    expect(reply).toMatchObject({ status: 'streaming', toolSteps: [{ name: 'search', status: 'running' }] })
    await chat.request(chat.bob, path + '/messages', undefined, 403)
    finish('私人结果')
    await expect.poll(async () => (await chat.messages(room))[1].status).toBe('sent')
    const final = (await chat.messages(room))[1]
    expect(final.version).toBeGreaterThan(reply.version)
    expect(final.toolSteps).toEqual([
      { name: 'search', status: 'done' }, { name: 'codemode', status: 'done' },
      { name: 'list_contacts', status: 'done' }, { name: 'propose_group', status: 'failed' },
      { name: 'propose_group', status: 'done' },
    ])
    expect(JSON.stringify(final)).not.toMatch(/私密查询|私人结果|只在确认后发送|bob|agent:ops/)
    expect(await chat.request(chat.alice, path + '/group-proposal')).toMatchObject({ status: 'pending', title: '画展' })
    expect(await chat.invites(chat.bob)).toEqual([])
  } finally {
    chat.chat.close()
    chat.db.close()
  }
})

it('streams cumulative Qwen text, binds visible history once, and replays a committed answer across restart', async () => {
  const { agent, services, onText, observe } = fixture
  const input: Run = { ...run, history: [
    { ...source, seq: 1, id: 'm1', text: '三人' },
    { ...source, seq: 2, id: 'm2', sender: run.agent, text: '三点' },
    { ...source, seq: 3, id: 'm3', conversationId: 'elsewhere', text: '越界' },
    { ...source, seq: 4, id: 'm4', text: '失败内容', status: 'failed' },
    source,
  ] }
  const stream = new TransformStream<Uint8Array>()
  const writer = stream.writable.getWriter()
  request.mockResolvedValueOnce(new Response(stream.readable, { headers }))
  const pending = agent.respond(input, onText, signal)
  await writer.write(Buffer.from(chunk({ reasoning_content: '隐藏思考' }) + chunk({ content: '周六' })))
  await vi.waitFor(() => expect(onText).toHaveBeenCalledWith('周六'))
  await writer.write(Buffer.from(chunk({ content: '有票' }, 'stop') + 'data: [DONE]\n\n'))
  await writer.close()
  expect(await pending).toBe('周六有票')
  expect(onText.mock.calls).toEqual([['周六'], ['周六有票']])
  expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:9999/v1/chat/completions')
  expect(payload()).toMatchObject({
    model: 'Qwen-local-v2.Q4_K_M.gguf', stream: true, chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: 'system', content: expect.stringContaining('偏好标记') },
      { role: 'user', content: expect.stringContaining('三人') },
      { role: 'assistant', content: expect.stringContaining('三点') },
      { role: 'user', content: expect.stringContaining(source.text) },
    ],
  })
  await agent.close()
  fixture.agent = createAgent(services)
  expect(await fixture.agent.respond(input, onText, signal)).toBe('周六有票')
  expect(observe).toHaveBeenCalledExactlyOnceWith(input, '周六有票')
  expect(request).toHaveBeenCalledTimes(1)
  await expect(fixture.agent.respond({ ...input, audienceVersion: 2 }, onText, signal)).rejects.toMatchObject({ status: 409 })
})

it('uses GLM without thinking and executes scoped direct and nested calls through Pi and QuickJS', async () => {
  const { services, search, memory, report, personal, observe, onText } = fixture
  const contacts = vi.fn(() => ({ instructions: '通讯录标记', tools: [tool('list_contacts'), tool('propose_group')] }))
  services.chat.context = contacts
  const steps: Message['toolSteps'] = []
  services.chat.recordToolStep = (_, _id, step) => { steps.push(step) }
  vi.stubEnv('MODEL_ID', 'zhipu/glm-5.3-flash')
  vi.stubEnv('MODEL_API_KEY', 'test-secret')
  const agent = await restart()
  request.mockResolvedValueOnce(invocation('remember', { name: '私人' }))
    .mockResolvedValueOnce(invocation('search', { name: '画展' }))
    .mockResolvedValueOnce(invocation('codemode', { code: [
      'text([typeof process, typeof fetch, typeof require, typeof models].join(","))',
      'const hidden = ["remember", "report", "codemode", "list_contacts", "propose_group"]',
      'text(hidden.every(name => !(name in tools)) ? "仅限群内工具" : "越权")',
      'try { await tools.remember({ name: "私人" }) } catch { text("已拒绝") }',
      'text(await tools.search({ name: "茶会" }))',
    ].join('\n') }))
    .mockResolvedValueOnce(response('两场活动'))
  const group: Run = { ...run, scope: 'group', history: [{ ...source, seq: 1, id: 'm1', text: '三点以后' }] }
  expect(await agent.respond(group, onText, signal)).toBe('两场活动')
  expect(payload()).toMatchObject({ model: 'zhipu/glm-5.3-flash', thinking: { type: 'disabled' } })
  expect(payload().chat_template_kwargs).toBeUndefined()
  expect(new Headers(request.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer test-secret')
  expect(JSON.stringify(payload())).toContain('三点以后')
  expect(JSON.stringify(payload())).not.toMatch(/偏好标记|内部标记|通讯录标记|remember|report|list_contacts|propose_group/)
  expect(payload(1).messages.at(-1).content).toMatch(/not available/)
  expect(payload(2).messages.at(-1).content).toContain('活动：画展')
  expect(payload(3).messages.at(-1).content).toContain('undefined,undefined,undefined,undefined')
  expect(payload(3).messages.at(-1).content).toContain('仅限群内工具')
  expect(payload(3).messages.at(-1).content).toContain('已拒绝')
  expect(payload(3).messages.at(-1).content).toContain('活动：茶会')
  expect(search.execute).toHaveBeenCalledTimes(2)
  expect(memory.execute).not.toHaveBeenCalled()
  expect(report.execute).not.toHaveBeenCalled()
  expect(contacts).not.toHaveBeenCalled()
  expect(steps.map(step => step.name)).toEqual(['search', 'search', 'codemode', 'search', 'search', 'codemode'])
  expect(personal).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
})

it('authorizes operations in a separate scope, rechecking the current admin role', async () => {
  const { agent, personal, services, report, observe, onText } = fixture
  const ops: Run = { ...run, scope: 'ops', agent: { kind: 'agent', id: 'agent:ops', name: '运营助手' } }
  request.mockResolvedValueOnce(invocation('report', { name: '签到' }, '查询签到数据。')).mockResolvedValueOnce(response('来源为活动报表'))
  await expect(agent.respond({ ...ops, scope: 'group' }, onText, signal)).rejects.toMatchObject({ status: 403 })
  await expect(agent.respond({ ...ops, agent: run.agent }, onText, signal)).rejects.toMatchObject({ status: 403 })
  await expect(agent.respond(ops, onText, signal)).resolves.toBe('查询签到数据。\n\n来源为活动报表')
  expect(JSON.stringify(payload())).toContain('内部标记')
  expect(JSON.stringify(payload())).not.toMatch(/偏好标记|公开标记/)
  expect(personal).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
  expect(report.execute).toHaveBeenCalledOnce()
  services.users = () => [{ ...user, role: 'user' }]
  await expect(agent.respond(ops, onText, signal)).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('refuses a revoked nested capability even when it was offered at the start of the run', async () => {
  const { agent, search, community, onText } = fixture
  request.mockImplementationOnce(async () => {
    community.mockReturnValue({ instructions: '公开标记', tools: [] })
    return invocation('codemode', { code: 'text(await tools.search({ name: "秘密" }))' })
  }).mockResolvedValueOnce(response('权限已变化'))
  await expect(agent.respond(run, onText, signal)).resolves.toBe('权限已变化')
  expect(search.execute).not.toHaveBeenCalled()
  expect(payload(1).messages.at(-1).content).toContain('权限')
})

it('drops late results on audience change before another model request or publication', async () => {
  const { agent, search, observe, valid, onText } = fixture
  search.execute = async () => {
    valid.mockReturnValue(false)
    return '已撤权资料'
  }
  request.mockResolvedValueOnce(invocation('search', { name: '茶会' }))
  await expect(agent.respond({ ...run, scope: 'group' }, onText, signal)).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(1)
  expect(onText).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
})

it('propagates stop into an in-flight tool and keeps the submission stopped on replay', async () => {
  const { agent, search, onText, observe } = fixture
  const abort = new AbortController()
  let toolSignal: AbortSignal | undefined
  search.execute = (_args, signal) => new Promise((_resolve, reject) => {
    toolSignal = signal
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  request.mockResolvedValueOnce(invocation('search', { name: '茶会' }))
  const pending = agent.respond(run, onText, abort.signal)
  await vi.waitFor(() => expect(toolSignal).toBeDefined())
  const queued = new AbortController()
  const duplicate = agent.respond(run, onText, queued.signal)
  queued.abort()
  await expect(duplicate).rejects.toMatchObject({ name: 'AbortError' })
  expect(toolSignal?.aborted).toBe(false)
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(toolSignal?.aborted).toBe(true)
  await expect(agent.respond(run, onText, signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).toHaveBeenCalledTimes(1)
  expect(observe).not.toHaveBeenCalled()
})

it('resumes the interrupted model turn on shutdown without repeating a committed tool effect', async () => {
  const { agent, search, services, onText, observe } = fixture
  request.mockResolvedValueOnce(invocation('search', { name: '茶会' }))
    .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')))
    })).mockResolvedValueOnce(response('恢复完成'))
  const interrupted = expect(agent.respond(run, onText, signal)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  await agent.close()
  await interrupted
  fixture.agent = createAgent(services)
  const reply = () => fixture.agent.respond(run, onText, signal)
  expect(await Promise.all([reply(), reply()])).toEqual(['恢复完成', '恢复完成'])
  expect(request).toHaveBeenCalledTimes(3)
  expect(payload(2).messages.at(-1).content).toContain('活动：茶会')
  expect(search.execute).toHaveBeenCalledOnce()
  expect(observe).toHaveBeenCalledOnce()
})

it('streams Anthropic messages with a custom alias and the empty template', async () => {
  const { services, community, onText } = fixture
  services.community = false
  vi.stubEnv('MODEL_PROVIDER', 'anthropic')
  vi.stubEnv('MODEL_ID', 'claude-local')
  vi.stubEnv('MODEL_API_KEY', 'test-key')
  const agent = await restart()
  const events = [
    { type: 'message_start', message: { id: 'a', model: 'claude-local', usage: { input_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  request.mockResolvedValueOnce(new Response(events.join(''), { headers }))
  await expect(agent.respond(run, onText, signal)).resolves.toBe('你好')
  expect(String(request.mock.calls[0][0])).toMatch(/^http:\/\/127\.0\.0\.1:9999\/v1\/messages/)
  expect(new Headers(request.mock.calls[0][1]?.headers).get('x-api-key')).toBe('test-key')
  expect(payload()).toMatchObject({ model: 'claude-local', stream: true })
  expect(community).not.toHaveBeenCalled()
})

it('reports public errors without echoing provider secrets or falling back to a generated answer', async () => {
  const { agent, observe, onText } = fixture
  request.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'secret-credentials' } }), { status: 401 }))
  const error = await agent.respond(run, onText, signal).catch(error => error)
  expect(error).toBeInstanceOf(UserError)
  expect(error.message).toContain('认证')
  expect(error.message).not.toContain('secret-credentials')
  expect(onText).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
  vi.stubEnv('MODEL_ID', '')
  await expect((await restart()).respond(run, onText, signal)).rejects.toMatchObject({ status: 503 })
  vi.stubEnv('MODEL_PROVIDER', 'development')
  await expect((await restart()).respond({ ...run, id: 'dev' }, onText, signal)).resolves.toMatch(/^【开发模式 · 回显】/)
  expect(request).toHaveBeenCalledOnce()
})

it('interrupts a spinning VM and validates both direct and nested arguments', async () => {
  const { agent, search, onText } = fixture
  request.mockResolvedValueOnce(invocation('search', {}))
    .mockResolvedValueOnce(invocation('codemode', { code: 'await tools.search({})' }))
    .mockResolvedValueOnce(invocation('codemode', { code: '// @options: {"timeout_ms": 80}\nwhile (true) {}' }))
    .mockResolvedValueOnce(response('请补充活动名称。'))
  await expect(agent.respond(run, onText, signal)).resolves.toBe('请补充活动名称。')
  expect(search.execute).not.toHaveBeenCalled()
  expect(payload(1).messages.at(-1).content).toMatch(/name/)
  expect(payload(2).messages.at(-1).content).toMatch(/name/)
  expect(payload(3).messages.at(-1).content).toMatch(/timed out|timeout/i)
})

it('shares one persisted tool call budget between direct calls and scripts', async () => {
  const { agent, search, onText } = fixture
  request.mockResolvedValueOnce(invocation('search', { name: '直接调用' }))
    .mockResolvedValueOnce(invocation('codemode', { code: 'for (let i=0; i<16; i++) await tools.search({ name: String(i) })' }))
    .mockResolvedValueOnce(response('达到上限'))
  await expect(agent.respond(run, onText, signal)).resolves.toBe('达到上限')
  expect(search.execute).toHaveBeenCalledTimes(15)
  expect(payload(2).messages.at(-1).content).toContain('调用次数已达上限')
})
