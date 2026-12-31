import { useEffect, useRef, useState } from 'react'
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import type { ContextUsage, ModelRound, RunInsights } from '../../contracts/agent'
import { Button } from '../../ui/controls'
import { Workflow } from '../../ui/icons'
import { getLocale, t } from '../../ui/i18n'
import { count, duration, estimate, signed, windowPercent } from '../format'
import { toolLabel } from '../tools'
import { Sources, Structure } from './Structure'
import './context.css'

const parts = ['instructions', 'history', 'input', 'tools'] as const

function Bands({ context }: { context: ContextUsage }) {
  return parts.map(key => <span key={key} data-part={key} style={{ flexGrow: context[key] }} />)
}

type WindowProps = Pick<RunInsights, 'context' | 'contextWindow'> & {
  index?: number
  previous?: ContextUsage
}

export function Composition({ context, contextWindow, index, previous }: WindowProps) {
  const labels = {
    instructions: t('指令', 'Instructions'), history: t('历史消息', 'History'),
    input: t('本次输入', 'Current input'), tools: t('工具', 'Tools'),
  }
  const used = estimate(context)
  const label = t('上下文组成（估算）', 'Context breakdown (estimated)')
  const percent = windowPercent(used, contextWindow)
  const comparison = index && index > 1 ? t('较上一轮 ', 'vs previous request ') : t('较上次回复 ', 'vs previous reply ')
  const ratio = count(used) + (contextWindow > 0 ? ' / ' + count(contextWindow) : '') + t(' Token', ' tokens')
  const remaining = contextWindow - used
  return (
    <section className="vb-run-context vb-ctx-window" data-full={contextWindow > 0 && used >= contextWindow * .85 || undefined}>
      <div className="vb-agent-pair">
        <h3>{label}</h3>
        {percent && <strong>{percent}</strong>}
      </div>
      {contextWindow > 0 ? <Meter aria-label={label} max={contextWindow} value={Math.min(contextWindow, used)} getValueLabel={() => ratio}>
        <MeterTrack><MeterIndicator><Bands context={context} /></MeterIndicator></MeterTrack>
      </Meter> : used > 0 && <div className="vb-context-share" aria-hidden="true"><Bands context={context} /></div>}
      <div className="vb-agent-pair">
        <p>{ratio}</p>
        {contextWindow <= 0 ? <span>{t('窗口大小未知', 'Window size unknown')}</span>
          : remaining < 0 ? <span className="vb-error">{t('超过窗口 ', 'Over by ') + count(-remaining)}</span>
          : <span>{t('剩余 ', 'Remaining ') + count(remaining)}</span>}
      </div>
      <dl>{parts.map(key => {
        const delta = previous && context[key] - previous[key]
        return <div key={key} data-part={key}>
          <dt>{labels[key]}</dt>
          <dd>{count(context[key])}{!!delta && <small> ({signed(delta)})</small>}</dd>
        </div>
      })}</dl>
      {previous && <p className="vb-ctx-delta">{comparison}{signed(used - estimate(previous))}{t(' Token', ' tokens')}</p>}
    </section>
  )
}

type ChartPoint = Pick<ModelRound, 'index' | 'context'>

export function useRoundSelection(runId?: string) {
  const [selection, select] = useState<{ runId: string; index: number }>()
  return {
    pinned: selection?.runId === runId ? selection?.index : undefined,
    pin(index?: number) { select(runId && index != null ? { runId, index } : undefined) },
  }
}

export type RoundSelection = ReturnType<typeof useRoundSelection>

