import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccountPolicy, AccountReport, ModelAccount, RunInsights } from '../contracts/agent.ts'
import type { DeviceBroker, DeviceSession } from '../contracts/device-server.ts'
import type { DeviceStep, LocalToolName } from '../contracts/device.ts'
import type { ModelGateway, OpenGateway } from '../contracts/gateway.ts'
import type { Message, User } from '../contracts/index.ts'
import { type AppEnv, type Run, type Services, type ToolSpec, UserError } from '../contracts/server.ts'
import { createNotify, mountRealtime } from '../auth/sync.ts'
import * as network from '../files/network.ts'
import { checklistInstruction, extractChecklist } from '../light-apps/seed.ts'
import { fixture as messaging } from '../messaging/tests/fixture.ts'
import { contextFor } from './context.ts'
import { createAgent } from './index.ts'
import { pendingCalls, reviewCall } from '../model-gateway/settlement.ts'
import { createInsights, publicRun } from './insights.ts'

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
  const db = new DatabaseSync(':memory:')
  const services = {
    db, notify: createNotify(db), dir: dir.path, community: true, users: () => [user], chat: { valid },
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

function stored(id: string) {
  const row = fixture.services.db.prepare('SELECT progress,startedAt FROM agent_runs WHERE runId=?').get(id)!
  return { json: String(row.progress), startedAt: Number(row.startedAt) }
}

it('explains how to reach the local app editor and recover missing generation in private chat', async () => {
  const input = { ...run, source: { ...source, text: '制作轻应用只有四个示例，开发助手在哪里？' } }
  request.mockResolvedValueOnce(response('请打开制作轻应用。'))
  await fixture.agent.respond(input, fixture.onText, signal)
  const prompt = payload().messages[0].content
  expect(prompt).toContain('/app')
  expect(prompt).toContain('重新检测')
  expect(prompt).toContain('连接自己的模型')
  expect(contextFor(fixture.services, { ...input, scope: 'group' }).instructions).not.toContain('/app')
  expect(contextFor(fixture.services, run).instructions).not.toContain('/app')
})

it('offers Markdown tasks on personal packing requests while preserving the new topic title protocol', async () => {
  const input = { ...run, source: { ...source, text: '去京都五天要带什么？' } }
  expect(contextFor(fixture.services, input).instructions).toContain(checklistInstruction)
  const answer = '<topic-title>京都行李</topic-title>\n## 五日清单\n- [ ] 护照\n- [ ] 充电器'
  request.mockResolvedValueOnce(response(answer))
  expect(await fixture.agent.respond({ ...input, nameTopic: true }, fixture.onText, signal)).toBe(answer)
  const { messages } = payload()
  expect(messages[0].content).toContain('<topic-title>')
  expect(messages[0].content).toContain(checklistInstruction)
  expect(messages.at(-1).content.split('\n').at(-1)).toBe(input.source.text)
})

it('keeps the checklist instruction out of calls, groups, operations, scheduled work and unrelated chats', () => {
  const input = { ...run, source: { ...source, text: '列一份采购清单' } }
  const instructions = (job: Run) => contextFor(fixture.services, job).instructions
  expect(instructions(input)).toContain(checklistInstruction)
  const call = instructions({ ...input, source: { ...input.source, voiceCall: true } })
  expect(call).toContain('实时语音通话')
  expect(call).not.toContain(checklistInstruction)
  expect(instructions({ ...input, scope: 'group' })).not.toContain(checklistInstruction)
  expect(instructions({ ...input, scope: 'ops', agent: { ...run.agent, id: 'agent:ops' } })).not.toContain(checklistInstruction)
  expect(instructions({ ...input, agent: { ...run.agent, id: 'agent:events' } })).not.toContain(checklistInstruction)
  expect(instructions({ ...input, id: 'plan:1' })).not.toContain(checklistInstruction)
  expect(instructions(run)).not.toContain(checklistInstruction)
})

it('can exercise the checklist from a development echo of ordinary Markdown', async () => {
  vi.stubEnv('MODEL_ID', '')
  vi.stubEnv('MODEL_PROVIDER', 'development')
  const text = '演示清单\n## 京都五日行李\n- [ ] 护照\n- [ ] 充电器'
  const answer = await (await restart()).respond({ ...run, source: { ...source, text } }, fixture.onText, signal)
  expect(extractChecklist(answer)).toEqual({ title: '京都五日行李', items: ['护照', '充电器'] })
  expect(request).not.toHaveBeenCalled()
})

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
    model: 'Qwen-local-v2.Q4_K_M.gguf', stream: true, max_tokens: 2048, chat_template_kwargs: { enable_thinking: false },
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

it('resumes the interrupted model turn only after release without repeating a committed tool effect', async () => {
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
  await expect(reply()).rejects.toMatchObject({ code: 'settlement_unknown' })
  expect(request).toHaveBeenCalledTimes(2)
  const missing = pendingCalls(services.db).find(call => !call.hasResult)!
  reviewCall(services.db, user.id, { attemptId: missing.attemptId, receiptId: 'verified', outcome: 'not-charged' })
  expect(await Promise.all([reply(), reply()])).toEqual(['恢复完成', '恢复完成'])
  expect(request).toHaveBeenCalledTimes(3)
  expect(payload(2).messages.at(-1).content).toContain('活动：茶会')
  expect(search.execute).toHaveBeenCalledOnce()
  expect(observe).toHaveBeenCalledOnce()
  const { json, startedAt } = stored(run.id)
  const info = publicRun(json, startedAt, true)
  expect(info.tools).toMatchObject([{ name: 'search', round: 1 }])
  expect(info.rounds?.map(round => round.status)).toEqual(['done', 'stopped', 'done'])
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
  expect(payload()).toMatchObject({ model: 'claude-local', stream: true, max_tokens: 2048 })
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

const member: User = { ...user, id: 'member', role: 'user', name: '用户' }
const peer: User = { ...member, id: 'peer' }
const settingsPath = '/api/agent/settings'
const accountsPath = '/api/admin/model-accounts'
const policy: AccountPolicy = {
  enabled: true, allowedModels: ['fast', 'reason'], version: 0, operationId: 'grant', monthlyTokens: 100_000,
}

function personal(id: string, requester = member): Run {
  return { ...run, id, requester, agent: { ...run.agent, id: 'agent:' + requester.id, ownerId: requester.id },
    source: { ...source, id: 'source:' + id, sender: { kind: 'human', id: requester.id, name: requester.name } } }
}

function metered(delta: object = { content: '私人答案' }, finish_reason = 'stop') {
  const usage = { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30,
    prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 3 } }
  return new Response(chunk(delta, finish_reason) + 'data: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n', { headers })
}

function openAIResponse(summary: object[]) {
  const reasoning = { type: 'reasoning', id: 'r', summary, encrypted_content: 'private-signature',
    content: [{ type: 'reasoning_text', text: 'private-fallback' }] }
  const message = { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: '已完成' }] }
  const events = [
    { type: 'response.output_item.added', item: { type: 'reasoning', id: 'r' }, output_index: 0 },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'private-delta' },
    { type: 'response.output_item.done', item: reasoning, output_index: 0 },
    { type: 'response.output_item.done', item: message, output_index: 1 },
    { type: 'response.completed', response: { status: 'completed', output: [reasoning, message], usage: {
      input_tokens: 18, output_tokens: 6, total_tokens: 24,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 },
    } } },
  ]
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers })
}

it('allows only bounded Responses summary_text for a personal chat, never private deltas, fallbacks or signatures', async () => {
  vi.stubEnv('MODEL_ID', 'responses')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([{ id: 'responses', api: 'openai-responses', levels: ['low'] }]))
  const agent = await restart()
  const summary = [{ type: 'summary_text', text: '核对公开来源。'.repeat(120) }, { type: 'reasoning_text', text: 'private-part' }]
  for (const [id, parts, group] of [
    ['safe', summary, false], ['hidden', [], false], ['group', summary, true],
    ['credential', [{ type: 'summary_text', text: 'Bearer private-secret' }], false],
    ['prompt', [{ type: 'summary_text', text: '偏好标记' }], false],
  ] as const) {
    request.mockResolvedValueOnce(openAIResponse([...parts]))
    expect(await agent.respond({ ...run, id, scope: group ? 'group' : 'private' }, fixture.onText, signal)).toBe('已完成')
    const { json, startedAt } = stored(id)
    const info = publicRun(json, startedAt, true)
    expect(info.rounds).toMatchObject([{ status: 'done', thinkingMs: expect.any(Number), thinkingActive: false,
      inputTokens: 18, outputTokens: 6, reasoningTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 2,
      firstTokenMs: expect.any(Number) }])
    expect(info.rounds![0].publicSummary).toEqual(id === 'safe' ? summary[0].text.slice(0, 480) : undefined)
    expect(json).not.toMatch(/private-|encrypted_content|thinkingSignature|标记/)
  }
})

