import { afterEach, beforeEach, expect, it } from 'vitest'
import { contextFor } from '../../agent/context.ts'
import type { ContextChange, ContextPolicy } from '../../contracts/agent.ts'
import { fixture } from './fixture.ts'

const defaults: ContextPolicy = { version: 0, historyLimit: 48, memoryEnabled: true, afterSeq: 0 }
const pause: ContextChange = { version: 0, historyLimit: 6, memoryEnabled: false, boundary: 'restart' }
const path = (id: string) => 'conversations/' + id + '/context'
let f: ReturnType<typeof fixture>

beforeEach(() => { f = fixture() })
afterEach(() => {
  f.chat.close()
  f.db.close()
})

it('keeps spoken instructions on the individual voice turn across migration, replay and restart', async () => {
  const { alice, db } = f
  const room = f.chat.main(alice)
  const messages = 'conversations/' + room + '/messages'
  const original = { text: '之前的文字消息', clientMessageId: 'original' }
  await f.request(alice, messages, original)
  f.chat.close()
  db.exec('ALTER TABLE chat_messages DROP COLUMN voiceCall')
  f = fixture(db)
  await f.request(alice, messages, original)
  expect((await f.messages(room))[0].voiceCall).toBeUndefined()
  f.hold()
  const call = { text: '明天几点见', clientMessageId: 'voice', voiceCall: true }
  await f.request(alice, messages, call)
  await f.request(alice, messages, call)
  expect(f.calls).toHaveLength(1)
  f.chat.close()
  f = fixture(db)
  await expect.poll(() => f.calls.length).toBe(1)
  expect(f.calls[0].source.text).toBe(call.text)
  expect(contextFor(f.services, f.calls[0]).instructions).toContain('实时语音通话')
  await f.request(alice, messages, { text: '请用表格列出来', clientMessageId: 'typed' })
  await expect.poll(() => f.calls.length).toBe(2)
  expect(contextFor(f.services, f.calls[1]).instructions).not.toContain('实时语音通话')
})

it('restricts policy changes to the owner of a private assistant conversation and serializes edits', async () => {
  const { alice, bob, admin, chat, request, create, db } = f
  const main = chat.main(alice)
  const topic = await create({ kind: 'topic' })
  const group = await create({ kind: 'group', delegateId: 'agent:alice' })
  const ops = await create({ kind: 'ops' }, admin)
  const direct = chat.direct(alice, bob.id)
  for (const [user, id] of [[bob, main], [admin, topic.id], [admin, ops.id], [alice, group.id], [alice, direct]] as const) {
    await request(user, path(id), undefined, 403)
    await request(user, path(id), pause, 403)
  }
  for (const invalid of [{ historyLimit: 7 }, { version: -1 }, { version: 0.5 }, { boundary: 'reset' },
    { afterSeq: 1 }, { memoryEnabled: 0 }, { memoryEnabled: undefined }, { userId: alice.id }]) {
    await request(alice, path(main), { ...pause, ...invalid }, 400)
  }
  expect(await request(alice, path(main))).toEqual(defaults)
  const results = await Promise.all([pause, { ...pause, historyLimit: 0 }].map(change =>
    f.app.request('/api/' + path(main), { method: 'POST', body: JSON.stringify(change) })))
  expect(results.map(r => r.status).sort()).toEqual([200, 409])
  const updated = await results.find(r => r.ok)!.json()
  expect(updated).toMatchObject({ version: 1, memoryEnabled: false, afterSeq: 0 })
  expect(await request(alice, path(main))).toEqual(updated)
  expect(await request(alice, path(topic.id))).toEqual(defaults)
  expect(db.prepare("SELECT userId,key FROM changes WHERE kind='context'").all()).toEqual([{ userId: alice.id, key: main }])
  db.prepare('UPDATE chat_members SET endSeq=1 WHERE roomId=? AND participantId=?').run(main, 'agent:alice')
  await request(alice, path(main), undefined, 403)
  await request(alice, path(main), { ...pause, version: 1 }, 403)
})

