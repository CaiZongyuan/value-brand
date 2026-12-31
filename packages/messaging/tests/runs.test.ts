import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, onTestFinished } from 'vitest'
import type { Message } from '../../contracts/index.ts'
import { UserError } from '../../contracts/server.ts'
import { fixture } from './fixture.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => {
  f.chat.close()
  f.db.close()
})

it('names untitled topics once without publishing title fragments or overwriting a supplied title', async () => {
  f.hold()
  const create = { kind: 'topic', clientRequestId: 'new-topic' }
  const room = await f.create(create)
  expect((await f.create(create)).id).toBe(room.id)
  expect(room.title).toBe('新话题')
  const question = { text: '帮我规划京都周末行程', clientMessageId: 'one' }
  f.chat.send(f.alice, room.id, question)
  f.chat.send(f.alice, room.id, question)
  const title = async () => (await f.rooms()).find(row => row.id === room.id)?.title
  expect(await title()).toBe(question.text)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0].nameTopic).toBe(true)
  f.controls[0].partial('<topic-t')
  expect((await f.messages(room.id))[1].text).toBe('')
  f.controls[0].partial('<topic-title>京都周末游</topic-title>\n第一天')
  expect(await title()).toBe('京都周末游')
  expect((await f.messages(room.id))[1].text).toBe('第一天')
  f.controls[0].finish('<topic-title>京都周末游</topic-title>\n第一天去岚山。')
  await f.messages(room.id)
  expect(await title()).toBe('京都周末游')
  f.chat.send(f.alice, room.id, { text: '第二天呢', clientMessageId: 'two' })
  await f.messages(room.id)
  expect(f.calls[1].nameTopic).toBeUndefined()
  expect(f.calls[1].history.at(-1)?.text).toBe('第一天去岚山。')
  f.controls[1].finish('逛书店。')
  const custom = await f.create({ kind: 'topic', title: '新话题' })
  f.chat.send(f.alice, custom.id, question)
  await f.messages(custom.id)
  expect(f.calls[2].nameTopic).toBeUndefined()
  f.controls[2].finish('用户自定标题')
  expect((await f.rooms()).find(row => row.id === custom.id)?.title).toBe('新话题')
})

it('isolates main, topics and admin rooms and rechecks role during generation', async () => {
  const { chat, create, alice, admin, users, request, rooms, messages, calls, services, hold, controls } = f
  const main = chat.main(alice)
  expect((await create({ kind: 'main' })).id).toBe(main)
  const topic = await create({ kind: 'topic', title: '京都' })
  const another = await create({ kind: 'topic', title: '京都' })
  expect(another.id).not.toBe(topic.id)
  chat.send(alice, main, { text: '私人偏好', clientMessageId: '1' })
  chat.send(alice, topic.id, { text: '京都行程', clientMessageId: '1' })
  await messages(topic.id)
  expect(calls.map(run => [run.conversationId, run.scope, run.history])).toEqual([
    [main, 'private', []], [topic.id, 'private', []],
  ])
  await request(alice, 'conversations', { kind: 'ops' }, 403)
  await request(admin, 'conversations', { kind: 'group', memberIds: ['agent:ops'] }, 403)
  await request(admin, 'conversations', { kind: 'direct', peerId: 'agent:ops' }, 403)
  await request(admin, 'conversations', { kind: 'direct', peerId: 'agent:alice' }, 403)
  const ops = await create({ kind: 'ops' }, admin)
  expect(await create({ kind: 'ops' }, admin)).toEqual(ops)
  await request(alice, 'conversations/' + ops.id + '/messages', undefined, 403)
  hold()
  chat.send(admin, ops.id, { text: '报表', clientMessageId: '1' })
  await messages(ops.id, admin)
  const run = calls.at(-1)!
  expect(run).toMatchObject({ scope: 'ops', agent: { id: 'agent:ops' }, history: [] })
  expect(chat.valid(run)).toBe(true)
  users[2] = { ...admin, role: 'user' }
  expect(chat.valid(run)).toBe(false)
  controls[0].partial('不应发布')
  controls[0].finish('迟到结果')
  await request(admin, 'conversations/' + ops.id + '/messages', undefined, 403)
  expect((await rooms(admin)).some(r => r.kind === 'ops')).toBe(false)
  users[2] = admin
  expect((await messages(ops.id, admin)).at(-1)).toMatchObject({ text: '', status: 'stopped' })
  services.community = false
  await request(admin, 'conversations', { kind: 'ops' }, 403)
  await request(alice, 'conversations', { kind: 'group', memberIds: ['agent:events'] }, 403)
  expect((await rooms(alice)).map(r => r.kind).sort()).toEqual(['main', 'topic', 'topic'])
})

