import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { spaceWriter } from '../../apps/server/space-writer.ts'
import { createAuth, createNotify, mountRealtime } from '../auth/index.ts'
import { jsonPost } from '../contracts/index.ts'
import { type App, type AppEnv, type Base, UserError } from '../contracts/server.ts'
import { mountListShares } from './shares.ts'
import { mountSpaces } from './spaces.ts'

async function open(file = ':memory:') {
  if (file === ':memory:' && process.env.VALUE_BRAND_SPACE_WRITER === 'rust') {
    const temp = mkdtempDisposableSync(join(tmpdir(), 'fioly-space-writer-'))
    onTestFinished(() => temp.remove())
    file = join(temp.path, 'app.sqlite')
  }
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS instance(id TEXT PRIMARY KEY)')
  db.prepare('INSERT INTO instance SELECT ? WHERE NOT EXISTS (SELECT 1 FROM instance)').run(randomUUID())
  const app = new Hono<AppEnv>()
  const base: Base = { db, dir: '', community: false, notify: createNotify(db), users: () => auth.users() }
  const auth = await createAuth(app, base)
  app.onError((error, c) => {
    if (error instanceof UserError) return Response.json({ error: error.message }, { status: error.status })
    return c.json({ error: error.message }, 500)
  })
  app.use('/api/*', auth.authenticate)
  mountRealtime(app, base)
  mountListShares(app, db)
  const instanceId = String(db.prepare('SELECT id FROM instance').get()!.id)
  const writer = spaceWriter(dirname(file), instanceId)
  mountSpaces(app, base, writer?.write)
  app.all('/api/*', c => c.json({ error: '找不到接口' }, 404))
  async function close() {
    await writer?.close()
    auth.close()
    db.close()
  }
  onTestFinished(async () => { if (db.isOpen) await close() })
  await writer?.start()
  return { app, db, base, close }
}

const path = '/api/light-apps/spaces'
const item = { id: 'a', text: '护照', checked: false }
const list = () => ({ requestId: randomUUID(), kind: 'list', title: '出行', state: { items: [item] } })
const widget = () => ({ requestId: randomUUID(), kind: 'widget', title: '预算', html: '<output>42</output>', state: { total: 42 } })
const edit = (version: number, state: unknown) => ({ requestId: randomUUID(), version, state })
const invite = (recipientId: string, role = 'editor') => ({ requestId: randomUUID(), recipientId, role })

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost')
  vi.stubEnv('BETTER_AUTH_SECRET', '')
  vi.stubEnv('CENTRIFUGO_API_KEY', '')
})
afterEach(() => vi.unstubAllEnvs())

async function request(app: App, url: string, options: RequestInit, status: number) {
  const response = await app.request(url, options)
  expect(response.status, url).toBe(status)
  if (status === 204) {
    expect(await response.text()).toBe('')
    return
  }
  expect(response.headers.get('content-type')).toContain('application/json')
  const body = await response.json()
  if (!response.ok) expect(body).toEqual({ error: expect.any(String) })
  return body
}

async function login(app: App, account = 'user1') {
  const credentials = { email: account + '@example.test', password: '123qwe' }
  const { token, user } = await request(app, '/api/login', jsonPost(credentials), 200)
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  return {
    id: user.id as string, name: user.name as string, headers,
    get: (route = '', status = 200) => request(app, path + route, { headers }, status),
    post: (route: string, body: unknown, status = 200) => request(app, path + route, { ...jsonPost(body), headers }, status),
    put: (route: string, body: unknown, status = 200) =>
      request(app, path + route, { method: 'PUT', headers, body: JSON.stringify(body) }, status),
    remove: (route: string, status = 204) => request(app, path + route, { method: 'DELETE', headers }, status),
  }
}

