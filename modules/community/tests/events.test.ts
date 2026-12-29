import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { UserError } from '../../../packages/contracts/server.ts'
import { createRooms } from '../../../packages/messaging/rooms.ts'
import { Store } from '../../../packages/messaging/store.ts'
import { initialize } from '../database.ts'
import type { EventReport } from '../model.ts'
import { fixture } from './fixture.ts'

let env: ReturnType<typeof fixture>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-01T09:00:00+08:00'))
  env = fixture()
})
afterEach(() => {
  env.db.close()
  vi.useRealTimers()
})

const event = '/admin/events/gallery'
const checkin = { userId: 'an', attendees: 2, bookingVersion: 1, confirmed: true }
const report = async (admin = 'lin', id = 'archive-0'): Promise<EventReport> =>
  (await env.request(admin, '/admin/events/' + id + '/report')).json()

test('现场只能由管理员确认有效预约，核销实际到场人数，多席一次发证且重试不重复通知', async () => {
  const { request, db, changes } = env
  const check = (input: unknown, admin = 'lin') => request(admin, event + '/checkin', input)
  expect((await request('unknown', '/events/gallery')).status).toBe(401)
  expect((await request('an', event)).status).toBe(403)
  expect((await request('an', '/admin/events')).status).toBe(403)
  expect((await check(checkin, 'an')).status).toBe(403)
  expect((await check(checkin)).status).toBe(409)
  await request('an', '/events/gallery/book', { version: 0, seats: 3 })
  await request('xia', '/events/gallery/book', { version: 0, seats: 1 })
  await request('xia', '/events/gallery/book', { version: 1, seats: 0 })
  expect((await check({ ...checkin, userId: 'xia', attendees: 1 })).status).toBe(409)
  expect((await check({ ...checkin, confirmed: false })).status).toBe(400)
  expect((await check({ ...checkin, bookingVersion: 2 })).status).toBe(409)
  expect((await check({ ...checkin, attendees: 4 })).status).toBe(400)
  expect((await check({ ...checkin, attendees: 0 })).status).toBe(400)
  const initial = await (await request('lin', event)).json()
  expect(initial).toMatchObject({ checkedIn: null, registrations: 3, checkedAccounts: 0,
    bookings: [{ userId: 'an', seats: 3, attendees: 0 }] })
  expect(new URL(initial.link).search).toBe('?event=gallery')
  changes.length = 0
  const requests = await Promise.all([check(checkin), check(checkin, 'wu')])
  expect(requests.map(response => response.status)).toEqual([200, 200])
  expect(changes.sort()).toEqual(['an', 'lin', 'wu'])
  expect((await check({ ...checkin, attendees: 1 })).status).toBe(409)
  expect((await request('an', '/events/gallery/book', { version: 1, seats: 0 })).status).toBe(409)
  initialize(db)
  expect(db.prepare('SELECT eventId,userId,attendees FROM community_checkins').all()).toEqual([
    { eventId: 'gallery', userId: 'an', attendees: 2 },
  ])
  expect(await (await request('an', '/events/gallery')).json()).toMatchObject({ checkedIn: true, seats: 3, attendees: 2 })
  expect(await (await request('an')).json()).toMatchObject({ visits: [{ id: 'gallery' }] })
  expect(await (await request('an', '/events/tea')).json()).toMatchObject({ checkedIn: false })
  const forwarded = await (await request('xia', '/events/gallery?userId=an')).json()
  expect(forwarded).toMatchObject({ checkedIn: false, seats: 0, attendees: 0 })
  expect(forwarded).not.toHaveProperty('bookings')
  expect((await request('lin', event + '/report')).status).toBe(409)
  vi.setSystemTime(initial.start)
  expect(await report('lin', 'gallery')).toMatchObject({ checkedIn: 2, registrations: 3, checkedAccounts: 1, verifiedPeople: 2 })
  const totals = (checkedIn: number | null) => request('lin', event + '/attendance', { checkedIn, version: 2 })
  expect((await totals(null)).status).toBe(400)
  expect((await totals(1)).status).toBe(400)
  expect((await totals(3)).status).toBe(200)
  expect(await report('lin', 'gallery')).toMatchObject({ checkedIn: 3, checkedAccounts: 1, verifiedPeople: 2 })
})

test('通知写入失败回滚签到凭据和总数，重试与第二个账号分别计入一次', async () => {
  const { request, services } = env
  for (const id of ['an', 'xia']) await request(id, '/events/gallery/book', { version: 0, seats: 3 })
  vi.spyOn(services, 'notify').mockImplementationOnce(() => { throw new UserError('保存失败', 503) })
  const status = async () => (await request('lin', event)).json()
  expect((await request('lin', event + '/checkin', checkin)).status).toBe(503)
  expect(await status()).toMatchObject({ checkedIn: null, checkedAccounts: 0 })
  expect((await request('lin', event + '/checkin', checkin)).status).toBe(200)
  expect((await request('wu', event + '/checkin', { ...checkin, userId: 'xia', attendees: 1 })).status).toBe(200)
  expect(await status()).toMatchObject({ checkedIn: 3, checkedAccounts: 2, registrations: 6 })
})

