import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { jsonPost, type Api } from '../../contracts/index.ts'
import { createWatchClient, desktopSource } from '../../device-client/watch.ts'
import { createRegistry } from '../../devices/registry.ts'
import { requestPublic } from '../../files/network.ts'
import { fixture } from '../../messaging/tests/fixture.ts'
import {
  capability, devicePath, historySize, lifetime, minute, path,
  type Command, type Lease, type Selection, type Watch, type WatchDevice,
} from './contract.ts'
import { mountWatches } from './index.ts'
import { checkQuote } from './quote.ts'

vi.mock('../../files/network.ts', async original => ({
  ...await original<typeof import('../../files/network.ts')>(), requestPublic: vi.fn(),
}))
const now = Date.parse('2026-10-01T12:00:00Z')
const url = 'https://rates.example.com/rooms/432?guests=2'
const send = fetch
const upstream = vi.fn<typeof fetch>()
const quote = (total: number) => Response.json({ room: { total, currency: 'CNY' } })
const step = (ms = 10) => vi.advanceTimersByTimeAsync(ms)
const route = path.slice(5)
let device: Selection
const input = () => ({
  requestId: randomUUID(), authorize: 'private-main', device, url,
  field: 'room.total', currency: 'CNY', target: 380.99, intervalMinutes: 15,
  zone: 'Asia/Shanghai', deadline: Date.now() + lifetime, locale: 'zh-CN' as const,
})

function host(db?: DatabaseSync) {
  const f = fixture(db)
  f.db.exec(`CREATE TABLE IF NOT EXISTS auth_user(id TEXT PRIMARY KEY, role TEXT, name TEXT, email TEXT);
    CREATE TABLE IF NOT EXISTS auth_session(id TEXT PRIMARY KEY, userId TEXT, expiresAt TEXT);
    INSERT OR IGNORE INTO auth_session VALUES ('pc','alice','2028-01-01')`)
  for (const { id, role, name, email } of f.users) {
    f.db.prepare('INSERT OR IGNORE INTO auth_user VALUES (?,?,?,?)').run(id, role, name, email)
    f.db.prepare("INSERT OR IGNORE INTO auth_session VALUES (?,?, '2028-01-01')").run(id, id)
  }
  f.app.use(path + '/*', async (c, next) => {
    const id = c.req.header('x-session') ?? c.get('user').id
    c.set('authSession', { id, expiresAt: new Date('2028-01-01') })
    await next()
  })
  const registry = createRegistry(f.db)
  const register = (localOnly = false) => registry.register('alice', 'pc', { name: '书房电脑', platform: 'desktop', tools: [], localOnly })
  const computer = register()
  const worker = mountWatches(f.app, f.services)
  const create = (body: unknown = input(), status = 200, user = f.alice) => f.request<Watch>(user, route, body, status)
  const list = (user = f.alice) => f.request<Watch[]>(user, route)
  const change = (watch: Watch, action: Command['action'], status = 200, user = f.alice, requestId = randomUUID()) =>
    f.request<Watch>(user, route + '/' + watch.id, {
      requestId, action, version: watch.version, device: action === 'bind' ? device : undefined,
    }, status)
  const devices = () => f.request<{ devices: WatchDevice[] }>(f.alice, route + '/device')
  const api: Api = async <T>(route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.set('x-session', 'pc')
    const response = await f.app.request(route, { ...init, headers })
    if (!response.ok) throw Object.assign(new Error(await response.text()), { status: response.status })
    return await response.json() as T
  }
  const pc = <T>(action: string, value: unknown) => api<T>(devicePath + '/' + action, jsonPost(value))
  const client = { deviceId: computer.id, capability }
  const claim = async () => (await pc<{ job: Lease | null }>('claim', client)).job
  const runner = createWatchClient(api, 'server:alice')
  const poll = async () => {
    registry.heartbeat(computer.id)
    await runner.poll(computer.id)
  }
  function settings(proactive: boolean, quiet = false) {
    const notifications = { proactive, quiet, zone: 'UTC', from: '11:00', until: '13:00' }
    f.db.prepare("INSERT OR REPLACE INTO personal_entries VALUES ('alice','settings','alice',?)")
      .run(JSON.stringify({ profile: {}, notifications, version: 1 }))
  }
  function close() {
    runner.pause()
    worker.close()
    f.chat.close()
  }
  return { ...f, worker, create, list, change, close, settings, registry, register, devices, api, pc, client, claim, poll, runner }
}

