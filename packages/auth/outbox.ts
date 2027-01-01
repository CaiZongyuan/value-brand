import type { DatabaseSync } from 'node:sqlite'
import { createEventStreams } from './events.ts'

export const tokenLifetime = 60

export function ensureOutbox(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_outbox (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      seq INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      PRIMARY KEY (user_id, session_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS auth_outbox_due ON auth_outbox (retry_at);
  `)
}

type Pending = {
  user_id: string
  session_id: string
  seq: number
  attempts: number
  expires_at: number | null
}

type Connection = { user: string; client: string; conn_info?: { device?: string } }

function centrifugo(url: string, key: string, signal: AbortSignal) {
  async function call(method: string, body: object) {
    const response = await fetch(new URL('/api/' + method, url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    })
    if (!response.ok) throw new Error('Centrifugo HTTP request failed')
    // Centrifugo also returns protocol errors with HTTP 200.
    const { result, error } = await response.json()
    if (error || !result) throw new Error('Centrifugo command failed')
    return result
  }

  return async ({ user_id: user, session_id: session, seq }: Pending) => {
    const channel = 'personal:#' + user
    if (!session) {
      await call('publish', { channel, data: { seq } })
      return
    }
    // Centrifugo's own session ID is unrelated to a Better Auth device session.
    const { presence } = await call('presence', { channel })
    for (const connection of Object.values<Connection>(presence)) {
      if (connection.user === user && connection.conn_info?.device === session && connection.client) {
        await call('disconnect', { user, client: connection.client })
      }
    }
  }
}

export function createDispatcher(db: DatabaseSync) {
  ensureOutbox(db)
  db.exec(`
    DELETE FROM auth_outbox WHERE expires_at <= unixepoch() * 1000;
    CREATE TRIGGER IF NOT EXISTS auth_session_removed AFTER DELETE ON auth_session BEGIN
      INSERT OR IGNORE INTO auth_outbox (user_id, session_id, expires_at)
      VALUES (OLD.userId, OLD.id, (unixepoch() + ${tokenLifetime + 30}) * 1000);
    END;
  `)
  const key = process.env.CENTRIFUGO_API_KEY
  const url = process.env.CENTRIFUGO_API_URL || 'http://127.0.0.1:8000'
  const controller = new AbortController()
  const events = createEventStreams(db)
  const send = centrifugo(url, key ?? '', controller.signal)
  const pending = db.prepare('SELECT * FROM auth_outbox WHERE retry_at <= ? ORDER BY retry_at LIMIT ?')
  const acknowledgeLocal = db.prepare(`
    DELETE FROM auth_outbox WHERE (user_id, session_id, seq) IN (
      SELECT value ->> 'user_id', value ->> 'session_id', value ->> 'seq' FROM json_each(?)
    )
  `)
  const exists = db.prepare('SELECT 1 FROM auth_user WHERE id = ?')
  const done = db.prepare('DELETE FROM auth_outbox WHERE user_id = ? AND session_id = ? AND seq = ?')
  const retry = db.prepare(`
    UPDATE auth_outbox SET attempts = attempts + 1, retry_at = ? WHERE user_id = ? AND session_id = ? AND seq = ?
  `)

  async function deliver(item: Pending) {
    const { user_id, session_id, seq, attempts, expires_at } = item
    const needed = expires_at ? expires_at > Date.now() : exists.get(user_id)
    if (needed) {
      try {
        await send(item)
      } catch {
        if (controller.signal.aborted) return
        const delay = Math.min(30_000, 500 * 2 ** attempts)
        retry.run(Date.now() + delay, user_id, session_id, seq)
        return
      }
    }
    // A later commit can replace the pending sequence while the request is in flight.
    if (!controller.signal.aborted) done.run(user_id, session_id, seq)
  }

  let timer: NodeJS.Timeout | undefined
  let publishing = false
  let idle = false
  function pump() {
    let delay = 250
    try {
      if (db.isTransaction) return
      const now = Date.now()
      // Select before flushing so a concurrent commit can never be acknowledged ahead of SSE.
      const batch = publishing ? [] : pending.all(key ? now : Number.MAX_SAFE_INTEGER, key ? 16 : 256) as Pending[]
      events.flush(now)
      if (!batch.length) {
        if (!key && !events.active()) delay = 60_000
        return
      }
      if (!key) {
        acknowledgeLocal.run(JSON.stringify(batch))
        if (!events.active() && batch.length < 256) delay = 60_000
        return
      }
      // At most one legacy batch in flight. Local fan-out continues during timeouts and backoff.
      publishing = true
      void Promise.allSettled(batch.map(deliver)).then(results => {
        publishing = false
        if (results.some(result => result.status === 'rejected')) console.error('实时通知队列更新失败，将自动重试')
      })
    } catch {
      delay = 250
      console.error('实时通知队列读取或更新失败，将自动重试')
    } finally {
      if (!controller.signal.aborted) {
        idle = delay > 250
        timer = setTimeout(pump, delay).unref()
      }
    }
  }

  return {
    subscribe(user: string, session: string, signal: AbortSignal) {
      const stream = events.subscribe(user, session, signal)
      if (idle && !controller.signal.aborted) {
        idle = false
        clearTimeout(timer)
        timer = setTimeout(pump, 250).unref()
      }
      return stream
    },
    disconnect: events.disconnect,
    start() {
      if (!timer && !controller.signal.aborted) timer = setTimeout(pump, 0).unref()
    },
    close() {
      idle = false
      clearTimeout(timer)
      events.close()
      controller.abort()
    },
  }
}
