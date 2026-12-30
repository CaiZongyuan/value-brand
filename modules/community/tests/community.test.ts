import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Hono } from 'hono'
import { UserError, type AppEnv } from '../../../packages/contracts/server.ts'
import { createCommunity } from '../index.ts'
import { attachment, fixture } from './fixture.ts'
import type { RequestSummary, ServicesPage, UsageTrends, Workspace } from '../model.ts'

let env: ReturnType<typeof fixture>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-01T00:01+08:00'))
  env = fixture()
})
afterEach(() => {
  env.db.close()
  vi.useRealTimers()
})
const page = async (user = 'an'): Promise<ServicesPage> => (await env.request(user)).json()
const workspace = async (user = 'lin'): Promise<Workspace> => (await env.request(user, '/admin')).json()
const signal = new AbortController().signal
const handoff = { id: 'user-operation-01', confirmed: true, advisorId: 'lin', summary: '三人，需要无障碍通道，希望下午场', quotes: ['周六'], attachments: [attachment] }
const path = '/admin/requests/' + handoff.id

test('统计重新检查管理员、模块和时间范围，普通成员无法指定顾问越权', async () => {
  const endpoints = ['/admin/requests/summary', '/admin/usage/trends']
  for (const endpoint of endpoints) {
    expect((await env.request('an', endpoint + '?advisorId=lin')).status).toBe(403)
    expect((await env.request('lin', endpoint + '?days=365')).status).toBe(400)
    expect((await env.request('lin', endpoint)).status).toBe(200)
  }
  env.getUser('lin').role = 'user'
  for (const endpoint of endpoints) expect((await env.request('lin', endpoint)).status).toBe(403)
  env.module.close()
  for (const endpoint of endpoints) expect((await env.request('wu', endpoint)).status).toBe(404)
})

test('请求统计仅按本人已转交工单汇总，首响仅计首次发送成功，排除草稿和未确认回执', async () => {
  const summary = async (user = 'lin', days = 'all'): Promise<RequestSummary> =>
    (await env.request(user, '/admin/requests/summary?advisorId=lin&days=' + days)).json()
  const created = Date.now()
  await env.request('an', '/requests', handoff)
  vi.setSystemTime(created + 90_000)
  await env.request('lin', path + '/reply', { version: 1, text: '收到您的需求', confirmed: true })
  vi.setSystemTime(created + 600_000)
  await env.request('lin', path + '/reply', { version: 2, text: '已确认', confirmed: true })
  const second = 'second-operation-02'
  await env.request('an', '/requests', { ...handoff, id: second })
  env.db.prepare('UPDATE community_requests SET draft=? WHERE id=?').run('未发送的草稿', second)
  env.db.prepare('INSERT INTO community_replies VALUES (?,1,?,?,NULL)').run(second, '未确认的回执', Date.now())
  env.db.exec(`INSERT INTO community_requests (id, memberId, advisorId, share, createdAt) VALUES ('pending','an','lin','{}',1)`)
  const report = await summary()
  expect(report).toMatchObject({
    total: 2, counts: { 待接手: 1, 跟进中: 1, 已办结: 0 }, oldestPending: Date.now(), replied: 1, meanReplyMs: 90_000,
  })
  expect(JSON.stringify(report)).not.toMatch(/林顾问|安然|an-lin|user-operation|三人|周六|票根|收到您的需求|草稿|回执/)
  expect(await summary('wu')).toMatchObject({ total: 0, oldestPending: null, replied: 0, meanReplyMs: null })
  vi.setSystemTime(new Date('2027-01-08T00:00+08:00'))
  expect(await summary('lin', '7')).toMatchObject({ total: 0, meanReplyMs: null })
  expect(await summary('lin', '30')).toMatchObject({ total: 2, replied: 1 })
})

