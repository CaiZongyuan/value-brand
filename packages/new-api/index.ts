import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GatewaySubject, ModelGateway, OpenGateway } from '../contracts/gateway.ts'
import { UserError } from '../contracts/server.ts'
import type { MemberFunding } from '../model-gateway/accounts.ts'
import { minimumQuota } from '../model-gateway/catalog.ts'
import { newApiClient, Rejected, unavailable } from './client.ts'
import { vault } from './secrets.ts'

const offline: ModelGateway = {
  async balance() { return null },
  async configure() { throw unavailable() },
  async credentials() { throw unavailable() },
}

export function gatewayOrigin() {
  if (process.env.MODEL_GATEWAY?.trim() !== 'new-api') return
  const url = process.env.NEW_API_URL?.trim() || 'http://new-api:3000'
  if (!URL.canParse(url)) return
  const endpoint = new URL(url)
  const local = ['new-api', '127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && local)) return
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return
  const prefix = endpoint.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  if (prefix && !/^(\/[A-Za-z0-9._~-]+)+$/.test(prefix)) return
  return endpoint.origin + prefix
}

function configuration() {
  const origin = gatewayOrigin()
  const admin = process.env.NEW_API_ADMIN_TOKEN?.trim()
  const keys = [process.env.NEW_API_ENCRYPTION_KEY, process.env.NEW_API_PREVIOUS_ENCRYPTION_KEY].filter(k => k !== undefined)
  if (!origin || !admin || !process.env.NEW_API_ENCRYPTION_KEY || !keys.every(k => /^[a-f\d]{64}$/i.test(k))) return
  return { origin, admin, keys: keys.map(k => Buffer.from(k, 'hex')) }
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

type Credit = { day: number; target: number; coverage: number; increase: number }

function shortfall(credit: Credit, balance: number) {
  if (balance < 0) throw unavailable()
  return Math.min(credit.increase, Math.max(0, credit.target - balance))
}

export const openNewApi: OpenGateway = db => {
  const config = configuration()
  if (!config) return offline
  const { origin, keys } = config
  const floor = minimumQuota(process.env)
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
    CREATE INDEX IF NOT EXISTS new_api_daily ON new_api_operations(subject,json_extract(policy,'$.day'))
      WHERE phase='done' AND operation_id LIKE 'member/%';
  `)

  function account(subject: string) {
    return db.prepare(`SELECT a.*, o.phase FROM new_api_accounts a
      LEFT JOIN new_api_operations o ON a.current_operation=o.operation_id WHERE a.subject=?`).get(subject) as Account | undefined
  }

  const active = writes.get(db) ?? new Map<string, Pending>()
  writes.set(db, active)
  const complete = db.prepare("UPDATE new_api_operations SET phase='done', completed_at=? WHERE operation_id=?")
  const reset = db.prepare("UPDATE new_api_operations SET phase='pending' WHERE operation_id=?")

  async function setToken(id: string, auth: string, userId: number, models: string, recovering: boolean, authorize?: () => void) {
    let token = await api.token(auth, userId)
    authorize?.()
    if (recovering) {
      if (!token) throw unknownReceipt()
      reset.run(id)
    }
    if (!models) {
      if (token) {
        await api.revoke(auth, token.id)
        if (await api.token(auth, userId)) throw unavailable()
      }
      return null
    }
    if (!token || token.model_limits !== models || !token.model_limits_enabled) {
      // Only POST can create a second key. PUT replaces the same token's model list.
      if (!token) {
        const claim = db.prepare("UPDATE new_api_operations SET phase='issuing' WHERE operation_id=? AND phase='pending'")
        if (!claim.run(id).changes) throw unknownReceipt()
      }
      try {
        await api.saveToken(auth, models, token?.id)
      } catch (error) {
        if (error instanceof Rejected) reset.run(id)
        throw error
      }
      token = await api.token(auth, userId)
      if (token) reset.run(id)
    }
    if (!token || token.status !== 1 || !token.unlimited_quota || token.expired_time !== -1 ||
      !token.model_limits_enabled || token.model_limits !== models) throw unavailable()
    return token.id
  }

  async function changeQuota(id: string, userId: number, before: number, delta: number) {
    const intent = db.prepare(`UPDATE new_api_operations SET phase='adjusting', quota_before=?, request_id=NULL
      WHERE operation_id=? AND phase='pending' AND EXISTS (SELECT 1 FROM new_api_accounts WHERE current_operation=?)`)
    if (!intent.run(before, id, id).changes) throw unknownReceipt()
    try {
      await api.adjust(userId, delta, requestId => {
        db.prepare('UPDATE new_api_operations SET request_id=? WHERE operation_id=?').run(requestId, id)
      })
    } catch (error) {
      if (!(error instanceof Rejected)) throw unknownReceipt()
      reset.run(id)
      throw error
    }
  }

  async function apply(subject: string, id: string, policy: string, models: string, delta: number,
    member?: { credit: Credit; authorize: () => void }) {
    if (db.isTransaction) throw unavailable()
    const previous = db.prepare('SELECT * FROM new_api_operations WHERE operation_id=?').get(id)
    if (previous && (previous.subject !== subject || previous.policy !== policy)) {
      throw new UserError('操作编号已用于其他模型配置。', 409)
    }
    if (previous?.phase === 'done') return
    let row = account(subject)
    // Only an exact match in the account's own adjustment log can settle a torn response.
    if (previous?.phase === 'adjusting') {
      if (!row?.user_id || typeof previous.request_id !== 'string') throw unknownReceipt()
      try {
        const { password } = vault(keys, origin, subject, row.username).open(row.secrets)
        const auth = await api.login(row.username, password, row.user_id)
        await api.confirmAdjustment(auth.access_token, row.user_id, previous.request_id, delta)
        complete.run(Date.now(), id)
        return
      } catch {
        throw unknownReceipt()
      }
    }
    const uncertain = db.prepare(`SELECT phase, operation_id FROM new_api_operations
      WHERE subject=? AND phase IN ('issuing','adjusting')`).get(subject)
    // A lost quota receipt must not be replayed. Revocation remains available.
    if (uncertain?.phase === 'adjusting' && (models || delta)) throw unknownReceipt()
    if (uncertain?.phase === 'issuing' && uncertain.operation_id !== id) throw unknownReceipt()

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
    async function finish(user: { id: number; quota: number }) {
      member?.authorize()
      const amount = member ? shortfall(member.credit, user.quota) : delta
      if (amount) await changeQuota(id, user.id, user.quota, amount)
      complete.run(Date.now(), id)
    }
    if (row.user_id) {
      const user = await api.account(row.user_id, row.username)
      // Daily refills of an unchanged token only need the management API.
      if (member && row.models === models && row.token_id && secrets.apiKey) return finish(user)
    }
    member?.authorize()
    const { access_token: auth, user } = await api.login(row.username, secrets.password, row.user_id)
    db.prepare('UPDATE new_api_accounts SET user_id=? WHERE subject=?').run(user.id, subject)
    const tokenId = await setToken(id, auth, user.id, models, previous?.phase === 'issuing', member?.authorize)
    let apiKey: string | undefined
    if (tokenId) apiKey = row.token_id === tokenId ? secrets.apiKey : await api.apiKey(auth, tokenId)
    if (models && !apiKey) throw unavailable()
    db.prepare('UPDATE new_api_accounts SET models=?, token_id=?, secrets=? WHERE subject=?')
      .run(models, tokenId, box.seal({ password: secrets.password, apiKey }), subject)

    return finish(user)
  }

  async function recoverMember(key: string, revoking = false) {
    const prior = db.prepare(`SELECT * FROM new_api_operations WHERE subject=? AND operation_id LIKE 'member/%'
      AND phase IN ('issuing','adjusting')`).get(key)
    if (!prior) return
    const id = String(prior.operation_id)
    const policy = String(prior.policy)
    if (prior.phase === 'adjusting') {
      if (revoking) return
      const credit: Credit = JSON.parse(policy)
      // Only the original request receipt can prove that the exact top-up succeeded.
      await apply(key, id, policy, '', shortfall(credit, Number(prior.quota_before)))
      return
    }
    const row = account(key)
    if (!row?.user_id) throw unknownReceipt()
    const { password } = vault(keys, origin, key, row.username).open(row.secrets)
    const auth = await api.login(row.username, password, row.user_id)
    if (!await api.token(auth.access_token, row.user_id)) throw unknownReceipt()
    reset.run(id)
  }

  async function provision(key: string, funding: MemberFunding, minimum: number) {
    await recoverMember(key)
    const { unit, day, allowedModels, authorize } = funding
    const target = Math.max(minimum, Math.floor(funding.targetMicros * unit / 1_000_000))
    const coverage = target + Math.floor(funding.spentMicros * unit / 1_000_000)
    if (!Number.isSafeInteger(coverage) || coverage < target) throw unavailable()
    const models = [...new Set(allowedModels)].sort().join(',')
    const row = account(key)
    if (row?.current_operation && row.phase !== 'done' && !row.current_operation.startsWith('member/')) throw unknownReceipt()
    const prior = db.prepare(`SELECT max(json_extract(policy,'$.coverage')) AS covered FROM new_api_operations
      WHERE subject=? AND json_extract(policy,'$.day')=? AND phase='done' AND operation_id LIKE 'member/%'`).get(key, day)
    // A lower balance on its own is never a reason to reissue today's grant.
    const increase = Math.max(0, coverage - Number(prior?.covered ?? 0))
    if (row?.phase === 'done' && row.models === models && !increase) return
    const credit = { day, target, coverage, increase }
    const policy = JSON.stringify({ enabled: true, models, ...credit })
    const retry = db.prepare(`SELECT operation_id FROM new_api_operations
      WHERE operation_id=? AND phase='pending' AND policy=?`).get(row?.current_operation ?? null, policy)
    const id = retry ? String(retry.operation_id) : 'member/' + randomUUID()
    authorize()
    await apply(key, id, policy, models, 0, { credit, authorize })
  }

  async function prepareCall(subject: GatewaySubject, model: string, minQuota: number, funding?: MemberFunding) {
    try {
      const key = subjectKey(subject)
      if (!Number.isSafeInteger(minQuota) || minQuota <= 0) throw unavailable()
      if (funding) {
        if (subject.kind !== 'user' || !funding.allowedModels.includes(model) || active.has(key)) throw unavailable()
        const result = provision(key, funding, Math.max(floor, minQuota)).finally(() => active.delete(key))
        active.set(key, { id: '', policy: '', result })
        await result
      }
      const row = account(key)
      if (!row?.user_id || row.phase !== 'done') throw new UserError('模型账号尚未就绪，请联系管理员。', 403)
      if (!row.token_id || !row.models.split(',').includes(model)) throw new UserError('没有该模型的使用权限。', 403)
      const { quota } = await api.account(row.user_id, row.username)
      if (account(key)?.current_operation !== row.current_operation) throw unknownReceipt()
      if (quota < Math.max(floor, minQuota)) return null
      const { apiKey } = vault(keys, origin, key, row.username).open(row.secrets)
      if (!apiKey) throw unavailable()
      return { apiKey, baseUrl: origin + '/v1' }
    } catch (error) {
      throw safeError(error)
    }
  }

  return {
    quotaPerUnit: api.quotaPerUnit,
    hasAdjustment(subject, id) {
      return !!db.prepare(`SELECT 1 FROM new_api_operations WHERE subject=? AND operation_id=?
        AND phase IN ('adjusting','done') AND quota_before IS NOT NULL`).get(subjectKey(subject), id)
    },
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
      const result = recoverMember(key, (!enabled || !list) && !delta)
        .then(() => apply(key, id, policy, enabled ? list : '', delta))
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
    prepareCall,
    async credentials(subject, model) {
      const result = await prepareCall(subject, model, floor)
      if (!result) throw new UserError('AI 服务额度不足，请联系管理员。', 403)
      return result
    },
  }
}
