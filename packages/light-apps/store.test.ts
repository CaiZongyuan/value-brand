// @vitest-environment jsdom
import { BroadcastChannel, locks } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  deleteList, discardTemporaryLists, exportList, importList, listApps, ListConflict, listLimits, listSize, openList, saveList, subscribeLists,
} from './store'

const scope = JSON.stringify(['https://example.test', '实例一', 'alice'])
const source = '话题/京都:第 2 条#🧳'
const seed = { title: '京都五日', items: ['护照', '雨伞'] }

// jsdom has no IndexedDB. Stage the write until commit and run each read against the latest committed data.
function indexedStore() {
  const rows = new Map<string, unknown>()
  const close = vi.fn()
  let indexKey = ''
  let failCommit = false
  const db = {
    close,
    createObjectStore() {
      return { createIndex(_name: string, key: string) { indexKey = key } }
    },
    transaction(_name: string, mode: string) {
      let commit: (() => void) | undefined
      let aborted = false
      function read(load: () => unknown) {
        const request = { result: undefined as unknown, onsuccess() {} }
        queueMicrotask(() => {
          request.result = structuredClone(load())
          request.onsuccess()
          if (aborted || (commit && failCommit)) {
            failCommit = false
            tx.onabort()
          } else {
            commit?.()
            tx.oncomplete()
          }
        })
        return request
      }
      const store = {
        get: (key: string[]) => read(() => rows.get(JSON.stringify(key))),
        getAll: (range: { lower: string[] }) => read(() => [...rows.entries()]
          .filter(([key]) => JSON.parse(key)[0] === range.lower[0]).map(([, value]) => value)),
        put(value: unknown, key: string[]) {
          if (mode !== 'readwrite') throw new Error('readonly')
          commit = () => rows.set(JSON.stringify(key), structuredClone(value))
        },
        index: () => ({
          getAll: (scope: string) => read(() => [...rows.values()].filter(row =>
            (row as Record<string, unknown>)[indexKey] === scope)),
        }),
      }
      const tx = { objectStore: () => store, abort() { aborted = true }, onabort() {}, oncomplete() {} }
      return tx
    },
  }
  const open = vi.fn(() => {
    const request = { result: db, onsuccess() {}, onupgradeneeded() {} }
    queueMicrotask(() => {
      if (!indexKey) request.onupgradeneeded()
      request.onsuccess()
    })
    return request
  })
  vi.stubGlobal('indexedDB', { open })
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string[]) => ({ lower }) })
  return { open, close, abortNextWrite() { failCommit = true } }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe.each(['IndexedDB', 'localStorage'])('%s', backend => {
  beforeEach(() => {
    if (backend === 'IndexedDB') indexedStore()
    else vi.stubGlobal('navigator', { locks })
  })

  test('临时清单恢复勾选、输入和草稿，重复保存后只有一份应用', async () => {
    expect(await openList(scope, source)).toBeUndefined()
    const [initial, again] = await Promise.all([openList(scope, source, seed), openList(scope, source, seed)])
    expect.assert(initial)
    expect(initial).toMatchObject({ id: source, saved: false, draft: '', revision: 1 })
    expect(again).toEqual(initial)
    const edited = await saveList(scope, {
      ...initial, draft: '  充电', items: [
        { ...initial.items[0], checked: true }, { id: '新项目', text: '手表', checked: false },
      ],
    })
    expect(edited.revision).toBe(initial.revision + 1)
    expect(edited.updatedAt).toBeGreaterThan(initial.updatedAt)
    expect(await listApps(scope)).toEqual([])
    const reopened = await openList(scope, source, { title: '重试', items: [] })
    expect(reopened).toEqual(edited)
    const promoted = await saveList(scope, { ...reopened!, saved: true })
    const saved = await saveList(scope, promoted)
    expect(await openList(scope, source, seed)).toEqual(saved)
    expect(await listApps(scope)).toEqual([saved])
  })

  test('并发编辑只提交一次，旧窗口无法删除新版本、复活已删清单或覆盖同源重建', async () => {
    const initial = (await openList(scope, source, seed))!
    const first = saveList(scope, { ...initial, draft: '甲', saved: true })
    const second = saveList(scope, { ...initial, draft: '乙' })
    await expect(second).rejects.toBeInstanceOf(ListConflict)
    const current = await first
    expect(await openList(scope, source)).toEqual(current)
    await expect(deleteList(scope, source, initial.revision)).rejects.toBeInstanceOf(ListConflict)
    await deleteList(scope, source, current.revision)
    expect(await openList(scope, source)).toBeUndefined()
    expect(await listApps(scope)).toEqual([])
    await expect(saveList(scope, current)).rejects.toBeInstanceOf(ListConflict)
    const fresh = (await openList(scope, source, seed))!
    expect(fresh.revision).toBeGreaterThan(current.revision)
    await expect(saveList(scope, initial)).rejects.toBeInstanceOf(ListConflict)
    await expect(deleteList(scope, source, current.revision)).rejects.toBeInstanceOf(ListConflict)
    expect(await openList(scope, source)).toEqual(fresh)
  })

  test('同名清单按不透明分区和来源隔离，保留标点、Unicode 和边界长度', async () => {
    const keys = [['个人', 'a:b'], ['个人:a', 'b'], ['个人', '__proto__'], ['个人', '🌷'.repeat(1024)], [scope, 'a:b']]
    const saved = await Promise.all(keys.map(async ([account, id], index) => {
      const list = (await openList(account, id, seed))!
      return saveList(account, { ...list, saved: true, draft: String(index) })
    }))
    expect(await listApps('个人')).toEqual(expect.arrayContaining([saved[0], saved[2], saved[3]]))
    expect(await listApps('个人')).toHaveLength(3)
    expect(await listApps('个人:a')).toEqual([saved[1]])
    expect(await listApps(scope)).toEqual([saved[4]])
    expect(await openList('其他实例', 'a:b')).toBeUndefined()
    await expect(openList(scope, 'a'.repeat(1025), seed)).rejects.toThrow()
    await expect(openList(scope, '', seed)).rejects.toThrow()
    await expect(listApps('')).rejects.toThrow()
  })

  test('导出含勾选和草稿，去掉所有标识，导入时分配独立副本', async () => {
    const list = (await openList(scope, source, seed))!
    list.items[0].checked = true
    list.draft = '手帕🧺'
    expect(listSize(list)).toBe(Buffer.byteLength(JSON.stringify(list)))
    const raw = exportList(list)
    expect(JSON.parse(raw)).toEqual({
      type: 'fioly-list', version: 1, title: seed.title, draft: list.draft,
      items: [{ text: '护照', checked: true }, { text: '雨伞', checked: false }],
    })
    const one = await importList('个人', raw)
    const two = await importList('个人', raw)
    expect(one.id).not.toBe(source)
    expect(one.id).not.toBe(two.id)
    expect(one.items[0].id).not.toBe(list.items[0].id)
    expect(exportList(one)).toBe(raw)
    expect(await listApps(scope)).toEqual([])
    expect(await listApps('个人')).toHaveLength(2)
    const latest = await saveList('个人', { ...two, title: '另一份' })
    expect(await listApps('个人')).toEqual([latest, one])
  })

  test('清除个人对话后仅删除对应分区的临时记录，已保存的应用仍可使用', async () => {
    const temp = (await openList(scope, 'draft', seed))!
    const keep = (await openList(scope, source, seed))!
    await saveList(scope, { ...keep, saved: true })
    await openList('another', 'draft', seed)
    await discardTemporaryLists(scope)
    expect(await openList(scope, 'draft')).toBeUndefined()
    await expect(saveList(scope, temp)).rejects.toBeInstanceOf(ListConflict)
    expect(await listApps(scope)).toHaveLength(1)
    expect(await openList('another', 'draft')).toBeDefined()
  })

  test('编辑其他清单不会唤醒当前编辑器', async () => {
    const changes = vi.fn()
    const unsubscribe = subscribeLists(scope, changes, source)
    await openList(scope, 'other', seed)
    expect(changes).not.toHaveBeenCalled()
    await openList(scope, source, seed)
    expect(changes).toHaveBeenCalledOnce()
    unsubscribe()
  })

  test('本页仅在所属分区的写入成功后通知，支持取消订阅', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeLists(scope, listener)
    const list = (await openList(scope, source, seed))!
    await openList('个人', source, seed)
    await openList(scope, source, seed)
    await listApps(scope)
    expect(listener).toHaveBeenCalledTimes(1)
    const edited = await saveList(scope, { ...list, saved: true })
    await expect(saveList(scope, list)).rejects.toBeInstanceOf(ListConflict)
    expect(listener).toHaveBeenCalledTimes(2)
    await deleteList(scope, source, edited.revision)
    expect(listener).toHaveBeenCalledTimes(3)
    unsubscribe()
    await importList(scope, exportList(edited))
    expect(listener).toHaveBeenCalledTimes(3)
  })
})

