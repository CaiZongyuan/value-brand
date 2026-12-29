import {
  Timeline, TimelineConnector, TimelineDescription, TimelineItem, TimelineMarker, TimelineTitle,
} from '@ui-sdk/react/timeline'
import type { ModelRound, RunInsights, ToolInsight } from '../../contracts/agent'
import { Check, LoaderCircle, Minus, X } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count, duration } from '../format'
import { toolLabel } from '../tools'

type Progress = { tools: ToolInsight[]; live: boolean; stopped: boolean }

export function toolName(name: string) {
  return /^[\w.-]{1,128}$/.test(name) ? toolLabel(name) : t('其他工具', 'Other tool')
}

function roundName(index: number) {
  return t('第 ' + count(index) + ' 轮', 'Round ' + count(index))
}

function Step({ record, title, live, stopped, children }: Omit<Progress, 'tools'> & {
  record: ModelRound | ToolInsight
  title: string
  children: React.ReactNode
}) {
  const { offsetMs, durationMs } = record
  const status = record.status === 'running' && !live ? (stopped ? 'stopped' : 'incomplete') : record.status
  const Icon = { done: Check, failed: X, stopped: Minus, incomplete: Minus, running: LoaderCircle }[status]
  const state = {
    done: t('已完成', 'Done'), failed: t('失败', 'Failed'), stopped: t('已停止', 'Stopped'),
    incomplete: t('结果未知', 'Unknown outcome'), running: t('进行中', 'In progress'),
  }[status]
  return (
    <TimelineItem data-result={status} status={status === 'running' ? 'current' : undefined}>
      <TimelineMarker><Icon size={14} /></TimelineMarker>
      <TimelineConnector />
      <TimelineTitle>
        <strong>{title}</strong>
        <span className="vb-activity-state" key={status}>{state}</span>
        {offsetMs != null && <span>{t('开始于 +', 'Started +') + duration(offsetMs)}</span>}
        {durationMs != null && <span>{t('用时 ', 'Duration ') + duration(durationMs)}</span>}
      </TimelineTitle>
      <TimelineDescription render={<div />}>{children}</TimelineDescription>
    </TimelineItem>
  )
}

function sourceSummary(run: RunInsights) {
  const sources = run.sources
  const parts: string[] = []
  function add(value: number | undefined, zh: string, en: string, plural = en + 's') {
    if (value) parts.push(count(value) + ' ' + t(zh, value === 1 ? en : plural))
  }
  if (run.context?.input > 0) parts.push(t('本次输入', 'current input'))
  add(sources?.historyMessages, '条历史消息', 'earlier message')
  add(sources?.attachments, '个附件', 'attachment')
  add(sources?.memoryCount, '条记忆', 'memory', 'memories')
  add(sources?.skillCount, '项技能', 'skill')
  add(sources?.goalCount, '个目标', 'goal')
  if (!parts.length) return null
  return t('资料来源 · ', 'Sources · ') + parts.join(t('、', ', '))
}

function results(tools: ToolInsight[]) {
  if (!tools.length) return null
  const done = tools.filter(tool => tool.status === 'done')
  const failed = tools.filter(tool => tool.status === 'failed').length
  const counts = done.flatMap(tool => tool.resultCount == null ? [] : [tool.resultCount])
  const total = counts.reduce((sum, value) => sum + value, 0)
  const actions = new Set(tools.map(tool => toolName(tool.name)))
  const parts = [Array.from(actions).join(t('、', ', '))]
  parts.push(t('调用 ' + count(tools.length) + ' 次', count(tools.length) + (tools.length === 1 ? ' call' : ' calls')))
  if (done.length) parts.push(count(done.length) + t(' 次完成', ' completed'))
  if (failed) parts.push(count(failed) + t(' 次失败', ' failed'))
  if (counts.length) parts.push(t('返回 ' + count(total) + ' 条结果', count(total) + (total === 1 ? ' result' : ' results')))
  return parts.join(' · ')
}