test('旧库保留汇总、零和缺失，历史人数不产生投票资格，补记账号避免重复计数', async () => {
  const { db, request } = env
  db.exec(`DROP TABLE community_checkins;
    UPDATE community_bookings SET userId='an' WHERE eventId='archive-0';`)
  initialize(db)
  expect(await report()).toMatchObject({ registrations: 12, checkedIn: 9, checkedAccounts: 0, verifiedPeople: 0, polls: [], voters: null })
  expect(await report('lin', 'archive-3')).toMatchObject({ registrations: 0, checkedIn: 0 })
  expect(await report('lin', 'archive-4')).toMatchObject({ registrations: 6, checkedIn: null })
  expect(await (await request('an', '/events/archive-0')).json()).toMatchObject({ checkedIn: false })
  expect((await request('lin', '/admin/events/archive-0/checkin', checkin)).status).toBe(200)
  expect(await report()).toMatchObject({ checkedIn: 9, checkedAccounts: 1, verifiedPeople: 2 })
  expect((await request('lin', '/admin/events/archive-4/checkin', { ...checkin, userId: 'demo:guests' })).status).toBe(409)
  expect((await request('lin', '/admin/events/no-event/report')).status).toBe(404)
})

test('仅汇总本人可见的绑定活动最终投票，跨场去重，退出、重入和撤权后重新核验报告及计划', async () => {
  const { db, request, services } = env
  const store = new Store(services)
  const rooms = createRooms(store, () => {})
  const room = rooms.create('wu', { kind: 'group', memberIds: ['lin'] })
  const accept = () => rooms.decide(String(rooms.invitations('lin', false)[0].id), 'lin', 'accepted')
  db.exec(`DROP TABLE IF EXISTS community_votes;
    DROP TABLE IF EXISTS community_polls;
    CREATE TABLE community_polls(id TEXT PRIMARY KEY,eventId TEXT,question TEXT,options TEXT,closesAt INTEGER,
      closedAt INTEGER,roomId TEXT,messageSeq INTEGER);
    CREATE TABLE community_votes(pollId TEXT,userId TEXT,choice INTEGER,PRIMARY KEY(pollId,userId));`)
  const now = Date.now()
  function poll(id: string, closesAt = now, closedAt: number | null = null, eventId = 'archive-0') {
    const message = store.append(room, store.participant('wu'), { text: '投票' })
    db.prepare('INSERT INTO community_polls VALUES (?,?,?,?,?,?,?,?)')
      .run(id, eventId, id, JSON.stringify(['周六', '周日', '待定']), closesAt, closedAt, room, message.seq)
  }
  poll('入群之前')
  accept()
  poll('截止瞬间')
  poll('正在投票', now + 10)
  poll('提前结束', now + 100, now - 1)
  poll('其他活动', now, null, 'archive-1')
  db.exec(`INSERT INTO community_votes VALUES ('截止瞬间','private-ID',0),('截止瞬间','other-ID',1),
    ('提前结束','private-ID',1),('正在投票','hidden-ID',0);`)
  const result = await report()
  expect(result.voters).toBe(2)
  expect(result.polls).toEqual([
    { id: '提前结束', question: '提前结束', endedAt: now - 1, voters: 1,
      options: [{ label: '周六', votes: 0 }, { label: '周日', votes: 1 }, { label: '待定', votes: 0 }] },
    { id: '截止瞬间', question: '截止瞬间', endedAt: now, voters: 2,
      options: [{ label: '周六', votes: 1 }, { label: '周日', votes: 1 }, { label: '待定', votes: 0 }] },
  ])
  expect(JSON.stringify(result)).not.toMatch(/choice|userId|private-ID|other-ID|hidden-ID|roomId|messageSeq/)
  const follow = '/admin/events/archive-0/followup'
  const plan = { revision: result.revision, plan: '核实周日档期', confirmed: true }
  expect((await request('an', '/admin/events/archive-0/report')).status).toBe(403)
  expect((await request('an', follow, plan)).status).toBe(403)
  expect((await request('lin', follow, { ...plan, confirmed: false })).status).toBe(400)
  expect((await request('lin', follow, plan)).status).toBe(200)
  expect((await request('lin', follow, plan)).status).toBe(200)
  expect((await request('lin', follow, { ...plan, plan: '覆盖' })).status).toBe(409)
  expect((await report()).plan).toBe(plan.plan)
  expect((await report('wu')).plan).toBeNull()
  expect(env.sent.size).toBe(0)
  rooms.remove(room, 'lin', 'lin')
  expect(await report()).toMatchObject({ voters: null, polls: [], plan: null })
  expect((await request('lin', follow, plan)).status).toBe(409)
  rooms.invite(room, 'wu', { memberIds: ['lin'] })
  accept()
  expect((await report()).polls).toEqual([])
  poll('新投票', now + 10)
  vi.setSystemTime(now + 10)
  expect(await report()).toMatchObject({ voters: 0, polls: [{ question: '新投票', voters: 0 }] })
  rooms.closeGroup(room, 'wu')
  expect((await report()).polls).toEqual([])
  env.getUser('lin').role = 'user'
  expect((await request('lin', '/admin/events/archive-0/report')).status).toBe(403)
  expect((await request('lin', follow, plan)).status).toBe(403)
})
