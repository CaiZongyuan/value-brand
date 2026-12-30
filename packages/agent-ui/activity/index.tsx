import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import type { Api, Message } from '../../contracts'
import type { ActivityPreferences, RunInsights, ToolInsight } from '../../contracts/agent'
import { Button } from '../../ui/controls'
import { ArrowUpRight, ChevronRight, Sparkles, Workflow } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count, duration, estimate, windowPercent } from '../format'
import { isQueued, streamingStatus } from '../tools'
import { Process, readRound, ToolCalls, toolName } from './details'
import './activity.css'

type Props = {
  message: Message
  run?: RunInsights
  preferences: ActivityPreferences
  openContext?: () => void
  api?: Api
}

function Fold({ label, expanded, live, icon, title, placeholder, detail, preview, excerpt, children }: {
  label: string
  expanded: boolean
  live: boolean
  icon: ReactNode
  title: string
  placeholder?: string
  detail?: ReactNode
  preview?: string
  excerpt?: string
  children: ReactNode
}) {
  const description = useId()
  const [choice, setChoice] = useState<boolean>()
  const open = choice ?? expanded
  const panel = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const node = panel.current
    if (open && preview && follow.current && node) node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight)
  }, [open, preview])
  if (placeholder) return <span>{placeholder}</span>
  return (
    <Collapsible className="vb-activity-fold" open={open} onOpenChange={next => { follow.current = true; setChoice(next) }}>
      <CollapsibleTrigger aria-label={label} aria-describedby={description} data-live={live || undefined}>
        {live ? <span className="vb-activity-dots" aria-hidden="true"><span /></span> : icon}
        <span className="vb-activity-heading" id={description}>
          <span aria-live="polite"><span key={title} className="vb-activity-phase">{title}</span></span>
          {detail}
          {!open && choice == null && excerpt && <bdi className="vb-activity-excerpt">{excerpt}</bdi>}
          {!open && choice == null && preview && (
            <span className="vb-activity-preview"><bdi>{preview.slice(-240)}</bdi></span>
          )}
        </span>
        <ChevronRight className="vb-activity-chevron" size={14} aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="vb-activity-panel" ref={panel} onScroll={event => {
        const node = event.currentTarget
        follow.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 18
      }}>{children}</CollapsiblePanel>
    </Collapsible>
  )
}

// Chat receives step changes and run metrics separately. Match repeated names by occurrence.
function toolSteps(message: Message, run?: RunInsights): ToolInsight[] {
  const steps = run?.tools ?? []
  const updates = message.toolSteps ?? []
  if (!steps.length) return updates
  if (run?.status !== 'running' || !updates.length) return steps
  const pending = new Map<string, number[]>()
  const merged = steps.slice()
  for (const [index, step] of steps.entries()) {
    const indices = pending.get(step.name) ?? []
    indices.push(index)
    pending.set(step.name, indices)
  }
  for (const step of updates) {
    const index = pending.get(step.name)?.shift()
    if (index == null) merged.push(step)
    else if (merged[index].status === 'running' && step.status !== 'running') {
      merged[index] = { ...merged[index], status: step.status, durationMs: undefined }
    }
  }
  return merged
}

function stage(message: Message, run: RunInsights | undefined, tools: ToolInsight[]) {
  if (message.status === 'stopped' || run?.status === 'stopped') return 'stopped'
  if (message.status === 'failed' || run?.status === 'failed') return 'failed'
  if (message.status === 'sent' || run?.status === 'succeeded') return 'done'
  if (isQueued(message)) return 'queued'
  if (tools.some(step => step.status === 'running')) return 'usingTools'
  if (run?.rounds?.some(round => round.status === 'running' && round.thinkingActive)) return 'thinking'
  if (message.text) return 'writing'
  if (tools.length) return 'processing'
  return 'waiting'
}

function ContextLink({ run, label, open }: { run?: RunInsights; label: string; open: () => void }) {
  const used = run && estimate(run.context)
  const value = run && used != null && (windowPercent(used, run.contextWindow) ?? count(used) + t(' Token', ' tokens'))
  const text = t('上下文', 'Context') + (value ? t(' 约 ', ' ≈ ') + value : '')
  return (
    <Button className="vb-activity-context" variant="plain" aria-label={text + label} aria-haspopup="dialog" onClick={() => open()}>
      {text}<ArrowUpRight size={14} aria-hidden="true" />
    </Button>
  )
}

