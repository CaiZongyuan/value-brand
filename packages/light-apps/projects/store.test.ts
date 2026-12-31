// @vitest-environment jsdom
import { BroadcastChannel, locks } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { projectLimits, type Project, type ProjectRecord } from './contract.ts'
import { createProjectData, emptyData } from './data.ts'
import { applicationCalls } from './operations.ts'
import { openSession } from './session.ts'
import {
  deleteProject, exportProject, getProject, importProject, listProjects, ProjectConflict, saveProject, subscribeProjects,
} from './store.ts'

const scope = JSON.stringify(['https://example.test', '实例', 'alice'])
const personal = 'personal:' + scope
const draft: Project = {
  format: 1, kind: 'web', title: '账本', entry: 'index.html', files: { 'index.html': '<output>0</output>' },
  dependencies: { dayjs: '1.11.10' }, functions: {}, tests: [],
}
const lock = { dayjs: { version: '1.11.10', integrity: 'sha512-example' } }
const initial: ProjectRecord = {
  id: 'a:b', revision: 0, updatedAt: 0, draft, prompt: '按月汇总',
  turns: [{ request: '做个账本', startedAt: 1, status: 'ready', steps: ['生成', '测试'], characters: 800, version: 1 }],
  versions: [{ number: 1, createdAt: 2, project: draft, lock }],
}

function sdk(account = scope, id = initial.id, preview = false) {
  const call = createProjectData(account, id, preview)
  return (op: string, ...args: unknown[]) => call({ op, args })
}

function openPage(record: ProjectRecord) {
  const review = { modal: undefined, approve: vi.fn(), plugin: vi.fn() }
  const call = applicationCalls({ scope }, record.id, record.versions.at(-1)!, review, new AbortController().signal)
  return (op: string, ...args: unknown[]) => call({ op, args })
}

