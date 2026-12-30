import { useLayoutEffect, useRef, useState } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field } from '@ui-sdk/react/field'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import type { ContextItem, ContextUsage, ModelRound, RunInsights } from '../../contracts/agent'
import { Button, Input } from '../../ui/controls'
import { ChevronDown, Search } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count, duration, estimate, visibleBody } from '../format'
import { toolLabel } from '../tools'
import { Composition, NoRounds, type RoundSelection, useVisibleChoice } from './Requests'

type Entry = {
  id: string
  label: string
  body?: string
  note?: string
  open?: boolean
  tokens?: number
}

function itemEntry(item: ContextItem, position: number, response: boolean): Entry {
  const labels = {
    instructions: t('应用指令', 'App instructions'), toolSchema: t('工具定义', 'Tool definition'),
    user: t('历史用户消息', 'Earlier user message'), assistant: response ? t('模型回复', 'Assistant reply') : t('历史助手消息', 'Earlier assistant message'),
    input: t('本次输入', 'Current input'), toolCall: t('工具调用参数', 'Tool arguments'), toolResult: t('工具返回', 'Tool result'),
  }
  const { kind, name } = item
  let label = labels[kind]
  if ((kind === 'toolSchema' || kind === 'toolCall' || kind === 'toolResult') && name && /^[\w.-]{1,128}$/.test(name)) {
    const tool = toolLabel(name)
    label += ' · ' + (tool === name ? name : tool + ' (' + name + ')')
  }
  if (item.count && item.count > 1) label += ' × ' + count(item.count)
  const { body, note } = visibleBody(item)
  return {
    id: kind + ':' + position,
    label: label + (response ? t(' · 响应 #', ' · Response #') : t(' · 请求 #', ' · Request #')) + position,
    tokens: item.tokens,
    body, note, open: response || kind === 'input' || (kind === 'instructions' && !!body && body.length <= 240),
  }
}

function thinkingEntry(round: ModelRound): Entry {
  const { thinkingText, thinkingWithheld, thinkingTruncated, publicSummary } = round
  const full = !thinkingWithheld && thinkingText?.trim() ? thinkingText : undefined
  const summary = !thinkingWithheld && !full && publicSummary?.trim() ? publicSummary : undefined
  const title = summary ? t('模型思考摘要', 'Thinking summary') : t('模型思考', 'Model thinking')
  return {
    id: 'thinking', open: true, body: full ?? summary,
    label: title,
    note: thinkingWithheld ? t('思考正文受保护', 'Thinking is protected')
      : thinkingTruncated ? t('已截断', 'Truncated')
      : full || summary ? undefined
      : round.status === 'running' ? t('等待思考内容…', 'Waiting for model thinking…')
      : round.response ? t('模型未返回思考正文', 'No thinking text returned') : t('未记录思考正文', 'Thinking text not recorded'),
  }
}

function sections(round: ModelRound) {
  const instructions: Entry[] = []
  const input: Entry[] = []
  const messages: Entry[] = []
  const tools: Entry[] = []
  const definitions: Entry[] = []
  round.items?.forEach((item, index) => {
    const entry = itemEntry(item, index + 1, false)
    if (item.kind === 'instructions') instructions.push(entry)
    else if (item.kind === 'toolSchema') definitions.push(entry)
    else if (item.kind === 'input') input.push(entry)
    else if (item.kind === 'toolCall' || item.kind === 'toolResult') tools.push(entry)
    else messages.push(entry)
  })
  if (!instructions.length) instructions.push({
    id: 'instructions', label: t('应用指令', 'App instructions'), note: t('未采集正文', 'Body not recorded'),
  })
  const response = round.response?.map((item, index) => itemEntry(item, index + 1, true)) ?? []
  return [
    { id: 'overview', title: '', entries: [...input, thinkingEntry(round)] },
    { id: 'response', title: t('模型响应', 'Model response'), entries: response,
      empty: round.status === 'running' ? t('等待模型响应…', 'Waiting for the model…') : t('未记录响应正文', 'Response not recorded') },
    { id: 'tools', title: t('带入的工具调用与返回', 'Tool calls and results in the request'), entries: tools },
    { id: 'instructions', title: '', entries: instructions },
    { id: 'messages', title: t('带入的历史消息', 'Earlier messages'), entries: messages },
    { id: 'definitions', title: t('请求中的工具定义', 'Tool definitions in request'), entries: definitions },
  ]
}

function Body({ text, label, query }: { text: string; label: string; query: string }) {
  const area = useRef<HTMLPreElement>(null)
  const match = query ? text.toLowerCase().indexOf(query) : -1
  useLayoutEffect(() => {
    const pre = area.current
    if (!pre || !query) return
    const hit = pre.querySelector('mark')
    pre.scrollTop = hit ? Math.max(0, hit.offsetTop - pre.clientHeight / 3) : 0
  }, [query, match])
  return <pre ref={area} tabIndex={0} aria-label={label} dir="auto">{match < 0 ? text : <>
    {text.slice(0, match)}<mark>{text.slice(match, match + query.length)}</mark>{text.slice(match + query.length)}
  </>}</pre>
}