let h: ReturnType<typeof host>
async function advertise() {
  expect(await h.claim()).toBeNull()
  const [desktop] = (await h.devices()).devices
  device = { deviceId: desktop.id, grant: desktop.grant }
}

beforeEach(async () => {
  vi.useFakeTimers({ now })
  const cache = new Map<string, string>()
  vi.stubGlobal('document', { hidden: false })
  vi.stubGlobal('localStorage', {
    setItem: (key: string, value: string) => cache.set(key, value),
    getItem: (key: string) => cache.get(key) ?? null,
    removeItem: (key: string) => cache.delete(key),
  })
  vi.stubGlobal('fetch', upstream.mockReset().mockImplementation(async () => quote(420)))
  h = host()
  await advertise()
})
afterEach(() => {
  expect(requestPublic).not.toHaveBeenCalled()
  expect(h.calls).toHaveLength(0)
  h.close()
  h.db.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

test('只接收授权的公开来源，拒绝私网、凭据、额外应用资料、错误计划和过期会话', async () => {
  vi.stubEnv('MODEL_API_KEY', 'sensitiveXYZ')
  for (const invalid of [
    'http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://user:pass@example.com',
    'https://example.com/?access_token=abc', 'https://example.com/token/secret', 'https://example.com/sensitiveXYZ',
    'https://example.com/?api%4Bey=secret', 'https://example.com/#token', 'https://example.com:8443/',
    'https://0x7f000001', 'https://[::1]/', 'https://host.lan', 'https://127.0.0.1.nip.io', 'https://host.local.',
  ]) {
    await h.create({ ...input(), url: invalid }, invalid.includes('sensitiveXYZ') ? 403 : 400)
    if (!invalid.includes('sensitiveXYZ')) {
      const blocked = await checkQuote({ url: invalid, field: 'price', currency: 'USD' }, new AbortController().signal)
      expect(blocked).toEqual({ error: 'blocked' })
    }
  }
  for (const change of [
    { authorize: undefined }, { authorize: true }, { device: undefined }, { roomId: 'other' }, { app: 'private' },
    { target: 0 }, { target: 3.141 }, { field: '__proto__.price' }, { field: 'room[0]' }, { currency: 'XYZ' },
    { intervalMinutes: 1 }, { deadline: now }, { deadline: now + lifetime + 1 }, { zone: 'not/a/zone' },
  ]) await h.create({ ...input(), ...change }, 400)
  await h.create({ ...input(), source: 'A'.repeat(5000) }, 413)
  h.db.exec('DELETE FROM auth_session')
  await h.create(input(), 401)
  await h.request(h.alice, route, undefined, 401)
  expect(upstream).not.toHaveBeenCalled()
})

test('同一请求只创建和检查一次，管理入口与变更仅属于原账号，暂停、恢复和取消阻断旧版本', async () => {
  const body = input()
  const [first, retry] = await Promise.all([h.create(body), h.create(body)])
  expect(first).toEqual(retry)
  await h.create({ ...body, target: 400 }, 409)
  await h.create({ ...body, device: { ...device, grant: randomUUID() } }, 409)
  for (const user of [h.admin, h.bob]) {
    expect(await h.list(user)).toEqual([])
    await h.change(first, 'cancel', 404, user)
    await h.create(input(), 403, user)
  }
  expect(await h.list()).toEqual([first])
  h.worker.start()
  h.worker.start()
  await step()
  expect(upstream).not.toHaveBeenCalled()
  expect(await h.list()).toMatchObject([{ progress: 'waiting', checks: 0 }])
  const started = Date.now()
  await Promise.all([h.poll(), h.poll()])
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(upstream).toHaveBeenCalledWith(url, expect.objectContaining({
    method: 'GET', credentials: 'omit', mode: 'cors', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
  }))
  expect(await h.list()).toMatchObject([{ checks: 1, history: [{ at: started, price: 420, device: '书房电脑' }] }])
  await h.change(first, 'check', 429)
  await step(minute)
  const request = randomUUID()
  const manual = () => h.change(first, 'check', 200, h.alice, request)
  const [checked, again] = await Promise.all([manual(), manual()])
  expect(again).toEqual(checked)
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(2)
  await h.change(first, 'pause', 409)
  const paused = await h.change(checked, 'pause')
  await step(30 * minute)
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(2)
  const resumed = await h.change(paused, 'resume')
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(3)
  const cancelled = await h.change(resumed, 'cancel')
  expect(await h.create(body)).toEqual(cancelled)
  expect(h.db.prepare("SELECT DISTINCT userId,key FROM changes WHERE kind='lightWatch'").all())
    .toEqual([{ userId: 'alice', key: first.id }])
  expect(await h.messages(h.chat.main(h.alice))).toEqual([])
})

test('手机离线后电脑直连测试站点，只传公开参数；实例外部请求和模型调用均为零', async () => {
  const requests: { path?: string; auth?: string; cookie?: string; referer?: string }[] = []
  await using local = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, referer: req.headers.referer })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ room: { total: 320 }, secret: 'only-on-device' }))
  })
  local.listen(0, '127.0.0.1')
  await once(local, 'listening')
  const address = local.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback port')
  const deviceFetch = vi.fn(async (input: { method: string; url: string }, signal: AbortSignal) => {
    const target = new URL(input.url)
    const response = await send('http://127.0.0.1:' + address.port + target.pathname + target.search, { signal })
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() }
  })
  const desktop = createWatchClient(h.api, 'server:alice', desktopSource(async () => ({ deviceFetch })))
  await h.create()
  h.db.exec("DELETE FROM auth_session WHERE id='alice'")
  h.worker.start()
  await step()
  expect(requests).toHaveLength(0)
  await desktop.poll(device.deviceId)
  await step()
  expect(deviceFetch).toHaveBeenCalledWith({ method: 'GET', url }, expect.any(AbortSignal))
  expect(requests).toEqual([{ path: '/rooms/432?guests=2', auth: undefined, cookie: undefined, referer: undefined }])
  expect(upstream).not.toHaveBeenCalled()
  expect((await h.api<Watch[]>(path))[0]).toMatchObject({ state: 'matched', checks: 1, hit: 320 })
  expect(JSON.stringify(h.db.prepare('SELECT data FROM light_watches').all())).not.toContain('only-on-device')
  expect(await h.messages(h.chat.main(h.alice))).toHaveLength(1)
})

