// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../../ui/i18n.ts'
import { PluginApproval, Plugins } from './Plugins.tsx'
import { pluginBase } from './plugin-input.ts'
import { setPermission, settingKey } from './plugin-settings.ts'
import type { PluginCall, WidgetHost } from './types.ts'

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
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const instance = { scope: 'alice', server: 'https://garden.example.org', instance: 'garden', plugins: true }
const ask = { name: 'agent', input: '雨天\n' + '明天'.repeat(200) + '要带伞吗？' }
const clock = { name: 'device', input: '' }
const web = { name: 'web', input: 'https://events.example.org/day?city=kyoto&budget=100' }
const mcp = { name: 'mcp', input: JSON.stringify({ tool: 'prices', arguments: { city: '京都', max: 300 } }) }
const props = { appTitle: '旅行计划', appId: 'trip', onResult: vi.fn(), onClose: vi.fn() }
const button = (name: string) => screen.getByRole('button', { name })
const review = (host: WidgetHost, call: PluginCall) => <PluginApproval {...props} host={host} call={call} />

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => {
  cleanup()
  approved = false
  setLocale('zh-CN')
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

function names(...expected: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more' && entry.component !== 'closed')
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(expected))
}

test('键盘切换四种能力，按账号和实例保存；联网只通过当前实例刷新连接', async () => {
  const user = userEvent.setup()
  const api = vi.fn().mockResolvedValue({ mcpTools: ['prices'], mcpStatus: 'ready', searchProviders: ['bing'] })
  const host = { ...instance, api, model: vi.fn(), modelLabel: 'Test model' }
  const view = render(<Plugins host={host} onClose={props.onClose} />)
  await screen.findByText(/只读工具 · prices/)
  expect(screen.getByText('Test model')).toBeTruthy()
  names('本机插件', '询问助手', '设备时间', '读取网页', 'MCP 查询', '重新检查')
  expect(screen.getAllByRole('switch')).toHaveLength(4)
  for (const toggle of screen.getAllByRole('switch')) {
    toggle.focus()
    await user.keyboard('[Space]')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  }
  const step = { steps: ['设备时间', '询问助手', '读取网页', 'MCP 查询'].map(ref => ({ ref, action: 'setChecked', args: [true] })) }
  expect((await agent.act(step)).ok).toBe(false)
  approved = true
  const result = await agent.act(step)
  expect(result.ok, result.error?.message).toBe(true)
  expect(screen.getAllByRole('switch', { checked: true })).toHaveLength(4)
  await user.pointer({ keys: '[TouchA]', target: screen.getByRole('switch', { name: '询问助手' }) })
  expect((await agent.act({ steps: [{ ref: '重新检查', action: 'press' }] })).ok).toBe(true)
  expect(api.mock.calls.map(([path]) => path)).toEqual(['/api/tools/status', '/api/tools/status'])
  view.unmount()
  const reopen = render(<Plugins host={host} onClose={props.onClose} />)
  expect(screen.getAllByRole('switch', { checked: false })).toEqual([screen.getByRole('switch', { name: '询问助手' })])
  reopen.rerender(<Plugins host={{ ...host, scope: 'bob' }} onClose={props.onClose} />)
  expect(screen.getAllByRole('switch', { checked: true })).toHaveLength(4)
  reopen.rerender(<Plugins host={{ ...host, instance: 'other' }} onClose={props.onClose} />)
  expect(screen.getAllByRole('switch', { checked: true })).toHaveLength(4)
  await user.keyboard('{Escape}')
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('个人模式显示模型和完整问题，agent 只有获得当次同意才能执行，拒绝第二次调用', async () => {
  setLocale('en')
  const user = userEvent.setup()
  const model = vi.fn().mockResolvedValue('Take an umbrella')
  const host = { scope: 'personal', model, modelLabel: 'Direct model' }
  const first = render(review(host, ask))
  const dialog = screen.getByRole('alertdialog', { name: 'Ask the assistant' })
  expect(dialog.textContent).toContain(ask.input)
  expect(dialog.textContent).toContain('旅行计划 · Model reply')
  expect(dialog.textContent).toContain('Direct model')
  expect(button('Allow once').hasAttribute('aria-disabled')).toBe(false)
  names('Ask the assistant')
  const approve = { steps: [{ ref: 'Ask the assistant', action: 'press', args: ['Allow once'] }] }
  expect((await agent.act(approve)).ok).toBe(false)
  expect(model).not.toHaveBeenCalled()
  approved = true
  const result = await agent.act(approve)
  expect(result.ok, result.error?.message).toBe(true)
  expect(model).toHaveBeenCalledExactlyOnceWith(ask.input, expect.any(AbortSignal))
  expect(props.onResult).toHaveBeenCalledExactlyOnceWith('Take an umbrella')
  first.unmount()
  render(review(host, ask))
  await user.pointer({ keys: '[TouchA]', target: button('Deny') })
  expect(model).toHaveBeenCalledOnce()
  expect(props.onResult).toHaveBeenCalledOnce()
  expect(props.onClose).toHaveBeenCalledTimes(2)
})

test('设备插件只回传本机日期和时区，焦点默认在拒绝，键盘确认后还给调用控件', async () => {
  const user = userEvent.setup()
  const trigger = document.createElement('button')
  document.body.append(trigger)
  trigger.focus()
  const api = vi.fn()
  render(review({ ...instance, api }, clock))
  await waitFor(() => expect(document.activeElement).toBe(button('拒绝')))
  await user.tab()
  expect(document.activeElement).toBe(button('仅允许本次'))
  await user.keyboard('{Enter}')
  expect(props.onResult).toHaveBeenCalledOnce()
  expect(props.onResult.mock.calls[0][0]).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone)
  expect(props.onResult.mock.calls[0][0]).toContain(String(new Date().getFullYear()))
  expect(api).not.toHaveBeenCalled()
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  trigger.remove()
})

test('手机日历在用户核对日期并同意后才读取，拒绝或无设备时不执行', async () => {
  const calendar = vi.fn().mockResolvedValue('[]')
  const host = { ...instance, calendar }
  const call = { name: 'calendar', input: '2027-01-02' }
  const page = render(review(instance, call))
  expect(button('仅允许本次').hasAttribute('disabled')).toBe(true)
  page.unmount()
  const rejected = render(review(host, call))
  fireEvent.click(button('拒绝'))
  expect(calendar).not.toHaveBeenCalled()
  rejected.unmount()
  render(review(host, call))
  expect(screen.getByText('2027-01-02')).toBeTruthy()
  fireEvent.click(button('仅允许本次'))
  await waitFor(() => expect(props.onResult).toHaveBeenCalledWith('[]'))
  expect(calendar).toHaveBeenCalledExactlyOnceWith('2027-01-02', expect.any(AbortSignal))
})

test('禁用、未连接或参数错误的请求不外发，旧请求不能用已开启的其他插件代替', async () => {
  const model = vi.fn()
  const host = { scope: 'personal' }
  const view = render(review(host, ask))
  expect(screen.getByRole('alert').textContent).toMatch(/模型/)
  for (const call of [ask, web, mcp, { name: 'other', input: 'private' }]) {
    view.rerender(review(host, call))
    expect(button('仅允许本次').hasAttribute('disabled')).toBe(true)
  }
  setPermission(settingKey(host, 'agent'), false)
  view.rerender(review({ ...host, model }, ask))
  expect(screen.getByRole('alert').textContent).toContain('停用')
  fireEvent.click(button('仅允许本次'))
  expect(model).not.toHaveBeenCalled()
  view.unmount()
  const api = vi.fn()
  const connected = render(review({ ...instance, api }, { ...mcp, input: '{}' }))
  for (const call of [{ ...mcp, input: '{}' }, { ...web, input: 'http://example.org' }]) {
    connected.rerender(review({ ...instance, api }, call))
    expect(button('仅允许本次').hasAttribute('disabled')).toBe(true)
  }
  expect(api).not.toHaveBeenCalled()
  expect(props.onResult).not.toHaveBeenCalled()
})

test.each(['cancel', 'escape', 'back', 'account', 'unmount', 'revoke', 'replace'])('%s 中止请求并丢弃迟到回复', async action => {
  const user = userEvent.setup()
  let resolve!: (value: string) => void
  const model = vi.fn((_prompt: string, _signal: AbortSignal) => new Promise<string>(done => { resolve = done }))
  const host = { ...instance, model }
  const view = render(review(host, ask))
  await user.pointer({ keys: '[TouchA]', target: button('仅允许本次') })
  expect(model).toHaveBeenCalledOnce()
  if (action === 'cancel') await user.click(button('取消请求'))
  if (action === 'escape') await user.keyboard('{Escape}')
  if (action === 'back') act(() => { window.dispatchEvent(new Event('value-brand-back', { cancelable: true })) })
  if (action === 'account') {
    view.rerender(review({ ...host, scope: 'bob' }, ask))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(props.onClose).toHaveBeenCalledOnce()
  }
  if (action === 'unmount') view.unmount()
  if (action === 'replace') view.rerender(review(host, { ...ask, input: 'changed' }))
  if (action === 'revoke') {
    act(() => { setPermission(settingKey(host, 'agent'), false) })
    act(() => { setPermission(settingKey(host, 'agent'), true) })
  }
  expect(model.mock.calls[0][1].aborted).toBe(true)
  await act(async () => resolve('late'))
  expect(props.onResult).not.toHaveBeenCalled()
})

test('授权尚未返回时取消，重复点击和迟到凭证都不能触发外部调用', async () => {
  let resolve!: (value: { ticket: string }) => void
  const api = vi.fn().mockImplementation(() => new Promise(done => { resolve = done }))
  render(review({ ...instance, api }, web))
  const confirm = button('仅允许本次')
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(api).toHaveBeenCalledOnce()
  fireEvent.click(button('取消请求'))
  expect(api.mock.calls[0][1].signal.aborted).toBe(true)
  await act(async () => resolve({ ticket: 'late' }))
  expect(api).toHaveBeenCalledOnce()
  expect(props.onResult).not.toHaveBeenCalled()
})

test('被限流后保留核对内容，拒绝重试不回填，也不泄露服务错误', async () => {
  setLocale('en')
  const api = vi.fn().mockRejectedValue(Object.assign(new Error('secret'), { status: 429 }))
  render(review({ ...instance, api }, web))
  fireEvent.click(button('Allow once'))
  expect((await screen.findByRole('alert')).textContent).toContain('limit')
  expect(screen.getByRole('alertdialog').textContent).not.toContain('secret')
  expect(screen.getByText(web.input)).toBeTruthy()
  fireEvent.click(button('Deny'))
  expect(api).toHaveBeenCalledOnce()
  expect(props.onResult).not.toHaveBeenCalled()
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('MCP 仅核对目标，拒绝后参数留在本机', async () => {
  const api = vi.fn().mockResolvedValue({ origin: 'https://example.org', connection: 'cfg' })
  render(review({ ...instance, api }, mcp))
  await screen.findByText(/https:\/\/example.org · prices/)
  fireEvent.click(button('拒绝'))
  expect(api).toHaveBeenCalledExactlyOnceWith(pluginBase + '/mcp', { signal: expect.any(AbortSignal) })
  expect(props.onResult).not.toHaveBeenCalled()
})

test.each([web, mcp])('$name 显示完整参数，确认后只调用受限的插件入口', async call => {
  const user = userEvent.setup()
  const api = vi.fn().mockImplementation(async (path: string) => {
    if (path === pluginBase + '/mcp') return { origin: 'https://example.org', connection: 'cfg' }
    if (path === pluginBase + '/approve') return { ticket: 'once' }
    if (path === pluginBase + '/run') return { value: '晴天' }
    throw new Error('Unexpected URL')
  })
  render(review({ ...instance, api }, call))
  if (call === mcp) {
    await screen.findByText(/https:\/\/example.org · prices/)
    expect(screen.getByRole('alertdialog').textContent).toContain(JSON.stringify(JSON.parse(mcp.input), null, 2))
    expect(api).toHaveBeenCalledOnce()
    expect(api.mock.calls[0][1]).not.toHaveProperty('body')
  } else {
    expect(screen.getByText(web.input)).toBeTruthy()
    expect(api).not.toHaveBeenCalled()
  }
  await user.click(button('仅允许本次'))
  expect(props.onResult).toHaveBeenCalledExactlyOnceWith('晴天')
  const request = { ...call, appId: 'trip', ...(call === mcp && { connection: 'cfg' }) }
  expect(api.mock.calls.slice(-2).map(([path, init]) => [path, JSON.parse(String(init.body))])).toEqual([
    [pluginBase + '/approve', request], [pluginBase + '/run', { ticket: 'once', request }],
  ])
})