it('rechecks the private audience on local app retries and never wakes an assistant', async () => {
  const { alice, request, create, db, calls } = f
  const { id } = await create({ kind: 'topic' })
  const path = 'conversations/' + id
  const route = path + '/messages?localApp=1'
  const draft = { text: '做个旅行记账本', clientMessageId: 'travel' }
  const saved = await request<Message>(alice, route, draft)
  expect(saved).toMatchObject({ seq: 1, localApp: true })
  expect(await request(alice, route, draft)).toEqual(saved)
  await request(alice, path + '/messages', draft, 409)
  db.prepare("UPDATE chat_members SET participantId='agent:bob' WHERE roomId=? AND kind='agent'").run(id)
  await request(alice, route, draft, 403)
  await request(alice, route, { ...draft, clientMessageId: 'new' }, 403)
  db.prepare("UPDATE chat_rooms SET ownerId='bob' WHERE id=?").run(id)
  await request(alice, path + '/message-receipt', { clientMessageId: 'travel' }, 403)
  expect(db.prepare('SELECT count(*) AS n FROM chat_messages').get()?.n).toBe(1)
  expect(db.prepare('SELECT * FROM chat_execution').all()).toEqual([])
  expect(db.prepare('SELECT * FROM chat_runs').all()).toEqual([])
  expect(calls).toHaveLength(0)
})

it('recovers only an accepted message of the current sender without replaying a submission', async () => {
  const { alice, bob, admin, chat, request, messages, calls } = f
  const room = chat.direct(alice, bob.id)
  const path = 'conversations/' + room + '/message-receipt'
  const key = { clientMessageId: 'after-restart' }
  const first = chat.send(alice, room, { text: '同一句话', ...key })
  chat.send(alice, room, { text: first.text, clientMessageId: 'second' })
  expect(await request(alice, path, key)).toEqual(first)
  await request(admin, path, key, 403)
  await request(bob, path, key, 204)
  const other = chat.send(bob, room, { text: first.text, ...key })
  expect(await request(bob, path, key)).toEqual(other)
  expect(await messages(room)).toHaveLength(3)
  expect(calls).toHaveLength(0)
})

it('keeps a symmetric direct room and a monotonic, per-user read receipt independent of notifications', async () => {
  const { alice, bob, admin, chat, rooms, request, calls, db } = f
  const id = chat.direct(alice, bob.id)
  expect(chat.direct(bob, alice.id)).toBe(id)
  chat.send(alice, id, { text: '第一句', clientMessageId: '1' })
  chat.post(id, { id: alice.id, kind: 'human', name: alice.name }, '第二句', '2')
  const path = 'conversations/' + id
  expect((await rooms(bob)).find(r => r.id === id)).toMatchObject({ title: alice.name, unread: 2, preview: '第二句' })
  expect((await rooms(alice)).find(r => r.id === id)).toMatchObject({ title: bob.name, unread: 0 })
  await request(admin, path + '/read', {}, 403)
  await request(bob, path + '/read', { seq: 1 })
  await request(bob, path + '/read', { seq: 0 })
  expect((await rooms(bob)).find(r => r.id === id)?.unread).toBe(1)
  await request(bob, path + '/read', { seq: 500 })
  await request(bob, path + '/read', {})
  expect((await rooms(bob)).find(r => r.id === id)?.unread).toBe(0)
  expect(db.prepare("SELECT userId FROM changes WHERE kind='read'").all()).toEqual([{ userId: 'bob' }, { userId: 'bob' }])
  expect(calls).toEqual([])
})

