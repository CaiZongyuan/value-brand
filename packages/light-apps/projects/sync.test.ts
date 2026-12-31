import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { testServer } from '../../auth/testing.ts'
import { jsonPost, type Api } from '../../contracts/index.ts'
import type { Services } from '../../contracts/server.ts'
import { mountListShares } from '../shares.ts'
import { createProjectData, emptyData } from './data.ts'
import { mountProjectFunctions } from './function-routes.ts'
import { migrateFunctions, reviewLegacy } from './legacy-functions.ts'
import { applicationCalls } from './operations.ts'
import { emptyProject, openSession } from './session.ts'
import { deleteProject, getProject, ProjectConflict, saveProject } from './store.ts'
import { changeCopy, listCopies, localCopy, restoreCopy, supportsSync, syncChanges, type SyncHost } from './sync.ts'
import { syncPath, type Part } from './sync-contract.ts'
import { exportWidget, getWidget, publishWidget, saveWidgetState } from '../widgets/store.ts'
import { changeWidgetCopy, restoreWidgetCopy, syncWidgetChanges } from '../widgets/sync.ts'
import { widgetKey } from '../widgets/sync-contract.ts'

const signal = new AbortController().signal
const id = 'trip'
function device() {
  const rows = new Map<string, string>()
  const storage = {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  }
  return { rows, use: () => vi.stubGlobal('localStorage', storage) }
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('BETTER_AUTH_URL', 'http://127.0.0.1:4310')
  vi.stubEnv('BETTER_AUTH_SECRET', undefined)
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

async function setup() {
  const server = await testServer()
  onTestFinished(server.close)
  const { app, db, instanceId: instance } = server
  mountListShares(app, db)
  mountProjectFunctions(app, { db } as Services)
  const { user, headers } = await server.login()
  const address = 'https://example.test'
  const scope = JSON.stringify([address, instance, user.id])
  const sent: { path: string; body: string }[] = []
  const api: Api = async <T>(path: string, init?: RequestInit) => {
    sent.push({ path, body: String(init?.body ?? '') })
    const auth = new Headers(init?.headers)
    auth.set('Authorization', headers.authorization)
    const response = await app.request(path, { ...init, headers: auth })
    if (!response.ok) throw new Error(String(response.status))
    return await response.json() as T
  }
  const host: SyncHost = { server: address, instance, userId: user.id, scope, api, projectSync: true }
  const local = async () => (await localCopy(scope, id))!
  const remote = async (part: Part) => (await listCopies(host, signal, id)).find(item => item.part === part)!
  return { server, db, host, local, remote, scope, sent, headers: { ...headers, 'X-Expected-User': user.id } }
}

test('普通应用按本人选择接续程序、记录、修改需求，暂停后终止同步，冲突不覆盖各端', async () => {
  const { host, scope, sent } = await setup()
  const first = device()
  const second = device()
  first.use()
  const source = { title: '日常记录', html: '<title>日常记录</title><p>初始版本</p>' }
  const app = await publishWidget(scope, undefined, source, '私人修改', { note: '只在手机上' }, 'notes', 'private-origin')
  await syncWidgetChanges(host, app.id, signal, true)
  expect(sent).toEqual([])
  const copies = () => listCopies(host, signal, widgetKey(app.id))
  const remote = async (part: Part) => (await copies()).find(item => item.part === part)!
  await changeWidgetCopy(host, app.id, app.revision, 'project', 'start', undefined, signal)
  expect(JSON.stringify(sent)).not.toMatch(/私人修改|只在手机上|private-origin/)
  const program = await remote('project')
  expect(program.title).toBe(source.title)
  second.use()
  const other = await restoreWidgetCopy(host, program, undefined, signal)
  expect(other).toMatchObject({ id: app.id, state: {}, versions: [{ ...source, version: 1, request: '' }] })
  expect(await getWidget('other', app.id)).toBeUndefined()
  first.use()
  await changeWidgetCopy(host, app.id, app.revision, 'data', 'start', undefined, signal)
  expect(JSON.stringify(sent)).not.toContain('私人修改')
  await changeWidgetCopy(host, app.id, app.revision, 'development', 'start', undefined, signal)
  second.use()
  const restored = await restoreWidgetCopy(host, await remote('data'), other.revision, signal)
  const withHistory = await restoreWidgetCopy(host, await remote('development'), restored.revision, signal)
  expect(withHistory.state).toEqual(app.state)
  expect(withHistory.versions).toEqual(app.versions)
  expect(exportWidget(withHistory)).not.toMatch(/private-origin|grant|digest/)
  await saveWidgetState(scope, withHistory, { note: '电脑记录' })
  await syncWidgetChanges(host, app.id, signal, true)
  first.use()
  await syncWidgetChanges(host, app.id, signal, true)
  const synced = (await getWidget(scope, app.id))!
  expect(synced.state).toEqual({ note: '电脑记录' })
  const edited = await saveWidgetState(scope, synced, { note: '手机编辑' })
  second.use()
  await saveWidgetState(scope, (await getWidget(scope, app.id))!, { note: '电脑编辑' })
  await syncWidgetChanges(host, app.id, signal, true)
  first.use()
  await expect(syncWidgetChanges(host, app.id, signal, true)).rejects.toThrow(/其他设备/)
  expect((await getWidget(scope, app.id))?.state).toEqual(edited.state)
  await changeWidgetCopy(host, app.id, edited.revision, 'data', 'pause', await remote('data'), signal)
  second.use()
  await syncWidgetChanges(host, app.id, signal, true)
  expect((await getWidget(scope, app.id))?.sync?.data).toBeUndefined()
  expect(JSON.stringify(sent)).not.toContain('手机编辑')
})

function trip() {
  const record = { ...emptyProject('web', 'private goal'), id }
  record.draft.title = 'Trip'
  record.draft.files['index.html'] = '<p>private page</p>'
  record.draft.files['counter.js'] = 'function handle(i,db) { return db.count }'
  record.draft.functions = { count: 'counter.js' }
  record.versions = [{ number: 1, project: record.draft, lock: {}, createdAt: 1 }]
  record.turns = [{ request: 'private turn', startedAt: 1, steps: ['checked'], status: 'ready' }]
  return record
}

test('explicitly selected scopes round-trip independently and offline changes resume on two installations', async () => {
  const { host, scope, local, remote, sent, db } = await setup()
  const a = device()
  const b = device()
  a.use()
  const original = await saveProject(scope, trip())
  const data = () => createProjectData(scope, id, false)
  await data()({ op: 'state.set', args: [{ cost: 19 }] })
  await syncChanges(host, id, signal, true)
  expect(sent).toHaveLength(0)
  expect(supportsSync({ ...host, userId: 'other' })).toBe(false)
  expect(supportsSync({ ...host, instance: 'other' })).toBe(false)
  expect(supportsSync({ ...host, scope: 'vb.personal:' + scope })).toBe(false)
  await changeCopy(host, await local(), 'development', 'start', undefined, signal)
  expect(sent[0].body).toContain('private turn')
  expect(sent[0].body).not.toMatch(/private page|counter.js|cost|authorization/i)
  const history = await remote('development')
  b.use()
  const initial = await restoreCopy(host, history, undefined, signal)
  expect(initial.prompt).toBe(original.prompt)
  expect(initial.turns).toEqual(original.turns)
  expect(initial.versions).toEqual([])
  expect(await data()({ op: 'state.get', args: [] })).toEqual({})
  a.use()
  await changeCopy(host, await local(), 'project', 'start', undefined, signal)
  expect(sent.at(-1)?.body).not.toMatch(/private turn|private goal|cost/)
  await changeCopy(host, await local(), 'data', 'start', undefined, signal)
  expect(sent.at(-1)?.body).not.toMatch(/private|counter.js/)
  b.use()
  await restoreCopy(host, await remote('project'), await local(), signal)
  await restoreCopy(host, await remote('data'), await local(), signal)
  expect((await local()).record).toMatchObject({ id, draft: original.draft, versions: original.versions, turns: original.turns })
  expect(await data()({ op: 'state.get', args: [] })).toEqual({ cost: 19 })
  await data()({ op: 'state.set', args: [{ cost: 25 }] })
  const offline: SyncHost = { ...host, api: async () => { throw new Error('offline') } }
  await expect(syncChanges(offline, id, signal, true)).rejects.toThrow('offline')
  expect((await local()).data.value.state).toEqual({ cost: 25 })
  await syncChanges(host, id, signal, true)
  a.use()
  await syncChanges(host, id, signal, true)
  expect((await local()).data.value.state).toEqual({ cost: 25 })
  expect((await remote('data')).version).toBe(2)
  expect(db.prepare('SELECT * FROM light_project_sync').all()).toHaveLength(3)
  await changeCopy(host, await local(), 'data', 'pause', await remote('data'), signal)
  expect((await remote('data')).grant).toBe(0)
  await changeCopy(host, await local(), 'data', 'start', await remote('data'), signal)
  b.use()
  await data()({ op: 'state.set', args: [{ cost: 30 }] })
  sent.length = 0
  await syncChanges(host, id, signal, true)
  expect(sent.some(request => request.body)).toBe(false)
  expect((await local()).links.data).toBeUndefined()
  expect((await local()).data.value.state).toEqual({ cost: 30 })
  expect((await remote('data')).version).toBe(4)
  expect((await remote('project')).version).toBe(1)
})

test('pre-upgrade drafts keep trials local until publication and data opt-in, source updates retain device data', async () => {
  const { host, scope, local, remote, sent, db } = await setup()
  const a = device()
  const b = device()
  a.use()
  const app = trip()
  const oldDraft = { ...app, revision: 3, versions: [] }
  const key = 'vb-light-projects:' + JSON.stringify(scope) + ':' + id
  a.rows.set(key, JSON.stringify({ record: oldDraft, data: { generation: 1, value: emptyData(), localFunctions: true } }))
  const session = openSession(scope, (await getProject(scope, id))!)
  expect(await session.restoreTrial()).toBeUndefined()
  const trial = { state: { input: 'local-entry' }, tables: { trip: { a: 19 } }, files: { 'receipt.txt': 'local-file' } }
  session.saveTrial(trial)
  await session.flush()
  expect(JSON.stringify(await local())).not.toMatch(/local-entry|local-file/)
  for (const part of ['project', 'development', 'data'] as const) {
    await changeCopy(host, await local(), part, 'start', undefined, signal)
  }
  expect(JSON.stringify(sent)).not.toMatch(/local-entry|local-file/)
  expect(JSON.stringify(db.prepare('SELECT * FROM light_project_sync').all())).not.toMatch(/local-entry|local-file/)
  await changeCopy(host, await local(), 'data', 'pause', await remote('data'), signal)
  const published = await saveProject(scope, { ...oldDraft, versions: app.versions })
  expect((await local()).data.value).toEqual(trial)
  await syncChanges(host, id, signal, true)
  expect((await remote('project')).version).toBe(2)
  expect((await remote('development')).version).toBe(1)
  expect(JSON.stringify(sent)).not.toMatch(/local-entry|local-file/)
  b.use()
  const restored = await restoreCopy(host, await remote('project'), undefined, signal)
  expect(restored).toMatchObject({ id, versions: published.versions, turns: [], prompt: '' })
  expect((await local()).data.value).toEqual(emptyData())
  await createProjectData(scope, id, false)({ op: 'state.set', args: [{ onDeviceB: true }] })
  a.use()
  const draft = { ...published.draft, title: 'Trip 2' }
  const versions = [...published.versions, { ...published.versions[0], project: draft, number: 2, createdAt: 3 }]
  await saveProject(scope, { ...published, draft, versions })
  await syncChanges(host, id, signal, true)
  expect(JSON.stringify(sent)).not.toMatch(/local-entry|local-file/)
  b.use()
  await syncChanges(host, id, signal, true)
  expect((await local()).record.versions).toEqual(versions)
  expect((await local()).data.value.state).toEqual({ onDeviceB: true })
  a.use()
  const before = await remote('data')
  const lost: SyncHost = { ...host, api: async (path, init) => {
    await host.api(path, init)
    throw new Error('lost response')
  } }
  await expect(changeCopy(lost, await local(), 'data', 'start', before, signal)).rejects.toThrow('lost response')
  await changeCopy(host, await local(), 'data', 'start', before, signal)
  expect(sent.at(-1)?.body).toBe(sent.at(-2)?.body)
  expect((await remote('data')).version).toBe(before.version + 1)
  b.use()
  await restoreCopy(host, await remote('data'), await local(), signal)
  expect((await local()).data.value).toEqual(trial)
  expect((await local()).record.versions).toEqual(versions)
})

test('a source refresh or stale confirmation cannot silently discard a local trial or change a new installation', async () => {
  const { host, scope, local, remote, sent } = await setup()
  const a = device()
  const b = device()
  a.use()
  const app = trip()
  const draft = await saveProject(scope, { ...app, versions: [] })
  await changeCopy(host, await local(), 'project', 'start', undefined, signal)
  b.use()
  const record = await restoreCopy(host, await remote('project'), undefined, signal)
  const stale = await local()
  const session = openSession(scope, record)
  const trial = { ...emptyData(), state: { memo: 'local-only' } }
  session.saveTrial(trial)
  await session.flush()
  a.use()
  await saveProject(scope, { ...draft, versions: app.versions })
  await syncChanges(host, id, signal, true)
  const current = await remote('project')
  b.use()
  const changedScope = JSON.stringify([host.server, host.instance, 'bob'])
  const switched: SyncHost = { ...host, api: async <T>(path: string, init?: RequestInit) => {
    const result = await host.api<T>(path, init)
    switched.userId = 'bob'
    switched.scope = changedScope
    return result
  } }
  await expect(restoreCopy(switched, current, undefined, signal)).rejects.toBeInstanceOf(ProjectConflict)
  expect(await getProject(changedScope, id)).toBeUndefined()
  await expect(syncChanges(host, id, signal, true)).rejects.toBeInstanceOf(ProjectConflict)
  await expect(restoreCopy(host, current, stale, signal)).rejects.toBeInstanceOf(ProjectConflict)
  expect(await session.restoreTrial()).toEqual(trial)
  const restored = await restoreCopy(host, current, await local(), signal)
  expect(restored.versions).toEqual(app.versions)
  expect([...b.rows.values()].join()).not.toContain('local-only')
  expect(JSON.stringify(sent)).not.toContain('local-only')
  const old = await local()
  await deleteProject(scope, restored)
  await saveProject(scope, app)
  sent.length = 0
  await expect(changeCopy(host, old, 'project', 'pause', current, signal)).rejects.toBeInstanceOf(ProjectConflict)
  expect(sent).toHaveLength(0)
})

test('conflicting edits and late restores preserve both versions and reject private material before transmission', async () => {
  const { host, scope, local, remote, sent } = await setup()
  const a = device()
  const b = device()
  a.use()
  await saveProject(scope, trip())
  await changeCopy(host, await local(), 'data', 'start', undefined, signal)
  b.use()
  await restoreCopy(host, await remote('data'), undefined, signal)
  const data = () => createProjectData(scope, id, false)
  await data()({ op: 'state.set', args: [{ cost: 50 }] })
  await syncChanges(host, id, signal, true)
  a.use()
  const original = await local()
  await data()({ op: 'state.set', args: [{ cost: 40 }] })
  await expect(syncChanges(host, id, signal, true)).rejects.toThrow('其他设备')
  const current = await remote('data')
  await expect(restoreCopy(host, current, original, signal)).rejects.toThrow()
  expect((await local()).data.value.state).toEqual({ cost: 40 })
  for (const secret of [{ pluginGrants: ['calendar'] }, { user: [{ apiKey: 'key' }] }, { x: 'Bearer hidden' }]) {
    await data()({ op: 'state.set', args: [secret] })
    sent.length = 0
    await expect(changeCopy(host, await local(), 'data', 'update', current, signal)).rejects.toThrow('凭据')
    expect(sent).toHaveLength(0)
  }
  await restoreCopy(host, current, await local(), signal)
  expect((await local()).data.value.state).toEqual({ cost: 50 })
  expect((await getProject(scope, id))?.prompt).toBe('private goal')
})

test('CAS, strict envelopes, account isolation, shared byte limits and bounded replay across pause and clear', async () => {
  const { server, db, host, headers } = await setup()
  const path = syncPath + '/' + id + '/data?instance=' + host.instance
  const value = { kind: 'web', data: emptyData() }
  const first = { requestId: randomUUID(), version: 0, action: 'start', value }
  const call = (body: unknown, auth = headers) => server.app.request(path, { ...jsonPost(body), headers: auth })
  for (const extra of [{ ownerId: 'other' }, { requestId: 'short' }, { version: -1 },
    { value: { ...value, permissions: {} } }, { value: { ...value, data: { ...value.data, state: { credentials: {} } } } },
    { value: { ...value, data: { ...value.data, functions: { x: { huge: 'x'.repeat(70000) } } } } },
    { value: { ...value, data: { ...value.data, state: { ['__proto__']: 'bad' } } } },
    { value: { draft: trip().draft, versions: [] } }]) expect((await call({ ...first, ...extra })).status).toBe(400)
  expect((await call({ ...first, value: 'x'.repeat(3 * 1024 * 1024) })).status).toBe(413)
  expect((await call(first, { ...headers, 'X-Expected-User': 'other' })).status).toBe(401)
  expect((await server.app.request(path + '&version=1', { headers })).status).toBe(404)
  const results = await Promise.all([call(first), call(first)])
  for (const response of results) expect(await response.json()).toEqual({ version: 1, grant: 1 })
  expect((await call({ ...first, value: { ...value, kind: 'plugin' } })).status).toBe(409)
  const { user, headers: admin } = await server.login('admin@example.test')
  const other = { ...admin, 'X-Expected-User': user.id }
  expect((await server.app.request(path + '&version=1', { headers: other })).status).toBe(404)
  expect((await call({ requestId: randomUUID(), version: 1, action: 'pause' }, other)).status).toBe(409)
  const usage = db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?')
  const set = db.prepare('UPDATE light_app_share_usage SET bytes=? WHERE ownerId=?')
  const row = db.prepare('SELECT * FROM light_project_sync').get()!
  for (const [owner, mb] of [[host.userId, 2], ['', 128]] as const) {
    expect(usage.get(owner)?.bytes).toBe(row.bytes)
    set.run(mb * 1024 * 1024, owner)
    const larger = { ...value, data: { ...value.data, files: { a: '花'.repeat(400) } } }
    expect((await call({ ...first, requestId: randomUUID(), version: 1, action: 'update', value: larger })).status).toBe(413)
    expect((await server.app.request(path + '&version=1', { headers })).status).toBe(200)
    expect(db.prepare('SELECT * FROM light_project_sync').get()).toEqual(row)
    set.run(row.bytes, owner)
  }
  for (let version = 1; version < 10; version++) {
    expect((await call({ ...first, requestId: randomUUID(), version, action: 'update' })).status).toBe(200)
  }
  expect((await call(first)).status).toBe(409)
  const clear = { requestId: randomUUID(), version: 11, action: 'clear' }
  expect((await call({ ...clear, version: 10 })).status).toBe(409)
  expect((await call({ requestId: randomUUID(), version: 10, action: 'pause' })).status).toBe(200)
  expect((await call(clear)).status).toBe(200)
  expect((await call(clear)).status).toBe(200)
  expect((await call({ ...first, requestId: randomUUID() })).status).toBe(409)
  expect((await listCopies(host, signal))).toEqual([])
  const deleted = db.prepare('SELECT * FROM light_project_sync').get()!
  expect(deleted).toMatchObject({ value: null, digest: null, version: 12, grant: 0 })
  expect(JSON.parse(String(deleted.receipts)).length).toBeLessThanOrEqual(8)
  expect(usage.get(host.userId)?.bytes).toBe(deleted.bytes)
  db.exec('DELETE FROM auth_session')
  expect((await call(clear)).status).toBe(401)
})

test('同步恢复同版数据后旧页面不能发起插件或函数审批，重开后可正常申请', async () => {
  const { host, scope, local, remote } = await setup()
  device().use()
  const original = await saveProject(scope, trip())
  const review = { modal: undefined, approve: vi.fn(), plugin: vi.fn().mockResolvedValue('ok') }
  const oldPage = applicationCalls(host, id, original.versions[0], review, signal)
  const copiedPage = applicationCalls(host, id, structuredClone(original.versions[0]), review, signal)
  await copiedPage({ op: 'state.get', args: [] })
  const request = { op: 'plugin', args: ['device', 'time'] }
  await changeCopy(host, await local(), 'data', 'start', undefined, signal)
  const restored = await restoreCopy(host, await remote('data'), await local(), signal)
  expect(restored.versions).toEqual(original.versions)
  await expect.soft(oldPage(request)).rejects.toBeInstanceOf(ProjectConflict)
  await expect(copiedPage(request)).rejects.toBeInstanceOf(ProjectConflict)
  await expect(oldPage({ op: 'server', args: ['count'] })).rejects.toBeInstanceOf(ProjectConflict)
  expect.soft(review.plugin).not.toHaveBeenCalled()
  expect(review.approve).not.toHaveBeenCalled()
  const current = applicationCalls(host, id, restored.versions[0], review, signal)
  await expect(current(request)).resolves.toBe('ok')
  expect(review.plugin).toHaveBeenCalledOnce()
  review.plugin.mockImplementationOnce(async () => {
    await restoreCopy(host, await remote('data'), await local(), signal)
    return 'late result'
  })
  await expect(current(request)).rejects.toBeInstanceOf(ProjectConflict)
})

test('old installs require reviewed, version-bound state and receipts before switching locally', async () => {
  const { host, scope, db, sent, local } = await setup()
  const old = device()
  old.use()
  const record = await saveProject(scope, trip())
  const key = [...old.rows.keys()].find(name => name.endsWith(id))!
  const stored = JSON.parse(old.rows.get(key)!)
  delete stored.data.localFunctions
  old.rows.set(key, JSON.stringify(stored))
  const receipts = [{ requestId: randomUUID(), digest: 'a'.repeat(64), result: 8 }]
  db.prepare('INSERT INTO light_project_functions VALUES (?,?,?,?,?,?,?)')
    .run(host.userId, id, 'count', 'v1', '{"count":8}', JSON.stringify(receipts), 320)
  const review = { modal: undefined, approve: vi.fn(), plugin: vi.fn() }
  const call = applicationCalls(host, id, record.versions[0], review, signal)
  await expect(call({ op: 'server', args: ['count', null] })).rejects.toThrow('核对旧函数')
  expect(sent).toHaveLength(0)
  const prior = await reviewLegacy(host, id, signal)
  expect(prior.functions[0].receipts).toEqual(receipts)
  db.exec("UPDATE light_project_functions SET revision='v2'")
  await expect(migrateFunctions(host, record, prior.version, signal)).rejects.toThrow()
  const reviewed = await reviewLegacy(host, id, signal)
  await migrateFunctions(host, record, reviewed.version, signal)
  await expect(migrateFunctions(host, record, reviewed.version, signal)).rejects.toThrow()
  expect((await local()).data.value.functions).toEqual({ count: { count: 8 } })
  expect(sent.every(item => !item.body)).toBe(true)
  expect((await reviewLegacy(host, id, signal)).functions[0].receipts).toEqual(receipts)
})
