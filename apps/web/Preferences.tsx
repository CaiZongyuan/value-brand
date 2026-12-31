import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Button, Modal } from '../../packages/ui/controls'
import { Check, Languages, Monitor, Moon, Sun } from '../../packages/ui/icons'
import { setLocale, t, useLocale, type Locale } from '../../packages/ui/i18n'
import { updateAppearance } from '../mobile/bridge'
import { clientProduct } from '../../products/client'
import { Bloom } from './ui'

type Theme = 'system' | 'light' | 'dark'
type Preset = 'garden' | 'classic'
const themeKey = 'vb-theme'
const presetKey = 'vb-preset'

function savedPreset(): Preset {
  return localStorage.getItem(presetKey) === 'classic' ? 'classic' : 'garden'
}

function subscribePreset(update: () => void) {
  window.addEventListener('vb-preset-change', update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener('vb-preset-change', update)
    window.removeEventListener('storage', update)
  }
}

export function usePreset() {
  return useSyncExternalStore(subscribePreset, savedPreset)
}

function savedTheme(): Theme {
  const pref = localStorage.getItem(themeKey)
  return pref === 'dark' || pref === 'light' ? pref : 'system'
}

function applyTheme(theme: Theme) {
  const dark =
    theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const root = document.documentElement
  root.dataset.theme = dark ? 'dark' : 'light'
  if (!root.dataset.scene) syncBars()
  if (!clientProduct.iconSet) return clientProduct.icon
  const dir = './icons/' + root.dataset.theme + '/'
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[data-product-icon]')) {
    const path = dir + link.dataset.productIcon
    if (link.getAttribute('href') !== path) link.href = path
  }
  window.valueBrand?.setDarkIcon?.(dark)
  return dark ? 'icons/dark/icon-128.png' : clientProduct.icon
}

export function syncBars(background = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
  dark = getComputedStyle(document.documentElement).colorScheme === 'dark', bottom?: string) {
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background)
  updateAppearance(dark, background, bottom)
}

export function usePreferences() {
  const locale = useLocale()
  const preset = usePreset()
  const [icon, setIcon] = useState(clientProduct.icon)
  useLayoutEffect(() => {
    document.documentElement.lang = locale
    document.title = clientProduct.name + t(' · 个人助手', ' · Personal assistant')
  }, [locale])
  useLayoutEffect(() => {
    document.documentElement.dataset.preset = preset
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => setIcon(applyTheme(savedTheme()))
    sync()
    system.addEventListener('change', sync)
    window.addEventListener('vb-theme-change', sync)
    return () => {
      system.removeEventListener('change', sync)
      window.removeEventListener('vb-theme-change', sync)
    }
  }, [preset])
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
  return icon
}

export function Preferences({ login = false, profile = false }: { login?: boolean; profile?: boolean }) {
  const [open, setOpen] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [theme, setTheme] = useState(savedTheme)
  const locale = useLocale()
  const preset = usePreset()
  const presetLabel = t('界面预设', 'Interface preset')
  const label = t('外观与语言', 'Appearance and language')
  const presetName = preset === 'garden' ? t('时光花园', 'Daylight Garden') : t('经典', 'Classic')
  return (
    <>
      <Button
        className="vb-preferences"
        variant="ghost"
        aria-label={label}
        aria-haspopup="dialog"
        title={label}
        onClick={() => setOpen(true)}
      >
        <Languages />
        {login ? t('外观 · 中文 / EN', 'Style · EN / 中文') : <span>{label}</span>}
        {profile && <small>{presetName} · {locale === 'zh-CN' ? '简中' : 'EN'}</small>}
      </Button>
      {open && (
        <Modal title={label} onClose={() => { setOpen(false); setSaveFailed(false) }}>
          <div className="vb-settings">
            <fieldset>
              <legend>{presetLabel}</legend>
              <RadioGroup<Preset>
                aria-label={presetLabel}
                className="vb-presets"
                value={preset}
                onValueChange={value => {
                  if (!value) return
                  try {
                    localStorage.setItem(presetKey, value)
                  } catch {
                    setSaveFailed(true)
                    return
                  }
                  setSaveFailed(false)
                  window.dispatchEvent(new Event('vb-preset-change'))
                }}
              >
                {(['garden', 'classic'] as const).map(value => (
                  <Radio key={value} value={value}>
                    <span className="vb-preset-preview" data-preview={value} aria-hidden="true">
                      <Bloom />
                    </span>
                    {value === 'garden' ? t('时光花园', 'Daylight Garden') : t('经典', 'Classic')}
                    {value === preset && <Check size={16} />}
                  </Radio>
                ))}
              </RadioGroup>
              {saveFailed && <p className="vb-error" role="alert">
                {t('无法保存预设，请检查本机存储后重试。', 'Check device storage and try saving the preset again.')}
              </p>}
            </fieldset>
            <fieldset>
              <legend>{t('外观', 'Appearance')}</legend>
              <RadioGroup<Theme>
                aria-label={t('外观', 'Appearance')}
                className="vb-segments vb-themes"
                value={theme}
                onValueChange={(value) => {
                  if (!value) return
                  setTheme(value)
                  localStorage.setItem(themeKey, value)
                  window.dispatchEvent(new Event('vb-theme-change'))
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
