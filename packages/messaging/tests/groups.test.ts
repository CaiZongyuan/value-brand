import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Message } from '../../contracts/index.ts'
import { fixture } from './fixture.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => {
  f.chat.close()
  f.db.close()
})

it('lists each current member and assistant from a single account scan', async () => {
  let scans = 0
  f.services.users = () => { scans++; return f.users }
  const members = await f.request<{ id: string }[]>(f.alice, 'participants')
  expect(members.map(member => member.id)).toEqual([...f.users.flatMap(user => [user.id, 'agent:' + user.id]), 'agent:events'])
  expect(scans).toBe(1)
})

it('requires the authenticated owner for delegated creation, adds the assistant and records both invitation identities', async () => {
  const { alice, bob, admin, create, request, messages, rooms, invites, decide, calls } = f
  const input = {
    kind: 'group', title: '看展', delegateId: 'agent:alice', firstMessage: '只分享这一句',
    memberIds: ['bob', 'agent:events', 'agent:alice'], clientRequestId: 'confirmed',
  }
  await request(bob, 'conversations', input, 403)
  expect(await invites(bob)).toEqual([])
  expect((await rooms(bob)).map(room => room.kind)).toEqual(['main'])
  const group = await create(input)
  expect((await create(input)).id).toBe(group.id)
  expect(group.ownerId).toBe(alice.id)
  expect(group.members.map(m => m.id)).toEqual(['alice', 'agent:alice', 'agent:events'])
  await request(alice, 'conversations', { ...input, firstMessage: '篡改' }, 409)
  const path = 'conversations/' + group.id
  expect(await messages(group.id)).toMatchObject([{ sender: { id: 'agent:alice' }, text: input.firstMessage }])
  expect(calls).toHaveLength(0)
  expect(await invites(alice, true)).toMatchObject([
    { participantId: 'agent:events', inviterId: 'agent:alice', onBehalfOf: 'alice', status: 'accepted' },
    { participantId: 'bob', inviterId: 'agent:alice', onBehalfOf: 'alice', status: 'pending' },
  ])
  await request(bob, path + '/messages', undefined, 403)
  const [invitation] = await invites(bob)
  await request(admin, 'invitations/' + invitation.id, { accept: true }, 403)
  await decide(bob, bob.id)
  await request(bob, 'invitations/' + invitation.id, { accept: true })
  await request(bob, 'invitations/' + invitation.id, { accept: false }, 409)
  expect(await messages(group.id, bob)).toEqual([])
  expect((await rooms(bob)).find(r => r.id === group.id)).toMatchObject({ unread: 0, preview: '' })
  await request(bob, path + '/invite', { memberIds: ['admin', 'agent:bob'] })
  expect(await invites(admin)).toMatchObject([{ inviterId: 'bob', participantId: 'admin' }])
  await decide(admin, 'admin')
  await decide(bob, 'agent:bob', false)
  await request(bob, path + '/invite', { memberIds: ['agent:bob'] })
  await decide(bob, 'agent:bob')
  expect((await invites(bob, true)).filter(i => i.participantId === 'agent:bob').map(i => i.status))
    .toEqual(['accepted', 'declined'])
  await request(bob, path + '/invite', { delegateId: 'agent:alice', memberIds: ['agent:admin'] }, 403)
  await request(bob, path + '/invite', { delegateId: 'agent:bob', memberIds: ['agent:admin'] })
  expect(await invites(admin)).toMatchObject([{ inviterId: 'agent:bob', onBehalfOf: 'bob' }])
  await request(admin, path + '/remove', { participantId: 'bob' }, 403)
  await request(bob, path + '/remove', { participantId: 'agent:bob' })
  expect(await invites(admin)).toEqual([])
  await request(admin, path + '/close', {}, 403)
  await request(alice, path + '/close', {})
  await request(admin, path + '/messages', undefined, 404)
  expect((await rooms(bob)).some(r => r.id === group.id)).toBe(false)
})

