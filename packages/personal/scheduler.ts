import { randomUUID } from 'node:crypto'
import type { User } from '../contracts/index.ts'
import { UserError, type Run } from '../contracts/server.ts'
import { scheduledCharge } from '../model-gateway/settlement.ts'
import { conflict, newEntry, revision, Store } from './store.ts'
import { instant, localAt, nextAfter, quietUntil } from './time.ts'
import { activeRun, receiptTimeout, type Execution, type Goal, type GoalInput, type Plan, type PlanInput, type Ref, type Source } from './types.ts'

const retries = [5_000, 30_000, 120_000]
const pendingCharge = '费用待核对，请联系管理员核实上游回执。'
const missingResult = '模型调用已计费，结果缺失，无法自动重发。'
const terminal = (plan: Plan) => ['cancelled', 'expired', 'completed'].includes(plan.status)
// Pause, claiming a slot and recording a result advance the row revision without changing the inputs.
const sameInputs = (plan: Plan, run: Execution) => plan.id === run.planId &&
  (plan.inputVersion === undefined ? run.planVersion <= plan.version : run.planVersion === plan.inputVersion)
const running = `json_extract(data,'$.status') IN ('queued','running')`
const pending = `json_extract(data,'$.delivery')='pending'`
const overdue = (plan: Plan) => plan.deadline !== undefined && plan.deadline <= Date.now()

function goalSchedule(input: GoalInput, old?: Goal) {
  const completed = old?.steps.filter(step => step.completedAt !== undefined) ?? []
  if (completed.length + input.steps.length < 2) throw new UserError('请至少列出两个具体步骤')
  if (completed.some(step => input.steps.includes(step.text))) throw new UserError('已完成的步骤会保留，请只填写剩余步骤')
  const remaining = input.steps.map(text => old?.steps.find(step => step.text === text) ?? { text })
  return { ...input, mode: 'goal' as const, steps: [...completed, ...remaining] }
}

