import { jsonPost, type Api, type Message, type ViewProps } from '../contracts/index.ts'
import { HttpError } from './index.ts'

export type ChatSyncView = ViewProps & {
  messageRevision?: number
  refreshMessages?: () => void
  refreshRooms?: () => void
}

// Each workspace login owns a distinct Api. Only keep small histories across room switches.
const recent = new WeakMap<Api, Map<string, Message[]>>()

export function forgetHistory(api: Api, roomId: string) {
  recent.get(api)?.delete('/api/conversations/' + encodeURIComponent(roomId) + '/messages')
}

export function messageReader(api: Api, path: string, limit?: number) {
  const rooms = recent.get(api) ?? new Map<string, Message[]>()
  recent.set(api, rooms)
  let rows = rooms.get(path) ?? []
  if (limit) rows = rows.slice(-limit)

  async function read(signal: AbortSignal, onInvalidated?: () => void) {
    // Final messages are immutable. Overlap the most recent pair, or the source
    // before the first streaming message and everything that came after it.
    const live = rows.findIndex(message => message.status === 'streaming')
    const start = live < 0 ? rows.length - 2 : live - 1
    const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }
    if (start > 0) {
      const anchor = rows[start]
      const tail = await api<Message[]>(path + '?after=' + (anchor.seq - 1), options)
      signal.throwIfAborted()
      const first = tail[0]
      if (first?.id === anchor.id && first.seq === anchor.seq && first.version <= anchor.version) {
        return rows.slice(0, start).concat(currentVersions(rows.slice(start), tail))
      }
      // A new membership interval or a restored server can invalidate the entire prefix.
      remember([])
      onInvalidated?.()
    }
    const size = limit && Math.max(limit, rows.length)
    const page = await api<Message[]>(size && size <= 500 ? path + '?limit=' + size : path, options)
    return currentVersions(rows, page)
  }

  function remember(messages: Message[]) {
    rows = messages
    rooms.delete(path)
    if (!rows.length || (limit && rows[0].seq > 1) || rows.length > 1000) return
    if (rows.reduce((size, row) => size + row.text.length, 0) > 256 * 1024) return
    rooms.set(path, rows)
    if (rooms.size > 5) rooms.delete(rooms.keys().next().value!)
  }
  return { read, remember }
}

function currentVersions(previous: Message[], rows: Message[]) {
  const known = new Map(previous.map(row => [row.id, row]))
  return rows.map(row => {
    const prior = known.get(row.id)
    return prior && prior.version > row.version ? prior : row
  })
}

export function accessLost(error: unknown) {
  return error instanceof HttpError && [401, 403, 404, 410].includes(error.status)
}

const pageSize = 50

export function conversationHistory(api: Api, roomId: string, paged: boolean,
  publish: (rows?: Message[], error?: unknown, earlier?: boolean) => void) {
  const room = '/api/conversations/' + encodeURIComponent(roomId)
  const path = room + '/messages'
  const reader = messageReader(api, path, paged ? pageSize : undefined)
  const controller = new AbortController()
  const { signal } = controller
  let entries: Message[] | undefined
  let earlier = false
  let revoked = false
  let generation = 0
  let receipt = 0
  let readSeq = 0
  let fetching = false
  let queued = false
  let before: number | undefined
  let offline = navigator.onLine === false
  let failed = false
  let stalled: ReturnType<typeof setTimeout> | undefined

  function clear(error?: unknown) {
    entries = undefined
    before = undefined
    readSeq = 0
    earlier = false
    reader.remember([])
    if (error) {
      revoked = true
      queued = false
      generation++
    }
    publish(undefined, error)
  }

  async function refetch() {
    clearTimeout(stalled)
    if (signal.aborted) return
    if (fetching || document.hidden || offline) {
      queued = true
      return
    }
    const previous = before
    if (!previous) queued = false
    fetching = true
    const started = receipt
    const access = generation
    try {
      const rows = previous
        ? await api<Message[]>(path + '?before=' + previous + (paged ? '&limit=' + pageSize : ''), {
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        })
        : await reader.read(signal, clear)
      if (signal.aborted || access !== generation) return
      if (previous) {
        before = undefined
        entries = rows.concat(entries ?? [])
        earlier = rows.length === pageSize && rows[0].seq > 1
      } else if (started !== receipt) {
        queued = true
        return
      } else {
        if (!entries || entries[0]?.id !== rows[0]?.id) earlier = paged && rows.length >= pageSize && rows[0].seq > 1
        entries = rows
      }
      revoked = false
      reader.remember(entries)
      failed = false
      publish(entries, undefined, earlier)
    } catch (error) {
      if (signal.aborted || access !== generation) return
      failed = true
      if (accessLost(error)) clear(error)
      else {
        before = undefined
        publish(entries, error, earlier)
      }
    } finally {
      fetching = false
      if (!signal.aborted && !document.hidden && !offline) {
        if (before || queued) void refetch()
        else if (entries?.some(row => row.status === 'streaming')) stalled = setTimeout(refetch, failed ? 4000 : 1000)
      }
    }
  }
  function resume(event: Event) {
    if (event.type === 'offline') {
      offline = true
      queued = true
    }
    if (event.type === 'online') offline = false
    if (document.hidden || offline) clearTimeout(stalled)
    else if (queued || failed || entries?.some(row => row.status === 'streaming')) void refetch()
  }
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('online', resume)
  window.addEventListener('offline', resume)
  return {
    refetch,
    earlier(all = false) {
      const first = entries?.[0]?.seq
      if (!earlier || !first || before) return
      before = first
      if (all) paged = false
      if (!fetching) void refetch()
    },
    received(sent: Message) {
      if (signal.aborted || revoked || sent.conversationId !== roomId) return
      receipt++
      if (!entries?.some(row => row.id === sent.id)) {
        entries = [...(entries ?? []), sent].sort((a, b) => a.seq - b.seq)
        publish(entries, undefined, earlier)
      }
    },
    async read(seq: number, refresh: () => void) {
      if (signal.aborted || document.hidden || seq <= readSeq || !entries?.some(item => item.seq === seq)) return
      const access = generation
      readSeq = seq
      try {
        await api(room + '/read', jsonPost({ seq }))
        if (!signal.aborted) refresh()
      } catch (error) {
        if (signal.aborted || access !== generation) return
        if (readSeq === seq) readSeq = 0
        if (accessLost(error)) clear(error)
      }
    },
    close() {
      controller.abort()
      clearTimeout(stalled)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', resume)
    },
  }
}