it('rolls back source, wake, attachment grant and notifications when acceptance fails partway', async () => {
  const { alice, chat, db, services, messages, calls } = f
  const id = chat.main(alice)
  const notify = services.notify
  const before = db.prepare('SELECT count(*) AS n FROM changes').get()
  let count = 0
  services.notify = (...args) => {
    notify(...args)
    if (++count === 2) throw new Error('模拟提交中断')
  }
  const input = { text: '', clientMessageId: 'repeat', attachments: [{ id: 'owned', name: 'x', size: 1, mime: 'x' }] }
  expect(() => chat.send(alice, id, input)).toThrow('模拟提交中断')
  expect(await messages(id)).toEqual([])
  expect(db.prepare('SELECT count(*) AS n FROM changes').get()).toEqual(before)
  expect(db.prepare('SELECT * FROM attachment_access').all()).toEqual([])
  expect(calls).toEqual([])
  services.notify = notify
  const source = chat.send(alice, id, input)
  expect(chat.send(alice, id, input)).toEqual(source)
  expect(await messages(id)).toHaveLength(2)
  expect(calls).toHaveLength(1)
})

it('serializes each target, streams versions in place, stops queued and active jobs, and regenerates once per request', async () => {
  const { chat, alice, bob, messages, calls, hold, controls, request } = f
  hold()
  const id = chat.main(alice)
  const source = chat.send(alice, id, { text: '第一个问题', clientMessageId: '1' })
  chat.send(alice, id, { text: '第二个问题', clientMessageId: '2' })
  const initial = await messages(id)
  expect(initial.map(m => m.status)).toEqual(['sent', 'streaming', 'sent', 'streaming'])
  expect(initial[3].text).toBe('排队中…')
  expect(calls).toHaveLength(1)
  const first = 'runs/' + initial[1].runId
  await request(bob, first + '/stop', {}, 403)
  await request(alice, first + '/retry', {}, 409)
  controls[0].partial('第一')
  controls[0].partial('第一段')
  controls[0].partial('第一段')
  expect((await messages(id))[1]).toMatchObject({ id: initial[1].id, version: 3, text: '第一段' })
  await request(alice, 'runs/' + initial[3].runId + '/stop', {})
  await request(alice, first + '/stop', {})
  expect(controls[0].signal.aborted).toBe(true)
  controls[0].finish('迟到')
  const regenerated = await request<Message>(alice, first + '/retry', { clientRequestId: 'redo' })
  const duplicate = await request<Message>(alice, first + '/retry', { clientRequestId: 'redo' })
  expect(duplicate.id).toBe(regenerated.id)
  expect(regenerated.replyTo).toBe(source.id)
  expect(regenerated.runId).not.toBe(initial[1].runId)
  expect(calls[1].history).toEqual([])
  controls[1].fail(new UserError('模型配置无效', 503))
  await Promise.resolve()
  expect((await messages(id)).map(m => [m.text, m.status])).toEqual([
    ['第一个问题', 'sent'], ['第一段', 'stopped'], ['第二个问题', 'sent'], ['', 'stopped'], ['模型配置无效', 'failed'],
  ])
  expect(calls).toHaveLength(2)
})

it('preserves the original input and stable reply across a restart, even with a queued follow-up', async () => {
  const file = join(import.meta.dirname, randomUUID() + '.sqlite')
  f.chat.close()
  f.db.close()
  f = fixture(new DatabaseSync(file))
  onTestFinished(() => unlinkSync(file))
  const { alice, chat, db, hold, calls, controls, messages } = f
  hold()
  const id = chat.main(alice)
  const input = { text: '等待中', clientMessageId: '1' }
  const source = chat.send(alice, id, input)
  await Promise.resolve()
  controls[0].partial('前缀')
  chat.send(alice, id, { text: '后续问题', clientMessageId: '2' })
  const unfinished = (await messages(id))[1]
  chat.close()
  db.close()
  expect(controls[0].signal.aborted).toBe(true)
  f = fixture(new DatabaseSync(file))
  f.chat.pump()
  controls[0].partial('迟到片段')
  controls[0].finish('迟到结果')
  expect(f.chat.send(alice, id, input)).toEqual(source)
  await expect.poll(async () => (await f.messages(id)).at(-1)?.status).toBe('sent')
  expect(f.calls.map(r => r.source.text)).toEqual(['等待中', '后续问题'])
  expect(f.calls[0]).toEqual(calls[0])
  expect(f.calls[1].history.map(message => message.text)).toEqual(['等待中', '回复 等待中'])
  const result = await f.messages(id)
  expect(result).toHaveLength(4)
  expect(result[1]).toMatchObject({ id: unfinished.id, runId: unfinished.runId, version: 3, status: 'sent', text: '回复 等待中' })
  expect(result[3].text).toBe('回复 后续问题')
  f.chat.close()
  f.db.close()
  f = fixture(new DatabaseSync(file))
  expect(f.calls).toHaveLength(0)
})

