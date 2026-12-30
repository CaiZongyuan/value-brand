import { useState } from 'react'
import {
  Timeline, TimelineConnector, TimelineDescription, TimelineItem, TimelineMarker, TimelineTitle,
} from '@ui-sdk/react/timeline'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import type { Api } from '../../contracts'
import type { ContextItem, ModelRound, RunInsights, ToolInsight } from '../../contracts/agent'
import { Button } from '../../ui/controls'
import { Check, ChevronRight, LoaderCircle, Minus, X } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count, duration, visibleBody } from '../format'
import { useRun } from '../context/useRun'
import { toolLabel } from '../tools'

type Progress = { tools: ToolInsight[]; live: boolean; stopped: boolean }

export function toolName(name: string) {
  return /^[\w.-]{1,128}$/.test(name) ? toolLabel(name) : t('其他工具', 'Other tool')
}

function roundName(index: number) {
  return t('第 ' + count(index) + ' 轮', 'Round ' + count(index))
}

function Step({ record, title, live, stopped, foldLabel, children }: Omit<Progress, 'tools'> & {
  record: ModelRound | ToolInsight
  title: string
  foldLabel?: string
  children: React.ReactNode
}) {
  const { offsetMs, durationMs } = record
  const status = record.status === 'running' && !live ? (stopped ? 'stopped' : 'incomplete') : record.status
  const Icon = { done: Check, failed: X, stopped: Minus, incomplete: Minus, running: LoaderCircle }[status]
  const state = {
    done: t('已完成', 'Done'), failed: t('失败', 'Failed'), stopped: t('已停止', 'Stopped'),
    incomplete: t('结果未知', 'Unknown outcome'), running: t('进行中', 'In progress'),
  }[status]
  const model = 'index' in record
  const timing = <>
    {offsetMs != null && <span>{t('开始于 +', 'Started +') + duration(offsetMs)}</span>}
    {durationMs != null && <span>{t('用时 ', 'Duration ') + duration(durationMs)}</span>}
  </>
  const heading = <>
    <strong>{title}</strong>
    <span className="vb-activity-state" key={status}>{state}</span>
    {!model && timing}
  </>
  const detail = <TimelineDescription render={<div />}>{children}{model && timing}</TimelineDescription>
  return (
    <TimelineItem data-result={status} status={status === 'running' ? 'current' : undefined}>
      <TimelineMarker><Icon size={14} /></TimelineMarker>
      <TimelineConnector />
      {foldLabel ? <Collapsible defaultOpen>
        <TimelineTitle>
          <CollapsibleTrigger aria-label={foldLabel}>
            {heading}<ChevronRight className="vb-activity-chevron" size={14} aria-hidden="true" />
          </CollapsibleTrigger>
        </TimelineTitle>
        <CollapsiblePanel className="vb-activity-round">{detail}</CollapsiblePanel>
      </Collapsible> : <>
        <TimelineTitle>{heading}</TimelineTitle>
        {detail}
      </>}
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

export function readRound(round: ModelRound) {
  if (round.thinkingWithheld) return { round }
  if (round.thinkingText?.trim()) return { round, text: round.thinkingText }
  if (round.publicSummary?.trim()) return { round, summary: round.publicSummary }
  return { round }
}

type Reading = ReturnType<typeof readRound>

function Thinking({ round, text, summary, live }: Reading & { live: boolean }) {
  if (round.thinkingWithheld) return <p>{t('思考内容受保护。', 'Thinking content is protected.')}</p>
  if (text || summary) return <>
    {summary && <span>{t('模型公开摘要', 'Public model summary')}</span>}
    <p className="vb-activity-text" dir="auto">{text ?? summary}</p>
    {text && round.thinkingTruncated && <p>{t('思考内容已截断。', 'Thinking content was truncated.')}</p>}
  </>
  if (live && round.status === 'running' && (round.thinkingActive || round.firstTokenMs == null)) {
    return <p>{t('正在等待思考内容…', 'Waiting for thinking content…')}</p>
  }
  if (round.thinkingMs != null) return <p>{t('本轮仅记录了思考用时。', 'Only the thinking time was recorded.')}</p>
  return <p>{t('本轮没有可显示的思考内容。', 'No visible thinking content for this round.')}</p>
}

export function Process({ run, rounds, suffix, tools, live, stopped }: Progress & {
  run?: RunInsights
  rounds: Reading[]
  suffix: string
}) {
  const measured = rounds.flatMap(({ round }) => round.thinkingMs == null ? [] : [round.thinkingMs])
  const thinkingTime = measured.reduce((sum, value) => sum + value, 0)
  const sources = run && sourceSummary(run)
  const runtime = run?.runtime && {
    server: t('服务器执行', 'Server run'), device: t('本机执行', 'Device run'), handoff: t('服务器接续', 'Server handoff'),
  }[run.runtime]
  const byRound = new Map(rounds.map(({ round }) => [round.index, [] as ToolInsight[]]))
  const unassigned: ToolInsight[] = []
  for (const step of tools) {
    const group = step.round == null ? undefined : byRound.get(step.round)
    if (group) group.push(step)
    else unassigned.push(step)
  }
  return (
    <div className="vb-activity-process">
      {run && !live && !run.rounds && <p>{t('旧版记录未保存思考正文。', 'This older record has no saved thinking text.')}</p>}
      {!live && (!run || run.rounds?.length === 0) && <p>{t('本次没有可显示的思考内容。', 'No visible thinking content for this run.')}</p>}
      {!!rounds.length && (
        <Timeline aria-label={t('模型请求顺序', 'Model requests')} loop={false}>
          {rounds.map(reading => {
            const { round } = reading
            const title = roundName(round.index)
            const foldLabel = rounds.length > 1 && (reading.text || reading.summary)
              ? title + t('思考内容', ' thinking content') + suffix : undefined
            const outcome = results(byRound.get(round.index)!)
            return (
              <Step key={round.index} record={round} title={title} live={live} stopped={stopped} foldLabel={foldLabel}>
                <Thinking {...reading} live={live} />
                {outcome && <p>{outcome}</p>}
                {round.thinkingMs != null && <span>{t('思考 ', 'Reasoning ') + duration(round.thinkingMs)}</span>}
                {round.firstTokenMs != null && <span>{t('首字 ', 'First token ') + duration(round.firstTokenMs)}</span>}
              </Step>
            )
          })}
        </Timeline>
      )}
      {!!unassigned.length && <p>{results(unassigned)}</p>}
      {live && !rounds.length && !tools.length && <p>{t('等待过程记录…', 'Waiting for activity…')}</p>}
      {sources && <p>{sources}</p>}
      {run && <p className="vb-activity-metrics">
        {runtime && <span>{runtime}</span>}
        {measured.length > 1 && <span>{t('思考 ', 'Reasoning ') + duration(thinkingTime)}</span>}
        {run.firstTokenMs != null && <span>{t('首字 ', 'First token ') + duration(run.firstTokenMs)}</span>}
        <span>{t('总用时 ', 'Total ') + duration(run.durationMs)}</span>
      </p>}
    </div>
  )
}

function bytes(value: number) {
  return value < 1024 ? count(value) + ' B' : count(Math.round(value / 1024 * 10) / 10) + ' KiB'
}

function readableOutput(text: string) {
  if (!text.startsWith('{') && !text.startsWith('[')) return text
  try {
    const data = JSON.parse(text)
    return JSON.stringify(data) === text ? JSON.stringify(data, null, 2) : text
  } catch {
    return text
  }
}

function ToolBody({ item, position }: { item: ContextItem; position: number }) {
  const { body, note } = visibleBody(item)
  const title = item.kind === 'toolCall' ? t('调用参数', 'Arguments') : t('返回结果', 'Result')
  const label = title + ' · #' + count(position)
  return <div className="vb-activity-body">
    <strong>{label}</strong>
    {note && <span>{note}</span>}
    {body?.trim() && <pre dir="auto" tabIndex={0} aria-label={label}>{readableOutput(body)}</pre>}
  </div>
}

function ToolBodies({ detail, reload, tool }: ReturnType<typeof useRun> & { tool: ToolInsight }) {
  if (detail === null) return <div className="vb-agent-pair">
    <p role="alert">{t('暂时无法查看这次调用', 'Run details unavailable')}</p>
    <Button onClick={reload}>{t('重试', 'Retry')}</Button>
  </div>
  if (!detail) return <p role="status">{t('正在读取调用记录…', 'Loading run…')}</p>
  const round = detail.rounds?.find(row => row.index === tool.round)
  const next = round && detail.rounds?.find(row => row.index === round.index + 1)
  const request = next?.items ?? []
  // Later requests repeat earlier tool results. Only the trailing batch belongs to this round.
  const boundary = request.findLastIndex(item => item.kind !== 'toolResult')
  const calls = (round?.response ?? []).flatMap((item, index) => item.kind === 'toolCall' && item.name === tool.name
    ? [<ToolBody key={'call:' + index} item={item} position={index + 1} />] : [])
  const results = request.flatMap((item, index) => index > boundary && item.kind === 'toolResult' && item.name === tool.name
    ? [<ToolBody key={'result:' + index} item={item} position={index + 1} />] : [])
  return <>
    {calls.length ? calls : <p>{t('未记录调用参数', 'Arguments not recorded')}</p>}
    {results.length ? results : <p>{detail.status === 'running' && !next
      ? t('等待下一轮记录工具返回…', 'Waiting for the next request to record results…')
      : t('未记录返回正文', 'Result body not recorded')}</p>}
  </>
}

export function ToolCalls({ tools, live, stopped, api, run, suffix }: Progress & { api?: Api; run?: RunInsights; suffix: string }) {
  const [expanded, expand] = useState<string>()
  const record = useRun(api, expanded ? run : undefined)
  const ordered = tools.every(step => step.offsetMs != null)
    ? tools.slice().sort((a, b) => a.offsetMs! - b.offsetMs!) : tools
  const occurrences = new Map<string, number>()
  const batches = new Map<string, { last: number; repeated: boolean }>()
  for (const [index, tool] of ordered.entries()) {
    const key = tool.round + ':' + tool.name
    batches.set(key, { last: index, repeated: batches.has(key) })
  }
  return (
    <Timeline aria-label={t('工具执行顺序', 'Tool execution order')} loop={false}>
      {ordered.map((tool, index) => {
        const occurrence = (occurrences.get(tool.name) ?? 0) + 1
        occurrences.set(tool.name, occurrence)
        const title = count(index + 1) + ' · ' + toolName(tool.name)
        const domains = tool.domains?.filter(host => /^(?:[\w-]+\.)+[\w-]+$/.test(host))
        const batch = tool.round + ':' + tool.name
        const { repeated, last } = batches.get(batch)!
        const show = api && last === index && tool.round != null && run?.rounds?.some(round => round.index === tool.round)
        const label = repeated ? t('本轮同名工具的参数与结果', 'All arguments and results for this tool in this round')
          : t('参数与结果', 'Arguments and results')
        return (
          <Step key={tool.name + ':' + occurrence} record={tool} title={title} live={live} stopped={stopped}>
            {tool.round != null && <span>{roundName(tool.round)}</span>}
            {tool.resultCount != null && <span>{t('结果 ', 'Results ') + count(tool.resultCount)}</span>}
            {tool.inputBytes != null && <span>{t('请求 ', 'Request ') + bytes(tool.inputBytes)}</span>}
            {tool.outputBytes != null && <span>{t('输出 ', 'Output ') + bytes(tool.outputBytes)}</span>}
            {!!domains?.length && <p>{t('来源 · ', 'Sources · ')}<bdi>{domains.join(t('、', ', '))}</bdi></p>}
            {show && <Collapsible className="vb-activity-output" open={expanded === batch}
              onOpenChange={open => expand(open ? batch : undefined)}>
              <CollapsibleTrigger aria-label={label + ' · ' + title + suffix}>
                {label}<ChevronRight className="vb-activity-chevron" size={14} />
              </CollapsibleTrigger>
              <CollapsiblePanel><ToolBodies {...record} tool={tool} /></CollapsiblePanel>
            </Collapsible>}
          </Step>
        )
      })}
    </Timeline>
  )
}
