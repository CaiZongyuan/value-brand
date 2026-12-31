import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type App, type AppEnv, UserError } from '../../contracts/server.ts'
import { projectLimits } from './contract.ts'
import { command, parseSnapshot, parts, projectId, syncPath, type Part } from './sync-contract.ts'
import { parseWidgetSnapshot, syncedWidgetId } from '../widgets/sync-contract.ts'

type Access = (c: Context<AppEnv>) => { owner: string; change: <T>(action: () => T) => T }
type Receipt = { requestId: string; hash: string; version: number; grant: number }
const route = syncPath + '/:id/:part'
const limit = bodyLimit({ maxSize: projectLimits.dataBytes + 1024, onError: () => { throw new UserError('同步内容过大', 413) } })
const conflict = () => new UserError('个人同步版本已变更，请刷新后核对两份内容', 409)
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

function key(c: Context<AppEnv>, owner: string) {
  const id = projectId.safeParse(c.req.param('id'))
  const part = parts.find(name => name === c.req.param('part'))
  if (!id.success || !part) throw new UserError('工程或同步范围无效')
  return [owner, id.data, part] as const
}

function payload(id: string, part: Part, input: unknown) {
  try { return syncedWidgetId(id) ? parseWidgetSnapshot(part, input) : parseSnapshot(part, input) }
  catch { throw new UserError('同步内容无效，请检查格式、凭据和授权字段') }
}

export function mountProjectSync(app: App, db: DatabaseSync, access: Access) {
  db.exec(`CREATE TABLE IF NOT EXISTS light_project_sync (
    ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    projectId TEXT NOT NULL, part TEXT NOT NULL, version INTEGER NOT NULL, grant INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL, value TEXT, digest TEXT, receipts TEXT NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY(ownerId,projectId,part)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS light_project_sync_insert AFTER INSERT ON light_project_sync BEGIN
    INSERT INTO light_app_share_usage VALUES (NEW.ownerId,NEW.bytes,0), ('',NEW.bytes,0)
      ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS light_project_sync_update AFTER UPDATE OF bytes ON light_project_sync BEGIN
    UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('',NEW.ownerId);
  END;
  CREATE TRIGGER IF NOT EXISTS light_project_sync_delete AFTER DELETE ON light_project_sync BEGIN
    UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('',OLD.ownerId);
    DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
  END;`)
  const fields = `SELECT projectId,part,version,grant,updatedAt,digest,bytes,
    coalesce(json_extract(value,'$.versions[#-1].project.title'), json_extract(value,'$.draft.title'),
      json_extract(value,'$.versions[#-1].title')) AS title FROM light_project_sync WHERE ownerId=?`
  const list = db.prepare(fields + ' AND value IS NOT NULL ORDER BY updatedAt DESC')
  const byProject = db.prepare(fields + ' AND projectId=?')
  const read = db.prepare('SELECT * FROM light_project_sync WHERE ownerId=? AND projectId=? AND part=?')
  const usage = db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?')
  const write = db.prepare(`INSERT INTO light_project_sync VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(ownerId,projectId,part) DO UPDATE SET version=excluded.version,grant=excluded.grant,
    updatedAt=excluded.updatedAt,value=excluded.value,digest=excluded.digest,receipts=excluded.receipts,bytes=excluded.bytes`)

  app.get(syncPath, c => {
    const { owner } = access(c)
    const id = c.req.query('projectId')
    if (id === undefined) return c.json(list.all(owner))
    if (!projectId.safeParse(id).success) throw new UserError('工程编号无效')
    return c.json(byProject.all(owner, id))
  })

  app.get(route, c => {
    const { owner } = access(c)
    const row = read.get(...key(c, owner))
    if (!row?.value) throw new UserError('找不到个人同步副本', 404)
    if (String(row.version) !== c.req.query('version')) throw conflict()
    return c.json({ version: row.version, grant: row.grant, digest: row.digest, value: JSON.parse(String(row.value)) })
  })

  app.post(route, limit, async c => {
    const caller = access(c)
    const target = key(c, caller.owner)
    const parsed = command.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw new UserError('请检查同步请求')
    const { action, requestId, version: expected, value } = parsed.data
    const text = value === undefined ? null : JSON.stringify(payload(target[1], target[2], value))
    const hash = digest(JSON.stringify([action, expected, text]))
    const result = caller.change(() => {
      const previous = read.get(...target)
      const receipts: Receipt[] = JSON.parse(String(previous?.receipts ?? '[]'))
      const prior = receipts.find(item => item.requestId === requestId)
      if (prior) {
        if (prior.hash !== hash) throw conflict()
        return { version: prior.version, grant: prior.grant }
      }
      if (expected !== Number(previous?.version ?? 0)) throw conflict()
      const active = Number(previous?.grant ?? 0)
      const needsActive = action === 'update' || action === 'pause'
      if (needsActive !== !!active || (action === 'clear' && !previous?.value)) throw conflict()
      const version = expected + 1
      const grant = action === 'start' ? version : action === 'update' ? active : 0
      const stored = action === 'pause' ? String(previous!.value) : text
      const fingerprint = stored === null ? null : digest(stored)
      const keep = action === 'clear' ? [] : receipts.slice(0, 7)
      const history = JSON.stringify([{ requestId, hash, version, grant }, ...keep])
      // Reserve the bounded receipt window up front. Stopping and erasing must work even at quota.
      const overhead = stored === null ? Buffer.byteLength(history) + 32 : 2048
      const bytes = Buffer.byteLength(JSON.stringify(target)) + Buffer.byteLength(stored ?? '') + overhead
      const delta = bytes - Number(previous?.bytes ?? 0)
      if (delta > 0 && (Number(usage.get(caller.owner)?.bytes ?? 0) + delta > projectLimits.dataBytes ||
        Number(usage.get('')?.bytes ?? 0) + delta > 128 * 1024 * 1024)) {
        throw new UserError('轻应用存储空间不足，请清理后重试', 413)
      }
      write.run(...target, version, grant, Date.now(), stored, fingerprint, history, bytes)
      return { version, grant }
    })
    return c.json(result)
  })
}