function watchResult(answer: string): { matched: boolean; result: string } {
  try {
    const parsed = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
    if (typeof parsed.matched === 'boolean' && typeof parsed.result === 'string' && parsed.result.trim()) {
      return { matched: parsed.matched, result: parsed.result.trim() }
    }
  } catch {}
  throw new UserError('未取得明确的条件判断，请检查巡检内容或稍后重试')
}

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>
  private inFlight = new Map<string, { controller: AbortController; attempt: number }>()

  constructor(private store: Store, private review: () => void) {}

  private validateLinks(owner: string, input: Pick<PlanInput, 'memoryId' | 'skillId'>) {
    if (input.memoryId) this.store.require(owner, 'memory', input.memoryId)
    if (!input.skillId) return
    const skill = this.store.require(owner, 'skill', input.skillId)
    if (!skill.enabled) throw conflict('请启用技能或更换关联技能')
    return skill.version
  }

  prepare(owner: string, input: PlanInput | GoalInput, source: Source, previous?: Ref): Plan {
    const old = previous && this.store.require(owner, 'plan', previous.id, previous.version)
    if (old && (old.mode === 'goal') !== ('steps' in input)) throw conflict('分步目标需单独确认修改')
    if (old?.mode === 'goal') {
      if (terminal(old) || overdue(old)) throw conflict('这项目标已结束')
      if (source.via === 'chat' && old.source.roomId !== source.roomId) throw conflict('请在原私人对话中调整目标')
    }
    if (!this.store.privateRoom(owner, old?.source ?? source)) throw conflict('原私人对话已失效')
    const skillVersion = this.validateLinks(owner, input)
    const deadline = input.end ? instant(input.end, input.zone) : undefined
    const now = Date.now()
    let next = instant(input.start, input.zone)
    if (next < now - 60_000) {
      if (input.repeat === 'once') throw new UserError('请选择将来的执行时间')
      next = nextAfter(input, now)!
    }
    if (old && this.claimed(owner, old.id, next)) {
      const later = nextAfter(input, next)
      if (!later) throw conflict('该时刻已经执行过，请另选时间')
      next = later
    }
    if (deadline && deadline <= Math.max(now, next)) throw new UserError('截止时间应晚于下次执行时间')
    if (old?.status === 'cancelled') throw conflict('已取消的计划无法修改')
    const schedule = 'steps' in input ? goalSchedule(input, old?.mode === 'goal' ? old : undefined) : input
    const entry = old ? { id: old.id, version: old.version + 1, source: old.source, updated: now } : newEntry(source)
    return {
      ...schedule, ...entry, inputVersion: entry.version,
      status: old?.status === 'paused' ? 'paused' : 'active', next, deadline, skillVersion,
    }
  }

  save(owner: string, input: PlanInput | GoalInput, source: Source, previous?: Ref) {
    const plan = this.prepare(owner, input, source, previous)
    if (plan.version > 1) this.stop(owner, plan, '计划已修改', true)
    this.store.put(owner, 'plan', plan)
    return plan
  }

  goalStep(owner: string, plan: Plan, op: 'complete' | 'block' | 'unblock', reason?: string) {
    if (plan.mode !== 'goal' || terminal(plan) || !this.authorized(owner, plan)) throw conflict('目标已结束或授权已变更')
    const updated = revision(plan)
    const current = plan.steps.find(step => step.completedAt === undefined)
    if (!current) throw conflict('这项目标已结束')
    if (current.blocker && op !== 'unblock') throw conflict('请先解除这一步的阻塞')
    if (!current.blocker && op === 'unblock') throw conflict('当前步骤未阻塞')
    const change = op === 'complete' ? { completedAt: updated.updated } : { blocker: reason }
    updated.steps = plan.steps.map(step => step === current ? { ...step, ...change } : step)
    if (op === 'complete' && current === plan.steps.at(-1)) {
      updated.status = 'completed'
      updated.next = null
      updated.reason = undefined
    }
    updated.inputVersion = updated.version
    this.stop(owner, plan, '目标进度已更新', true)
    this.store.put(owner, 'plan', updated)
    return updated
  }

  private unfinished(owner: string, plan: Plan) {
    return this.store.scan('run', `owner=? AND json_extract(data,'$.planId')=? AND (${running} OR ${pending})`, owner, plan.id)
      .map(row => row.item)
  }

  private claimed(owner: string, id: string, scheduled: number) {
    return this.store.scan('run', `owner=? AND json_extract(data,'$.planId')=? AND json_extract(data,'$.scheduled')=?
      AND json_extract(data,'$.manual')=0`, owner, id, scheduled).length > 0
  }

  private stop(owner: string, plan: Plan, error: string, cancelDelivery: boolean, expired = false) {
    for (const run of this.unfinished(owner, plan)) {
      if (activeRun(run)) {
        this.store.put(owner, 'run', { ...run, status: expired ? 'expired' : 'cancelled', error, finished: Date.now() })
        this.inFlight.get(run.id)?.controller.abort()
      } else if (cancelDelivery) {
        this.store.put(owner, 'run', { ...run, delivery: 'cancelled', error })
      }
    }
  }

  recordSources(owner: string, id: string, memoryIds: string[]): Run['personalSources'] {
    return this.store.transaction(() => {
      const execution = this.store.get(owner, 'run', id)
      if (execution?.status !== 'running') return
      const plan = this.store.require(owner, 'plan', execution.planId)
      if (memoryIds.length && !execution.memoryIds) {
        this.store.put(owner, 'run', { ...execution, memoryIds })
      }
      // The scheduler also supplies linked material in the request itself.
      const unique = new Set(memoryIds)
      if (plan.memoryId) unique.add(plan.memoryId)
      return { memoryCount: unique.size, skillCount: plan.skillId ? 1 : 0, goalCount: plan.mode === 'goal' ? 1 : 0 }
    })
  }

  invalidate(owner: string, field: 'skillId' | 'memoryId', id: string, reason: string) {
    for (const plan of this.store.list(owner, 'plan')) {
      if (plan[field] !== id || plan.status === 'cancelled') continue
      this.stop(owner, plan, reason, true)
      const updated = revision(plan)
      updated.inputVersion = updated.version
      if (!terminal(plan)) {
        updated.status = 'paused'
        updated.reason = reason
      }
      this.store.put(owner, 'plan', updated)
    }
    if (field !== 'memoryId') return
    // Background reports also see recalled preferences outside the explicit plan inputs.
    for (const { item: run } of this.store.scan('run', `owner=? AND (${running} OR ${pending} OR json_extract(data,'$.delivery')='failed')
      AND EXISTS (SELECT 1 FROM json_each(data,'$.memoryIds') WHERE value=?)`, owner, id)) {
      if (activeRun(run)) {
        this.store.put(owner, 'run', {
          ...run, status: 'queued', retryAt: Date.now(), memoryIds: undefined, requestId: run.id + ':refresh:' + run.attempts,
        })
        this.inFlight.get(run.id)?.controller.abort()
      } else {
        this.store.put(owner, 'run', { ...run, delivery: 'cancelled', error: '引用的记忆已更改' })
      }
    }
  }

  control(owner: string, plan: Plan, action: 'pause' | 'resume' | 'cancel' | 'delete' | 'run' | 'stop') {
    const updated = revision(plan)
    if (action === 'delete' || action === 'cancel') {
      this.stop(owner, plan, '计划已取消', true)
      if (action === 'delete') {
        for (const { item } of this.store.scan('run', "owner=? AND json_extract(data,'$.planId')=?", owner, plan.id)) {
          this.store.remove(owner, 'run', item.id)
        }
        this.store.remove(owner, 'plan', plan.id)
        return updated
      }
      updated.status = 'cancelled'
      updated.next = null
      updated.reason = undefined
    } else {
      if (terminal(plan) || overdue(plan)) throw conflict('这项计划已结束')
      if (action === 'pause') updated.status = 'paused'
      if (action === 'stop') {
        this.stop(owner, plan, '已停止本次执行', false)
        if (plan.next === null) {
          updated.status = 'paused'
          updated.reason = '本次执行已停止，请改期或立即执行'
        }
      }
      if (action === 'resume' || action === 'run') {
        if (!this.store.privateRoom(owner, plan.source)) throw conflict('原私人对话已失效')
        updated.skillVersion = this.validateLinks(owner, plan)
        updated.reason = undefined
        if (action === 'resume') {
          updated.status = 'active'
          if (updated.next === null && !this.unfinished(owner, plan).some(activeRun)) {
            if (plan.repeat === 'once') this.enqueue(owner, updated, Date.now(), true)
            else updated.next = nextAfter(plan, Date.now())
          }
        } else {
          if (this.unfinished(owner, plan).some(activeRun)) throw conflict('任务正在执行中')
          this.enqueue(owner, updated, Date.now(), true)
        }
      }
    }
    this.store.put(owner, 'plan', updated)
    return updated
  }

  private enqueue(owner: string, plan: Plan, scheduled: number, manual: boolean, expired = false) {
    const run: Execution = {
      id: 'plan:' + randomUUID(), planId: plan.id, planVersion: plan.inputVersion ?? plan.version, scheduled, manual,
      status: 'queued', attempts: 0, sends: 0, retryAt: Date.now(), role: expired ? undefined : this.store.account(owner).role,
    }
    if (expired) {
      run.status = 'expired'
      run.finished = Date.now()
      run.error = '已过截止时间'
    }
    this.store.put(owner, 'run', run)
  }

  private schedule(owner: string, plan: Plan) {
    if (overdue(plan)) {
      this.stop(owner, plan, '已过截止时间', true, true)
      if (plan.status === 'active' && plan.next !== null && !this.claimed(owner, plan.id, plan.next)) {
        this.enqueue(owner, plan, plan.next, false, true)
      }
      this.store.put(owner, 'plan', { ...revision(plan), status: 'expired', next: null, reason: '已过截止时间' })
      return
    }
    if (plan.next === null || plan.status !== 'active' || this.unfinished(owner, plan).some(activeRun)) return
    if (!this.authorized(owner, plan)) return this.block(owner, plan)
    const next = nextAfter(plan, Date.now())
    const updated = { ...revision(plan), next: next && plan.deadline && next >= plan.deadline ? null : next }
    if (!this.claimed(owner, plan.id, plan.next)) this.enqueue(owner, plan, plan.next, false)
    this.store.put(owner, 'plan', updated)
  }

  private authorized(owner: string, plan: Plan, run?: Execution) {
    if (plan.status === 'cancelled' || plan.status === 'expired' || overdue(plan)) return false
    if (run && !sameInputs(plan, run)) return false
    try {
      const user = this.store.account(owner)
      return (!run?.role || run.role === user.role) && this.store.privateRoom(owner, plan.source)
        && this.validateLinks(owner, plan) === plan.skillVersion
    } catch {
      return false
    }
  }

  private request(user: User, plan: Plan, execution: Execution): Run {
    const { assistant } = this.store.settings(user).profile
    const skill = plan.skillId && this.store.require(user.id, 'skill', plan.skillId)
    const memory = plan.memoryId && this.store.require(user.id, 'memory', plan.memoryId)
    const text = [
      '执行已授权的个人任务。只读取资料并回复结果，禁止发起其他计划、对外写入或转交。',
      plan.text,
      skill && '指定做法：' + skill.instructions,
      memory && '指定偏好：' + memory.text,
      plan.mode === 'goal' && '按以下本人记录跟进目标，简述已完成事项、当前阻塞和下一步建议。只提供建议，计划变更须由本人确认。' + JSON.stringify({
        steps: plan.steps, next: plan.next && localAt(plan.next, plan.zone), zone: plan.zone, end: plan.end,
      }),
      plan.condition && '需要核实的条件：' + plan.condition,
      plan.mode === 'watch' && '请只返回 JSON 对象 {"matched":true或false,"result":"有依据的检查结果与来源"}。资料不足或查询失败请将 matched 设为 null。',
    ].filter(Boolean).join('\n')
    return {
      id: execution.requestId ?? execution.id, requester: user, conversationId: plan.source.roomId, scope: 'private',
      agent: { kind: 'agent', id: 'agent:' + user.id, ownerId: user.id, name: assistant },
      history: [], audienceVersion: execution.planVersion,
      source: {
        id: execution.id, conversationId: plan.source.roomId, createdAt: execution.scheduled, text,
        sender: { kind: 'human', id: user.id, name: user.name }, status: 'sent', mentions: [], seq: 0, version: 1,
      },
    }
  }

  valid(run: Run) {
    const active = this.inFlight.get(run.source.id)
    if (!active || active.controller.signal.aborted) return false
    const owner = run.requester.id
    const execution = this.store.get(owner, 'run', run.source.id)
    if (!execution || execution.status !== 'running' || execution.attempts !== active.attempt) return false
    if (run.id !== (execution.requestId ?? execution.id)) return false
    const plan = this.store.get(owner, 'plan', execution.planId)
    if (!plan || terminal(plan) || !this.authorized(owner, plan, execution) || plan.mode === 'reminder') return false
    const user = this.store.account(owner)
    return user.role === run.requester.role && run.scope === 'private' && run.conversationId === plan.source.roomId
      && run.agent.id === 'agent:' + owner && run.agent.kind === 'agent' && run.agent.ownerId === owner
      && run.source.sender.kind === 'human' && run.source.sender.id === owner && run.source.id === execution.id
      && run.source.conversationId === plan.source.roomId && run.source.text === this.request(user, plan, execution).source.text
      && run.audienceVersion === execution.planVersion
  }

  private claim(owner: string, id: string) {
    const execution = this.store.get(owner, 'run', id)
    if (!execution || execution.status !== 'queued' || execution.retryAt > Date.now() || this.inFlight.has(id)) return
    const plan = this.store.get(owner, 'plan', execution.planId)
    if (!plan || terminal(plan) || !sameInputs(plan, execution)) {
      this.store.put(owner, 'run', { ...execution, status: 'cancelled', error: '计划已结束或修改', finished: Date.now() })
      return
    }
    if (!this.authorized(owner, plan, execution)) return this.block(owner, plan)
    const charge = scheduledCharge(this.store.services.db, owner, execution.id)
    if (charge === 'pending') {
      if (execution.error !== pendingCharge) this.store.put(owner, 'run', { ...execution, error: pendingCharge })
      return
    }
    if (charge === 'charged') {
      this.store.put(owner, 'run', { ...execution, status: 'failed', error: missingResult, finished: Date.now() })
      this.store.put(owner, 'plan', { ...revision(plan), status: 'failed', reason: missingResult })
      return
    }
    const user = this.store.account(owner)
    const attempt: Execution = {
      ...execution, role: user.role, status: 'running', started: Date.now(), attempts: execution.attempts + 1, error: undefined,
    }
    this.store.put(owner, 'run', attempt)
    return { plan, user, attempt }
  }

  private async execute(owner: string, id: string) {
    const claim = this.store.transaction(() => this.claim(owner, id))
    if (!claim) return
    const { user, plan, attempt } = claim
    const controller = new AbortController()
    this.inFlight.set(attempt.id, { controller, attempt: attempt.attempts })
    const timeout = setTimeout(() => controller.abort(), 180_000)
    try {
      let result = plan.text
      let matched: boolean | undefined
      if (plan.mode !== 'reminder') {
        const request = this.request(user, plan, attempt)
        const answer = await Promise.race([
          this.store.services.respond(request, () => {}, controller.signal),
          new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error()), { once: true })),
        ])
        if (!answer.trim()) throw new UserError('助手未返回结果')
        if (plan.mode === 'watch') ({ matched, result } = watchResult(answer))
        else result = answer.trim()
      }
      this.finish(owner, attempt, { result, matched })
    } catch (error) {
      this.finish(owner, attempt, { error: error instanceof UserError ? error.message : '执行失败，请检查模型或资料是否可用' })
    } finally {
      clearTimeout(timeout)
      if (this.inFlight.get(attempt.id)?.controller === controller) this.inFlight.delete(attempt.id)
    }
  }

  private block(owner: string, plan: Plan) {
    this.store.transaction(() => {
      const reason = '授权、记忆或技能已变更，请重新检查任务'
      this.stop(owner, plan, reason, true)
      this.store.put(owner, 'plan', { ...revision(plan), status: 'paused', reason })
    })
  }

  private finish(owner: string, attempt: Execution, outcome: Pick<Execution, 'error' | 'matched' | 'result'>) {
    if (!this.timer || !this.inFlight.has(attempt.id)) return
    this.store.transaction(() => {
      const current = this.store.get(owner, 'run', attempt.id)
      if (current?.status !== 'running' || current.attempts !== attempt.attempts) return
      const plan = this.store.get(owner, 'plan', attempt.planId)
      if (!plan || terminal(plan) || !sameInputs(plan, attempt)) {
        this.store.put(owner, 'run', { ...current, status: 'cancelled', error: '计划已结束或修改', finished: Date.now() })
        return
      }
      if (overdue(plan)) return this.schedule(owner, plan)
      if (!this.authorized(owner, plan, current)) return this.block(owner, plan)
      const now = Date.now()
      const run: Execution = { ...current, ...outcome, finished: now, retryAt: now, status: 'succeeded' }
      const updated = revision(plan)
      if (outcome.error) {
        const charge = scheduledCharge(this.store.services.db, owner, attempt.id)
        if (charge === 'pending') {
          this.store.put(owner, 'run', { ...current, status: 'queued', retryAt: now + retries[0], error: pendingCharge })
          return
        }
        if (charge === 'charged') run.error = missingResult
        const delay = !charge && retries[attempt.attempts - 1]
        if (delay) {
          // Pi replays a settled submission. A failed attempt needs a fresh ID, crash recovery reuses it.
          run.requestId = run.id + ':retry:' + run.attempts
          run.memoryIds = undefined
          run.status = 'queued'
          run.retryAt += delay
          run.finished = undefined
        } else {
          run.status = 'failed'
          updated.status = 'failed'
          updated.reason = run.error
        }
      } else {
        if (outcome.matched !== false) run.delivery = 'pending'
        updated.matched = outcome.matched
        updated.reason = undefined
        if (outcome.matched || (plan.repeat === 'once' && (!attempt.manual || plan.next === null))) {
          updated.status = 'completed'
          updated.next = null
        }
      }
      this.store.put(owner, 'run', run)
      this.store.put(owner, 'plan', updated)
    })
  }

  retryDelivery(owner: string, id: string) {
    const run = this.store.get(owner, 'run', id)
    if (!run || run.delivery !== 'failed') throw conflict('没有可重试的投递')
    const plan = this.store.require(owner, 'plan', run.planId)
    if (!this.authorized(owner, plan, run)) throw conflict('请检查计划是否有效')
    this.store.put(owner, 'run', { ...run, delivery: 'pending', error: undefined, sends: 0, retryAt: Date.now() })
    return plan
  }

  private deliver(owner: string, id: string) {
    const run = this.store.get(owner, 'run', id)
    if (!run || run.status !== 'succeeded' || run.delivery !== 'pending' || run.retryAt > Date.now()) return
    const plan = this.store.require(owner, 'plan', run.planId)
    const save = (changes: Partial<Execution>) => this.store.put(owner, 'run', { ...run, ...changes })
    if (!this.authorized(owner, plan, run)) return save({ delivery: 'cancelled', error: '已过期或授权已变更' })
    const { profile, notifications } = this.store.settings(this.store.account(owner))
    const now = Date.now()
    if (plan.mode !== 'reminder' && !run.manual) {
      if (!notifications.proactive) return save({ delivery: 'muted' })
      const retryAt = quietUntil(notifications, now)
      if (retryAt > now) return save({ retryAt })
    }
    const sends = run.sends + 1
    try {
      const message = this.store.services.chat.post(plan.source.roomId, {
        id: 'agent:' + owner, ownerId: owner, kind: 'agent', name: profile.assistant,
      }, run.result!, run.id)
      save({ sends, delivery: 'delivered', messageId: message.id, deliveredAt: now, error: undefined })
    } catch {
      const delay = retries[sends - 1]
      save({ sends, delivery: delay ? 'pending' : 'failed', retryAt: now + (delay ?? 0), error: '结果已保存，消息投递失败' })
    }
  }

  private tick() {
    this.review()
    const now = Date.now()
    this.store.transaction(() => {
      for (const { owner, item } of this.store.scan('plan', `
        (json_extract(data,'$.status')='active' AND json_extract(data,'$.next')<=?) OR
        (json_extract(data,'$.status') IN ('paused','active','failed') AND json_extract(data,'$.deadline')<=?)`, now, now)) {
        this.schedule(owner, item)
      }
      for (const { owner, item } of this.store.scan('card', `json_extract(data,'$.state') IN ('waiting','pending')
        AND json_extract(data,'$.expires')<=?`, now)) {
        const expired = { ...revision(item), state: 'expired' as const }
        if (expired.kind === 'memory') expired.text = ''
        this.store.put(owner, 'card', expired)
      }
      for (const { owner, item } of this.store.scan('card', `json_extract(data,'$.state')='writing'
        AND (json_extract(data,'$.updated')<=? OR json_extract(data,'$.expires')<=?)`, now - receiptTimeout, now)) {
        this.store.put(owner, 'card', { ...revision(item), state: 'unknown', claimVersion: item.version })
      }
    })
    for (const { owner, item } of this.store.scan('run', `json_extract(data,'$.status')='queued' AND json_extract(data,'$.retryAt')<=?`, now)) {
      if (this.inFlight.size >= 4) break
      void this.execute(owner, item.id)
    }
    for (const { owner, item } of this.store.scan('run', `${pending} AND json_extract(data,'$.retryAt')<=?`, now)) {
      this.store.transaction(() => this.deliver(owner, item.id))
    }
  }

  start() {
    if (this.timer) return
    this.store.transaction(() => {
      for (const { owner, item } of this.store.scan('run', "json_extract(data,'$.status')='running'")) {
        this.store.put(owner, 'run', { ...item, status: 'queued', retryAt: Date.now() })
      }
    })
    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
    this.tick()
  }

  close() {
    clearInterval(this.timer)
    this.timer = undefined
    for (const { controller } of this.inFlight.values()) controller.abort()
    this.inFlight.clear()
  }
}
