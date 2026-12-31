// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api } from '../../contracts/index.ts'
import { setLocale } from '../../ui/i18n.ts'
import { devicePath, path, type Watch } from './contract.ts'
import { Watches } from './view.tsx'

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

const url = 'https://prices.example.com/room/42'
const server = 'https://fioly.example.com'
const desktop = { id: 'desktop', name: '书房电脑', grant: 'test-grant', platform: 'desktop' as const, online: true, local: false }
const phone = { ...desktop, name: '手机', id: 'phone', local: true, platform: 'android' }
const props = { revision: 0, server, onClose: vi.fn() }
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const back = () => act(() => { window.dispatchEvent(new Event('value-brand-back', { cancelable: true })) })
function names(...labels: string[]) {
  const entries = agent.snapshot().filter(item => !item.offPage && item.component !== 'closed' && item.component !== 'more')
  for (const item of entries) expect(item.label, item.component).toBeTruthy()
  expect(entries.map(item => item.label)).toEqual(expect.arrayContaining(labels))
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  approved = false
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

test('本机填写、预览和返回均不上传，须本人同意，断线后沿用原请求编号', async () => {
  const user = userEvent.setup()
  const sent: unknown[] = []
  const api: Api = async <T,>(route: string, init?: RequestInit) => {
    if (route === devicePath) return { devices: [phone, desktop] } as T
    expect(route).toBe(path)
    if (init) {
      sent.push(JSON.parse(String(init.body)))
      if (sent.length === 1) throw new Error('offline')
    }
    return [] as T
  }
  render(<Watches api={api} {...props} />)
  await screen.findByText('暂无查价任务')
  names('新建查价', '返回', '刷新任务')
  await user.click(button('新建查价'))
  names('公开 JSON 地址', '价格字段', '价格不高于', '币种代码', '检查间隔（分钟）', '核对条件')
  await user.click(button('核对条件'))
  expect(screen.queryByText('核对查价授权')).toBeNull()
  await user.click(screen.getByLabelText('公开 JSON 地址'))
  await user.paste(url + '?token=secret')
  await user.type(screen.getByLabelText('价格不高于'), '420.55')
  await user.click(button('核对条件'))
  expect((await screen.findByRole('alert')).textContent).toContain('移除凭据')
  await user.clear(screen.getByLabelText('公开 JSON 地址'))
  await user.paste(url)
  const edit = await agent.act({ steps: [{ ref: '价格字段', action: 'setValue', args: ['offer.price'] }] })
  expect(edit.ok, edit.error?.message).toBe(true)
  await user.click(button('核对条件'))
  await screen.findByText('核对查价授权')
  expect(screen.getByText(url)).toBeTruthy()
  expect(screen.getByText('≤ CNY 420.55')).toBeTruthy()
  expect(screen.getByText(/私人主对话/).textContent).toContain(server)
  back()
  expect(screen.getByDisplayValue(url)).toBeTruthy()
  await user.click(button('核对条件'))
  await screen.findByRole('radio', { name: /书房电脑/ })
  names('执行设备', '刷新设备', '授权并开始查价')
  expect((button('授权并开始查价') as HTMLButtonElement).disabled).toBe(true)
  const options = agent.snapshot().find(item => item.label === '执行设备')?.items
  const computer = options?.find(item => item.label.includes('书房电脑'))
  expect(computer).toBeDefined()
  const choose = await agent.act({ steps: [{ ref: '执行设备', action: 'setValue', args: [computer!.label] }] })
  expect(choose.ok, choose.error?.message).toBe(true)
  const authorize = { steps: [{ ref: '授权并开始查价', action: 'press' }] }
  expect((await agent.act(authorize)).ok).toBe(false)
  expect(sent).toEqual([])
  approved = true
  expect((await agent.act(authorize)).ok).toBe(true)
  await screen.findByRole('alert')
  await user.click(button('授权并开始查价'))
  await screen.findByText('暂无查价任务')
  expect(sent).toHaveLength(2)
  expect(sent[0]).toEqual(sent[1])
  expect(sent[0]).toEqual({
    device: { deviceId: desktop.id, grant: desktop.grant },
    url, target: 420.55, currency: 'CNY', locale: 'zh-CN', field: 'offer.price', authorize: 'private-main',
    intervalMinutes: 60, requestId: expect.any(String), zone: expect.any(String), deadline: expect.any(Number),
  })
})

test('英文管理与键盘操作、失败记录和撤销确认，任务变动按 revision 读取', async () => {
  setLocale('en')
  const user = userEvent.setup()
  const watch: Watch = {
    device: desktop,
    id: 'watch1', version: 1, state: 'active', currency: 'USD', url, field: 'price', intervalMinutes: 15,
    deadline: Date.now() + 86400000, next: Date.now() + 60000, zone: 'UTC', locale: 'en', target: 450,
    checks: 2, history: [{ error: 'quote', at: 2000 }, { price: 500, at: 1000 }], hit: null, reason: null,
  }
  const actions: string[] = []
  const api: Api = async <T,>(route: string, init?: RequestInit) => {
    if (!init) return [{ ...watch }] as T
    expect(route).toBe(path + '/watch1')
    const { version, action } = JSON.parse(String(init.body))
    expect(version).toBe(watch.version)
    actions.push(action)
    watch.version++
    watch.state = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'active'
    return { ...watch } as T
  }
  const view = render(<Watches {...props} api={api} />)
  await screen.findByText('Watching')
  expect(screen.getByText(/No unambiguous quote/)).toBeTruthy()
  names('New price watch', 'Refresh watches', 'Back')
  button(/Settings and history/).focus()
  await user.keyboard('{Enter}')
  await screen.findByText(/USD 500/)
  await user.click(button(/Check now/))
  await user.click(button(/Pause/))
  await screen.findByText('Paused')
  await user.click(button(/Resume/))
  await screen.findByText('Watching')
  const cancel = button(/Cancel watch/)
  await user.click(cancel)
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Keep watch' }))
  await waitFor(() => expect(document.activeElement).toBe(cancel))
  await user.click(cancel)
  back()
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  await user.click(cancel)
  const step = { steps: [{ ref: 'Confirm cancellation', action: 'press' }] }
  expect((await agent.act(step)).ok).toBe(false)
  expect(actions).toEqual(['check', 'pause', 'resume'])
  approved = true
  expect((await agent.act(step)).ok).toBe(true)
  await screen.findByText('Cancelled')
  watch.history = [{ error: 'network', at: 10000 }]
  view.rerender(<Watches {...props} api={api} revision={1} />)
  await screen.findByText(/Could not reach the source/, { selector: 'p' })
  back()
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('更换账号清除待授权的本机表单', async () => {
  const user = userEvent.setup()
  const view = render(<Watches {...props} api={vi.fn().mockResolvedValue([])} />)
  await user.click(button('新建查价'))
  await user.click(screen.getByLabelText('公开 JSON 地址'))
  await user.paste(url)
  expect(screen.getByDisplayValue(url)).toBeTruthy()
  view.rerender(<Watches {...props} api={vi.fn().mockResolvedValue([])} />)
  await screen.findByText('暂无查价任务')
  await user.click(button('新建查价'))
  expect(screen.queryByDisplayValue(url)).toBeNull()
})

test('旧计划可用键盘选择离线电脑，刷新撤回选择，重新授权和撤权都需要本人确认', async () => {
  const user = userEvent.setup()
  const watch: Watch = {
    id: 'watch2', version: 5, state: 'paused', currency: 'CNY', url, field: 'price', intervalMinutes: 15,
    deadline: Date.now() + 86400000, next: null, zone: 'UTC', locale: 'zh-CN', target: 450,
    checks: 1, history: [{ price: 470, at: 1000 }], hit: null, reason: 'device',
  }
  const sent: unknown[] = []
  const api: Api = async <T,>(route: string, init?: RequestInit) => {
    if (route === devicePath) return { devices: [phone, { ...desktop, online: false }] } as T
    if (!init) return [{ ...watch }] as T
    const input = JSON.parse(String(init.body))
    sent.push(input)
    watch.version++
    if (input.action === 'bind') Object.assign(watch, { state: 'active', reason: null, device: desktop, progress: 'waiting' })
    else Object.assign(watch, { state: 'paused', reason: 'device', device: undefined, progress: undefined })
    return { ...watch } as T
  }
  render(<Watches {...props} api={api} />)
  await user.click(await screen.findByText('选择执行设备'))
  const radio = await screen.findByRole('radio', { name: /书房电脑.*离线/ })
  await user.click(radio)
  await user.click(button('刷新设备'))
  const self = await screen.findByRole('radio', { name: /手机/ })
  expect((button(/授权并恢复/) as HTMLButtonElement).disabled).toBe(true)
  self.focus()
  await user.keyboard('{ArrowDown}')
  const bind = { steps: [{ ref: '授权并恢复', action: 'press' }] }
  expect((await agent.act(bind)).ok).toBe(false)
  approved = true
  expect((await agent.act(bind)).ok).toBe(true)
  await screen.findByText('等待设备')
  expect(screen.getByText(/上次检查/).textContent).toContain('470')
  expect(sent).toEqual([expect.objectContaining({ action: 'bind', version: 5, device: { deviceId: desktop.id, grant: desktop.grant } })])
  const revoke = { steps: [{ ref: '撤销设备授权', action: 'press' }] }
  approved = false
  expect((await agent.act(revoke)).ok).toBe(false)
  approved = true
  expect((await agent.act(revoke)).ok).toBe(true)
  await screen.findByText('待选择设备')
  expect(sent[1]).toMatchObject({ action: 'revoke', version: 6 })
})
