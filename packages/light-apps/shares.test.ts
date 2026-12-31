import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApplication } from '../../apps/server/application.ts'
import { jsonPost } from '../contracts/index.ts'
import type { App } from '../contracts/server.ts'

const path = '/api/light-apps/shares'
const items = [{ text: '护照', checked: true }, { text: '充电器', checked: false }]
const input = () => ({ requestId: randomUUID(), kind: 'snapshot', title: '出行', items })
const mib = 1024 * 1024

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('MODULES', 'empty')
  vi.stubEnv('MODEL_PROVIDER', 'development')
  vi.stubEnv('MODEL_ID', '')
  vi.stubEnv('CENTRIFUGO_API_KEY', '')
  vi.stubEnv('BETTER_AUTH_SECRET', '')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
})
afterEach(() => vi.unstubAllEnvs())

function temporaryDirectory() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-shares-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

async function server(dir = temporaryDirectory()) {
  const instance = await createApplication(dir, false)
  const db = instance.services.db
  onTestFinished(async () => { if (db.isOpen) await instance.close() })
  return { ...instance, dir, db }
}

async function request(app: App, url: string, options: RequestInit, status: number) {
  const response = await app.request(url, options)
  expect(response.status).toBe(status)
  expect(response.headers.get('cache-control')).toBe('no-store')
  if (status === 204) {
    expect(await response.text()).toBe('')
    return
  }
  const body = await response.json()
  if (!response.ok) expect(body).toEqual({ error: expect.any(String) })
  return body
}

async function login(app: App, name = 'user1') {
  const credentials = { email: name + '@example.test', password: '123qwe' }
  const { token, user } = await request(app, '/api/login', jsonPost(credentials), 200)
  const headers = { authorization: 'Bearer ' + token, 'X-Expected-User': user.id, 'content-type': 'application/json' }
  return {
    headers,
    create: (body: unknown, status = 200) => request(app, path, { ...jsonPost(body), headers }, status),
    list: () => request(app, path, { headers }, 200),
    read: (id: string, status = 200) => request(app, path + '/' + id, { headers }, status),
    revoke: (id: string, status = 204) => request(app, path + '/' + id, { method: 'DELETE', headers }, status),
  }
}

test('所有入口要求本实例的当前账号，链接仅授权查看，退出后会话失效', async () => {
  const { app } = await server()
  const owner = await login(app)
  const admin = await login(app, 'admin')
  const body = input()
  const share = await owner.create(body)
  const url = path + '/' + share.id
  await request(app, path, {}, 401)
  await request(app, path, jsonPost(body), 401)
  await request(app, url, {}, 401)
  await request(app, url, { method: 'DELETE' }, 401)
  await request(app, path, { headers: { ...owner.headers, 'X-Expected-User': admin.headers['X-Expected-User'] } }, 401)
  const other = await server()
  await request(other.app, url, { headers: owner.headers }, 401)
  const otherOwner = await login(other.app)
  await otherOwner.read(share.id, 404)
  expect(await admin.list()).toEqual([])
  expect(await admin.read(share.id)).toEqual({ ...share, items })
  await admin.revoke(share.id, 403)
  await request(app, '/api/logout', { method: 'POST', headers: admin.headers }, 200)
  await admin.read(share.id, 401)
  await owner.revoke(share.id)
  await owner.read(share.id, 404)
})

test('分享上传期间退出登录，提交时复核会话并拒绝写入', async () => {
  const { app, db } = await server()
  const owner = await login(app)
  const upload = new TransformStream<Uint8Array, Uint8Array>()
  const writer = upload.writable.getWriter()
  const options = { method: 'POST', headers: owner.headers, body: upload.readable, duplex: 'half' }
  const pending = request(app, path, options, 401)
  await writer.write(new TextEncoder().encode(JSON.stringify(input())))
  await request(app, '/api/logout', { method: 'POST', headers: owner.headers }, 200)
  await writer.close()
  await pending
  expect(db.prepare('SELECT count(*) AS n FROM light_app_shares').get()?.n).toBe(0)
})

test('模板清除勾选，快照保留进度，同账号并发重试仅写入一次且只返回分享字段', async () => {
  const { app, db } = await server()
  const owner = await login(app)
  const friend = await login(app, 'user2')
  expect(await request(app, '/api/server-info', {}, 200)).toMatchObject({ capabilities: { listShares: true } })
  expect(await owner.list()).toEqual([])
  const template = { ...input(), kind: 'template' }
  const start = Date.now()
  const [share, retry] = await Promise.all([owner.create(template), owner.create(template)])
  expect(retry).toEqual(share)
  expect(share).toEqual({
    id: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/), kind: 'template', title: '出行', expiresAt: expect.any(Number),
  })
  const created = share.expiresAt - 7 * 24 * 60 * 60 * 1000
  expect(created).toBeGreaterThanOrEqual(start)
  expect(created).toBeLessThanOrEqual(Date.now())
  expect(await owner.list()).toEqual([share])
  const blank = items.map(({ text }) => ({ text, checked: false }))
  expect(await friend.read(share.id)).toEqual({ ...share, items: blank })
  expect(db.prepare('SELECT items FROM light_app_shares').all()).toEqual([{ items: JSON.stringify(blank) }])
  for (const change of [{ title: '另一个标题' }, { items: blank }, { kind: 'snapshot' }]) {
    await owner.create({ ...template, ...change }, 409)
  }
  const snapshot = await friend.create({ ...template, kind: 'snapshot' })
  expect(snapshot.id).not.toBe(share.id)
  expect(await friend.list()).toEqual([snapshot])
  expect(await owner.read(snapshot.id)).toEqual({ ...snapshot, items })
  await owner.revoke(share.id)
  await friend.read(share.id, 404)
  expect(await friend.list()).toEqual([snapshot])
  for (const table of ['agent_model_calls', 'agent_runs', 'chat_messages', 'files_attachments', 'personal_entries']) {
    expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0)
  }
})

