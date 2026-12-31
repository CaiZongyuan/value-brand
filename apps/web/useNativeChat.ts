import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { MobileTab, NativeChatAction } from '../../packages/contracts/native-chat'
import type { Api } from '../../packages/contracts'
import { openNativeChat, type ChatView } from '../mobile/native-chat'

export type NativeRoute = {
  roomKind: NonNullable<ChatView['roomKind']>
  header: HTMLElement | null
  tabs: NonNullable<ChatView['tabs']>
  connection: string
  navigate(tab: MobileTab): void
  topics(): void
  newTopic(): void
  revoked(): void
  garden: boolean
  landing: boolean
  returning: boolean
  blocked: boolean
  full: boolean
  showFull(): void
  reopen(): void
  back(): void
}

// These views load independently of message history, including approvals rendered in portals.
const overlays = [
  '.personal-pending', '.dir-proposal', '.garden-proposal button', '.cm-poll button', '.vb-toast', '.vb-update-notice', '[role="alertdialog"]',
  '.vb-compose-menu[data-open]',
  '[role="dialog"]:not([data-ending-style])', '.vb-voice-row', '.vb-phone-feedback', '.vb-review-files',
].join(', ')

export type NativePageProps = {
  api: Api
  route: NativeRoute
  view: Omit<ChatView, 'ack' | 'dark'>
  handle(action: NativeChatAction, showFull: () => void, close: () => void): void
}

export function useNativeChat(api: Api, route: NativeRoute | undefined, supported: boolean,
  view: NativePageProps['view'] | undefined, handle: NativePageProps['handle']) {
  const [covered, setCovered] = useState(false)
  const eligible = !!route && !route.blocked && supported
  const active = eligible && !route.full && !covered && (!route.landing || !!view)
  useLayoutEffect(() => {
    if (route && !route.landing && !route.full && !active) route.showFull()
  }, [active, route?.landing, route?.full])
  useLayoutEffect(() => {
    if (!eligible) return
    const check = () => setCovered(!!document.querySelector(overlays))
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-open', 'data-ending-style'] })
    check()
    return () => observer.disconnect()
  }, [eligible])
  return {
    active,
    page: active && view ? { api, route, view, handle } : undefined,
    canReopen: eligible && !route.landing && route.full && !covered && !!view,
  }
}

// Mount at the page that owns the visible content so each transition starts a fresh action sequence.
export function NativePage({ api, route, view, handle }: NativePageProps) {
  const [ack, setAck] = useState(0)
  const page = useRef<ReturnType<typeof openNativeChat>>(null)
  const close = () => page.current?.close()
  const fallback = useEffectEvent(() => {
    close()
    route.showFull()
  })
  const receive = useEffectEvent((action: NativeChatAction) => {
    setAck(action.serial)
    if (action.kind === 'back') return view.home ? route.showFull() : route.back()
    if (action.kind === 'full') return route.showFull()
    if (action.kind === 'navigate') {
      if (view.home && action.tab === 'chat') return
      if (route.tabs.some(tab => tab.id === action.tab)) {
        close()
        route.navigate(action.tab)
      }
      return
    }
    handle(action, fallback, close)
  })
  const render = useEffectEvent(() => {
    page.current?.update({ ...view, ack, dark: document.documentElement.dataset.theme === 'dark' })
  })
  useLayoutEffect(() => {
    const session = openNativeChat(receive, fallback)
    page.current = session
    const theme = new MutationObserver(render)
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => {
      page.current = null
      session.close()
      theme.disconnect()
      setAck(0)
    }
  }, [api])
  useLayoutEffect(() => { render() })
  return null
}
