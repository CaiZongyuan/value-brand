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
