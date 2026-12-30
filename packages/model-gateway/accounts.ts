import { z } from 'zod'
import type { AgentSettings, AccountPolicy, AccountReport, ModelAccount } from '../contracts/agent.ts'
import type { GatewaySubject, ModelGateway, OpenGateway } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import { type App, type Run, type Services, UserError } from '../contracts/server.ts'
import { endpoint, loadCatalog, publicModel, reasoning, type Catalog, type CatalogModel } from './catalog.ts'

type Credentials = Awaited<ReturnType<ModelGateway['credentials']>>
declare module '../contracts/gateway.ts' {
  interface ModelGateway {
    // One round trip. Return null only for a known shortfall, throw when the balance is unavailable.
    prepareCall?(subject: GatewaySubject, model: string, minQuota: number): Promise<Credentials | null>
  }
}

const preferences = z.strictObject({ model: z.string(), reasoning })
const update = z.strictObject({
  enabled: z.boolean(), version: z.int().nonnegative(), monthlyTokens: z.int().nonnegative().nullable(),
  allowedModels: z.array(z.string()), operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  quotaDelta: z.int().optional(),
  monthlyBudgetMicros: z.int().nonnegative().nullable().optional(),
})
type Subject = Pick<ModelAccount, 'id' | 'kind' | 'name' | 'role'>
type Policy = Pick<ModelAccount, 'enabled' | 'version' | 'monthlyTokens' | 'allowedModels' | 'monthlyBudgetMicros'>

export class ModelError extends UserError {
  constructor(readonly code: string, message: string, status: number) {
    super(message, status)
  }
}

function unavailable() {
  return new ModelError('gateway_unavailable', '模型网关暂不可用，请联系管理员。', 503)
}

export function denied() {
  return new ModelError('model_not_allowed', '当前账号无权使用该模型或思考强度。', 403)
}

export function period() {
  return new Date().toISOString().slice(0, 7)
}

export function billingSubject(run: Run, db: Services['db']): GatewaySubject {
  if (run.collaborationRootId && run.collaborationRootId !== run.id) {
    // Messaging binds the root to this job, including when a queued summary resumes after restart.
    const root = db.prepare('SELECT subject FROM agent_runs WHERE runId=? AND requester=?')
      .get(run.collaborationRootId, run.requester.id)
    if (run.scope !== 'group' || !root) throw denied()
    if (root.subject === 'community') return { kind: 'community', id: 'community' }
    if (root.subject === run.requester.id) return { kind: 'user', id: run.requester.id }
    throw denied()
  }
  if (run.scope === 'ops') return { kind: 'operations', id: 'operations' }
  if (run.agent.id === 'agent:events') return { kind: 'community', id: 'community' }
  return { kind: 'user', id: run.requester.id }
}

function userSubject({ id, name, role }: User): Subject {
  return { id, name, role, kind: 'user' }
}