it('rejects stale removal even when the same assistant rejoins without any messages', async () => {
  const { alice, bob, create, decide, request, rooms } = f
  const participantId = 'agent:bob'
  const { id } = await create({ kind: 'group', memberIds: [bob.id, participantId] })
  const path = 'conversations/' + id
  const group = async () => (await rooms(bob)).find(room => room.id === id)!
  await decide(bob, bob.id)
  await decide(bob, participantId)
  const first = await group()
  await request(bob, path + '/remove', { participantId })
  await request(alice, path + '/invite', { memberIds: [participantId] })
  await decide(bob, participantId)
  const rejoined = await group()
  expect(rejoined.members).toEqual(first.members)
  const stale = { participantId, audienceVersion: first.audienceVersion }
  await request(bob, path + '/remove', stale, 409)
  await request(alice, path + '/remove', stale, 409)
  const conflict = await request<{ error: string }>(bob, path + '/remove', { participantId }, 409)
  expect(conflict.error).toContain('邀请记录')
  expect(rejoined.audienceVersion).toBeGreaterThan(first.audienceVersion!)
  expect(await group()).toEqual(rejoined)
  await request(bob, path + '/remove', { participantId, audienceVersion: rejoined.audienceVersion })
  expect((await group()).members.map(person => person.id)).toEqual([alice.id, bob.id])
})

it('invalidates old member actions when the owner of an assistant leaves and rejoins', async () => {
  const { alice, bob, create, decide, request, rooms } = f
  const participantId = 'agent:bob'
  const { id } = await create({ kind: 'group', memberIds: [bob.id, participantId] })
  const path = 'conversations/' + id
  const group = async () => (await rooms()).find(room => room.id === id)!
  await decide(bob, bob.id)
  await decide(bob, participantId)
  const { audienceVersion } = await group()
  await request(bob, path + '/leave', { audienceVersion })
  await request(bob, path + '/remove', { participantId, audienceVersion }, 403)
  await request(bob, path + '/remove', { participantId }, 403)
  await request(alice, path + '/invite', { memberIds: [bob.id] })
  await decide(bob, bob.id)
  await request(bob, path + '/remove', { participantId, audienceVersion }, 409)
  await request(bob, path + '/remove', { participantId }, 409)
  await request(bob, path + '/leave', { audienceVersion }, 409)
  await request(bob, path + '/leave', {}, 409)
  await request(alice, path + '/remove', { participantId: bob.id }, 409)
  expect((await group()).members.map(person => person.id)).toEqual([alice.id, participantId, bob.id])
  await request(bob, path + '/leave', { audienceVersion: (await group()).audienceVersion })
})

it('records cancellation and expiry without granting room access', async () => {
  const { create, alice, bob, invites, request, db } = f
  const { id } = await create({ kind: 'group', memberIds: ['bob'] })
  const [first] = await invites(bob)
  await request(bob, 'invitations/' + first.id + '/cancel', {}, 403)
  await request(alice, 'invitations/' + first.id + '/cancel', {})
  await request(bob, 'invitations/' + first.id, { accept: true }, 409)
  await request(alice, 'conversations/' + id + '/invite', { memberIds: ['bob'] })
  const [second] = await invites(bob)
  db.prepare('UPDATE chat_invitations SET expiresAt=0 WHERE id=?').run(second.id)
  expect(await request(bob, 'invitations/' + second.id, { accept: true })).toEqual({ status: 'expired' })
  expect((await invites(bob, true)).map(i => i.status)).toEqual(['expired', 'cancelled'])
  await request(bob, 'conversations/' + id + '/messages', undefined, 403)
})