// jsdom has no IndexedDB. Run each transaction's ordered reads and staged writes as one microtask.
function indexedStore() {
  const rows = new Map<string, unknown>()
  let created = false
  let failWrite = false
  const db = {
    close: vi.fn(),
    createObjectStore() { created = true },
    transaction(_name: string, mode: string) {
      const reads: (() => void)[] = []
      const writes: (() => void)[] = []
      let aborted = false
      function read(load: () => unknown) {
        const request = { result: undefined as unknown, onsuccess() {} }
        reads.push(() => {
          request.result = structuredClone(load())
          request.onsuccess()
        })
        return request
      }
      const store = {
        get: (key: string[]) => read(() => rows.get(JSON.stringify(key))),
        getAll: ({ lower }: { lower: string[] }) => read(() => [...rows].filter(([key]) =>
          lower.every((part, index) => JSON.parse(key)[index] === part)).map(([, value]) => value)),
        put(value: unknown, key: string[]) {
          if (mode !== 'readwrite') throw new Error('readonly')
          writes.push(() => rows.set(JSON.stringify(key), structuredClone(value)))
        },
        delete(key: string[]) {
          if (mode !== 'readwrite') throw new Error('readonly')
          writes.push(() => rows.delete(JSON.stringify(key)))
        },
      }
      const tx = { objectStore: () => store, abort() { aborted = true }, onabort() {}, oncomplete() {} }
      queueMicrotask(() => {
        for (const action of reads) action()
        if (aborted || (writes.length && failWrite)) {
          failWrite = false
          tx.onabort()
        } else {
          for (const action of writes) action()
          tx.oncomplete()
        }
      })
      return tx
    },
  }
  const open = vi.fn(() => {
    const request = { result: db, onsuccess() {}, onupgradeneeded() {} }
    queueMicrotask(() => {
      if (!created) request.onupgradeneeded()
      request.onsuccess()
    })
    return request
  })
  vi.stubGlobal('indexedDB', { open })
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string[]) => ({ lower }) })
  return { open, close: db.close, rows, abortNextWrite() { failWrite = true } }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe.each(['IndexedDB', 'localStorage'])('%s', backend => {
  beforeEach(() => {
    if (backend === 'IndexedDB') indexedStore()
    else vi.stubGlobal('navigator', { locks })
  })

  test('保存未写完的草稿，记录按账号分区、按更新时间排序，提交前固定输入', async () => {
    const empty = { ...initial, draft: { ...draft, files: {} }, versions: [], turns: [] }
    const first = await saveProject(scope, empty)
    expect(first.revision).toBe(1)
    const second = await saveProject(scope, { ...initial, id: 'other' })
    vi.spyOn(Date, 'now').mockReturnValue(second.updatedAt + 5)
    const next = { ...first, draft: { ...draft, files: { 'index.html': '' } } }
    const pending = saveProject(scope, next)
    next.draft.files['index.html'] = '修改'
    const saved = await pending
    expect(saved.draft.files).toEqual({ 'index.html': '' })
    const latest = await saveProject(scope, saved)
    expect(latest.updatedAt).toBeGreaterThan(saved.updatedAt)
    expect(latest.revision).toBe(3)
    expect(await listProjects(scope)).toEqual([latest, second])
    expect(await getProject(personal, latest.id)).toBeUndefined()
    await expect(listProjects(' ')).rejects.toThrow()
    await expect(getProject(scope, '')).rejects.toThrow()
    if (backend === 'IndexedDB') expect(Object.values(localStorage).join()).not.toContain(draft.title)
  })

  test('同号并发只接受一次提交，旧修订不能保存、删除、导出或复活，成功后才通知', async () => {
    const notify = vi.fn()
    const stop = subscribeProjects(scope, notify)
    try {
      await saveProject(personal, initial)
      const first = await saveProject(scope, initial)
      await expect(saveProject(scope, initial)).rejects.toBeInstanceOf(ProjectConflict)
      const pending = saveProject(scope, { ...first, prompt: '新版' })
      await expect(saveProject(scope, first)).rejects.toBeInstanceOf(ProjectConflict)
      const latest = await pending
      await expect(deleteProject(scope, first)).rejects.toBeInstanceOf(ProjectConflict)
      await expect(exportProject(scope, first)).rejects.toBeInstanceOf(ProjectConflict)
      expect(await getProject(scope, first.id)).toEqual(latest)
      await deleteProject(scope, latest)
      await expect(saveProject(scope, latest)).rejects.toBeInstanceOf(ProjectConflict)
      expect(await listProjects(scope)).toEqual([])
      expect(notify).toHaveBeenCalledTimes(3)
    } finally { stop() }
    await saveProject(scope, { ...initial, id: 'other' })
    expect(notify).toHaveBeenCalledTimes(3)
  })

  test('试用独立于同名工程和其他身份，同号重建拒绝旧窗口，首次保存保留已有的业务数据', async () => {
    const unsaved = { ...initial, versions: [], turns: [] }
    const record = await saveProject(scope, unsaved)
    const other = await saveProject(scope, { ...unsaved, id: 'same-title' })
    const session = openSession(scope, record)
    const trial = { ...emptyData(), state: { n: 7 }, files: { 'memo.txt': '本机试用' } }
    session.saveTrial(trial)
    await session.flush()
    expect(await openSession(scope, record).restoreTrial()).toEqual(trial)
    expect(await openSession(scope, other).restoreTrial()).toBeUndefined()
    for (const account of [personal, JSON.stringify(['https://example.test', '实例', 'bob']), JSON.stringify(['https://example.test', '另一个实例', 'alice'])]) {
      const separate = await saveProject(account, unsaved)
      expect(await openSession(account, separate).restoreTrial()).toBeUndefined()
    }
    expect(await sdk()('state.get')).toEqual({})
    await sdk()('db.put', 'cost', 'old', 25)
    const published = await saveProject(scope, { ...record, versions: initial.versions })
    expect(JSON.parse(await exportProject(scope, published)).data).toEqual({ ...emptyData(), tables: { cost: { old: 25 } } })
    const pending = openSession(scope, other)
    pending.saveTrial(trial)
    await pending.flush()
    await deleteProject(scope, other)
    const replacement = await saveProject(scope, { ...unsaved, id: other.id })
    pending.saveTrial(trial)
    await pending.flush()
    expect(pending.read().storageError).toBeTruthy()
    expect(await openSession(scope, replacement).restoreTrial()).toBeUndefined()
    expect(Object.values(localStorage).join()).not.toContain('本机试用')
  })

  test('数据库、状态和文件按工程隔离，多个实例并发写入保留各自结果，发布沿用数据，删除后拒绝旧调用', async () => {
    const first = await saveProject(scope, initial)
    const one = sdk()
    const two = sdk()
    const other = sdk(scope, 'other')
    await saveProject(scope, { ...initial, id: 'other' })
    await saveProject(personal, initial)
    const input = { list: [1, 2, 3] }
    const pending = one('state.set', input)
    input.list.length = 0
    await Promise.all([pending, two('db.put', '旅行', 'a', 0), one('db.put', '旅行', 'b', { cost: 200 }),
      two('files.write', 'notes/清单.txt', ''), one('files.write', 'log.txt', '日志')])
    expect(await two('db.list', '旅行')).toEqual([{ key: 'a', value: 0 }, { key: 'b', value: { cost: 200 } }])
    expect(await one('files.list')).toEqual(['notes/清单.txt', 'log.txt'])
    expect(await two('files.read', 'notes/清单.txt')).toBe('')
    expect(await one('db.get', '旅行', 'a')).toBe(0)
    expect(await getProject(scope, first.id)).toEqual(first)
    const next = await saveProject(scope, { ...first, versions: [...first.versions, { ...first.versions[0], number: 2 }] })
    const state = await sdk()('state.get') as { list: number[] }
    state.list.pop()
    expect(await one('state.get')).toEqual({ list: [1, 2, 3] })
    for (const read of [other, sdk(personal), sdk(scope, first.id, true)]) {
      expect(await read('db.list', '旅行')).toEqual([])
      expect(await read('state.get')).toEqual({})
      expect(await read('files.list')).toEqual([])
    }
    await two('db.delete', '旅行', 'a')
    await one('files.remove', 'log.txt')
    expect(await one('db.get', '旅行', 'a')).toBeNull()
    expect(await two('files.read', 'log.txt')).toBeNull()
    await deleteProject(scope, next)
    await expect(one('state.get')).rejects.toBeInstanceOf(ProjectConflict)
    await expect(two('files.write', 'again', 'x')).rejects.toBeInstanceOf(ProjectConflict)
    await expect(sdk()('db.put', '旅行', 'a', 7)).rejects.toBeInstanceOf(ProjectConflict)
    expect(await other('state.get')).toEqual({})
    const replacement = await saveProject(scope, initial)
    expect(replacement.revision).toBeGreaterThan(next.revision)
    await expect(saveProject(scope, first)).rejects.toBeInstanceOf(ProjectConflict)
    await expect(one('state.get')).rejects.toBeInstanceOf(ProjectConflict)
    await expect(two('db.put', '旅行', 'a', 1)).rejects.toBeInstanceOf(ProjectConflict)
    expect(await sdk()('db.list', '旅行')).toEqual([])
    expect(await sdk()('state.get')).toEqual({})
  })

  test('另一窗口发布新版后，旧页面不能覆盖新版本的账本', async () => {
    const first = await saveProject(scope, initial)
    const oldPage = openPage(first)
    await oldPage('state.set', { total: 68.5 })
    const second = await saveProject(scope, { ...first, versions: [...first.versions, { ...first.versions[0], number: 2 }] })
    const newPage = openPage(second)
    await newPage('state.set', { total: 80, people: 2 })
    await expect.soft(oldPage('state.set', { total: 68.5 })).rejects.toBeInstanceOf(ProjectConflict)
    await expect(oldPage('db.put', 'cost', 'taxi', 11.5)).rejects.toBeInstanceOf(ProjectConflict)
    await expect(oldPage('files.write', 'receipt.txt', '旧票据')).rejects.toBeInstanceOf(ProjectConflict)
    await expect(oldPage('state.get')).rejects.toBeInstanceOf(ProjectConflict)
    expect(await newPage('state.get')).toEqual({ total: 80, people: 2 })
    expect(await newPage('db.list', 'cost')).toEqual([])
    expect(await newPage('files.list')).toEqual([])
  })

  test('编辑草稿期间正式页仍能写入，同号同版重装后尚未调用的旧页面也失效', async () => {
    const first = await saveProject(scope, initial)
    const active = openPage(first)
    const idle = openPage((await getProject(scope, first.id))!)
    const edited = await saveProject(scope, { ...first, prompt: '追加要求' })
    await active('db.put', 'cost', 'lunch', 68.5)
    expect(await openPage(edited)('db.get', 'cost', 'lunch')).toBe(68.5)
    await deleteProject(scope, edited)
    const replacement = await saveProject(scope, initial)
    await expect(active('db.delete', 'cost', 'lunch')).rejects.toBeInstanceOf(ProjectConflict)
    await expect(idle('files.write', 'memo.txt', '旧窗口')).rejects.toBeInstanceOf(ProjectConflict)
    expect(await openPage(replacement)('files.list')).toEqual([])
  })

  test('导出版本、依赖锁、开发记录和本机数据，跨分区重复导入各自获得新 ID', async () => {
    const first = await saveProject(scope, initial)
    const app = sdk()
    await app('state.set', { plugin: true })
    await app('db.put', 'cost', '1', [120])
    await app('files.write', '收据.txt', '发票')
    const host = { ...first, credentials: { token: 'secret' }, grants: ['calendar'], scope }
    const raw = await exportProject(scope, host)
    expect(JSON.parse(raw)).toEqual({
      type: 'fioly-project', version: 1, draft, prompt: first.prompt, versions: first.versions, turns: first.turns,
      data: { state: { plugin: true }, tables: { cost: { 1: [120] } }, files: { '收据.txt': '发票' } },
    })
    const a = await importProject(personal, raw)
    const b = await importProject(personal, raw)
    expect(new Set([a.id, b.id, first.id]).size).toBe(3)
    expect(a.revision).toBe(1)
    expect(await exportProject(personal, a)).toBe(raw)
    await sdk(personal, a.id)('state.set', { plugin: false })
    expect(await sdk(personal, b.id)('state.get')).toEqual({ plugin: true })
    expect(await app('state.get')).toEqual({ plugin: true })
  })

  test('累计数据按 UTF-8 计量，超限回滚后仍能重试', async () => {
    await saveProject(scope, initial)
    const app = sdk()
    const bytes = Buffer.byteLength(JSON.stringify({ state: {}, tables: {}, files: { a: '🌸' } }))
    const text = 'x'.repeat(projectLimits.dataBytes - bytes) + '🌸'
    await app('files.write', 'a', text)
    await expect(app('state.set', { updated: true })).rejects.toThrow()
    expect(await app('state.get')).toEqual({})
    expect(await app('files.read', 'a')).toBe(text)
    await app('files.remove', 'a')
    await app('state.set', { updated: true })
    expect(await app('state.get')).toEqual({ updated: true })
  })
})

