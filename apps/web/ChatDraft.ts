import { useEffect, useSyncExternalStore } from 'react'
import type { Api } from '../../packages/contracts'
import { chatDraft } from '../../packages/client-runtime/draft'
import * as files from './attachmentFiles'

export { draftKey } from '../../packages/client-runtime/draft'

export function useChatDraft(api: Api, key: string) {
  const store = chatDraft(api, key, files)
  const state = useSyncExternalStore(store.subscribe, store.snapshot)
  const { renewDraft } = store
  useEffect(() => {
    const controller = new AbortController()
    void renewDraft(controller.signal)
    return () => controller.abort()
  }, [renewDraft])
  return { ...store, state }
}
