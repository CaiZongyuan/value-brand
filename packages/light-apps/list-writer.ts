import { ListConflict, saveList, type LocalList } from './store.ts'

export type ListEdit = Partial<Pick<LocalList, 'title' | 'draft' | 'saved' | 'items'>>
export type ListWrite = { pending?: LocalList; failure?: 'save' | 'conflict'; committed?: LocalList }

// Input may keep arriving while IndexedDB commits. Carry its revision forward, never its older fields.
export function createListWriter(scope: string, notify: (state: ListWrite) => void) {
  let pending: LocalList | undefined
  let failure: ListWrite['failure']
  let writing: Promise<boolean> | undefined

  async function flush() {
    try {
      while (pending) {
        const snapshot = pending
        const saved = await saveList(scope, snapshot)
        if (pending === snapshot) {
          pending = undefined
          notify({ committed: saved })
        } else {
          pending = { ...pending, revision: saved.revision }
        }
      }
      return true
    } catch (error) {
      failure = error instanceof ListConflict ? 'conflict' : 'save'
      notify({ pending, failure })
      return false
    } finally {
      writing = undefined
    }
  }

  return {
    get writing() { return writing },
    change(list: LocalList, fields: ListEdit) {
      pending = { ...(pending ?? list), ...fields }
      notify({ pending, failure })
      if (!failure) writing ??= flush()
    },
    retry() {
      if (!failure || !pending) return
      failure = undefined
      notify({ pending })
      writing = flush()
    },
    discard() {
      if (writing) return
      failure = undefined
      pending = undefined
      notify({})
    },
  }
}