test('只接受受限工程元数据和可还原的备份，拒绝授权字段、原型键、越界历史和伪造依赖锁', async () => {
  const project = await saveProject(scope, initial)
  const backup = JSON.parse(await exportProject(scope, project))
  const version = project.versions[0]
  const turn = project.turns[0]
  const malformed = [
    { prompt: 1 }, { draft: { ...draft, files: { '../outside': 'a' } } }, { draft: { ...draft, credentials: {} } },
    { turns: [{ ...turn, status: 'unknown' }] }, { turns: [{ ...turn, characters: -1 }] },
    { turns: Array(projectLimits.turns + 1).fill(turn) }, { versions: [version, version] },
    { versions: Array.from({ length: projectLimits.versions + 1 }, (_, i) => ({ ...version, number: i + 1 })) },
    { versions: [{ ...version, project: { ...draft, files: {} } }] }, { versions: [{ ...version, lock: {} }] },
    { versions: [{ ...version, lock: { dayjs: { ...lock.dayjs, version: '1.0.0' } } }] },
  ]
  for (const patch of malformed) {
    await expect(saveProject(scope, { ...project, ...patch } as ProjectRecord)).rejects.toThrow()
  }
  for (const patch of [
    ...malformed, { type: 'other' }, { version: 2 }, { revision: 1 }, { id: 'host' }, { credentials: {} },
    { scope }, { grants: [] }, { data: { ...backup.data, permissions: [] } },
    { data: { ...backup.data, files: { '../external': 'a' } } }, { data: { ...backup.data, tables: { a: [] } } },
    { data: { ...backup.data, state: { a: [{ ['__proto__']: {} }] } } },
    { data: { ...backup.data, state: { text: '字'.repeat(projectLimits.dataBytes / 2) } } },
  ]) await expect(importProject(scope, JSON.stringify({ ...backup, ...patch }))).rejects.toThrow('工程文件')
  expect(await listProjects(scope)).toEqual([project])
})