test('运行趋势按北京时间切分，去重并区分空区间、已知零、未上报和部分计量', async () => {
  const record = (time: string, runId: string, totalTokens: number | null) => {
    vi.setSystemTime(new Date(time + '+08:00'))
    env.module.recordUsage!({ runId, status: 'succeeded', model: 'test-v1', inputTokens: totalTokens, outputTokens: 0, totalTokens,
      cost: totalTokens === null ? null : totalTokens * 0.001 })
  }
  record('2026-12-25T23:59:59', 'outside', 99)
  record('2026-12-26T00:00:00', 'first-private-id', 0)
  record('2026-12-27T07:01:00', 'unknown', null)
  record('2027-01-01T00:00:00', 'last', 40)
  record('2027-01-01T00:01:00', 'last', 40)
  record('2027-01-01T00:02:00', 'missing', null)
  const report: UsageTrends = await (await env.request('lin', '/admin/usage/trends?days=7')).json()
  expect(report.periods).toHaveLength(7)
  expect(report.periods[0]).toMatchObject({ start: Date.parse('2026-12-26T00:00+08:00'), runs: 1, tokens: 0, metered: 1 })
  expect(report.periods[1]).toMatchObject({ runs: 1, tokens: null, metered: 0 })
  expect(report.periods[2]).toMatchObject({ runs: 0, tokens: null, metered: 0 })
  expect(report.periods.at(-1)).toMatchObject({ end: Date.now(), runs: 2, tokens: 40, metered: 1, priced: 1, cost: 0.04 })
  expect(report.periods[0]).toMatchObject({ priced: 1, cost: 0 })
  expect(report.periods[1]).toMatchObject({ priced: 0, cost: null })
  expect(report.models).toMatchObject([{ model: 'test-v1', succeeded: 4, metered: 2, totalTokens: 40, cost: null }])
  expect(JSON.stringify(report)).not.toContain('first-private-id')
  const month: UsageTrends = await (await env.request('lin', '/admin/usage/trends?days=30')).json()
  expect(month.periods).toHaveLength(6)
  expect(month.periods.map(period => period.runs)).toEqual([0, 0, 0, 0, 3, 2])
})

test('活动可约三人，同版本重试、并发修改、取消和重启均保留正确余量', async () => {
  const book = (seats: number, version: number) => env.request('an', '/events/gallery/book', { seats, version })
  expect(new Date((await page()).events[0].start).toISOString()).toBe('2027-01-02T07:30:00.000Z')
  expect((await book(3, 0)).status).toBe(200)
  expect((await book(3, 0)).status).toBe(200)
  expect((await book(2, 0)).status).toBe(409)
  expect((await page('xia')).events[0]).toMatchObject({ remaining: 9, seats: 0 })
  createCommunity(new Hono<AppEnv>(), env.services)
  expect((await page()).events[0]).toMatchObject({ seats: 3, remaining: 9, version: 1 })
  expect((await book(0, 1)).status).toBe(200)
  expect((await page()).events[0]).toMatchObject({ seats: 0, remaining: 12, version: 2 })
  expect((await book(3, 0)).status).toBe(409)
  expect((await book(5, 2)).status).toBe(400)
  vi.setSystemTime(new Date('2027-01-02T15:30+08:00'))
  expect((await book(3, 2)).status).toBe(409)
})

test('新活动满席、月界线及签到校验，已知零签到可排名', async () => {
  const id = crypto.randomUUID()
  const event = { id, title: '夜游', category: '展览', location: '上海', description: '夜场', capacity: 3, start: '2027-01-01T00:05' }
  expect((await env.request('an', '/admin/events', event)).status).toBe(403)
  expect((await env.request('lin', '/admin/events', event)).status).toBe(200)
  const book = '/events/' + id + '/book'
  await env.request('an', book, { seats: 3, version: 0 })
  expect((await env.request('xia', book, { seats: 1, version: 0 })).status).toBe(409)
  vi.setSystemTime(new Date('2027-01-01T00:06+08:00'))
  const checkIn = '/admin/events/' + id + '/attendance'
  expect((await env.request('lin', checkIn, { checkedIn: 4, version: 1 })).status).toBe(400)
  expect((await env.request('lin', checkIn, { checkedIn: 0, version: 1 })).status).toBe(200)
  expect((await env.request('lin', checkIn, { checkedIn: 2, version: 1 })).status).toBe(409)
  const { report } = await (await env.request('lin', '/admin?month=2027-01')).json() as Workspace
  expect(report).toMatchObject({ registrations: 3, knownCheckIns: 0, lowest: ['展览'], missingEvents: 0 })
  expect(report.categories[0]).toMatchObject({ rate: 0, quality: '完整' })
})

