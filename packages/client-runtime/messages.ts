import type { Api, Message, ViewProps } from '../contracts/index.ts'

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

export function messageReader(api: Api, path: string) {
  const rooms = recent.get(api) ?? new Map<string, Message[]>()
  recent.set(api, rooms)
  let rows = rooms.get(path) ?? []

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
      if (first?.id === anchor.id && first.seq === anchor.seq && first.version === anchor.version) {
        return rows.slice(0, start).concat(tail)
      }
      // A new membership interval or a restored server can invalidate the entire prefix.
      remember([])
      onInvalidated?.()
    }
    return api<Message[]>(path, options)
  }

  function remember(messages: Message[]) {
    rows = messages
    rooms.delete(path)
    if (!rows.length || rows.length > 1000 || rows.reduce((size, row) => size + row.text.length, 0) > 256 * 1024) return
    rooms.set(path, rows)
    if (rooms.size > 5) rooms.delete(rooms.keys().next().value!)
  }
  return { read, remember }
}
