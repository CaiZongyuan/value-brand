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
  '.personal-pending', '.dir-proposal', '.cm-poll button', '.vb-toast', '.vb-update-notice', '[role="alertdialog"]',
  '.vb-compose-menu[data-open]',
  '[role="dialog"]:not([data-ending-style])', '.vb-voice-row', '.vb-phone-feedback', '.vb-review-files',
].join(', ')

export function useNativeChat(api: Api, route: NativeRoute | undefined, supported: boolean, view: Omit<ChatView, 'ack' | 'dark'> | undefined,
  handle: (action: NativeChatAction, showFull: () => void) => void) {
  const [ack, setAck] = useState(0)
  const [covered, setCovered] = useState(false)
  const page = useRef<ReturnType<typeof openNativeChat>>(null)
  const eligible = !!route && !route.landing && !route.blocked && supported
  const active = eligible && !route.full && !covered
  const ready = active && !!view
  const fallback = useEffectEvent(() => {
    page.current?.close()
    route?.showFull()
  })
  const receive = useEffectEvent((action: NativeChatAction) => {
    if (!ready) return
    setAck(action.serial)
    if (action.kind === 'back') return route.back()
    if (action.kind === 'full') return route.showFull()
    if (action.kind === 'navigate') {
      if (route.tabs.some(tab => tab.id === action.tab)) {
        page.current?.close()
        route.navigate(action.tab)
      }
      return
    }
    handle(action, fallback)
  })
  const render = useEffectEvent(() => {
    if (view) page.current?.update({ ...view, ack, dark: document.documentElement.dataset.theme === 'dark' })
  })
  useLayoutEffect(() => {
    if (route && !route.landing && !route.full && !active) fallback()
  }, [active, route?.landing, route?.full])
  useLayoutEffect(() => {
    if (!eligible) return
    const check = () => {
      const blocked = !!document.querySelector(overlays)
      setCovered(blocked)
      if (blocked && page.current) fallback()
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true })
    check()
    return () => observer.disconnect()
  }, [eligible])
  useLayoutEffect(() => {
    if (!ready || document.querySelector(overlays)) return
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
  }, [api, ready])
  useLayoutEffect(() => { render() })
  return { active, canReopen: eligible && route.full && !covered && !!view }
}
