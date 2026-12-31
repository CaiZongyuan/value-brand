import { Capacitor, registerPlugin } from '@capacitor/core'
import { useCallback, useEffectEvent, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { MobileNavigation, NavigationPlugin, SelectTab } from '../../packages/contracts/native-navigation'
import { t, useLocale } from '../../packages/ui/i18n'
import { platform } from './bridge'
import { appearanceAttributes, mobileAppearance } from './appearance'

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

// A native page is presented asynchronously, after restoring the draft and negotiating capabilities.
// Keep the outgoing WebView frame until then, without playing the browser's default crossfade.
export function useChatTab(navigate: Props['navigate'], enabled: boolean) {
  const pending = useRef<() => void>(null)
  const finish = useCallback(() => pending.current?.(), [])
  useLayoutEffect(() => {
    if (!enabled) return
    document.addEventListener('visibilitychange', finish)
    return () => {
      document.removeEventListener('visibilitychange', finish)
      finish()
    }
  }, [enabled, finish])
  function select(tab: SelectTab['tab']) {
    finish()
    if (!enabled || tab !== 'chat' || !document.startViewTransition) return navigate(tab)
    let release!: () => void
    const presented = new Promise<void>(resolve => { release = resolve })
    let limit: number | undefined
    const transition = document.startViewTransition(async () => {
      if (pending.current !== end) return
      limit = window.setTimeout(end, 600)
      navigate(tab)
      await presented
    })
    // A skipped transition rejects ready. A slow or unsupported page must still expose the web fallback.
    void transition.ready.catch(() => {})
    function end() {
      pending.current = null
      clearTimeout(limit)
      transition.skipTransition()
      release()
    }
    pending.current = end
  }
  return { select, finish }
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
      const menu = current()
      const data = { ...menu, ...mobileAppearance(menu.garden) }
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
      subtree: true, childList: true, attributeFilter: [...appearanceAttributes, 'data-keyboard', 'role', 'aria-modal'],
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
