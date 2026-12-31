import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../packages/contracts'
import type { NativeChecklist, NativeChecklistAction } from '../../packages/contracts/native-chat'
import { createListWriter } from '../../packages/light-apps/list-writer'
import { extractChecklist } from '../../packages/light-apps/seed'
import { listLimits, newListItem, openList, subscribeLists, type ListSeed, type LocalList } from '../../packages/light-apps/store'

const loading: NativeChecklist = { state: 'loading' }

function openChecklist(scope: string, source: string, seed: ListSeed, create: boolean,
  show: (value: NativeChecklist) => void, fallback: () => void) {
  let active = true
  let reading = 0
  let stored: LocalList | undefined
  let pending: LocalList | undefined
  let earliestRevision = 0
  let error: 'save' | 'conflict' | undefined

  function render() {
    if (!active) return
    const list = pending ?? stored
    if (!list || !stored) return show({ state: 'available' })
    show({
      state: 'ready', revision: stored.revision, title: list.title, items: list.items, draft: list.draft,
      saved: stored.saved, pending: !!pending && !error, error,
    })
  }

  const writer = createListWriter(scope, update => {
    reading++
    pending = update.pending
    error = update.failure
    if (update.committed) stored = update.committed
    render()
  })

  async function read(initialize = false) {
    if (!active || pending) return
    const request = ++reading
    try {
      const value = await openList(scope, source, initialize ? seed : undefined)
      if (!active || request !== reading) return
      // Accept keystrokes in flight across our own commits, but never across a different editor's write.
      if (value?.revision !== stored?.revision) earliestRevision = value?.revision ?? 0
      stored = value
      render()
    } catch {
      if (active && request === reading) fallback()
    }
  }

  function act(action: NativeChecklistAction) {
    if (!active) return
    if (action.op === 'use') {
      if (!stored) void read(true)
      return
    }
    if (!stored || action.revision < earliestRevision || action.revision > stored.revision) return
    const list = pending ?? stored
    switch (action.op) {
      case 'check': {
        const item = list.items.find(entry => entry.id === action.itemId)
        if (item && item.checked !== action.checked) {
          writer.change(list, { items: list.items.map(entry => entry === item ? { ...entry, checked: action.checked } : entry) })
        }
        break
      }
      case 'remove': {
        const items = list.items.filter(entry => entry.id !== action.itemId)
        if (items.length !== list.items.length) writer.change(list, { items })
        break
      }
      case 'draft':
        if (list.draft !== action.text) writer.change(list, { draft: action.text })
        break
      case 'add': {
        const text = action.text.trim()
        if (!text || list.items.length >= listLimits.count) return
        writer.change(list, { items: [...list.items, newListItem(text)], draft: '' })
        break
      }
      case 'save':
        if (!list.saved && !error) writer.change(list, { saved: true })
        break
      case 'retry':
        if (error === 'save') writer.retry()
        break
      case 'reload':
        if (error) {
          writer.discard()
          void read()
        }
        break
    }
  }

  const refresh = () => void read()
  const unsubscribe = subscribeLists(scope, refresh, source)
  window.addEventListener('focus', refresh)
  void read(create)
  return {
    act,
    allowCreation() {
      if (!create && !stored) void read(true)
      create = true
    },
    close() {
      active = false
      unsubscribe()
      window.removeEventListener('focus', refresh)
    },
  }
}

export function useNativeChecklists(scope: string, messages: Map<string, Message>, enabled: boolean,
  localRequest: string | undefined, showFull: (() => void) | undefined) {
  const fallback = useEffectEvent(() => showFull?.())
  const editors = useRef(new Map<string, ReturnType<typeof openChecklist>>())
  const [values, setValues] = useState(() => new Map<string, NativeChecklist>())
  const sources = useMemo(() => {
    const lists = new Map<string, ListSeed>()
    if (!enabled) return lists
    for (const message of messages.values()) {
      if (message.sender.kind !== 'agent' || message.status !== 'sent' || message.voiceCall ||
        (message.replyTo && messages.get(message.replyTo)?.voiceCall)) continue
      const seed = extractChecklist(message.text)
      if (seed) lists.set(message.id, seed)
    }
    return lists
  }, [enabled, messages])

  useLayoutEffect(() => {
    const current = editors.current
    return () => {
      for (const editor of current.values()) editor.close()
      current.clear()
    }
  }, [scope])

  useLayoutEffect(() => {
    for (const [id, editor] of editors.current) {
      if (sources.has(id)) continue
      editor.close()
      editors.current.delete(id)
      setValues(previous => {
        const next = new Map(previous)
        next.delete(id)
        return next
      })
    }
    for (const [id, seed] of sources) {
      const message = messages.get(id)!
      const create = !message.replyTo || message.replyTo === localRequest
      const current = editors.current.get(id)
      if (current) {
        if (create) current.allowCreation()
        continue
      }
      const source = JSON.stringify([message.conversationId, id])
      const editor = openChecklist(scope, source, seed, create, value => {
        setValues(previous => new Map(previous).set(id, value))
      }, fallback)
      editors.current.set(id, editor)
    }
  }, [scope, sources, messages, localRequest])

  return {
    rows: useMemo(() => {
      const result = new Map<string, NativeChecklist>()
      for (const id of sources.keys()) result.set(id, values.get(id) ?? loading)
      return result
    }, [sources, values]),
    act(action: NativeChecklistAction) {
      if (sources.has(action.id)) editors.current.get(action.id)?.act(action)
    },
  }
}
