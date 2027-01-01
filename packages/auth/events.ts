import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../contracts/server.ts'

const encoder = new TextEncoder()
const heartbeat = encoder.encode(': keep-alive\n\n')
const heartbeatMs = 15_000

type Stream = {
  user: string
  send(seq: number, keepAlive: boolean): void
  close(): void
}

export function createEventStreams(db: DatabaseSync) {
  const sessions = new Map<string, Set<Stream>>()
  const initial = db.prepare(`
    SELECT COALESCE((SELECT MAX(seq) FROM auth_changes WHERE user_id = s.userId), 0) AS seq
    FROM auth_session s WHERE s.id = ? AND s.userId = ? AND s.expiresAt > ?
  `)
  // total_changes covers this connection, data_version also catches commits by the Rust writer.
  const changes = db.prepare('SELECT total_changes() AS local, data_version AS remote FROM pragma_data_version')
  const updates = db.prepare(`
    SELECT s.id, s.userId, s.expiresAt, COALESCE(o.seq, 0) AS seq
    FROM auth_session s LEFT JOIN auth_outbox o ON o.user_id = s.userId AND o.session_id = ''
    WHERE s.id IN (SELECT value FROM json_each(?))
  `)
  let previous: ReturnType<typeof changes.get>
  let nextHeartbeat = 0
  let nextExpiry = Infinity
  let closed = false

  function subscribe(user: string, session: string, signal: AbortSignal) {
    if (closed || db.isTransaction) throw new UserError('实时通知暂时不可用', 503)
    const row = initial.get(session, user, new Date().toISOString())
    if (!row) throw new UserError('请重新登录', 401)
    let detach: () => void
    return new ReadableStream<Uint8Array>({
      start(controller) {
        let last = -1
        const connections = sessions.get(session) ?? new Set<Stream>()
        function close() {
          detach()
          controller.close()
        }
        function send(seq: number, keepAlive: boolean) {
          if (seq <= last && !keepAlive) return
          // A stalled reader must reconnect and reconcile instead of queuing old hints.
          if (!controller.desiredSize) return close()
          if (seq > last) {
            controller.enqueue(encoder.encode('data: ' + JSON.stringify({ seq }) + '\n\n'))
            last = seq
          } else controller.enqueue(heartbeat)
        }
        const stream = { user, send, close }
        detach = () => {
          if (!connections.delete(stream)) return
          if (!connections.size) sessions.delete(session)
          signal.removeEventListener('abort', close)
        }
        if (!sessions.size) nextHeartbeat = Date.now() + heartbeatMs
        connections.add(stream)
        sessions.set(session, connections)
        if (signal.aborted) return close()
        signal.addEventListener('abort', close, { once: true })
        send(Number(row.seq), false)
        previous = undefined
      },
      cancel() { detach() },
    }, { highWaterMark: 4 })
  }

  function disconnect(session: string) {
    sessions.get(session)?.forEach(stream => stream.close())
  }

  function flush(now: number) {
    if (!sessions.size) return
    const version = changes.get()!
    const keepAlive = now >= nextHeartbeat
    if (!keepAlive && now < nextExpiry && previous?.local === version.local && previous?.remote === version.remote) return
    // One snapshot validates all live devices, including those with an outstanding legacy retry.
    const rows = updates.all(JSON.stringify([...sessions.keys()])) as {
      id: string; userId: string; expiresAt: string; seq: number
    }[]
    const active = new Map(rows.map(row => [row.id, row]))
    nextExpiry = Infinity
    for (const [id, connections] of sessions) {
      const row = active.get(id)
      const expires = row ? Date.parse(row.expiresAt) : 0
      if (!row || !Number.isFinite(expires) || expires <= now) {
        disconnect(id)
        continue
      }
      nextExpiry = Math.min(nextExpiry, expires)
      for (const stream of connections) {
        if (stream.user === row.userId) stream.send(row.seq, keepAlive)
        else stream.close()
      }
    }
    if (keepAlive) nextHeartbeat = now + heartbeatMs
    previous = version
  }

  return {
    subscribe, disconnect, flush,
    active: () => sessions.size > 0,
    close() {
      closed = true
      for (const id of sessions.keys()) disconnect(id)
    },
  }
}
