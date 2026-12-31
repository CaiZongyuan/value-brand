import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { product } from '../../../products/config.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { contextFor } from '../../agent/context.ts'
import { createAgent } from '../../agent/index.ts'
import { createPersonal } from '../../personal/index.ts'
import { fixture } from './fixture.ts'

let f: ReturnType<typeof fixture>
const assistant = product.assistantName ?? product.name
const signal = new AbortController().signal

beforeEach(() => {
  f = fixture()
  f.services.personal = createPersonal(f.app, f.services)
  f.hold()
})
afterEach(() => {
  f.chat.close()
  f.services.personal.close()
  f.db.close()
})

async function ask(room = f.chat.main(f.alice)) {
  f.chat.send(f.alice, room, { text: '我有几个群？', clientMessageId: 'count' })
  await Promise.resolve()
  const run = f.calls.at(-1)!
  const { instructions, tools } = contextFor(f.services, run)
  async function query(name: string, input: Record<string, unknown> = {}) {
    const tool = tools.find(t => t.name === name)!
    return JSON.parse(await tool.execute(input, signal))
  }
  return { run, instructions, tools, query }
}

it('counts only current human memberships, independently of the page and assistant memberships', async () => {
  const { create, alice, bob, request, decide } = f
  const topic = await create({ kind: 'topic' })
  await create({ kind: 'direct', peerId: 'bob' })
  await create({ kind: 'group', title: '只有助手加入', memberIds: ['agent:alice'] }, bob)
  await decide(alice, 'agent:alice')
  await create({ kind: 'group', title: '待接受', memberIds: ['alice'] }, bob)
  const closed = await create({ kind: 'group', title: '已关闭' })
  await request(alice, 'conversations/' + closed.id + '/close', {})
  const { query, instructions } = await ask(topic.id)
  expect(instructions).toContain('list_my_groups({"view":"count"})')
  expect(instructions).toContain('How many groups')
  expect(await query('list_my_groups', { view: 'count' })).toEqual({ total: 0 })
  for (let i = 0; i < 13; i++) await create({ kind: 'group', title: 'Club ' + i })
  expect(await query('list_my_groups', { view: 'count' })).toEqual({ total: 13 })
  const first = await query('list_my_groups')
  const last = await query('list_my_groups', { offset: first.nextOffset })
  expect(first.total).toBe(13)
  expect(first.groups.concat(last.groups)).toHaveLength(13)
  expect(last.nextOffset).toBeUndefined()
  expect(await query('list_my_groups', { query: 'club 12' })).toMatchObject({ total: 1, groups: [{ title: 'Club 12' }] })
  expect(JSON.stringify(first)).not.toMatch(/已关闭|待接受|只有助手加入|ownerId|preview/)
})

it('matches live inbox unread counts and rechecks both the current interval and the group roster', async () => {
  const { create, alice, bob, chat, request, rooms, decide } = f
  const { id } = await create({ kind: 'group', delegateId: 'agent:bob', title: '读书', memberIds: ['alice', 'agent:alice'] }, bob)
  const path = 'conversations/' + id
  const { query, run } = await ask()
  const roster = () => query('list_group_members', { groupId: id })
  chat.send(bob, id, { text: '加入前', clientMessageId: 'early' })
  await expect(roster()).rejects.toMatchObject({ status: 403 })
  await decide(alice, 'alice')
  await decide(alice, 'agent:alice')
  chat.send(bob, id, { text: '群消息正文', clientMessageId: 'other' })
  chat.send(alice, id, { text: '自己的消息', clientMessageId: 'mine' })
  const result = await query('list_my_groups', { view: 'unread' })
  expect(result).toEqual({ total: 1, unreadGroups: 1, unreadMessages: 1, groups: [{
    id, title: '读书', unread: 1, isOwner: false, memberCount: 4, assistantCount: 2, hasMyAssistant: true,
  }] })
  expect((await rooms()).find(r => r.id === id)?.unread).toBe(1)
  expect(await roster()).toMatchObject({ total: 4, members: [
    { name: 'bob', isOwner: true }, { name: assistant }, { name: 'alice', isMe: true }, { name: assistant },
  ] })
  expect(await query('list_group_members', { groupId: id, kind: 'agent' })).toMatchObject({ total: 2, members: [
    { name: assistant, isMyAssistant: false }, { name: assistant, isMyAssistant: true },
  ] })
  expect(JSON.stringify(await roster())).not.toMatch(/@|ownerId|agent:|正文|readSeq/)
  await request(alice, path + '/read', {})
  expect(await query('list_my_groups', { view: 'unread' })).toEqual({ total: 1, unreadGroups: 0, unreadMessages: 0, groups: [] })
  await request(alice, path + '/leave', {})
  await expect(roster()).rejects.toMatchObject({ status: 403 })
  expect(await query('list_my_groups', { view: 'count' })).toEqual({ total: 0 })
  chat.send(bob, id, { text: '离开期间', clientMessageId: 'away' })
  await request(bob, path + '/invite', { memberIds: ['alice'] })
  await decide(alice, 'alice')
  expect(await query('list_my_groups')).toMatchObject({ total: 1, unreadMessages: 0 })
  await request(bob, path + '/remove', { participantId: 'agent:alice' })
  expect(await roster()).toMatchObject({ total: 3 })
  await request(bob, path + '/close', {})
  await expect(roster()).rejects.toMatchObject({ status: 403 })
  await expect(query('list_group_members', { groupId: run.conversationId })).rejects.toMatchObject({ status: 403 })
})

