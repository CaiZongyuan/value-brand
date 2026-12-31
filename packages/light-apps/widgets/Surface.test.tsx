// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { withSource } from '@ui-sdk/react/observe'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Surface } from './Surface.tsx'
import type { WidgetEvent, WidgetState } from './types.ts'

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

const onEvent = vi.fn()
const onPlugin = vi.fn()
const props = { state: {}, readOnly: false, onEvent, onPlugin }
const agent = createAgent()
const html = `<form>
  <label for="city">城市</label><input id="city" name="destination" value="京都">
  <label>行程备注<textarea name="note">默认</textarea></label>
  <label>带护照<input name="passport" type="checkbox" checked></label>
  <label>交通<select name="transport"><option value="car">汽车</option><option value="rail" selected>火车</option></select></label>
  <input name="days" type="number" aria-label="天数" min="1" max="10" value="2">
  <input name="amount" type="range" aria-label="预算" min="0" max="100" step="5" value="20">
  <button type="submit" data-action="add" value="next">添加</button>
  <button data-plugin="agent" data-input="note">询问助手</button>
</form>`

function LiveSurface() {
  const [state, setState] = useState<WidgetState>({ passport: false, days: 0, note: '' })
  function update(event: WidgetEvent) {
    onEvent(event)
    if (event.type === 'input') setState(current => ({ ...current, [event.name]: event.value }))
  }
  const heading = state.destination ? '<h2>编辑行程</h2>' : ''
  return <Surface {...props} html={heading + html} state={state} onEvent={update} />
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => {
  cleanup()
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

test('使用 ui-sdk 读取名称并操作字段和动作，插件需单独点击', async () => {
  render(<LiveSurface />)
  const snapshot = agent.snapshot().filter(item => !item.offPage && item.component !== 'closed' && item.component !== 'more')
  for (const entry of snapshot) expect(entry.label, entry.component).toBeTruthy()
  expect(snapshot.map(item => item.label)).toEqual(expect.arrayContaining(['城市', '行程备注', '带护照', '交通', '天数', '预算', '添加', '询问助手']))
  const car = snapshot.find(item => item.label === '交通')?.items?.find(item => item.label === '汽车')
  expect(car).toBeDefined()
  expect(onPlugin).not.toHaveBeenCalled()
  const result = await agent.act({ steps: [
    { ref: '行程备注', action: 'setValue', args: ['午饭'] },
    { ref: '交通', action: 'setValue', args: [car!.value] },
    { ref: '添加', action: 'press' },
  ] })
  expect(result.ok, result.error?.message).toBe(true)
  expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
    { type: 'input', name: 'note', value: '午饭' },
    { type: 'input', name: 'transport', value: 'car' },
    { type: 'action', name: 'add', value: 'next' },
  ])
  expect((await agent.act({ steps: [{ ref: '询问助手', action: 'press' }] })).ok).toBe(false)
  await createAgent({ allow: () => true }).act({ steps: [{ ref: '询问助手', action: 'press' }] })
  const ask = screen.getByRole('button', { name: '询问助手' })
  ask.click()
  expect(onPlugin).not.toHaveBeenCalled()
  withSource('mouse', () => fireEvent.click(ask))
  expect(onPlugin.mock.calls).toEqual([[{ name: 'agent', input: '午饭' }]])
  expect(onEvent).toHaveBeenCalledTimes(3)
})

test('在同类容器前插入计算结果时保留字段节点和光标位置', async () => {
  const user = userEvent.setup()
  const body = '<div><label>标题<input name="title" value="abc"></label></div>'
  const { rerender } = render(<Surface {...props} html={body} />)
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: '标题' })
  await user.click(field)
  field.setSelectionRange(1, 1)
  rerender(<Surface {...props} html={'<div>3</div>' + body} />)
  expect(document.activeElement).toBe(field)
  expect(field.selectionStart).toBe(1)
})

