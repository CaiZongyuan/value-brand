// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { initialize } from './development'
import { prepareWidget } from './engine'
import { runEngine } from './engine.worker'
import { build, publishPreview } from './inline-development'
import { inlineExample } from './inline-example'
import { recordExpense } from './inline-usage'
import * as sandbox from './sandbox'
import { getWidget, publishWidget, saveWidgetState } from './store'
import { openDevelopment } from './topics'

const scope = 'travel-ledger'
const bytes = readFileSync(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'))
const ledger = inlineExample('做个旅行记账本')!
const split = inlineExample('加上多人分账', ledger)!

beforeEach(() => {
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', async () => new Response(bytes))
  vi.spyOn(sandbox, 'runWidget').mockImplementation(async (html, state, event) => runEngine(prepareWidget(html, state, event)))
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('新版初始化时保留笔数却清零金额，拒绝发布，重开后继续输入也保留原账目', async () => {
  const { id } = await publishWidget(scope, undefined, { title: '旅行记账本', html: ledger }, '做个旅行记账本', {})
  expect(await recordExpense(scope, id, '再记一笔 午餐 68.50 元')).toBe(true)
  expect(await recordExpense(scope, id, '再记一笔 车费 11.50 元')).toBe(true)
  const before = (await getWidget(scope, id))!
  expect(before.state.ledgerTotal).toBe('80.00')
  const session = openDevelopment(scope, before)
  const broken = split.replace('state.entries ??= []',
    'state.entries ??= []; if (event.type === "init") for (const entry of state.entries) entry.amount = 0')
  await build(session, async () => broken, '加上多人分账')
  expect(session.topic.preview).toBeDefined()
  await expect.soft(publishPreview(session, new AbortController().signal)).rejects.toThrow('已有记录')

  const reopened = (await getWidget(scope, id))!
  expect.soft(reopened).toEqual(before)
  const html = reopened.versions.at(-1)!.html
  const ready = await sandbox.runWidget(html, reopened.state, initialize)
  const edited = await sandbox.runWidget(html, ready.state, { type: 'input', name: 'amount', value: '9' })
  await saveWidgetState(scope, reopened, edited.state)
  expect((await getWidget(scope, id))?.state).toMatchObject({
    amount: '9', ledgerTotal: '80.00', entries: [{ category: '午餐', amount: 68.5 }, { category: '车费', amount: 11.5 }],
  })
})

test('分账新版可以为原记录增字段、调整键顺序和重算合计，继续记账后可恢复旧程序', async () => {
  const app = await publishWidget(scope, undefined, { title: '旅行记账本', html: ledger }, '做个旅行记账本', {
    entries: [{ amount: 68.5, category: '午餐' }], ledgerTotal: '68.5',
  })
  const session = openDevelopment(scope, app)
  const additive = split.replace('state.entries ??= []',
    'state.entries = (state.entries ?? []).map(row => ({ category: row.category, people: 2, ...row }))')
  await build(session, async () => additive, '加上多人分账')
  const signal = new AbortController().signal
  const saved = await publishPreview(session, signal)
  expect(saved.state).toEqual(app.state)
  expect(await recordExpense(scope, app.id, '再记一笔 车费 11.50 元')).toBe(true)
  const current = (await getWidget(scope, app.id))!
  expect(current.state).toMatchObject({ ledgerTotal: '80.00', share: '40.00', entries: [
    { amount: 68.5, category: '午餐', people: 2 }, { amount: 11.5, category: '车费' },
  ] })
  await build(session, async () => ledger, '恢复第一版')
  const restored = await publishPreview(session, signal)
  expect(restored.versions.at(-1)).toMatchObject({ html: ledger, version: 3 })
  expect(restored.state).toEqual(current.state)
})

test('嵌套记录中的重复行和空值也需要保留', async () => {
  const app = await publishWidget(scope, undefined, { title: '旅行记账本', html: ledger }, '做个旅行记账本', {
    trips: [{ days: [{ note: null }, { note: null }] }],
  })
  const session = openDevelopment(scope, app)
  const broken = split.replace('state.entries ??= []', 'state.entries ??= []; if (state.trips) delete state.trips[0].days[1].note')
  await build(session, async () => broken, '加上多人分账')
  await expect(publishPreview(session, new AbortController().signal)).rejects.toThrow('已有记录')
  expect(await getWidget(scope, app.id)).toEqual(app)
})

test('账本对象下的记录也要保留，允许改版重算同级汇总和界面状态', async () => {
  const state = { ledger: { entries: [{ amount: 68.5 }, { amount: 11.5 }], total: '80', view: 'list' } }
  const app = await publishWidget(scope, undefined, { title: '旅行记账本', html: ledger }, '做个旅行记账本', state)
  const session = openDevelopment(scope, app)
  const signal = new AbortController().signal
  const change = (code: string) => split.replace('state.entries ??= []',
    'state.entries ??= []; if (state.ledger) { ' + code + ' }')
  for (const code of ['for (const row of state.ledger.entries) row.amount = 0', 'delete state.ledger']) {
    await build(session, async () => change(code), '加入分账')
    await expect(publishPreview(session, signal)).rejects.toThrow('已有记录')
    expect(await getWidget(scope, app.id)).toEqual(app)
  }

  await build(session, async () => change(
    'for (const row of state.ledger.entries) row.people = 2; state.ledger.total = 80; state.ledger.view = "split"'), '保留原账目')
  const saved = await publishPreview(session, signal)
  expect(saved.state).toEqual(state)
  const ready = await sandbox.runWidget(saved.versions.at(-1)!.html, saved.state, initialize)
  expect(ready.state.ledger).toEqual({ entries: [{ amount: 68.5, people: 2 }, { amount: 11.5, people: 2 }], total: 80, view: 'split' })
})
