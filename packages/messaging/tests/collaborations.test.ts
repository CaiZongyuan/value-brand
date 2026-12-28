import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Message } from '../../contracts/index.ts'
import { UserError } from '../../contracts/server.ts'
import { fixture } from './fixture.ts'

const task = { clientRequestId: 'plan', text: '安排看展', agentIds: ['agent:alice', 'agent:events'] }
let f: ReturnType<typeof fixture>
let room: string
let path: string

beforeEach(async () => {
  f = fixture()
  f.hold()
  const group = await f.create({ kind: 'group', delegateId: 'agent:alice', memberIds: ['agent:events', 'bob'] })
  room = group.id
  path = 'conversations/' + room + '/collaborations'
})

afterEach(() => {
  f.chat.close()
  f.db.close()
})

it('accepts exactly two distinct current agents from a human group member and commits both turns atomically', async () => {
  const { alice, bob, chat, request, calls, db, messages, services } = f
  await request(bob, path, task, 403)
  await request(alice, 'conversations/' + chat.main(alice) + '/collaborations', task, 400)
  for (const agentIds of [['agent:alice'], ['agent:alice', 'agent:alice'], [...task.agentIds, 'agent:bob']]) {
    await request(alice, path, { ...task, agentIds }, 400)
  }
  await request(alice, path, { ...task, text: '   ' }, 400)
  await request(alice, path, { ...task, remaining: 9 }, 400)
  for (const id of ['alice', 'agent:bob', 'agent:ops']) {
    await request(alice, path, { ...task, agentIds: [id, 'agent:events'] }, 403)
  }
  services.community = false
  await request(alice, path, task, 403)
  services.community = true
  const notify = services.notify
  let count = 0
  services.notify = (...args) => {
    notify(...args)
    if (++count === 3) throw new UserError('模拟第二步写入中断', 503)
  }
  await request(alice, path, task, 503)
  expect(await messages(room)).toEqual([])
  expect(calls).toEqual([])
  expect(db.prepare('SELECT * FROM chat_runs').all()).toEqual([])
  services.notify = notify
  await request(alice, path, task)
  expect(calls).toHaveLength(1)
})

it('reserves two same-name assistants in order and gives the summary only the final answer and visible context', async () => {
  const { alice, bob, decide, chat, request, messages, calls, controls, db } = f
  chat.send(alice, room, { clientMessageId: 'early', text: '入群前' })
  await decide(bob, 'bob')
  await request(bob, 'conversations/' + room + '/invite', { memberIds: ['agent:bob'] })
  await decide(bob, 'agent:bob')
  chat.send(bob, room, { clientMessageId: 'time', text: '三点后' })
  const input = { ...task, agentIds: ['agent:bob', 'agent:alice'] }
  const source = await request<Message>(alice, path, input)
  const [, , first, second] = await messages(room, bob)
  expect(first).toMatchObject({ sender: { id: 'agent:bob' }, replyTo: source.id, status: 'streaming' })
  expect(second).toMatchObject({ sender: { id: 'agent:alice' }, replyTo: first.id, status: 'streaming' })
  expect(await request(alice, path)).toEqual([{ rootId: first.runId, text: task.text }])
  expect(await request(bob, path)).toEqual([])
  await request(bob, 'runs/' + second.runId + '/stop', {}, 403)
  expect(await request(alice, path, input)).toEqual(source)
  await request(alice, path, { ...input, agentIds: [...input.agentIds].reverse() }, 409)
  controls[0].partial('片段')
  chat.send(bob, room, { clientMessageId: 'later', text: '稍后的提问', mentions: ['agent:alice'] })
  chat.pump()
  expect(calls).toHaveLength(1)
  expect(calls[0].history.map(m => m.text)).toEqual(['三点后'])
  controls[0].finish('三点半有票 @Vivian')
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1]).toMatchObject({ id: second.runId, requester: alice, agent: { id: 'agent:alice' }, scope: 'group' })
  expect(calls[1].history.map(m => m.text)).toEqual(['三点后'])
  expect(calls[1].source.text).toContain('汇总')
  expect(calls[1].source.text).toContain('三点半有票 @Vivian')
  expect(calls[1].source.text).toContain(task.text)
  expect(calls[1].source.text).not.toMatch(/片段|入群前|稍后的提问/)
  controls[1].finish('最终汇总 @Vivian')
  await expect.poll(() => calls.length).toBe(3)
  expect(calls[2].source.text).toBe('稍后的提问')
  expect(calls[2].history.map(m => m.text)).toEqual(['三点后', task.text, '三点半有票 @Vivian', '最终汇总 @Vivian'])
  controls[2].finish('答复')
  expect(await request(alice, path)).toEqual([])
  expect(await request(alice, path, input)).toEqual(source)
  for (const message of [first, second]) await request(alice, 'runs/' + message.runId + '/retry', {}, 409)
  expect(db.prepare('SELECT agentId FROM chat_runs WHERE sourceId=? ORDER BY rowid').all(source.id))
    .toEqual(input.agentIds.map(agentId => ({ agentId })))
  expect(calls).toHaveLength(3)
})