export function Process({ run, tools, live, stopped }: Progress & { run?: RunInsights }) {
  const rounds = run?.rounds?.slice().sort((a, b) => a.offsetMs - b.offsetMs) ?? []
  const sources = run && sourceSummary(run)
  const runtime = run?.runtime && {
    server: t('服务器执行', 'Server run'), device: t('本机执行', 'Device run'), handoff: t('服务器接续', 'Server handoff'),
  }[run.runtime]
  const byRound = new Map(rounds.map(round => [round.index, [] as ToolInsight[]]))
  const unassigned: ToolInsight[] = []
  for (const step of tools) {
    const group = step.round == null ? undefined : byRound.get(step.round)
    if (group) group.push(step)
    else unassigned.push(step)
  }
  return (
    <div className="vb-activity-process">
      {sources && <p>{sources}</p>}
      {run && <p className="vb-activity-metrics">
        {runtime && <span>{runtime}</span>}
        {run.firstTokenMs != null && <span>{t('首字 ', 'First token ') + duration(run.firstTokenMs)}</span>}
        <span>{t('总用时 ', 'Total ') + duration(run.durationMs)}</span>
      </p>}
      {!!rounds.length && (
        <Timeline aria-label={t('模型请求顺序', 'Model requests')} loop={false}>
          {rounds.map(round => {
            const summary = round.publicSummary?.trim()
            const outcome = results(byRound.get(round.index)!)
            return (
              <Step key={round.index} record={round} title={roundName(round.index)} live={live} stopped={stopped}>
                {round.thinkingMs != null && <span>{t('思考 ', 'Reasoning ') + duration(round.thinkingMs)}</span>}
                {round.firstTokenMs != null && <span>{t('首字 ', 'First token ') + duration(round.firstTokenMs)}</span>}
                {summary && <p className="vb-activity-summary">{t('模型公开摘要', 'Public model summary')} · <bdi>{summary}</bdi></p>}
                {outcome && <p>{outcome}</p>}
              </Step>
            )
          })}
        </Timeline>
      )}
      {!!unassigned.length && <p>{results(unassigned)}</p>}
      {!run && !tools.length && <p>{t('等待过程记录…', 'Waiting for activity…')}</p>}
    </div>
  )
}

function bytes(value: number) {
  return value < 1024 ? count(value) + ' B' : count(Math.round(value / 1024 * 10) / 10) + ' KiB'
}

export function ToolCalls({ tools, live, stopped }: Progress) {
  const ordered = tools.every(step => step.offsetMs != null)
    ? tools.slice().sort((a, b) => a.offsetMs! - b.offsetMs!) : tools
  const occurrences = new Map<string, number>()
  return (
    <Timeline aria-label={t('工具执行顺序', 'Tool execution order')} loop={false}>
      {ordered.map((tool, index) => {
        const occurrence = (occurrences.get(tool.name) ?? 0) + 1
        occurrences.set(tool.name, occurrence)
        const title = count(index + 1) + ' · ' + toolName(tool.name)
        const domains = tool.domains?.filter(host => /^(?:[\w-]+\.)+[\w-]+$/.test(host))
        return (
          <Step key={tool.name + ':' + occurrence} record={tool} title={title} live={live} stopped={stopped}>
            {tool.round != null && <span>{roundName(tool.round)}</span>}
            {tool.resultCount != null && <span>{t('结果 ', 'Results ') + count(tool.resultCount)}</span>}
            {tool.inputBytes != null && <span>{t('请求 ', 'Request ') + bytes(tool.inputBytes)}</span>}
            {tool.outputBytes != null && <span>{t('输出 ', 'Output ') + bytes(tool.outputBytes)}</span>}
            {!!domains?.length && <p>{t('来源 · ', 'Sources · ')}<bdi>{domains.join(t('、', ', '))}</bdi></p>}
          </Step>
        )
      })}
    </Timeline>
  )
}
