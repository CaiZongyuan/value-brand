import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { requestPublic } from '../../files/network.ts'
import { fixture } from '../../messaging/tests/fixture.ts'
import { historySize, lifetime, minute, path, type Command, type Watch } from './contract.ts'
import { mountWatches } from './index.ts'

vi.mock('../../files/network.ts', async original => ({
  ...await original<typeof import('../../files/network.ts')>(), requestPublic: vi.fn(),
}))
const upstream = vi.mocked(requestPublic)
const now = Date.parse('2026-10-01T12:00:00Z')
const input = () => ({
  requestId: randomUUID(), authorize: 'private-main', url: 'https://rates.example.com/rooms/432?guests=2',
  field: 'room.total', currency: 'CNY', target: 380.99, intervalMinutes: 15,
  zone: 'Asia/Shanghai', deadline: Date.now() + lifetime, locale: 'zh-CN',
})
const quote = (total: number) => Response.json({ room: { total, currency: 'CNY' } })
const step = (ms = 10) => vi.advanceTimersByTimeAsync(ms)

function host(db?: DatabaseSync) {
  const f = fixture(db)
  f.db.exec(`CREATE TABLE IF NOT EXISTS auth_user(id TEXT PRIMARY KEY, role TEXT, name TEXT, email TEXT);
    CREATE TABLE IF NOT EXISTS auth_session(id TEXT PRIMARY KEY, userId TEXT, expiresAt TEXT)`)
  for (const { id, role, name, email } of f.users) {
    f.db.prepare('INSERT OR IGNORE INTO auth_user VALUES (?,?,?,?)').run(id, role, name, email)
    f.db.prepare("INSERT OR IGNORE INTO auth_session VALUES (?,?, '2028-01-01')").run(id, id)
  }
  f.app.use(path + '/*', async (c, next) => {
    c.set('authSession', { id: c.get('user').id, expiresAt: new Date('2028-01-01') })
    await next()
  })
  const worker = mountWatches(f.app, f.services)
  const route = path.slice(5)
  const create = (body: unknown = input(), status = 200, user = f.alice) => f.request<Watch>(user, route, body, status)
  const list = (user = f.alice) => f.request<Watch[]>(user, route)
  const change = (watch: Watch, action: Command['action'], status = 200, user = f.alice, requestId = randomUUID()) =>
    f.request<Watch>(user, route + '/' + watch.id, { requestId, action, version: watch.version }, status)
  function settings(proactive: boolean, quiet = false) {
    const notifications = { proactive, quiet, zone: 'UTC', from: '11:00', until: '13:00' }
    f.db.prepare("INSERT OR REPLACE INTO personal_entries VALUES ('alice','settings','alice',?)")
      .run(JSON.stringify({ profile: {}, notifications, version: 1 }))
  }
  function close() {
    worker.close()
    f.chat.close()
  }
  return { ...f, worker, create, list, change, close, settings }
}