it.each(['waiting', 'summarizing'])('stops the entire chain while %s, including stale and duplicate stop requests', async phase => {
  const { alice, request, controls, calls, messages } = f
  await request(alice, path, task)
  const [, root, summary] = await messages(room)
  if (phase === 'summarizing') {
    controls[0].finish('已经发布')
    await expect.poll(() => calls.length).toBe(2)
  }
  const running = controls.at(-1)!
  running.partial('已发片段')
  const target = phase === 'waiting' ? summary : root
  await request(alice, 'runs/' + target.runId + '/stop', {})
  expect(running.signal.aborted).toBe(true)
  running.partial('迟到')
  running.finish('迟到')
  await request(alice, 'runs/' + root.runId + '/stop', {})
  await request(alice, path, task)
  const result = await messages(room)
  expect(result.map(m => m.status)).toEqual(['sent', phase === 'waiting' ? 'stopped' : 'sent', 'stopped'])
  expect(result.map(m => m.text)).not.toContain('迟到')
  expect(await request(alice, path)).toEqual([])
  expect(calls).toHaveLength(phase === 'waiting' ? 1 : 2)
})

it.each(['failure', 'remove', 'join', 'leave', 'revocation'])('ends a pending handoff on %s and rejects late results', async cause => {
  const { alice, bob, decide, request, controls, calls, messages, services } = f
  if (cause === 'leave') await decide(bob, 'bob')
  await request(cause === 'leave' ? bob : alice, path, task)
  if (cause === 'failure') {
    controls[0].fail(new UserError('工具轮次耗尽'))
    await expect.poll(async () => (await messages(room))[1].status).toBe('failed')
  }
  if (cause === 'remove') await request(alice, 'conversations/' + room + '/remove', { participantId: 'agent:events' })
  if (cause === 'join') await decide(bob, 'bob')
  if (cause === 'leave') await request(bob, 'conversations/' + room + '/leave', {})
  if (cause === 'revocation') services.community = false
  controls[0].partial('迟到')
  controls[0].finish('迟到')
  const result = await messages(room)
  expect(calls).toHaveLength(1)
  expect(result.map(m => m.status)).toEqual(['sent', cause === 'failure' ? 'failed' : 'stopped', 'stopped'])
  expect(result.map(m => m.text).join('')).not.toContain('迟到')
  if (cause === 'join') expect(await messages(room, bob)).toEqual([])
})

it('fences the summary if the first assistant is withdrawn and starts a clean interval on rejoining', async () => {
  const { alice, request, controls, calls, messages, decide, chat } = f
  await request(alice, path, task)
  controls[0].finish('上一轮结果')
  await expect.poll(() => calls.length).toBe(2)
  await request(alice, 'conversations/' + room + '/remove', { participantId: 'agent:alice' })
  expect(controls[1].signal.aborted).toBe(true)
  controls[1].finish('撤权后的结果')
  expect((await messages(room))[2]).toMatchObject({ status: 'stopped', text: '' })
  await request(alice, 'conversations/' + room + '/invite', { memberIds: ['agent:alice'] })
  await decide(alice, 'agent:alice')
  await request(alice, path, task)
  expect(await request(alice, path)).toEqual([])
  chat.send(alice, room, { text: '再试一次', clientMessageId: 'fresh', mentions: ['agent:events'] })
  await messages(room)
  expect(calls).toHaveLength(3)
  expect(calls[2].history).toEqual([])
})

it.each(['first', 'summary', 'cancelled'])('recovers stable work and reply IDs after restart during %s', async stage => {
  const { alice, chat, db, request, controls, messages, calls } = f
  const source = await request<Message>(alice, path, task)
  const original = await messages(room)
  if (stage === 'summary') {
    controls[0].finish('已经完成的第一步')
    await expect.poll(() => calls.length).toBe(2)
  }
  if (stage === 'cancelled') await request(alice, 'runs/' + original[1].runId + '/stop', {})
  chat.close()
  f = fixture(db)
  controls.at(-1)!.finish('旧进程迟到')
  expect(await f.request(alice, path, task)).toEqual(source)
  await expect.poll(async () => await f.request(alice, path)).toEqual([])
  const result = await f.messages(room)
  expect(result.map(m => m.id)).toEqual(original.map(m => m.id))
  expect(result.map(m => m.text).join('')).not.toContain('旧进程迟到')
  const turns = stage === 'first' ? 2 : stage === 'summary' ? 1 : 0
  expect(f.calls).toHaveLength(turns)
  if (turns) {
    expect(f.calls[0]).toEqual(calls.at(-1))
    expect(f.calls.at(-1)?.id).toBe(original[2].runId)
    expect(f.calls.at(-1)?.source.text).toContain(JSON.stringify(result[1].text))
  }
  f.chat.close()
  f = fixture(db)
  expect(f.calls).toEqual([])
})
