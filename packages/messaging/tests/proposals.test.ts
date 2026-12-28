import { afterEach, beforeEach, expect, it } from 'vitest'
import { contextFor } from '../../agent/context.ts'
import { UserError } from '../../contracts/server.ts'
import type { GroupProposalCard } from '../proposals.ts'
import { fixture } from './fixture.ts'

const draft = { title: '周末看展', memberIds: ['bob', 'agent:events'], firstMessage: '周六三点见。' }
const signal = new AbortController().signal
let f: ReturnType<typeof fixture>
let room: string
let path: string

beforeEach(() => {
  f = fixture()
  f.hold()
  room = f.chat.main(f.alice)
  path = 'conversations/' + room + '/group-proposal'
})
afterEach(() => {
  f.chat.close()
  f.db.close()
})

async function ask(text='请建看展群') {
  f.chat.send(f.alice, room, { text, clientMessageId: String(f.calls.length) })
  await Promise.resolve()
  const run = f.calls.at(-1)!
  const tools = contextFor(f.services, run).tools
  const call = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, signal)
  return { run, call, propose: () => call('propose_group', draft) }
}

it('checks an omitted named assistant before saving the immutable proposal', async () => {
  const {call,propose}=await ask('邀请 bob 和活动助手一起看展')
  expect(await call('propose_group', {...draft,memberIds:['bob']})).toContain('活动助手')
  expect(await f.request(f.alice,path)).toBeNull()
  await propose()
  expect((await f.request<GroupProposalCard>(f.alice,path)).members.map(m=>m.id)).toEqual(draft.memberIds)
})

it('binds approval to the owner, private room, and immutable invitation and sends exactly once', async () => {
  const { alice, bob, request, messages, invites, rooms, create, controls } = f
  const { call, propose, run } = await ask()
  expect(JSON.parse(await call('list_contacts', {}))).toEqual([
    { id: 'bob', name: 'bob', kind: 'human' }, { id: 'admin', name: 'admin', kind: 'human' },
    { id: 'agent:events', name: '活动助手', kind: 'agent' },
  ])
  for (const id of ['alice', 'agent:alice', 'agent:bob', 'agent:ops', 'missing']) {
    await expect(call('propose_group', { ...draft, memberIds: [id] })).rejects.toMatchObject({ status: 403 })
  }
  await expect(call('propose_group', { ...draft, delegateId: 'agent:bob' })).rejects.toMatchObject({ status: 400 })
  await propose()
  await propose()
  await expect(call('propose_group', { ...draft, title: '改变群名' })).rejects.toMatchObject({ status: 409 })
  controls[0].finish('请核对')
  const card = await request<GroupProposalCard>(alice, path)
  expect(card).toMatchObject({ id: run.id, status: 'pending', firstMessage: draft.firstMessage, title: draft.title })
  expect(card.members.map(person => person.id)).toEqual(draft.memberIds)
  const confirm = { proposalId: card.id, action: 'confirm' }
  await request(bob, path, undefined, 403)
  await request(bob, path, confirm, 403)
  await request(alice, path, { ...confirm, firstMessage: '换内容' }, 400)
  const topic = await create({ kind: 'topic' })
  await request(alice, 'conversations/' + topic.id + '/group-proposal', confirm, 404)
  expect(await invites(bob)).toEqual([])
  expect((await rooms()).some(r => r.kind === 'group')).toBe(false)
  const decide = () => request<GroupProposalCard>(alice, path, confirm)
  const [approved, replay] = await Promise.all([decide(), decide()])
  expect(replay).toEqual(approved)
  expect(approved.status).toBe('confirmed')
  expect((await rooms()).filter(r => r.kind === 'group')).toMatchObject([
    { id: approved.groupId, title: draft.title, ownerId: 'alice', members: [{ id: 'alice' }, { id: 'agent:alice' }, { id: 'agent:events' }] },
  ])
  expect(await messages(approved.groupId!)).toMatchObject([{ text: draft.firstMessage, sender: { id: 'agent:alice' } }])
  expect(await invites(alice, true)).toMatchObject([
    { participantId: 'agent:events', inviterId: 'agent:alice', onBehalfOf: 'alice', status: 'accepted' },
    { participantId: 'bob', inviterId: 'agent:alice', onBehalfOf: 'alice', status: 'pending' },
  ])
  await request(bob, 'conversations/' + approved.groupId + '/messages', undefined, 403)
  await request(alice, path, { ...confirm, action: 'cancel' }, 409)
  expect(f.calls).toHaveLength(1)
  await ask()
  expect(await request(alice, path)).toBeNull()
  expect(await decide()).toEqual(approved)
})

