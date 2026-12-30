// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { UpdateHost, UpdateStatus } from '../contracts/updates'
import { setLocale } from '../ui/i18n'
import { UpdateSettings, UpdateNotice } from './index'
import { UpdateProvider } from './status'

const device = vi.hoisted(() => ({ getPlatform: vi.fn(), update: vi.fn(), registerPlugin: vi.fn() }))
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: device.getPlatform }, registerPlugin: device.registerPlugin }))

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

let approve = false
const agent = createAgent({ allow: step => !step.confirm || approve })
const update = vi.fn<UpdateHost['update']>()
const idle: UpdateStatus = { current: '0.3.0-beta.1', phase: 'idle', autoDownload: false }
const next: UpdateStatus = { ...idle, version: '0.3.0', phase: 'available', notes: 'New features <img src="x">' }
const ready: UpdateStatus = { ...next, phase: 'ready' }
const button = (name: string) => screen.findByRole('button', { name })

beforeEach(() => {
  approve = false
  device.getPlatform.mockReturnValue('web')
  device.registerPlugin.mockImplementation(name => {
    expect(name).toBe('VivianUpdates')
    return { update: device.update }
  })
  window.vivianUpdates = { update }
  update.mockResolvedValue(idle)
})
afterEach(() => {
  cleanup()
  localStorage.removeItem('vb-update-later')
  delete window.vivianUpdates
  setLocale('zh-CN')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test.each(['web', 'ios'])('%s omits the native settings and plugin', platform => {
  delete window.vivianUpdates
  device.getPlatform.mockReturnValue(platform)
  expect(render(<UpdateProvider><UpdateNotice /><UpdateSettings /></UpdateProvider>).container.childElementCount).toBe(0)
  expect(device.registerPlugin).not.toHaveBeenCalled()
})

test('a scheduled update appears outside settings, Later dismisses that version and settings still show its notes', async () => {
  let refresh!: () => void
  const unsubscribe = vi.fn()
  window.vivianUpdates = { update, onChange(listener) { refresh = listener; return unsubscribe } }
  const view = render(<UpdateProvider><UpdateNotice /></UpdateProvider>)
  await act(async () => { update.mockResolvedValue(next); refresh() })
  await button('稍后')
  expect(screen.getByText('发现新版本 0.3.0')).toBeTruthy()
  const controls = agent.snapshot().filter(control => !control.offPage)
  expect(controls.map(control => control.label)).toEqual(expect.arrayContaining(['稍后', '查看更新']))
  expect((await agent.act({ steps: [{ ref: '稍后', action: 'press' }] })).ok).toBe(true)
  expect(screen.queryByRole('button')).toBeNull()
  expect(update.mock.calls.map(call => call[0])).toEqual(['status', 'status'])
  view.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
  update.mockResolvedValue(ready)
  render(<UpdateProvider><UpdateNotice /><UpdateSettings /></UpdateProvider>)
  await button('重启并安装')
  expect(screen.getByText(next.notes!)).toBeTruthy()
  expect(screen.queryByText('查看更新')).toBeNull()
  await act(async () => { update.mockResolvedValue({ ...ready, version: '0.3.1' }); refresh() })
  expect(await button('查看更新')).toBeTruthy()
})

test('View update shares the active download, escapes to the same page and never installs on its own', async () => {
  const user = userEvent.setup()
  setLocale('en')
  update.mockResolvedValueOnce(next).mockResolvedValueOnce(ready)
  render(<UpdateProvider><input aria-label="Draft" defaultValue="unsent" /><UpdateNotice /></UpdateProvider>)
  await button('View update')
  expect((await agent.act({ steps: [{ ref: 'View update', action: 'press' }] })).ok).toBe(true)
  await screen.findByRole('dialog', { name: 'Software updates' })
  expect(screen.getByText(next.notes!)).toBeTruthy()
  expect(document.querySelector('img')).toBeNull()
  await user.click(await button('Download now'))
  await button('Restart and install')
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByDisplayValue('unsent')).toBeTruthy()
  expect(update.mock.calls.map(call => call[0])).toEqual(['status', 'download'])
})

test('Android shows a verified update after a background check and only reads status when opening the notice', async () => {
  vi.useFakeTimers()
  delete window.vivianUpdates
  device.getPlatform.mockReturnValue('android')
  device.update.mockResolvedValueOnce({ ...idle, phase: 'checking' }).mockResolvedValueOnce(ready)
  await act(async () => { render(<UpdateProvider><UpdateNotice /></UpdateProvider>) })
  expect(screen.queryByRole('button')).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(1500))
  expect(screen.getByText('版本 0.3.0 已下载')).toBeTruthy()
  await act(async () => { screen.getByRole('button', { name: '查看更新' }).click() })
  expect(screen.getByRole('button', { name: '安装更新' })).toBeTruthy()
  expect(device.update.mock.calls).toEqual([[{ action: 'status' }], [{ action: 'status' }]])
})