test('同账号跨端接续，跨实例、匿名及上传期间注销的会话无法写入', async () => {
  const { app, db } = await open()
  const owner = await login(app)
  const desktop = await login(app)
  const body = list()
  const [created, retry] = await Promise.all([owner.post('', body), desktop.post('', body)])
  expect(created).toEqual(retry)
  const route = '/' + created.id
  const summary = { id: created.id, title: body.title, kind: 'list', version: 1, updatedAt: expect.any(Number), role: 'owner' }
  expect(await desktop.get()).toEqual([summary])
  expect(await desktop.get(route)).toEqual({
    ...summary, itemGrant: created.id, state: body.state, members: [{ id: owner.id, name: owner.name, role: 'owner' }],
  })
  await desktop.post('', { ...body, title: '另一次' }, 409)
  for (const suffix of ['', route, '/contacts', '/invites', route + '/invites']) await request(app, path + suffix, {}, 401)
  const other = await open()
  await request(other.app, path + route, { headers: owner.headers }, 401)
  await (await login(other.app)).get(route, 404)
  const channel = new TransformStream<Uint8Array, Uint8Array>()
  const writer = channel.writable.getWriter()
  const options = { method: 'PUT', headers: owner.headers, body: channel.readable, duplex: 'half' }
  const pending = request(app, path + route, options, 401)
  await writer.write(new TextEncoder().encode(JSON.stringify(edit(1, { items: [] }))))
  await request(app, '/api/logout', { method: 'POST', headers: owner.headers }, 200)
  await writer.close()
  await pending
  expect(await desktop.get(route)).toEqual(created)
  expect(db.isTransaction).toBe(false)
})

test('按可见真人 ID 邀请，三方接受前后按空间授权，移除和退出使旧编辑与邀请失效', async () => {
  const { app, db, base } = await open()
  const owner = await login(app)
  const editor = await login(app, 'user2')
  const viewer = await login(app, 'admin')
  const people = [{ id: editor.id, name: editor.name }, { id: viewer.id, name: viewer.name }]
  expect(await owner.get('/contacts')).toEqual(people)
  const { id } = await owner.post('', list())
  const route = '/' + id
  const invites = route + '/invites'
  const requestBody = invite(editor.id)
  const { users } = base
  base.users = () => users().filter(user => user.id !== editor.id)
  expect(await owner.get('/contacts')).toEqual([people[1]])
  await owner.post(invites, requestBody, 400)
  base.users = users
  for (const invalid of [invite(editor.name), invite(owner.id), invite(editor.id, 'owner'), { ...requestBody, token: 'secret' }]) {
    await owner.post(invites, invalid, 400)
  }
  const original = await owner.get(route)
  expect(await owner.post(invites, requestBody)).toEqual(original)
  expect(await owner.post(invites, requestBody)).toEqual(original)
  await owner.post(invites, { ...requestBody, role: 'viewer' }, 409)
  await owner.post(invites, invite(editor.id), 409)
  expect(await editor.get()).toEqual([])
  await editor.get(route, 404)
  const [entry] = await editor.get('/invites')
  expect(entry).toEqual({ id: expect.any(String), spaceId: id, title: original.title, ownerName: owner.name, role: 'editor' })
  expect(await owner.get(invites)).toEqual([{ id: entry.id, recipientId: editor.id, name: editor.name, role: 'editor' }])
  const accept = '/invites/' + entry.id + '/accept'
  await viewer.post(accept, {}, 404)
  await viewer.get(route, 404)
  await editor.post(accept, { role: 'owner' }, 400)
  expect(await editor.post(accept, {})).toEqual({ ok: true })
  expect(await editor.post(accept, {})).toEqual({ ok: true })
  expect(await owner.get(invites)).toEqual([])
  await editor.post(invites, invite(viewer.id), 403)
  await owner.post(invites, invite(viewer.id, 'viewer'))
  const [view] = await viewer.get('/invites')
  await editor.remove(invites + '/' + view.id, 403)
  await viewer.post('/invites/' + view.id + '/accept', {})
  const state = { items: [{ ...item, checked: true }] }
  const update = edit(1, state)
  const current = await editor.put(route, update)
  expect(current).toMatchObject({ state, role: 'editor', version: 2, itemGrant: entry.id })
  expect(await viewer.get(route)).toEqual({ ...current, role: 'viewer', itemGrant: view.id })
  expect(await owner.get(route)).toEqual({ ...current, role: 'owner', itemGrant: id })
  await viewer.put(route, edit(2, { items: [] }), 403)
  for (const account of [editor, viewer]) {
    await account.get(invites, 403)
    await account.remove(route, 403)
    await account.remove(route + '/members/' + owner.id, 403)
  }
  await owner.remove(route + '/members/' + owner.id, 403)
  const next = edit(2, { items: [] })
  const before = db.prepare('SELECT max(seq) AS seq FROM auth_changes WHERE user_id=?').get(editor.id)!.seq
  await owner.remove(route + '/members/' + editor.id)
  const page = await request(app, '/api/sync?after=' + before, { headers: editor.headers }, 200)
  expect(page.changes).toEqual([{ seq: expect.any(Number), kind: 'lightSpace', key: id }])
  await editor.get(route, 404)
  await editor.put(route, update, 404)
  await editor.post(accept, {}, 409)
  await owner.post(invites, requestBody, 409)
  await owner.post(invites, invite(editor.id))
  const [again] = await editor.get('/invites')
  await editor.post('/invites/' + again.id + '/accept', {})
  await editor.put(route, update, 409)
  await editor.put(route, next, 409)
  await viewer.remove(route + '/members/' + viewer.id)
  await viewer.get(route, 404)
  const latest = await editor.get(route)
  expect(latest.members).toHaveLength(2)
  const requests = [owner, editor].map((account, index) => app.request(path + route, {
    method: 'PUT', headers: account.headers,
    body: JSON.stringify(edit(latest.version, { items: [{ ...item, text: String(index) }] })),
  }))
  const responses = await Promise.all(requests)
  expect(responses.map(response => response.status).sort()).toEqual([200, 409])
  const winner = responses.findIndex(response => response.ok)
  expect(await owner.get(route)).toMatchObject({ version: latest.version + 1, state: { items: [{ text: String(winner) }] } })
})