test('仅运营私聊按登记总和统计，排除零报名及缺签到，旧工具调用重新核权', async () => {
  expect((await env.request('an', '/admin')).status).toBe(403)
  for (const ctx of [env.context('lin', 'group'), env.context('lin', 'group', 'agent:ops'),
    env.context('an', 'ops'), env.context('lin', 'private'), env.context('lin', 'ops', 'agent:lin')]) {
    expect(ctx.tools.some(tool => tool.name === 'community_attendance')).toBe(false)
  }
  const tool = env.context('lin', 'ops').tools.find(item => item.name === 'community_attendance')!
  const report = (await workspace()).report
  expect(JSON.parse(await tool.execute({}, signal))).toEqual(report)
  expect(report).toMatchObject({ month: '2026-12', period: '2026-12-01 至 2026-12-31', timeZone: 'Asia/Shanghai',
    registrations: 36, knownCheckIns: 22, eventCount: 5, missingEvents: 1, lowest: ['沙龙'] })
  expect(report.source).toContain('现场签到表')
  expect(report.categories).toMatchObject([
    { category: '展览', events: 2, registrations: 20, checkedIn: 16, rate: 0.8 },
    { category: '沙龙', rate: 0.6 }, { quality: '不适用', rate: null }, { quality: '数据不完整', checkedIn: null, rate: null },
  ])
  await expect(tool.execute({ month: '2026-13' }, signal)).rejects.toMatchObject({ status: 400 })
  await expect(tool.execute({ sql: 'SELECT 1' }, signal)).rejects.toMatchObject({ status: 400 })
  env.getUser('lin').role = 'user'
  await expect(tool.execute({}, signal)).rejects.toMatchObject({ status: 403 })
})

test('知识与活动助手每次调用按当前身份过滤，群内看不到私人席位、分组和手册', async () => {
  const entry = { title: '私人图录', id: 'guide-test', body: '阅览室密码词', kind: 'guide', audience: 'group', groupName: '藏家', version: 0 }
  expect((await env.request('lin', '/admin/entries', entry)).status).toBe(200)
  const tools = env.context('an', 'private').tools
  const query = tools.find(item => item.name === 'community_knowledge')!
  expect(await query.execute({}, signal)).not.toContain(entry.title)
  const group = env.context('an', 'group', 'agent:events')
  expect(group.tools.map(item => item.name)).toEqual(['community_events', 'community_knowledge'])
  const assign = (groupName: string, version: number) => env.request('lin', '/admin/members/an', { groupName, advisorId: 'lin', version })
  await assign('藏家', 0)
  expect(await query.execute({}, signal)).toContain(entry.title)
  expect(await query.execute({}, signal)).not.toContain('接待手册')
  expect(await group.tools[1].execute({}, signal)).not.toMatch(/接待手册|私人图录/)
  await env.request('an', '/events/gallery/book', { seats: 2, version: 0 })
  expect(await group.tools[0].execute({}, signal)).not.toContain('mySeats')
  expect(await group.tools[0].execute({}, signal)).toContain('周六')
  await assign('访客', 1)
  expect(await query.execute({}, signal)).not.toContain(entry.title)
  env.services.chat.valid = () => false
  await expect(group.tools[1].execute({}, signal)).rejects.toMatchObject({ status: 403 })
})

test('只分享手动确认的摘要、引文和附件，收件人与内容绑定，未指定的管理员无权查看', async () => {
  const submit = (body: unknown) => env.request('an', '/requests', body)
  expect((await submit({ ...handoff, confirmed: false })).status).toBe(400)
  expect((await submit({ ...handoff, advisorId: 'wu' })).status).toBe(409)
  expect((await submit({ ...handoff, attachments: [{ ...attachment, id: 'foreign' }] })).status).toBe(403)
  expect((await submit({ ...handoff, attachments: [{ ...attachment, name: '另一个文件' }] })).status).toBe(409)
  expect(env.sent.size).toBe(0)
  expect((await submit(handoff)).status).toBe(200)
  expect((await submit(handoff)).status).toBe(200)
  expect((await submit({ ...handoff, summary: '追加信息' })).status).toBe(409)
  expect(env.sent.size).toBe(1)
  const { summary, quotes, attachments } = handoff
  expect((await workspace()).tickets[0]).toMatchObject({ summary, quotes, attachments, advisor: { id: 'lin' } })
  expect((await workspace('wu')).tickets).toEqual([])
  expect((await page('xia')).tickets).toEqual([])
  expect((await env.request('wu', path + '/status', { status: '跟进中', version: 1 })).status).toBe(404)
  await env.request('lin', '/admin/members/an', { advisorId: 'wu', groupName: '会员', version: 0 })
  expect((await submit({ ...handoff, id: 'user-operation-02' })).status).toBe(409)
  expect((await workspace('wu')).tickets).toEqual([])
})

