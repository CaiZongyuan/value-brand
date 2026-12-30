import { z } from 'zod'
import type { User } from '../contracts/index.ts'
import { levels, membershipAdminPath, membershipPath, type Member, type Membership,
  type MembershipAdmin, type MembershipPolicy, type Upgrade } from '../contracts/membership.ts'
import { UserError, type App, type Base } from '../contracts/server.ts'
import type { Accounts } from '../model-gateway/accounts.ts'
import { publicModel } from '../model-gateway/catalog.ts'
import { initMembership, member, membershipPolicy } from './store.ts'

const limit = z.int().nonnegative().max(1_000_000_000_000)
const operation = { operationId: z.uuid(), version: z.int().nonnegative() }
const plan = z.strictObject({
  level: z.enum(levels), allowedModels: z.array(z.string().min(1)).min(1),
  dailyTokens: limit.nullable(), dailyBudgetMicros: limit.nullable(), priceMicros: limit.nullable(),
})
const updatePolicy = z.strictObject({ ...operation, enabled: z.boolean(), plans: z.array(plan).length(levels.length) })
const updateMember = z.strictObject({
  ...operation, action: z.enum(['set', 'extend', 'approve', 'decline']), level: z.enum(levels),
  days: z.int().min(0).max(3650), requestId: z.uuid().optional(),
})
const upgrade = z.strictObject({ ...operation, policyVersion: z.int().nonnegative(), level: z.enum(['vip', 'pro']) })
const withdraw = z.strictObject({ ...operation, requestId: z.uuid() })

type ModelAccess = Pick<Accounts, 'catalog' | 'admin' | 'dailyTotals' | 'offeredPlans' | 'planModelIds'>

function changed(): never {
  throw new UserError('会员资料或方案已更新，请刷新后再试。', 409)
}

function validPolicy(input: z.infer<typeof updatePolicy>, models: MembershipAdmin['models'], gateway: boolean): MembershipPolicy {
  const available = new Map(models.map(model => [model.id, model]))
  const plans = levels.map(level => {
    const item = input.plans.find(row => row.level === level)
    if (!item || (item.dailyBudgetMicros === null) === (item.dailyTokens === null)) {
      throw new UserError('请为每个等级选择一种每日额度。')
    }
    if (level === 'free' && item.priceMicros !== 0) throw new UserError('免费等级的价格必须为零。')
    if (new Set(item.allowedModels).size !== item.allowedModels.length || item.allowedModels.some(id => !available.has(id))) {
      throw new UserError('请选择当前目录中的可用模型。')
    }
    if (gateway && item.allowedModels.some(id => !available.get(id)?.priced)) {
      throw new UserError('请先为所选模型同步 New API 价格。')
    }
    if (item.dailyBudgetMicros !== null && item.allowedModels.some(id => !available.get(id)?.priced)) {
      throw new UserError('请先为模型配置价格，或改为按 Token 设置每日额度。')
    }
    return item
  })
  return { version: input.version + 1, enabled: input.enabled, plans }
}

