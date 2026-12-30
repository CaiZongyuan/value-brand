// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { Preferences, usePreferences } from './Preferences'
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
  usePreferences()
  const [value, setValue] = useState('')
  return (
    <>
      <input
        aria-label={t('草稿', 'Draft')}
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Preferences />
    </>
  )
}

afterEach(() => {
  cleanup()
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

test('the language and appearance controls preserve a draft and follow system changes only in system mode', async () => {
  const media = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', (query: string) =>
    query.includes('prefers-color-scheme') ? media : Object.assign(new EventTarget(), { matches: false }),
  )
  const user = userEvent.setup()
  render(<Preview />)
  await user.type(screen.getByLabelText('草稿'), '周六 3 pm')
  expect(document.documentElement.dataset.theme).toBe('light')
  media.matches = true
  media.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBe('dark')
  const result = await agent.act({ steps: [{ ref: '外观与语言', action: 'press' }] })
  expect(result.ok).toBe(true)
  await user.click(await screen.findByRole('radio', { name: '浅色' }))
  media.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBe('light')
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
