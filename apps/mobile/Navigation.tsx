import { Capacitor, registerPlugin } from '@capacitor/core'
import { useEffectEvent, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { MobileNavigation, NavigationPlugin, SelectTab } from '../../packages/contracts/native-navigation'
import { t, useLocale } from '../../packages/ui/i18n'
import { platform } from './bridge'

type Menu = Pick<MobileNavigation, 'tabs' | 'garden' | 'locale'>
type Props = Omit<Menu, 'locale'> & {
  enabled: boolean
  navigate(tab: SelectTab['tab']): void
  children: ReactNode
}

const blocking = '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], .vb-phone-feedback'
let plugin: NavigationPlugin | undefined

function available() {
  return import.meta.env?.VITE_NATIVE_CHAT === '1' && (platform === 'android' || platform === 'ios') &&
    Capacitor.isPluginAvailable('FiolyNavigation')
}

export function MobileNavigationBar({ tabs, garden, navigate, enabled, children }: Props) {
  const element = useRef<HTMLElement>(null)
  const locale = useLocale()
  const select = useEffectEvent((tab: SelectTab['tab']) => {
    if (enabled && tabs.some(item => item.id === tab)) navigate(tab)
  })
  const refresh = useRef<() => void>(null)
  const current = useEffectEvent(() => ({ tabs, garden, locale }))
  useLayoutEffect(() => {
    const node = element.current
    if (!enabled || !node || !available()) return
    const bar = node
    const host = plugin ??= registerPlugin<NavigationPlugin>('FiolyNavigation')
    let pageId: string | undefined
    let revision = 0
    let last = ''
    let ended = false
    let listener: Awaited<ReturnType<NavigationPlugin['addListener']>> | undefined
    function hide() {
      const previous = pageId
      pageId = undefined
      last = ''
      bar.removeAttribute('data-native')
      bar.style.removeProperty('--native-bar-height')
      if (previous) void host.dismiss({ pageId: previous }).catch(() => {})
    }
    function visible() {
      return !ended && !document.hidden && bar.getBoundingClientRect().height > 0 &&
        !document.documentElement.hasAttribute('data-keyboard') && !document.querySelector(blocking)
    }
    function update() {
      if (!listener || ended) return
      if (!visible()) return hide()
      const data = { ...current(), dark: document.documentElement.dataset.theme === 'dark' }
      const key = JSON.stringify(data)
      if (key === last) return
      last = key
      pageId ??= crypto.randomUUID()
      const frame = { ...data, pageId, revision: ++revision }
      void host.show(frame).then(({ height }) => {
        if (ended || frame.pageId !== pageId || revision !== frame.revision) return
        if (!visible() || !Number.isFinite(height) || height < 44 || height > 180) return hide()
        bar.style.setProperty('--native-bar-height', height + 'px')
        bar.setAttribute('data-native', '')
      }).catch(() => {
        if (frame.pageId === pageId && revision === frame.revision) hide()
      })
    }
    void host.addListener('navigate', event => {
      if (pageId && event?.pageId === pageId && event.revision === revision && visible()) select(event.tab)
    }).then(handle => {
      if (ended) return handle.remove()
      listener = handle
      update()
    }).catch(() => {})
    refresh.current = update
    const resize = new ResizeObserver(update)
    resize.observe(bar)
    const changes = new MutationObserver(update)
    changes.observe(document.documentElement, {
      subtree: true, childList: true, attributeFilter: ['data-theme', 'data-keyboard', 'role', 'aria-modal'],
    })
    document.addEventListener('visibilitychange', update)
    return () => {
      ended = true
      refresh.current = null
      resize.disconnect()
      changes.disconnect()
      document.removeEventListener('visibilitychange', update)
      void listener?.remove().catch(() => {})
      hide()
    }
  }, [enabled])
  useLayoutEffect(() => { refresh.current?.() }, [tabs, garden, locale])
  return <nav ref={element} className="vb-bottom" aria-label={t('底部导航', 'Bottom navigation')}>{children}</nav>
}