async function api(mode: 'direct' | 'new-api' = 'direct', openGateway?: OpenGateway, extraModels: object[] = []) {
  await fixture.agent.close()
  vi.stubEnv('MODEL_GATEWAY', mode)
  vi.stubEnv('MODEL_ID', 'fast')
  vi.stubEnv('MODEL_API_KEY', 'direct-secret')
  vi.stubEnv('MODEL_CATALOG', JSON.stringify([
    { id: 'fast', levels: ['off'] },
    { id: 'reason', label: '智能', contextWindow: 65536, levels: ['off', 'minimal', 'low', 'high', 'xhigh', 'max'], thinkingLevelMap: { high: 'high' } },
    ...extraModels,
  ]))
  const app = new Hono<AppEnv>()
  const { services } = fixture
  services.users = () => [user, member, peer]
  app.use('*', async (c, next) => {
    c.set('user', services.users().find(item => item.id === c.req.header('user'))!)
    await next()
  })
  app.onError((error, c) => {
    if (!(error instanceof UserError)) throw error
    return c.json({ error: error.message }, error.status as 400)
  })
  mountRealtime(app, services)
  fixture.agent = createAgent(services, app, openGateway)
  async function send<T>(actor: User, path: string, body?: object, status = 200) {
    const result = await app.request(path, { headers: { user: actor.id, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body) })
    expect(result.status).toBe(status)
    const text = await result.text()
    expect(text).not.toMatch(/private-|secret|https?:|私人答案|私人查询|隐藏思考|偏好标记|附件标记/)
    return JSON.parse(text) as T
  }
  return {
    app,
    send,
    async content(id: string, actor = member, status = 200) {
      const result = await app.request('/api/agent/runs/' + encodeURIComponent(id) + '?content=1', { headers: { user: actor.id } })
      expect(result.status).toBe(status)
      const text = await result.text()
      expect(text).not.toMatch(/direct-secret|gateway-secret|thinkingSignature|encrypted_content/)
      return JSON.parse(text) as RunInsights
    },
    configure: (body: AccountPolicy, status = 200, id = member.id) => send<ModelAccount>(user, accountsPath + '/' + id, body, status),
    report: () => send<AccountReport>(user, accountsPath),
    insight: (id: string, actor = member, status = 200) => send<RunInsights>(actor, '/api/agent/runs/' + encodeURIComponent(id), undefined, status),
    ask: (run: Run, abort = signal) => fixture.agent.respond(run, fixture.onText, abort),
  }
}

it.each(['direct', 'new-api'] as const)('sends only supported GLM efforts on %s calls and keeps the selection in history', async mode => {
  const id = 'zhipu/GLM-5.3-Flash'
  const host = await api(mode, () => gateway(), [{ id }])
  await host.configure({ ...policy, allowedModels: [id] })
  expect(await host.send(member, settingsPath)).toMatchObject({ models: [{ id, levels: ['off', 'low', 'high', 'max'] }] })
  await host.send(member, settingsPath, { model: id, reasoning: 'medium' }, 403)
  for (const reasoning of ['off', 'low', 'high', 'max']) {
    const preference = { model: id, reasoning }
    await host.send(member, settingsPath, preference)
    const job = personal('glm-' + reasoning)
    request.mockResolvedValueOnce(metered())
    await host.ask(job)
    const body = payload(request.mock.calls.length - 1)
    expect(body).toMatchObject({ model: id, thinking: { type: reasoning === 'off' ? 'disabled' : 'enabled' } })
    expect(body.reasoning_effort).toBe(reasoning === 'off' ? undefined : reasoning)
    expect(await host.insight(job.id)).toMatchObject(preference)
  }
})

