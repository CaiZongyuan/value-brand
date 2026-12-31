import { startTransition, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { mobileAppearance, appearanceAttributes } from '../mobile/appearance'
import type { MobileTab, NativeChatAction } from '../../packages/contracts/native-chat'
import type { Api } from '../../packages/contracts'
import { openNativeChat, type ChatView } from '../mobile/native-chat'
import { useNativeVoice, type VoiceHost } from './NativeVoice'

export type NativeRoute = {
  roomKind: NonNullable<ChatView['roomKind']>
  header: HTMLElement | null
  tabs: NonNullable<ChatView['tabs']>
  connection: string
  navigate(tab: MobileTab): void
  presented(): void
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
  speech: VoiceHost
  handle(action: NativeChatAction, showFull: () => void, close: () => void): void
}

export function useNativeChat(api: Api, route: NativeRoute | undefined, supported: boolean,
  view: NativePageProps['view'] | undefined, speech: VoiceHost, handle: NativePageProps['handle']) {
  const [covered, setCovered] = useState(false)
  const eligible = !!route && !route.blocked && supported
  const active = eligible && !route.full && !covered && (!route.landing || !!view)
  useLayoutEffect(() => {
    if (route && (!eligible || covered || route.full)) route.presented()
    if (route && !route.landing && !route.full && !active) route.showFull()
  }, [active, eligible, covered, route?.landing, route?.full])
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
    page: active && view ? { api, route, view, speech, handle } : undefined,
    canReopen: eligible && !route.landing && route.full && !covered && !!view,
  }
}

// Mount at the page that owns the visible content so each transition starts a fresh action sequence.
export function NativePage({ api, route, view, speech, handle }: NativePageProps) {
  const [ack, setAck] = useState(0)
  const personal = route.roomKind === 'main' || route.roomKind === 'topic'
  const [enhanced, setEnhanced] = useState<boolean>()
  const voice = useNativeVoice(speech, view.rows, personal && enhanced === true)
  const page = useRef<ReturnType<typeof openNativeChat>>(null)
  const leaving = useRef(false)
  function close() {
    voice.cancel()
    page.current?.close()
  }
  const fallback = useEffectEvent(() => {
    close()
    route.showFull()
  })
  const receive = useEffectEvent((action: NativeChatAction) => {
    if (leaving.current) return
    setAck(action.serial)
    if (action.kind === 'back' || action.kind === 'full') {
      close()
      return action.kind === 'full' || view.home ? route.showFull() : route.back()
    }
    if (action.kind === 'navigate') {
      if (view.home && action.tab === 'chat') return
      if (route.tabs.some(tab => tab.id === action.tab)) {
        if (action.tab === 'chat') {
          close()
          return route.navigate(action.tab)
        }
        // Keep the outgoing surface while a lazy destination loads, but retire its input immediately.
        leaving.current = true
        voice.cancel()
        startTransition(() => route.navigate(action.tab))
      }
      return
    }
    if (!voice.handle(action)) handle(action, fallback, close)
  })
  const render = useEffectEvent(() => {
    if (leaving.current || personal && enhanced === undefined) return
    page.current?.update({ ...view, ...voice.frame(), ack, error: voice.error || view.error,
      ...mobileAppearance(view.garden, view.home?.phase) })
  })
  useLayoutEffect(() => {
    const session = openNativeChat(receive, fallback, undefined, personal ? setEnhanced : undefined, route.presented)
    page.current = session
    const theme = new MutationObserver(render)
    theme.observe(document.documentElement, { attributeFilter: appearanceAttributes })
    return () => {
      page.current = null
      session.close(leaving.current)
      leaving.current = false
      theme.disconnect()
      setAck(0)
      setEnhanced(undefined)
    }
  }, [api, personal])
  useLayoutEffect(() => { render() })
  return voice.content
}
