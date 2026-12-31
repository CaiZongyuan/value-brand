// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { withSource } from '@ui-sdk/react/observe'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { prepareWidget } from './engine.ts'
import { widgetExamples } from './examples.ts'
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

test('健身教练旧版列表在空状态、训练记录和筛选后都只显示内容，数据不能生成交互权限', () => {
  const html = '<h2>训练记录</h2><div data-bind="records"></div>'
  const view = (records: string) => <Surface {...props} html={html} state={{ records }} />
  const { container, rerender } = render(view('<p data-ui="muted">暂无记录，先添加一个训练吧。</p>'))
  expect(screen.getByText('暂无记录，先添加一个训练吧。')).toBeTruthy()
  rerender(view('<div><strong>深蹲</strong> 15 分钟</div><div>慢跑 20 分钟</div>'))
  expect(container.textContent).toContain('深蹲 15 分钟')
  expect(container.textContent).toContain('慢跑 20 分钟')
  expect(container.textContent).not.toContain('<div')
  rerender(view('<p>无匹配记录</p><script>bad()</script><button data-plugin="web">读取</button>'))
  expect(container.textContent).toContain('无匹配记录')
  expect(container.textContent).not.toContain('bad()')
  expect(container.querySelector('button,script')).toBeNull()
  rerender(view('3 < 10，10 > 4'))
  expect(screen.getByText('3 < 10，10 > 4')).toBeTruthy()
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

test('主题只传递已校验的外观属性，布局内按钮保持键盘、代理和插件的操作规则', async () => {
  const user = userEvent.setup()
  const body = `<section data-ui="hero" data-tone="blue" class="vb-modal" id="host">
    <output data-ui="metric" data-bind="amount"></output>
    <div data-ui="actions">
      <button data-ui="primary" data-action="join" value="1">增加同伴</button>
      <button data-ui="secondary" data-tone="rose" data-plugin="device">查询时间</button>
    </div></section>`
  const { container } = render(<Surface {...props} html={body} state={{ amount: '20.00' }} />)
  expect(container.querySelector('[data-ui="hero"][data-tone="blue"] [data-ui="metric"]')?.textContent).toBe('20.00')
  expect(container.querySelector('.vb-modal, #host, [data-bind], [data-action], [data-plugin]')).toBeNull()
  const clock = screen.getByRole('button', { name: '查询时间' })
  expect(clock.getAttribute('data-ui-button')).toBe('outline')
  expect(clock.getAttribute('data-tone')).toBe('rose')
  expect((await agent.act({ steps: [{ ref: '增加同伴', action: 'press' }] })).ok).toBe(true)
  expect(onEvent).toHaveBeenCalledWith({ type: 'action', name: 'join', value: '1' })
  expect((await agent.act({ steps: [{ ref: '查询时间', action: 'press' }] })).ok).toBe(false)
  expect(onPlugin).not.toHaveBeenCalled()
  screen.getByRole('button', { name: '增加同伴' }).focus()
  await user.keyboard('{Enter}')
  expect(onEvent).toHaveBeenCalledTimes(2)
  withSource('keyboard', () => fireEvent.click(clock))
  expect(onPlugin).toHaveBeenCalledWith({ name: 'device', input: '' })
})

test.each(['bar', 'line', 'donut'])('%s 图表以可访问的名称和文字显示数值，并在重新绑定时更新', kind => {
  const body = '<div data-chart="' + kind + '" data-tone="violet" aria-label="一周支出" data-bind="series"></div>'
  const label = '<img src=x onerror=alert(1)>'
  const series = [{ label, value: 12.25 }, { label: '交通', value: kind === 'donut' ? 2 : -2 }]
  const { rerender } = render(<Surface {...props} html={body} state={{ series }} />)
  const chart = screen.getByRole('figure', { name: '一周支出' })
  expect(chart.getAttribute('data-tone')).toBe('violet')
  expect(chart.querySelector('img, script, [href], [src], [tabindex]')).toBeNull()
  expect(chart.querySelector('svg[aria-hidden="true"]')).toBeTruthy()
  expect(within(chart).getByText(label)).toBeTruthy()
  expect(within(chart).getByText('12.25')).toBeTruthy()
  expect(within(chart).getByText(String(series[1].value))).toBeTruthy()
  rerender(<Surface {...props} html={body} state={{ series: [{ label: '午餐', value: 0 }] }} readOnly />)
  expect(within(chart).getByText('0')).toBeTruthy()
  expect(chart.textContent).not.toContain(label)
  expect(chart.outerHTML).not.toMatch(/NaN|Infinity/)
  expect(onEvent).not.toHaveBeenCalled()
  expect(onPlugin).not.toHaveBeenCalled()
})

test('图表拒绝畸形、超量和非有限值，保留页面和其他控件', () => {
  const body = '<div data-chart="donut" data-bind="series" aria-label="分配"></div><button data-action="clear">清除</button>'
  const point = { label: '交通', value: 12 }
  const { rerender } = render(<Surface {...props} html={body} />)
  const figure = screen.getByRole('figure', { name: '分配' })
  for (const series of [null, [], {}, '[]', Array(33).fill(point), [point, null], [point, { label: ' ', value: 3 }],
    [{ label: 'a'.repeat(65), value: 1 }], ...[NaN, Infinity, -3, '10', 1e99, true].map(value => [{ ...point, value }])]) {
    rerender(<Surface {...props} html={body} state={{ series }} />)
    expect(figure.querySelector('svg, dt')).toBeNull()
    expect(figure.textContent).toContain('数据')
    expect(screen.getByRole('button', { name: '清除' })).toBeTruthy()
  }
})

test('图形按正负数值和比例绘制，折线覆盖整月且不丢弃重复标签', () => {
  const view = (kind: string, values: number[]) => <Surface {...props}
    html={'<div data-chart="' + kind + '" data-bind="series" aria-label="趋势"></div>'}
    state={{ series: values.map(value => ({ label: '本周', value })) }} />
  const { container, rerender } = render(view('bar', [-2, 6]))
  const bars = container.querySelectorAll('rect')
  expect(bars[0].getAttribute('width')).toBe('25')
  expect(bars[1].getAttribute('x')).toBe('25')
  expect(bars[1].getAttribute('width')).toBe('75')
  rerender(view('donut', [1, 3]))
  const arcs = container.querySelectorAll('circle[stroke-dasharray]')
  expect(arcs[0].getAttribute('stroke-dasharray')).toBe('25 100')
  expect(arcs[1].getAttribute('stroke-dashoffset')).toBe('-25')
  rerender(view('line', Array.from({ length: 32 }, (_, i) => i - 10)))
  expect(container.querySelector('polyline')?.getAttribute('points')?.split(' ')).toHaveLength(32)
  expect(screen.getAllByText('本周')).toHaveLength(32)
})

test('内置示例走 QuickJS、宿主界面和 UI SDK，重开保留结果和草稿，日历只在手机提供', async () => {
  const wasm = readFileSync(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'))
  vi.mocked(fetch).mockResolvedValueOnce(new Response(wasm))
  const { runEngine } = await import('./engine.worker.ts')
  const [split, goals, ideas, tools] = widgetExamples(true)
  const init: WidgetEvent = { type: 'init', name: '', value: null }
  const run = (source: string, state: WidgetState = {}, event = init) => runEngine(prepareWidget(source, state, event))
  const bill = await run(split.html, { people: '3', total: '100' }, { type: 'action', name: 'cover', value: '' })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('quickjs.wasm'))
  vi.mocked(fetch).mockClear()
  const { rerender } = render(<Surface {...props} {...bill} />)
  expect(screen.getByText('1 × 33.34 + 2 × 33.33')).toBeTruthy()
  expect(screen.getByText('我应收回 66.67')).toBeTruthy()
  expect(screen.getByRole('figure').querySelectorAll('rect')).toHaveLength(3)
  expect((await agent.act({ steps: [{ ref: '未垫付', action: 'press' }] })).ok).toBe(true)
  const cleared = await run(split.html, bill.state, onEvent.mock.lastCall![0])
  expect(cleared.state.balance).toBe('我还需付 33.33')
  expect((await run(split.html, { ...cleared.state, people: '0' })).state.amount).toBe('—')

  const week = await run(goals.html)
  rerender(<Surface {...props} {...week} />)
  expect(screen.getByRole('slider', { name: '阅读天数' })).toBeTruthy()
  expect(screen.getByRole('slider', { name: '运动天数' })).toBeTruthy()
  expect((await agent.act({ steps: [{ ref: '运动打卡', action: 'press' }] })).ok).toBe(true)
  const checkin = onEvent.mock.lastCall![0]
  const update = await run(goals.html, week.state, checkin)
  rerender(<Surface {...props} {...update} />)
  expect(screen.getByText('50%')).toBeTruthy()
  const chart = within(screen.getByRole('figure', { name: '本周打卡' }))
  expect(chart.getByText('3')).toBeTruthy()
  expect((await run(goals.html, { books: '7', exercise: '7' }, checkin)).state.percent).toBe('100%')

  const draft = await run(ideas.html, { idea: '海边', notes: '山上' }, { type: 'action', name: 'next', value: '' })
  rerender(<Surface {...props} {...draft} />)
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '今天的灵感' }).value).toBe('海边')
  expect((await agent.act({ steps: [{ ref: '记下灵感', action: 'press' }] })).ok).toBe(true)
  const saved = await run(ideas.html, draft.state, onEvent.mock.lastCall![0])
  expect((await run(ideas.html, saved.state)).state).toMatchObject({ idea: '', notes: '海边\n山上' })

  rerender(<Surface {...props} {...await run(widgetExamples()[3].html)} />)
  expect(screen.queryByRole('button', { name: '查看忙碌时段' })).toBeNull()
  const mobile = await run(tools.html, { day: '2026-12-31' }, { type: 'plugin', name: 'web', value: '<img src=x>' })
  rerender(<Surface {...props} {...mobile} />)
  expect(screen.getByText('<img src=x>')).toBeTruthy()
  expect((await agent.act({ steps: [{ ref: '查看忙碌时段', action: 'press' }] })).ok).toBe(false)
  expect(onPlugin).not.toHaveBeenCalled()
  withSource('touch', () => fireEvent.click(screen.getByRole('button', { name: '查看忙碌时段' })))
  expect(onPlugin).toHaveBeenCalledWith({ name: 'calendar', input: '2026-12-31' })
})