export default function Activity({ message, run, preferences, openContext, api }: Props) {
  if (message.sender.kind !== 'agent') return null
  if (!message.runId && !message.toolSteps?.length && message.status === 'sent') return null
  if (run && run.runId !== message.runId) {
    run = undefined
    openContext = undefined
  }
  const { thinking, tools, context, motion } = preferences
  const steps = tools === 'hidden' ? [] : toolSteps(message, run)
  const inspect = context && message.runId && !isQueued(message) && openContext
  if (thinking === 'hidden' && !steps.length && !inspect) return null

  const phase = stage(message, run, steps)
  const live = phase !== 'done' && phase !== 'failed' && phase !== 'stopped'
  const rounds = thinking === 'hidden' ? [] : (run?.rounds ?? []).map(readRound).sort((a, b) => a.round.index - b.round.index)
  const last = rounds.at(-1)
  const preview = live && last?.round.status === 'running' ? last.text ?? last.summary : undefined
  const hasText = rounds.some(item => item.text)
  const summary = !live && !hasText ? rounds.findLast(item => item.summary)?.summary : undefined
  const thinkingTime = rounds.reduce((ms, { round }) => ms + (round.thinkingMs ?? 0), 0)
  const title = {
    queued: streamingStatus(message),
    waiting: t('正在处理', 'Working'),
    thinking: t('正在思考', 'Thinking'),
    usingTools: t('正在使用工具', 'Using tools'),
    processing: t('正在整理结果', 'Processing results'),
    writing: t('正在回复', 'Writing'),
    stopped: t('已停止', 'Stopped'),
    failed: t('回复失败', 'Reply failed'),
    done: hasText ? t('思考内容', 'Thinking content') : summary ? t('思考摘要', 'Thinking summary')
      : thinkingTime ? t('思考用时', 'Reasoning time') : t('处理过程', 'Process'),
  }[phase]
  const active = live && steps.find(step => step.status === 'running')
  const failed = steps.filter(step => step.status === 'failed').length
  const names = Array.from(new Set(steps.map(step => toolName(step.name))))
  const counts = steps.flatMap(step => step.status === 'done' && step.resultCount != null ? [step.resultCount] : [])
  const resultCount = counts.reduce((sum, value) => sum + value, 0)
  const suffix = t(' · 消息 ', ' · Message ') + count(message.seq)
  const empty = phase === 'done' ? t('暂无过程记录', 'No activity recorded') : title
  return (
    <div className="vb-activity" key={message.id + ':' + message.runId} data-motion={motion || undefined}
      data-phase={phase} data-kubai-still="">
      {thinking !== 'hidden' && (
        <Fold key={'thinking:' + thinking} expanded={thinking === 'open'} live={live && !active}
          placeholder={!run && !steps.length && !live ? empty : undefined}
          label={t('思考内容与处理过程', 'Thinking content and process') + suffix}
          icon={<Sparkles size={16} aria-hidden="true" />} title={title} preview={preview} excerpt={summary}
          detail={<>
            {rounds.length > 1 && <span>{count(rounds.length) + t(' 轮', ' rounds')}</span>}
            {thinkingTime > 0 && <span>{duration(thinkingTime)}</span>}
          </>}>
          <Process run={run} rounds={rounds} suffix={suffix} tools={steps} live={live} stopped={phase === 'stopped'} />
        </Fold>
      )}
      {!!steps.length && (
        <Fold key={'tools:' + tools} expanded={tools === 'open'} live={!!active}
          label={t('工具调用', 'Tool calls') + suffix} icon={<Workflow size={16} aria-hidden="true" />}
          title={t('工具调用 ' + count(steps.length) + ' 次', count(steps.length) + (steps.length === 1 ? ' tool call' : ' tool calls'))}
          excerpt={active ? undefined : names.join(t('、', ', '))}
          detail={<>
            {active && <span key={active.name} className="vb-activity-phase" aria-live="polite">{toolName(active.name)}</span>}
            {!!counts.length && <span>{t(count(resultCount) + ' 条结果', count(resultCount) + (resultCount === 1 ? ' result' : ' results'))}</span>}
            {!!failed && <span data-result="failed">{count(failed) + t(' 次失败', ' failed')}</span>}
          </>}>
          <ToolCalls tools={steps} live={live} stopped={phase === 'stopped'} run={run} api={api} suffix={suffix} />
        </Fold>
      )}
      {inspect && <ContextLink run={run} label={suffix} open={inspect} />}
    </div>
  )
}
