import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { SignJWT } from 'jose'
import type { Change, SyncPage } from '../contracts/index.ts'
import { UserError, type App, type Base, type Notify } from '../contracts/server.ts'
import { ensureOutbox, tokenLifetime } from './outbox.ts'

export function createNotify(db: DatabaseSync): Notify {
  ensureOutbox(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_changes (
      user_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      PRIMARY KEY (user_id, seq)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS auth_change_pending AFTER INSERT ON auth_changes BEGIN
      INSERT INTO auth_outbox (user_id, seq) VALUES (NEW.user_id, NEW.seq)
      ON CONFLICT (user_id, session_id) DO UPDATE SET seq = excluded.seq;
    END;
  `)
  // One statement joins the caller's transaction. Only the wake-up can be coalesced.
  const insert = db.prepare(`
    INSERT INTO auth_changes (user_id, seq, kind, key)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ? FROM auth_changes WHERE user_id = ?
  `)
  return (userId, kind, key) => { insert.run(userId, kind, key, userId) }
}

const pageSize = 100
const scanLimit = 2000

export function mountRealtime(app: App, { db }: Base) {
  const secret = process.env.CENTRIFUGO_TOKEN_SECRET
  const signingKey = secret && new TextEncoder().encode(secret)
  const changes = db.prepare(`
    SELECT seq, kind, key FROM auth_changes WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?
  `)
  // These clients invalidate by (kind, key). A removal must survive a later update of the same room.
  const compact = db.prepare(`
    SELECT max(seq) AS seq, kind, key FROM (
      SELECT seq, kind, key FROM auth_changes WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?
    ) GROUP BY kind, key ORDER BY max(seq) LIMIT ?
  `)
  const hasMore = db.prepare('SELECT 1 FROM auth_changes WHERE user_id = ? AND seq > ? LIMIT 1')
  const hasCursor = db.prepare('SELECT 1 FROM auth_changes WHERE user_id = ? AND seq = ?')

  app.get('/api/me', c => {
    c.header('Cache-Control', 'no-store')
    return c.json(c.get('user'))
  })

  app.get('/api/realtime/events', c => {
    const user = c.get('user').id
    const expected = c.req.header('X-Expected-User')
    if (expected && expected !== user) throw new UserError('当前账号已变更，请重新登录', 401)
    c.header('Content-Type', 'text/event-stream; charset=utf-8')
    c.header('Cache-Control', 'no-store, no-transform')
    c.header('X-Accel-Buffering', 'no')
    if (c.req.method === 'HEAD') return c.body(null)
    return c.body(c.get('realtimeEvents')(user, c.get('authSession').id, c.req.raw.signal))
  })

  app.get('/api/realtime/token', async c => {
    c.header('Cache-Control', 'no-store')
    if (!signingKey) throw new UserError('实时通知尚未配置', 503)
    const { id, expiresAt } = c.get('authSession')
    const now = Math.floor(Date.now() / 1000)
    const expires = Math.min(now + tokenLifetime, Math.floor(expiresAt.getTime() / 1000))
    if (expires <= now) throw new UserError('请重新登录', 401)
    const token = await new SignJWT({ info: { device: id } })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(c.get('user').id)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(expires)
      .sign(signingKey)
    return c.json({ token })
  })

  app.get('/api/sync', c => {
    c.header('Cache-Control', 'no-store')
    const raw = c.req.query('after') ?? '0'
    const after = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after)) throw new UserError('无效的同步游标')
    const userId = c.get('user').id
    if (after && !hasCursor.get(userId, after)) throw new UserError('同步游标已失效，请重新同步', 409)
    const coalesce = c.req.query('compact') === '1'
    const page = (coalesce ? compact.all(userId, after, scanLimit, pageSize + 1)
      : changes.all(userId, after, pageSize + 1)) as Change[]
    const overflow = page.length > pageSize
    if (overflow) page.pop()
    const cursor = page.at(-1)?.seq ?? after
    const more = overflow || (coalesce && cursor - after >= scanLimit && !!hasMore.get(userId, cursor))
    return c.json({ changes: page, cursor, more } satisfies SyncPage)
  })
}
