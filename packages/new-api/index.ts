import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GatewaySubject, ModelGateway, OpenGateway } from '../contracts/gateway.ts'
import { UserError } from '../contracts/server.ts'
import { newApiClient, Rejected, unavailable } from './client.ts'
import { vault } from './secrets.ts'

const offline: ModelGateway = {
  async balance() { return null },
  async configure() { throw unavailable() },
  async credentials() { throw unavailable() },
}

function configuration() {
  if (process.env.MODEL_GATEWAY !== 'new-api') return
  const url = process.env.NEW_API_URL?.trim() || 'http://new-api:3000'
  const admin = process.env.NEW_API_ADMIN_TOKEN?.trim()
  const keys = [process.env.NEW_API_ENCRYPTION_KEY, process.env.NEW_API_PREVIOUS_ENCRYPTION_KEY].filter(k => k !== undefined)
  if (!URL.canParse(url) || !admin || !process.env.NEW_API_ENCRYPTION_KEY || !keys.every(k => /^[a-f\d]{64}$/i.test(k))) return
  const endpoint = new URL(url)
  const local = ['new-api', '127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && local)) return
  if (endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) return
  return { origin: endpoint.origin, admin, keys: keys.map(k => Buffer.from(k, 'hex')) }
}

type Account = {
  username: string
  user_id: number | null
  token_id: number | null
  secrets: Uint8Array
  models: string
  current_operation: string | null
  phase: string | null
}

function subjectKey(subject: GatewaySubject) {
  // The application owns one database per instance.
  return JSON.stringify([subject.kind, subject.id])
}

function unknownReceipt() {
  return new UserError('模型网关操作结果待核对，请联系管理员。', 409)
}

function safeError(error: unknown) {
  return error instanceof UserError ? error : unavailable()
}

type Pending = { id: string; policy: string; result: Promise<void> }
const writes = new WeakMap<DatabaseSync, Map<string, Pending>>()

export const openNewApi: OpenGateway = db => {
  const config = configuration()
  if (!config) return offline
  const { origin, keys } = config
  const api = newApiClient(origin, config.admin)
  db.exec(`
    CREATE TABLE IF NOT EXISTS new_api_accounts (
      subject TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, user_id INTEGER UNIQUE,
      secrets BLOB NOT NULL, token_id INTEGER, models TEXT NOT NULL DEFAULT '', current_operation TEXT
    );
    CREATE TABLE IF NOT EXISTS new_api_operations (
      operation_id TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES new_api_accounts(subject),
      policy TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'pending', started_at INTEGER NOT NULL,
      quota_before INTEGER, request_id TEXT, completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS new_api_pending ON new_api_operations(subject) WHERE phase IN ('issuing','adjusting');
  `)

  function account(subject: string) {
    return db.prepare(`SELECT a.*, o.phase FROM new_api_accounts a
      LEFT JOIN new_api_operations o ON a.current_operation=o.operation_id WHERE a.subject=?`).get(subject) as Account | undefined
  }

  const active = writes.get(db) ?? new Map<string, Pending>()
  writes.set(db, active)

  async function apply(subject: string, id: string, policy: string, models: string, delta: number) {
    if (db.isTransaction) throw unavailable()
    const previous = db.prepare('SELECT * FROM new_api_operations WHERE operation_id=?').get(id)
    if (previous && (previous.subject !== subject || previous.policy !== policy)) {
      throw new UserError('操作编号已用于其他模型配置。', 409)
    }
    if (previous?.phase === 'done') return
    const uncertain = db.prepare(`SELECT phase, operation_id FROM new_api_operations
      WHERE subject=? AND phase IN ('issuing','adjusting')`).get(subject)
    // A lost quota receipt must not be replayed. Revocation remains available.
    if (uncertain?.phase === 'adjusting' && (models || delta || uncertain.operation_id === id)) throw unknownReceipt()
    if (uncertain?.phase === 'issuing' && uncertain.operation_id !== id) throw unknownReceipt()

    let row = account(subject)
    if (previous && row?.current_operation !== id) throw new UserError('此模型配置已被替换。', 409)
    if (!row) {
      const username = 'vb' + randomBytes(9).toString('hex')
      const secrets = vault(keys, origin, subject, username).seal({ password: randomBytes(32).toString('base64url') })
      db.prepare('INSERT INTO new_api_accounts(subject,username,secrets) VALUES(?,?,?)').run(subject, username, secrets)
      row = account(subject)!
    }
    if (!previous) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT INTO new_api_operations(operation_id,subject,policy,started_at) VALUES(?,?,?,?)')
          .run(id, subject, policy, Date.now())
        db.prepare('UPDATE new_api_accounts SET current_operation=? WHERE subject=?').run(id, subject)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    const box = vault(keys, origin, subject, row.username)
    const secrets = box.open(row.secrets)
    const { access_token: auth, user } = await api.login(row.username, secrets.password, row.user_id)
    db.prepare('UPDATE new_api_accounts SET user_id=? WHERE subject=?').run(user.id, subject)
    let token = await api.token(auth, user.id)
    const phase = db.prepare('UPDATE new_api_operations SET phase=? WHERE operation_id=?')
    if (previous?.phase === 'issuing') {
      if (!token) throw unknownReceipt()
      phase.run('pending', id)
    }
    if (!models && token) {
      await api.revoke(auth, token.id)
      token = await api.token(auth, user.id)
      if (token) throw unavailable()
    }
    if (models && (!token || token.model_limits !== models || !token.model_limits_enabled)) {
      if (!token) phase.run('issuing', id)
      try {
        await api.saveToken(auth, models, token?.id)
      } catch (error) {
        if (error instanceof Rejected) phase.run('pending', id)
        throw error
      }
      token = await api.token(auth, user.id)
      if (token) phase.run('pending', id)
    }
    if (models && (!token || token.status !== 1 || !token.unlimited_quota || token.expired_time !== -1 ||
      !token.model_limits_enabled || token.model_limits !== models)) throw unavailable()
    const apiKey = token && (row.token_id === token.id ? secrets.apiKey : await api.apiKey(auth, token.id))
    if (models && !apiKey) throw unavailable()
    db.prepare('UPDATE new_api_accounts SET models=?, token_id=?, secrets=? WHERE subject=?')
      .run(models, token?.id ?? null, box.seal({ password: secrets.password, apiKey }), subject)

    let receipt = null
    if (delta) {
      db.prepare(`UPDATE new_api_operations SET phase='adjusting', quota_before=? WHERE operation_id=?`).run(user.quota, id)
      try {
        receipt = (await api.adjust(user.id, delta)).requestId
      } catch (error) {
        if (!(error instanceof Rejected)) throw unknownReceipt()
        phase.run('pending', id)
        throw error
      }
    }
    db.prepare(`UPDATE new_api_operations SET phase='done', request_id=?, completed_at=? WHERE operation_id=?`)
      .run(receipt, Date.now(), id)
  }

  return {
    async configure(subject, update) {
      const key = subjectKey(subject)
      const { operationId: id, enabled, allowedModels, quotaDelta: delta = 0 } = update
      if (!id.trim() || !Number.isSafeInteger(delta) || allowedModels.some(m => !m || m.trim() !== m || m.includes(','))) {
        throw new UserError('模型配置或额度无效。')
      }
      const list = [...new Set(allowedModels)].sort().join(',')
      const policy = JSON.stringify({ enabled, models: list, delta })
      const pending = active.get(key)
      if (pending) {
        if (pending.id === id && pending.policy === policy) return pending.result
        throw new UserError('该账号的模型配置正在更新。', 409)
      }
      const result = apply(key, id, policy, enabled ? list : '', delta)
        .catch(error => { throw safeError(error) })
        .finally(() => active.delete(key))
      active.set(key, { id, policy, result })
      return result
    },
    async balance(subject) {
      try {
        const row = account(subjectKey(subject))
        if (!row?.user_id) return null
        return (await api.account(row.user_id, row.username)).quota
      } catch {
        return null
      }
    },
    async credentials(subject, model) {
      try {
        const key = subjectKey(subject)
        const row = account(key)
        if (!row?.user_id || row.phase !== 'done') throw new UserError('模型账号尚未就绪，请联系管理员。', 403)
        if (!row.token_id || !row.models.split(',').includes(model)) throw new UserError('没有该模型的使用权限。', 403)
        const { quota } = await api.account(row.user_id, row.username)
        if (quota <= 0) throw new UserError('AI 服务额度不足，请联系管理员。', 403)
        if (account(key)?.current_operation !== row.current_operation) throw unknownReceipt()
        const { apiKey } = vault(keys, origin, key, row.username).open(row.secrets)
        if (!apiKey) throw unavailable()
        return { apiKey, baseUrl: origin + '/v1' }
      } catch (error) {
        throw safeError(error)
      }
    },
  }
}