test('清单操作只改指定字段，重放不重复通知，撤权后旧授权无法跨邀请使用', async () => {
  const { app, db } = await open()
  const owner = await login(app)
  const editor = await login(app, 'user2')
  const viewer = await login(app, 'admin')
  const { id } = await owner.post('', list())
  const events = db.prepare("SELECT count(*) AS n FROM auth_changes WHERE user_id=? AND kind='lightSpace' AND key=?")
  const route = '/' + id
  const items = route + '/items'
  async function joinAs(member: typeof owner, role: string) {
    await owner.post(route + '/invites', invite(member.id, role))
    const [entry] = await member.get('/invites')
    await member.post('/invites/' + entry.id + '/accept', {})
    return entry.id
  }
  const itemGrant = await joinAs(editor, 'editor')
  const readGrant = await joinAs(viewer, 'viewer')
  const first = { version: 1, itemGrant, requestId: randomUUID(), change: { op: 'check', itemId: item.id, checked: true } }
  await viewer.post(items, { ...first, itemGrant: readGrant }, 403)
  await editor.post(items, { ...first, itemGrant: readGrant }, 409)
  await editor.post(items, { ...first, draft: '私人草稿' }, 400)
  await editor.post(items, { ...first, change: { ...first.change, text: '越界修改' } }, 400)
  const added = { id: 'new', text: '相机', checked: false }
  const next = { version: 1, itemGrant: id, requestId: randomUUID(), change: { op: 'add', item: added } }
  const before = Number(events.get(viewer.id, id)?.n)
  const [done, retry] = await Promise.all([editor.post(items, first), editor.post(items, first)])
  expect(done).toEqual(retry)
  expect(done).toMatchObject({ version: 2, state: { items: [{ ...item, checked: true }] } })
  expect(events.get(viewer.id, id)?.n).toBe(before + 1)
  await owner.post(items, next, 409)
  const current = await owner.post(items, { ...next, version: 2 })
  expect(current.state.items).toEqual([{ ...item, checked: true }, added])
  expect(await editor.post(items, first)).toMatchObject({ version: 3, state: current.state })
  await editor.post(items, { ...first, change: { op: 'remove', itemId: item.id } }, 409)
  const rename = { version: 3, itemGrant, requestId: randomUUID(), change: { op: 'rename', itemId: item.id, text: '证件' } }
  const renamed = await editor.post(items, rename)
  expect(renamed.state.items).toEqual([{ ...item, text: '证件', checked: true }, added])
  await owner.remove(route + '/members/' + editor.id)
  await editor.post(items, first, 404)
  const newGrant = await joinAs(editor, 'editor')
  const fresh = await editor.get(route)
  expect(fresh.itemGrant).toBe(newGrant)
  expect(newGrant).not.toBe(itemGrant)
  const remove = { version: fresh.version, itemGrant, requestId: randomUUID(), change: { op: 'remove', itemId: added.id } }
  await editor.post(items, remove, 409)
  expect((await editor.post(items, { ...remove, itemGrant: newGrant })).state.items).toEqual([renamed.state.items[0]])
  const widgetSpace = await owner.post('', widget())
  await owner.post('/' + widgetSpace.id + '/items', { ...first, itemGrant: widgetSpace.id }, 400)
  expect(db.prepare('SELECT count(*) AS n FROM light_space_edits WHERE spaceId=? AND userId=?').get(id, editor.id)?.n).toBe(1)
})