it('applies the boundary, message cap and zero history even to quoted messages without deleting the transcript', async () => {
  const { alice, chat, request, create, messages, calls } = f
  const { id } = await create({ kind: 'topic' })
  const assistant = { id: 'agent:alice', kind: 'agent' as const, name: 'Vivian' }
  const first = chat.post(id, assistant, '先前的答复', 'first')
  const ask = async (text: string) => {
    chat.send(alice, id, { clientMessageId: text, text, replyTo: first.id })
    await messages(id)
    return calls.at(-1)!
  }
  const restart = await request<ContextPolicy>(alice, path(id), pause)
  expect(restart).toEqual({ version: 1, afterSeq: first.seq, historyLimit: 6, memoryEnabled: false })
  expect(await ask('重新开始')).toMatchObject({ history: [], historyExcluded: 1, contextPolicy: restart })
  await request(alice, path(id), { ...pause, boundary: 'keep', version: 1, historyLimit: 0 })
  expect(await ask('单轮')).toMatchObject({ history: [], historyExcluded: 3, contextPolicy: { afterSeq: 1 } })
  await request(alice, path(id), { ...pause, boundary: 'keep', version: 2 })
  expect((await ask('保持')).history.map(m => m.seq)).toEqual([2, 3, 4, 5])
  await request(alice, path(id), { ...pause, version: 3, boundary: 'restore' })
  const limited = await ask('最近六条')
  expect(limited.history.map(m => m.seq)).toEqual([2, 3, 4, 5, 6, 7])
  expect(limited.historyExcluded).toBe(1)
  await request(alice, path(id), { ...pause, version: 4, boundary: 'keep', historyLimit: 12 })
  const restored = await ask('恢复')
  expect(restored.history).toEqual((await messages(id)).slice(0, 9))
  expect(restored.historyExcluded).toBe(0)
  expect(restored.history[0]).toEqual(first)
})

it('keeps each accepted policy across a queue, an interrupted stream and server recovery', async () => {
  const { alice, chat, request, db, calls } = f
  f.hold()
  const id = chat.main(alice)
  chat.send(alice, id, { clientMessageId: '1', text: '执行中' })
  const second = await request<ContextPolicy>(alice, path(id), pause)
  expect(second.afterSeq).toBe(2)
  chat.send(alice, id, { clientMessageId: '2', text: '排队中' })
  const latest = await request<ContextPolicy>(alice, path(id), { ...pause, version: 1, memoryEnabled: true, boundary: 'restore' })
  expect(chat.valid(calls[0])).toBe(true)
  expect(chat.valid({ ...calls[0], contextPolicy: latest })).toBe(false)
  chat.close()
  f = fixture(db)
  await expect.poll(() => f.calls.length).toBe(2)
  expect(f.calls[0]).toEqual(calls[0])
  expect(f.calls[1]).toMatchObject({ history: [], historyExcluded: 2, contextPolicy: second })
  expect(await f.request(alice, path(id))).toEqual(latest)
  await f.request(alice, 'runs/' + f.calls[1].id + '/retry', { clientRequestId: 'again' })
  expect(f.calls[2].contextPolicy).toEqual(latest)
  expect(f.calls[2].history.map(m => m.seq)).toEqual([1, 2])
})

it('migrates a legacy database with a live request and keeps its original visible input', async () => {
  const { alice, chat, db, calls } = f
  f.hold()
  const id = chat.main(alice)
  chat.post(id, { id: 'agent:alice', kind: 'agent', name: 'Vivian' }, '已有内容', 'prior')
  chat.send(alice, id, { clientMessageId: 'live', text: '继续' })
  chat.pump()
  chat.close()
  db.exec('ALTER TABLE chat_runs DROP COLUMN contextPolicy; DROP TABLE chat_context')
  f = fixture(db)
  expect(f.calls[0]).toEqual(calls[0])
  expect(f.calls[0].contextPolicy).toEqual(defaults)
  expect(await f.request(alice, path(id))).toEqual(defaults)
  await f.request(alice, path(id), pause)
  expect((await f.messages(id)).at(-1)).toMatchObject({ status: 'sent', text: '回复 继续' })
})
