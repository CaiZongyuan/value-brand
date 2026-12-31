import { createHash, randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { type App, type AppEnv, type Base, UserError } from '../contracts/server.ts'
import { listLimits } from './limits.ts'
import { widgetLimits, type WidgetState } from './widgets/types.ts'
import { encodeState as validateWidgetState } from './widgets/engine.ts'

const path = '/api/light-apps/spaces'
const requestId = z.uuid().toLowerCase()
// Allow for JSON escaping on the wire. The stored limits apply to UTF-8 after parsing.
const limit = bodyLimit({ maxSize: 896 * 1024, onError: () => { throw new UserError('空间请求过大', 413) } })
const text = z.string().refine(value => !!value.trim() && !/[\0\p{Cs}]/u.test(value))
const item = z.strictObject({ id: text.max(128), text: text.max(listLimits.item), checked: z.boolean() })
const listState = z.strictObject({
  items: z.array(z.unknown()).max(listLimits.count).pipe(z.array(item))
    .refine(items => new Set(items.map(entry => entry.id)).size === items.length),
})
const state = z.custom<WidgetState>(value => !!value && typeof value === 'object' && !Array.isArray(value))
const create = z.discriminatedUnion('kind', [
  z.strictObject({ requestId, kind: z.literal('list'), title: text.max(listLimits.title), state }),
  z.strictObject({ requestId, kind: z.literal('widget'), title: text.max(widgetLimits.title), html: text, state }),
])
const edit = z.strictObject({ requestId, version: z.int().positive(), state })
const invite = z.strictObject({ requestId, recipientId: text.max(128), role: z.enum(['viewer', 'editor']) })
const decision = z.strictObject({})

async function input<T>(c: Context<AppEnv>, schema: z.ZodType<T>) {
  const body = schema.safeParse(await c.req.json().catch(() => null))
  if (!body.success) throw new UserError('空间请求参数有误')
  return body.data
}

function encodeState(kind: string, value: WidgetState) {
  if (kind === 'list') {
    const result = listState.safeParse(value)
    if (!result.success) throw new UserError('请检查清单条目和编号')
    return JSON.stringify(result.data)
  }
  let content: string
  try {
    content = JSON.stringify(value, (_key, field) => {
      if (typeof field === 'number' && !Number.isFinite(field)) throw new UserError('无效数值')
      return field
    })
  } catch {
    throw new UserError('应用状态格式有误')
  }
  if (Buffer.byteLength(content) > widgetLimits.state) throw new UserError('应用状态超过 64 KiB', 413)
  try { validateWidgetState(value) }
  catch { throw new UserError('应用状态字段或层级有误') }
  return content
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function conflict(): never {
  throw new UserError('操作已失效或内容有变化，请刷新后再试', 409)
}

function forbidden(): never {
  throw new UserError('没有这项操作的权限', 403)
}

function missing(): never {
  throw new UserError('空间不存在或已失去访问权限', 404)
}

export function mountSpaces(app: App, base: Base): void {
  const { db } = base
  // Shares and spaces debit the same account and instance totals. Only links count towards active.
  db.exec(`CREATE TABLE IF NOT EXISTS light_app_share_usage (
    ownerId TEXT PRIMARY KEY, bytes INTEGER NOT NULL, active INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS light_spaces (
    ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    requestId TEXT NOT NULL, bytes INTEGER NOT NULL,
    id TEXT UNIQUE, kind TEXT, title TEXT, html TEXT, state TEXT, version INTEGER, updatedAt INTEGER, fingerprint TEXT,
    PRIMARY KEY(ownerId,requestId)
  );
  CREATE TRIGGER IF NOT EXISTS light_space_insert AFTER INSERT ON light_spaces BEGIN
    INSERT INTO light_app_share_usage VALUES (NEW.ownerId,NEW.bytes,0), ('',NEW.bytes,0)
      ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS light_space_update AFTER UPDATE OF bytes ON light_spaces BEGIN
    UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('',NEW.ownerId);
  END;
  CREATE TRIGGER IF NOT EXISTS light_space_delete AFTER DELETE ON light_spaces BEGIN
    UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('',OLD.ownerId);
    DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
  END;
  CREATE TABLE IF NOT EXISTS light_space_members (
    spaceId TEXT NOT NULL REFERENCES light_spaces(id) ON DELETE CASCADE,
    requestId TEXT NOT NULL, inviteId TEXT UNIQUE, userId TEXT REFERENCES auth_user(id) ON DELETE CASCADE,
    role TEXT, status TEXT NOT NULL, PRIMARY KEY(spaceId,requestId)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS light_space_seat ON light_space_members(spaceId,userId)
    WHERE status IN ('active','pending');
  CREATE INDEX IF NOT EXISTS light_space_inbox ON light_space_members(userId,status);
  CREATE TABLE IF NOT EXISTS light_space_edits (
    spaceId TEXT NOT NULL REFERENCES light_spaces(id) ON DELETE CASCADE,
    userId TEXT NOT NULL, requestId TEXT NOT NULL, version INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    PRIMARY KEY(spaceId,userId,requestId)
  ) WITHOUT ROWID;`)

  // Keep recent invalidations per account and space. Older cursors use /api/sync's reset path.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='auth_changes'").get()) {
    db.exec(`CREATE INDEX IF NOT EXISTS light_space_changes ON auth_changes(user_id,key,seq) WHERE kind='lightSpace';
    CREATE TRIGGER IF NOT EXISTS light_space_compact AFTER INSERT ON auth_changes WHEN NEW.kind='lightSpace' BEGIN
      DELETE FROM auth_changes WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace' AND seq <= (
        SELECT seq FROM auth_changes WHERE user_id=NEW.user_id AND key=NEW.key AND kind='lightSpace'
        ORDER BY seq DESC LIMIT 1 OFFSET 64
      );
    END;`)
  }

  const session = db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
  const usage = db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?')
  const summary = 's.id,s.kind,s.title,s.version,m.role,s.updatedAt'
  const visible = `FROM light_space_members m JOIN light_spaces s ON s.id=m.spaceId
    WHERE m.userId=? AND m.status='active'`
  const list = db.prepare(`SELECT ${summary} ${visible} ORDER BY s.updatedAt DESC,s.rowid DESC`)
  const access = db.prepare(`SELECT m.role,s.ownerId,s.kind,s.version,octet_length(s.state) AS size
    ${visible} AND s.id=?`)
  const read = db.prepare(`SELECT ${summary},s.state,s.html,(
    SELECT json_group_array(json_object('id',u.id,'name',u.name,'role',a.role) ORDER BY a.rowid)
    FROM light_space_members a JOIN auth_user u ON u.id=a.userId WHERE a.spaceId=s.id AND a.status='active'
  ) AS members ${visible} AND s.id=?`)
  const recipients = db.prepare(`SELECT userId FROM light_space_members WHERE spaceId=? AND status='active'`)
  const priorEdit = db.prepare('SELECT fingerprint FROM light_space_edits WHERE spaceId=? AND userId=? AND requestId=?')
  const update = db.prepare('UPDATE light_spaces SET state=?,bytes=bytes+?,version=version+1,updatedAt=? WHERE id=?')
  const receipt = db.prepare('INSERT INTO light_space_edits(spaceId,userId,requestId,version,fingerprint) VALUES (?,?,?,?,?)')
  const trimEdits = db.prepare('DELETE FROM light_space_edits WHERE spaceId=? AND version<=?')
  const invitations = db.prepare(`SELECT m.inviteId AS id,s.id AS spaceId,s.title,u.name AS ownerName,m.role
    FROM light_space_members m JOIN light_spaces s ON s.id=m.spaceId JOIN auth_user u ON u.id=s.ownerId
    WHERE m.userId=? AND m.status='pending' ORDER BY m.rowid DESC`)
  const pending = db.prepare(`SELECT m.inviteId AS id,m.userId AS recipientId,u.name,m.role
    FROM light_space_members m JOIN auth_user u ON u.id=m.userId
    WHERE m.spaceId=? AND m.status='pending' ORDER BY m.rowid DESC`)

  function change<T>(c: Context<AppEnv>, write: (actor: string) => T) {
    const actor = c.get('user').id
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!session.get(c.get('authSession').id, actor, new Date().toISOString())) throw new UserError('请重新登录', 401)
      const result = write(actor)
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function reserve(ownerId: string, bytes: number) {
    if (bytes <= 0) return
    if (Number(usage.get(ownerId)?.bytes ?? 0) + bytes > 2 * 1024 * 1024) {
      throw new UserError('所有者的轻应用空间已满，请先清理空间或分享', 413)
    }
    if (Number(usage.get('')?.bytes ?? 0) + bytes > 128 * 1024 * 1024) {
      throw new UserError('实例轻应用空间不足，请联系管理员', 413)
    }
  }

  function contacts(actor: string) {
    return base.users().filter(user => user.id !== actor).map(({ id, name }) => ({ id, name }))
  }

  function owner(actor: string, id: string) {
    const space = access.get(actor, id) ?? missing()
    if (space.role !== 'owner') forbidden()
  }

  function detail(actor: string, id: string) {
    const { html, state, members, ...fields } = read.get(actor, id) ?? missing()
    return { ...fields, ...(html !== null && { html }), state: JSON.parse(String(state)), members: JSON.parse(String(members)) }
  }

  function notifyMembers(id: string) {
    for (const member of recipients.all(id)) base.notify(String(member.userId), 'lightSpace', id)
  }

  app.get(path, c => c.json(list.all(c.get('user').id)))
  app.get(`${path}/contacts`, c => c.json(contacts(c.get('user').id)))
  app.get(`${path}/invites`, c => c.json(invitations.all(c.get('user').id)))
  app.get(`${path}/:id`, c => c.json(detail(c.get('user').id, c.req.param('id'))))
  app.get(`${path}/:id/invites`, c => {
    const id = c.req.param('id')
    owner(c.get('user').id, id)
    return c.json(pending.all(id))
  })

  app.post(path, limit, async c => {
    const body = await input(c, create)
    const { kind, requestId, title } = body
    const html = kind === 'widget' ? body.html : null
    if (html && Buffer.byteLength(html) > widgetLimits.html) throw new UserError('应用源码超过 128 KiB', 413)
    const content = encodeState(kind, body.state)
    const hash = fingerprint([kind, title, html, content])
    return c.json(change(c, actor => {
      const prior = db.prepare('SELECT id,fingerprint FROM light_spaces WHERE ownerId=? AND requestId=?').get(actor, requestId)
      if (prior) {
        if (!prior.id || prior.fingerprint !== hash) conflict()
        return detail(actor, String(prior.id))
      }
      const id = randomUUID()
      const now = Date.now()
      const metadata = JSON.stringify({ id, ownerId: actor, requestId, kind, title, version: 1, updatedAt: now, hash })
      const bytes = Buffer.byteLength(metadata) + Buffer.byteLength(content) + Buffer.byteLength(html ?? '')
      reserve(actor, bytes)
      db.prepare(`INSERT INTO light_spaces(ownerId,requestId,bytes,id,kind,title,html,state,version,updatedAt,fingerprint)
        VALUES (?,?,?,?,?,?,?,?,1,?,?)`).run(actor, requestId, bytes, id, kind, title, html, content, now, hash)
      db.prepare(`INSERT INTO light_space_members(spaceId,requestId,userId,role,status) VALUES (?,'',?,'owner','active')`)
        .run(id, actor)
      base.notify(actor, 'lightSpace', id)
      return detail(actor, id)
    }))
  })

  app.put(`${path}/:id`, limit, async c => {
    const id = c.req.param('id')
    const { requestId, version, state } = await input(c, edit)
    return c.json(change(c, actor => {
      const space = access.get(actor, id) ?? missing()
      if (space.role !== 'owner' && space.role !== 'editor') forbidden()
      const content = encodeState(String(space.kind), state)
      const hash = fingerprint([version, content])
      const prior = priorEdit.get(id, actor, requestId)
      if (prior) {
        if (prior.fingerprint !== hash) conflict()
        return detail(actor, id)
      }
      if (version !== space.version) conflict()
      const delta = Buffer.byteLength(content) - Number(space.size)
      reserve(String(space.ownerId), delta)
      update.run(content, delta, Date.now(), id)
      receipt.run(id, actor, requestId, version, hash)
      // Older retries still fail the version check, without retaining historical state.
      trimEdits.run(id, version - 64)
      notifyMembers(id)
      return detail(actor, id)
    }))
  })

  app.post(`${path}/:id/invites`, limit, async c => {
    const id = c.req.param('id')
    const { requestId, recipientId, role } = await input(c, invite)
    return c.json(change(c, actor => {
      owner(actor, id)
      const prior = db.prepare('SELECT userId,role,status FROM light_space_members WHERE spaceId=? AND requestId=?')
        .get(id, requestId)
      if (prior) {
        if (prior.userId !== recipientId || prior.role !== role) conflict()
        if (prior.status !== 'pending' && prior.status !== 'active') conflict()
        return detail(actor, id)
      }
      if (!contacts(actor).some(user => user.id === recipientId)) throw new UserError('请选择本实例的联系人')
      const existing = db.prepare(`SELECT 1 FROM light_space_members WHERE spaceId=? AND userId=? AND status IN ('pending','active')`)
      if (existing.get(id, recipientId)) throw new UserError('对方已是成员或已收到邀请', 409)
      const inviteId = randomUUID()
      const bytes = Buffer.byteLength(JSON.stringify({ id, requestId, inviteId, recipientId, role }))
      reserve(actor, bytes)
      db.prepare('UPDATE light_spaces SET bytes=bytes+? WHERE id=?').run(bytes, id)
      db.prepare(`INSERT INTO light_space_members(spaceId,requestId,inviteId,userId,role,status) VALUES (?,?,?,?,?,'pending')`)
        .run(id, requestId, inviteId, recipientId, role)
      base.notify(actor, 'lightSpace', id)
      base.notify(recipientId, 'lightSpace', id)
      return detail(actor, id)
    }))
  })

  for (const action of ['accept', 'decline']) {
    app.post(`${path}/invites/:id/${action}`, limit, async c => {
      const inviteId = c.req.param('id')
      await input(c, decision)
      change(c, actor => {
        const entry = db.prepare(`SELECT m.status,m.spaceId,s.ownerId FROM light_space_members m
          JOIN light_spaces s ON m.spaceId=s.id WHERE m.inviteId=? AND m.userId=?`).get(inviteId, actor)
        if (!entry) throw new UserError('邀请不存在或已失效', 404)
        const status = action === 'accept' ? 'active' : 'declined'
        if (entry.status === status) return
        if (entry.status !== 'pending') conflict()
        const id = String(entry.spaceId)
        db.prepare('UPDATE light_space_members SET status=? WHERE inviteId=?').run(status, inviteId)
        if (status === 'active') notifyMembers(id)
        else {
          base.notify(String(entry.ownerId), 'lightSpace', id)
          base.notify(actor, 'lightSpace', id)
        }
      })
      return c.json({ ok: true })
    })
  }

  app.delete(`${path}/:id/invites/:inviteId`, c => {
    const { id, inviteId } = c.req.param()
    change(c, actor => {
      owner(actor, id)
      const row = db.prepare(`UPDATE light_space_members SET status='revoked' WHERE spaceId=? AND inviteId=? AND status='pending'
        RETURNING userId`).get(id, inviteId)
      if (!row) throw new UserError('邀请不存在或已失效', 404)
      base.notify(String(row.userId), 'lightSpace', id)
      base.notify(actor, 'lightSpace', id)
    })
    return c.body(null, 204)
  })

  app.delete(`${path}/:id/members/:userId`, c => {
    const { id, userId } = c.req.param()
    change(c, actor => {
      const space = access.get(actor, id) ?? missing()
      if (space.ownerId === userId || (space.role !== 'owner' && actor !== userId)) forbidden()
      const removed = db.prepare(`UPDATE light_space_members SET status='revoked' WHERE spaceId=? AND userId=? AND status='active'`)
      if (!removed.run(id, userId).changes) throw new UserError('成员不存在', 404)
      // A later invitation must not revive offline writes made under the old grant.
      db.prepare('DELETE FROM light_space_edits WHERE spaceId=? AND userId=?').run(id, userId)
      db.prepare('UPDATE light_spaces SET version=version+1,updatedAt=? WHERE id=?').run(Date.now(), id)
      base.notify(userId, 'lightSpace', id)
      notifyMembers(id)
    })
    return c.body(null, 204)
  })

  app.delete(`${path}/:id`, c => {
    const id = c.req.param('id')
    change(c, actor => {
      owner(actor, id)
      notifyMembers(id)
      for (const row of pending.all(id)) base.notify(String(row.recipientId), 'lightSpace', id)
      db.prepare('DELETE FROM light_space_edits WHERE spaceId=?').run(id)
      db.prepare('DELETE FROM light_space_members WHERE spaceId=?').run(id)
      // Charge the remaining creation key so a delayed POST can never restore a deleted space.
      db.prepare(`UPDATE light_spaces SET id=NULL,kind=NULL,title=NULL,html=NULL,state=NULL,version=NULL,
        updatedAt=NULL,fingerprint=NULL,bytes=octet_length(ownerId)+octet_length(requestId) WHERE id=?`).run(id)
    })
    return c.body(null, 204)
  })
}