test('拒绝和撤回各自终结邀请，不能跨空间处理或重放发出旧邀请', async () => {
  const { app } = await open()
  const owner = await login(app)
  const friend = await login(app, 'user2')
  const first = '/' + (await owner.post('', list())).id + '/invites'
  const second = '/' + (await owner.post('', list())).id + '/invites'
  const firstRequest = invite(friend.id)
  const secondRequest = invite(friend.id)
  await owner.post(first, firstRequest)
  await owner.post(second, secondRequest)
  const [a] = await owner.get(first)
  const [b] = await owner.get(second)
  await owner.remove(first + '/' + b.id, 404)
  await owner.remove(first + '/' + a.id)
  await friend.post('/invites/' + a.id + '/accept', {}, 409)
  await owner.post(first, firstRequest, 409)
  const decline = '/invites/' + b.id + '/decline'
  expect(await friend.post(decline, {})).toEqual({ ok: true })
  expect(await friend.post(decline, {})).toEqual({ ok: true })
  await friend.post('/invites/' + b.id + '/accept', {}, 409)
  await owner.post(second, secondRequest, 409)
  expect(await friend.get()).toEqual([])
  expect(await friend.get('/invites')).toEqual([])
  expect(await owner.get(second)).toEqual([])
})

test('严格限制清单内容和条目数量，应用只收单版源码与选定状态，按 UTF-8 计量并仅返回 JSON', async () => {
  const { app } = await open()
  const owner = await login(app)
  const body = list()
  const many = Array.from({ length: 100 }, (_, id) => ({ ...item, id: String(id), text: '行'.repeat(240) }))
  const invalidItems = [[item, item], [...many, item], [{ ...item, id: ' ' }], [{ ...item, id: 'x'.repeat(129) }],
    [{ ...item, source: '私人' }], [{ ...item, checked: 1 }], [{ ...item, text: '行'.repeat(241) }]]
  for (const change of [
    { requestId: 'bad' }, { title: ' ' }, { title: '行'.repeat(81) }, { kind: 'plugin' }, { html: '' }, { draft: '秘密' },
    { state: { items: [], account: '秘密' } }, { state: {} }, ...invalidItems.map(items => ({ state: { items } })),
  ]) await owner.post('', { ...body, ...change }, 400)
  const { id } = await owner.post('', { ...body, state: { items: [] } })
  const change = edit(1, { items: many })
  for (const invalid of [{ version: 0 }, { version: 1.5 }, { title: '改名' }, { state: { items: [item, item] } }, { state: {} }]) {
    await owner.put('/' + id, { ...change, ...invalid }, 400)
  }
  expect((await owner.put('/' + id, change)).state).toEqual({ items: many })
  const appBody = widget()
  for (const invalid of [
    { html: undefined }, { html: ['<p>hello</p>'] }, { html: ' ' }, { html: 'x\0y' }, { versions: [] }, { request: '开发对话' },
    { state: undefined }, { state: [] }, { state: null }, { state: 'abc' }, { ownerId: 'other' }, { files: [] },
  ]) await owner.post('', { ...appBody, ...invalid }, 400)
  await owner.post('', { ...appBody, html: '界'.repeat(44_000) }, 413)
  await owner.post('', { ...appBody, html: 'x'.repeat(128 * 1024 + 1) }, 413)
  await owner.post('', { ...appBody, state: { n: '甲'.repeat(22_000) } }, 413)
  await owner.post('', { ...appBody, html: 'x'.repeat(1024 * 1024) }, 413)
  const html = '<script>throw Error()</script>'.padEnd(128 * 1024)
  const state = { n: 'x'.repeat(64 * 1024 - 8) }
  const saved = await owner.post('', { ...appBody, html, state })
  const route = '/' + saved.id
  await owner.put(route, edit(1, { n: state.n + 'x' }), 413)
  await owner.put(route, { ...edit(1, {}), html: 'new' }, 400)
  expect(await owner.get(route)).toEqual({ ...saved, html, state })
  await owner.get(route + '/html', 404)
  const nested = { basket: [{ name: '🍊', prices: [5, 8] }], enabled: false, selected: null }
  expect((await owner.put(route, edit(1, nested))).state).toEqual(nested)
})

