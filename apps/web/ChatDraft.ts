import { createContext, createElement, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { Api, Conversation } from '../../packages/contracts'
import type { ServerInfo, Session } from '../../packages/client-runtime'
import { chatDraft, draftKey, draftLifetime, type AppReceipt, type DraftStorage } from '../../packages/client-runtime/draft'
import { mobileDrafts } from '../mobile/draft'
import * as files from './attachmentFiles'

export { draftKey }

const Storage = createContext<Map<string, () => DraftStorage> | undefined>(undefined)

export function SessionDrafts({ api, session, info, rooms, children }: {
  api: Api; session: Session; info: ServerInfo; rooms: Conversation[]; children: ReactNode
}) {
  const lifetime = useMemo(() => draftLifetime(api), [api])
  useLayoutEffect(() => {
    // React can reconnect layout effects on the same mounted provider.
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController()
    const active = lifetime.current
    return () => active.abort()
  }, [lifetime])
  const drafts = useMemo(() => {
    const mobile = mobileDrafts(session, info)
    if (!mobile) return
    const stores = new Map<string, () => DraftStorage>()
    for (const room of rooms) {
      if (room.ownerId !== session.user.id || (room.kind !== 'main' && room.kind !== 'topic')) continue
      const key = draftKey(session.server, info.id, session.user.id, room.id)
      stores.set(key, () => mobile(room.id, lifetime.current.signal))
    }
    return stores
  }, [session, info, rooms, lifetime])
  return createElement(Storage, { value: drafts }, children)
}

export function useChatDraft(api: Api, key: string, onAppReceipt?: AppReceipt) {
  const storage = useContext(Storage)?.get(key)
  const store = chatDraft(api, key, files, storage)
  const state = useSyncExternalStore(store.subscribe, store.snapshot)
  const received = useEffectEvent<AppReceipt>((source, intent) => onAppReceipt?.(source, intent))
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const recover = () => {
      if (!document.hidden) void store.reconcile(signal, received)
    }
    void store.renewDraft(signal, received)
    if (storage) {
      window.addEventListener('online', recover)
      document.addEventListener('visibilitychange', recover)
    }
    return () => {
      controller.abort()
      window.removeEventListener('online', recover)
      document.removeEventListener('visibilitychange', recover)
    }
  }, [store])
  return { ...store, state }
}
