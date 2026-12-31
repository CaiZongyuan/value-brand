import { useState } from 'react'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import { Toolbar } from '@ui-sdk/react/toolbar'
import type { ConversationRun } from '../../contracts/agent'
import { Button } from '../../ui/controls'
import { Check, ChevronRight, Clock3, Sparkles } from '../../ui/icons'
import { getLocale, t } from '../../ui/i18n'
import { count, duration, estimate, signed, windowPercent } from '../format'
import { runStatus } from '../RunReport'
import { toolLabel } from '../tools'
import { Composition, Growth, useVisibleChoice } from './Requests'

export type Filter = { by: 'model' | 'tool'; name: string }

type Rank = { name: string; calls: number; reported: number; total: number; failures: number }

function rank(runs: ConversationRun[], by: Filter['by']) {
  const groups = new Map<string, Rank>()
  function add(name: string, amount: number | null | undefined, failed: boolean) {
    const group = groups.get(name) ?? { name, calls: 0, reported: 0, total: 0, failures: 0 }
    group.calls++
    if (failed) group.failures++
    if (amount != null) {
      group.reported++
      group.total += amount
    }
    groups.set(name, group)
  }
  for (const run of runs) {
    if (by === 'model') add(run.model, run.totalTokens, run.status === 'failed')
    else for (const tool of run.tools) add(tool.name, tool.durationMs, tool.status === 'failed')
  }
  return Array.from(groups.values()).sort((a, b) => b.total - a.total || b.calls - a.calls)
}

function displayName({ by, name }: Filter) {
  return by === 'tool' ? toolLabel(name) : name || t('未知模型', 'Unknown model')
}

export function Hotspots({ runs, filter }: { runs: ConversationRun[]; filter: (selection: Filter) => void }) {
  return <div className="vb-ctx-stack">
    <p className="vb-muted">{t('按已加载的 ' + count(runs.length) + ' 次调用统计。选择一项查看对应历史。',
      'Based on ' + count(runs.length) + ' loaded runs. Select a row to view matching runs.')}</p>
    {(['model', 'tool'] as const).map(by => {
      const groups = rank(runs, by)
      const peak = groups[0]?.total || 1
      return <section key={by} className="vb-ctx-stack">
        <h3>{by === 'model' ? <><Sparkles size={17} />{t('模型 · 实际 Token', 'Models · provider tokens')}</>
          : <><Clock3 size={17} />{t('工具 · 累计耗时', 'Tools · total time')}</>}</h3>
        {!groups.length && <p className="vb-muted">{t('暂无记录', 'No records yet')}</p>}
        {groups.map(group => {
          const { name, calls, reported, total, failures } = group
          const label = displayName({ by, name })
          const value = reported ? total : null
          return <Button variant="plain" key={name} className="vb-ctx-row"
            aria-label={(by === 'model' ? t('查看模型调用 ', 'View runs for model ') : t('查看工具调用 ', 'View runs using ')) + label}
            onClick={() => filter({ by, name })}>
            <span className="vb-agent-pair"><strong>{label}</strong><strong>{by === 'model' ? count(value) : duration(value)}</strong></span>
            <span className="vb-ctx-track" aria-hidden="true"><span style={{ width: total / peak * 100 + '%' }} /></span>
            <span className="vb-agent-pair">
              <span>{t('调用 ' + count(calls) + ' 次', 'Calls ' + count(calls))}
                {reported < calls && t(' · 缺少计量 ' + count(calls - reported) + ' 次', ' · unmetered ' + count(calls - reported))}</span>
              {failures > 0 && <span className="vb-error">{t('失败 ', 'Failed ') + count(failures)}</span>}
            </span>
          </Button>
        })}
      </section>
    })}
  </div>
}

export function stamp(run: ConversationRun) {
  return new Date(run.createdAt).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'medium' })
}

