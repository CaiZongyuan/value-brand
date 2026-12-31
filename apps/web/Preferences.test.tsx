// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { AgentControlsProvider } from '../../packages/agent-ui'
import { CompanionProvider } from '../../packages/companion'
import type { ViewProps } from '../../packages/contracts'
import { AssistantSettings } from './AssistantSettings'
import { Preferences, usePreferences } from './Preferences'
import { Bloom, BrandIcon } from './ui'
import { getLocale, setLocale, t } from '../../packages/ui/i18n'
import { localizeError } from '../../packages/ui/errors'

HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
document.head.append(
  Object.assign(document.createElement('style'), { textContent: '[popover] { display:block !important }' }),
)
const agent = createAgent()

function Preview() {
  const icon = usePreferences()
  const [value, setValue] = useState('')
  return (
    <BrandIcon value={icon}>
      <Bloom />
      <input
        aria-label={t('草稿', 'Draft')}
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Preferences />
    </BrandIcon>
  )
}

afterEach(() => {
  cleanup()
  document.querySelectorAll('link[data-product-icon]').forEach(link => link.remove())
  setLocale('zh-CN')
  localStorage.clear()
  vi.unstubAllGlobals()
})

test('presets switch by keyboard without clearing input and restore independently of theme and locale', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  const user = userEvent.setup()
  const root = document.documentElement
  localStorage.setItem('vb-theme', 'dark')
  localStorage.setItem('vb-preset', 'unknown')
  const page = render(<Preview />)
  expect(root.dataset.preset).toBe('garden')
  await user.type(screen.getByLabelText('草稿'), '未发送的内容')
  await user.click(screen.getByRole('button', { name: '外观与语言' }))
  const active = await screen.findByRole('radio', { name: '时光花园', checked: true })
  active.focus()
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('radio', { name: '经典', checked: true })).toBe(document.activeElement)
  expect(root.dataset.preset).toBe('classic')
  expect(localStorage.getItem('vb-preset')).toBe('classic')
  expect(root.dataset.theme).toBe('dark')
  await user.click(screen.getByRole('radio', { name: 'English' }))
  expect(screen.getByRole('radio', { name: 'Classic', checked: true })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByLabelText('Draft')).toHaveProperty('value', '未发送的内容')
  page.unmount()
  render(<Preview />)
  const result = await agent.act({ steps: [{ ref: 'Appearance and language', action: 'press' }] })
  expect(result.ok).toBe(true)
  expect(await screen.findByRole('radio', { name: 'Classic', checked: true })).toBeTruthy()
  await user.click(screen.getByRole('radio', { name: 'Daylight Garden' }))
  expect(root.dataset.preset).toBe('garden')
  expect(root.dataset.theme).toBe('dark')
})

test('a failed preset save keeps the current selection and can be retried', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  const user = userEvent.setup()
  render(<Preview />)
  await user.click(screen.getByRole('button', { name: '外观与语言' }))
  const classic = await screen.findByRole('radio', { name: '经典' })
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage full', 'QuotaExceededError')
  })
  try {
    await user.click(classic)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(document.documentElement.dataset.preset).toBe('garden')
    expect(screen.getByRole('radio', { name: '时光花园', checked: true })).toBeTruthy()
    await user.click(classic)
    expect(document.documentElement.dataset.preset).toBe('classic')
    expect(screen.queryByRole('alert')).toBeNull()
  } finally {
    write.mockRestore()
  }
})