it('lets a nonmember withdraw their assistant only through the current accepted invitation', async () => {
  const { alice, bob, create, decide, request, messages } = f
  const memberIds = ['agent:bob']
  const { id } = await create({ kind: 'group', memberIds })
  const first = await decide(bob, 'agent:bob')
  const history = () => request<{ id: string; assistantActive?: boolean }[]>(bob, 'invitations?all=1')
  const withdraw = (invite: string) => 'invitations/' + invite + '/withdraw'
  expect(await history()).toMatchObject([{ id: first, assistantActive: true }])
  await request(bob, 'conversations/' + id + '/messages', undefined, 403)
  await request(alice, withdraw(first), {}, 403)
  await request(bob, withdraw(first), {})
  expect(await history()).toMatchObject([{ id: first, assistantActive: false }])
  await request(alice, 'conversations/' + id + '/invite', { memberIds })
  const next = await decide(bob, 'agent:bob')
  await request(bob, withdraw(first), {}, 409)
  expect(await history()).toMatchObject([{ id: next, assistantActive: true }, { id: first, assistantActive: false }])
  await request(bob, withdraw(next), {})
  expect(await messages(id)).toEqual([])
})

it('wakes only human-selected IDs, merges mention and reply and ignores posts by other assistants', async () => {
  const { create, alice, bob, messages, request, decide, calls, chat, db } = f
  const { id } = await create({ kind: 'group', delegateId: 'agent:alice', memberIds: ['bob', 'agent:bob'] })
  await decide(bob, 'bob')
  await decide(bob, 'agent:bob')
  const path = 'conversations/' + id + '/messages'
  const other = { kind: 'agent' as const, id: 'agent:bob', name: 'Vivian' }
  const posted = chat.post(id, other, '@Vivian 三点后', 'post')
  expect(chat.post(id, other, posted.text, 'post')).toEqual(posted)
  chat.send(bob, id, { text: '共三人', clientMessageId: 'same' })
  chat.send(alice, id, { text: '> @Vivian', clientMessageId: 'same', mentions: ['bob'] })
  await request(alice, path, { clientMessageId: 'fake', text: '测试', mentions: ['agent:admin'] }, 403)
  expect(calls).toHaveLength(0)
  const question = {
    text: '哪一场有票？', clientMessageId: 'question', mentions: ['agent:bob', 'agent:bob'], replyTo: posted.id,
  }
  const source = await request<Message>(alice, path, question)
  expect(await request(alice, path, question)).toEqual(source)
  await request(alice, path, { ...question, mentions: ['agent:alice'] }, 409)
  expect(calls).toHaveLength(1)
  expect(calls[0].agent.id).toBe('agent:bob')
  expect(calls[0].history.map(m => m.text)).toEqual(['@Vivian 三点后', '共三人', '> @Vivian'])
  expect(calls[0].source.id).toBe(source.id)
  const history = await messages(id)
  expect(history.at(-1)).toMatchObject({ sender: other, replyTo: source.id, runId: calls[0].id, status: 'sent' })
  expect(history).toHaveLength(5)
  await request(bob, path, { text: '两位都说说', clientMessageId: 'both', mentions: ['agent:alice'], replyTo: history.at(-1)!.id })
  expect(calls.slice(1).map(r => r.agent.id)).toEqual(['agent:alice', 'agent:bob'])
  expect(db.prepare('SELECT count(*) AS count FROM chat_runs').get()?.count).toBe(3)
})