test('编辑比较版本并去重，通知异常回滚写入、回执、额度和同步提示，连续操作压缩旧记录', async () => {
  const { app, db, base } = await open()
  const owner = await login(app)
  const { id } = await owner.post('', widget())
  const route = '/' + id
  const first = edit(1, { total: 43 })
  const [result, retry] = await Promise.all([owner.put(route, first), owner.put(route, first)])
  expect(retry).toEqual(result)
  expect(result.version).toBe(2)
  await owner.put(route, { ...first, version: 2 }, 409)
  await owner.put(route, { ...first, state: {} }, 409)
  await owner.put(route, edit(1, {}), 409)
  const usage = db.prepare('SELECT * FROM light_app_share_usage')
  const before = usage.all()
  db.exec(`CREATE TRIGGER fail_notification AFTER INSERT ON auth_changes WHEN NEW.kind='lightSpace'
    BEGIN SELECT RAISE(ABORT, '模拟通知写入失败'); END;`)
  const second = edit(2, { total: 1000 })
  await owner.put(route, second, 500)
  expect(db.isTransaction).toBe(false)
  expect(await owner.get(route)).toEqual(result)
  expect(usage.all()).toEqual(before)
  expect(db.prepare('SELECT count(*) AS n FROM auth_changes').get()?.n).toBe(2)
  db.exec('DROP TRIGGER fail_notification')
  const updated = await owner.put(route, second)
  expect(await owner.put(route, first)).toEqual(updated)
  base.notify(owner.id, 'other', id)
  for (let version = 3; version <= 70; version++) await owner.put(route, edit(version, { total: version }))
  expect(db.prepare('SELECT count(*) AS n FROM light_space_edits').get()?.n).toBe(64)
  expect(db.prepare("SELECT count(*) AS n FROM auth_changes WHERE kind='lightSpace'").get()?.n).toBe(64)
  expect(db.prepare("SELECT count(*) AS n FROM auth_changes WHERE kind='other'").get()?.n).toBe(1)
  await request(app, '/api/sync?after=1', { headers: owner.headers }, 409)
  await owner.put(route, first, 409)
  expect(await owner.get(route)).toMatchObject({ version: 71, state: { total: 70 } })
})

