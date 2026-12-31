// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { saveAttachment } from '../../apps/mobile/bridge.ts'
import { setLocale } from '../ui/i18n.ts'
import type { NativeChatFrame } from '../contracts/native-chat.ts'
import frames from '../../tests/native-chat-frames.json'
import { extractChecklist } from './seed.ts'
import * as store from './store.ts'
import { InlineList, LocalApps } from './view.tsx'

vi.mock('../../apps/mobile/bridge.ts', () => ({ saveAttachment: vi.fn() }))

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

const scope = 'personal'
const seed = { title: '京都出行', items: ['护照', '雨伞'] }
const inline = <InlineList scope={scope} id="trip" seed={seed} />
const { openList, saveList, listApps, listLimits } = store
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })

beforeEach(() => {
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  cleanup()
  approved = false
  setLocale('zh-CN')
  expect(fetch).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function button(name: string | RegExp) {
  return screen.getByRole('button', { name })
}

function checkNames(...names: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'closed' && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(names))
}

function systemBack() {
  act(() => { window.dispatchEvent(new Event('value-brand-back', { cancelable: true })) })
}

test('Web 与 Electron 渲染器重放手机的京都清单，按相同操作保存并离线恢复', async () => {
  const [, , initial, patch] = frames as NativeChatFrame[]
  const row = initial.rows[1]
  const before = row.checklist
  const after = patch.rows[0].checklist
  const source = extractChecklist(row.text)
  if (!source || before?.state !== 'ready' || after?.state !== 'ready') throw new Error('Invalid checklist fixture')
  const key = JSON.stringify([initial.pageId, row.id])
  const page = render(<InlineList scope={scope} id={key} seed={source} />)
  await screen.findByRole('heading', { name: before.title })
  const action = await agent.act({ steps: [
    { ref: '添加一项', action: 'setValue', args: [before.draft] },
    { ref: '勾选「护照」', action: 'toggle' },
    { ref: '保存到应用', action: 'press' },
  ] })
  expect(action.ok, action.error?.message).toBe(true)
  await screen.findByText('已保存到应用')
  page.unmount()
  await store.discardTemporaryLists(scope)
  const [saved] = await listApps(scope)
  expect(saved.items.map(({ text, checked }) => ({ text, checked }))).toEqual(
    after.items.map(({ text, checked }) => ({ text, checked })),
  )
  const backup = store.exportList(saved)
  const copy = await store.importList('other-device', backup)
  expect(copy.id).not.toBe(key)
  expect(copy.draft).toBe(after.draft)
  expect(store.exportList(copy)).toBe(backup)
  expect(await listApps(scope)).toHaveLength(1)
})

test('聊天首次勾选立即暂存，保存到应用和重新打开时沿用原记录、勾选和未提交的草稿', async () => {
  const user = userEvent.setup()
  const save = vi.spyOn(store, 'saveList')
  const view = render(inline)
  const boxes = await screen.findAllByRole('checkbox')
  checkNames('勾选「护照」', '移除「雨伞」', '添加一项', '添加到清单', '保存到应用')
  for (const box of boxes) {
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).toBe('true')
  }
  expect((await openList(scope, 'trip'))?.items.every(item => item.checked)).toBe(true)
  expect(await listApps(scope)).toEqual([])
  const result = await agent.act({ steps: [
    { ref: '添加一项', action: 'setValue', args: ['充电器'] },
    { ref: '保存到应用', action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  await screen.findByText('已保存到应用')
  expect(await listApps(scope)).toMatchObject([{ id: 'trip', saved: true, draft: '充电器', items: [{ checked: true }, { checked: true }] }])
  expect(save.mock.calls.filter(([, list]) => list.saved)).toHaveLength(1)
  view.unmount()
  render(inline)
  await screen.findByDisplayValue('充电器')
  expect(screen.queryByRole('button', { name: '保存到应用' })).toBeNull()
  expect(screen.getByRole('checkbox', { name: /护照/ }).getAttribute('aria-checked')).toBe('true')
})

test('首个输入仍在写入时继续输入、勾选及保存，只用新版本写入最新内容', async () => {
  let finish!: () => void
  const save = vi.spyOn(store, 'saveList').mockImplementationOnce(async (...args) => {
    await new Promise<void>(resolve => { finish = resolve })
    return saveList(...args)
  })
  render(inline)
  const field = await screen.findByRole('textbox')
  for (const value of ['充', '充电', '充电器']) fireEvent.input(field, { target: { value } })
  fireEvent.click(screen.getByRole('checkbox', { name: /雨伞/ }))
  fireEvent.click(button('保存到应用'))
  expect(save).toHaveBeenCalledTimes(1)
  expect(button('保存到应用').hasAttribute('disabled')).toBe(true)
  expect(screen.queryByText('已保存到应用')).toBeNull()
  await act(async () => finish())
  expect(save).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenLastCalledWith(scope, expect.objectContaining({ revision: 2, draft: '充电器', saved: true }))
  expect((await openList(scope, 'trip'))?.items[1].checked).toBe(true)
  expect(screen.getByDisplayValue('充电器')).toBe(field)
})

test('本机清单创建、改名、中文选词、增删条目、系统返回和重新进入', async () => {
  const user = userEvent.setup()
  render(<LocalApps scope={scope} />)
  await screen.findByText('这台设备上还没有应用')
  checkNames('新建清单', '导入 JSON')
  await user.click(button('新建清单'))
  await screen.findByRole('heading', { name: '新清单' })
  const [stored] = await listApps(scope)
  checkNames('返回应用列表', '导出 JSON', '重命名清单', '删除清单')
  expect(stored).toMatchObject({ title: '新清单', items: [], saved: true })
  expect(stored.id).not.toBe('trip')
  expect(screen.getByText('本机占用 ' + store.listSize(stored) + ' 字节')).toBeTruthy()
  const read = () => openList(scope, stored.id)
  await user.click(button('重命名清单'))
  await user.clear(screen.getByLabelText('清单名称'))
  expect(button('确认改名').hasAttribute('disabled')).toBe(true)
  await user.click(button('取消改名'))
  await waitFor(() => expect(document.activeElement).toBe(button('重命名清单')))
  await user.click(button('重命名清单'))
  await user.keyboard('带去大阪{Enter}')
  expect((await read())?.title).toBe('带去大阪')
  const draft = screen.getByLabelText('添加一项')
  await user.type(draft, '充电器')
  fireEvent.compositionStart(draft)
  fireEvent.submit(draft.closest('form')!)
  expect((await read())?.items).toHaveLength(0)
  fireEvent.compositionEnd(draft)
  await user.keyboard('{Enter}')
  expect((await read())?.draft).toBe('')
  await user.click(screen.getByText('充电器'))
  expect((await read())?.items[0].checked).toBe(true)
  await user.type(draft, '相机')
  await user.click(button('添加到清单'))
  await user.click(button('移除「充电器」'))
  expect((await read())?.items.map(item => item.text)).toEqual(['相机'])
  systemBack()
  const open = await screen.findByRole('button', { name: /打开.*大阪/ })
  expect(document.activeElement).toBe(open)
  await user.click(open)
  await screen.findByText('相机')
  await user.click(button('返回应用列表'))
  expect(await screen.findByText('最近更新')).toBeTruthy()
})

test('新建清单保存失败时清理临时记录，重试只产生一份应用', async () => {
  const user = userEvent.setup()
  const save = vi.spyOn(store, 'saveList').mockRejectedValueOnce(new Error('quota'))
  render(<LocalApps scope={scope} />)
  await user.click(button('新建清单'))
  expect((await screen.findByRole('alert')).textContent).toContain('无法新建清单')
  expect(await openList(scope, save.mock.calls[0][1].id)).toBeUndefined()
  await user.click(button('新建清单'))
  await screen.findByRole('heading', { name: '新清单' })
  expect(await listApps(scope)).toHaveLength(1)
})

test('按最近更新排序，同名清单按标识打开，确认删除前支持取消和系统返回', async () => {
  const remove = vi.spyOn(store, 'deleteList')
  const older = await openList(scope, 'older', seed)
  await saveList(scope, { ...older!, saved: true })
  const trip = await openList(scope, 'trip', seed)
  const saved = await saveList(scope, { ...trip!, draft: '新内容', saved: true })
  await saveList(scope, saved)
  const user = userEvent.setup()
  render(<LocalApps scope={scope} />)
  const rows = await screen.findAllByRole('button', { name: /打开.*京都/ })
  await user.click(rows[0])
  await screen.findByDisplayValue('新内容')
  await user.click(button('删除清单'))
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).getByText(/删除「京都出行」/)).toBeTruthy()
  await user.click(within(dialog).getByRole('button', { name: '取消' }))
  await waitFor(() => expect(document.activeElement).toBe(button('删除清单')))
  await user.click(button('删除清单'))
  systemBack()
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  await user.click(button('删除清单'))
  const action = { steps: [{ ref: '确认删除', action: 'press' }] }
  expect((await agent.act(action)).ok).toBe(false)
  expect(remove).not.toHaveBeenCalled()
  approved = true
  const result = await agent.act(action)
  expect(result.ok, result.error?.message).toBe(true)
  expect(remove).toHaveBeenCalledExactlyOnceWith(scope, 'trip', saved.revision + 1)
  await screen.findByText('最近更新')
  expect((await listApps(scope)).map(app => app.id)).toEqual(['older'])
})

test('写入尚未完成时按系统返回，待最后一笔草稿保存后再显示应用列表', async () => {
  const user = userEvent.setup()
  const value = await openList(scope, 'trip', seed)
  await saveList(scope, { ...value!, saved: true })
  let finish!: () => void
  vi.spyOn(store, 'saveList').mockImplementationOnce(async (...args) => {
    await new Promise<void>(resolve => { finish = resolve })
    return saveList(...args)
  })
  render(<LocalApps scope={scope} />)
  await user.click(await screen.findByRole('button', { name: /打开.*京都/ }))
  await user.type(await screen.findByRole('textbox'), '备用电池')
  systemBack()
  expect(screen.getByDisplayValue('备用电池')).toBeTruthy()
  await act(async () => finish())
  await screen.findByText('最近更新')
  expect((await listApps(scope))[0].draft).toBe('备用电池')
})

test('确认期间清单有更新时拒绝删除旧版本，重新显示最新内容', async () => {
  const user = userEvent.setup()
  const value = await openList(scope, 'trip', seed)
  const saved = await saveList(scope, { ...value!, saved: true })
  render(<LocalApps scope={scope} />)
  await user.click(await screen.findByRole('button', { name: /打开.*京都/ }))
  await user.click(await screen.findByRole('button', { name: '删除清单' }))
  await screen.findByRole('alertdialog')
  await saveList(scope, { ...saved, title: '大阪出行', draft: '车票' })
  await user.click(button('确认删除'))
  expect((await screen.findByRole('alert')).textContent).toContain('请核对')
  await screen.findByText('大阪出行')
  expect(screen.getByDisplayValue('车票')).toBeTruthy()
  expect(await listApps(scope)).toHaveLength(1)
})

test('读取失败可以重试，切换作用域和语言后迟到的结果不会覆盖新清单', async () => {
  const user = userEvent.setup()
  const stored = await openList(scope, 'trip', seed)
  let finish!: (value: store.LocalList) => void
  vi.spyOn(store, 'openList').mockRejectedValueOnce(new Error('storage')).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = render(inline)
  await screen.findByRole('alert')
  await user.click(button('重试'))
  act(() => setLocale('en'))
  view.rerender(<InlineList scope="server/alice" id="trip" seed={seed} />)
  await screen.findByRole('textbox', { name: 'Add an item' })
  await act(async () => finish({ ...stored!, draft: '上一账号草稿' }))
  expect(screen.queryByDisplayValue('上一账号草稿')).toBeNull()
  await user.type(screen.getByRole('textbox'), 'cable')
  expect((await openList('server/alice', 'trip'))?.draft).toBe('cable')
  expect((await openList(scope, 'trip'))?.draft).toBe('')
  act(() => setLocale('zh-CN'))
  expect(screen.getByLabelText('添加一项')).toBe(screen.getByDisplayValue('cable'))
})

test('保存失败保留草稿供重试，冲突时只在用户放弃更改后加载最新版本', async () => {
  const user = userEvent.setup()
  const save = vi.spyOn(store, 'saveList').mockRejectedValueOnce(new Error('quota'))
  render(inline)
  const field = await screen.findByRole('textbox')
  await user.type(field, '充电器')
  await user.click(button('重试保存'))
  const stored = await openList(scope, 'trip')
  expect(stored?.draft).toBe('充电器')
  save.mockImplementationOnce(async (...args) => {
    await saveList(scope, { ...stored!, draft: '相机' })
    return saveList(...args)
  })
  await user.click(button('保存到应用'))
  expect((await screen.findByRole('alert')).textContent).toContain('已在别处更改')
  fireEvent.focus(window)
  expect(screen.getByDisplayValue('充电器')).toBe(field)
  await user.click(button('放弃更改并重新加载'))
  await screen.findByDisplayValue('相机')
  expect(save).toHaveBeenCalledTimes(3)
})

test('订阅本机变化，条目到上限时保留草稿，删除后恢复添加', async () => {
  const user = userEvent.setup()
  render(inline)
  const input = await screen.findByRole('textbox')
  const current = await openList(scope, 'trip')
  await act(async () => {
    await saveList(scope, { ...current!, draft: '还要带', items: Array.from({ length: listLimits.count }, (_, index) => ({
      id: String(index), text: '事项' + index, checked: false,
    })) })
  })
  await screen.findByDisplayValue('还要带')
  expect(input.hasAttribute('disabled')).toBe(true)
  await user.click(button('移除「事项0」'))
  expect(input.hasAttribute('disabled')).toBe(false)
  await user.click(button('添加到清单'))
  const stored = await openList(scope, 'trip')
  expect(stored?.items.at(-1)?.text).toBe('还要带')
  expect(stored?.items).toHaveLength(listLimits.count)
})

test('英文模式本机 JSON 导入报错后可重选文件，导出包含草稿并使用文件保存桥', async () => {
  setLocale('en')
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const view = render(<LocalApps scope={scope} />)
  await screen.findByText('No apps on this device yet')
  const picker = view.container.querySelector<HTMLInputElement>('input[type=file]')!
  const source = await openList('another', 'trip', seed)
  const raw = store.exportList({ ...source!, title: 'A/B', draft: 'Passport' })
  const file = Object.assign(new File([raw], 'list.json', { type: 'application/json' }), {
    text: vi.fn().mockResolvedValueOnce('{}').mockResolvedValue(raw),
  })
  await user.upload(picker, file)
  expect((await screen.findByRole('alert')).textContent).toContain('Import failed')
  await user.upload(picker, file)
  await screen.findByDisplayValue('Passport')
  const [imported] = await listApps(scope)
  expect(imported.id).not.toBe(source?.id)
  expect(store.exportList(imported)).toBe(raw)
  vi.mocked(saveAttachment).mockRejectedValueOnce(new Error('denied'))
  await user.click(button('Export JSON'))
  expect((await screen.findByRole('alert')).textContent).toContain('Export failed')
  expect(screen.getByDisplayValue(raw)).toBe(screen.getByLabelText('Checklist JSON'))
  await user.click(button('Export JSON'))
  expect(saveAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'application/json' }), 'list-A_B.json')
  expect(screen.queryByRole('alert')).toBeNull()
})
