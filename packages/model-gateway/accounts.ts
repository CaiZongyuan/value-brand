import { z } from 'zod'
import type { AgentSettings, AccountPolicy, AccountReport, ModelAccount } from '../contracts/agent.ts'
import type { GatewaySubject, ModelGateway, OpenGateway } from '../contracts/gateway.ts'
import type { User } from '../contracts/index.ts'
import type { DailyUsage, Plan } from '../contracts/membership.ts'
import { type App, type Run, type Services, UserError } from '../contracts/server.ts'
import { activePlan, dayStart, initMembership } from '../membership/store.ts'
import { endpoint, loadCatalog, publicModel, reasoning, type Catalog, type CatalogModel } from './catalog.ts'
import { directChannels } from './channels.ts'
import { initSettlement, pendingCalls, reviewCall } from './settlement.ts'

type Credentials = Awaited<ReturnType<ModelGateway['credentials']>>
export type MemberFunding = {
  day: number
  targetMicros: number
  spentMicros: number
  unit: number
  allowedModels: string[]
  authorize(): void
}
declare module '../contracts/gateway.ts' {
  interface ModelGateway {
    // Only a recorded, possibly sent adjustment can be reconciled without reissuing a grant.
    hasAdjustment?(subject: GatewaySubject, operationId: string): boolean
    // Return null only for a known shortfall, throw when the balance is unavailable.
    prepareCall?(subject: GatewaySubject, model: string, minQuota: number, funding?: MemberFunding): Promise<Credentials | null>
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

export function period(at = Date.now()) {
  return new Date(at).toISOString().slice(0, 7)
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

export function createAccounts(services: Pick<Services, 'db' | 'users' | 'notify' | 'community'> & { dir?: string }, app?: App, openGateway?: OpenGateway) {
  const { db } = services
  initMembership(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_preferences(userId TEXT PRIMARY KEY, model TEXT NOT NULL, reasoning TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_policies(subject TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_policy_changes(
      operationId TEXT PRIMARY KEY, subject TEXT NOT NULL, actor TEXT NOT NULL, mode TEXT NOT NULL,
      request TEXT NOT NULL, createdAt INTEGER NOT NULL, result TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_pending_change ON agent_policy_changes(subject) WHERE result IS NULL;
    CREATE TABLE IF NOT EXISTS agent_pending_revocations(
      operationId TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE, actor TEXT NOT NULL, request TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_model_calls(
      id INTEGER PRIMARY KEY, runId TEXT NOT NULL, subject TEXT NOT NULL, period TEXT NOT NULL, version INTEGER NOT NULL,
      startedAt INTEGER NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL,
      inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER
    );
    CREATE INDEX IF NOT EXISTS agent_by_month ON agent_model_calls(subject,period);
    CREATE INDEX IF NOT EXISTS agent_by_start ON agent_model_calls(subject,startedAt);
    CREATE INDEX IF NOT EXISTS agent_by_run ON agent_model_calls(runId);
    CREATE INDEX IF NOT EXISTS agent_active_by_subject ON agent_model_calls(subject) WHERE state='reserved';
  `)
  initSettlement(db)
  // Invalid provider configuration must not prevent login, history or non-model work.
  let config: Catalog | undefined
  let adapter: ModelGateway | undefined
  let direct: ReturnType<typeof directChannels> | undefined
  try {
    const base = loadCatalog()
    if (base.mode === 'direct') direct = directChannels(db, services.dir, base)
    config = direct?.catalog ?? base
    if (config.mode === 'new-api') adapter = openGateway?.(db)
  } catch {
    // A failed adapter is unavailable for every call. Never load a second provider as a fallback.
  }
  let byId = new Map(config?.models.map(model => [model.id, model]))
  function catalog() {
    if (!config) throw new UserError('模型目录配置有误，请联系管理员。', 503)
    return config
  }
  function replaceCatalog(next: Catalog) {
    byId = new Map(next.models.map(model => [model.id, model]))
    config = next
  }
  function replaceGatewayCatalog(next: Catalog) {
    if (catalog().mode !== 'new-api' || next.mode !== 'new-api') throw unavailable()
    replaceCatalog(next)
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

  function planModelIds() {
    const { models, mode } = catalog()
    return models.filter(model => mode !== 'new-api' || model.cost).map(model => model.id)
  }

  function granted(plan: Plan, ceiling?: Policy) {
    const allowed = ceiling && new Set(ceiling.allowedModels)
    return plan.allowedModels.filter(id => byId.has(id) && (!allowed || allowed.has(id)))
  }

  function offeredPlans(id: string, plans: Plan[]) {
    const ceiling = policy({ id, role: 'user', kind: 'user' }, Date.now(), true)
    const pricedOnly = catalog().mode === 'new-api' || ceiling.monthlyBudgetMicros != null
    return plans.map(plan => {
      const allowedModels = granted(plan, ceiling.version ? ceiling : undefined)
        .filter(model => !(pricedOnly || plan.dailyBudgetMicros != null) || byId.get(model)?.cost)
      return { ...plan, allowedModels: ceiling.enabled ? allowedModels : [] }
    })
  }

  function policy(subject: GatewaySubject & { role?: User['role'] }, at = Date.now(), editing = false): Policy & { plan?: Plan } {
    const { models } = catalog()
    const role = subject.kind === 'user'
      ? subject.role ?? services.users().find(user => user.id === subject.id)?.role ?? 'user'
      : undefined
    const row = db.prepare('SELECT policy FROM agent_policies WHERE subject=?').get(subject.id)
    let current: Policy
    if (!row) {
      const allowed = role === 'admin' ? models : models.slice(0, 1)
      current = { enabled: true, allowedModels: allowed.map(m => m.id), monthlyTokens: null, monthlyBudgetMicros: null, version: 0 }
    } else {
      current = JSON.parse(String(row.policy))
      current.monthlyBudgetMicros ??= null
    }
    // Keep the saved ceiling editable even while the current tier temporarily hides some models.
    const plan = role === 'user' && !(editing && row) ? activePlan(db, subject.id, planModelIds(), at) : undefined
    if (plan) {
      // Explicit grants, including an empty list, remain an upper bound across tier changes.
      const allowedModels = granted(plan, row ? current : undefined)
      return { ...current, allowedModels, plan }
    }
    current.allowedModels = current.allowedModels.filter(id => byId.has(id))
    return current
  }

  function check(subject: GatewaySubject & { role?: User['role'] }, model: string, at = Date.now()) {
    const current = policy(subject, at)
    if (!current.enabled || !current.allowedModels.includes(model)) throw denied()
    if (db.prepare('SELECT 1 FROM agent_policy_changes WHERE subject=? AND result IS NULL').get(subject.id)) {
      throw new ModelError('account_not_ready', '模型账号变更待核对，请联系管理员。', 503)
    }
    if (current.plan) {
      const { dailyTokens, dailyBudgetMicros } = current.plan
      const limit = dailyTokens ?? dailyBudgetMicros
      if (limit == null || (dailyTokens != null && dailyBudgetMicros != null) || !Number.isSafeInteger(limit) || limit < 0) {
        throw new ModelError('account_not_ready', '会员每日额度配置有误，请联系管理员。', 503)
      }
      if (limit === 0) throw new ModelError('quota_exhausted', '当前会员等级的每日模型额度为零，请联系管理员。', 429)
    }
    return current
  }

  function selection(subject: GatewaySubject & { role?: User['role'] }, at = Date.now()) {
    const current = policy(subject, at)
    const models = current.allowedModels.map(id => byId.get(id)!)
    const saved = subject.kind === 'user' ? db.prepare('SELECT model,reasoning FROM agent_preferences WHERE userId=?')
      .get(subject.id) : undefined
    const model = models.find(item => item.id === saved?.model) ??
      (catalog().mode === 'new-api' || direct?.settings.version ? models.find(item => item.id === catalog().models[0]?.id) : undefined) ?? models[0]
    const reasoning = model?.levels.find(level => model.id === saved?.model && level === saved.reasoning) ?? model?.levels[0] ?? 'off'
    return { model, reasoning, models, current }
  }

  function totals(id: string, window: string | number) {
    const monthly = typeof window === 'string'
    const filter = monthly ? 'period=?' : 'startedAt>=? AND startedAt<?'
    const bounds = monthly ? [window] : [window, window + 86400_000]
    return db.prepare(`SELECT coalesce(sum(totalTokens),0) AS usedTokens, coalesce(sum(reserved),0) AS reservedTokens,
        coalesce(sum(costMicros),0) AS usedMicros, coalesce(sum(reservedMicros),0) AS reservedMicros,
        count(*) FILTER (WHERE state='settled' AND costMicros IS NULL
          OR (state IN ('reserved','unknown') AND pricing IS NULL)) AS unpricedCalls
        FROM agent_model_calls WHERE subject=? AND ${filter}`).get(id, ...bounds) as {
      usedTokens: number; reservedTokens: number; usedMicros: number; reservedMicros: number; unpricedCalls: number
    }
  }

  function dailyTotals(userId: string, at = Date.now()): DailyUsage {
    const start = dayStart(at)
    const { usedTokens, reservedTokens, usedMicros, reservedMicros } = totals(userId, start)
    return { usedTokens, reservedTokens, usedMicros, reservedMicros, resetsAt: start + 86400_000 }
  }

  async function quotaPerUnit() {
    return adapter?.quotaPerUnit?.().catch(() => null) ?? null
  }

  async function preparePricing(subject: GatewaySubject & { role?: User['role'] }, model: string) {
    // Discovered rates include the gateway unit. Static catalogs may only specify USD prices.
    const cost = byId.get(model)?.cost
    if (catalog().mode !== 'new-api' || !cost || cost.quotaPerUnit || !check(subject, model).plan) return
    const unit = await quotaPerUnit()
    if (!unit || !Number.isSafeInteger(unit) || unit < 0) {
      throw new ModelError('account_not_ready', '无法取得网关额度换算单位，请管理员同步 New API 定价。', 503)
    }
    cost.quotaPerUnit = unit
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

  async function credentials({ kind, id }: GatewaySubject, model: CatalogModel, funding?: MemberFunding) {
    if (!adapter) throw unavailable()
    const minimum = model.minQuota ?? 1
    let result: Credentials | null
    try {
      if (adapter.prepareCall) {
        result = funding ? await adapter.prepareCall({ kind, id }, model.id, minimum, funding)
          : await adapter.prepareCall({ kind, id }, model.id, minimum)
      } else {
        const remaining = await balance({ kind, id })
        if (remaining === null) throw unavailable()
        result = remaining < minimum ? null : await adapter.credentials({ kind, id }, model.id)
      }
      if (result !== null) {
        funding?.authorize()
        if (!result.apiKey.trim() || !result.baseUrl.trim()) throw unavailable()
        return { apiKey: result.apiKey, baseUrl: endpoint(model.api === 'anthropic-messages', result.baseUrl) }
      }
    } catch (error) {
      if (error instanceof ModelError) throw error
      if (funding) {
        if (error instanceof UserError && error.status === 409) {
          throw new ModelError('account_not_ready', '会员网关配置回执待核对，请联系管理员。', 409)
        }
        if (error instanceof UserError && error.status === 429) {
          throw new ModelError('rate_limited', '会员网关配置繁忙，请稍后重试。', 429)
        }
        throw new ModelError('gateway_unavailable', '会员模型开通失败，请管理员检查 New API 连接、账号管理权限与定价。', 503)
      }
      throw unavailable()
    }
    throw new ModelError('quota_exhausted', '模型网关余额低于本次调用所需的最低额度，请联系管理员。', 429)
  }

  async function settings(user: User): Promise<AgentSettings> {
    const subject = userSubject(user)
    const remainingQuota = await balance(subject)
    const at = Date.now()
    const { model, reasoning, models, current } = selection(subject, at)
    const month = period(at)
    const { plan } = current
    const daily = plan && { dailyTokens: plan.dailyTokens, dailyBudgetMicros: plan.dailyBudgetMicros, ...dailyTotals(user.id, at) }
    return {
      mode: catalog().mode, model: current.enabled ? model?.id ?? '' : '', reasoning,
      models: current.enabled ? models.map(publicModel) : [],
      enabled: current.enabled && !!model && daily?.dailyTokens !== 0 && daily?.dailyBudgetMicros !== 0,
      daily, monthlyTokens: current.monthlyTokens,
      monthlyBudgetMicros: current.monthlyBudgetMicros, ...totals(user.id, month), remainingQuota, period: month,
    }
  }

  async function account(subject: Subject, month: string): Promise<ModelAccount> {
    const remainingQuota = await balance(subject)
    const { plan, ...current } = policy(subject, Date.now(), true)
    return { ...subject, ...current, ...totals(subject.id, month), remainingQuota }
  }

  const configuring = new Map<string, Promise<ModelAccount>>()
  function conflict() {
    return new UserError('上一笔账号变更待核对。', 409)
  }

  // Keep the original intent blocking grants and calls until the adjustment itself is confirmed.
  function beginChange(actor: User, subject: Subject, input: AccountPolicy, request: string) {
    const { mode } = catalog()
    const { operationId, enabled, allowedModels, quotaDelta, version } = input
    const inserted = db.prepare(`INSERT OR IGNORE INTO agent_policy_changes(operationId,subject,actor,mode,request,createdAt)
      VALUES (?,?,?,?,?,?)`).run(operationId, subject.id, actor.id, mode, request, Date.now())
    if (inserted.changes) return
    if (mode !== 'new-api' || quotaDelta || (enabled && allowedModels.length)) throw conflict()
    const pending = db.prepare(`SELECT operationId FROM agent_policy_changes WHERE subject=? AND mode=? AND result IS NULL
      AND json_extract(request,'$.version')=?`).get(subject.id, mode, version)
    const id = pending?.operationId
    if (typeof id !== 'string' || configuring.has(id) || !adapter?.hasAdjustment?.(subject, id)) throw conflict()
    const revoke = db.prepare('INSERT OR IGNORE INTO agent_pending_revocations VALUES(?,?,?,?,?)')
    if (!revoke.run(operationId, subject.id, actor.id, request, Date.now()).changes) throw conflict()
  }

  async function configure(actor: User, subject: Subject, input: AccountPolicy): Promise<ModelAccount> {
    const { mode } = catalog()
    const { operationId, quotaDelta, allowedModels, version } = input
    const request = JSON.stringify(input)
    const prior = db.prepare(`SELECT subject,actor,mode,request,result FROM agent_policy_changes WHERE operationId=?
      UNION ALL SELECT subject,actor,'new-api',request,NULL FROM agent_pending_revocations WHERE operationId=?`)
      .get(operationId, operationId)
    if (prior) {
      if (prior.request !== request || prior.subject !== subject.id || prior.actor !== actor.id || prior.mode !== mode) {
        throw new UserError('操作编号已用于其他请求。', 409)
      }
      if (prior.result) return JSON.parse(String(prior.result))
      const active = configuring.get(operationId)
      if (active) return active
    }
    const current = policy(subject)
    // After a successful revocation the old adjustment may only confirm its receipt. Never restore its permissions.
    const receiptOnly = prior && current.version === version + 1 && (!current.enabled || !current.allowedModels.length) &&
      adapter?.hasAdjustment?.(subject, operationId)
    if (current.version !== version && !receiptOnly) throw new UserError('配置已变更，请刷新后重试。', 409)
    if (!receiptOnly && (new Set(allowedModels).size !== allowedModels.length || allowedModels.some(id => !byId.has(id)))) {
      throw new UserError('请选择目录中的可用模型。')
    }
    if (mode !== 'new-api' && quotaDelta !== undefined) throw new UserError('只有网关模式可调整加权额度。')
    if (mode === 'new-api' && !adapter) throw unavailable()
    if (prior && db.prepare('SELECT 1 FROM agent_pending_revocations WHERE subject=? AND operationId<>?').get(subject.id, operationId)) {
      throw conflict()
    }
    if (!prior) beginChange(actor, subject, input, request)
    const work = applyPolicy(actor, subject, input, !!receiptOnly)
    configuring.set(operationId, work)
    try {
      return await work
    } finally {
      configuring.delete(operationId)
    }
  }

  async function applyPolicy(actor: User, subject: Subject, input: AccountPolicy, receiptOnly: boolean): Promise<ModelAccount> {
    const { operationId, quotaDelta, allowedModels, enabled, monthlyTokens, version } = input
    // An uncertain remote write retains the intent. Only that exact operation may resume it.
    if (adapter) {
      try {
        await adapter.configure({ kind: subject.kind, id: subject.id }, { operationId, enabled, allowedModels, quotaDelta })
      } catch {
        throw unavailable()
      }
    }
    const report = await account(subject, period())
    if (receiptOnly) {
      db.prepare('UPDATE agent_policy_changes SET result=? WHERE operationId=?').run(JSON.stringify(report), operationId)
      return report
    }
    const monthlyBudgetMicros = input.monthlyBudgetMicros === undefined ? report.monthlyBudgetMicros : input.monthlyBudgetMicros
    const next: Policy = { enabled, monthlyTokens, monthlyBudgetMicros, allowedModels, version: version + 1 }
    const result = { ...report, ...next }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (policy(subject).version !== version) throw conflict()
      const revoking = db.prepare('SELECT operationId FROM agent_pending_revocations WHERE subject=?').get(subject.id)
      if (revoking && revoking.operationId !== operationId) throw conflict()
      db.prepare('INSERT OR REPLACE INTO agent_policies(subject,policy) VALUES (?,?)').run(subject.id, JSON.stringify(next))
      if (revoking) {
        db.prepare(`INSERT INTO agent_policy_changes(operationId,subject,actor,mode,request,createdAt,result)
          SELECT operationId,subject,actor,'new-api',request,createdAt,? FROM agent_pending_revocations WHERE operationId=?`)
          .run(JSON.stringify(result), operationId)
        db.prepare('DELETE FROM agent_pending_revocations WHERE operationId=?').run(operationId)
      } else {
        db.prepare('UPDATE agent_policy_changes SET result=? WHERE operationId=?').run(JSON.stringify(result), operationId)
      }
      if (subject.kind === 'user') services.notify(subject.id, 'agent', 'settings')
      if (subject.id !== actor.id) services.notify(actor.id, 'agent', 'model-accounts')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return result
  }

  if (app) direct?.mount(app, services, admin, replaceCatalog)
  app?.post('/api/admin/model-receipts', async c => {
    const actor = c.get('user')
    admin(actor)
    const receipt = await c.req.json()
    admin(actor)
    return c.json(reviewCall(db, actor.id, receipt, services.notify))
  })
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
    return c.json({ ...report, direct: direct?.settings, pendingCalls: pendingCalls(db) })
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
  return { catalog, selection, check, totals, dailyTotals, credentials, admin, replaceGatewayCatalog, quotaPerUnit, preparePricing,
    offeredPlans, planModelIds }
}

export type Accounts = ReturnType<typeof createAccounts>