test('IndexedDB 提交中止时整份回滚，重试后通知，后端丢失时阻止分叉', async () => {
  const db = indexedStore()
  const project = await saveProject(scope, initial)
  await sdk()('files.write', 'a', 'text')
  const raw = await exportProject(scope, project)
  const notify = vi.fn()
  const stop = subscribeProjects(scope, notify)
  try {
    db.abortNextWrite()
    await expect(importProject(scope, raw)).rejects.toThrow('本机工程')
    db.abortNextWrite()
    await expect(deleteProject(scope, project)).rejects.toThrow('本机工程')
    expect(notify).not.toHaveBeenCalled()
    expect(await exportProject(scope, project)).toBe(raw)
    await deleteProject(scope, project)
    expect([...db.rows.values()]).toEqual([project.revision])
    expect(notify).toHaveBeenCalledOnce()
    expect(db.open.mock.calls.length).toBe(db.close.mock.calls.length)
    vi.stubGlobal('indexedDB', undefined)
    await expect(saveProject(scope, initial)).rejects.toThrow('本机工程')
    expect(Object.values(localStorage).join()).not.toContain(draft.title)
  } finally { stop() }
})

test('IndexedDB 首次发布与移除试用在同一事务，崩溃后从原草稿重试', async () => {
  const db = indexedStore()
  const draft = await saveProject(scope, { ...initial, versions: [], turns: [] })
  const session = openSession(scope, draft)
  const trial = { ...emptyData(), state: { amount: 9 } }
  session.saveTrial(trial)
  await session.flush()
  const key = JSON.stringify([scope, 'trial', draft.id])
  expect(db.rows.get(key)).toMatchObject({ value: trial })
  const publish = () => saveProject(scope, { ...draft, versions: initial.versions })
  db.abortNextWrite()
  await expect(publish()).rejects.toThrow('本机工程')
  expect(await getProject(scope, draft.id)).toEqual(draft)
  expect(await sdk()('state.get')).toEqual({})
  expect(await openSession(scope, draft).restoreTrial()).toEqual(trial)
  const saved = await publish()
  expect(db.rows.has(key)).toBe(false)
  expect(await sdk()('state.get')).toEqual(trial.state)
  await deleteProject(scope, saved)
  const reused = await saveProject(scope, { ...initial, versions: [], turns: [] })
  const next = openSession(scope, reused)
  next.saveTrial(trial)
  await next.flush()
  await deleteProject(scope, reused)
  expect([...db.rows.values()]).toEqual([reused.revision])
})

