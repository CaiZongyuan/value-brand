import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { fixture } from '../../../packages/messaging/tests/fixture.ts'
import type { Poll, PollDraft } from '../../../packages/contracts/polls.ts'
import type { Run } from '../../../packages/contracts/server.ts'
import { createCommunity } from '../index.ts'

const spec = { question: '下次沙龙', options: ['艺术收藏', '旅行摄影', '建筑与生活'], minutes: 10 }
const adminPath = 'community/admin/polls'
let f: ReturnType<typeof fixture>
let roomId: string
function mount() {
  f.services.communityModule = createCommunity(f.app, f.services)
}
beforeEach(async () => {
  f = fixture()
  mount()
  const room = await f.create({ kind: 'group', memberIds: ['alice', 'bob'] }, f.admin)
  roomId = room.id
  await f.decide(f.alice, 'alice')
})
afterEach(() => {
  f.services.communityModule?.close()
  f.chat.close()
  f.db.close()
  vi.useRealTimers()
})
function publish() {
  return f.request<Poll>(f.admin, adminPath, { ...spec, roomId, clientRequestId: 'publish' })
}

test('two voters on three devices, old receipts, changing seats and an early close', async () => {
  const { request, alice, bob, admin, db, calls } = f
  const listing = 'community/polls?roomId=' + roomId
  await request(alice, adminPath, { ...spec, roomId, clientRequestId: 'unprivileged' }, 403)
  await request(bob, listing, undefined, 403)
  await f.decide(bob, 'bob')
  const poll = await publish()
  expect((await publish()).id).toBe(poll.id)
  expect(await f.messages(roomId, alice)).toHaveLength(1)
  const path = 'community/polls/' + poll.id + '/votes'
  const first = { clientRequestId: 'first', choice: 0, version: 0 }
  await request(alice, path, first)
  await request(alice, path, first)
  await request(alice, path, { ...first, choice: 2 }, 409)
  await request(bob, path, { ...first, choice: 1 })
  expect(await request(admin, listing)).toMatchObject([{ myChoice: null, counts: [1, 1, 0] }])
  const results = await Promise.all([2, 1].map(choice => f.app.request('/api/' + path, {
    method: 'POST', headers: { 'x-user': alice.id, 'content-type': 'application/json' },
    body: JSON.stringify({ clientRequestId: 'change' + choice, choice, version: 1 }),
  })))
  expect(results.map(r => r.status)).toEqual([200, 409])
  expect(await request(alice, path, first)).toMatchObject({ myChoice: 2, myVersion: 2, counts: [0, 1, 1] })
  const [shared] = await request<Poll[]>(bob, listing)
  expect(shared.myChoice).toBe(1)
  expect(JSON.stringify(shared)).not.toContain(alice.id)
  await request(bob, 'conversations/' + roomId + '/leave', {})
  await request(bob, path, first, 403)
  await request(admin, 'conversations/' + roomId + '/invite', { memberIds: ['bob'] })
  await f.decide(bob, 'bob')
  expect(await request(bob, listing)).toEqual([])
  await request(bob, path, first, 404)
  const close = adminPath + '/' + poll.id + '/close'
  await request(alice, close, {}, 403)
  db.exec('DELETE FROM changes')
  expect(await request(admin, close, {})).toMatchObject({ closed: true, counts: [0, 1, 1] })
  await request(admin, close, {})
  expect(db.prepare("SELECT userId FROM changes WHERE kind='poll' ORDER BY userId").all())
    .toEqual([{ userId: 'admin' }, { userId: 'alice' }])
  await request(alice, path, { clientRequestId: 'late', choice: 1, version: 2 }, 409)
  expect(calls).toHaveLength(0)
})