test('偏好页按组展开形象、解锁高级控制并回显对话展示选择', async () => {
  const api = vi.fn().mockResolvedValue({ enabled: false, models: [] })
  const view: ViewProps = {
    api, user: { id: 'me', role: 'user', name: 'A', email: '' }, revision: 0, community: false,
    profile: { assistant: '', nickname: '', instructions: '', tone: '', autoMemory: true },
    refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  const user = userEvent.setup()
  localStorage.setItem('pet', JSON.stringify({ enabled: false }))
  render(<AgentControlsProvider view={view} storageKey="profile">
    <CompanionProvider storageKey="pet">
      <AssistantSettings view={view} mainKey="draft" mainId="main" />
    </CompanionProvider>
  </AgentControlsProvider>)
  const release = screen.getByRole('button', { name: /^版本 / })
  expect(release.textContent).toContain('连续轻点版本号 7 次解锁')
  const appearance = await agent.act({ steps: [{ ref: '助手形象', action: 'setOpen', args: [true] }] })
  expect(appearance.ok, appearance.error?.message).toBe(true)
  expect(screen.getByRole('switch', { name: '助手宠物' })).toBeTruthy()
  for (let i = 0; i < 6; i++) await user.click(release)
  expect(screen.getByText('再轻点 1 次')).toBeTruthy()
  expect(api).not.toHaveBeenCalled()
  await user.click(release)
  const labels = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component)).map(item => item.label)
  expect(labels.every(Boolean)).toBe(true)
  expect(labels).toEqual(expect.arrayContaining(['高级控制', '对话展示', '模型与用量', '工具连接']))
  api.mockResolvedValueOnce({ execution: 'device', searchProviders: [], mcpTools: [], mcpStatus: 'disabled' })
  await user.click(screen.getByRole('button', { name: '工具连接' }))
  expect(await screen.findByText('在「应用」的本机插件中连接只读服务。')).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '工具连接' })).toBeNull())
  const display = screen.getByRole('button', { name: '对话展示' })
  expect(display.textContent).toContain('思考 折叠 · 工具 折叠 · 显示上下文')
  await user.click(display)
  for (const name of ['显示上下文用量', '对话动效']) {
    const toggle = await screen.findByRole('switch', { name })
    toggle.focus()
    await user.keyboard(' ')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  }
  await user.click(screen.getByRole('button', { name: '完成' }))
  await waitFor(() => expect(document.activeElement).toBe(display))
  expect(display.textContent).toContain('隐藏上下文')
  await user.click(screen.getByRole('switch', { name: '高级控制' }))
  expect(screen.queryByRole('button', { name: '对话展示' })).toBeNull()
  expect(localStorage.getItem('profile:agent-controls')).toBe('off')
})

test('the language and appearance controls preserve a draft and follow system changes only in system mode', async () => {
  const setDarkIcon = vi.fn()
  vi.stubGlobal('valueBrand', { setDarkIcon })
  const favicon = document.createElement('link')
  favicon.dataset.productIcon = 'favicon.ico'
  document.head.append(favicon)
  const media = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', (query: string) =>
    query.includes('prefers-color-scheme') ? media : Object.assign(new EventTarget(), { matches: false }),
  )
  const user = userEvent.setup()
  render(<Preview />)
  await user.type(screen.getByLabelText('草稿'), '周六 3 pm')
  const icon = document.querySelector('img.vb-bloom')!
  expect(icon.getAttribute('src')).toBe('fioly-web.png')
  expect(favicon.getAttribute('href')).toBe('./icons/light/favicon.ico')
  expect(document.documentElement.dataset.theme).toBe('light')
  media.matches = true
  act(() => { media.dispatchEvent(new Event('change')) })
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect(icon.getAttribute('src')).toBe('icons/dark/icon-128.png')
  expect(favicon.getAttribute('href')).toBe('./icons/dark/favicon.ico')
  expect(setDarkIcon).toHaveBeenLastCalledWith(true)
  const result = await agent.act({ steps: [{ ref: '外观与语言', action: 'press' }] })
  expect(result.ok).toBe(true)
  await user.click(await screen.findByRole('radio', { name: '浅色' }))
  media.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(icon.getAttribute('src')).toBe('fioly-web.png')
  expect(favicon.getAttribute('href')).toBe('./icons/light/favicon.ico')
  expect(setDarkIcon).toHaveBeenLastCalledWith(false)
  await user.click(screen.getByRole('radio', { name: 'English' }))
  expect(document.documentElement.lang).toBe('en')
  expect(getLocale()).toBe('en')
  expect(localStorage.getItem('vb-locale')).toBe('en')
  expect(localStorage.getItem('vb-theme')).toBe('light')
  expect(localizeError('邮箱或密码错误')).toBe('Check your email and password.')
  expect(localizeError('周六 3 pm')).toBe('周六 3 pm')
  act(() => {
    window.dispatchEvent(new Event('value-brand-back', { cancelable: true }))
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByLabelText('Draft')).toHaveProperty('value', '周六 3 pm')
})
