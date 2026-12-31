// @vitest-environment jsdom
import { BroadcastChannel, locks } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  exportWidget, getWidget, importWidget, listWidgets, publishWidget, removeWidget, saveWidgetState,
  subscribeWidgets, WidgetConflict,
} from './store.ts'
import { widgetLimits, type Widget } from './types.ts'

const scope = JSON.stringify(['https://example.test', '实例一', 'alice'])
const personal = 'vb.personal:' + scope
const source = { title: '旅行预算', html: '<title>旅行预算</title><output data-bind="total"></output>' }
const state = { total: 240, trips: [{ city: '京都', confirmed: false, notes: null }] }

function create(account = scope) {
  return publishWidget(account, undefined, source, '算一下预算', state)
}

// jsdom has no IndexedDB. Each transaction reads the previous commit and stages one put or delete.
function indexedStore() {
  const rows = new Map<string, Widget>()
  const close = vi.fn()
  let created = false
  let failWrite = false
  const db = {
    close,
    createObjectStore() { created = true },
    transaction(_name: string, mode: string) {
      let commit: (() => void) | undefined
      let aborted = false
      function read(load: () => unknown) {
        const request = { result: undefined as unknown, onsuccess() {} }
        queueMicrotask(() => {
          request.result = structuredClone(load())
          request.onsuccess()
          if (aborted || (commit && failWrite)) {
            failWrite = false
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
        put(value: Widget, key: string[]) {
          if (mode !== 'readwrite') throw new Error('readonly')
          commit = () => rows.set(JSON.stringify(key), structuredClone(value))
        },
        delete(key: string[]) {
          if (mode !== 'readwrite') throw new Error('readonly')
          commit = () => rows.delete(JSON.stringify(key))
        },
      }
      const tx = { objectStore: () => store, abort() { aborted = true }, onabort() {}, oncomplete() {} }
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
  return { open, close, abortNextWrite() { failWrite = true } }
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

  test('同名应用按实例、账号和个人模式隔离，切换外观后按更新时间重开', async () => {
    const accounts = [scope, personal, JSON.stringify(['https://example.test', '实例二', 'alice']),
      JSON.stringify(['https://example.test', '实例一', 'bob']), '个人:"京都"', '个人']
    const widgets = await Promise.all(accounts.map(create))
    const first = widgets[0]
    localStorage.setItem('vb-theme', 'dark')
    localStorage.setItem('vb-preset', 'garden')
    for (const [index, account] of accounts.entries()) {
      expect(await listWidgets(account)).toEqual([widgets[index]])
      if (account !== scope) expect(await getWidget(account, first.id)).toBeUndefined()
    }
    await expect(saveWidgetState(personal, first, {})).rejects.toBeInstanceOf(WidgetConflict)
    await expect(removeWidget(personal, first)).rejects.toBeInstanceOf(WidgetConflict)
    await expect(listWidgets('')).rejects.toThrow()
    await expect(getWidget(scope, '')).rejects.toThrow()
    const second = await create()
    vi.spyOn(Date, 'now').mockReturnValue(second.updatedAt + 50)
    const updated = await saveWidgetState(scope, first, { total: 360 })
    expect(await listWidgets(scope)).toEqual([updated, second])
    expect(await getWidget(personal, widgets[1].id)).toEqual(widgets[1])
    if (backend === 'IndexedDB') expect(Object.values(localStorage).join()).not.toContain(source.title)
  })

  test('日常输入只增加修订号，重新发布旧源码沿用当前数据并追加历史', async () => {
    const first = await create()
    expect(first.revision).toBe(1)
    expect(first.versions).toEqual([{ ...source, request: '算一下预算', version: 1, createdAt: first.updatedAt }])
    const changes = { trips: [{ city: '东京' }], total: 350 }
    const pending = saveWidgetState(scope, first, changes)
    changes.trips[0].city = '写入后的改动'
    const edited = await pending
    expect(edited.state).toEqual({ trips: [{ city: '东京' }], total: 350 })
    expect(edited.versions).toEqual(first.versions)
    expect(edited.revision).toBe(2)
    expect(edited.updatedAt).toBeGreaterThan(first.updatedAt)
    const migrated = { ...edited.state, currency: 'JPY' }
    const second = await publishWidget(scope, edited, { ...source, html: '<p>新版</p>' }, '加币种', migrated)
    expect(second.state).toEqual(migrated)
    expect(second.versions.map(v => v.version)).toEqual([1, 2])
    const restored = await publishWidget(scope, second, second.versions[0], '恢复第一版', second.state)
    expect(restored).toMatchObject({ id: first.id, revision: 4, state: migrated })
    expect(restored.versions).toEqual([
      ...second.versions, { ...source, version: 3, request: '恢复第一版', createdAt: restored.updatedAt },
    ])
    expect(await getWidget(scope, first.id)).toEqual(restored)
  })

  test('只留最新 12 版，导入后沿用版本号并从存储中的历史继续追加', async () => {
    let widget = await create()
    for (let i = 2; i <= 15; i++) widget = await publishWidget(scope, widget, source, '修改 ' + i, widget.state)
    expect(widget.versions.map(v => v.version)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    const copy = await importWidget(personal, exportWidget(widget))
    copy.versions.length = 0
    const updated = await publishWidget(personal, copy, source, '继续改', copy.state)
    expect(updated.versions.slice(0, -1)).toEqual(widget.versions.slice(1))
    expect(updated.versions.at(-1)?.version).toBe(16)
  })

  test('预览与输入并发时只接受一个修订，旧窗口无法覆盖、删除或复活应用', async () => {
    const initial = await create()
    const pending = saveWidgetState(scope, initial, { total: 400 })
    await expect(publishWidget(scope, initial, source, '旧预览', state)).rejects.toBeInstanceOf(WidgetConflict)
    const current = await pending
    await expect(saveWidgetState(scope, initial, {})).rejects.toBeInstanceOf(WidgetConflict)
    await expect(removeWidget(scope, initial)).rejects.toBeInstanceOf(WidgetConflict)
    expect(await getWidget(scope, initial.id)).toEqual(current)
    await removeWidget(scope, current)
    await expect(saveWidgetState(scope, current, {})).rejects.toBeInstanceOf(WidgetConflict)
    await expect(publishWidget(scope, current, source, '重试', {})).rejects.toBeInstanceOf(WidgetConflict)
    await expect(removeWidget(scope, current)).rejects.toBeInstanceOf(WidgetConflict)
    expect(await getWidget(scope, current.id)).toBeUndefined()
    expect(await listWidgets(scope)).toEqual([])
  })

  test('同一来源首存并发或重试均返回已有应用，后续修改、同名副本和导出各自独立', async () => {
    const origin = 'device-room-message-v1'
    const save = () => publishWidget(scope, undefined, source, '做个旅行账本', state, 'trip', origin)
    const [original, duplicate] = await Promise.all([save(), save()])
    expect(duplicate).toEqual(original)
    const updated = await saveWidgetState(scope, original, { total: 360 })
    expect(await save()).toEqual(updated)
    expect(await listWidgets(scope)).toEqual([updated])
    expect(exportWidget(updated)).not.toContain(origin)
    await expect(publishWidget(scope, undefined, source, '不同来源', {}, 'trip', 'v2')).rejects.toBeInstanceOf(WidgetConflict)
    await publishWidget(scope, undefined, source, '另一个', {}, 'other', 'v2')
    expect(await listWidgets(scope)).toHaveLength(2)
  })

  test('导出只含格式、历史和业务数据，重复导入各自建立独立副本', async () => {
    const original = await create()
    const widget = await saveWidgetState(scope, original, { ...state, total: 420 })
    const withHost = { ...widget, scope, credentials: { token: 'secret' }, grants: ['device'] }
    const raw = exportWidget(withHost)
    expect(JSON.parse(raw)).toEqual({ type: 'fioly-widget', version: 1, versions: widget.versions, state: widget.state })
    const one = await importWidget(personal, raw)
    const two = await importWidget(personal, raw)
    expect(new Set([widget.id, one.id, two.id]).size).toBe(3)
    expect(one.revision).toBe(1)
    expect(exportWidget(one)).toBe(raw)
    await removeWidget(personal, one)
    expect(await listWidgets(personal)).toEqual([two])
    expect(await listWidgets(scope)).toEqual([widget])
  })

  test('仅在所属分区提交成功后通知，取消订阅即停止', async () => {
    const notify = vi.fn()
    const stop = subscribeWidgets(scope, notify)
    const widget = await create()
    await create(personal)
    await listWidgets(scope)
    await getWidget(scope, widget.id)
    expect(notify).toHaveBeenCalledOnce()
    const edited = await saveWidgetState(scope, widget, {})
    await expect(removeWidget(scope, widget)).rejects.toBeInstanceOf(WidgetConflict)
    await removeWidget(scope, edited)
    expect(notify).toHaveBeenCalledTimes(3)
    stop()
    await importWidget(scope, exportWidget(widget))
    expect(notify).toHaveBeenCalledTimes(3)
  })
})

test('严格拒绝错误格式、授权、身份、非 JSON 对象和无效历史，保留原件', async () => {
  const widget = await create()
  const backup = JSON.parse(exportWidget(widget))
  const version = widget.versions[0]
  const invalid = [
    { type: 'other' }, { version: 2 }, { version: '1' }, { scope }, { id: 'foreign' }, { revision: 2 },
    { credentials: { token: 'secret' } }, { permissions: ['web'] }, { state: null }, { state: [] }, { state: 'a' },
    { state: { nested: { ['__proto__']: { value: '不能静默丢失' } } } },
    { versions: [] }, { versions: [version, version] }, { versions: [version, { ...version, version: 3 }] },
    { versions: [version, { ...version, version: 2, createdAt: 0 }] },
    { versions: Array.from({ length: widgetLimits.versions + 1 }, (_, i) => ({ ...version, version: i + 1 })) },
    ...[{ version: 0 }, { version: 1.5 }, { createdAt: -1 }, { request: false }, { title: ' ' }, { html: '' },
      { title: '字'.repeat(widgetLimits.title + 1) }, { html: 'a'.repeat(widgetLimits.html + 1) },
      { request: '字'.repeat(widgetLimits.request + 1) }, { token: 'secret' },
    ].map(change => ({ versions: [{ ...version, ...change }] })),
  ]
  const tooLarge = ' '.repeat(2 * 1024 * 1024) + JSON.stringify(backup)
  for (const raw of ['{', 'null', '{}', tooLarge, ...invalid.map(change => JSON.stringify({ ...backup, ...change }))]) {
    await expect(importWidget(scope, raw)).rejects.toThrow('应用文件')
  }
  expect(await listWidgets(scope)).toEqual([widget])
})

test('程序和状态按 UTF-8 字节计量，拒绝越界写入和会丢失的非 JSON 数据', async () => {
  const title = '旅'.repeat(widgetLimits.title)
  const html = 'ab' + '旅'.repeat((widgetLimits.html - 2) / 3)
  const request = '改'.repeat(widgetLimits.request)
  const text = 'a'.repeat(widgetLimits.state - Buffer.byteLength(JSON.stringify({ text: '🌸' }))) + '🌸'
  const widget = await publishWidget(scope, undefined, { title, html }, request, { text })
  expect(await getWidget(scope, widget.id)).toEqual(widget)
  await expect(publishWidget(scope, widget, { title, html: html + 'a' }, request, {})).rejects.toThrow()
  await expect(publishWidget(scope, widget, { title: title + 'a', html }, request, {})).rejects.toThrow()
  await expect(publishWidget(scope, widget, source, request + 'a', {})).rejects.toThrow()
  for (const value of [text + 'a', NaN, Infinity, undefined, new Date(), 3n, () => null]) {
    await expect(saveWidgetState(scope, widget, { text: value })).rejects.toThrow()
  }
  const backup = JSON.parse(exportWidget(widget))
  await expect(importWidget(scope, JSON.stringify({ ...backup, state: { text: text + 'a' } }))).rejects.toThrow()
  expect(await listWidgets(scope)).toEqual([widget])
})

test('历史与数据合计超限时拒绝发布和导出，原版本仍可迁移', async () => {
  const large = { ...source, html: '"'.repeat(widgetLimits.html) }
  let widget = await publishWidget(scope, undefined, large, '创建', state)
  for (let i = 2; i <= 7; i++) widget = await publishWidget(scope, widget, large, '修改', state)
  await expect(publishWidget(scope, widget, large, '超限', state)).rejects.toThrow()
  const extra = { ...widget.versions[6], version: 8 }
  expect(() => exportWidget({ ...widget, versions: [...widget.versions, extra] })).toThrow()
  const original = await getWidget(scope, widget.id)
  expect(original).toEqual(widget)
  const copy = await importWidget(personal, exportWidget(widget))
  expect(copy.versions).toEqual(widget.versions)
})

test('IndexedDB 提交中止保留原件，重试提交才发通知，丢失后端时禁止写入另一套存储', async () => {
  const db = indexedStore()
  const original = await create()
  const notify = vi.fn()
  const stop = subscribeWidgets(scope, notify)
  db.abortNextWrite()
  await expect(publishWidget(scope, original, source, '升级', {})).rejects.toThrow('本机应用')
  expect(await getWidget(scope, original.id)).toEqual(original)
  expect(notify).not.toHaveBeenCalled()
  await publishWidget(scope, original, source, '重试', {})
  expect(notify).toHaveBeenCalledOnce()
  stop()
  expect(db.close).toHaveBeenCalledTimes(db.open.mock.calls.length)
  vi.stubGlobal('indexedDB', undefined)
  await expect(create()).rejects.toThrow('本机应用')
  expect(Object.values(localStorage).join()).not.toContain(source.title)
})

test('回退存储重开时沿用原分区，配额不足或内容损坏时保留现有记录', async () => {
  const original = await create()
  const db = indexedStore()
  const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota') })
  await expect(saveWidgetState(scope, original, {})).rejects.toThrow('本机应用')
  denied.mockRestore()
  expect(await listWidgets(scope)).toEqual([original])
  expect(db.open).not.toHaveBeenCalled()
  const key = Object.keys(localStorage).find(key => key.endsWith(original.id))!
  localStorage.setItem(key, '{')
  await expect(saveWidgetState(scope, original, {})).rejects.toThrow('本机应用')
  expect(localStorage.getItem(key)).toBe('{')
})

test('跨窗口广播只刷新对应分区，同一窗口只通知一次', async () => {
  vi.stubGlobal('BroadcastChannel', BroadcastChannel)
  vi.resetModules()
  const other = await import('./store.ts')
  const here = vi.fn()
  const there = vi.fn()
  const stop = subscribeWidgets(scope, here)
  const stopOther = other.subscribeWidgets(scope, there)
  try {
    await create(personal)
    const widget = await create()
    await vi.waitFor(() => expect(there).toHaveBeenCalledOnce())
    expect(here).toHaveBeenCalledOnce()
    await other.removeWidget(scope, widget)
    await vi.waitFor(() => expect(here).toHaveBeenCalledTimes(2))
    expect(there).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    stopOther()
  }
})

test('无广播通道时监听其他窗口的新增和删除，忽略其他分区并可取消', async () => {
  const widget = await create()
  const key = Object.keys(localStorage).find(key => key.endsWith(widget.id))!
  const here = vi.fn()
  const other = vi.fn()
  const stop = subscribeWidgets(scope, here)
  const stopOther = subscribeWidgets(personal, other)
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }))
  stop()
  stopOther()
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }))
  expect(here).toHaveBeenCalledTimes(2)
  expect(other).not.toHaveBeenCalled()
})