test('严格拒绝无效版本、未知字段、身份、超限和错误类型，保留本机原件', async () => {
  const original = (await openList(scope, source, seed))!
  const backup = JSON.parse(exportList(original))
  const invalid = [
    { version: '1' }, { version: 2 }, { type: 'other' }, { scope }, { id: source }, { saved: true },
    { title: '  ' }, { title: '字'.repeat(listLimits.title + 1) }, { draft: '字'.repeat(listLimits.item + 1) },
    { items: Array(listLimits.count + 1).fill(backup.items[0]) }, { items: [null] }, { items: ['护照'] },
    { items: [{ text: '护照', checked: 1 }] }, { items: [{ text: '护照', checked: false, id: 'external' }] },
    { items: [{ text: ' ', checked: true }] }, { items: [{ text: '字'.repeat(listLimits.item + 1), checked: true }] },
  ]
  for (const raw of ['{', 'null', '{}', ...invalid.map(change => JSON.stringify({ ...backup, ...change }))]) {
    await expect(importList(scope, raw)).rejects.toThrow('清单文件')
  }
  await expect(saveList(scope, { ...original, items: [original.items[0], original.items[0]] })).rejects.toThrow()
  await expect(openList(scope, 'invalid', { title: '', items: [] })).rejects.toThrow('内容无效')
  expect(await openList(scope, source)).toEqual(original)
  expect(await listApps(scope)).toEqual([])
})

