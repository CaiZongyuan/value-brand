import { HttpError } from './index.ts'
import { jsonPost, type Api, type Attachment, type Draft, type Message } from '../contracts/index.ts'
import { t } from '../ui/i18n.ts'

type Contents = {
  text: string
  voiceCall?: true
  mentions: string[]
  attachments: Attachment[]
  replyTo?: string
}
type Snapshot = Contents & {
  execution?: Draft['execution']
  clientMessageId?: string
  pending?: boolean
  nextText?: string
  sendError?: unknown
  uploading?: string
  uploadError?: { files: File[]; reason: unknown }
}

function empty(): Contents {
  return { text: '', mentions: [], attachments: [] }
}

function restore(key: string): Snapshot {
  try {
    const draft: Partial<Snapshot> = JSON.parse(localStorage.getItem(key) || '{}')
    return {
      text: typeof draft.text === 'string' ? draft.text : '',
      attachments: Array.isArray(draft.attachments) ? draft.attachments.filter(file => file?.id && file.name) : [],
      mentions: Array.isArray(draft.mentions) ? draft.mentions.filter(id => typeof id === 'string') : [],
      replyTo: draft.replyTo,
      clientMessageId: draft.clientMessageId,
      nextText: typeof draft.nextText === 'string' ? draft.nextText : undefined,
      voiceCall: draft.voiceCall === true ? true : undefined,
      execution: draft.execution,
    }
  } catch {
    return empty()
  }
}

// An upload or receipt can arrive after switching away from this room and back.
const sessions = new WeakMap<Api, Map<string, ReturnType<typeof createDraft>>>()

export function draftKey(server: string, instance: string, user: string, room: string) {
  return ['vb', server, instance, user, room, 'draft'].join(':')
}

type FilePolicy = {
  byteLimit: number
  fileLimit: number
  limits(): string
  exceedsLimits(files: Attachment[]): boolean
}

function createDraft(api: Api, key: string, { byteLimit, fileLimit, limits, exceedsLimits }: FilePolicy) {
  let state = restore(key)
  const listeners = new Set<() => void>()
  function update(next: Snapshot) {
    state = next
    listeners.forEach(listener => listener())
  }
  function save(next: Snapshot) {
    const { text, mentions, replyTo, attachments, clientMessageId, execution, voiceCall, nextText } = next
    try {
      if (state.pending && restore(key).clientMessageId !== state.clientMessageId) return update(next)
      if (text || mentions.length || replyTo || attachments.length) {
        localStorage.setItem(key, JSON.stringify({ text, mentions, replyTo, attachments, clientMessageId, execution, voiceCall, nextText }))
      } else {
        localStorage.removeItem(key)
      }
    } catch {
      // Storage can be blocked or full. Keep the draft in this session.
    }
    update(next)
  }
  function edit(changes: Partial<Contents>) {
    if (state.pending) return
    save({ ...state, voiceCall: undefined, ...changes, clientMessageId: undefined, execution: undefined, sendError: undefined,
      nextText: changes.text === undefined ? state.nextText : undefined })
  }
  function editText(text: string) {
    // An edit may already be in transit when the native editor receives the pending flag.
    if (state.pending) save({ ...state, nextText: text })
    else edit({ text })
  }
  async function renewDraft(signal: AbortSignal) {
    for (const file of state.attachments.slice(0, fileLimit)) {
      if (signal.aborted || state.pending || state.clientMessageId) return
      try {
        await api('/api/files/' + encodeURIComponent(file.id), { method: 'HEAD', signal })
      } catch (error) {
        if (signal.aborted || state.pending || !state.attachments.includes(file)) return
        if (error instanceof HttpError && [403, 404, 410].includes(error.status)) {
          const message = t('附件已失效，请移除并重新选择', 'Remove and reselect this expired attachment')
          update({ ...state, sendError: new Error(message + ' · ' + file.name) })
          return
        }
      }
    }
  }
  async function send(path: string, target?: Draft['execution']) {
    if (state.pending || state.uploading || state.uploadError) return
    const { text, mentions, attachments, replyTo } = state
    if ((!text.trim() && !attachments.length) || exceedsLimits(attachments)) return
    const draft = {
      text: text.trim(), mentions, attachments, replyTo,
      voiceCall: state.voiceCall,
      clientMessageId: state.clientMessageId || crypto.randomUUID(),
      execution: state.clientMessageId ? state.execution : target,
    }
    save({ ...draft, pending: true, nextText: state.nextText })
    try {
      const message = await api<Message>(path, jsonPost(draft))
      save({ ...empty(), text: state.nextText ?? '' })
      return message
    } catch (sendError) {
      // A rejected target was never enqueued. A lost receipt must retry the exact original destination.
      if (draft.execution && sendError instanceof HttpError && [403, 409].includes(sendError.status)) {
        save({ ...state, pending: false, clientMessageId: undefined, execution: undefined, sendError })
      } else update({ ...state, pending: false, sendError })
    }
  }
  async function upload(files: File[]) {
    if (state.pending || state.uploading) return
    for (const [index, item] of files.entries()) {
      update({ ...state, uploading: item.name, uploadError: undefined })
      try {
        if (!item.size || item.size > byteLimit || state.attachments.length >= fileLimit) throw new Error(limits())
        const body = new FormData()
        body.append('file', item)
        const file = await api<Attachment>('/api/files', { method: 'POST', body })
        edit({ attachments: [...state.attachments, file] })
      } catch (reason) {
        update({ ...state, uploading: undefined, uploadError: { files: files.slice(index), reason } })
        return
      }
    }
    update({ ...state, uploading: undefined })
  }
  return {
    edit, editText, send, upload, renewDraft,
    dismissUpload() {
      const remaining = state.uploadError?.files.slice(1)
      update({ ...state, uploadError: undefined })
      if (remaining?.length) void upload(remaining)
    },
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function chatDraft(api: Api, key: string, files: FilePolicy) {
  let drafts = sessions.get(api)
  if (!drafts) {
    drafts = new Map()
    sessions.set(api, drafts)
  }
  let store = drafts.get(key)
  if (!store) {
    store = createDraft(api, key, files)
    drafts.set(key, store)
  }
  return store
}