test('按字段恢复空字符串、零和 false，连续输入并更新页面后仍然持有焦点', async () => {
  const user = userEvent.setup()
  render(<LiveSurface />)
  const city = screen.getByRole<HTMLInputElement>('textbox', { name: '城市' })
  expect(city.value).toBe('京都')
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '行程备注' }).value).toBe('')
  expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: '天数' }).value).toBe('0')
  expect(screen.getByRole('combobox', { name: '交通' }).textContent).toContain('火车')
  expect(document.activeElement).toBe(document.body)
  await user.click(screen.getByText('城市'))
  await user.keyboard('{End}ABC')
  expect(document.activeElement).toBe(city)
  expect(city.value).toBe('京都ABC')
  const checkbox = screen.getByRole('checkbox', { name: '带护照' })
  expect(checkbox.getAttribute('aria-checked')).toBe('false')
  checkbox.focus()
  await user.keyboard(' ')
  expect(onEvent).toHaveBeenLastCalledWith({ type: 'input', name: 'passport', value: true })
  expect(checkbox.getAttribute('aria-checked')).toBe('true')
  await user.click(screen.getByRole('combobox', { name: '交通' }))
  await user.click(await screen.findByRole('option', { name: '汽车' }))
  expect(onEvent).toHaveBeenLastCalledWith({ type: 'input', name: 'transport', value: 'car' })
  fireEvent.input(screen.getByRole('spinbutton'), { target: { value: '6' } })
  expect(onEvent).toHaveBeenLastCalledWith({ type: 'input', name: 'days', value: '6' })
  fireEvent.input(screen.getByRole('slider'), { target: { value: '35' } })
  expect(onEvent).toHaveBeenLastCalledWith({ type: 'input', name: 'amount', value: '35' })
})

test('表单与标签仅在当前实例内生效，插件取默认值，切为只读后所有交互停止', async () => {
  const user = userEvent.setup()
  const submit = vi.fn(event => event.preventDefault())
  const view = (readOnly: boolean) => <form onSubmit={submit}>
    <input id="city" aria-label="宿主" />
    <Surface {...props} html={html} readOnly={readOnly} />
  </form>
  const { container, rerender } = render(view(false))
  expect(container.querySelectorAll('form')).toHaveLength(1)
  const field = screen.getByLabelText<HTMLInputElement>('城市')
  expect(field.form).toBeNull()
  await user.click(screen.getByText('城市'))
  expect(document.activeElement).toBe(field)
  await user.keyboard('{Enter}')
  await user.click(screen.getByText('添加'))
  expect(submit).not.toHaveBeenCalled()
  withSource('keyboard', () => fireEvent.click(screen.getByText('询问助手')))
  expect(onPlugin).toHaveBeenCalledWith({ name: 'agent', input: '默认' })
  rerender(view(true))
  vi.clearAllMocks()
  for (const control of container.querySelectorAll('.fioly-surface button, .fioly-surface input, .fioly-surface textarea')) {
    expect(control.matches(':disabled') || control.hasAttribute('aria-disabled')).toBe(true)
    fireEvent.click(control)
  }
  fireEvent.input(field, { target: { value: '不能改' } })
  expect(onEvent).not.toHaveBeenCalled()
  expect(onPlugin).not.toHaveBeenCalled()
})

test('绑定文本以纯文本显示，表格、柱形图和进度条使用受限属性', () => {
  const body = `<section id="host" class="vb-modal"><h2>金额</h2>
    <output data-bind="result">尚无结果</output>
    <p><progress data-bind="total" max="100" aria-label="进度"></progress>
    <meter min="0" max="10" value="3" aria-label="余量"></meter></p>
    <div style="background: #345; width: 42%; height: 8px"></div>
    <table><thead><tr><th colspan="2">城市</th></tr></thead>
    <tbody><tr><td>京都</td><td data-bind="total"></td></tr></tbody></table></section>`
  const result = '<img src=x onerror=alert(1)>'
  const { container, rerender } = render(<Surface {...props} html={body} state={{ total: 42, result }} />)
  expect(screen.getByText(result)).toBeTruthy()
  expect(container.querySelector('img, #host, .vb-modal')).toBeNull()
  expect(screen.getByRole('progressbar', { name: '进度' }).getAttribute('aria-valuenow')).toBe('42')
  expect(screen.getByRole('meter', { name: '余量' }).getAttribute('aria-valuenow')).toBe('3')
  expect(within(screen.getByRole('table')).getByText('42')).toBeTruthy()
  expect(container.querySelector<HTMLElement>('section > div:not([data-slot])')?.style).toMatchObject({ width: '42%', height: '8px' })
  rerender(<Surface {...props} html='<button data-plugin="agent" autofocus>go</button>' />)
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(container.querySelector('button, [autofocus]')).toBeNull()
  expect(onPlugin).not.toHaveBeenCalled()
})