test('回退存储固定后端，空间不足和损坏记录都保留原件', async () => {
  const project = await saveProject(scope, initial)
  const db = indexedStore()
  const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota') })
  await expect(sdk()('state.set', { x: 1 })).rejects.toThrow()
  denied.mockRestore()
  expect(await sdk()('state.get')).toEqual({})
  expect(db.open).not.toHaveBeenCalled()
  const key = Object.keys(localStorage).find(key => key.endsWith(project.id))!
  localStorage.setItem(key, '{')
  await expect(saveProject(scope, project)).rejects.toThrow()
  expect(localStorage.getItem(key)).toBe('{')
})

test('跨标签只广播对应分区的已提交修订', async () => {
  vi.stubGlobal('BroadcastChannel', BroadcastChannel)
  vi.resetModules()
  const other = await import('./store.ts')
  const here = vi.fn()
  const there = vi.fn()
  const stop = subscribeProjects(scope, here)
  const stopOther = other.subscribeProjects(scope, there)
  try {
    await saveProject(personal, initial)
    const saved = await saveProject(scope, initial)
    await vi.waitFor(() => expect(there).toHaveBeenCalledOnce())
    expect(here).toHaveBeenCalledOnce()
    await other.deleteProject(scope, saved)
    await vi.waitFor(() => expect(here).toHaveBeenCalledTimes(2))
    expect(there).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    stopOther()
  }
})