it('returns just actionable incoming invitations, without side effects or access to the group', async () => {
  const { alice, bob, create, db, decide } = f
  await create({ kind: 'group', title: '已拒绝', memberIds: ['alice'] }, bob)
  await decide(alice, 'alice', false)
  await create({ kind: 'group', title: '其他人的', memberIds: ['admin'] })
  await create({ kind: 'group', title: '过期', memberIds: ['alice'] }, bob)
  const { id } = await create({ kind: 'group', title: '聚会', memberIds: ['alice', 'agent:alice'] }, bob)
  db.prepare('UPDATE chat_invitations SET expiresAt=0 WHERE conversationId<>?').run(id)
  const { query } = await ask()
  const changes = () => db.prepare('SELECT total_changes() AS n').get()?.n
  const before = changes()
  const result = await query('list_my_invitations')
  expect(result).toMatchObject({ total: 2, invitations: [
    { title: '聚会', recipient: 'my_assistant', inviter: 'bob' }, { title: '聚会', recipient: 'me', inviter: 'bob' },
  ] })
  expect(JSON.stringify(result)).not.toContain(id)
  await expect(query('list_group_members', { groupId: id })).rejects.toMatchObject({ status: 403 })
  expect(changes()).toBe(before)
  await decide(alice, 'alice')
  expect(await query('list_my_invitations')).toMatchObject({ total: 1 })
})

it('rejects scope and identity overrides and revokes issued handles when the private request ends', async () => {
  const { alice, services, request } = f
  const { run, tools } = await ask()
  const names = ['list_my_groups', 'list_my_invitations', 'list_group_members', 'personal_memory',
    'list_personal_skills', 'personal_skill', 'list_personal_plans', 'daily_brief']
  const queries = tools.filter(tool => names.includes(tool.name))
  expect(queries).toHaveLength(names.length)
  for (const tool of queries) {
    await expect(tool.execute({ ownerId: 'bob', scope: 'private' }, signal)).rejects.toMatchObject({ status: 400 })
  }
  for (const altered of [{ ...run, scope: 'group' as const }, { ...run, scope: 'ops' as const }, { ...run, id: 'plan:123' },
    { ...run, agent: { ...run.agent, ownerId: 'bob' } }, { ...run, source: { ...run.source, sender: run.agent } }]) {
    expect(contextFor(services, altered).tools).toEqual([])
    expect(services.chat.context!(altered).tools).toEqual([])
    expect(services.personal.context(altered).tools).toEqual([])
  }
  await request(alice, 'runs/' + run.id + '/stop', {})
  for (const tool of queries) await expect(tool.execute({}, signal)).rejects.toMatchObject({ status: 403 })
})

it('restores only visible material after forgetting a preference during a pause', async () => {
  const { chat, alice, services, calls, controls, request, messages } = f
  const room = chat.main(alice)
  const path = 'conversations/' + room + '/context'
  async function turn(text: string) {
    chat.send(alice, room, { text, clientMessageId: text })
    chat.pump()
    const run = calls.at(-1)!
    const context = contextFor(services, run)
    controls.at(-1)!.finish('答复 ' + text)
    await Promise.resolve()
    return { ...context, run }
  }
  await turn('记住我喜欢松林')
  await turn('请记住我对花生过敏')
  await turn('保留这段讨论')
  await request(alice, path, { version: 0, boundary: 'restart', historyLimit: 48, memoryEnabled: false })
  const forgotten = await turn('忘记松林')
  expect(forgotten.run.history).toEqual([])
  expect(forgotten.tools.map(t => t.name)).not.toContain('personal_memory')
  await request(alice, path, { version: 1, boundary: 'restore', historyLimit: 48, memoryEnabled: true })
  const restored = await turn('继续')
  expect(restored.instructions).not.toMatch(/松林|花生/)
  expect(restored.run.personalSources?.memoryCount).toBe(0)
  expect(restored.run.history.map(m => m.seq)).toEqual([5, 6])
  expect(restored.run.historyExcluded).toBe(6)
  expect(await messages(room)).toHaveLength(10)
})