export function createAccounts(services: Pick<Services, 'db' | 'users' | 'notify' | 'community'>, app?: App, openGateway?: OpenGateway) {
  const { db } = services
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_preferences(userId TEXT PRIMARY KEY, model TEXT NOT NULL, reasoning TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_policies(subject TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_policy_changes(
      operationId TEXT PRIMARY KEY, subject TEXT NOT NULL, actor TEXT NOT NULL, mode TEXT NOT NULL,
      request TEXT NOT NULL, createdAt INTEGER NOT NULL, result TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_pending_change ON agent_policy_changes(subject) WHERE result IS NULL;
    CREATE TABLE IF NOT EXISTS agent_model_calls(
      id INTEGER PRIMARY KEY, runId TEXT NOT NULL, subject TEXT NOT NULL, period TEXT NOT NULL, version INTEGER NOT NULL,
      startedAt INTEGER NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL,
      inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER
    );
    CREATE INDEX IF NOT EXISTS agent_by_month ON agent_model_calls(subject,period);
    CREATE INDEX IF NOT EXISTS agent_by_run ON agent_model_calls(runId);
    CREATE INDEX IF NOT EXISTS agent_active_by_subject ON agent_model_calls(subject) WHERE state='reserved';
    UPDATE agent_model_calls SET state='unknown' WHERE state='reserved';
  `)
  const columns = db.prepare('PRAGMA table_info(agent_model_calls)').all()
  for (const [name, type] of [['costMicros', 'INTEGER'], ['reservedMicros', 'INTEGER NOT NULL DEFAULT 0'], ['pricing', 'TEXT']]) {
    if (!columns.some(column => column.name === name)) db.exec('ALTER TABLE agent_model_calls ADD COLUMN ' + name + ' ' + type)
  }
  // Invalid provider configuration must not prevent login, history or non-model work.
  let config: Catalog | undefined
  let adapter: ModelGateway | undefined
  try {
    config = loadCatalog()
    if (config.mode === 'new-api') adapter = openGateway?.(db)
  } catch {
    // A failed adapter is unavailable for every call. Never load a second provider as a fallback.
  }
  let byId = new Map(config?.models.map(model => [model.id, model]))
  function catalog() {
    if (!config) throw new UserError('模型目录配置有误，请联系管理员。', 503)
    return config
  }
  function replaceGatewayCatalog(next: Catalog) {
    if (catalog().mode !== 'new-api' || next.mode !== 'new-api') throw unavailable()
    byId = new Map(next.models.map(model => [model.id, model]))
    config = next
  }

  function subjects(): Subject[] {
    const accounts = services.users().map(userSubject)
    if (services.community) accounts.push(
      { id: 'community', name: '社群公共助手', kind: 'community' },
      { id: 'operations', name: '运营助手', kind: 'operations' },
    )
    return accounts
  }

  function admin(user: User) {
    if (user.role !== 'admin' || !services.users().some(row => row.id === user.id && row.role === 'admin')) {
      throw new UserError('仅管理员可管理模型账号。', 403)
    }
  }

  function policy(subject: GatewaySubject & { role?: User['role'] }): Policy {
    const { models } = catalog()
    const row = db.prepare('SELECT policy FROM agent_policies WHERE subject=?').get(subject.id)
    if (!row) {
      const allowed = subject.role === 'admin' ? models : models.slice(0, 1)
      return { enabled: true, allowedModels: allowed.map(m => m.id), monthlyTokens: null, monthlyBudgetMicros: null, version: 0 }
    }
    const current: Policy = JSON.parse(String(row.policy))
    current.monthlyBudgetMicros ??= null
    current.allowedModels = current.allowedModels.filter(id => byId.has(id))
    return current
  }

  function check(subject: GatewaySubject & { role?: User['role'] }, model: string) {
    const current = policy(subject)
    if (!current.enabled || !current.allowedModels.includes(model)) throw denied()
    if (db.prepare('SELECT 1 FROM agent_policy_changes WHERE subject=? AND result IS NULL').get(subject.id)) {
      throw new ModelError('account_not_ready', '模型账号变更待核对，请联系管理员。', 503)
    }
    return current
  }

  function selection(subject: GatewaySubject & { role?: User['role'] }) {
    const current = policy(subject)
    const models = current.allowedModels.map(id => byId.get(id)!)
    const saved = subject.kind === 'user' ? db.prepare('SELECT model,reasoning FROM agent_preferences WHERE userId=?')
      .get(subject.id) : undefined
    const model = models.find(item => item.id === saved?.model) ??
      (catalog().mode === 'new-api' ? models.find(item => item.id === catalog().models[0]?.id) : undefined) ?? models[0]
    const reasoning = model?.levels.find(level => model.id === saved?.model && level === saved.reasoning) ?? model?.levels[0] ?? 'off'
    return { model, reasoning, models, current }
  }

  function totals(id: string, month: string) {
    return db.prepare(`SELECT coalesce(sum(totalTokens),0) AS usedTokens, coalesce(sum(reserved),0) AS reservedTokens,
        coalesce(sum(costMicros),0) AS usedMicros, coalesce(sum(reservedMicros),0) AS reservedMicros,
        count(*) FILTER (WHERE state='settled' AND costMicros IS NULL) AS unpricedCalls
        FROM agent_model_calls WHERE subject=? AND period=?`).get(id, month) as {
      usedTokens: number; reservedTokens: number; usedMicros: number; reservedMicros: number; unpricedCalls: number
    }
  }

  async function quotaPerUnit() {
    return adapter?.quotaPerUnit?.().catch(() => null) ?? null
  }

  async function balance({ kind, id }: GatewaySubject) {
    if (!adapter) return null
    try {
      const value = await adapter.balance({ kind, id })
      return value !== null && Number.isSafeInteger(value) ? value : null
    } catch {
      return null
    }
  }

  async function credentials({ kind, id }: GatewaySubject, model: CatalogModel) {
    if (!adapter) throw unavailable()
    const minimum = model.minQuota ?? 1
    let result: Credentials | null
    try {
      if (adapter.prepareCall) {
        result = await adapter.prepareCall({ kind, id }, model.id, minimum)
      } else {
        const remaining = await balance({ kind, id })
        if (remaining === null) throw unavailable()
        result = remaining < minimum ? null : await adapter.credentials({ kind, id }, model.id)
      }
      if (result !== null) {
        if (!result.apiKey.trim() || !result.baseUrl.trim()) throw unavailable()
        return { apiKey: result.apiKey, baseUrl: endpoint(model.api === 'anthropic-messages', result.baseUrl) }
      }
    } catch {
      throw unavailable()
    }
    throw new ModelError('quota_exhausted', '模型网关余额低于本次调用所需的最低额度，请联系管理员。', 429)
  }

  async function settings(user: User): Promise<AgentSettings> {
    const subject = userSubject(user)
    const remainingQuota = await balance(subject)
    const { model, reasoning, models, current } = selection(subject)
    const month = period()
    return {
      mode: catalog().mode, model: model?.id ?? '', reasoning, models: models.map(publicModel),
      enabled: current.enabled && !!model, monthlyTokens: current.monthlyTokens,
      monthlyBudgetMicros: current.monthlyBudgetMicros, ...totals(user.id, month), remainingQuota, period: month,
    }
  }

  async function account(subject: Subject, month: string): Promise<ModelAccount> {
    const remainingQuota = await balance(subject)
    return { ...subject, ...policy(subject), ...totals(subject.id, month), remainingQuota }
  }

  const configuring = new Map<string, Promise<ModelAccount>>()
  async function configure(actor: User, subject: Subject, input: AccountPolicy): Promise<ModelAccount> {
    const { mode } = catalog()
    const { operationId, quotaDelta, allowedModels, version } = input
    const request = JSON.stringify(input)
    const prior = db.prepare('SELECT * FROM agent_policy_changes WHERE operationId=?').get(operationId)
    if (prior) {
      if (prior.request !== request || prior.subject !== subject.id || prior.actor !== actor.id || prior.mode !== mode) {
        throw new UserError('操作编号已用于其他请求。', 409)
      }
      if (prior.result) return JSON.parse(String(prior.result))
      const active = configuring.get(operationId)
      if (active) return active
    }
    if (policy(subject).version !== version) throw new UserError('配置已变更，请刷新后重试。', 409)
    if (new Set(allowedModels).size !== allowedModels.length || allowedModels.some(id => !byId.has(id))) {
      throw new UserError('请选择目录中的可用模型。')
    }
    if (mode !== 'new-api' && quotaDelta !== undefined) throw new UserError('只有网关模式可调整加权额度。')
    if (mode === 'new-api' && !adapter) throw unavailable()
    if (!prior) {
      const inserted = db.prepare(`INSERT OR IGNORE INTO agent_policy_changes(operationId,subject,actor,mode,request,createdAt)
        VALUES (?,?,?,?,?,?)`).run(operationId, subject.id, actor.id, mode, request, Date.now())
      if (!inserted.changes) throw new UserError('上一笔账号变更待核对。', 409)
    }
    const work = applyPolicy(actor, subject, input)
    configuring.set(operationId, work)
    try {
      return await work
    } finally {
      configuring.delete(operationId)
    }
  }

  async function applyPolicy(actor: User, subject: Subject, input: AccountPolicy): Promise<ModelAccount> {
    const { operationId, quotaDelta, allowedModels, enabled, monthlyTokens, version } = input
    // An uncertain remote write retains the intent. Only that exact operation may resume it.
    if (adapter) {
      try {
        await adapter.configure({ kind: subject.kind, id: subject.id }, { operationId, enabled, allowedModels, quotaDelta })
      } catch {
        throw unavailable()
      }
    }
    const monthlyBudgetMicros = input.monthlyBudgetMicros === undefined ? policy(subject).monthlyBudgetMicros : input.monthlyBudgetMicros
    const next: Policy = { enabled, monthlyTokens, monthlyBudgetMicros, allowedModels, version: version + 1 }
    const result = { ...await account(subject, period()), ...next }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT OR REPLACE INTO agent_policies(subject,policy) VALUES (?,?)').run(subject.id, JSON.stringify(next))
      db.prepare('UPDATE agent_policy_changes SET result=? WHERE operationId=?').run(JSON.stringify(result), operationId)
      if (subject.kind === 'user') services.notify(subject.id, 'agent', 'settings')
      if (subject.id !== actor.id) services.notify(actor.id, 'agent', 'model-accounts')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return result
  }

  app?.get('/api/agent/settings', async c => c.json(await settings(c.get('user'))))
  app?.post('/api/agent/settings', async c => {
    const parsed = preferences.safeParse(await c.req.json())
    if (!parsed.success) throw new UserError('模型偏好格式有误。')
    const user = c.get('user')
    const { model, reasoning } = parsed.data
    check(userSubject(user), model)
    if (!byId.get(model)?.levels.includes(reasoning)) throw denied()
    db.exec('BEGIN IMMEDIATE')
    try {
      const saved = db.prepare(`INSERT INTO agent_preferences(userId,model,reasoning) VALUES (?,?,?)
        ON CONFLICT(userId) DO UPDATE SET model=excluded.model,reasoning=excluded.reasoning
        WHERE model<>excluded.model OR reasoning<>excluded.reasoning`).run(user.id, model, reasoning)
      if (saved.changes) services.notify(user.id, 'agent', 'settings')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return c.json(await settings(user))
  })
  app?.get('/api/admin/model-accounts', async c => {
    admin(c.get('user'))
    const month = period()
    const [accounts, unit] = await Promise.all([Promise.all(subjects().map(subject => account(subject, month))), quotaPerUnit()])
    admin(c.get('user'))
    const models = catalog().models.map(model => ({ ...publicModel(model), cost: model.cost }))
    const report: AccountReport = { mode: catalog().mode, period: month, models, accounts, quotaPerUnit: unit }
    return c.json(report)
  })
  app?.post('/api/admin/model-accounts/:id', async c => {
    const actor = c.get('user')
    admin(actor)
    const parsed = update.safeParse(await c.req.json())
    if (!parsed.success) throw new UserError('模型账号配置格式有误。')
    admin(actor)
    const subject = subjects().find(item => item.id === c.req.param('id'))
    if (!subject) throw new UserError('模型账号不存在。', 404)
    return c.json(await configure(actor, subject, parsed.data))
  })
  return { catalog, selection, check, totals, credentials, admin, replaceGatewayCatalog, quotaPerUnit }
}

export type Accounts = ReturnType<typeof createAccounts>