test('重启保留分享，撤销和过期清除内容与链接，迟到的创建重试不能重新发布', async () => {
  const initial = await server()
  const owner = await login(initial.app)
  const first = input()
  const second = input()
  const revoked = await owner.create(first)
  const live = await owner.create(second)
  await owner.revoke(revoked.id)
  await initial.close()
  const { app, db } = await server(initial.dir)
  const current = await login(app)
  expect(await current.create(second)).toEqual(live)
  expect(await current.list()).toEqual([live])
  await current.create(first, 409)
  await current.read(revoked.id, 404)
  db.prepare('UPDATE light_app_shares SET expiresAt=? WHERE id=?').run(Date.now(), live.id)
  await current.create(second, 409)
  await current.read(live.id, 404)
  await current.revoke(live.id, 404)
  expect(await current.list()).toEqual([])
  const rows = db.prepare('SELECT id, kind, title, items, expiresAt, fingerprint FROM light_app_shares').all()
  expect(rows).toHaveLength(2)
  for (const row of rows) expect(Object.values(row).every(value => value === null)).toBe(true)
  const replacement = await current.create(input())
  expect(replacement.id).not.toBe(live.id)
})

test('拒绝额外字段、错误类型、越界和超大请求，只接受 0 至 100 条有效文本', async () => {
  const { app } = await server()
  const owner = await login(app)
  const body = input()
  const many = Array.from({ length: 100 }, () => ({ text: '甲'.repeat(240), checked: true }))
  for (const change of [
    { requestId: 'bad' }, { kind: 'app' }, { title: '  ' }, { title: '甲'.repeat(81) }, { items: undefined },
    { draft: '草稿' }, { sourceId: 'private' }, { ownerId: 'other' }, { files: [] }, { model: 'test' },
    { items: [...many, items[0]] }, { items: Array(20_000).fill(1) }, { items: [{ ...items[0], sourceId: 'private' }] },
    { items: [{ text: '清单项' }] }, { items: [{ text: '清单项', checked: 1 }] },
    { items: [{ text: ' ', checked: true }] }, { items: [{ text: '甲'.repeat(241), checked: true }] },
  ]) await owner.create({ ...body, ...change }, 400)
  await request(app, path, { method: 'POST', headers: owner.headers, body: '{' }, 400)
  await owner.create({ ...body, title: 'x'.repeat(170 * 1024) }, 413)
  expect(await owner.list()).toEqual([])
  const empty = await owner.create({ ...body, items: [] })
  expect(await owner.read(empty.id)).toEqual({ ...empty, items: [] })
  const max = await owner.create({ ...input(), title: '甲'.repeat(80), items: many })
  expect((await owner.read(max.id)).items).toEqual(many)
})

test('每人最多 100 个有效链接，达到上限时仍可重试、查看和撤销，过期释放份数', async () => {
  const { app, db } = await server()
  const owner = await login(app)
  const body = input()
  const first = await owner.create(body)
  for (let index = 1; index < 100; index++) await owner.create(input())
  const pending = input()
  await owner.create(pending, 413)
  expect(await owner.create(body)).toEqual(first)
  expect(await owner.read(first.id)).toEqual({ ...first, items })
  await owner.revoke(first.id)
  const next = await owner.create(pending)
  db.prepare('UPDATE light_app_shares SET expiresAt=0 WHERE id=?').run(next.id)
  await owner.create(input())
  expect(await owner.list()).toHaveLength(100)
})

test('按 UTF-8 字节计入 2 MiB 账号和 128 MiB 实例额度，超限写入回滚后可释放空间重试', async () => {
  const { app, db } = await server()
  const owner = await login(app)
  const friend = await login(app, 'user2')
  const large = { ...input(), items: Array.from({ length: 100 }, () => ({ text: '行'.repeat(240), checked: true })) }
  const first = await owner.create(large)
  const bytes = Number(db.prepare('SELECT bytes FROM light_app_shares WHERE id=?').get(first.id)?.bytes)
  expect(bytes).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(large.items)))
  const capacity = Math.floor(2 * mib / bytes)
  for (let index = 1; index < capacity; index++) await owner.create({ ...large, requestId: randomUUID() })
  const pending = { ...large, requestId: randomUUID() }
  await owner.create(pending, 413)
  expect(await owner.list()).toHaveLength(capacity)
  expect(await owner.create(large)).toEqual(first)
  await owner.revoke(first.id)
  const replacement = await owner.create(pending)
  // Simulate the remaining instance usage without writing 128 MiB of test data.
  db.prepare('UPDATE light_app_shares SET bytes=? WHERE id=?').run(128 * mib - (capacity - 1) * bytes, replacement.id)
  const other = input()
  await friend.create(other, 413)
  expect(await friend.list()).toEqual([])
  expect((await friend.read(replacement.id)).items).toEqual(large.items)
  await owner.revoke(replacement.id)
  await friend.create(other)
  expect(db.isTransaction).toBe(false)
})
