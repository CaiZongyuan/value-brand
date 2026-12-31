// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { connectMcp, disconnectMcp, hasMcp } from '../../device-client/external.ts'
import { setLocale } from '../../ui/i18n.ts'
import { PluginApproval, Plugins } from './Plugins.tsx'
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
  disconnectMcp(instance.scope)
  disconnectMcp('personal')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

function names(...expected: string[]) {
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more' && entry.component !== 'closed')
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(expected))
}

test('键盘切换四种能力，按账号和实例保存；打开设置不联网', async () => {
  const user = userEvent.setup()
  const api = vi.fn()
  const host = { ...instance, api, model: vi.fn(), modelLabel: 'Test model' }
  const view = render(<Plugins host={host} onClose={props.onClose} />)
  await waitFor(() => expect(document.activeElement).toBe(button('关闭')))
  expect(screen.getByText('Test model')).toBeTruthy()
  names('本机插件', '询问助手', '设备时间', '读取网页', 'MCP 查询', 'MCP 服务地址', '允许的只读工具', '连接并检查')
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
  expect(api).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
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
  for (const call of [ask, mcp, { name: 'other', input: 'private' }]) {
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
  const connected = render(review({ ...instance, api }, { ...mcp, input: '{' }))
  for (const call of [{ ...mcp, input: '{' }, { ...web, input: 'http://example.org' }]) {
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

test.each(['cancel', 'account', 'revoke'])('%s 中止本机网页请求，重复点击和迟到结果无效', async action => {
  const api = vi.fn()
  let resolve!: (value: Response) => void
  vi.mocked(fetch).mockImplementation(() => new Promise(done => { resolve = done }))
  const view = render(review({ ...instance, api }, web))
  const confirm = button('仅允许本次')
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(fetch).toHaveBeenCalledOnce()
  if (action === 'cancel') fireEvent.click(button('取消请求'))
  if (action === 'account') view.rerender(review({ ...instance, scope: 'bob' }, web))
  if (action === 'revoke') act(() => { setPermission(settingKey(instance, 'web'), false) })
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => resolve(new Response('late')))
  expect(fetch).toHaveBeenCalledOnce()
  expect(api).not.toHaveBeenCalled()
  expect(props.onResult).not.toHaveBeenCalled()
})

test('被限流后保留核对内容，拒绝重试不回填，也不泄露服务错误', async () => {
  setLocale('en')
  vi.mocked(fetch).mockResolvedValue(new Response('secret', { status: 429 }))
  render(review(instance, web))
  fireEvent.click(button('Allow once'))
  expect((await screen.findByRole('alert')).textContent).toContain('limit')
  expect(screen.getByRole('alertdialog').textContent).not.toContain('secret')
  expect(screen.getByText(web.input)).toBeTruthy()
  fireEvent.click(button('Deny'))
  expect(fetch).toHaveBeenCalledOnce()
  expect(props.onResult).not.toHaveBeenCalled()
  expect(props.onClose).toHaveBeenCalledOnce()
})

test.each([instance, { scope: 'personal' }])('$scope 确认后本机直连网页，兼容旧插件的正文结果', async host => {
  const api = vi.fn()
  vi.mocked(fetch).mockResolvedValue(new Response('晴天'))
  render(review({ ...host, api }, web))
  expect(screen.getByText(web.input)).toBeTruthy()
  expect(screen.getByRole('alertdialog').textContent).not.toContain(instance.server)
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(button('仅允许本次'))
  await waitFor(() => expect(props.onResult).toHaveBeenCalledExactlyOnceWith('晴天'))
  expect(fetch).toHaveBeenCalledExactlyOnceWith(web.input, expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
  expect(api).not.toHaveBeenCalled()
})

test('网页插件搜索显示两个目标，获准后返回结构化结果', async () => {
  const input = JSON.stringify({ query: '旅行' })
  const rss = '<rss><item><title>京都</title><link>https://example.com/</link></item></rss>'
  vi.mocked(fetch).mockResolvedValue(new Response(rss))
  render(review(instance, { name: 'web', input }))
  expect(screen.getByRole('alertdialog').textContent).toMatch(/bing\.com.*duckduckgo\.com/)
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(button('仅允许本次'))
  await waitFor(() => expect(props.onResult).toHaveBeenCalledOnce())
  expect(JSON.parse(props.onResult.mock.calls[0][0]).results[0].title).toBe('京都')
})

const endpoint = 'https://tools.example.org/mcp'
const token = 'synthetic-token'
function serve() {
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    const { method, params, id } = JSON.parse(String(init?.body))
    const rpc = (result: object) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'events', version: '1' },
    })
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (method === 'tools/list') return rpc({ tools: [{
      name: 'prices', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' },
    }] })
    return rpc({ content: [{ type: 'text', text: '晴天' }] })
  })
}

