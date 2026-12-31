import { HttpError } from './index.ts'
import { acceptedMessage } from './receipt.ts'
import { jsonPost, type Api, type Attachment, type Draft, type Message } from '../contracts/index.ts'
import { t } from '../ui/i18n.ts'

type Contents = {
  text: string
  voiceCall?: true
  mentions: string[]
  attachments: Attachment[]
  replyTo?: string
}
export type LocalAppIntent = { id: string; kind: 'create' | 'revise' | 'use' | 'ask' }
export type AppReceipt = (source: Message, intent: LocalAppIntent) => void
type Snapshot = Contents & {
  localApp?: LocalAppIntent
  execution?: Draft['execution']
  clientMessageId?: string
  restoring?: boolean
  pending?: boolean
  nextText?: string
  sendError?: unknown
  uploading?: string
  uploadError?: { files: File[]; reason: unknown }
}

function empty(): Contents {
  return { text: '', mentions: [], attachments: [] }
}

export type DraftStorage = {
  roomId: string
  userId: string
  signal: AbortSignal
  messageReceipt: boolean
  open(): Promise<{ generation: string; value?: string; revision: number }>
  save(generation: string, revision: number, value: string | null): Promise<{ revision: number }>
}

function decode(value: string | null | undefined): Snapshot {
  if (value == null) return empty()
  const draft: Partial<Snapshot> = JSON.parse(value)
  if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
      (draft.text !== undefined && typeof draft.text !== 'string') ||
      (draft.clientMessageId !== undefined && typeof draft.clientMessageId !== 'string')) throw new Error('Invalid draft')
  if (draft.localApp !== undefined && (!draft.clientMessageId || !draft.localApp ||
      typeof draft.localApp.id !== 'string' || !draft.localApp.id || !['create', 'revise', 'use', 'ask'].includes(draft.localApp.kind))) {
    throw new Error('Invalid app draft')
  }
  return {
    text: typeof draft.text === 'string' ? draft.text : '',
    localApp: draft.localApp,
    attachments: Array.isArray(draft.attachments) ? draft.attachments.filter(file => file?.id && file.name) : [],
    mentions: Array.isArray(draft.mentions) ? draft.mentions.filter(id => typeof id === 'string') : [],
    replyTo: draft.replyTo,
    clientMessageId: draft.clientMessageId,
    nextText: typeof draft.nextText === 'string' ? draft.nextText : undefined,
    voiceCall: draft.voiceCall === true ? true : undefined,
    execution: draft.execution,
  }
}

function restore(key: string): Snapshot {
  try { return decode(localStorage.getItem(key)) }
  catch { return empty() }
}

function encode(snapshot: Snapshot) {
  const { text, mentions, replyTo, attachments, clientMessageId, execution, voiceCall, nextText } = snapshot
  if (!text && !mentions.length && !replyTo && !attachments.length && !clientMessageId && !nextText) return null
  return JSON.stringify({ text, mentions, replyTo, attachments, clientMessageId, execution, voiceCall, nextText, localApp: snapshot.localApp })
}

// A native clear has a revision but no payload to hash.
function clearStamp(revision: number) {
  return revision + ':clear'
}

// Identify the exact native write without persisting a second copy of the message.
async function writeStamp(revision: number, value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return revision + ':' + btoa(String.fromCharCode(...new Uint8Array(hash)))
}

function storageError() {
  return new Error(t('草稿保存失败，已暂停发送。请复制当前内容，重开应用后核对草稿。',
    'Draft save failed. Sending paused. Copy your text and check the draft after reopening the app.'))
}

// Rooms share the login lifetime. Leaving a room alone must not cancel its uploads.
type DraftLifetime = { current: AbortController }
const sessions = new WeakMap<Api, { lifetime: DraftLifetime; drafts: Map<string, ReturnType<typeof createDraft>> }>()

function sessionFor(api: Api) {
  let session = sessions.get(api)
  if (!session || session.lifetime.current.signal.aborted) {
    session = { lifetime: { current: new AbortController() }, drafts: new Map() }
    sessions.set(api, session)
  }
  return session
}

export function draftLifetime(api: Api) {
  return sessionFor(api).lifetime
}

export function draftKey(server: string, instance: string, user: string, room: string) {
  return ['vb', server, instance, user, room, 'draft'].join(':')
}

type FilePolicy = {
  byteLimit: number
  fileLimit: number
  limits(): string
  exceedsLimits(files: Attachment[]): boolean
}