let h: ReturnType<typeof host>
beforeEach(() => {
  vi.useFakeTimers({ now })
  upstream.mockReset().mockImplementation(async () => quote(420))
  h = host()
})
afterEach(() => {
  expect(h.calls).toHaveLength(0)
  h.close()
  h.db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

test('只接收授权的单项公开来源，过滤凭据、额外应用资料、错误计划和过期会话', async () => {
  vi.stubEnv('MODEL_API_KEY', 'sensitiveXYZ')
  for (const url of [
    'http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://user:pass@example.com',
    'https://example.com/?access_token=abc', 'https://example.com/token/secret', 'https://example.com/sensitiveXYZ',
    'https://example.com/?api%4Bey=secret', 'https://example.com/#token', 'https://example.com:8443/',
  ]) await h.create({ ...input(), url }, url.includes('sensitiveXYZ') || url.includes('127.0.0.1') ? 403 : 400)
  for (const change of [
    { authorize: undefined }, { authorize: true }, { roomId: 'other' }, { app: 'private' }, { target: 0 }, { target: 3.141 },
    { field: '__proto__.price' }, { field: 'room[0]' }, { currency: 'XYZ' }, { intervalMinutes: 1 }, { deadline: now },
    { deadline: now + lifetime + 1 }, { zone: 'not/a/zone' },
  ]) await h.create({ ...input(), ...change }, 400)
  await h.create({ ...input(), source: 'A'.repeat(5000) }, 413)
  h.db.exec('DELETE FROM auth_session')
  await h.create(input(), 401)
  expect(await h.list()).toEqual([])
  expect(upstream).not.toHaveBeenCalled()
})

test('同一请求只创建和检查一次，管理入口与实时变更仅属于原账号', async () => {
  const body = input()
  const [first, retry] = await Promise.all([h.create(body), h.create(body)])
  expect(first).toEqual(retry)
  await h.create({ ...body, target: 400 }, 409)
  for (const user of [h.admin, h.bob]) {
    expect(await h.list(user)).toEqual([])
    await h.change(first, 'cancel', 404, user)
  }
  expect(await h.list()).toEqual([first])
  expect(upstream).not.toHaveBeenCalled()
  h.worker.start()
  h.worker.start()
  await step()
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(upstream.mock.calls[0][0].href).toBe(body.url)
  expect(upstream.mock.calls[0]).toHaveLength(2)
  expect(await h.list()).toMatchObject([{ checks: 1, history: [{ at: now, price: 420 }] }])
  await h.change(first, 'check', 429)
  await step(minute)
  const request = randomUUID()
  const manual = () => h.change(first, 'check', 200, h.alice, request)
  const [checked, again] = await Promise.all([manual(), manual()])
  expect(again).toEqual(checked)
  await step()
  expect(upstream).toHaveBeenCalledTimes(2)
  await h.change(first, 'pause', 409)
  const paused = await h.change(checked, 'pause')
  await step(30 * minute)
  expect(upstream).toHaveBeenCalledTimes(2)
  const resumed = await h.change(paused, 'resume')
  await step()
  expect(upstream).toHaveBeenCalledTimes(3)
  const cancelled = await h.change(resumed, 'cancel')
  expect(await h.create(body)).toEqual(cancelled)
  expect(h.db.prepare("SELECT DISTINCT userId,key FROM changes WHERE kind='lightWatch'").all())
    .toEqual([{ userId: 'alice', key: first.id }])
  expect(await h.messages(h.chat.main(h.alice))).toEqual([])
})

test('关机错过的多次检查合并一次，首次到价原子投递到私人主对话，重复启动无重发', async () => {
  const watch = await h.create()
  h.worker.start()
  await step()
  h.close()
  await step(48 * 60 * minute)
  h = host(h.db)
  upstream.mockResolvedValueOnce(quote(watch.target))
  h.worker.start()
  await step()
  expect(await h.list()).toMatchObject([{ state: 'matched', hit: watch.target, checks: 2, next: null }])
  h.close()
  h = host(h.db)
  h.worker.start()
  await step(120 * minute)
  expect(upstream).toHaveBeenCalledTimes(2)
  expect(await h.messages(h.chat.main(h.alice))).toMatchObject([
    { sender: { id: 'agent:alice' }, text: expect.stringContaining('CNY 380.99') },
  ])
  expect(await h.messages(h.chat.main(h.bob), h.bob)).toEqual([])
})

test('免打扰结束才尝试通知，失败仅重试投递并复查主动权限', async () => {
  h.settings(true, true)
  upstream.mockResolvedValueOnce(quote(300))
  await h.create()
  const post = vi.spyOn(h.chat, 'post').mockImplementationOnce(() => { throw new Error('offline') })
  h.worker.start()
  await step()
  expect(await h.list()).toMatchObject([{ hit: 300, next: now + 60 * minute }])
  expect(post).not.toHaveBeenCalled()
  await step(60 * minute)
  expect(post).toHaveBeenCalledTimes(1)
  h.settings(false)
  await step(minute)
  const [paused] = await h.list()
  expect(paused).toMatchObject({ state: 'paused', reason: 'permission' })
  await h.change(paused, 'resume', 403)
  h.settings(true)
  await h.change(paused, 'resume')
  await step()
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(await h.messages(h.chat.main(h.alice))).toHaveLength(1)
})

test.each(['pause', 'cancel', 'expire', 'close', 'revoke'] as const)('在途结果遇到 %s 时失效', async action => {
  let complete!: (value: Response) => void
  upstream.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  const watch = await h.create({ ...input(), deadline: now + 2000 })
  h.worker.start()
  await step()
  const signal = upstream.mock.calls[0][1].signal
  if (action === 'revoke') h.db.exec("UPDATE chat_rooms SET kind='group'")
  else if (action === 'close') h.worker.close()
  else if (action === 'expire') await step(2000)
  else await h.change(watch, action)
  if (action !== 'revoke') expect(signal.aborted).toBe(true)
  complete(quote(100))
  await step()
  const [saved] = await h.list()
  expect(saved.history).toEqual([])
  if (action === 'revoke') expect(saved).toMatchObject({ state: 'paused', reason: 'permission' })
  if (action === 'expire') expect(saved.state).toBe('expired')
  expect(h.db.prepare('SELECT 1 FROM chat_messages').get()).toBeUndefined()
})

test('拒绝歧义报价和重定向，保存有界历史与脱敏失败原因', async () => {
  upstream.mockResolvedValueOnce(Response.json({ room: { total: 'from 50' } }))
    .mockResolvedValueOnce(Response.json({ room: { total: 100, currency: 'USD' } }))
    .mockResolvedValueOnce(new Response('{"room":{"total":480,"total":50}}', { headers: { 'content-type': 'application/json' } }))
    .mockResolvedValueOnce(Response.json({ room: { total: [100, 500] } }))
    .mockResolvedValueOnce(Response.json({ room: { total: 0 } }))
    .mockResolvedValueOnce(Response.redirect('https://other.example.com/'))
    .mockRejectedValueOnce(new Error('PRIVATE-KEY'))
    .mockResolvedValueOnce(Response.json({ room: { total: 100 }, text: 'x'.repeat(66000) }))
    .mockImplementationOnce(async (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  await h.create()
  h.worker.start()
  await step(8 * 15 * minute + 9000)
  const [watch] = await h.list()
  expect(watch.checks).toBe(9)
  expect(watch.history).toHaveLength(historySize)
  expect(watch.history.map(check => 'error' in check && check.error)).toEqual([
    'timeout', 'size', 'network', 'http', 'quote', 'quote', 'quote', 'quote',
  ])
  expect(JSON.stringify(watch)).not.toContain('PRIVATE-KEY')
  expect(upstream).toHaveBeenCalledTimes(9)
})

test('未指定字段只接受单一结构化报价，保留英文通知语言', async () => {
  const offer = { '@type': 'Offer', price: '379.50', priceCurrency: 'CNY' }
  upstream.mockResolvedValueOnce(Response.json({ price: 300 }))
    .mockResolvedValueOnce(Response.json({ '@type': 'Product', offers: [offer, offer] }))
    .mockResolvedValueOnce(Response.json({ '@type': 'Product', offers: offer }))
  await h.create({ ...input(), field: '', locale: 'en' })
  h.worker.start()
  await step(31 * minute)
  expect(await h.list()).toMatchObject([{ state: 'matched', checks: 3, hit: 379.5 }])
  expect((await h.messages(h.chat.main(h.alice)))[0].text).toContain('reached CNY 379.5')
})

test('账号配额与滚动限频持久化，共用最早唤醒，超额仍可读和撤销', async () => {
  h.worker.start()
  const idle = vi.getTimerCount()
  for (let i = 0; i < 8; i++) await h.create({ ...input(), target: i + 1 })
  expect(vi.getTimerCount()).toBe(idle + 1)
  await h.create(input(), 413)
  await step()
  expect(upstream).toHaveBeenCalledTimes(4)
  h.close()
  h = host(h.db)
  h.worker.start()
  await step()
  expect(upstream).toHaveBeenCalledTimes(4)
  await step(minute)
  expect(upstream).toHaveBeenCalledTimes(8)
  for (const watch of await h.list()) await h.change(watch, 'cancel')
  expect(vi.getTimerCount()).toBe(idle)
})

test('实例一分钟用量跨账号生效，受限时保留读、暂停与取消', async () => {
  const watch = await h.create()
  const usage = h.db.prepare('INSERT INTO light_watch_usage VALUES (?,?,?)')
  for (let i = 0; i < 30; i++) usage.run('other' + i, 'check', now)
  for (let i = 0; i < 119; i++) usage.run('other' + i, 'command', now)
  await h.create(input(), 429, h.bob)
  h.worker.start()
  await step()
  expect(upstream).not.toHaveBeenCalled()
  expect(await h.list()).toMatchObject([{ reason: 'limit', next: now + minute }])
  const paused = await h.change(watch, 'pause')
  await h.change(paused, 'resume', 429)
  await h.change(paused, 'cancel')
  await step(minute)
  await h.create(input(), 200, h.bob)
  await step()
  expect(upstream).toHaveBeenCalledTimes(1)
})

test('并发工作器依租约接管中断的检查，原工作器迟到的命中无效', async () => {
  let complete!: (value: Response) => void
  upstream.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  await h.create()
  h.worker.start()
  await step()
  const previous = h
  h = host(previous.db)
  try {
    h.worker.start()
    await step(minute - 11)
    expect(upstream).toHaveBeenCalledTimes(1)
    await step()
    expect(upstream).toHaveBeenCalledTimes(2)
    complete(quote(100))
    await step()
    expect(await h.list()).toMatchObject([{ checks: 1, history: [{ price: 420 }], hit: null }])
    expect(await h.messages(h.chat.main(h.alice))).toEqual([])
  } finally {
    previous.close()
  }
})

test('过期计划含暂停项在恢复后直接结束，历史回收后旧创建参数不能重新激活', async () => {
  const body = { ...input(), deadline: now + minute }
  await h.create(body)
  const second = await h.create({ ...body, requestId: randomUUID() })
  await h.change(second, 'pause')
  await step(2 * minute)
  h.worker.start()
  await step()
  expect((await h.list()).map(watch => watch.state)).toEqual(['expired', 'expired'])
  expect(upstream).not.toHaveBeenCalled()
  await step(8 * 1440 * minute)
  expect(await h.list()).toHaveLength(0)
  await h.create()
  await h.create(body, 400)
  expect(h.db.prepare('SELECT count(*) as total FROM light_watches').get()?.total).toBe(1)
})