export function ReplyStrip({ runs, current, select }: {
  runs: ConversationRun[]
  current: ConversationRun
  select: (id?: string) => void
}) {
  const choices = useVisibleChoice(current.replySeq, runs.length)
  const label = t('回复历史', 'Reply history')
  return <Toolbar className="vb-ctx-replies" aria-label={label} loop={false}>
    <span>{label}</span>
    <SegmentedControl ref={choices} aria-label={t('选择历史回复', 'Select a reply')}
      value={String(current.replySeq)} onValueChange={value => {
        const reply = runs.find(run => run.replySeq === Number(value))
        if (reply) select(reply === runs[0] ? undefined : reply.runId)
      }}>
      {runs.toReversed().map(run => <SegmentedControlItem key={run.runId} value={String(run.replySeq)}
        title={stamp(run)}>#{run.replySeq}</SegmentedControlItem>)}
    </SegmentedControl>
  </Toolbar>
}

function ConversationTrend({ runs, selected, select, previous }: {
  runs: ConversationRun[]
  selected?: string
  select: (id: string) => void
  previous: Map<string, ConversationRun | undefined>
}) {
  const [pinned, pin] = useState<number>()
  const points = runs.toReversed().map(run => ({ index: run.replySeq, context: run.context, run }))
  const current = points.find(point => pinned == null ? point.run.runId === selected : point.index === pinned) ?? points.at(-1)
  if (!current || points.length < 2) return null
  const { run } = current
  return <div className="vb-ctx-stack vb-ctx-trend">
    <Growth view="history" rounds={points} current={current} pin={pin} />
    <Composition context={run.context} contextWindow={run.contextWindow} previous={previous.get(run.runId)?.context} />
    <Button variant="plain" className="vb-ctx-row" onClick={() => select(run.runId)}>
      <span className="vb-agent-pair"><strong>{t('查看回复 ', 'Inspect reply ')}#{run.replySeq}</strong><ChevronRight size={16} /></span>
      <span className="vb-agent-pair"><span>{run.model}</span><time>{stamp(run)}</time></span>
    </Button>
  </div>
}

export function History({ runs, selected, filter, clear, select }: {
  runs: ConversationRun[]
  selected?: string
  filter?: Filter
  clear: () => void
  select: (id: string) => void
}) {
  const previous = new Map(runs.map((run, index) => [run.runId, runs.at(index + 1)]))
  const matching = runs.filter(run => {
    if (!filter) return true
    if (filter.by === 'model') return run.model === filter.name
    return run.tools.some(tool => tool.name === filter.name)
  })
  return <div className="vb-ctx-stack">
    {filter && <div className="vb-agent-pair">
      <strong>{displayName(filter)}</strong><Button onClick={clear}>{t('清除筛选', 'Clear filter')}</Button>
    </div>}
    <ConversationTrend runs={matching} selected={selected} select={select} previous={previous} />
    {!matching.length && <p className="vb-muted">{t('暂无调用记录', 'No runs yet')}</p>}
    {matching.map(run => {
      const earlier = previous.get(run.runId)
      const used = estimate(run.context)
      const percent = windowPercent(used, run.contextWindow)
      const tools = Array.from(new Set(run.tools.map(step => toolLabel(step.name))))
      return <Button key={run.runId} variant="plain" className="vb-ctx-row"
        aria-current={run.runId === selected ? 'true' : undefined} onClick={() => select(run.runId)}>
        <span className="vb-agent-pair">
          <strong>#{run.replySeq} · {run.model}</strong>
          {run.runId === selected ? <Check size={16} /> : <ChevronRight size={16} />}
        </span>
        <span className="vb-agent-pair"><time>{stamp(run)}</time><span>{runStatus(run.status)}</span></span>
        <span className="vb-agent-pair">
          <strong>{t('上下文 ≈ ', 'Context ≈ ')}{count(used)}{t(' Token', ' tokens')}{percent && ' · ' + percent}</strong>
          {earlier && <span>{t('较上次回复 ', 'vs previous reply ') + signed(used - estimate(earlier.context))}</span>}
        </span>
        {!!tools.length && <span className="vb-agent-pair">{tools.join(t('、', ', '))}</span>}
        <span className="vb-agent-pair">
          <span>{t('实际 Token ', 'Provider tokens ') + count(run.totalTokens)}</span><span>{duration(run.durationMs)}</span>
        </span>
      </Button>
    })}
  </div>
}

export function LoadMore({ loadMore }: { loadMore: () => Promise<void> }) {
  const [state, setState] = useState<'ready' | 'loading' | 'failed'>('ready')
  async function load() {
    setState('loading')
    try {
      await loadMore()
      setState('ready')
    } catch {
      setState('failed')
    }
  }
  return <>
    {state === 'failed' && <p className="vb-error" role="alert">{t('读取历史失败，请重试。', 'Could not load history. Try again.')}</p>}
    <Button onClick={load}>{state === 'loading' ? t('加载中…', 'Loading…') : t('加载更早调用', 'Load earlier runs')}</Button>
  </>
}
