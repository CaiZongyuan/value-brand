// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { HealthSummary } from '../../apps/mobile/health'
import { setLocale } from '../ui/i18n'
import { HealthPanel } from './index'

const health = vi.hoisted(() => ({
  status: vi.fn<() => Promise<{ available: boolean; granted: boolean }>>(),
  requestAccess: vi.fn<() => Promise<{ granted: boolean }>>(),
  today: vi.fn<() => Promise<HealthSummary>>(),
  isPluginAvailable: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isPluginAvailable: health.isPluginAvailable },
  registerPlugin: (name: string) => name === 'VivianHealth' ? health : undefined,
}))

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
Element.prototype.getAnimations = () => []
Element.prototype.checkVisibility = () => true
const user = userEvent.setup()
let allow = false
const agent = createAgent({ allow: step => !step.confirm || allow })
const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
const onShare = vi.fn()
const button = (name: string) => screen.getByRole('button', { name })
const load = async () => {
  render(<HealthPanel onShare={onShare} />)
  await user.click(await screen.findByRole('button', { name: '读取今日摘要' }))
}

beforeEach(() => {
  allow = false
  health.isPluginAvailable.mockReturnValue(true)
  health.status.mockResolvedValue({ available: true, granted: true })
  health.requestAccess.mockResolvedValue({ granted: true })
  health.today.mockResolvedValue({ steps: 4321, distanceMeters: 2890.5, sleepMinutes: 391 })
})
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('explains access, handles refusal and waits for a separate read even after permission is granted', async () => {
  health.status.mockResolvedValue({ available: true, granted: false })
  health.requestAccess.mockResolvedValueOnce({ granted: false })
  render(<HealthPanel onShare={onShare} />)
  await screen.findByText(/摘要仅在本机显示/)
  expect(health.requestAccess).not.toHaveBeenCalled()
  expect((await press('选择授权项目')).ok).toBe(false)
  expect(health.requestAccess).not.toHaveBeenCalled()
  await user.click(button('选择授权项目'))
  await screen.findByText(/未获得读取权限/)
  expect(health.today).not.toHaveBeenCalled()
  await user.click(button('选择授权项目'))
  await screen.findByRole('button', { name: '读取今日摘要' })
  expect(health.today).not.toHaveBeenCalled()
  expect(onShare).not.toHaveBeenCalled()
})

test('the preview only includes checked items, cancellation clears it and sharing needs confirmation', async () => {
  render(<HealthPanel onShare={onShare} />)
  await screen.findByRole('button', { name: '读取今日摘要' })
  expect((await press('读取今日摘要')).ok).toBe(false)
  expect(health.today).not.toHaveBeenCalled()
  allow = true
  expect((await press('读取今日摘要')).ok).toBe(true)
  await screen.findByText('4,321')
  expect(screen.queryByText('确认加入草稿')).toBeNull()
  expect(onShare).not.toHaveBeenCalled()
  for (const name of ['步数', '距离', '睡眠']) {
    const field = screen.getByRole('checkbox', { name })
    expect(field.getAttribute('aria-checked')).toBe('false')
    field.focus()
    await user.keyboard(' ')
    expect(field.getAttribute('aria-checked')).toBe('true')
  }
  const controls = agent.snapshot().filter(item => !item.offPage)
  for (const control of controls) expect(control.label).toBeTruthy()
  expect(controls.map(item => item.label)).toEqual(expect.arrayContaining([
    '重新读取', '选择要加入私聊草稿的项目', '步数', '距离', '睡眠', '取消', '确认加入草稿',
  ]))
  expect(JSON.stringify(controls)).not.toMatch(/4,321|2,890|391/)
  expect((await press('取消')).ok).toBe(true)
  expect(screen.queryByText('私聊草稿预览')).toBeNull()
  expect(onShare).not.toHaveBeenCalled()
  expect((await agent.act({ steps: [{ ref: '距离', action: 'setChecked', args: [true] }] })).ok).toBe(true)
  const preview = screen.getByText(/我的健康摘要/).textContent
  expect(preview).toContain('\n距离 2,890.5 米')
  expect(preview).not.toMatch(/步数|睡眠/)
  allow = false
  expect((await press('确认加入草稿')).ok).toBe(false)
  expect(onShare).not.toHaveBeenCalled()
  allow = true
  expect((await press('确认加入草稿')).ok).toBe(true)
  expect(onShare).toHaveBeenCalledExactlyOnceWith(preview)
  expect(screen.queryByText('私聊草稿预览')).toBeNull()
})