test('event entry needs a check-in and a current group seat, regardless of seat count', async () => {
  const { request, alice, admin, bob } = f
  await f.decide(bob, 'bob')
  const poll = await request<Poll>(admin, adminPath, { ...spec, roomId, eventId: 'gallery', clientRequestId: 'event' })
  const path = 'community/polls/' + poll.id + '/votes'
  const ballot = { choice: 2, version: 0, clientRequestId: 'from-qr' }
  const viaQR = 'community/polls?eventId=gallery'
  await request(alice, 'community/events/gallery/book', { version: 0, seats: 2 })
  await request(alice, path, ballot, 403)
  expect(await request(alice, viaQR)).toEqual([])
  const checkin = { userId: alice.id, attendees: 2, confirmed: true }
  await request(admin, 'community/admin/events/gallery/checkin', checkin)
  await request(admin, 'community/admin/events/gallery/checkin', checkin)
  expect(await request(alice, viaQR)).toMatchObject([{ id: poll.id, eligible: true }])
  expect(await request(alice, path, ballot)).toMatchObject({ counts: [0, 0, 1] })
  expect(await request(bob, viaQR)).toEqual([])
  await request(bob, path, ballot, 403)
  await request(alice, 'conversations/' + roomId + '/leave', {})
  expect(await request(alice, viaQR)).toEqual([])
})

test('coalesces notifications, reconciles an overdue poll after a restart and rejects late votes', async () => {
  vi.useFakeTimers()
  const { request, alice, admin, db } = f
  const { id } = await publish()
  const path = 'community/polls/' + id + '/votes'
  await request(alice, path, { clientRequestId: 'a', choice: 1, version: 0 })
  await request(admin, path, { clientRequestId: 'b', choice: 2, version: 0 })
  const notices = () => db.prepare("SELECT count(*) n FROM changes WHERE kind='poll'").get()?.n
  expect(notices()).toBe(0)
  await vi.advanceTimersByTimeAsync(200)
  expect(notices()).toBe(2)
  f.services.communityModule?.close()
  f.chat.close()
  vi.advanceTimersByTime(600000)
  f = fixture(db)
  mount()
  await f.request(alice, path, { clientRequestId: 'after', choice: 2, version: 1 }, 409)
  await vi.advanceTimersByTimeAsync(1000)
  expect(notices()).toBe(4)
  expect(await f.request(admin, 'community/polls?roomId=' + roomId)).toMatchObject([{ closed: true, counts: [0, 1, 1] }])
})

test('the operations tool only drafts. Confirmation is checked, atomic and replayable', async () => {
  const { admin, alice, services, request } = f
  const actor = { id: 'agent:ops', name: '运营助手', kind: 'agent' }
  const run = { id: 'run-1', scope: 'ops', conversationId: 'ops', requester: admin, agent: actor } as Run
  const valid = vi.spyOn(services.chat, 'valid').mockReturnValue(true)
  const tool = services.communityModule!.context(run).tools.find(t => t.name === 'community_poll_draft')!
  const signal = new AbortController().signal
  await expect(tool.execute({ ...spec, options: ['A', 'a'] }, signal)).rejects.toMatchObject({ status: 400 })
  await tool.execute(spec, signal)
  await tool.execute(spec, signal)
  const drafts = 'community/admin/poll-drafts'
  await request(alice, drafts, undefined, 403)
  const list = await request<PollDraft[]>(admin, drafts)
  expect(list).toHaveLength(1)
  expect(await f.messages(roomId, alice)).toHaveLength(0)
  const confirmed = { ...spec, roomId, draftId: list[0].id, clientRequestId: 'send' }
  await request(admin, adminPath, { ...confirmed, roomId: 'missing' }, 403)
  expect(await request(admin, drafts)).toEqual(list)
  await request(admin, adminPath, confirmed)
  await request(admin, adminPath, confirmed)
  expect(await request(admin, drafts)).toEqual([])
  expect(await f.messages(roomId, alice)).toHaveLength(1)
  valid.mockReturnValue(false)
  await expect(tool.execute(spec, signal)).rejects.toMatchObject({ status: 403 })
})