export function useVisibleChoice(index: number, length: number, mode?: string) {
  const container = useRef<HTMLDivElement>(null)
  const locale = getLocale()
  useEffect(() => {
    const list = container.current
    const selected = list?.querySelector<HTMLElement>('[data-checked]')
    if (!list || !selected) return
    const reveal = () => {
      if (selected.offsetLeft < list.scrollLeft) list.scrollLeft = selected.offsetLeft
      const end = selected.offsetLeft + selected.offsetWidth
      if (end > list.scrollLeft + list.clientWidth) list.scrollLeft = end - list.clientWidth
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [index, mode, length, locale])
  return container
}

export function Growth({ rounds, current, pin, view = 'usage' }: {
  rounds: ChartPoint[]
  current: ChartPoint
  pin: (index: number) => void
  view?: 'content' | 'usage' | 'history'
}) {
  const [mode, setMode] = useState<'total' | 'delta'>('total')
  const chart = useVisibleChoice(current.index, rounds.length, mode)
  const history = view === 'history'
  const title = {
    content: t('逐轮估算 · Token', 'Est. tokens by request'),
    usage: t('上下文增长', 'Context growth'),
    history: t('对话趋势', 'Conversation trend'),
  }[view]
  const total = mode === 'total'
  const estimates = rounds.map(round => estimate(round.context))
  const values = estimates.map((size, i) => total ? size : i ? size - estimates[i - 1] : 0)
  const peak = Math.max(...values, 0)
  const low = Math.min(...values, 0)
  const scale = (amount: number) => (amount / (peak - low || 1)) * 100 + '%'
  return (
    <section className="vb-ctx-stack">
      <div className="vb-agent-pair">
        <h3><Workflow size={17} />{title}</h3>
        <RadioGroup<'total' | 'delta'> aria-label={t('增长视图', 'Chart mode')} className="vb-segments vb-ctx-modes"
          value={mode} onValueChange={next => next && setMode(next)}>
          <Radio value="total">{t('累计', 'Total')}</Radio>
          <Radio value="delta">{t('增量', 'Delta')}</Radio>
        </RadioGroup>
      </div>
      <RadioGroup ref={chart} className="vb-ctx-chart vb-run-context" aria-label={history ? t('选择历史调用', 'Select a past run') : t('选择请求轮次', 'Select request')}
        value={String(current.index)} onValueChange={value => value && pin(Number(value))}>
        {rounds.map((round, i) => {
          const value = values[i]
          const formatted = !total && !i ? t('基准', 'Base') : (!total && value > 0 ? '+' : '') + count(value)
          const label = history ? '#' + count(round.index) : t('第 ' + count(round.index) + ' 轮', 'Request ' + count(round.index))
          return <Radio key={round.index} value={String(round.index)} aria-label={label} aria-description={formatted}
            onClick={() => { if (current.index === round.index) pin(round.index) }}>
            <span aria-hidden="true">{formatted}</span>
            <span className="vb-ctx-plot" aria-hidden="true">
              <span className="vb-ctx-zero" style={{ bottom: scale(-low) }} />
              <span className="vb-ctx-bar" data-negative={value < 0 || undefined}
                style={{ bottom: scale(Math.min(value, 0) - low), height: scale(Math.abs(value)) }}>
                {total && <Bands context={round.context} />}
              </span>
            </span>
            <span>{label}</span>
          </Radio>
        })}
      </RadioGroup>
      {view !== 'content' && <p className="vb-muted">{history ? t('每条回复最后一轮的上下文估算，按时间从左到右排列。', 'Estimated context at the last request of each reply, oldest to newest.')
        : total ? t('每轮请求的估算 Token，选择一轮查看组成。', 'Estimated tokens per request. Select a bar to inspect it.')
        : t('与上一轮相比的估算 Token 变化。', 'Change in estimated tokens since the previous request.')}</p>}
    </section>
  )
}

export function roundStatus(status: ModelRound['status']) {
  return { running: t('进行中', 'In progress'), done: t('已完成', 'Done'),
    failed: t('失败', 'Failed'), stopped: t('已停止', 'Stopped') }[status]
}

function RoundUsage({ round, tools }: { round: ModelRound; tools: RunInsights['tools'] }) {
  const calls = tools.filter(tool => tool.round === round.index)
  return (
    <section className="vb-ctx-stack">
      <div className="vb-agent-pair">
        <h3>{t('第 ' + round.index + ' 轮 · 实际计量', 'Request ' + round.index + ' · provider usage')}</h3>
        <span>{roundStatus(round.status)} · +{duration(round.offsetMs)}</span>
      </div>
      <dl className="vb-ctx-grid">
        <div><dt>{t('输入 Token', 'Input tokens')}</dt><dd>{count(round.inputTokens)}</dd></div>
        <div><dt>{t('输出 Token', 'Output tokens')}</dt><dd>{count(round.outputTokens)}</dd></div>
        <div><dt>{t('缓存读取', 'Cache read')}</dt><dd>{count(round.cacheReadTokens ?? null)}</dd></div>
        <div><dt>{t('缓存写入', 'Cache write')}</dt><dd>{count(round.cacheWriteTokens ?? null)}</dd></div>
        <div><dt>{t('请求耗时', 'Duration')}</dt><dd>{duration(round.durationMs)}</dd></div>
        <div><dt>{t('首字耗时', 'First token')}</dt><dd>{duration(round.firstTokenMs ?? null)}</dd></div>
        <div><dt>{t('推理 Token', 'Reasoning tokens')}</dt><dd>{count(round.reasoningTokens ?? null)}</dd></div>
        <div><dt>{t('推理耗时', 'Reasoning time')}</dt>
          <dd>{round.thinkingActive && round.thinkingMs == null ? t('推理中', 'Thinking') : duration(round.thinkingMs ?? null)}</dd></div>
        {round.costUsd != null && <div><dt>{t('费用（美元）', 'Cost (USD)')}</dt>
          <dd>{round.costUsd.toLocaleString(getLocale(), { maximumSignificantDigits: 5 })}</dd></div>}
      </dl>
      {!!calls.length && <p>{t('本轮调用 · ', 'Tools used · ')}{calls.map(call => toolLabel(call.name)).join(t('、', ', '))}</p>}
    </section>
  )
}

export function NoRounds({ status }: Pick<RunInsights, 'status'>) {
  return <p className="vb-muted">{status === 'running'
    ? t('等待首轮请求', 'Waiting for the first request')
    : t('这次调用只记录了汇总数据。', 'Only a summary is available for this run.')}</p>
}

export function Requests({ run, loading, pinned, pin }: { run: RunInsights; loading?: boolean } & RoundSelection) {
  const rounds = run.rounds ?? []
  const current = rounds.find(round => round.index === pinned) ?? rounds.at(-1)
  return (
    <div className="vb-ctx-stack vb-ctx-requests">
      <Composition context={current?.context ?? run.context} contextWindow={run.contextWindow} index={current?.index}
        previous={current && rounds.find(round => round.index === current.index - 1)?.context} />
      {current ? <>
        {rounds.length > 1 && <Growth rounds={rounds} current={current} pin={pin} />}
        {pinned != null && <Button variant="ghost" onClick={() => pin(undefined)}>{t('跟随最新一轮', 'Follow latest request')}</Button>}
        <RoundUsage round={current} tools={run.tools} />
        {!loading && <Structure key={current.index} items={current.items} toolNames={current.toolNames} />}
      </> : !loading && <NoRounds status={run.status} />}
      {run.sources && <Sources sources={run.sources} />}
    </div>
  )
}