it('limits previews, search, reply targets, deduplication and attachment access to the current interval', async () => {
  const { alice, bob, chat, db, create, request, decide, messages, calls, rooms } = f
  const { id } = await create({ kind: 'group', memberIds: ['bob', 'agent:events'] })
  const path = 'conversations/' + id
  const file = { id: 'owned', name: '伪造', mime: 'text/plain', size: 16 }
  const grants = () => db.prepare('SELECT user_id FROM attachment_access WHERE attachment_id=? ORDER BY user_id')
    .all(file.id).map(row => row.user_id)
  const early = chat.send(alice, id, { text: '入群前', clientMessageId: '1', attachments: [file] })
  expect(early.attachments?.[0].name).toBe('gallery.txt')
  await decide(bob, 'bob')
  expect(grants()).toEqual(['alice'])
  await request(alice, path + '/messages', { text: '看引用', clientMessageId: '2', replyTo: early.id }, 403)
  await request(bob, path + '/messages', { text: '', clientMessageId: '2', attachments: [{ ...file, id: 'stolen' }] }, 403)
  const original = { text: '群内第一段', clientMessageId: '3' }
  const sent = chat.send(bob, id, original)
  const receipt = { clientMessageId: original.clientMessageId }
  expect(await request(bob, path + '/message-receipt', receipt)).toEqual(sent)
  chat.send(alice, id, { text: '展览', clientMessageId: '4', attachments: [file] })
  expect(grants()).toEqual(['alice', 'bob'])
  await request(bob, path + '/leave', {})
  expect(grants()).toEqual(['alice'])
  await request(bob, path + '/message-receipt', receipt, 403)
  await request(bob, path + '/messages', undefined, 403)
  chat.send(alice, id, { text: '离开期间', clientMessageId: '5' })
  await request(alice, path + '/invite', { memberIds: ['bob'] })
  await decide(bob, 'bob')
  await request(bob, path + '/messages', original, 403)
  await request(bob, path + '/messages', { ...original, text: '修改旧内容' }, 403)
  await request(bob, path + '/message-receipt', receipt, 204)
  expect(await messages(id, bob)).toEqual([])
  expect(grants()).toEqual(['alice'])
  chat.send(bob, id, { text: '第二段', clientMessageId: '6' })
  chat.send(alice, id, { text: '请回答', clientMessageId: '7', mentions: ['agent:events'] })
  expect(await messages(id, bob, '?q=段')).toMatchObject([{ text: '第二段' }])
  expect(calls[0].history.map(m => m.text)).toEqual(['第二段'])
  expect((await messages(id, alice, '?before=5&limit=2')).map(m => m.text)).toEqual(['展览', '离开期间'])
  expect((await messages(id, alice, '?after=1&limit=2')).map(m => m.text)).toEqual(['群内第一段', '展览'])
  const group = (await rooms()).find(room => room.id === id)!
  await request(alice, path + '/remove', { participantId: 'bob', audienceVersion: group.audienceVersion })
  await request(bob, path + '/messages', undefined, 403)
  expect((await messages(id, alice))[0]).toEqual(early)
})

it('rebuilds the recent group exchange on each wake, bounded by the latest shared membership interval', async () => {
  const { alice, bob, chat, create, request, decide, messages, calls } = f
  const mentions = ['agent:events']
  const { id } = await create({ kind: 'group', memberIds: [...mentions, 'bob'] })
  chat.send(alice, id, { text: '入群前的提问', clientMessageId: '1', mentions })
  await messages(id)
  await decide(bob, 'bob')
  chat.send(bob, id, { text: '三点后', clientMessageId: '2' })
  chat.send(alice, id, { text: '共三人', clientMessageId: '3' })
  await messages(id)
  expect(calls).toHaveLength(1)
  chat.send(alice, id, { text: '哪场有票？', clientMessageId: '4', mentions })
  const first = await messages(id, bob)
  expect(calls[1].history.map(m => m.text)).toEqual(['三点后', '共三人'])
  chat.send(bob, id, { text: '票价呢？', clientMessageId: '5', mentions, replyTo: first.at(-1)!.id })
  await messages(id)
  expect(calls[2].history.map(m => m.text)).toEqual(['三点后', '共三人', '哪场有票？', '回复 哪场有票？'])
  await request(bob, 'conversations/' + id + '/leave', {})
  chat.send(alice, id, { text: '离群期间', clientMessageId: '6' })
  await request(alice, 'conversations/' + id + '/invite', { memberIds: ['bob'] })
  await decide(bob, 'bob')
  chat.send(alice, id, { text: '再查一次', clientMessageId: '7', mentions })
  await messages(id)
  expect(calls[3].history).toEqual([])
})