test('错过多个周期只补查一次，重启和丢回执先向原设备对账，首个到价只提醒一次', async () => {
  const watch = await h.create()
  h.worker.start()
  await h.poll()
  h.registry.heartbeat(device.deviceId, 'offline')
  await step(48 * 60 * minute)
  expect(await h.list()).toMatchObject([{ progress: 'waiting', checks: 1, history: [{ at: now }] }])
  expect(upstream).toHaveBeenCalledTimes(1)
  h.close()
  h = host(h.db)
  h.worker.start()
  upstream.mockResolvedValueOnce(quote(watch.target))
  const attempts: unknown[] = []
  const api: Api = async <T>(route: string, init?: RequestInit) => {
    const data = await h.api<T>(route, init)
    if (route.endsWith('/result')) {
      attempts.push(JSON.parse(String(init?.body)))
      if (attempts.length === 1) throw new Error('lost acknowledgement')
    }
    return data
  }
  await createWatchClient(api, 'server:alice').poll(device.deviceId)
  await step()
  expect(await h.list()).toMatchObject([{ state: 'matched', hit: watch.target, checks: 2, next: null }])
  h.close()
  h = host(h.db)
  h.worker.start()
  await createWatchClient(api, 'server:alice').poll(device.deviceId)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  await step(120 * minute)
  expect(upstream).toHaveBeenCalledTimes(2)
  expect(await h.messages(h.chat.main(h.alice))).toMatchObject([
    { sender: { id: 'agent:alice' }, text: expect.stringContaining('CNY 380.99') },
  ])
  expect(await h.messages(h.chat.main(h.bob), h.bob)).toEqual([])
})