it('invalidates replaced, cancelled, expired and stopped cards, including already issued tool handles', async () => {
  const { alice, bob, request, controls, db, invites } = f
  const decide = (proposalId: string, action: string, status = 200) => request(alice, path, { proposalId, action }, status)
  const first = await ask()
  await first.propose()
  controls[0].finish('请核对')
  const second = await ask()
  await second.propose()
  await decide(first.run.id, 'confirm', 409)
  expect(await decide(second.run.id, 'cancel')).toMatchObject({ status: 'cancelled' })
  await decide(second.run.id, 'confirm', 409)
  controls[1].finish('请核对')
  const third = await ask()
  await third.propose()
  db.prepare('UPDATE chat_group_proposals SET expiresAt=0 WHERE id=?').run(third.run.id)
  expect(await decide(third.run.id, 'confirm')).toMatchObject({ status: 'expired', groupId: null })
  expect(await request(alice, path)).toMatchObject({ status: 'expired' })
  controls[2].finish('请核对')
  const fourth = await ask()
  await fourth.propose()
  await request(alice, 'runs/' + fourth.run.id + '/stop', {})
  await expect(fourth.call('list_contacts', {})).rejects.toMatchObject({ status: 403 })
  await expect(fourth.propose()).rejects.toMatchObject({ status: 403 })
  await decide(fourth.run.id, 'confirm', 409)
  expect(await invites(bob)).toEqual([])
})

it('rechecks activity access and rolls back the entire creation if notification fails', async () => {
  const { alice, request, services, invites, rooms } = f
  const { propose, run, call } = await ask()
  await propose()
  const confirm = { proposalId: run.id, action: 'confirm' }
  services.community = false
  expect(await call('list_contacts', { query: '活动' })).toBe('[]')
  await request(alice, path, confirm, 409)
  services.community = true
  const notify = services.notify
  services.notify = (...args) => {
    notify(...args)
    if (args[2] === room) throw new UserError('中断', 503)
  }
  await request(alice, path, confirm, 503)
  services.notify = notify
  expect((await rooms()).map(room => room.kind)).toEqual(['main'])
  expect(await invites(alice, true)).toEqual([])
  expect(await request(alice, path)).toMatchObject({ status: 'pending' })
  expect(await request(alice, path, confirm)).toMatchObject({ status: 'confirmed' })
})

it('keeps same-name invitees distinct and requires a new preview when the selected person changes name', async () => {
  const { users, alice, request } = f
  users[2] = { ...users[2], name: 'bob' }
  const { propose, run } = await ask()
  await propose()
  expect(await request(alice, path)).toMatchObject({ members: [{ id: 'bob', sameName: true }, { id: 'agent:events' }] })
  users[1] = { ...users[1], name: 'changed' }
  await request(alice, path, { proposalId: run.id, action: 'confirm' }, 409)
})

it('keeps the contacts and proposal tools out of group, direct, scheduled and operations contexts', async () => {
  const { services, create, alice, admin, chat, calls, request } = f
  const privateRun = await ask()
  expect(contextFor(services, { ...privateRun.run, id: 'plan:123' }).tools).toEqual([])
  const group = await create({ kind: 'group', delegateId: 'agent:alice' })
  const direct = await create({ kind: 'direct', peerId: 'agent:events' })
  const ops = await create({ kind: 'ops' }, admin)
  for (const target of [group, direct, ops]) {
    const user = target === ops ? admin : alice
    chat.send(user, target.id, { text: '帮忙建群', clientMessageId: '1', mentions: [target.members[1].id] })
    await request(user, 'conversations/' + target.id + '/group-proposal', undefined, 403)
    const run = calls.at(-1)!
    expect(run.conversationId).toBe(target.id)
    expect(contextFor(services, run).tools).toEqual([])
    expect(chat.context!(run).tools).toEqual([])
  }
})