test('运营助手只能写草稿，会员不可见；顾问核改、确认后仅投递一次', async () => {
  await env.request('an', '/requests', handoff)
  const tool = env.context('lin', 'ops').tools.find(item => item.name === 'community_draft')!
  await tool.execute({ id: handoff.id, version: 1, draft: '内部草稿' }, signal)
  expect((await workspace()).tickets[0].draft).toBe('内部草稿')
  expect(JSON.stringify(await page())).not.toContain('内部草稿')
  const send = (confirmed: boolean, version: number) => env.request('lin', path + '/reply', { text: '已安排三席', version, confirmed })
  expect((await send(false, 2)).status).toBe(400)
  expect((await send(true, 1)).status).toBe(409)
  expect(env.sent.size).toBe(1)
  expect((await send(true, 2)).status).toBe(200)
  expect((await send(true, 2)).status).toBe(200)
  expect(env.sent.size).toBe(2)
  expect([...env.sent.values()][1]).toMatchObject({ roomId: 'an-lin', from: 'lin', draft: { text: '已安排三席' } })
  expect((await page()).tickets[0].status).toBe('跟进中')
  await env.request('lin', path + '/status', { status: '已办结', version: 3 })
  await expect(tool.execute({ id: handoff.id, version: 4, draft: '迟到的回复' }, signal)).rejects.toMatchObject({ status: 409 })
})

test('空白实例不建业务表，不注册入口或工具', async () => {
  const blank = fixture(false)
  expect((await blank.request('an')).status).toBe(404)
  expect(blank.context('an', 'private').tools).toHaveLength(0)
  expect(blank.db.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'community_%'").get()).toBeUndefined()
  blank.db.close()
})

test('停用时撤销原有工具和 HTTP 入口，保留预约数据', async () => {
  const tool = env.context('lin', 'ops').tools.find(item => item.name === 'community_attendance')!
  await env.request('an', '/events/gallery/book', { version: 0, seats: 1 })
  env.module.close()
  expect((await env.request('lin', '/admin')).status).toBe(404)
  await expect(tool.execute({}, signal)).rejects.toMatchObject({ status: 403 })
  expect(env.context('an', 'private').tools).toEqual([])
  expect(env.db.prepare('SELECT seats FROM community_bookings WHERE userId=?').get('an')?.seats).toBe(1)
})

test('消息已提交但通知中断，转交和核稿重试沿用原消息键，会员看不到待核对回复', async () => {
  const fail = () => { throw new UserError('通知中断', 503) }
  const notify = vi.spyOn(env.services, 'notify')
  const send = vi.spyOn(env.services.chat, 'send')
  notify.mockImplementationOnce(fail)
  expect((await env.request('an', '/requests', handoff)).status).toBe(503)
  expect((await env.request('an', '/requests', handoff)).status).toBe(200)
  expect(send.mock.calls[0][2]).toEqual(send.mock.calls[1][2])
  const reply = { version: 1, text: '已协调三席', confirmed: true }
  notify.mockImplementationOnce(fail)
  expect((await env.request('lin', path + '/reply', reply)).status).toBe(503)
  expect((await workspace()).tickets[0].pendingReply).toBe(reply.text)
  expect((await page()).tickets[0].pendingReply).toBeUndefined()
  expect((await env.request('lin', path + '/reply', { ...reply, text: '替换回复' })).status).toBe(409)
  expect((await env.request('lin', path + '/reply', reply)).status).toBe(200)
  expect(send.mock.calls[2][2]).toEqual(send.mock.calls[3][2])
  expect((await workspace()).tickets[0].pendingReply).toBeUndefined()
  expect(env.sent.size).toBe(2)
})