it('keeps generic history available with the community module disabled and prevents new event calls', async () => {
  const { alice, chat, create, rooms, services, request, calls } = f
  const { id } = await create({ kind: 'group', memberIds: ['agent:events'] })
  chat.send(alice, id, { text: '历史', clientMessageId: '1' })
  services.community = false
  expect((await rooms()).find(room => room.id === id)?.preview).toBe('历史')
  await request(alice, 'conversations/' + id + '/messages', {
    text: '查活动', clientMessageId: '2', mentions: ['agent:events'],
  }, 403)
  expect(chat.send(alice, id, { text: '继续聊天', clientMessageId: '3' }).seq).toBe(2)
  expect(calls).toEqual([])
})

it('caps independent work and does not let a failed response block the next room or expose raw errors', async () => {
  const { alice, chat, hold, controls, create, calls, messages } = f
  hold()
  const topics = await Promise.all(Array.from({ length: 5 }, () => create({ kind: 'topic' })))
  for (const topic of topics) chat.send(alice, topic.id, { text: '问题', clientMessageId: 'send' })
  chat.pump()
  expect(calls).toHaveLength(4)
  controls[0].fail(new Error('private model URL and key'))
  await expect.poll(() => calls.length).toBe(5)
  const failed = (await messages(topics[0].id)).at(-1)!
  expect(failed.status).toBe('failed')
  expect(failed.text).not.toContain('private')
  expect(calls[4].conversationId).toBe(topics[4].id)
})

it('runs distinct agents concurrently and prevents late writes when the audience changes', async () => {
  const { alice, bob, chat, create, hold, controls, calls, decide, messages, request } = f
  hold()
  const { id } = await create({ kind: 'group', delegateId: 'agent:alice', memberIds: ['bob', 'agent:events'] })
  const mentions = ['agent:alice', 'agent:events']
  chat.send(alice, id, { text: '共同作答', clientMessageId: '1', mentions })
  const before = await messages(id)
  expect(calls.map(r => r.agent.id)).toEqual(mentions)
  controls[0].partial('片段')
  chat.recordToolStep!(calls[0], 1, { name: 'web_search', status: 'running' })
  const active = (await messages(id))[1]
  expect(active.toolSteps).toEqual([{ name: 'web_search', status: 'running' }])
  chat.recordToolStep!(calls[0], 1, { name: 'web_search', status: 'running' })
  expect((await messages(id))[1].version).toBe(active.version)
  await decide(bob, 'bob')
  expect(controls.every(c => c.signal.aborted)).toBe(true)
  chat.recordToolStep!(calls[0], 1, { name: 'web_search', status: 'done' })
  for (const control of controls) {
    control.partial('迟到')
    control.finish('不应发布')
  }
  expect(await messages(id, bob)).toEqual([])
  expect((await messages(id))[1].toolSteps).toEqual([{ name: 'web_search', status: 'failed' }])
  expect((await messages(id)).slice(1)).toMatchObject([{ status: 'stopped', text: '片段' }, { status: 'stopped', text: '' }])
  await request(alice, 'runs/' + before[1].runId + '/retry', {}, 403)
  chat.send(bob, id, { text: '新问题', clientMessageId: '2', mentions: ['agent:alice'] })
  await messages(id)
  expect(calls[2].history).toEqual([])
  await request(alice, 'conversations/' + id + '/remove', { participantId: 'agent:alice' })
  controls[2].finish('工具回执')
  expect(chat.valid(calls[2])).toBe(false)
  expect((await messages(id, bob)).at(-1)).toMatchObject({ status: 'stopped', text: '' })
})