test('回填未到达实例时在原设备缓存，重新上线只重交该结果', async () => {
  await h.create()
  const offline: Api = async <T>(path: string, init?: RequestInit) => {
    if (path.endsWith('/result')) throw new Error('offline')
    return h.api<T>(path, init)
  }
  await createWatchClient(offline, 'server:alice').poll(device.deviceId)
  expect(await h.list()).toMatchObject([{ checks: 0, progress: 'checking' }])
  await step(12_000)
  const other = createWatchClient(h.api, 'server:bob')
  await other.poll(device.deviceId)
  expect(await h.list()).toMatchObject([{ checks: 0 }])
  await h.poll()
  expect(await h.list()).toMatchObject([{ checks: 1, history: [{ price: 420, at: now }] }])
  expect(upstream).toHaveBeenCalledTimes(1)
})

test('免打扰结束才尝试通知，失败仅重试投递并复查主动权限', async () => {
  h.settings(true, true)
  upstream.mockResolvedValueOnce(quote(300))
  await h.create()
  const post = vi.spyOn(h.chat, 'post').mockImplementationOnce(() => { throw new Error('offline') })
  h.worker.start()
  await h.poll()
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

test('账号配额与滚动限频持久化，共用最早唤醒，超额仍可读和撤销', async () => {
  h.worker.start()
  const idle = vi.getTimerCount()
  for (let i = 0; i < 8; i++) await h.create({ ...input(), target: i + 1 })
  expect(vi.getTimerCount()).toBe(idle + 1)
  await h.create(input(), 413)
  await step()
  for (let i = 0; i < 5; i++) await h.poll()
  expect(upstream).toHaveBeenCalledTimes(4)
  h.close()
  h = host(h.db)
  h.worker.start()
  await h.poll()
  await step()
  expect(upstream).toHaveBeenCalledTimes(4)
  await step(minute)
  for (let i = 0; i < 4; i++) await h.poll()
  expect(upstream).toHaveBeenCalledTimes(8)
  for (const watch of await h.list()) await h.change(watch, 'cancel')
  expect(vi.getTimerCount()).toBe(idle)
})

test('实例一分钟用量跨账号生效，受限时保留读、暂停与取消', async () => {
  const watch = await h.create()
  const usage = h.db.prepare('INSERT INTO light_watch_usage VALUES (?,?,?)')
  for (let i = 0; i < 30; i++) usage.run('other' + i, 'check', now)
  for (let i = 0; i < 119; i++) usage.run('other' + i, 'command', now)
  await h.create(input(), 429)
  h.worker.start()
  await step()
  await h.poll()
  expect(upstream).not.toHaveBeenCalled()
  expect(await h.list()).toMatchObject([{ reason: 'limit', next: now + minute }])
  const paused = await h.change(watch, 'pause')
  await h.change(paused, 'resume', 429)
  await h.change(paused, 'cancel')
  await step(minute)
  await h.create(input(), 200)
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(1)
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

test('只向声明能力、同账号且允许委派的设备授权，登录和用途独立核验', async () => {
  const registered = h.registry.register('alice', 'alice', { name: '手机', platform: 'android', tools: [], localOnly: true })
  expect((await h.devices()).devices.map(item => item.name)).toEqual(['书房电脑'])
  await h.request(h.alice, route + '/device/claim', { deviceId: registered.id }, 400)
  await h.request(h.alice, route + '/device/claim', h.client, 403)
  await h.request(h.bob, route + '/device/claim', h.client, 403)
  const phone = { deviceId: registered.id, capability }
  await h.request(h.alice, route + '/device/claim', phone)
  const local = (await h.devices()).devices.find(item => item.local)!
  expect(local.id).toBe(registered.id)
  await expect(h.api(path, jsonPost({ ...input(), device: { deviceId: local.id, grant: local.grant } })))
    .rejects.toMatchObject({ status: 403 })
  const localWatch = await h.create({ ...input(), device: { deviceId: local.id, grant: local.grant } })
  await expect(h.api(path + '/' + localWatch.id, jsonPost({ action: 'check', version: 1, requestId: randomUUID() })))
    .rejects.toMatchObject({ status: 403 })
  expect(await h.claim()).toBeNull()
  await h.change(localWatch, 'cancel')
  await h.create()
  expect(await h.request(h.alice, route + '/device/claim', phone)).toEqual({ job: null })
  const job = await h.claim()
  await h.request(h.alice, route + '/device/begin', job, 403)
  await h.request(h.alice, route + '/device/result', { ...job, result: { price: 10 } }, 403)
  h.register(true)
  expect((await h.devices()).devices).toEqual([local])
  await expect(h.pc('begin', job)).rejects.toMatchObject({ status: 403 })
  h.register(false)
  expect(await h.claim()).toBeNull()
  await h.create(input(), 403)
  expect((await h.list())[0]).toMatchObject({ state: 'paused', reason: 'device' })
  expect(upstream).not.toHaveBeenCalled()
})

test.each(['pause', 'cancel', 'expire', 'revoke', 'disable', 'logout', 'permission', 'restrict'] as const)(
  '在途查价遇到 %s 时拒绝迟到结果', async action => {
    const watch = await h.create({ ...input(), deadline: now + 2000 })
    h.worker.start()
    const job = await h.claim()
    expect(await h.pc('begin', job)).toMatchObject({ source: { url }, remainingMs: 2000 })
    if (action === 'expire') await step(2000)
    else if (action === 'permission') h.settings(false)
    else if (action === 'disable') await h.pc('disable', h.client)
    else if (action === 'logout') h.db.exec("DELETE FROM auth_session WHERE id='pc'")
    else if (action === 'restrict') h.register(true)
    else await h.change(watch, action)
    await expect(h.pc('result', { ...job, result: { price: 10 } })).rejects.toMatchObject({
      status: action === 'logout' ? 401 : ['expire', 'pause', 'cancel'].includes(action) ? 409 : 403,
    })
    const [saved] = await h.list()
    expect(saved.history).toEqual([])
    if (action === 'expire') expect(saved.state).toBe('expired')
    if (action === 'permission') expect(saved.reason).toBe('permission')
    if (['disable', 'logout', 'revoke', 'restrict'].includes(action)) expect(saved.reason).toBe('device')
    expect(await h.messages(h.chat.main(h.alice))).toHaveLength(0)
  },
)

test('仅一份领取，失联重启到期后接管同一执行，拒绝乱序、变造和冲突回执', async () => {
  await h.create()
  h.worker.start()
  const jobs = await Promise.all([h.claim(), h.claim()])
  expect(jobs.filter(Boolean)).toHaveLength(1)
  const old = jobs.find(Boolean)!
  const late = { ...old, result: { price: 100 } }
  await expect(h.pc('result', late)).rejects.toMatchObject({ status: 409 })
  await expect(h.pc('begin', { ...old, version: old.version + 1 })).rejects.toMatchObject({ status: 409 })
  expect(await h.pc('begin', old)).toEqual({ source: { url, field: 'room.total', currency: 'CNY' }, remainingMs: minute })
  await expect(h.pc('begin', old)).rejects.toMatchObject({ status: 409 })
  h.close()
  h = host(h.db)
  h.worker.start()
  await step(minute - 1)
  h.registry.heartbeat(device.deviceId)
  expect(await h.claim()).toBeNull()
  await step(1)
  await expect(h.pc('result', late)).rejects.toMatchObject({ status: 409 })
  const current = (await h.claim())!
  expect(current.runId).toEqual(old.runId)
  expect(current.token).not.toBe(old.token)
  await h.pc('begin', current)
  for (const result of [{ price: -1 }, { price: 1.123 }, { price: 1, app: 'private' }, { error: 'PRIVATE-KEY' }]) {
    await expect(h.pc('result', { ...current, result })).rejects.toMatchObject({ status: 400 })
  }
  const accepted = { ...current, result: { price: 420 } }
  await h.pc('result', accepted)
  await h.pc('result', accepted)
  await expect(h.pc('result', { ...current, result: { price: 100 } })).rejects.toMatchObject({ status: 409 })
  await expect(h.pc('result', late)).rejects.toMatchObject({ status: 409 })
  expect(await h.list()).toMatchObject([{ checks: 1, history: [{ price: 420 }], hit: null }])
  expect(await h.messages(h.chat.main(h.alice))).toEqual([])
})

test('主机挂起即中断取价，恢复先等租约失效', async () => {
  await h.create()
  let started!: (value: AbortSignal) => void
  const ready = new Promise<AbortSignal>(resolve => { started = resolve })
  upstream.mockImplementationOnce((_url, init) => new Promise((_, reject) => {
    started(init!.signal!)
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
  }))
  const active = h.poll()
  const signal = await ready
  h.runner.pause()
  expect(signal.aborted).toBe(true)
  await active
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(await h.list()).toMatchObject([{ checks: 0 }])
  await step(minute)
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(2)
  expect(await h.list()).toMatchObject([{ checks: 1 }])
})

test('关闭本机执行后重开不继承授权，重新绑定后仍拒绝旧回执', async () => {
  const watch = await h.create()
  const job = (await h.claim())!
  await h.pc('begin', job)
  const receipt = { ...job, result: { price: 420 } }
  await h.pc('result', receipt)
  h.runner.disable(device.deviceId)
  await step()
  const [paused] = await h.list()
  expect(paused).toMatchObject({ state: 'paused', reason: 'device', checks: 1 })
  const oldGrant = device.grant
  await advertise()
  expect(device.grant).not.toBe(oldGrant)
  await h.change(paused, 'bind')
  await expect(h.pc('result', receipt)).rejects.toMatchObject({ status: 409 })
  expect(await h.list()).toMatchObject([{ id: watch.id, state: 'active', checks: 1 }])
})

test('升级旧表先核对主对话回执，保留计划、期限、检查历史和投递，待选设备的计划可恢复或取消', async () => {
  const roomId = h.chat.main(h.alice)
  const { requestId, device: oldDevice, authorize, ...config } = input()
  const history = [{ at: now - 15 * minute, price: 430 }]
  function legacy(overrides: Partial<Watch>, orphan = false) {
    const watch: Watch = {
      ...config, id: randomUUID(), state: 'active', next: now - 1, version: 3,
      hit: null, history, checks: 1, reason: null, ...overrides,
    }
    const data = { owner: 'alice', roomId, watch, sends: 0,
      ...(orphan && { lease: randomUUID(), leaseUntil: now + minute, lastAttempt: now }),
    }
    h.db.prepare('INSERT INTO light_watches(id,owner,requestId,data,wakeAt,retireAt) VALUES (?,?,?,?,?,?)')
      .run(watch.id, 'alice', randomUUID(), JSON.stringify(data), watch.state === 'matched' ? null : watch.next ?? watch.deadline,
        watch.state === 'matched' ? watch.deadline : null)
    return watch.id
  }
  const orphan = legacy({}, true)
  const upcoming = legacy({ next: now + 70 * minute })
  const paused = legacy({ state: 'paused', next: null })
  const posted = legacy({ hit: 300 })
  const matched = legacy({ state: 'matched', hit: 280, next: null })
  const expired = legacy({ deadline: now - 1 })
  h.chat.post(roomId, { kind: 'agent', id: 'agent:alice', name: 'Vivian', ownerId: 'alice' }, '原提醒', 'lightWatch:' + posted)
  h.close()
  h = host(h.db)
  h.worker.start()
  await step()
  const records = new Map((await h.list()).map(item => [item.id, item]))
  expect(records.get(orphan)).toMatchObject({ ...config, state: 'paused', version: 4, reason: 'device', history, next: now + minute })
  expect(records.get(upcoming)).toMatchObject({ state: 'paused', reason: 'device', next: now + 70 * minute })
  expect(records.get(posted)).toMatchObject({ state: 'matched', hit: 300, notifiedAt: now })
  expect(records.get(matched)).toMatchObject({ state: 'matched', hit: 280, version: 3 })
  expect(records.get(expired)).toMatchObject({ state: 'expired' })
  await h.change(records.get(orphan)!, 'resume', 403)
  await h.change(records.get(orphan)!, 'bind')
  await h.change(records.get(upcoming)!, 'bind')
  expect((await h.change(records.get(paused)!, 'cancel')).state).toBe('cancelled')
  await h.poll()
  expect(upstream).not.toHaveBeenCalled()
  h.close()
  h = host(h.db)
  h.worker.start()
  await step(minute)
  await h.poll()
  expect(upstream).toHaveBeenCalledTimes(1)
  expect((await h.list()).find(watch => watch.id === orphan)).toMatchObject({ checks: 2, history: [{ price: 420 }, ...history] })
  expect(await h.messages(roomId)).toMatchObject([{ text: '原提醒' }])
})

test('拒绝歧义报价、重定向和超额响应，保存有界历史与脱敏失败原因', async () => {
  upstream.mockResolvedValueOnce(Response.json({ room: { total: 'from 50' } }))
    .mockResolvedValueOnce(Response.json({ room: { total: 100, currency: 'USD' } }))
    .mockResolvedValueOnce(new Response('{"room":{"total":480,"t\\u006ftal":50}}', { headers: { 'content-type': 'application/json' } }))
    .mockResolvedValueOnce(Response.json({ room: { total: [100, 500] } }))
    .mockResolvedValueOnce(Response.json({ room: { total: 0 } }))
    .mockResolvedValueOnce(Response.redirect('https://other.example.com/'))
    .mockRejectedValueOnce(new Error('PRIVATE-KEY'))
    .mockResolvedValueOnce(Response.json({ room: { total: 100 }, text: 'x'.repeat(66000) }))
    .mockResolvedValueOnce(new Response('{"room":{"total":100}}', { headers: { 'content-type': 'text/plain' } }))
  await h.create()
  h.worker.start()
  for (let i = 0; i < 9; i++) {
    await h.poll()
    await step(15 * minute)
  }
  const [watch] = await h.list()
  expect(watch.checks).toBe(9)
  expect(watch.history).toHaveLength(historySize)
  expect(watch.history.map(check => 'error' in check && check.error)).toEqual([
    'quote', 'size', 'network', 'http', 'quote', 'quote', 'quote', 'quote',
  ])
  expect(JSON.stringify(watch)).not.toContain('PRIVATE-KEY')
  expect(upstream).toHaveBeenCalledTimes(9)
  expect(await checkQuote({ url, field: '', currency: 'CNY' }, AbortSignal.abort())).toEqual({ error: 'timeout' })
})

test('未指定字段只接受单一结构化报价，保留英文通知语言', async () => {
  const offer = { '@type': 'Offer', price: '379.50', priceCurrency: 'CNY' }
  upstream.mockResolvedValueOnce(Response.json({ price: 300 }))
    .mockResolvedValueOnce(Response.json({ '@type': 'Product', offers: [offer, offer] }))
    .mockResolvedValueOnce(Response.json({ '@type': 'Product', offers: offer }))
  await h.create({ ...input(), field: '', locale: 'en' })
  h.worker.start()
  for (let i = 0; i < 3; i++) {
    await h.poll()
    await step(15 * minute)
  }
  expect(await h.list()).toMatchObject([{ state: 'matched', checks: 3, hit: 379.5 }])
  expect((await h.messages(h.chat.main(h.alice)))[0].text).toContain('reached CNY 379.5')
})