export function mountMembership(app: App, { db, notify, users }: Base, accounts: ModelAccess) {
  initMembership(db)
  const saved = db.prepare('SELECT actor, request FROM membership_operations WHERE id=?')
  const record = db.prepare('INSERT INTO membership_operations(id,actor,request,result) VALUES(?,?,?,?)')
  const saveLevel = db.prepare(`INSERT INTO membership_users(userId,level,expiresAt,version,enrolled,pending)
    VALUES(?,?,?,?,1,NULL) ON CONFLICT(userId) DO UPDATE SET level=excluded.level, expiresAt=excluded.expiresAt,
    version=excluded.version, enrolled=1, pending=NULL`)
  const savePending = db.prepare(`INSERT INTO membership_users(userId,version,enrolled,pending)
    VALUES(?,?,0,?) ON CONFLICT(userId) DO UPDATE SET version=excluded.version,pending=excluded.pending`)

  function policy() {
    return membershipPolicy(db, accounts.planModelIds())
  }
  function catalog() {
    return accounts.catalog().models.map(model => ({ ...publicModel(model), priced: !!model.cost }))
  }
  function adminReport(): MembershipAdmin {
    const current = policy()
    const now = Date.now()
    const members = users().filter(user => user.role === 'user').map(user => member(db, user, current, now))
    return { policy: current, models: catalog(), members, mode: accounts.catalog().mode }
  }
  function personalReport(user: User): Membership {
    const current = policy()
    const now = Date.now()
    const plans = accounts.offeredPlans(user.id, current.plans)
    const offered = new Set(plans.flatMap(row => row.allowedModels))
    const models = accounts.catalog().models.filter(model => offered.has(model.id)).map(({ id, label }) => ({ id, label }))
    return { ...member(db, user, current, now), policyVersion: current.version, plans,
      models, usage: accounts.dailyTotals(user.id, now) }
  }
  function requireMember(id: string) {
    const user = users().find(row => row.id === id && row.role === 'user')
    if (!user) throw new UserError('请选择普通会员。', 403)
    return user
  }
  function checkPlan(user: User, level: string) {
    const target = accounts.offeredPlans(user.id, policy().plans).find(row => row.level === level)
    if (!target?.allowedModels.length || target.dailyTokens === 0 || target.dailyBudgetMicros === 0) {
      throw new UserError('这个等级暂时没有可用模型，请联系管理员。', 409)
    }
  }
  function announce(userId: string) {
    notify(userId, 'agent', 'settings')
    for (const user of users()) if (user.role === 'admin') notify(user.id, 'agent', 'membership')
  }
  function change(actor: User, path: string, input: { operationId: string }, write: () => void) {
    const request = JSON.stringify([path, input])
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior = saved.get(input.operationId)
      if (prior) {
        if (prior.actor !== actor.id || prior.request !== request) changed()
      } else {
        write()
        record.run(input.operationId, actor.id, request, String(Date.now()))
      }
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  function current(user: User, version: number) {
    const value = member(db, user, policy())
    if (value.version !== version) changed()
    return value
  }
  function setRequest(value: Member, pending: Upgrade | null) {
    savePending.run(value.user.id, value.version + 1, pending ? JSON.stringify(pending) : null)
    announce(value.user.id)
  }

  app.get(membershipAdminPath, c => {
    accounts.admin(c.get('user'))
    return c.json(adminReport())
  })
  app.post(membershipAdminPath + '/policy', async c => {
    const input = updatePolicy.safeParse(await c.req.json().catch(() => null)).data
    const actor = c.get('user')
    accounts.admin(actor)
    if (!input) throw new UserError('请检查各等级的额度、价格和可用模型。')
    change(actor, c.req.path, input, () => {
      if (policy().version !== input.version) changed()
      const next = validPolicy(input, catalog(), accounts.catalog().mode === 'new-api')
      db.prepare('INSERT OR REPLACE INTO membership_policy(id,policy) VALUES(1,?)').run(JSON.stringify(next))
      for (const user of users()) notify(user.id, 'agent', 'settings')
    })
    return c.json(adminReport())
  })
  app.post(membershipAdminPath + '/members/:id', async c => {
    const input = updateMember.safeParse(await c.req.json().catch(() => null)).data
    const actor = c.get('user')
    accounts.admin(actor)
    if (!input) throw new UserError('请核对会员等级和有效天数。')
    change(actor, c.req.path, input, () => {
      const user = requireMember(c.req.param('id') ?? '')
      const value = current(user, input.version)
      const { action, level, days, requestId } = input
      if (action === 'approve' || action === 'decline') {
        if (!value.pending || value.pending.id !== requestId) changed()
        if (action === 'decline') return setRequest(value, null)
        if (level !== value.pending.level) changed()
      }
      if (action === 'extend' && (value.level !== level || level === 'free')) changed()
      if (level === 'free' ? days !== 0 : days === 0) throw new UserError('请核对会员有效天数。')
      if (level !== 'free') checkPlan(user, level)
      const renew = action === 'extend' || (action === 'approve' && value.level === level)
      const start = renew && value.expiresAt ? value.expiresAt : Date.now()
      saveLevel.run(user.id, level, level === 'free' ? null : start + days * 86400_000, value.version + 1)
      announce(user.id)
    })
    return c.json(adminReport())
  })
  app.get(membershipPath, c => c.json(personalReport(requireMember(c.get('user').id))))
  app.post(membershipPath + '/request', async c => {
    const input = upgrade.safeParse(await c.req.json().catch(() => null)).data
    const user = requireMember(c.get('user').id)
    if (!input) throw new UserError('请选择要申请的等级。')
    change(user, c.req.path, input, () => {
      const value = current(user, input.version)
      if (policy().version !== input.policyVersion || value.pending || levels.indexOf(input.level) < levels.indexOf(value.level)) changed()
      checkPlan(user, input.level)
      setRequest(value, { id: input.operationId, level: input.level, requestedAt: Date.now() })
    })
    return c.json(personalReport(user))
  })
  app.post(membershipPath + '/cancel', async c => {
    const input = withdraw.safeParse(await c.req.json().catch(() => null)).data
    const user = requireMember(c.get('user').id)
    if (!input) throw new UserError('请确认要撤销的申请。')
    change(user, c.req.path, input, () => {
      const value = current(user, input.version)
      if (value.pending?.id !== input.requestId) changed()
      setRequest(value, null)
    })
    return c.json(personalReport(user))
  })
}
