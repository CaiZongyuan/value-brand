import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { type App, UserError } from '../contracts/server.ts'
import { listLimits } from './limits.ts'

const path = '/api/light-apps/shares'
const lifetime = 7 * 24 * 60 * 60 * 1000
const accountBytes = 2 * 1024 * 1024
const instanceBytes = 128 * 1024 * 1024
const maxShares = 100
const limit = bodyLimit({ maxSize: 160 * 1024, onError: () => { throw new UserError('分享请求过大', 413) } })

function label(max: number) {
  return z.string().max(max).refine(value => !!value.trim() && !/[\0\p{Cs}]/u.test(value))
}

const item = z.strictObject({ text: label(listLimits.item), checked: z.boolean() })
const creation = z.strictObject({
  requestId: z.uuid().toLowerCase(),
  kind: z.enum(['template', 'snapshot']),
  title: label(listLimits.title),
  // Bound the array before collecting per-item validation errors.
  items: z.array(z.unknown()).max(listLimits.count).pipe(z.array(item)),
})

export function mountListShares(app: App, db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS light_app_shares (
    ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    requestId TEXT NOT NULL, bytes INTEGER NOT NULL,
    id TEXT, kind TEXT, title TEXT, expiresAt INTEGER, items TEXT, fingerprint TEXT,
    PRIMARY KEY(ownerId, requestId)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS light_app_share_link ON light_app_shares(id) WHERE id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS light_app_share_expiry ON light_app_shares(expiresAt) WHERE expiresAt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS light_app_share_owner ON light_app_shares(ownerId, expiresAt) WHERE expiresAt IS NOT NULL;
  CREATE TABLE IF NOT EXISTS light_app_share_usage (
    ownerId TEXT PRIMARY KEY, bytes INTEGER NOT NULL, active INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS light_app_share_insert AFTER INSERT ON light_app_shares BEGIN
    INSERT INTO light_app_share_usage VALUES (NEW.ownerId, NEW.bytes, 1), ('', NEW.bytes, 1)
      ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes, active=active+1;
  END;
  CREATE TRIGGER IF NOT EXISTS light_app_share_update AFTER UPDATE ON light_app_shares BEGIN
    UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes,
      active=active+(NEW.id IS NOT NULL)-(OLD.id IS NOT NULL) WHERE ownerId IN ('', NEW.ownerId);
  END;
  CREATE TRIGGER IF NOT EXISTS light_app_share_delete AFTER DELETE ON light_app_shares BEGIN
    UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes, active=active-(OLD.id IS NOT NULL)
      WHERE ownerId IN ('', OLD.ownerId);
    DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
  END;`)

  const fields = 'id, kind, title, expiresAt'
  const list = db.prepare(`SELECT ${fields} FROM light_app_shares WHERE ownerId=? AND expiresAt>?
    ORDER BY expiresAt DESC, rowid DESC`)
  const detail = db.prepare(`SELECT ${fields}, items FROM light_app_shares WHERE id=? AND expiresAt>?`)
  const previous = db.prepare(`SELECT ${fields}, fingerprint FROM light_app_shares WHERE ownerId=? AND requestId=?`)
  const session = db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
  // The empty owner holds the instance total so publishing never scans every link.
  const usage = db.prepare('SELECT active, bytes FROM light_app_share_usage WHERE ownerId=?')
  if (!usage.get('')) {
    db.exec(`INSERT OR IGNORE INTO light_app_share_usage
      SELECT ownerId, sum(bytes), count(id) FROM light_app_shares GROUP BY ownerId
      UNION ALL SELECT '', coalesce(sum(bytes), 0), count(id) FROM light_app_shares`)
  }
  const insert = db.prepare(`INSERT INTO light_app_shares(ownerId, requestId, bytes, ${fields}, items, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)

  // Keep only the charged request key so a delayed retry can never republish a retired link.
  const retire = `UPDATE light_app_shares SET id=NULL, kind=NULL, title=NULL, expiresAt=NULL, items=NULL,
    fingerprint=NULL, bytes=octet_length(ownerId)+octet_length(requestId)`
  const due = db.prepare('SELECT 1 FROM light_app_shares WHERE expiresAt<=? LIMIT 1')
  const expire = db.prepare(retire + ' WHERE rowid IN (SELECT rowid FROM light_app_shares WHERE expiresAt<=? ORDER BY expiresAt LIMIT 128)')
  const expireOwner = db.prepare(retire + ' WHERE ownerId=? AND expiresAt<=?')
  const revoke = db.prepare(retire + ' WHERE id=? AND ownerId=? AND expiresAt>?')

  function reclaimExpired() {
    const now = Date.now()
    if (due.get(now)) expire.run(now)
    return now
  }

  function publish(ownerId: string, sessionId: string, input: z.infer<typeof creation>) {
    const now = Date.now()
    if (!session.get(sessionId, ownerId, new Date(now).toISOString())) throw new UserError('请重新登录', 401)
    const { requestId, kind, title, items } = input
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const prior = previous.get(ownerId, requestId)
    if (prior) {
      if (!prior.id || Number(prior.expiresAt) <= now) throw new UserError('分享已失效，请重新发起分享', 409)
      const { fingerprint: saved, ...summary } = prior
      if (saved !== fingerprint) throw new UserError('同一分享请求的内容已变更，请重新发起分享', 409)
      return summary
    }

    const id = randomBytes(24).toString('base64url')
    const expiresAt = now + lifetime
    const summary = { id, kind, title, expiresAt }
    const content = JSON.stringify(kind === 'template' ? items.map(({ text }) => ({ text, checked: false })) : items)
    const metadata = JSON.stringify({ ...summary, ownerId, requestId, fingerprint })
    const bytes = Buffer.byteLength(content) + Buffer.byteLength(metadata)
    expireOwner.run(ownerId, now)
    const account = usage.get(ownerId)
    if (Number(account?.active ?? 0) >= maxShares || Number(account?.bytes ?? 0) + bytes > accountBytes) {
      throw new UserError('清单分享已达账号上限，请先撤销部分分享', 413)
    }
    if (Number(usage.get('')?.bytes ?? 0) + bytes > instanceBytes) {
      throw new UserError('实例清单分享空间不足，请联系管理员', 413)
    }
    insert.run(ownerId, requestId, bytes, id, kind, title, expiresAt, content, fingerprint)
    return summary
  }

  app.post(path, limit, async c => {
    const body = creation.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('清单分享参数有误')
    reclaimExpired()
    db.exec('BEGIN IMMEDIATE')
    try {
      const summary = publish(c.get('user').id, c.get('authSession').id, body.data)
      db.exec('COMMIT')
      return c.json(summary)
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  })
  app.get(path, c => c.json(list.all(c.get('user').id, reclaimExpired())))
  app.get(`${path}/:id`, c => {
    const share = detail.get(c.req.param('id'), reclaimExpired())
    if (!share) throw new UserError('分享不存在或已失效', 404)
    return c.json({ ...share, items: JSON.parse(String(share.items)) })
  })
  app.delete(`${path}/:id`, c => {
    const id = c.req.param('id')
    const now = reclaimExpired()
    if (!revoke.run(id, c.get('user').id, now).changes) {
      if (detail.get(id, now)) throw new UserError('只有分享者可以撤销分享', 403)
      throw new UserError('分享不存在或已失效', 404)
    }
    return c.body(null, 204)
  })
}