test('空间、编辑回执和待处理邀请跨重启恢复，删除清理内容、通知所有相关账号并阻止重建', async () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-spaces-'))
  onTestFinished(() => dir.remove())
  const file = join(dir.path, 'app.sqlite')
  const first = await open(file)
  const owner = await login(first.app)
  const editor = await login(first.app, 'user2')
  const viewer = await login(first.app, 'admin')
  const body = widget()
  const { id } = await owner.post('', body)
  const route = '/' + id
  await owner.post(route + '/invites', invite(editor.id))
  await owner.post(route + '/invites', invite(viewer.id, 'viewer'))
  const [entry] = await editor.get('/invites')
  await editor.post('/invites/' + entry.id + '/accept', {})
  const update = edit(1, { total: 100 })
  const current = await editor.put(route, update)
  await first.close()
  const { app, db, close } = await open(file)
  const desktop = await login(app)
  const other = await login(app, 'user2')
  const waiting = await login(app, 'admin')
  expect(await desktop.post('', body)).toEqual({ ...current, role: 'owner' })
  expect(await other.put(route, update)).toEqual(current)
  const [invitation] = await waiting.get('/invites')
  const counts = db.prepare("SELECT user_id,count(*) AS n FROM auth_changes WHERE kind='lightSpace' GROUP BY user_id")
  const before = counts.all()
  await desktop.remove(route)
  expect(counts.all()).toEqual(before.map(row => ({ ...row, n: Number(row.n) + 1 })))
  expect(await waiting.get('/invites')).toEqual([])
  await waiting.post('/invites/' + invitation.id + '/accept', {}, 404)
  await other.put(route, update, 404)
  await desktop.get(route, 404)
  expect(db.prepare('SELECT * FROM light_space_members').all()).toEqual([])
  expect(db.prepare('SELECT * FROM light_space_edits').all()).toEqual([])
  const bytes = Buffer.byteLength(owner.id + body.requestId)
  expect(db.prepare('SELECT * FROM light_spaces').get()).toEqual({
    ownerId: owner.id, requestId: body.requestId, bytes, id: null, title: null, kind: null,
    version: null, updatedAt: null, html: null, state: null, fingerprint: null,
  })
  expect(db.prepare("SELECT bytes FROM light_app_share_usage WHERE ownerId=''").get()).toEqual({ bytes })
  await close()
  const restarted = await open(file)
  const account = await login(restarted.app)
  await account.post('', body, 409)
  expect(await account.get()).toEqual([])
})

test('空间和分享共用 2 MiB 所有者及 128 MiB 实例额度，超额仍可读、重试、缩小或删除', async () => {
  const { app, db } = await open()
  const owner = await login(app)
  const friend = await login(app, 'user2')
  const large = { ...widget(), html: 'x'.repeat(128 * 1024), state: { n: '甲'.repeat(21_800) } }
  const { id } = await owner.post('', large)
  const route = '/' + id
  await owner.post(route + '/invites', invite(friend.id))
  const [entry] = await friend.get('/invites')
  await friend.post('/invites/' + entry.id + '/accept', {})
  for (let index = 1; index < 10; index++) await owner.post('', { ...large, requestId: randomUUID() })
  const next = { ...large, requestId: randomUUID() }
  await owner.post('', next, 413)
  expect((await owner.post('', large)).id).toBe(id)
  const share = () => ({ requestId: randomUUID(), title: '行李', kind: 'snapshot',
    items: Array.from({ length: 100 }, () => ({ text: '甲'.repeat(240), checked: false })) })
  const publish = (status: number) => request(app, '/api/light-apps/shares', { ...jsonPost(share()), headers: owner.headers }, status)
  await publish(200)
  await publish(413)
  const usage = db.prepare('SELECT bytes, active FROM light_app_share_usage WHERE ownerId=?')
  expect(usage.get(owner.id)?.active).toBe(1)
  await friend.put(route, edit(1, {}))
  const snapshot = await publish(200)
  await friend.put(route, edit(2, large.state), 413)
  expect(await friend.get(route)).toMatchObject({ version: 2, state: {} })
  await request(app, '/api/light-apps/shares/' + snapshot.id, { headers: owner.headers, method: 'DELETE' }, 204)
  await friend.put(route, edit(2, large.state))
  await owner.remove(route)
  const replacement = await owner.post('', next)
  // Fill the remaining instance allowance without allocating 128 MiB of fixture data.
  const remainder = 128 * 1024 * 1024 - Number(usage.get('')!.bytes)
  db.prepare('UPDATE light_spaces SET bytes=bytes+? WHERE id=?').run(remainder, replacement.id)
  await friend.post('', list(), 413)
  await request(app, '/api/light-apps/shares', { ...jsonPost(share()), headers: friend.headers }, 413)
  expect((await owner.get('/' + replacement.id)).state).toEqual(next.state)
  await owner.remove('/' + replacement.id)
  await friend.post('', list())
  expect(db.isTransaction).toBe(false)
})
