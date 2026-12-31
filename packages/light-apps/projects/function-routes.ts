import { createHash, randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { type App, type AppEnv, type Services, UserError } from '../../contracts/server.ts'
import { WidgetError } from '../widgets/engine.ts'
import { prepareFunction, workerTimeout, type FunctionReply, type FunctionRequest } from './function-data.ts'

const path = '/api/light-apps/functions'
const projectId = z.string().regex(/^[a-zA-Z0-9_:.-]{1,160}$/).refine(id => id !== '.' && id !== '..')
const call = z.strictObject({
  projectId,
  name: z.string().min(1).max(128).regex(/^[^\s\p{C}]+$/u),
  source: z.string(),
  input: z.unknown(),
  requestId: z.uuid().toLowerCase(),
})
const limit = bodyLimit({ maxSize: 896 * 1024, onError: () => { throw new UserError('函数请求过大', 413) } })
const busy = () => new UserError('函数请求过多，请稍后重试', 429)
const conflict = () => new UserError('函数数据或请求已变更，请核对后重试', 409)
const receiptLimit = 8
type Receipt = { requestId: string; digest: string; result: unknown }

async function runWorker(workerData: FunctionRequest, signal: AbortSignal): Promise<FunctionReply> {
  const failed = () => new UserError('函数执行器暂时不可用', 503)
  const worker = new Worker(new URL('./function-node.worker.ts', import.meta.url), {
    workerData, env: {}, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
  })
  try {
    return await new Promise<FunctionReply>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', () => reject(failed()))
      worker.once('messageerror', () => reject(failed()))
      worker.once('exit', () => reject(failed()))
      signal.addEventListener('abort', () => reject(new UserError('函数调用已取消或超时', 408)), { once: true })
    })
  } finally {
    // Hold the execution slot until the thread has actually stopped.
    await worker.terminate()
  }
}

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
  const usage = db.prepare('SELECT bytes FROM light_app_share_usage WHERE ownerId=?')
  const partition = 'FROM light_project_functions WHERE ownerId=? AND projectId=? AND name=?'
  const read = db.prepare('SELECT state,receipts,revision,bytes ' + partition)
  const version = db.prepare('SELECT revision ' + partition)
  const write = db.prepare(`INSERT INTO light_project_functions(ownerId,projectId,name,revision,state,receipts,bytes)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(ownerId,projectId,name) DO UPDATE SET
    revision=excluded.revision,state=excluded.state,receipts=excluded.receipts,bytes=excluded.bytes`)
  const clear = db.prepare('DELETE FROM light_project_functions WHERE ownerId=? AND projectId=?')
  // A short lease also fences a first-ever write racing with a clear on another connection.
  const claim = db.prepare(`INSERT INTO light_project_function_job VALUES(1,?,?,?,?) ON CONFLICT(slot)
    DO UPDATE SET token=excluded.token,expiresAt=excluded.expiresAt,ownerId=excluded.ownerId,
    projectId=excluded.projectId WHERE expiresAt<=?`)
  const release = db.prepare('DELETE FROM light_project_function_job WHERE token=?')
  const revoke = db.prepare('DELETE FROM light_project_function_job WHERE ownerId=? AND projectId=?')
  let active: { key: string; digest: string; waiting: number; done: Promise<unknown> } | undefined
  const starts: { owner: string; time: number }[] = []

  function access(c: Context<AppEnv>) {
    c.header('Cache-Control', 'no-store')
    const owner = c.get('user')?.id
    const login = c.get('authSession')?.id
    const deadline = performance.now() + workerTimeout
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(workerTimeout)])
    function check() {
      if (!owner || !login || owner !== c.req.header('X-Expected-User') || !db.isOpen ||
        !session.get(login, owner, new Date().toISOString())) throw new UserError('请重新登录', 401)
      if (signal.aborted || performance.now() >= deadline) throw new UserError('函数调用已取消或超时', 408)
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
    return { owner, signal, change }
  }

  app.post(path + '/run', limit, async c => {
    const caller = access(c)
    const parsed = call.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw new UserError('请检查函数请求参数')
    const { projectId, name, source, input, requestId } = parsed.data
    const { owner } = caller
    const key = [owner, projectId, name] as const
    const operation = JSON.stringify([...key, requestId])
    let request: FunctionRequest
    try {
      request = prepareFunction(source, input, {})
    } catch (error) {
      if (!(error instanceof WidgetError)) throw error
      throw new UserError(error.message, /过大|超过/.test(error.message) ? 413 : 400)
    }
    const digest = createHash('sha256').update(JSON.stringify([source, request.inputText])).digest('hex')
    const pending = active?.key === operation ? active : undefined
    if (pending) {
      if (pending.digest !== digest) throw conflict()
      if (pending.waiting >= 8) throw busy()
      pending.waiting++
      await pending.done
    }

    const token = randomUUID()
    const snapshot = caller.change(() => {
      const row = read.get(...key)
      const receipts: Receipt[] = JSON.parse(String(row?.receipts ?? '[]'))
      const prior = receipts.find(r => r.requestId === requestId)
      if (prior) {
        if (prior.digest !== digest) throw conflict()
        return { prior }
      }
      // A clear may have removed the receipt while this duplicate was waiting.
      if (pending) throw conflict()
      const now = Date.now()
      while (starts.length && now - starts[0].time >= 60_000) starts.shift()
      if (active || starts.length >= 256 || starts.filter(s => s.owner === owner).length >= 32 ||
        !claim.run(token, now + workerTimeout, owner, projectId, now).changes) throw busy()
      starts.push({ owner, time: now })
      return { row, receipts }
    })
    if (snapshot.prior) return c.json({ result: snapshot.prior.result })
    const { row, receipts } = snapshot
    request.dbText = String(row?.state ?? '{}')

    async function execute() {
      const reply = await runWorker(request, caller.signal)
      return caller.change(() => {
        if (!release.run(token).changes || version.get(...key)?.revision !== row?.revision) throw conflict()
        if ('error' in reply) throw new UserError(reply.error, reply.status)
        const state = JSON.stringify(reply.db)
        const history = JSON.stringify([{ requestId, digest, result: reply.result }, ...receipts.slice(0, receiptLimit - 1)])
        const bytes = Buffer.byteLength(state) + Buffer.byteLength(history) + Buffer.byteLength(JSON.stringify([...key, token]))
        const delta = bytes - Number(row?.bytes ?? 0)
        if (delta > 0 && (Number(usage.get(owner)?.bytes ?? 0) + delta > 2 * 1024 * 1024 ||
          Number(usage.get('')?.bytes ?? 0) + delta > 128 * 1024 * 1024)) {
          throw new UserError('轻应用存储空间不足，请清理后重试', 413)
        }
        write.run(...key, token, state, history, bytes)
        return reply.result
      })
    }

    try {
      active = { key: operation, digest, waiting: 0, done: execute() }
      const result = await active.done
      return c.json({ result })
    } catch (error) {
      if (db.isOpen) release.run(token)
      throw error
    } finally {
      active = undefined
    }
  })

  app.delete(path + '/:projectId', c => {
    const caller = access(c)
    const id = projectId.safeParse(c.req.param('projectId'))
    if (!id.success) throw new UserError('工程编号无效')
    caller.change(() => {
      revoke.run(caller.owner, id.data)
      clear.run(caller.owner, id.data)
    })
    return c.body(null, 204)
  })
}
