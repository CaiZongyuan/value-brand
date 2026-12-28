import { useState } from 'react'
import { Button } from '../ui/controls'
import { getLocale, t } from '../ui/i18n'
import { Check } from '../ui/icons'
import { Line, refOf, type Send } from './forms.tsx'
import { destination, feedback, frequencyNames, stamp, wallTime } from './labels.tsx'
import { localAt } from './time.ts'
import type { Goal, GoalStep, PendingCard } from './types.ts'

export function GoalPreview({ card }: { card: Extract<PendingCard, { kind: 'goal' }> }) {
  const { goal, currentGoal: current } = card
  const done = current?.steps.filter(step => step.completedAt !== undefined) ?? []
  const remaining = current?.steps.filter(step => step.completedAt === undefined) ?? []
  const priorStart = current?.next ? localAt(current.next, current.zone) : current?.start
  const rescheduled = current && (current.repeat !== goal.repeat || current.zone !== goal.zone || priorStart !== goal.start || current.end !== goal.end)
  const frequencies = frequencyNames()
  const to = destination(card.source.messageId || current?.source.messageId)
  return <>
    <strong>{goal.text}</strong>
    {current && <>
      {current.text !== goal.text && <p>{t('原目标', 'Original goal')} · {current.text}</p>}
      {done.length > 0 && <p>{t('保留已完成的步骤', 'Completed steps to keep')} · {done.map(step => step.text).join(t('、', ', '))}</p>}
      <p>{t('当前剩余步骤', 'Current remaining steps')} · {remaining.map(step => step.text + (step.blocker
        ? t('（阻塞 · ' + step.blocker + '）', ' (Blocked · ' + step.blocker + ')') : '')).join(' → ')}</p>
      {rescheduled && priorStart && <p>{t('原跟进安排', 'Previous schedule')} · {frequencies[current.repeat]} · {wallTime(priorStart)} · {current.zone}
        {current.end && t(' · 截止 ', ' · Until ') + wallTime(current.end)}</p>}
      <strong>{t('调整后', 'Proposed changes')}</strong>
    </>}
    <ol className="personal-steps">
      {goal.steps.map(text => {
        const blocker = remaining.find(step => step.text === text)?.blocker
        return <li key={text}>{text}{blocker && <p className="personal-label">{t('阻塞', 'Blocked')} · {blocker}</p>}</li>
      })}
    </ol>
    <p>{t('跟进', 'Follow-up')} · {frequencies[goal.repeat]} · {wallTime(goal.start)} · {goal.zone}</p>
    <p>{goal.end ? t('完成全部步骤或到期后结束', 'Ends when all steps are done or at the deadline') + ' · ' + wallTime(goal.end)
      : t('跟进至完成全部步骤', 'Follow up until all steps are complete')}</p>
    <p>{t('结果送到' + to, 'Results go to the ' + to)}</p>
    {card.skillName && <p>{t('使用技能', 'Skill')} · {card.skillName}</p>}
    {card.memoryText && <p>{t('依赖记忆', 'Memory')} · {card.memoryText}</p>}
    {current?.skillId && !goal.skillId && <p>{t('解除原技能关联', 'Unlink the previous skill')}</p>}
    {current?.memoryId && !goal.memoryId && <p>{t('解除原记忆关联', 'Unlink the previous memory')}</p>}
    {current && <p>{t('确认后替换剩余计划，停止本次跟进。', 'Approval replaces the remaining steps and stops the current follow-up.')}
      {current.status === 'paused' && t('目标将保持暂停。', ' The goal will stay paused.')}</p>}
  </>
}

function StepActions({ goal, step, send }: { goal: Goal; step: GoalStep; send: Send }) {
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const update = (op: 'complete' | 'block' | 'unblock', reason?: string) =>
    send({ action: 'goalStep', target: refOf(goal), op, reason }, t('目标进度已更新', 'Goal progress updated'),
      op === 'block' ? { onError: setError } : undefined)
  if (step.blocker) return <Button data-agent-confirm={t('解除「' + step.text + '」的阻塞', 'Unblock “' + step.text + '”')}
    onClick={() => update('unblock')}>{t('解除阻塞', 'Unblock step')}</Button>
  if (editing) return <form className="personal-form" onSubmit={async event => {
    event.preventDefault()
    if (saving) return
    const reason = new FormData(event.currentTarget).get('reason')
    setSaving(true)
    setError('')
    if (await update('block', String(reason))) setEditing(false)
    setSaving(false)
  }}>
    <fieldset disabled={saving}>
      <Line label={t('阻塞原因', 'Reason for blocker')} name="reason" length={300} placeholder={t('例如，等同行人确认假期', 'Waiting for travel dates to be confirmed')} />
    </fieldset>
    {error && <p role="alert">{feedback(error)}</p>}
    <div className="personal-row">
      <Button variant="primary" disabled={saving} type="submit" data-agent-confirm={t('标记「' + step.text + '」受阻', 'Mark “' + step.text + '” as blocked')}>
        {t('确认阻塞', 'Confirm blocker')}
      </Button>
      <Button disabled={saving} onClick={() => { setEditing(false); setError('') }}>{t('取消', 'Cancel')}</Button>
    </div>
  </form>
  return <div className="personal-row">
    <Button variant="primary" data-agent-confirm={t('完成「' + step.text + '」', 'Complete “' + step.text + '”')} onClick={() => update('complete')}>
      <Check size={16} />{t('完成这一步', 'Complete step')}
    </Button>
    <Button onClick={() => setEditing(true)}>{t('标记阻塞', 'Mark as blocked')}</Button>
  </div>
}

export function GoalSteps({ goal, ended, send }: { goal: Goal; ended: boolean; send: Send }) {
  const current = goal.steps.find(step => step.completedAt === undefined)
  const count = goal.steps.filter(step => step.completedAt !== undefined).length
  const progress = count.toLocaleString(getLocale()) + ' / ' + goal.steps.length.toLocaleString(getLocale())
  return <div className="personal-progress">
    <p aria-live="polite">{t('已完成 ' + progress + ' 步', progress + ' steps complete')}</p>
    <ol className="personal-steps">
      {goal.steps.map(step => {
        const active = !ended && step === current
        return <li key={step.text} aria-current={active ? 'step' : undefined}>
          {step.text}
          {step.completedAt !== undefined && <p>{t('已完成', 'Completed')} · {stamp(step.completedAt, goal.zone)}</p>}
          {step.blocker && <p className="personal-label">{t('阻塞', 'Blocked')} · {step.blocker}</p>}
          {active && <StepActions goal={goal} step={step} send={send} />}
        </li>
      })}
    </ol>
  </div>
}
