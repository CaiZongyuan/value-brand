import { instant, localAt } from '../time.ts'
import { activeRun, openCard, type Dashboard, type Execution, type PendingCard, type Plan } from '../types.ts'

export type FollowUp = {
  item: PendingCard | Plan
  at: number
  run?: Execution
}

export function needsDecision(card: PendingCard, now: number) {
  return openCard(card) && (card.expires > now || card.state === 'unknown' || card.state === 'writing')
}

function currentInput(plan: Plan, run: Execution) {
  return plan.inputVersion === undefined ? run.planVersion <= plan.version : run.planVersion === plan.inputVersion
}

export function deliveryIssue(plan: Plan, run: Execution, now: number) {
  return run.delivery === 'failed' && run.status === 'succeeded' && currentInput(plan, run)
    && plan.status !== 'cancelled' && plan.status !== 'expired' && (plan.deadline === undefined || plan.deadline > now)
}

export function followUps(data: Pick<Dashboard, 'notifications' | 'cards' | 'plans' | 'runs'>, now: number) {
  const { zone } = data.notifications
  const today = localAt(now, zone).slice(0, 10)
  // Advance the calendar date before resolving midnight in the notification time zone.
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10)
  let nextChange = instant(tomorrow + 'T00:00', zone)
  const decisions: FollowUp[] = []
  const issues: FollowUp[] = []
  const deadlines: FollowUp[] = []
  const agenda: FollowUp[] = []
  const reviewing = new Set<string>()
  for (const card of data.cards) {
    if (!needsDecision(card, now)) continue
    const expires = card.state === 'pending' || card.state === 'waiting'
    if (expires) nextChange = Math.min(nextChange, card.expires)
    decisions.push({ item: card, at: expires ? card.expires : card.updated })
    if (card.kind === 'goal' && card.previous) reviewing.add(card.previous.id)
  }

  const runsByPlan = new Map<string, Execution[]>()
  for (const run of data.runs) {
    const runs = runsByPlan.get(run.planId)
    if (runs) runs.push(run)
    else runsByPlan.set(run.planId, [run])
  }
  for (const plan of data.plans) {
    if (plan.status === 'cancelled' || plan.status === 'expired') continue
    if (plan.deadline !== undefined) {
      if (plan.deadline <= now) continue
      nextChange = Math.min(nextChange, plan.deadline)
    }
    const runs = runsByPlan.get(plan.id) ?? []
    // A one-off task can finish before its result is delivered. Older failed deliveries still need a retry.
    const delivery = runs.find(run => deliveryIssue(plan, run, now))
    if (delivery) {
      issues.push({ item: plan, at: delivery.finished ?? delivery.scheduled, run: delivery })
      continue
    }
    if (plan.status === 'completed') continue
    const current = runs.find(run => currentInput(plan, run))
    const active = runs.find(run => activeRun(run) && currentInput(plan, run))
    const failed = current?.status === 'failed' && (plan.status === 'failed' || plan.updated <= (current.finished ?? current.scheduled))
    if (!active && (plan.status === 'failed' || failed || (plan.status === 'paused' && plan.reason))) {
      issues.push({ item: plan, at: failed ? current.finished ?? current.scheduled : plan.updated, run: failed ? current : undefined })
      continue
    }
    if (!active && (plan.status !== 'active' || reviewing.has(plan.id))) continue
    if (plan.mode === 'goal' && plan.steps.every(step => step.completedAt !== undefined)) continue
    if (plan.mode === 'goal' && plan.deadline !== undefined && localAt(plan.deadline, zone).slice(0, 10) <= tomorrow) {
      deadlines.push({ item: plan, at: plan.deadline, run: active })
    } else if (active) {
      agenda.push({ item: plan, at: active.scheduled, run: active })
    } else if (plan.next !== null && localAt(plan.next, zone).startsWith(today)) {
      agenda.push({ item: plan, at: plan.next })
    }
  }
  const byTime = (a: FollowUp, b: FollowUp) => a.at - b.at || a.item.id.localeCompare(b.item.id)
  return {
    nextChange, decisions: decisions.sort(byTime), issues: issues.sort((a, b) => byTime(b, a)),
    deadlines: deadlines.sort(byTime), agenda: agenda.sort(byTime),
  }
}