test.each(['unsupported', 'current', 'error', 'installing'] as const)('%s never displays a stale prompt', async phase => {
  update.mockResolvedValue({ ...next, phase })
  await act(async () => { render(<UpdateProvider><UpdateNotice /></UpdateProvider>) })
  expect(screen.queryByRole('button')).toBeNull()
})

test('unsupported desktop still shows the installed version, without actions', async () => {
  update.mockResolvedValue({ ...idle, phase: 'unsupported' })
  render(<UpdateSettings />)
  await screen.findByText('已安装 0.3.0-beta.1')
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
})

test('an agent can change settings, check and download, but needs approval for a restart', async () => {
  render(<UpdateSettings />)
  await button('检查更新')
  const controls = agent.snapshot().filter(c => !c.offPage && !['more', 'closed'].includes(c.component))
  for (const control of controls) expect(control.label).toBeTruthy()
  expect(controls.map(c => c.label)).toEqual(expect.arrayContaining(['检查更新', '自动下载更新']))
  update.mockResolvedValueOnce({ ...idle, autoDownload: true })
  const toggle = await agent.act({ steps: [{ ref: '自动下载更新', action: 'setChecked', args: [true] }] })
  expect(toggle.ok, toggle.error?.message).toBe(true)
  expect(update).toHaveBeenLastCalledWith('automatic', true)
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  update.mockResolvedValueOnce(idle)
  screen.getByRole('switch').focus()
  await userEvent.keyboard(' ')
  expect(update).toHaveBeenLastCalledWith('automatic', false)
  update.mockResolvedValueOnce(next).mockResolvedValueOnce(ready)
  expect((await agent.act({ steps: [{ ref: '检查更新', action: 'press' }] })).ok).toBe(true)
  await screen.findByText(next.notes!)
  expect(document.querySelector('img')).toBeNull()
  expect((await agent.act({ steps: [{ ref: '立即下载', action: 'press' }] })).ok).toBe(true)
  await button('重启并安装')
  const restart = { steps: [{ ref: '重启并安装', action: 'press', args: ['立即重启'] }] }
  expect((await agent.act(restart)).ok).toBe(false)
  expect(update).toHaveBeenLastCalledWith('download', undefined)
  approve = true
  update.mockResolvedValueOnce({ ...ready, phase: 'installing' })
  const result = await agent.act(restart)
  expect(result.ok, result.error?.message).toBe(true)
  expect(update).toHaveBeenLastCalledWith('install', undefined)
  await screen.findByText('正在重启并安装…')
})