it('enforces group and memory access in Pi prompts and nested tool calls across context changes', async () => {
  const { chat, alice, services, request, create, messages } = f
  const room = chat.main(alice)
  const group = await create({ kind: 'group', title: '画展', delegateId: 'agent:alice' })
  const skill = await request<{ id: string; version: number }>(alice, 'personal', {
    action: 'skill', requestId: 'format', skill: { name: '私人格式', instructions: '将数量写为中文大写' },
  })
  await request(alice, 'personal', { action: 'memory', requestId: 'preference', text: '优先考虑水彩画展' })
  const directory = mkdtempDisposableSync(join(import.meta.dirname, '.test-'))
  services.dir = directory.path
  const model = vi.fn<typeof fetch>()
  function reply(content: string, input?: object) {
    const delta = input ? { tool_calls: [{ index: 0, type: 'function', id: 'call-' + content,
      function: { name: content, arguments: JSON.stringify(input) } }] } : { content }
    const chunk = { id: 'completion', choices: [{ index: 0, delta, finish_reason: input ? 'tool_calls' : 'stop' }] }
    model.mockResolvedValueOnce(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
  }
  const prompt = (index: number) => JSON.parse(String(model.mock.calls[index][1]?.body))
  vi.stubEnv('MODEL_GATEWAY', 'direct')
  vi.stubEnv('MODEL_CATALOG', '')
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  vi.stubEnv('MODEL_ID', 'test')
  vi.stubEnv('MODEL_API_KEY', '')
  vi.stubGlobal('fetch', model)
  const agent = createAgent(services)
  services.respond = agent.respond
  try {
    reply('list_my_groups', { view: 'count' })
    reply('personal_skill', skill)
    reply('壹个群。')
    chat.send(alice, room, { text: '我有几个群？按私人格式回答。', clientMessageId: '1' })
    await expect.poll(async () => (await messages(room)).at(-1)?.status, { timeout: 5000 }).toBe('sent')
    expect(prompt(0).tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'list_my_groups' }) }))
    expect(JSON.stringify(prompt(0))).not.toContain('将数量写为中文大写')
    expect(JSON.stringify(prompt(0))).toContain('优先考虑水彩画展')
    expect(JSON.parse(prompt(1).messages.at(-1).content)).toEqual({ total: 1 })
    expect(prompt(2).messages.at(-1).content).toContain('将数量写为中文大写')
    expect((await messages(room))[1].toolSteps).toEqual([
      { name: 'list_my_groups', status: 'done' }, { name: 'personal_skill', status: 'done' },
    ])
    reply('codemode', { code: 'text(["list_my_groups", "personal_skill"].map(name => name in tools).join(","))' })
    reply('请在私聊中查询。')
    chat.send(alice, group.id, { text: '我的私人资料？', clientMessageId: '2', mentions: ['agent:alice'] })
    await expect.poll(async () => (await messages(group.id)).at(-1)?.status, { timeout: 5000 }).toBe('sent')
    expect(JSON.stringify(prompt(3))).not.toMatch(/list_my_groups|personal_skill|私人格式|中文大写|壹个群|水彩画展/)
    expect(prompt(4).messages.at(-1).content).toContain('false,false')

    const path = 'conversations/' + room + '/context'
    await request(alice, path, { version: 0, historyLimit: 6, memoryEnabled: false, boundary: 'restart' })
    reply('codemode', { code: 'text(String("personal_memory" in tools))' })
    reply('本轮已暂停。')
    chat.send(alice, room, { text: '我偏爱下午场', clientMessageId: '3', replyTo: (await messages(room))[1].id })
    await expect.poll(async () => (await messages(room)).at(-1)?.status, { timeout: 5000 }).toBe('sent')
    expect(JSON.stringify(prompt(5))).not.toMatch(/personal_memory|水彩画展|按私人格式回答|壹个群/)
    expect(JSON.stringify(prompt(5))).toContain('我偏爱下午场')
    expect(prompt(6).messages.at(-1).content).toContain('false')
    await request(alice, path, { version: 1, historyLimit: 6, memoryEnabled: true, boundary: 'restore' })
    reply('已恢复。')
    chat.send(alice, room, { text: '请继续', clientMessageId: '4' })
    await expect.poll(async () => (await messages(room)).at(-1)?.status, { timeout: 5000 }).toBe('sent')
    expect(JSON.stringify(prompt(7))).toContain('壹个群')
    expect(JSON.stringify(prompt(7))).toContain('优先考虑水彩画展')
    expect((await request<{ memories: unknown[] }>(alice, 'personal')).memories).toHaveLength(1)
  } finally {
    await agent.close()
    directory.remove()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})
