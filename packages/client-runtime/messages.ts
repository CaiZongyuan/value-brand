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

function retryable(error: unknown) {
  if (!(error instanceof HttpError)) return true
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
}

function retryDelay(failures: number) {
  return Math.min(30_000, 1000 * 2 ** (failures - 1))
}

const pageSize = 50

export function conversationHistory(api: Api, roomId: string, paged: boolean,
  publish: (rows?: Message[], error?: unknown, earlier?: boolean) => void) {
  const room = '/api/conversations/' + encodeURIComponent(roomId)
  const path = room + '/messages'
  const reader = messageReader(api, path, paged ? pageSize : undefined)
  let closed = false
  let entries: Message[] | undefined
  let earlier = false
  let revoked = false
  let receipt = 0
  let offline = navigator.onLine === false
  let fetching: AbortController | undefined
  let queued = false
  let before: number | undefined
  let fetchFailures = 0
  let streaming = false
  let fetchTimer: ReturnType<typeof setTimeout> | undefined

  // A native page may report a visible position only once. Keep the highest one until acknowledged.
  let acknowledgedSeq = 0
  let pendingRead: { id: string; seq: number; refresh: () => void } | undefined
  let reading: AbortController | undefined
  let readFailures = 0
  let readTimer: ReturnType<typeof setTimeout> | undefined

  function active() {
    return !closed && !document.hidden && !offline
  }

  function clearReadTimer() {
    clearTimeout(readTimer)
    readTimer = undefined
  }

  function cancelRead() {
    clearReadTimer()
    reading?.abort()
    reading = undefined
    pendingRead = undefined
    readFailures = 0
    acknowledgedSeq = 0
  }

  function clear(error?: unknown) {
    clearTimeout(fetchTimer)
    cancelRead()
    fetchFailures = 0
    streaming = false
    entries = undefined
    before = undefined
    earlier = false
    reader.remember([])
    if (error) {
      revoked = true
      queued = false
      fetching?.abort()
    }
    publish(undefined, error)
  }

  async function flushRead() {
    if (!pendingRead || reading || readTimer !== undefined || !active()) return
    const target = pendingRead
    reading = new AbortController()
    const { signal } = reading
    try {
      await api(room + '/read', {
        ...jsonPost({ seq: target.seq }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      })
      if (signal.aborted) return
      acknowledgedSeq = target.seq
    } catch (error) {
      if (signal.aborted) return
      if (accessLost(error)) return clear(error)
      if (retryable(error)) {
        reading = undefined
        readFailures++
        if (active()) readTimer = setTimeout(() => {
          readTimer = undefined
          void flushRead()
        }, retryDelay(readFailures))
        return
      }
    }
    reading = undefined
    readFailures = 0
    if (target !== pendingRead) void flushRead()
    else {
      pendingRead = undefined
      if (target.seq === acknowledgedSeq) target.refresh()
    }
  }

  async function refetch() {
    clearTimeout(fetchTimer)
    if (closed) return
    if (fetching || document.hidden || offline) {
      queued = true
      return
    }
    const previous = before
    if (!previous) queued = false
    fetching = new AbortController()
    const { signal } = fetching
    const started = receipt
    try {
      const rows = previous
        ? await api<Message[]>(path + '?before=' + previous + (paged ? '&limit=' + pageSize : ''), {
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        })
        : await reader.read(signal, clear)
      if (signal.aborted) return
      fetchFailures = 0
      if (previous) {
        before = undefined
        entries = rows.concat(entries ?? [])
        earlier = rows.length === pageSize && rows[0].seq > 1
      } else if (started !== receipt) {
        queued = true
        return
      } else {
        if (!entries || entries[0]?.id !== rows[0]?.id) earlier = paged && rows.length >= pageSize && rows[0].seq > 1
        const target = pendingRead
        if (target && !rows.some(row => row.seq === target.seq && row.id === target.id)) cancelRead()
        entries = rows
      }
      revoked = false
      reader.remember(entries)
      streaming = entries.some(row => row.status === 'streaming')
      publish(entries, undefined, earlier)
      if (!queued) void flushRead()
    } catch (error) {
      if (signal.aborted) return
      if (accessLost(error)) clear(error)
      else {
        before = undefined
        if (!previous) streaming = false
        // The sync cursor can already cover the only notification for this room.
        if (!previous && retryable(error)) {
          fetchFailures++
          queued = true
        } else fetchFailures = 0
        publish(entries, error, earlier)
      }
    } finally {
      fetching = undefined
      if (active()) {
        if (fetchFailures) fetchTimer = setTimeout(refetch, retryDelay(fetchFailures))
        else if (before || queued) void refetch()
        else if (streaming) fetchTimer = setTimeout(refetch, 1000)
      }
    }
  }
  function resume(event: Event) {
    if (event.type === 'offline') {
      offline = true
      queued = !revoked
    }
    if (event.type === 'online') offline = false
    if (!active()) {
      clearTimeout(fetchTimer)
      clearReadTimer()
    } else if (queued || streaming) void refetch()
    else if (!fetching) void flushRead()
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
      if (closed || revoked || sent.conversationId !== roomId) return
      receipt++
      if (!entries?.some(row => row.id === sent.id)) {
        entries = [...(entries ?? []), sent].sort((a, b) => a.seq - b.seq)
        publish(entries, undefined, earlier)
      }
    },
    async read(seq: number, refresh: () => void) {
      if (closed || document.hidden || seq <= (pendingRead?.seq ?? acknowledgedSeq)) return
      const message = entries?.find(item => item.seq === seq)
      if (!message) return
      pendingRead = { id: message.id, seq, refresh }
      await flushRead()
    },
    close() {
      closed = true
      fetching?.abort()
      clearTimeout(fetchTimer)
      cancelRead()
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', resume)
    },
  }
}