function createDraft(api: Api, key: string, { byteLimit, fileLimit, limits, exceedsLimits }: FilePolicy,
  lifetime: DraftLifetime, connect?: () => DraftStorage) {
  let state: Snapshot = connect ? { ...empty(), restoring: true } : restore(key)
  let storage: DraftStorage | undefined
  let opening: Promise<void> | undefined
  const confirmedKey = key + ':nativeRevision'
  const pendingKey = key + ':nativeWrite'
  let generation: string | undefined
  let revision = 0
  let queued: string | null | undefined
  let writing: Promise<void> | undefined
  let failed = false
  let delivering = false
  let checking: AbortSignal | undefined
  const listeners = new Set<() => void>()
  function loginSignal() {
    return storage?.signal ?? lifetime.current.signal
  }
  function update(next: Snapshot) {
    if (loginSignal().aborted) return
    state = next
    listeners.forEach(listener => listener())
  }
  function mirror(value: string | null) {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  }
  function confirmRevision() {
    localStorage.setItem(confirmedKey, String(revision))
    localStorage.removeItem(pendingKey)
  }
  function pause(current = state) {
    failed = true
    update({ ...current, restoring: false, pending: delivering, sendError: storageError() })
  }

  // One outstanding native write per room. Edits replace the queued value, never the in-flight request.
  function schedule() {
    const owner = storage
    const token = generation
    if (!owner || owner.signal.aborted || !token || writing || failed || queued === undefined) return
    writing = Promise.resolve().then(async () => {
      while (!owner.signal.aborted && queued !== undefined && !failed) {
        const value = queued
        queued = undefined
        const stamp = value === null ? clearStamp(revision + 1) : await writeStamp(revision + 1, value)
        if (owner.signal.aborted || failed) return
        localStorage.setItem(pendingKey, stamp)
        const saved = await owner.save(token, revision, value)
        if (owner.signal.aborted) return
        if (saved.revision !== revision + 1) {
          generation = undefined
          return pause()
        }
        revision = saved.revision
        confirmRevision()
      }
    }).catch(() => {
      if (!owner.signal.aborted) pause()
    }).finally(() => {
      if (owner.signal.aborted) return
      writing = undefined
      schedule()
    })
  }
  async function durable() {
    await opening
    while (writing && !storage?.signal.aborted) await writing
    return !!generation && queued === undefined && !failed && !storage?.signal.aborted
  }
  async function initialize(owner: DraftStorage) {
    let restored: Snapshot | undefined
    let original: string | null | undefined
    try { original = localStorage.getItem(key) }
    catch { original = undefined }
    try {
      const opened = await owner.open()
      if (owner.signal.aborted) return
      if (!opened.generation || !Number.isSafeInteger(opened.revision) || opened.revision < 0) throw storageError()
      revision = opened.revision
      restored = revision === 0 ? decode(original) : decode(opened.value)
      const value = encode(restored)
      // SQLite may have committed before the reply reached us. Only the submitted bytes can confirm that write.
      const pending = localStorage.getItem(pendingKey)
      const committed = revision > 0 && pending?.startsWith(revision + ':') &&
        pending === (opened.value == null ? clearStamp(revision) : await writeStamp(revision, opened.value))
      if (owner.signal.aborted) return
      if (queued === undefined) {
        if (original === undefined) return pause(restored)
        // An older build may have edited the rollback copy since both stores last agreed.
        const sameBase = committed || (revision > 0 && localStorage.getItem(confirmedKey) === String(revision))
        if (sameBase && original !== value) {
          restored = decode(original)
          queued = encode(restored)
        } else if (!revision) {
          queued = value
        } else if (original !== value) mirror(value)
      } else {
        if (failed || (revision && !committed && value !== queued && value !== encode(decode(original)))) return pause()
        restored = { ...state, restoring: false }
      }
      if (revision) confirmRevision()
      update(restored)
      generation = opened.generation
      schedule()
    } catch {
      if (owner.signal.aborted) return
      if (queued === undefined) update(restored ?? restore(key))
      pause()
    }
  }
  function save(next: Snapshot) {
    if (loginSignal().aborted) return
    const value = encode(next)
    if (connect) queued = value
    try {
      if (!connect && state.pending && restore(key).clientMessageId !== state.clientMessageId) return update(next)
      mirror(value)
    } catch {
      if (connect) return pause(next)
    }
    if (connect) {
      if (failed && !generation) return pause(next)
      failed = false
      schedule()
    }
    update(next)
  }
  function edit(changes: Partial<Contents>) {
    if (state.pending) return
    save({ ...state, voiceCall: undefined, ...changes, clientMessageId: undefined, execution: undefined, localApp: undefined, sendError: undefined,
      nextText: changes.text === undefined ? state.nextText : undefined })
  }
  function editText(text: string) {
    // An edit may already be in transit when the native editor receives the pending flag.
    if (state.pending) save({ ...state, nextText: text })
    else edit({ text })
  }
  async function reconcile(signal: AbortSignal, onAppReceipt?: AppReceipt) {
    const owner = storage
    const current = state
    const { clientMessageId } = current
    if (!owner?.messageReceipt || !clientMessageId || current.pending || current.restoring || failed ||
      owner.signal.aborted || signal.aborted || (checking && !checking.aborted)) return
    const request = AbortSignal.any([signal, owner.signal])
    checking = request
    try {
      const message = await acceptedMessage(api, owner.roomId, owner.userId, { ...current, clientMessageId }, request)
      if (!message || request.aborted || state !== current || !!current.localApp !== ('localApp' in message && message.localApp === true)) return
      if (current.localApp) onAppReceipt?.(message, current.localApp)
      save({ ...empty(), text: current.nextText ?? '' })
      return message
    } catch {
      // A missing or inconclusive receipt keeps the original request available for manual retry.
    } finally {
      if (checking === request) checking = undefined
    }
  }
  async function renewDraft(signal: AbortSignal, onAppReceipt?: AppReceipt) {
    if (lifetime.current.signal.aborted) return
    if (connect) {
      if (!storage || storage.signal.aborted) {
        storage = connect()
        generation = undefined
        writing = undefined
        opening = initialize(storage)
      }
      if (!await durable() || signal.aborted) return
      if (await reconcile(signal, onAppReceipt)) await durable()
    }
    for (const file of state.attachments.slice(0, fileLimit)) {
      if (signal.aborted || loginSignal().aborted || state.pending || state.clientMessageId) return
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
  async function send(path: string, target?: Draft['execution'], intent?: LocalAppIntent) {
    const login = loginSignal()
    if (state.pending || state.uploading || state.uploadError || login.aborted) return
    const { text, mentions, attachments, replyTo } = state
    if ((!text.trim() && !attachments.length) || exceedsLimits(attachments)) return
    const localApp = state.clientMessageId ? state.localApp : intent
    const draft = {
      text: text.trim(), mentions, attachments, replyTo,
      voiceCall: state.voiceCall,
      clientMessageId: state.clientMessageId || crypto.randomUUID(),
      execution: state.clientMessageId ? state.execution : localApp ? undefined : target,
    }
    const owner = storage
    save({ ...draft, localApp, pending: true, nextText: state.nextText, restoring: state.restoring })
    if (connect) {
      const persisted = await durable()
      if (!persisted || owner !== storage || !state.pending || state.clientMessageId !== draft.clientMessageId) return
    }
    delivering = true
    try {
      const message = await api<Message>(localApp ? path + '?localApp=1' : path, {
        ...jsonPost(draft), signal: AbortSignal.any([login, AbortSignal.timeout(30000)]),
      })
      delivering = false
      if (login.aborted || state.clientMessageId !== draft.clientMessageId) return
      save({ ...empty(), text: state.nextText ?? '' })
      return message
    } catch (sendError) {
      delivering = false
      if (login.aborted || state.clientMessageId !== draft.clientMessageId) return
      // A rejected target was never enqueued. A lost receipt must retry the exact original destination.
      if (draft.execution && sendError instanceof HttpError && [403, 409].includes(sendError.status)) {
        save({ ...state, pending: false, clientMessageId: undefined, execution: undefined, sendError })
      } else {
        update({ ...state, pending: false, sendError })
        if (storage && (!(sendError instanceof HttpError) || !sendError.status || sendError.status >= 500)) {
          return reconcile(storage.signal)
        }
      }
    }
  }
  async function upload(files: File[]) {
    const login = loginSignal()
    if (state.pending || state.uploading || login.aborted) return
    for (const [index, item] of files.entries()) {
      update({ ...state, uploading: item.name, uploadError: undefined })
      try {
        if (!item.size || item.size > byteLimit || state.attachments.length >= fileLimit) throw new Error(limits())
        const body = new FormData()
        body.append('file', item)
        const signal = AbortSignal.any([login, AbortSignal.timeout(30000)])
        const file = await api<Attachment>('/api/files', { method: 'POST', body, signal })
        if (login.aborted) return
        edit({ attachments: [...state.attachments, file] })
      } catch (reason) {
        if (login.aborted) return
        update({ ...state, uploading: undefined, uploadError: { files: files.slice(index), reason } })
        return
      }
    }
    update({ ...state, uploading: undefined })
  }
  return {
    edit, editText, send, upload, renewDraft, reconcile,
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

export function chatDraft(api: Api, key: string, files: FilePolicy, connect?: () => DraftStorage) {
  const { drafts, lifetime } = sessionFor(api)
  let store = drafts.get(key)
  if (!store) {
    store = createDraft(api, key, files, lifetime, connect)
    drafts.set(key, store)
  }
  return store
}
