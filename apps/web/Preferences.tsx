import { useEffect, useLayoutEffect, useState } from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Button, Modal } from '../../packages/ui/controls'
import { Check, Languages, Monitor, Moon, Sun } from '../../packages/ui/icons'
import { setLocale, t, useLocale, type Locale } from '../../packages/ui/i18n'
import { updateAppearance } from '../mobile/bridge'
import { clientProduct } from '../../products/client'

type Theme = 'system' | 'light' | 'dark'
const themeKey = 'vb-theme'

function savedTheme(): Theme {
  const pref = localStorage.getItem(themeKey)
  return pref === 'dark' || pref === 'light' ? pref : 'system'
}

function applyTheme(theme: Theme) {
  const dark =
    theme === 'dark' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  const root = document.documentElement
  root.dataset.theme = dark ? 'dark' : 'light'
  if (!document.querySelector('.garden-landscape')) syncBars()
}

export function syncBars(background = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
  dark = document.documentElement.dataset.theme === 'dark', bottom?: string) {
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background)
  updateAppearance(dark, background, bottom)
}

export function usePreferences() {
  const locale = useLocale()
  useLayoutEffect(() => {
    document.documentElement.lang = locale
    document.title = clientProduct.name + t(' · 个人助手', ' · Personal assistant')
  }, [locale])
  useLayoutEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => applyTheme(savedTheme())
    sync()
    system.addEventListener('change', sync)
    return () => system.removeEventListener('change', sync)
  }, [])
  useEffect(() => {
    function dismissLayer(event: Event) {
      const layer = document.querySelector(
        '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
      )
      if (!layer) return
      event.preventDefault()
      event.stopImmediatePropagation()
      const target = document.activeElement ?? layer
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
      )
    }
    window.addEventListener('value-brand-back', dismissLayer)
    return () => window.removeEventListener('value-brand-back', dismissLayer)
  }, [])
}

export function Preferences({ login = false }: { login?: boolean }) {
  const [open, setOpen] = useState(false)
  const [theme, setTheme] = useState(savedTheme)
  const locale = useLocale()
  const label = t('外观与语言', 'Appearance and language')
  return (
    <>
      <Button
        className="vb-preferences"
        variant="ghost"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        <Languages />
        {login ? t('中文 / EN', 'EN / 中文') : <span>{label}</span>}
      </Button>
      {open && (
        <Modal title={label} onClose={() => setOpen(false)}>
          <div className="vb-settings">
            <fieldset>
              <legend>{t('外观', 'Appearance')}</legend>
              <RadioGroup<Theme>
                aria-label={t('外观', 'Appearance')}
                className="vb-segments"
                value={theme}
                onValueChange={(value) => {
                  if (!value) return
                  setTheme(value)
                  localStorage.setItem(themeKey, value)
                  applyTheme(value)
                }}
              >
                <Radio value="system">
                  <Monitor />
                  {t('跟随系统', 'System')}
                </Radio>
                <Radio value="light">
                  <Sun />
                  {t('浅色', 'Light')}
                </Radio>
                <Radio value="dark">
                  <Moon />
                  {t('深色', 'Dark')}
                </Radio>
              </RadioGroup>
            </fieldset>
            <fieldset>
              <legend>{t('语言', 'Language')}</legend>
              <RadioGroup<Locale>
                aria-label={t('语言', 'Language')}
                className="vb-segments"
                value={locale}
                onValueChange={(value) => {
                  if (value) setLocale(value)
                }}
              >
                <Radio value="zh-CN" lang="zh-CN">
                  {locale === 'zh-CN' && <Check size={16} />}简体中文
                </Radio>
                <Radio value="en" lang="en">
                  {locale === 'en' && <Check size={16} />}English
                </Radio>
              </RadioGroup>
            </fieldset>
          </div>
        </Modal>
      )}
    </>
  )
}