test('个人模式显式连接，令牌仅在内存，复用配置按身份隔离，停用或重开均需重新连接', async () => {
  serve()
  const user = userEvent.setup()
  const host = { scope: 'personal' }
  const view = render(<Plugins host={host} onClose={props.onClose} />)
  const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
  await waitFor(() => expect(document.activeElement).toBe(button('关闭')))
  await user.type(field('MCP 服务地址'), endpoint)
  await user.type(field('允许的只读工具'), 'prices')
  await user.type(field('访问令牌（可选）'), token)
  expect(button('连接并检查').hasAttribute('disabled')).toBe(false)
  const step = { steps: [{ ref: '连接并检查', action: 'press' }] }
  expect(JSON.stringify(agent.snapshot())).not.toContain(token)
  expect((await agent.act(step)).ok).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  approved = true
  const result = await agent.act(step)
  expect(result.ok, result.error?.message).toBe(true)
  await screen.findByText(/已连接的只读工具 · prices/)
  expect(hasMcp(host.scope)).toBe(true)
  expect(hasMcp(instance.scope)).toBe(false)
  expect(JSON.stringify(localStorage)).not.toContain(token)
  expect(JSON.stringify(sessionStorage)).not.toContain(token)
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({ authorization: 'Bearer ' + token })
  view.rerender(<Plugins host={instance} onClose={props.onClose} />)
  expect(field('MCP 服务地址').value).toBe('')
  expect(field('访问令牌（可选）').value).toBe('')
  view.rerender(<Plugins host={host} onClose={props.onClose} />)
  const toggle = screen.getByRole('switch', { name: 'MCP 查询' })
  fireEvent.click(toggle)
  expect(hasMcp(host.scope)).toBe(false)
  fireEvent.click(toggle)
  expect(field('MCP 服务地址').value).toBe(endpoint)
  expect(field('访问令牌（可选）').value).toBe('')
  expect(fetch).toHaveBeenCalledTimes(3)
})

test('MCP 审批只读本机配置，重连后旧请求失效，确认新请求后才调用', async () => {
  serve()
  const api = vi.fn()
  const host = { ...instance, api }
  const connect = () => connectMcp(host.scope, { endpoint, token, names: ['prices'] }, new AbortController().signal)
  await connect()
  vi.mocked(fetch).mockClear()
  const view = render(review(host, mcp))
  expect(screen.getByText(endpoint + ' · prices')).toBeTruthy()
  expect(screen.getByRole('alertdialog').textContent).toContain(JSON.stringify(JSON.parse(mcp.input), null, 2))
  expect(fetch).not.toHaveBeenCalled()
  await act(async () => { await connect() })
  vi.mocked(fetch).mockClear()
  expect(button('仅允许本次').hasAttribute('disabled')).toBe(true)
  fireEvent.click(button('拒绝'))
  expect(fetch).not.toHaveBeenCalled()
  view.unmount()
  render(review(host, mcp))
  fireEvent.click(button('仅允许本次'))
  await waitFor(() => expect(props.onResult).toHaveBeenCalledExactlyOnceWith('晴天'))
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body))).toMatchObject({
    method: 'tools/call', params: { name: 'prices', arguments: { city: '京都', max: 300 } },
  })
  expect(api).not.toHaveBeenCalled()
})

test('切换账号或取消连接会中止发现，旧令牌和迟到结果不进入新身份', async () => {
  const user = userEvent.setup()
  const host = { scope: 'personal' }
  const view = render(<Plugins host={host} onClose={props.onClose} />)
  await waitFor(() => expect(document.activeElement).toBe(button('关闭')))
  fireEvent.input(screen.getByLabelText('MCP 服务地址'), { target: { value: endpoint } })
  fireEvent.input(screen.getByLabelText('允许的只读工具'), { target: { value: 'prices' } })
  vi.mocked(fetch).mockImplementation(() => new Promise(() => {}))
  await user.click(button('连接并检查'))
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  await user.click(button('取消连接'))
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true)
  await user.type(screen.getByLabelText('访问令牌（可选）'), token)
  await user.click(button('连接并检查'))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  view.rerender(<Plugins host={instance} onClose={props.onClose} />)
  expect(vi.mocked(fetch).mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(hasMcp(instance.scope)).toBe(false)
  expect(hasMcp(host.scope)).toBe(false)
  expect(JSON.stringify(localStorage)).not.toContain(token)
})