it('settles cached input, output and fixed-price rounds in microdollars across retries and legacy policy writes', async () => {
  const cost = { input: 2, output: 8, cacheRead: 1 }
  const models = [{ id: 'priced', cost }, { id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.01 } }]
  const host = await api('direct', undefined, models)
  const initial = { ...policy, allowedModels: ['priced', 'flat', 'fast'], monthlyTokens: null, monthlyBudgetMicros: 100_000 }
  await host.configure({ ...initial, monthlyBudgetMicros: -1 }, 400)
  await host.configure({ ...initial, monthlyBudgetMicros: 0.1 }, 400)
  expect(await host.configure(initial)).toMatchObject({ monthlyBudgetMicros: 100_000, usedMicros: 0 })
  expect((await host.report()).models.find(model => model.id === 'priced')?.cost).toEqual(cost)
  request.mockResolvedValueOnce(metered())
  const job = personal('budget')
  await host.ask(job)
  await host.ask(job)
  expect(await host.insight(job.id)).toMatchObject({ totalTokens: 30, rounds: [{ costUsd: 0.000108 }] })
  expect(await host.send(member, settingsPath)).toMatchObject({ usedMicros: 108, reservedMicros: 0, usedTokens: 30 })
  await host.send(member, settingsPath, { model: 'fast', reasoning: 'off' })
  await expect(host.ask(personal('missing-price'))).rejects.toMatchObject({ code: 'account_not_ready' })
  await host.send(member, settingsPath, { model: 'flat', reasoning: 'off' })
  await host.configure({ ...initial, version: 1, operationId: 'cap', monthlyBudgetMicros: 10108 })
  let finish!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = host.ask(personal('fixed-price'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(await host.send(member, settingsPath)).toMatchObject({ usedMicros: 108, reservedMicros: 10000 })
  await expect(host.ask(personal('parallel'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  finish(metered())
  await pending
  const reopened = await api('direct', undefined, models)
  await reopened.configure({ ...policy, allowedModels: ['flat'], operationId: 'legacy', version: 2 })
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedMicros: 10108, monthlyBudgetMicros: 10108, reservedMicros: 0 })
  await expect(reopened.ask(personal('full'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  fixture.services.db.prepare("UPDATE agent_model_calls SET period='2000-01'").run()
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedMicros: 0, usedTokens: 0 })
  await reopened.configure({ ...initial, version: 3, operationId: 'zero', monthlyBudgetMicros: 0 })
  await expect(reopened.ask(personal('none'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['settled', 'unknown'] as const)('blocks monthly USD admission after an unpriced %s call under a token policy', async state => {
  const models = [{ id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.01 } }]
  const host = await api('direct', undefined, models)
  await host.configure(policy)
  request.mockResolvedValueOnce(state === 'settled' ? metered() : response('no usage'))
  await host.ask(personal('unpriced'))
  const cap = { ...policy, operationId: 'cap', version: 1, monthlyTokens: null, monthlyBudgetMicros: 10_000, allowedModels: ['flat'] }
  await host.configure(cap)
  const reopened = await api('direct', undefined, models)
  request.mockResolvedValueOnce(metered())
  await expect(reopened.ask(personal('after-cap'))).rejects.toMatchObject({ code: 'account_not_ready', message: expect.stringContaining('本月') })
  expect(await reopened.send(member, settingsPath)).toMatchObject({ unpricedCalls: 1 })
  expect(request).toHaveBeenCalledOnce()
  if (state === 'unknown') {
    const [call] = pendingCalls(fixture.services.db)
    expect(call.reserved).toBeGreaterThan(0)
    const receipt = { attemptId: call.attemptId, receiptId: 'proof', outcome: 'not-charged' }
    await reopened.send(user, '/api/admin/model-receipts', receipt)
    await reopened.send(user, '/api/admin/model-receipts', receipt)
  } else {
    fixture.services.db.prepare("UPDATE agent_model_calls SET period='2000-01'").run()
  }
  await reopened.ask(personal('cleared'))
  expect(await reopened.send(member, settingsPath)).toMatchObject({ unpricedCalls: 0, usedMicros: 10_000 })
  expect(request).toHaveBeenCalledTimes(2)
})

it('counts an unpriced in-flight reservation when switching to a monthly budget', async () => {
  const host = await api('direct', undefined, [{ id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.01 } }])
  let finish!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const running = host.ask(personal('in-flight'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  await host.configure({ ...policy, allowedModels: ['fast', 'flat'], monthlyBudgetMicros: 10_000 })
  await host.send(member, settingsPath, { model: 'flat', reasoning: 'off' })
  try {
    await expect(host.ask(personal('competing'))).rejects.toMatchObject({ code: 'account_not_ready' })
    expect(await host.send(member, settingsPath)).toMatchObject({ unpricedCalls: 1 })
  } finally {
    finish(response('no usage'))
    await running
  }
  const [call] = pendingCalls(fixture.services.db)
  const receipt = { attemptId: call.attemptId, receiptId: 'charge', outcome: 'charged', input: 20, output: 10, costMicros: 5 }
  await host.send(user, '/api/admin/model-receipts', receipt)
  await host.send(user, '/api/admin/model-receipts', receipt)
  expect(await host.send(member, settingsPath)).toMatchObject({ usedMicros: 5, unpricedCalls: 0, reservedTokens: 0 })
  await expect(host.ask(personal('insufficient'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledOnce()
})

it('reserves the prompt and tool descriptions once in the Pi request', async () => {
  const host = await api()
  const holds: number[] = []
  request.mockImplementation(async () => {
    const row = fixture.services.db.prepare("SELECT reserved FROM agent_model_calls WHERE state='reserved'").get()!
    holds.push(Number(row.reserved))
    return metered()
  })
  const prompt = '额外系统指令'.repeat(80)
  const description = '扩展工具说明'.repeat(50)
  await host.ask(personal('base'))
  fixture.personal.mockReturnValue({ instructions: '偏好标记' + prompt, tools: [fixture.memory] })
  await host.ask(personal('more'))
  fixture.memory.description += description
  await host.ask(personal('tool'))
  expect(payload(2).messages[0].content).toContain(prompt)
  expect(JSON.stringify(payload(2).tools)).toContain(description)
  expect(holds[1] - holds[0]).toBe(Buffer.byteLength(prompt))
  expect(holds[2] - holds[1]).toBe(Buffer.byteLength(description))
})

it('retains unconfirmed charges after restart and releases gateway holds on preflight failure', async () => {
  const remote = gateway()
  const models = [{ id: 'flat', cost: { input: 0, output: 0, requestUsd: 0.04 } }]
  const host = await api('new-api', () => remote, models)
  await host.configure({ ...policy, allowedModels: ['flat'], monthlyTokens: null, monthlyBudgetMicros: 40000 })
  remote.balance.mockResolvedValueOnce(null)
  await expect(host.ask(personal('preflight'))).rejects.toMatchObject({ code: 'gateway_unavailable' })
  expect(await host.send(member, settingsPath)).toMatchObject({ usedMicros: 0, reservedMicros: 0 })
  request.mockResolvedValueOnce(response('reply without usage'))
  await host.ask(personal('unpriced'))
  const reopened = await api('new-api', () => remote, models)
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedMicros: 0, reservedMicros: 40000 })
  await expect(reopened.ask(personal('overspend'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledOnce()
})

it('sends extended efforts on the provider request and reads them back from run history', async () => {
  const host = await api()
  await host.configure(policy)
  for (const level of ['minimal', 'xhigh', 'max', 'off']) {
    const choice = { model: 'reason', reasoning: level }
    await host.send(member, settingsPath, choice)
    const input = personal('effort-' + level)
    request.mockResolvedValueOnce(metered())
    await host.ask(input)
    expect(payload(request.mock.calls.length - 1)).toMatchObject({ reasoning_effort: level === 'off' ? 'none' : level })
    expect(await host.insight(input.id)).toMatchObject(choice)
  }
})

it('shows recorded instructions, visible provider text and tool I/O only on the owner content endpoint', async () => {
  const host = await api()
  const job = personal('content')
  job.history = [{ ...source, id: 'yesterday', seq: 1, text: '周日有空' }]
  request.mockResolvedValueOnce(metered({ reasoning_content: '核对活动场次。', tool_calls: [
    toolCall(0, 'slot', 'search', { name: '画展' }),
  ] }, 'tool_calls')).mockResolvedValueOnce(metered({ content: '有名额。', reasoning_content: '核对剩余名额。' }))
  await host.ask(job)
  const basic = await host.insight(job.id)
  expect(JSON.stringify(basic)).not.toMatch(/核对活动场次|有名额|周日有空|画展|"body"/)
  const info = await host.content(job.id)
  const [first, second] = info.rounds!
  expect(first.thinkingText).toBe('核对活动场次。')
  expect(first.items![0].body).toContain('偏好标记')
  expect(first.items!.find(row => row.name === 'search')?.body).toContain('根据活动名称查询')
  expect(first.items!.slice(-2)).toMatchObject([{ kind: 'user', body: '周日有空' }, { kind: 'input', body: job.source.text }])
  expect(first.response).toMatchObject([{ kind: 'toolCall', name: 'search', body: expect.stringContaining('画展') }])
  expect(second.items!.at(-1)).toMatchObject({ kind: 'toolResult', name: 'search', body: '活动：画展' })
  expect(second.thinkingText).toBe('核对剩余名额。')
  expect(second.response).toMatchObject([{ kind: 'assistant', body: '有名额。' }])
  await host.content(job.id, peer, 404)
  await host.content(job.id, user, 404)
  fixture.personal.mockReturnValue({ instructions: '已变更', tools: [] })
  expect(await (await api()).content(job.id)).toEqual(info)
  expect(request).toHaveBeenCalledTimes(2)
})

it('filters credentials from request and response bodies and protects credential-bearing thinking', async () => {
  const host = await api()
  const job = personal('filtered')
  job.source.text = 'Authorization: Bearer x-abcd'
  request.mockResolvedValueOnce(metered({ reasoning_content: 'direct-secret', content: '不展示凭据' }))
  await host.ask(job)
  const info = await host.content(job.id)
  expect(info.rounds![0].items!.at(-1)).toMatchObject({ kind: 'input', withheld: true })
  expect(info.rounds![0].thinkingWithheld).toBe(true)
  expect(JSON.stringify(info)).not.toMatch(/x-abcd|direct-secret/)
})

it('enforces assignments and optimistic versions, pins a run to the real Pi model, and persists requester-only insights', async () => {
  const host = await api()
  const choice = { model: 'reason', reasoning: 'high' }
  await host.send(member, accountsPath, undefined, 403)
  await host.send(member, accountsPath + '/' + peer.id, policy, 403)
  await host.send(member, settingsPath, choice, 403)
  await host.send(member, settingsPath, { ...choice, apiKey: 'private-key', baseUrl: 'https://private.test' }, 400)
  const granted = await host.configure(policy)
  expect(granted).toMatchObject({ version: 1, monthlyTokens: 100_000, usedTokens: 0, remainingQuota: null })
  expect(await host.configure(policy)).toEqual(granted)
  await host.configure({ ...policy, operationId: 'stale' }, 409)
  await host.configure({ ...policy, enabled: false }, 409)
  await host.configure({ ...policy, operationId: 'quota', version: 1, quotaDelta: 1 }, 400)
  await host.send(member, settingsPath, { ...choice, reasoning: 'medium' }, 403)
  expect(await host.send(member, settingsPath, choice)).toMatchObject(choice)
  const input = personal('run/raw')
  request.mockResolvedValueOnce(metered({ reasoning_content: '隐藏思考', content: '私人答案' }))
  await expect(host.ask(input)).resolves.toBe('私人答案')
  expect(payload()).toMatchObject({ model: 'reason', reasoning_effort: 'high' })
  const info = await host.insight(input.id)
  expect(info).toMatchObject({ ...choice, runId: input.id, contextWindow: 65536, status: 'succeeded',
    inputTokens: 21, outputTokens: 9, totalTokens: 30, firstTokenMs: expect.any(Number) })
  expect(info.context.input).toBeGreaterThan(0)
  expect(info.context.instructions).toBeGreaterThan(0)
  expect(info.context.tools).toBeGreaterThan(0)
  await host.insight(input.id, peer, 404)
  await host.insight(input.id, user, 404)
  const reopened = await api()
  expect(await reopened.send(member, settingsPath)).toMatchObject({ ...choice, usedTokens: 30 })
  expect(await reopened.insight(input.id)).toEqual(info)
  await reopened.send(member, settingsPath, { model: 'fast', reasoning: 'off' })
  expect(await reopened.ask(input)).toBe('私人答案')
  expect(request).toHaveBeenCalledTimes(1)
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedTokens: 30 })
  expect(await reopened.send(peer, settingsPath)).toMatchObject({ usedTokens: 0, models: [{ id: 'fast' }] })
})

it('reserves before dispatch, rejects concurrent overspend, and accounts by UTC month across restart', async () => {
  const host = await api()
  await host.configure({ ...policy, monthlyTokens: 0 })
  await expect(host.ask(personal('plan:empty'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).not.toHaveBeenCalled()
  expect(await host.insight('plan:empty')).toMatchObject({ status: 'failed', errorCode: 'quota_exhausted' })
  await host.configure({ ...policy, operationId: 'restore', version: 1, monthlyTokens: 5000 })
  let finish!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = host.ask(personal('plan:pending'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(payload().max_tokens).toBeLessThanOrEqual(2048)
  await expect(host.ask(personal('concurrent'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledOnce()
  finish(metered())
  await pending
  expect(await host.send(member, settingsPath)).toMatchObject({ usedTokens: 30 })
  const original = await host.insight('plan:pending')
  fixture.services.db.prepare("UPDATE agent_model_calls SET period='2000-01'").run()
  const reopened = await api()
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedTokens: 0, monthlyTokens: 5000 })
  expect(await reopened.insight('plan:pending')).toEqual(original)
})

it('publishes committed settings for other sessions once, without notifying unrelated users', async () => {
  const host = await api()
  const prefs = { model: 'reason', reasoning: 'low' }
  await host.send(member, settingsPath, prefs, 403)
  await host.configure(policy)
  await host.configure(policy)
  await host.send(member, settingsPath, prefs)
  await host.send(member, settingsPath, prefs)
  const settings = { kind: 'agent', key: 'settings' }
  expect(await host.send(member, '/api/sync')).toEqual({
    changes: [{ seq: 1, ...settings }, { seq: 2, ...settings }], cursor: 2, more: false,
  })
  expect(await host.send(member, '/api/sync?after=1')).toMatchObject({ changes: [{ seq: 2, ...settings }] })
  expect(await host.send(peer, '/api/sync')).toMatchObject({ changes: [] })
  expect(await host.send(user, '/api/sync')).toMatchObject({ changes: [{ kind: 'agent', key: 'model-accounts' }] })
  const notify = fixture.services.notify
  fixture.services.notify = (...args) => {
    notify(...args)
    throw new UserError('写入中断', 503)
  }
  await host.send(member, settingsPath, { model: 'fast', reasoning: 'off' }, 503)
  expect(await host.send(member, settingsPath)).toMatchObject(prefs)
  expect(await host.send(member, '/api/sync?after=2')).toMatchObject({ changes: [] })
})

it('routes an attachment to the selected direct channel and retains its unresolved reservation through restart', async () => {
  const host = await api()
  const channel = { id: crypto.randomUUID(), version: 0, name: 'Images', enabled: true, api: 'anthropic-messages',
    baseUrl: 'https://vision.example.com', apiKey: 'vision-secret', models: [{ id: 'fast', cost: { input: 2, output: 3 } }] }
  const saved = await host.app.request('/api/admin/model-channels', { method: 'POST', body: JSON.stringify(channel),
    headers: { user: user.id, 'Content-Type': 'application/json' } })
  expect(saved.status).toBe(200)
  const id = fixture.agent.accounts.catalog().models.find(model => model.channelName === 'Images')!.id
  await host.configure({ ...policy, allowedModels: [id], monthlyTokens: null })
  const job = personal('direct-media')
  const read = () => createInsights(fixture.services, fixture.agent.accounts)(job)
    .readAttachment('photo', 'image/png', Buffer.from('private-body'), { signal, check() {} })
  const post = vi.spyOn(network, 'requestPublic').mockRejectedValueOnce(new Error('private-network'))
  try {
    await expect(read()).rejects.toMatchObject({ status: 502 })
    const [url, , body] = post.mock.calls[0]
    expect(url.href).toBe('https://vision.example.com/v1/messages')
    expect(body?.headers.get('x-api-key')).toBe('vision-secret')
    expect(JSON.parse(body!.body).model).toBe('fast')
    const [call] = pendingCalls(fixture.services.db)
    expect(call).toMatchObject({ upstream: 'fast', channel: 'Images', api: 'anthropic-messages' })
    expect(JSON.stringify(call)).not.toMatch(/private-|secret|photo/)
    await api()
    await expect(read()).rejects.toMatchObject({ code: 'settlement_unknown' })
    expect(post).toHaveBeenCalledOnce()
    expect(pendingCalls(fixture.services.db)).toEqual([call])
  } finally {
    post.mockRestore()
  }
})

it('tracks safe tool timings live and halts a second model call when the assignment is revoked', async () => {
  const host = await api()
  let finish!: (value: string) => void
  fixture.search.execute = () => new Promise(resolve => { finish = resolve })
  request.mockResolvedValueOnce(metered({ tool_calls: [{ index: 0, type: 'function', id: 'call',
    function: { name: 'search', arguments: JSON.stringify({ name: '私人查询' }) } }] }, 'tool_calls'))
  const pending = host.ask(personal('tool'))
  await vi.waitFor(() => expect(finish).toBeDefined())
  expect(await host.insight('tool')).toMatchObject({ status: 'running', totalTokens: 30,
    tools: [{ name: 'search', status: 'running', durationMs: expect.any(Number) }] })
  await host.configure({ ...policy, allowedModels: ['reason'] })
  finish('私人答案')
  await expect(pending).rejects.toMatchObject({ status: 403 })
  expect(await host.insight('tool')).toMatchObject({ status: 'failed', errorCode: 'model_not_allowed',
    tools: [{ name: 'search', status: 'failed', durationMs: expect.any(Number) }] })
  expect(request).toHaveBeenCalledOnce()
})

it('exposes source counts, measured web results and public hostnames without queries or attachment names', async () => {
  const host = await api()
  const web = tool('web_search')
  const output = JSON.stringify({ results: [
    { url: 'https://docs.example.org/私人查询?k=private-id', snippet: '私人答案' },
    { url: 'https://docs.example.org/2' }, { url: 'https://news.example.com/#secret' },
    { url: 'http://127.0.0.1/' }, { url: 'https://user:password@private.example.org' },
  ] })
  web.execute = async () => output
  fixture.community.mockReturnValue({ instructions: '', tools: [web] })
  const job = personal('search')
  job.history = [
    { ...source, id: 'truncated', seq: 0, text: '超长'.repeat(5000),
      attachments: [{ id: 'excluded', name: 'private.pdf', mime: 'application/pdf', size: 1 }] },
    { ...source, id: 'old', seq: 1, text: '私人查询' },
  ]
  job.source.attachments = [{ id: 'file', name: 'private-notes.pdf', mime: 'application/pdf', size: 1 }]
  job.historyExcluded = 4
  job.personalSources = { goalCount: 2, skillCount: 1, memoryCount: 0 }
  job.contextPolicy = { version: 1, memoryEnabled: false, historyLimit: 6, afterSeq: 0 }
  request.mockResolvedValueOnce(invocation(web.name, { name: '私人查询' })).mockResolvedValueOnce(metered())
  await host.ask(job)
  const info = await host.insight(job.id)
  expect(info.sources).toEqual({ historyMessages: 1, historyExcluded: 5, attachments: 1, toolCount: payload().tools.length,
    goalCount: 2, skillCount: 1, memoryCount: 0, memoryEnabled: false })
  expect(info.tools).toMatchObject([{ name: 'web_search', round: 1, resultCount: 5, outputBytes: Buffer.byteLength(output),
    domains: ['docs.example.org', 'news.example.com'] }])
  expect(stored(job.id).json).not.toMatch(/private-|私人|https?:|127\.0|secret|password|\.pdf/)
})

it('allowlists nested fields on old and new run records and omits only items from batch reads', async () => {
  const host = await api()
  request.mockResolvedValueOnce(metered())
  await host.ask(personal('legacy'))
  const { json, startedAt } = stored('legacy')
  const data = JSON.parse(json)
  data.steps = { 5: { name: 'search', status: 'done', startedAt: startedAt + 12, durationMs: 3, raw: 'private-input' } }
  data.internal = 'private-extra'
  data.sources.instructions = 'private-prompt'
  data.context.raw = 'private-context'
  data.rounds[0].thinking = 'private-thinking'
  data.rounds[0].publicSummary = 'private-unverified'
  data.rounds[0].items[0].text = 'private-text'
  for (const details of [true, false]) {
    const info = publicRun(JSON.stringify(data), startedAt, details)
    expect(JSON.stringify(info)).not.toMatch(/private-|callId|startedAt|thinkingSince/)
    expect(Object.hasOwn(info.rounds![0], 'items')).toBe(details)
  }
  delete data.sources
  delete data.rounds
  delete data.runtime
  fixture.services.db.prepare('UPDATE agent_runs SET progress=? WHERE runId=?').run(JSON.stringify(data), 'legacy')
  expect((await host.insight('legacy')).tools).toEqual([{ name: 'search', status: 'done', offsetMs: 12, durationMs: 3 }])
})

it('separates public assistants, operations and personal group delegations from the owner of a mentioned agent', async () => {
  const host = await api()
  request.mockImplementation(async () => metered())
  const owner = personal('group')
  await host.ask({ ...owner, scope: 'group', agent: personal('other', peer).agent })
  await host.ask({ ...personal('public'), scope: 'group', agent: { id: 'agent:events', kind: 'agent', name: '活动' } })
  await host.ask({ ...personal('ops', user), scope: 'ops', agent: { id: 'agent:ops', kind: 'agent', name: '运营' } })
  const { accounts } = await host.report()
  expect(Object.fromEntries(accounts.map(account => [account.id, account.usedTokens])))
    .toEqual({ u: 0, member: 30, peer: 0, community: 30, operations: 30 })
  await host.configure({ ...policy, enabled: false }, 200, 'community')
  await expect(host.ask({ ...personal('again'), scope: 'group', agent: { id: 'agent:events', kind: 'agent', name: '活动' } }))
    .rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledTimes(3)
})

function gateway() {
  return {
    balance: vi.fn<ModelGateway['balance']>(async () => 91), configure: vi.fn(async () => {}),
    credentials: vi.fn(async () => ({ apiKey: 'gateway-secret', baseUrl: 'https://private-gateway.test/v1' })),
  } satisfies ModelGateway
}

it.each([
  { first: 'agent:alice', second: 'agent:events', payer: { kind: 'user', id: 'alice' } },
  { first: 'agent:events', second: 'agent:alice', payer: { kind: 'community', id: 'community' } },
])('inherits the budget of $first for $second on a collaboration, including replay', async ({ first, second, payer }) => {
  const remote = gateway()
  await api('new-api', () => remote)
  const chat = messaging()
  fixture.services.chat = chat.chat
  chat.services.respond = fixture.agent.respond
  request.mockImplementation(async () => metered())
  try {
    const group = await chat.create({ kind: 'group', delegateId: 'agent:alice', memberIds: ['agent:events'] })
    const task = { clientRequestId: 'two', text: '安排看展', agentIds: [first, second] }
    const path = 'conversations/' + group.id + '/collaborations'
    const sent = await chat.request(chat.alice, path, task)
    await expect.poll(async () => (await chat.messages(group.id)).map(m => m.status)).toEqual(['sent', 'sent', 'sent'])
    expect(await chat.request(chat.alice, path, task)).toEqual(sent)
    expect(remote.credentials.mock.calls).toEqual([[payer, 'fast'], [payer, 'fast']])
    expect(fixture.services.db.prepare('SELECT subject,totalTokens FROM agent_model_calls ORDER BY id').all())
      .toEqual([{ subject: payer.id, totalTokens: 30 }, { subject: payer.id, totalTokens: 30 }])
  } finally {
    chat.chat.close()
    chat.db.close()
  }
})

it('admits one call at the default floor of 1 and blocks the next after a simulated charge of 5', async () => {
  vi.stubEnv('NEW_API_MIN_QUOTA', undefined)
  const remote = gateway()
  const host = await api('new-api', () => remote)
  let balance = 1
  remote.balance.mockImplementation(async () => balance)
  request.mockImplementationOnce(async () => {
    balance -= 5
    return metered()
  })
  await host.ask(personal('one'))
  expect(await host.send(member, settingsPath)).toMatchObject({ remainingQuota: -4, usedTokens: 30 })
  await expect(host.ask(personal('two'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledOnce()
  expect(await host.send(member, settingsPath)).toMatchObject({ remainingQuota: -4, reservedTokens: 0 })
})

it('shares one gateway slot across concurrent collaboration turns and admits another payer independently', async () => {
  vi.stubEnv('NEW_API_MIN_QUOTA', undefined)
  const remote = gateway()
  const host = await api('new-api', () => remote)
  const root: Run = { ...personal('root'), scope: 'group', collaborationRootId: 'root' }
  const child: Run = { ...root, id: 'summary', agent: { id: 'agent:events', kind: 'agent', name: '活动' } }
  const balances = new Map([[member.id, 5], [peer.id, 5]])
  remote.balance.mockImplementation(async ({ id }) => balances.get(id) ?? null)
  let finish!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(metered())
  const pending = host.ask(root)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  try {
    await expect(host.ask(child)).rejects.toMatchObject({ code: 'rate_limited' })
    await host.ask(personal('other', peer))
    balances.set(member.id, 0)
  } finally {
    finish(metered())
    await pending
  }
  await expect(host.ask({ ...child, id: 'after' })).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledTimes(2)
  expect(fixture.services.db.prepare('SELECT subject,state,reserved FROM agent_model_calls ORDER BY id').all()).toEqual([
    { subject: member.id, state: 'settled', reserved: 0 }, { subject: peer.id, state: 'settled', reserved: 0 },
    { subject: member.id, state: 'rejected', reserved: 0 },
  ])
})

it('keeps an unknown gateway hold across restart and blocks replay even if the balance still looks sufficient', async () => {
  const remote = gateway()
  const host = await api('new-api', () => remote)
  const job = personal('plan:delayed-charge')
  request.mockRejectedValueOnce(new Error('receipt lost')).mockResolvedValueOnce(metered())
  await expect(host.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  const [call] = pendingCalls(fixture.services.db)
  const reopened = await api('new-api', () => remote)
  await expect(reopened.ask({ ...job, id: job.id + ':retry:1' })).rejects.toMatchObject({ code: 'settlement_unknown' })
  expect(remote.balance).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledOnce()
  await reopened.ask(personal('independent'))
  expect(request).toHaveBeenCalledTimes(2)
  expect(pendingCalls(fixture.services.db)).toEqual([call])
  expect(await reopened.send(member, settingsPath)).toMatchObject({ usedTokens: 30, reservedTokens: call.reserved })
})

it('holds the gateway slot while checking the live Quota floor and releases preflight failures', async () => {
  vi.stubEnv('NEW_API_MIN_QUOTA', '5')
  const remote = gateway()
  const host = await api('new-api', () => remote)
  await host.configure(policy)
  remote.balance.mockClear()
  let resolve!: (quota: number) => void
  remote.balance.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const first = expect(host.ask(personal('first'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  await vi.waitFor(() => expect(resolve).toBeDefined())
  await expect(host.ask(personal('second'))).rejects.toMatchObject({ code: 'rate_limited' })
  expect(remote.balance).toHaveBeenCalledOnce()
  resolve(1)
  await first
  expect(remote.credentials).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(fixture.services.db.prepare('SELECT state,reserved FROM agent_model_calls').all())
    .toEqual([{ state: 'rejected', reserved: 0 }])
  remote.balance.mockResolvedValueOnce(5)
  request.mockResolvedValueOnce(metered())
  await expect(host.ask(personal('after'))).resolves.toBe('私人答案')
  expect(await host.insight('after')).toMatchObject({ totalTokens: 30 })
})

it('routes only through the gateway with per-subject credentials and idempotent policy changes', async () => {
  const remote = gateway()
  const host = await api('new-api', () => remote)
  const grant = { ...policy, quotaDelta: 150 }
  const [result, duplicate] = await Promise.all([host.configure(grant), host.configure(grant)])
  expect(duplicate).toEqual(result)
  expect(result.remainingQuota).toBe(91)
  expect(await host.configure(grant)).toEqual(result)
  expect(remote.configure).toHaveBeenCalledExactlyOnceWith({ id: member.id, kind: 'user' },
    { enabled: true, allowedModels: policy.allowedModels, operationId: 'grant', quotaDelta: 150 })
  request.mockResolvedValueOnce(metered())
  expect(await host.ask(personal('remote'))).toBe('私人答案')
  expect(remote.credentials).toHaveBeenCalledExactlyOnceWith({ id: member.id, kind: 'user' }, 'fast')
  expect(String(request.mock.calls[0][0])).toBe('https://private-gateway.test/v1/chat/completions')
  expect(new Headers(request.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer gateway-secret')
  expect(await host.send(member, settingsPath)).toMatchObject({ remainingQuota: 91, usedTokens: 30 })
  remote.balance.mockResolvedValueOnce(0)
  await expect(host.ask(personal('empty'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  remote.credentials.mockRejectedValueOnce(new Error('private-secret'))
  await expect(host.ask(personal('unreachable'))).rejects.toMatchObject({ code: 'gateway_unavailable' })
  expect(request).toHaveBeenCalledOnce()
})

it('fails closed for missing, broken and uncertain gateway operations and never falls back to direct', async () => {
  for (const open of [undefined, () => { throw new Error('private-secret') }]) {
    const host = await api('new-api', open)
    await host.configure(policy, 503)
    expect(await host.send(member, settingsPath)).toMatchObject({ mode: 'new-api', remainingQuota: null })
    await expect(host.ask(personal(crypto.randomUUID()))).rejects.toMatchObject({ code: 'gateway_unavailable' })
  }
  const remote = gateway()
  remote.configure.mockRejectedValueOnce(new Error('private-secret'))
  const host = await api('new-api', () => remote)
  await host.configure(policy, 503)
  const reopened = await api('new-api', () => remote)
  await reopened.configure({ ...policy, operationId: 'different' }, 409)
  await expect(reopened.ask(personal('uncertain'))).rejects.toMatchObject({ code: 'account_not_ready' })
  await reopened.configure(policy)
  remote.balance.mockResolvedValueOnce(null)
  await expect(reopened.ask(personal('unknown'))).rejects.toMatchObject({ code: 'gateway_unavailable' })
  expect(request).not.toHaveBeenCalled()
})

it('retains an uncertain capped call across shutdown and does not dispatch the same Pi turn twice', async () => {
  const host = await api()
  await host.configure({ ...policy, monthlyTokens: 5000 })
  request.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')))
  }))
  const job = personal('plan:restart')
  const pending = expect(host.ask(job)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  await fixture.agent.close()
  await pending
  const reopened = await api()
  await expect(reopened.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  expect(await reopened.insight(job.id)).toMatchObject({ status: 'failed', totalTokens: null, errorCode: 'settlement_unknown' })
  await expect(reopened.ask(personal('later'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledOnce()
})

it.each(['unlimited', 'capped', 'gateway'] as const)('recovers the %s plan only after an unbilled receipt, including changed retry IDs', async kind => {
  const remote = gateway()
  const mode = kind === 'gateway' ? 'new-api' : 'direct'
  const host = await api(mode, () => remote)
  if (kind === 'capped') await host.configure(policy)
  request.mockRejectedValueOnce(new Error('private-network')).mockResolvedValueOnce(metered())
  const job = personal('plan:delivery')
  await expect(host.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  const reopened = await api(mode, () => remote)
  const pending = pendingCalls(fixture.services.db)
  expect(pending).toHaveLength(1)
  expect(pending[0]).toMatchObject({ mode, subject: member.id, upstream: 'fast' })
  expect(pending[0].reserved).toBeGreaterThan(0)
  await expect(reopened.ask({ ...job, id: 'plan:delivery:retry:1' })).rejects.toMatchObject({ code: 'settlement_unknown' })
  await expect(reopened.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  expect(request).toHaveBeenCalledOnce()
  expect(pendingCalls(fixture.services.db)).toEqual(pending)
  const receipt = { attemptId: pending[0].attemptId, receiptId: 'released', outcome: 'not-charged' }
  await reopened.send(user, '/api/admin/model-receipts', receipt)
  await expect(reopened.ask(job)).resolves.toBe('私人答案')
  await reopened.send(user, '/api/admin/model-receipts', receipt)
  await expect(reopened.ask(job)).resolves.toBe('私人答案')
  expect(request).toHaveBeenCalledTimes(2)
  expect(await reopened.insight(job.id)).toMatchObject({ totalTokens: 30, status: 'succeeded' })
  const attempts = fixture.services.db.prepare('SELECT state,callId,reserved FROM agent_model_calls ORDER BY id').all()
  expect(attempts).toEqual([{ state: 'rejected', callId: pending[0].callId, reserved: 0 },
    { state: 'settled', callId: pending[0].callId, reserved: 0 }])
})

it('shows a reviewed charge without a result and never submits it again', async () => {
  const host = await api()
  request.mockRejectedValueOnce(new Error('private-network'))
  const job = personal('plan:lost')
  await expect(host.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  const [item] = pendingCalls(fixture.services.db)
  const receipt = { attemptId: item.attemptId, receiptId: 'billed', outcome: 'charged', input: 7, output: 3, costMicros: 10 }
  await host.send(user, '/api/admin/model-receipts', receipt)
  expect(await host.insight(job.id)).toMatchObject({ totalTokens: 10, summary: expect.stringContaining('结果缺失'),
    rounds: [{ inputTokens: 7, outputTokens: 3, costUsd: 0.00001 }] })
  await expect(host.ask({ ...job, id: job.id + ':retry:1' })).rejects.toThrow(/已计费/)
  expect(request).toHaveBeenCalledOnce()
})

it('settles all rounds once, records only public events and applies a preference change on the next run', async () => {
  const host = await api()
  await host.configure(policy)
  fixture.search.execute = async () => {
    await host.send(member, settingsPath, { model: 'reason', reasoning: 'low' })
    return '私人查询'
  }
  request.mockResolvedValueOnce(metered({ tool_calls: [{ index: 0, type: 'function', id: 'call',
    function: { name: 'search', arguments: JSON.stringify({ name: '私人查询' }) } }] }, 'tool_calls'))
    .mockResolvedValueOnce(metered()).mockResolvedValueOnce(metered())
  const input = personal('steps')
  await Promise.all([host.ask(input), host.ask(input)])
  expect(request).toHaveBeenCalledTimes(2)
  expect(payload(1)).toMatchObject({ model: 'fast' })
  const info = await host.insight(input.id)
  expect(info).toMatchObject({ model: 'fast', reasoning: 'off', totalTokens: 60,
    rounds: [
      { index: 1, status: 'done', inputTokens: 21, outputTokens: 9, cacheReadTokens: 6, reasoningTokens: 3 },
      { index: 2, status: 'done', inputTokens: 21, outputTokens: 9, firstTokenMs: expect.any(Number) },
    ],
    tools: [{ name: 'search', status: 'done', durationMs: expect.any(Number), round: 1,
      inputBytes: Buffer.byteLength(JSON.stringify({ name: '私人查询' })), outputBytes: Buffer.byteLength('私人查询') }] })
  const [first, second] = info.rounds!
  expect(first.firstTokenMs).toBeUndefined()
  expect(first.costUsd).toBeUndefined()
  expect(info.firstTokenMs).toBe(second.offsetMs + second.firstTokenMs!)
  expect(first.durationMs).toBeTypeOf('number')
  expect(info.tools[0].offsetMs).toBeGreaterThanOrEqual(first.offsetMs + first.durationMs!)
  expect(second.offsetMs).toBeGreaterThanOrEqual(info.tools[0].offsetMs! + info.tools[0].durationMs!)
  expect(info.context).toEqual(second.context)
  expect(second.context.tools).toBeGreaterThan(first.context.tools)
  expect(second.items?.slice(-3)).toMatchObject([{ kind: 'input' }, { kind: 'assistant' }, { kind: 'toolResult', name: 'search' }])
  expect(first.toolNames).toContain('search')
  expect(second.items?.reduce((sum, item) => sum + item.tokens, 0)).toBe(Object.values(info.context).reduce((a, b) => a + b))
  const { json, startedAt } = stored(input.id)
  expect(publicRun(json, startedAt, false)).toEqual({ ...info, rounds: info.rounds!.map(({ items, ...round }) => round) })
  await host.ask(personal('next'))
  expect(payload(2)).toMatchObject({ model: 'reason', reasoning_effort: 'low' })
  expect(await host.send(member, settingsPath)).toMatchObject({ usedTokens: 90 })
  await host.send(member, settingsPath, { model: 'reason', reasoning: 'off' })
  request.mockResolvedValueOnce(metered())
  await host.ask(personal('off'))
  expect(payload(3)).toMatchObject({ model: 'reason', reasoning_effort: 'none' })
  for (const table of ['agent_runs', 'agent_model_calls', 'agent_policy_changes']) {
    const data = fixture.services.db.prepare('SELECT * FROM ' + table).all()
    expect(JSON.stringify(data)).not.toMatch(/私人|隐藏思考|偏好标记|https?:|secret/)
  }
})

it('releases an explicit refusal and never records unknown streaming usage as zero', async () => {
  const host = await api()
  await host.configure({ ...policy, monthlyTokens: 5000 })
  request.mockResolvedValueOnce(new Response('private-secret', { status: 401 }))
    .mockResolvedValueOnce(response('私人答案'))
  await expect(host.ask(personal('denied'))).rejects.toMatchObject({ status: 502 })
  expect((await host.insight('denied')).rounds).toMatchObject([{ status: 'failed', inputTokens: null, outputTokens: null }])
  expect(await host.ask(personal('unreported'))).toBe('私人答案')
  expect(await host.insight('unreported')).toMatchObject({ status: 'succeeded', totalTokens: null, errorCode: 'settlement_unknown',
    rounds: [{ status: 'done', inputTokens: null, outputTokens: null }] })
  await expect(host.ask(personal('overspend'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).toHaveBeenCalledTimes(2)
})

it('reports the provider billed price independently of the quota token counts', async () => {
  vi.stubEnv('MODEL_BASE_URL', 'https://openrouter.ai/api/v1')
  const host = await api()
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cost: 0.00125, is_byok: false }
  request.mockResolvedValueOnce(new Response(chunk({ content: '完成' }, 'stop') +
    'data: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n', { headers }))
  await host.ask(personal('price'))
  expect(await host.insight('price')).toMatchObject({ totalTokens: 15, rounds: [{ costUsd: usage.cost }] })
  expect(await host.send(member, settingsPath)).toMatchObject({ usedMicros: 1250 })
})

it('closes the active reasoning interval when the user stops the model', async () => {
  const host = await api()
  const abort = new AbortController()
  request.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(chunk({ reasoning_content: '隐藏思考' })))
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
    },
  }), { headers }))
  const pending = expect(host.ask(personal('stop-thinking'), abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect.poll(async () => (await host.insight('stop-thinking')).rounds?.[0]?.thinkingActive).toBe(true)
  abort.abort()
  await pending
  const info = await host.insight('stop-thinking')
  expect(info).toMatchObject({ status: 'stopped', firstTokenMs: null, rounds: [
    { status: 'stopped', thinkingActive: false, thinkingMs: expect.any(Number), inputTokens: null, outputTokens: null },
  ] })
  expect(stored('stop-thinking').json).not.toMatch(/隐藏思考|thinkingSince|publicSummary/)
})

function deviceRun(id: string): Run {
  return { ...personal(id), execution: { deviceId: 'desktop', allowHandoff: true } }
}

function devices(dispatch: DeviceBroker['dispatch'], tools: LocalToolName[] = ['device_time']) {
  fixture.services.devices = { capabilities: () => tools, dispatch, close() {} }
}

it('keeps codemode off the instance even when a device can run scripts', async () => {
  const dispatch = vi.fn()
  devices(dispatch, ['codemode'])
  request.mockResolvedValueOnce(metered())
  await fixture.agent.respond(run, fixture.onText, signal)
  const names = payload().tools.map((tool: { function: { name: string } }) => tool.function.name)
  expect(names).toContain('search')
  expect(names).not.toContain('codemode')
  expect(dispatch).not.toHaveBeenCalled()
})

function toolCall(index: number, id: string, name: string, args: object = {}) {
  return { index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

it('accepts only issued calls, authenticated rounds and the authoritative server answer from a device session', async () => {
  const remote = gateway()
  const host = await api('new-api', () => remote)
  await host.configure(policy)
  await host.send(member, settingsPath, { model: 'reason', reasoning: 'high' })
  const job = deviceRun('device')
  job.history = [
    { ...source, seq: 1, id: 'a', text: '可见历史' },
    { ...source, seq: 2, id: 'b', conversationId: 'elsewhere', text: '越界' },
    { ...source, seq: 3, id: 'c', status: 'failed', text: '失败内容' }, job.source,
  ]
  const steps: Message['toolSteps'] = []
  fixture.services.chat.recordToolStep = (_run, _id, step) => steps.push(step)
  const report = vi.fn()
  fixture.services.communityModule!.recordUsage = report
  request.mockResolvedValueOnce(metered({ reasoning_content: '隐藏思考', content: '查询中', tool_calls: [
    toolCall(0, 'first', 'search', { name: '画展' }), toolCall(1, 'second', 'folder_read', { path: 'notes/today.txt' }),
  ] }, 'tool_calls')).mockResolvedValueOnce(metered({ content: '私人答案', reasoning_content: '隐藏思考' }))
  devices(async (run, { tools, step, answer }) => {
    expect(run).toBe(job)
    expect(tools.map(tool => tool.name)).toEqual(['remember', 'search', 'device_time', 'folder_read'])
    expect(JSON.stringify(tools)).not.toMatch(/execute|secret|标记/)
    expect(answer).toThrow(UserError)
    await expect(step({ kind: 'finish', text: '伪造答案' } as DeviceStep)).rejects.toMatchObject({ status: 400 })
    await expect(step({ kind: 'generate', round: 0, model: 'bypass', messages: [] } as DeviceStep)).rejects.toMatchObject({ status: 400 })
    await expect(step({ kind: 'generate', round: 1 })).rejects.toMatchObject({ status: 409 })
    expect(request).not.toHaveBeenCalled()
    const [first, retry] = await Promise.all([step({ kind: 'generate', round: 0 }), step({ kind: 'generate', round: 0 })])
    expect(first).toEqual({ kind: 'turn', turn: { text: '查询中', calls: [
      { id: 'first', name: 'search', args: { name: '画展' } }, { id: 'second', name: 'folder_read', args: { path: 'notes/today.txt' } },
    ] } })
    expect(retry).toEqual(first)
    if (first.kind !== 'turn') throw new Error('missing turn')
    first.turn.calls[0].args.name = '伪造参数'
    await expect(step({ kind: 'tool', callId: 'remember' })).rejects.toMatchObject({ status: 409 })
    await expect(step({ kind: 'tool', callId: 'first', local: { text: '伪造结果' } })).rejects.toMatchObject({ status: 403 })
    await expect(step({ kind: 'tool', callId: 'second' })).rejects.toMatchObject({ status: 409 })
    await expect(step({ kind: 'tool', callId: 'second', local: { text: '长'.repeat(8001) } })).rejects.toMatchObject({ status: 400 })
    const invoke = () => step({ kind: 'tool', callId: 'first' })
    expect(await Promise.all([invoke(), invoke()])).toEqual(Array(2).fill({ kind: 'result', result: { text: '活动：画展' } }))
    await expect(step({ kind: 'finish' })).rejects.toMatchObject({ status: 409 })
    await expect(step({ kind: 'generate', round: 1 })).rejects.toMatchObject({ status: 409 })
    const approved = { kind: 'tool', callId: 'second', local: { text: '已分享的内容' } } as const
    expect(await step(approved)).toEqual(await step(approved))
    await expect(step({ ...approved, local: { text: '篡改' } })).rejects.toMatchObject({ status: 409 })
    expect(await step({ kind: 'generate', round: 1 })).toEqual({ kind: 'turn', turn: { text: '私人答案', calls: [] } })
    await expect(step({ kind: 'generate', round: 2 })).rejects.toMatchObject({ status: 409 })
    expect(answer).toThrow(UserError)
    expect(await step({ kind: 'finish' })).toEqual({ kind: 'done' })
    expect(await step({ kind: 'finish' })).toEqual({ kind: 'done' })
    expect(answer()).toBe('查询中\n\n私人答案')
    return '伪造答案'
  }, ['folder_read', 'device_time'])
  await expect(host.ask(job)).resolves.toBe('查询中\n\n私人答案')
  expect(request).toHaveBeenCalledTimes(2)
  expect(remote.credentials).toHaveBeenCalledTimes(2)
  expect(payload()).toMatchObject({ model: 'reason', reasoning_effort: 'high', messages: [
    { role: 'system', content: expect.stringContaining('偏好标记') }, { role: 'user', content: expect.stringContaining('可见历史') },
    { role: 'user', content: expect.stringContaining(job.source.text) },
  ] })
  expect(JSON.stringify(payload())).not.toMatch(/越界|失败内容|已分享的内容|health_today/)
  expect(payload(1).messages.slice(-2)).toMatchObject([
    { role: 'tool', tool_call_id: 'first', content: '活动：画展' }, { role: 'tool', tool_call_id: 'second', content: '已分享的内容' },
  ])
  expect(fixture.search.execute).toHaveBeenCalledExactlyOnceWith({ name: '画展' }, expect.any(AbortSignal))
  expect(fixture.memory.execute).not.toHaveBeenCalled()
  expect(fixture.observe).toHaveBeenCalledExactlyOnceWith(job, '查询中\n\n私人答案')
  expect(fixture.onText.mock.calls).toEqual([['查询中'], ['查询中\n\n私人答案']])
  expect(steps).toEqual([
    { name: 'search', status: 'running' }, { name: 'folder_read', status: 'running' },
    { name: 'search', status: 'done' }, { name: 'folder_read', status: 'done' },
  ])
  const info = await host.insight(job.id)
  expect(info).toMatchObject({ status: 'succeeded', totalTokens: 60,
    sources: { historyMessages: 1, toolCount: 4 },
    rounds: [{ index: 1, status: 'done', thinkingActive: false, thinkingMs: expect.any(Number), reasoningTokens: 3 },
      { index: 2, status: 'done', inputTokens: 21, outputTokens: 9 }],
    tools: [{ name: 'search', status: 'done', round: 1 }, { name: 'folder_read', status: 'done', round: 1,
      inputBytes: Buffer.byteLength(JSON.stringify({ path: 'notes/today.txt' })), outputBytes: Buffer.byteLength('已分享的内容') }] })
  expect(info.rounds![1].items?.slice(-2)).toMatchObject([{ kind: 'toolResult', name: 'search' }, { kind: 'toolResult', name: 'folder_read' }])
  const content = await host.content(job.id)
  expect(content.rounds![1].items?.at(-1)).toMatchObject({ kind: 'toolResult', name: 'folder_read', withheld: true })
  expect(content.rounds![1].thinkingWithheld).toBe(true)
  expect(JSON.stringify(content)).not.toMatch(/已分享的内容|today.txt|私人答案/)
  expect(stored(job.id).json).not.toMatch(/已分享的内容|notes|today.txt|伪造|隐藏思考|publicSummary|标记/)
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ status: 'succeeded', totalTokens: 60, model: 'openai/reason' }))
  expect(JSON.stringify(fixture.services.db.prepare('SELECT * FROM agent_device_steps').all())).not.toMatch(/隐藏思考|secret|标记|伪造/)
  const reopened = await api('new-api', () => remote)
  await expect(reopened.ask(job)).resolves.toBe('查询中\n\n私人答案')
  expect(await reopened.insight(job.id)).toEqual(info)
  await expect(reopened.ask({ ...job, execution: undefined })).rejects.toMatchObject({ status: 409 })
  expect(fixture.observe).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledTimes(2)
})

it('replays stored approvals and tool results after shutdown and hands off only the remaining server work', async () => {
  const host = await api()
  const job = deviceRun('device-resume')
  request.mockResolvedValueOnce(metered({ tool_calls: [
    toolCall(0, 'today', 'device_time'), toolCall(1, 'search', 'search', { name: '展览' }),
  ] }, 'tool_calls')).mockResolvedValueOnce(metered({ tool_calls: [
    toolCall(0, 'search', 'search', { name: '音乐' }),
  ] }, 'tool_calls')).mockResolvedValueOnce(metered())
  let interrupted: DeviceSession | undefined
  devices(async (_run, session) => {
    await session.step({ kind: 'generate', round: 0 })
    await session.step({ kind: 'tool', callId: 'today', local: { text: '10:01' } })
    await session.step({ kind: 'tool', callId: 'search' })
    interrupted = session
    return new Promise(() => {})
  })
  const pending = expect(host.ask(job)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(interrupted).toBeDefined())
  await fixture.agent.close()
  await pending
  await expect(interrupted!.step({ kind: 'generate', round: 1 })).rejects.toMatchObject({ status: 409 })
  const reopened = await api()
  devices(async (_run, { step, handoff, answer }) => {
    expect(await step({ kind: 'generate', round: 0 })).toMatchObject({ kind: 'turn', turn: { calls: [
      { id: 'today', completed: true }, { id: 'search', completed: true },
    ] } })
    expect(await step({ kind: 'tool', callId: 'today' })).toEqual({ kind: 'result', result: { text: '10:01' } })
    expect(await step({ kind: 'tool', callId: 'search' })).toEqual({ kind: 'result', result: { text: '活动：展览' } })
    expect(await Promise.all([handoff(), handoff()])).toEqual(['私人答案', '私人答案'])
    return answer()
  })
  await expect(reopened.ask(job)).resolves.toBe('私人答案')
  expect(payload(1).messages.slice(-2)).toMatchObject([{ content: '10:01' }, { content: '活动：展览' }])
  expect(JSON.stringify(payload(1).tools)).not.toContain('device_time')
  expect(payload(2).messages.at(-1)).toMatchObject({ content: '活动：音乐' })
  expect(fixture.search.execute).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledTimes(3)
  expect(await reopened.insight(job.id)).toMatchObject({ status: 'succeeded', runtime: 'handoff', totalTokens: 90,
    rounds: [{ index: 1 }, { index: 2 }, { index: 3 }],
    tools: [{ name: 'device_time', round: 1 }, { name: 'search', round: 1 }, { name: 'search', round: 2 }] })
})

it('fences late RPCs during takeover and waits for a running service tool to commit', async () => {
  const host = await api()
  let resolve!: (text: string) => void
  fixture.search.execute = vi.fn(() => new Promise<string>(done => { resolve = done }))
  request.mockResolvedValueOnce(invocation('search', { name: '活动' })).mockResolvedValueOnce(metered())
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    const effect = step({ kind: 'tool', callId: 'c-search' })
    await vi.waitFor(() => expect(resolve).toBeDefined())
    const takeover = handoff()
    await expect(step({ kind: 'generate', round: 1 })).rejects.toMatchObject({ status: 409 })
    expect(request).toHaveBeenCalledOnce()
    resolve('核对成功')
    await effect
    return takeover
  })
  await expect(host.ask(deviceRun('takeover'))).resolves.toBe('私人答案')
  expect(fixture.search.execute).toHaveBeenCalledOnce()
  expect(payload(1).messages.at(-1)).toMatchObject({ content: '核对成功' })
})

it('rejects unavailable targets, non-personal runs, early completion and unapproved takeover', async () => {
  const host = await api()
  await expect(host.ask(deviceRun('unavailable'))).rejects.toMatchObject({ status: 503 })
  const dispatch = vi.fn(async (_run: Run, session: DeviceSession) => {
    await expect(session.handoff()).rejects.toMatchObject({ status: 403 })
    return '伪造答案'
  })
  devices(dispatch)
  await expect(host.ask({ ...deviceRun('group-device'), scope: 'group' })).rejects.toMatchObject({ status: 403 })
  await expect(host.ask(deviceRun('plan:device'))).rejects.toMatchObject({ status: 403 })
  await expect(host.ask({ ...personal('pretend'), execution: { deviceId: 'phone', allowHandoff: false } }))
    .rejects.toMatchObject({ status: 409 })
  expect(dispatch).toHaveBeenCalledOnce()
  expect(fixture.observe).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('does not fabricate a missing local approval or forward rejected data', async () => {
  const host = await api()
  const tools: LocalToolName[] = ['health_today']
  request.mockResolvedValueOnce(invocation('health_today', {}))
    .mockResolvedValueOnce(invocation('health_today', {})).mockResolvedValueOnce(metered())
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    tools.pop()
    await expect(step({ kind: 'generate', round: 0 })).rejects.toMatchObject({ status: 403 })
    await expect(step({ kind: 'tool', callId: 'c-health_today', local: { text: '撤权数据' } })).rejects.toMatchObject({ status: 403 })
    return handoff()
  }, tools)
  await expect(host.ask(deviceRun('no-approval'))).rejects.toMatchObject({ status: 409 })
  expect(request).toHaveBeenCalledOnce()
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    await step({ kind: 'tool', callId: 'c-health_today', local: { text: '拒绝数据', error: true } })
    return handoff()
  }, ['health_today'])
  await expect(host.ask(deviceRun('declined'))).resolves.toBe('私人答案')
  expect(await host.insight('declined')).toMatchObject({ tools: [{ name: 'health_today', status: 'failed' }] })
  expect(JSON.stringify(payload(2))).not.toMatch(/撤权数据|拒绝数据/)
  expect(JSON.stringify(fixture.services.db.prepare('SELECT * FROM agent_device_steps').all())).not.toMatch(/撤权数据|拒绝数据/)
})

it.each([
  ['folder_read', { path: '../outside' }], ['folder_read', { path: 'C:\\outside' }], ['folder_read', { path: 'a/../b' }],
  ['calendar_busy', { date: '2026-02-29' }], ['device_time', { hidden: true }], ['report', {}], ['search', {}],
] as const)('rejects unadvertised or malformed model call %s %j before the device can run it', async (name, args) => {
  const host = await api()
  request.mockResolvedValueOnce(invocation(name, args))
  devices(async (_run, { step, answer }) => {
    await step({ kind: 'generate', round: 0 })
    return answer()
  }, ['calendar_busy', 'device_time', 'folder_read'])
  await expect(host.ask(deviceRun('invalid-call'))).rejects.toMatchObject({ status: name === 'report' ? 403 : 422 })
  expect(fixture.search.execute).not.toHaveBeenCalled()
  expect(fixture.report.execute).not.toHaveBeenCalled()
  expect(fixture.observe).not.toHaveBeenCalled()
})

it.each(['model', 'tool'])('never retries an interrupted %s with an unknown result, even without a cap', async phase => {
  const host = await api()
  const job = deviceRun('unknown-' + phase)
  let waiting!: AbortSignal
  if (phase === 'model') {
    request.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      waiting = init!.signal!
      waiting.addEventListener('abort', () => reject(waiting.reason))
    }))
  } else {
    request.mockResolvedValueOnce(metered({ tool_calls: [toolCall(0, 'query', 'search', { name: '展览' })] }, 'tool_calls'))
    fixture.search.execute = vi.fn((_input, signal) => new Promise<string>((_resolve, reject) => {
      waiting = signal
      signal.addEventListener('abort', () => reject(signal.reason))
    }))
  }
  devices(async (_run, { handoff }) => handoff())
  const pending = expect(host.ask(job)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(waiting).toBeDefined())
  await fixture.agent.close()
  await pending
  expect(waiting.aborted).toBe(true)
  const reopened = await api()
  await expect(reopened.ask(job)).rejects.toMatchObject({ status: 409 })
  const info = await reopened.insight(job.id)
  if (phase === 'model') expect(info).toMatchObject({ status: 'failed', totalTokens: null, errorCode: 'settlement_unknown' })
  else expect(info).toMatchObject({ status: 'failed', totalTokens: 30, tools: [{ name: 'search', status: 'failed' }] })
  expect(request).toHaveBeenCalledOnce()
  expect(fixture.search.execute).toHaveBeenCalledTimes(phase === 'model' ? 0 : 1)
  expect(fixture.observe).not.toHaveBeenCalled()
})

it('makes user cancellation terminal during a local approval and rejects a late receipt', async () => {
  const host = await api()
  const job = deviceRun('stop-device')
  const abort = new AbortController()
  request.mockResolvedValueOnce(invocation('device_time', {}))
  let late!: DeviceSession
  devices(async (_run, session) => {
    await session.step({ kind: 'generate', round: 0 })
    late = session
    return new Promise(() => {})
  })
  const pending = expect(host.ask(job, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(late).toBeDefined())
  abort.abort()
  await pending
  await expect(late.step({ kind: 'tool', callId: 'c-device_time', local: { text: '迟到' } })).rejects.toMatchObject({ status: 409 })
  const reopened = await api()
  await expect(reopened.ask(job)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await reopened.insight(job.id)).toMatchObject({ status: 'stopped' })
  expect(request).toHaveBeenCalledOnce()
})

it('releases only the matching device intent and rechecks access before the device resumes', async () => {
  const host = await api()
  const job = deviceRun('device-review')
  devices(async (_run, session) => session.handoff())
  request.mockRejectedValueOnce(new Error('private-network')).mockResolvedValueOnce(metered())
  await expect(host.ask(job)).rejects.toMatchObject({ code: 'settlement_unknown' })
  const [missing] = pendingCalls(fixture.services.db)
  const receipt = { attemptId: missing.attemptId, receiptId: 'device-release', outcome: 'not-charged' }
  await host.send(user, '/api/admin/model-receipts', receipt)
  await host.configure({ ...policy, enabled: false })
  await expect(host.ask(job)).rejects.toMatchObject({ status: 403 })
  expect(request).toHaveBeenCalledOnce()
  await host.configure({ ...policy, version: 1, operationId: 're-enable' })
  await expect(host.ask(job)).resolves.toBe('私人答案')
  await host.send(user, '/api/admin/model-receipts', receipt)
  await expect(host.ask(job)).resolves.toBe('私人答案')
  expect(request).toHaveBeenCalledTimes(2)
})

it('enforces the model budget and revocation on a device between RPCs', async () => {
  const host = await api()
  await host.configure({ ...policy, monthlyTokens: 0 })
  devices(async (_run, { handoff }) => handoff())
  await expect(host.ask(deviceRun('device-quota'))).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).not.toHaveBeenCalled()
  await host.configure({ ...policy, operationId: 'enable', version: 1 })
  request.mockResolvedValueOnce(metered({ tool_calls: [toolCall(0, 'query', 'search', { name: '票' })] }, 'tool_calls'))
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    await host.configure({ ...policy, allowedModels: ['reason'], operationId: 'revoke', version: 2 })
    await step({ kind: 'tool', callId: 'query' })
    return handoff()
  })
  await expect(host.ask(deviceRun('revoked-device'))).rejects.toMatchObject({ code: 'model_not_allowed' })
  expect(request).toHaveBeenCalledOnce()
  expect(fixture.search.execute).not.toHaveBeenCalled()
})

it('stops when visible context changes and rejects calendar claims without a confirmed receipt', async () => {
  const host = await api()
  request.mockResolvedValueOnce(invocation('search', { name: '时间' })).mockResolvedValueOnce(response('日历卡片已生成'))
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    fixture.personal.mockReturnValue({ instructions: '已撤回记忆', tools: [fixture.memory] })
    return handoff()
  })
  await expect(host.ask(deviceRun('memory-change'))).rejects.toMatchObject({ status: 409 })
  expect(fixture.search.execute).not.toHaveBeenCalled()
  fixture.personal.mockReturnValue({ instructions: '', tools: [tool('propose_calendar')] })
  devices(async (_run, { handoff }) => handoff())
  const calendar = deviceRun('calendar-device')
  calendar.source.text = '把周六展览加进日历'
  await expect(host.ask(calendar)).rejects.toThrow('日历工具回执')
  expect(fixture.onText).not.toHaveBeenCalled()
})

it('bounds server handoff and the device loop to the same model round limit', async () => {
  const host = await api()
  request.mockImplementation(async () => metered({ tool_calls: [toolCall(0, 'reused', 'search', { name: '展览' })] }, 'tool_calls'))
  devices(async (_run, { step, handoff }) => {
    await step({ kind: 'generate', round: 0 })
    return handoff()
  })
  await expect(host.ask(deviceRun('tool-limit'))).rejects.toThrow('轮次上限')
  expect(request).toHaveBeenCalledTimes(6)
  expect(fixture.search.execute).toHaveBeenCalledTimes(5)
  expect(await host.insight('tool-limit')).toMatchObject({ status: 'failed', totalTokens: 180 })
})

it('recovers a lost tool acknowledgement with live insight totals and without repeating the effect', async () => {
  const host = await api()
  const job = deviceRun('lost-ack')
  request.mockResolvedValueOnce(metered({ tool_calls: [toolCall(0, 'search', 'search', { name: '展览' })] }, 'tool_calls'))
    .mockResolvedValueOnce(metered())
  devices(async (_run, { step }) => {
    await step({ kind: 'generate', round: 0 })
    await step({ kind: 'tool', callId: 'search' })
    throw new UserError('连接中断', 503)
  })
  await expect(host.ask(job)).rejects.toMatchObject({ status: 503 })
  const reopened = await api()
  devices(async (_run, { handoff }) => handoff())
  await expect(reopened.ask(job)).resolves.toBe('私人答案')
  expect(await reopened.insight(job.id)).toMatchObject({ status: 'succeeded', totalTokens: 60 })
  expect(fixture.search.execute).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledTimes(2)
})

it('streams only public device text into the original reply before the final RPC resolves', async () => {
  const host = await api()
  const stream = new TransformStream<Uint8Array>()
  const writer = stream.writable.getWriter()
  request.mockResolvedValueOnce(new Response(stream.readable, { headers }))
  devices(async (_run, { step, answer }) => {
    await step({ kind: 'generate', round: 0 })
    await step({ kind: 'finish' })
    return answer()
  })
  const pending = host.ask(deviceRun('streaming'))
  await writer.write(Buffer.from(chunk({ reasoning_content: '隐藏思考' })))
  await expect.poll(async () => (await host.insight('streaming')).rounds![0].thinkingActive).toBe(true)
  expect((await host.content('streaming')).rounds![0].thinkingText).toBe('隐藏思考')
  const live = await host.insight('streaming')
  expect(live.firstTokenMs).toBeNull()
  expect(live.rounds).toMatchObject([{ status: 'running', thinkingMs: expect.any(Number) }])
  const writes = fixture.services.db.prepare('SELECT total_changes() AS writes')
  const before = writes.get()
  await writer.write(Buffer.from(chunk({ reasoning_content: '隐藏思考' }).repeat(32)))
  await writer.write(Buffer.from(chunk({ content: '周六' })))
  await vi.waitFor(() => expect(fixture.onText).toHaveBeenCalledWith('周六'))
  expect(Number(writes.get()!.writes) - Number(before!.writes)).toBeLessThanOrEqual(2)
  const answered = await host.insight('streaming')
  expect(answered.rounds).toMatchObject([{ status: 'running', thinkingActive: false, firstTokenMs: expect.any(Number) }])
  await writer.write(Buffer.from(chunk({ content: '有票' }, 'stop') + 'data: [DONE]\n\n'))
  await writer.close()
  await expect(pending).resolves.toBe('周六有票')
  expect(fixture.onText.mock.calls).toEqual([['周六'], ['周六有票']])
  expect((await host.insight('streaming')).rounds![0].thinkingMs).toBe(answered.rounds![0].thinkingMs)
  expect(stored('streaming').json).not.toMatch(/隐藏思考|publicSummary/)
})

it('can retry a denied preflight after credit is granted without treating it as a missing provider receipt', async () => {
  const host = await api()
  const job = deviceRun('device-credit')
  devices(async (_run, { handoff }) => handoff())
  await host.configure({ ...policy, monthlyTokens: 0 })
  await expect(host.ask(job)).rejects.toMatchObject({ code: 'quota_exhausted' })
  expect(request).not.toHaveBeenCalled()
  await host.configure({ ...policy, operationId: 'top-up', version: 1 })
  request.mockResolvedValueOnce(metered())
  await expect(host.ask(job)).resolves.toBe('私人答案')
  expect(request).toHaveBeenCalledOnce()
  expect(await host.insight(job.id)).toMatchObject({ status: 'succeeded', totalTokens: 30 })
})