test('missing or unsupported devices never request access or read', async () => {
  health.isPluginAvailable.mockReturnValueOnce(false)
  const panel = render(<HealthPanel onShare={onShare} />)
  await screen.findByText(/无法使用 Health Connect/)
  expect(health.status).not.toHaveBeenCalled()
  panel.unmount()
  health.status.mockResolvedValue({ available: false, granted: false })
  render(<HealthPanel onShare={onShare} />)
  await screen.findByText(/无法使用 Health Connect/)
  expect(screen.queryByRole('button')).toBeNull()
  expect(health.requestAccess).not.toHaveBeenCalled()
  expect(health.today).not.toHaveBeenCalled()
})

test('partial data preserves real zeros, rejects invalid numbers and relocalizes the selected draft', async () => {
  health.today.mockResolvedValue({ steps: 0, sleepMinutes: NaN, distanceMeters: -1 })
  await load()
  await screen.findByText(/其余项目未授权/)
  const fields = screen.getAllByRole('checkbox')
  expect(fields).toHaveLength(1)
  await user.click(fields[0])
  act(() => setLocale('en'))
  const preview = screen.getByText(/My health summary/).textContent
  expect(preview).toContain('\nSteps 0')
  expect(preview).not.toMatch(/Sleep|Distance/)
  await user.click(button('Add to draft'))
  expect(onShare).toHaveBeenCalledExactlyOnceWith(preview)
  expect(health.today).toHaveBeenCalledTimes(1)
})

test('empty data and revocation clear a previous preview and never substitute a value', async () => {
  await load()
  await user.click(screen.getByRole('checkbox', { name: '步数' }))
  health.today.mockResolvedValueOnce({})
  await user.click(button('重新读取'))
  await screen.findByText(/暂无可读记录/)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByText('确认加入草稿')).toBeNull()
  health.today.mockRejectedValueOnce({ code: 'PERMISSION_DENIED' })
  await user.click(button('重新读取'))
  await screen.findByText(/未获得读取权限/)
  expect(screen.queryByText('4,321')).toBeNull()
  expect(onShare).not.toHaveBeenCalled()
})

test('refreshing a reading requires a fresh selection for the updated values', async () => {
  await load()
  await user.click(screen.getByRole('checkbox', { name: '睡眠' }))
  expect(screen.getByText(/我的健康摘要/).textContent).toContain('睡眠 391 分钟')
  health.today.mockResolvedValueOnce({ sleepMinutes: 425 })
  await user.click(button('重新读取'))
  await screen.findByText('425 分钟')
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByText('确认加入草稿')).toBeNull()
  expect(onShare).not.toHaveBeenCalled()
})

test('a failed read is recoverable and never displays native exception data', async () => {
  health.today.mockRejectedValueOnce(new Error('sensitive'))
  await load()
  expect((await screen.findByRole('alert')).textContent).not.toContain('sensitive')
  await user.click(button('重新检查'))
  await user.click(await screen.findByRole('button', { name: '读取今日摘要' }))
  await screen.findByText('4,321')
  expect(onShare).not.toHaveBeenCalled()
})

test('backgrounding clears the preview and invalidates delayed results even after returning', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  function switchApps() {
    act(() => {
      hidden.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }
  await load()
  await user.click(screen.getByRole('checkbox', { name: '睡眠' }))
  switchApps()
  expect(screen.queryByText('确认加入草稿')).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  let finish!: (value: HealthSummary) => void
  health.today.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await user.click(button('读取今日摘要'))
  switchApps()
  await act(async () => finish({ steps: 802 }))
  await waitFor(() => expect(button('读取今日摘要').hasAttribute('aria-busy')).toBe(false))
  expect(screen.queryByText('802')).toBeNull()
  expect(health.today).toHaveBeenCalledTimes(2)
  expect(onShare).not.toHaveBeenCalled()
})