test('Android opens the system installer in one tap and lets the user recheck an already downloaded update', async () => {
  const user = userEvent.setup()
  delete window.vivianUpdates
  device.getPlatform.mockReturnValue('android')
  device.update.mockResolvedValueOnce(idle).mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...ready, phase: 'installing' })
  setLocale('en')
  render(<UpdateSettings />)
  await screen.findByText('Installed 0.3.0-beta.1')
  expect(device.update).toHaveBeenCalledWith({ action: 'status' })
  await user.click(screen.getByRole('switch', { name: 'Download updates automatically' }))
  expect(device.update).toHaveBeenLastCalledWith({ action: 'automatic', enabled: true })
  const install = await button('Install update')
  await user.click(install)
  expect(device.update).toHaveBeenLastCalledWith({ action: 'install' })
  expect(screen.queryByRole('alertdialog')).toBeNull()
  await screen.findByText('Continue in the system installer.')
  device.update.mockResolvedValue(ready)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect((await agent.act({ steps: [{ ref: 'Install update', action: 'press' }] })).ok).toBe(false)
  const count = device.update.mock.calls.length
  expect((await agent.act({ steps: [{ ref: 'Check for updates', action: 'press' }] })).ok).toBe(true)
  expect(device.update).toHaveBeenCalledTimes(count + 1)
  expect(device.update).toHaveBeenLastCalledWith({ action: 'check' })
})

test('a failed desktop download can retry, cancel a restart with Escape and check again', async () => {
  const user = userEvent.setup()
  update.mockResolvedValueOnce({ ...next, phase: 'error', message: 'download' })
    .mockResolvedValueOnce(ready).mockResolvedValueOnce({ ...idle, phase: 'current' })
  render(<UpdateSettings />)
  await user.click(await button('重新下载'))
  expect(update).toHaveBeenLastCalledWith('download', undefined)
  const restart = await button('重启并安装')
  restart.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('alertdialog')
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(update).toHaveBeenCalledTimes(2)
  await user.click(await button('检查更新'))
  expect(update).toHaveBeenLastCalledWith('check', undefined)
  await screen.findByText('已是最新版本')
})

test('refreshes active downloads while visible and stops polling at rest', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  update.mockResolvedValueOnce({ ...next, phase: 'downloading', percent: 28 })
    .mockResolvedValueOnce({ ...next, phase: 'downloading', percent: 54 }).mockResolvedValueOnce(ready)
  await act(async () => { render(<UpdateSettings />) })
  const progress = screen.getByRole('progressbar', { name: '正在下载 0.3.0' })
  expect(progress.getAttribute('aria-valuenow')).toBe('28')
  await act(() => vi.advanceTimersByTimeAsync(1500))
  expect(progress.getAttribute('aria-valuenow')).toBe('54')
  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(update).toHaveBeenCalledTimes(2)
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(screen.getByRole('button', { name: '重启并安装' })).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(update).toHaveBeenCalledTimes(3)
})

test('an already open profile picks up the startup check once', async () => {
  vi.useFakeTimers()
  update.mockResolvedValueOnce(idle).mockResolvedValueOnce(next)
  await act(async () => { render(<UpdateSettings />) })
  await act(() => vi.advanceTimersByTimeAsync(35_000))
  expect(screen.getByRole('button', { name: '立即下载' })).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(update).toHaveBeenCalledTimes(2)
})

test('a failed preference write keeps the old setting and retry persists the requested value', async () => {
  const user = userEvent.setup()
  update.mockResolvedValueOnce(idle).mockRejectedValueOnce(new Error('disk full'))
    .mockResolvedValueOnce({ ...idle, autoDownload: true })
  render(<UpdateSettings />)
  const toggle = await screen.findByRole('switch')
  await user.click(toggle)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  await user.click(await button('重试'))
  expect(update).toHaveBeenLastCalledWith('automatic', true)
  expect(toggle.getAttribute('aria-checked')).toBe('true')
})

test('can retry bridge and verification failures without exposing native error details', async () => {
  const user = userEvent.setup()
  update.mockRejectedValueOnce(new Error('private path'))
    .mockResolvedValueOnce({ ...idle, phase: 'error', message: 'verification' })
    .mockResolvedValueOnce({ ...idle, phase: 'current', message: 'no-release' })
  render(<UpdateSettings />)
  await user.click(await button('重试'))
  expect(update).toHaveBeenLastCalledWith('status', undefined)
  await screen.findByText('更新验证失败，请重新检查')
  act(() => setLocale('en'))
  await user.click(await button('Retry'))
  expect(update).toHaveBeenLastCalledWith('check', undefined)
  await screen.findByText('No releases on this channel yet.')
  expect(screen.queryByText(/private path/)).toBeNull()
})
