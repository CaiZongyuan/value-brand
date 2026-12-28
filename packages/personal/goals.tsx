import { useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Check } from 'lucide-react'
import { Line, refOf, stamp, type Send } from './forms.tsx'
import { localAt } from './time.ts'
import { frequencies, type Goal, type GoalStep, type PendingCard } from './types.ts'

export function GoalPreview({ card }: { card: Extract<PendingCard, { kind: 'goal' }> }) {
  const { goal, currentGoal: current } = card
  const done = current?.steps.filter(step => step.completedAt !== undefined) ?? []
  const remaining = current?.steps.filter(step => step.completedAt === undefined) ?? []
  const priorStart = current?.next ? localAt(current.next, current.zone) : current?.start
  const rescheduled = current && (current.repeat !== goal.repeat || current.zone !== goal.zone || priorStart !== goal.start || current.end !== goal.end)
  return <>
    <strong>{goal.text}</strong>
    {current && <>
      {current.text !== goal.text && <p>原目标 · {current.text}</p>}
      {done.length > 0 && <p>保留已完成的步骤 · {done.map(step => step.text).join('、')}</p>}
      <p>当前剩余步骤 · {remaining.map(step => step.text + (step.blocker ? '（阻塞：' + step.blocker + '）' : '')).join(' → ')}</p>
      {rescheduled && <p>原跟进安排 · {frequencies[current.repeat]} · {priorStart?.replace('T', ' ')} 起 · {current.zone}
        {current.end && ' · 截止 ' + current.end.replace('T', ' ')}</p>}
      <strong>调整后</strong>
    </>}
    <ol className="personal-steps">
      {goal.steps.map(text => {
        const blocker = remaining.find(step => step.text === text)?.blocker
        return <li key={text}>{text}{blocker && <p className="personal-label">阻塞 · {blocker}</p>}</li>
      })}
    </ol>
    <p>{frequencies[goal.repeat]}跟进 · {goal.start.replace('T', ' ')} 起 · {goal.zone}</p>
    <p>跟进至{goal.end ? goal.end.replace('T', ' ') + ' 或完成全部步骤' : '完成全部步骤'}，结果送到{card.source.messageId || current?.source.messageId ? '原私人话题' : '助手主对话'}。</p>
    {card.skillName && <p>使用技能 · {card.skillName}</p>}
    {card.memoryText && <p>依赖记忆 · {card.memoryText}</p>}
    {current?.skillId && !goal.skillId && <p>解除原技能关联</p>}
    {current?.memoryId && !goal.memoryId && <p>解除原记忆关联</p>}
    {current && <p>确认后替换剩余计划，停止本次跟进。{current.status === 'paused' && '目标将保持暂停。'}</p>}
  </>
}

function StepActions({ goal, step, send }: { goal: Goal; step: GoalStep; send: Send }) {
  const [editing, setEditing] = useState(false)
  const update = (op: 'complete' | 'block' | 'unblock', reason?: string) =>
    send({ action: 'goalStep', target: refOf(goal), op, reason }, '目标进度已更新')
  if (step.blocker) return <Button data-agent-confirm={'解除「' + step.text + '」的阻塞'} onClick={() => update('unblock')}>解除阻塞</Button>
  if (editing) return <form className="personal-form" onSubmit={async event => {
    event.preventDefault()
    const reason = new FormData(event.currentTarget).get('reason')
    if (await update('block', String(reason))) setEditing(false)
  }}>
    <Line label="阻塞原因" name="reason" length={300} placeholder="例如，等同行人确认假期" />
    <div className="personal-row">
      <Button type="submit" data-agent-confirm={'标记「' + step.text + '」受阻'}>确认阻塞</Button>
      <Button onClick={() => setEditing(false)}>取消</Button>
    </div>
  </form>
  return <div className="personal-row">
    <Button className="personal-primary" data-agent-confirm={'完成「' + step.text + '」'} onClick={() => update('complete')}>
      <Check size={16} />完成这一步
    </Button>
    <Button onClick={() => setEditing(true)}>标记阻塞</Button>
  </div>
}

export function GoalSteps({ goal, ended, send }: { goal: Goal; ended: boolean; send: Send }) {
  const current = goal.steps.find(step => step.completedAt === undefined)
  const count = goal.steps.filter(step => step.completedAt !== undefined).length
  return <div className="personal-progress">
    <p aria-live="polite">已完成 {count} / {goal.steps.length} 步</p>
    <ol className="personal-steps">
      {goal.steps.map(step => {
        const active = !ended && step === current
        return <li key={step.text} aria-current={active ? 'step' : undefined}>
          {step.text}
          {step.completedAt !== undefined && <p>已完成 · {stamp(step.completedAt, goal.zone)}</p>}
          {step.blocker && <p className="personal-label">阻塞 · {step.blocker}</p>}
          {active && <StepActions goal={goal} step={step} send={send} />}
        </li>
      })}
    </ol>
  </div>
}