test('IndexedDB 提交中止时报告错误，原件可读，重试成功后才通知', async () => {
  const db = indexedStore()
  const list = (await openList(scope, source, seed))!
  const listener = vi.fn()
  const unsubscribe = subscribeLists(scope, listener)
  db.abortNextWrite()
  await expect(saveList(scope, { ...list, draft: '新内容' })).rejects.toThrow('本机清单')
  expect(listener).not.toHaveBeenCalled()
  expect(await openList(scope, source)).toEqual(list)
  await saveList(scope, list)
  expect(listener).toHaveBeenCalledTimes(1)
  unsubscribe()
  expect(db.close).toHaveBeenCalledTimes(db.open.mock.calls.length)
  vi.stubGlobal('indexedDB', undefined)
  await expect(openList(scope, source, seed)).rejects.toThrow('本机清单')
})

test('IndexedDB 打开受阻会报错，迟到的连接会关闭', async () => {
  const close = vi.fn()
  vi.stubGlobal('indexedDB', {
    open() {
      const request = { result: { close }, onblocked() {}, onsuccess() {} }
      queueMicrotask(() => {
        request.onblocked()
        request.onsuccess()
      })
      return request
    },
  })
  await expect(openList(scope, source, seed)).rejects.toThrow('本机清单')
  expect(close).toHaveBeenCalledOnce()
  expect(Object.values(localStorage).join()).not.toContain(seed.title)
})

test('存储不可用、配额不足和损坏均显式报错，恢复后继续使用原先的本机存储', async () => {
  const list = (await openList(scope, source, seed))!
  const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota') })
  await expect(saveList(scope, list)).rejects.toThrow('本机清单')
  denied.mockRestore()
  const db = indexedStore()
  expect(await openList(scope, source)).toEqual(list)
  expect(db.open).not.toHaveBeenCalled()
  const key = Object.keys(localStorage).find(key => key.endsWith(source))!
  localStorage.setItem(key, '{')
  await expect(openList(scope, source, seed)).rejects.toThrow('本机清单')
  expect(localStorage.getItem(key)).toBe('{')
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('localStorage', undefined)
  await expect(listApps(scope)).rejects.toThrow('本机清单')
})

test('不同窗口用广播通知对应分区，同页没有重复回调', async () => {
  vi.stubGlobal('BroadcastChannel', BroadcastChannel)
  vi.resetModules()
  const other = await import('./store')
  const here = vi.fn()
  const there = vi.fn()
  const unsubscribe = subscribeLists(scope, here)
  const stop = other.subscribeLists(scope, there)
  try {
    await other.openList('个人', source, seed)
    await other.openList(scope, source, seed)
    await vi.waitFor(() => expect(here).toHaveBeenCalledTimes(1))
    expect(there).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
    stop()
  }
})

test('缺少广播通道时按分区监听其他窗口的存储事件', async () => {
  await openList(scope, source, seed)
  const key = Object.keys(localStorage).find(key => key.endsWith(source))!
  const event = new StorageEvent('storage', { key, newValue: localStorage.getItem(key) })
  const listener = vi.fn()
  const other = vi.fn()
  const stop = subscribeLists(scope, listener)
  const stopOther = subscribeLists('个人', other)
  window.dispatchEvent(event)
  stop()
  stopOther()
  window.dispatchEvent(event)
  expect(listener).toHaveBeenCalledOnce()
  expect(other).not.toHaveBeenCalled()
})