function ContentRow({ entry, query }: { entry: Entry; query: string }) {
  const { label, body, note } = entry
  const header = <>
    <strong>{label}</strong>
    {entry.tokens != null && <span className="vb-ctx-item-size">≈ {count(entry.tokens)}{t(' Token', ' tokens')}</span>}
    {note && <span className="vb-ctx-note">{note}</span>}
  </>
  if (!body?.trim()) return <div className="vb-ctx-entry vb-ctx-caption">{header}</div>
  return <Collapsible className="vb-ctx-entry" defaultOpen={!!query || entry.open}>
    <CollapsibleTrigger className="vb-ctx-caption" aria-label={label} aria-description={note}>
      {state => <>
        {header}<ChevronDown size={16} aria-hidden="true" />
        {!state.open && <span className="vb-ctx-preview" aria-hidden="true">{body.slice(0, 100)}</span>}
      </>}
    </CollapsibleTrigger>
    <CollapsiblePanel>
      <Body text={body} label={label} query={query} />
    </CollapsiblePanel>
  </Collapsible>
}

function Browser({ current, loading }: { current: ModelRound; loading: boolean }) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const groups = loading ? [] : sections(current)
  if (query) {
    for (const group of groups) {
      group.entries = group.entries.filter(entry => entry.label.toLowerCase().includes(query) || entry.body?.toLowerCase().includes(query))
    }
  }
  const placeholder = t('搜索本轮正文或工具名', 'Search text or tools in this request')
  return <div className="vb-ctx-stack vb-ctx-content">
    <Field className="vb-ctx-search">
      <Search size={17} aria-hidden="true" />
      <Input type="search" aria-label={placeholder} placeholder={placeholder} value={search} onValueChange={setSearch} />
    </Field>
    {loading ? <p role="status">{t('正在读取本轮正文…', 'Loading request content…')}</p>
      : query && !groups.some(group => group.entries.length) && <p role="status">{t('本轮没有匹配的内容', 'No matches in this request')}</p>}
    {groups.map(group => {
      const { id, entries, title, empty } = group
      if (!entries.length && (query || !empty)) return null
      const rows = entries.map(entry => <ContentRow key={current.index + ':' + entry.id + ':' + !!query} entry={entry} query={query} />)
      const heading = title && <>{title}{!!entries.length && <span> · {count(entries.length)}</span>}</>
      if (!query && title && entries.length > 4) {
        return <Collapsible key={current.index + ':' + id}>
          <CollapsibleTrigger className="vb-ctx-section-toggle">
            <span>{heading}</span><ChevronDown size={16} />
          </CollapsibleTrigger>
          <CollapsiblePanel className="vb-ctx-group">{rows}</CollapsiblePanel>
        </Collapsible>
      }
      return <section className="vb-ctx-group" key={id}>
        {heading && <h3>{heading}</h3>}
        {entries.length ? rows : <p className="vb-muted">{empty}</p>}
      </section>
    })}
  </div>
}

type ContentProps = RoundSelection & {
  run: RunInsights
  previous?: ContextUsage
  loadedThrough?: number
  pending?: boolean
}

export function Content({ run, pinned, pin, loadedThrough, previous, pending }: ContentProps) {
  const rounds = run.rounds ?? []
  const current = rounds.find(round => round.index === pinned) ?? rounds.at(-1)
  const choices = useVisibleChoice(current?.index, rounds.length)
  const baseline = current && current.index > 1 ? rounds.find(round => round.index === current.index - 1)?.context : previous
  const sources = run.sources
  return <div className="vb-ctx-inspector">
    <div className="vb-ctx-stack vb-ctx-overview">
      <Composition context={current?.context ?? run.context} contextWindow={run.contextWindow} index={current?.index} previous={baseline} />
      {current && rounds.length > 1 && <RadioGroup ref={choices} className="vb-ctx-filters vb-ctx-rounds"
        aria-label={t('选择请求轮次', 'Select request')} value={String(current.index)} onValueChange={value => value && pin(Number(value))}>
        {rounds.map(round => {
          const label = t('第 ' + count(round.index) + ' 轮', 'Request ' + count(round.index))
          return <Radio key={round.index} value={String(round.index)} aria-label={label}
            onClick={() => { if (current.index === round.index) pin(round.index) }}>
            {label}<small aria-hidden="true">≈ {count(estimate(round.context))}</small>
          </Radio>
        })}
      </RadioGroup>}
      {pinned != null && run.status === 'running' && <Button variant="ghost" onClick={() => pin()}>{t('跟随最新一轮', 'Follow latest request')}</Button>}
      <div className="vb-ctx-facts">
        <strong>{run.model || t('未知模型', 'Unknown model')}</strong>
        {current && <span>{t('本轮实际用量', 'Provider usage for this request')}</span>}
        {current && <span>{current.inputTokens == null && current.outputTokens == null ? t('未提供', 'Unavailable')
          : t('输入 ', 'In ') + count(current.inputTokens) + ' · ' + t('输出 ', 'Out ') + count(current.outputTokens)}</span>}
        <span>{duration(current ? current.durationMs : run.durationMs)}</span>
      </div>
      {sources && <div className="vb-ctx-facts">
        <span>{t('带入历史 ', 'History included ') + count(sources.historyMessages)}</span>
        <span>{t('排除历史 ', 'Excluded ') + count(sources.historyExcluded)}</span>
        <span>{t('可用工具 ', 'Available tools ') + count(sources.toolCount)}</span>
      </div>}
      {run.status === 'failed' && <p role="status" className="vb-error">{t('调用失败', 'Run failed')}</p>}
      {run.status === 'stopped' && <p role="status" className="vb-muted">{t('调用已停止', 'Run stopped')}</p>}
    </div>
    {pending ? <p role="status">{t('正在读取调用记录…', 'Loading run…')}</p>
      : current ? <Browser current={current} loading={loadedThrough != null && current.index > loadedThrough} />
      : <NoRounds status={run.status} />}
  </div>
}
