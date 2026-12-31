import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { type App, type AppEnv, type Services, UserError } from '../../contracts/server.ts'
import { WidgetError } from '../widgets/engine.ts'
import { prepareFunction } from './function-data.ts'
import { functionPath as path, projectId } from './sync-contract.ts'
import { mountProjectSync } from './sync-routes.ts'

const call = z.strictObject({
  projectId: z.string(),
  name: z.string().min(1).max(128).regex(/^[^\s\p{C}]+$/u),
  source: z.string(),
  input: z.unknown(),
  requestId: z.uuid().toLowerCase(),
})
const limit = bodyLimit({ maxSize: 896 * 1024, onError: () => { throw new UserError('函数请求过大', 413) } })
const conflict = () => new UserError('函数数据或请求已变更，请核对后重试', 409)
type Receipt = { requestId: string; digest: string; result: unknown }

export function mountProjectFunctions(app: App, services: Services): void {
  const { db } = services
  db.exec(`CREATE TABLE IF NOT EXISTS light_app_share_usage (
    ownerId TEXT PRIMARY KEY, bytes INTEGER NOT NULL, active INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS light_project_functions (
    ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    projectId TEXT NOT NULL, name TEXT NOT NULL, revision TEXT NOT NULL,
    state TEXT NOT NULL, receipts TEXT NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY(ownerId,projectId,name)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS light_function_insert AFTER INSERT ON light_project_functions BEGIN
    INSERT INTO light_app_share_usage VALUES (NEW.ownerId,NEW.bytes,0), ('',NEW.bytes,0)
      ON CONFLICT(ownerId) DO UPDATE SET bytes=bytes+NEW.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS light_function_update AFTER UPDATE OF bytes ON light_project_functions BEGIN
    UPDATE light_app_share_usage SET bytes=bytes+NEW.bytes-OLD.bytes WHERE ownerId IN ('',NEW.ownerId);
  END;
  CREATE TRIGGER IF NOT EXISTS light_function_delete AFTER DELETE ON light_project_functions BEGIN
    UPDATE light_app_share_usage SET bytes=bytes-OLD.bytes WHERE ownerId IN ('',OLD.ownerId);
    DELETE FROM light_app_share_usage WHERE ownerId=OLD.ownerId AND bytes=0;
  END;
  CREATE TABLE IF NOT EXISTS light_project_function_job (
    slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    ownerId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE, projectId TEXT NOT NULL
  );`)

  const session = db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
  const instance = db.prepare('SELECT id FROM instance')
  function access(c: Context<AppEnv>, legacy = false) {
    c.header('Cache-Control', 'no-store')
    const owner = c.get('user')?.id
    const login = c.get('authSession')?.id
    function check() {
      if (!owner || !login || owner !== c.req.header('X-Expected-User') || !db.isOpen ||
        !session.get(login, owner, new Date().toISOString())) throw new UserError('请重新登录', 401)
      if ((!legacy || c.req.query('instance') !== undefined) && c.req.query('instance') !== instance.get()?.id) {
        throw new UserError('实例已变更，请重新登录', 409)
      }
      if (c.req.raw.signal.aborted) throw new UserError('请求已取消', 408)
    }
    function change<T>(action: () => T) {
      if (!db.isOpen) throw new UserError('请重新登录', 401)
      db.exec('BEGIN IMMEDIATE')
      try {
        check()
        const result = action()
        db.exec('COMMIT')
        return result
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    }
    check()
    return { owner, change }
  }

  mountProjectSync(app, db, access)
  const pending = db.prepare('SELECT expiresAt FROM light_project_function_job WHERE ownerId=? AND projectId=?')
  const revoke = db.prepare('DELETE FROM light_project_function_job WHERE ownerId=? AND projectId=?')
  const read = db.prepare('SELECT name,revision,state,receipts FROM light_project_functions WHERE ownerId=? AND projectId=? ORDER BY name')
  const receipt = db.prepare('SELECT receipts FROM light_project_functions WHERE ownerId=? AND projectId=? AND name=?')
  const clear = db.prepare('DELETE FROM light_project_functions WHERE ownerId=? AND projectId=?')

  function inventory(owner: string, id: string) {
    const job = pending.get(owner, id)
    if (job) {
      if (Number(job.expiresAt) > Date.now()) throw new UserError('旧版函数仍在执行，请稍后核对回执', 409)
      revoke.run(owner, id)
    }
    const rows = read.all(owner, id)
    return {
      version: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
      functions: rows.map(row => ({ name: row.name, state: JSON.parse(String(row.state)), receipts: JSON.parse(String(row.receipts)) })),
    }
  }

  // Old clients may retry a committed operation. Only its original receipt can answer it.
  app.post(path + '/run', limit, async c => {
    const caller = access(c, true)
    const parsed = call.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !projectId.safeParse(parsed.data.projectId).success) throw new UserError('请检查函数请求参数')
    const { projectId: id, name, source, input, requestId } = parsed.data
    let digest: string
    try {
      const request = prepareFunction(source, input, {})
      digest = createHash('sha256').update(JSON.stringify([source, request.inputText])).digest('hex')
    } catch (error) {
      if (!(error instanceof WidgetError)) throw error
      throw new UserError(error.message, /过大|超过/.test(error.message) ? 413 : 400)
    }
    const result = caller.change(() => {
      const row = receipt.get(caller.owner, id, name)
      const receipts: Receipt[] = JSON.parse(String(row?.receipts ?? '[]'))
      const prior = receipts.find(item => item.requestId === requestId)
      if (!prior) throw new UserError('服务器函数已停用，请升级客户端并在管理工程中核对旧数据', 410)
      if (prior.digest !== digest) throw conflict()
      return prior.result
    })
    return c.json({ result })
  })

  app.get(path + '/:projectId', c => {
    const caller = access(c)
    const id = projectId.safeParse(c.req.param('projectId'))
    if (!id.success) throw new UserError('工程编号无效')
    return c.json(caller.change(() => inventory(caller.owner, id.data)))
  })

  app.delete(path + '/:projectId', c => {
    const caller = access(c, true)
    const id = projectId.safeParse(c.req.param('projectId'))
    if (!id.success) throw new UserError('工程编号无效')
    caller.change(() => {
      const current = inventory(caller.owner, id.data)
      const expected = c.req.query('version')
      if ((expected !== undefined || c.req.query('instance')) && current.functions.length && expected !== current.version) throw conflict()
      clear.run(caller.owner, id.data)
    })
    return c.body(null, 204)
  })
}
