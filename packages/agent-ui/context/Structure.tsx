import { useState } from 'react'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import type { ContextItem, ModelRound, PromptSources } from '../../contracts/agent'
import { BookOpen, ListChecks } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count } from '../format'
import { toolLabel } from '../tools'

type Kind = ContextItem['kind']

export function Structure({ items, toolNames }: Pick<ModelRound, 'items' | 'toolNames'>) {
  const [filter, setFilter] = useState<Kind | 'all'>('all')
  const [order, setOrder] = useState<'position' | 'size'>('position')
  if (!items?.length) return <>
    <p className="vb-muted">{t('这轮没有记录结构明细。', 'Item details are unavailable for this request.')}</p>
    {!!toolNames.length && <p className="vb-muted">{t('可用工具 · ', 'Available tools · ')}{toolNames.map(toolLabel).join(t('、', ', '))}</p>}
  </>
  const labels = {
    instructions: t('指令', 'Instructions'), toolSchema: t('工具定义', 'Tool definitions'), user: t('用户消息', 'User messages'),
    assistant: t('助手消息', 'Assistant messages'), toolResult: t('工具返回', 'Tool results'), input: t('本次输入', 'Current input'),
    toolCall: t('工具调用', 'Tool calls'),
  }
  const sizes = new Map<Kind, number>()
  const rows = items.map((item, index) => {
    sizes.set(item.kind, (sizes.get(item.kind) ?? 0) + item.tokens)
    return { item, position: index + 1 }
  })
  const visible = rows.filter(({ item }) => filter === 'all' || filter === item.kind)
  if (order === 'size') visible.sort((a, b) => b.item.tokens - a.item.tokens)
  const largest = Math.max(1, ...visible.map(row => row.item.tokens))
  return (
    <section className="vb-ctx-stack">
      <div className="vb-agent-pair">
        <h3><ListChecks size={17} />{t('结构浏览器', 'Context items')}</h3>
        <RadioGroup<'position' | 'size'> aria-label={t('结构排序', 'Item order')} className="vb-segments vb-ctx-modes"
          value={order} onValueChange={next => next && setOrder(next)}>
          <Radio value="position">{t('请求顺序', 'Position')}</Radio>
          <Radio value="size">{t('大小', 'Size')}</Radio>
        </RadioGroup>
      </div>
      <RadioGroup<Kind | 'all'> className="vb-ctx-filters" aria-label={t('按类别筛选', 'Filter by category')}
        value={filter} onValueChange={next => next && setFilter(next)}>
        <Radio value="all">{t('全部', 'All')}</Radio>
        {Array.from(sizes, ([kind, tokens]) => <Radio key={kind} value={kind}>{labels[kind]} · {count(tokens)}</Radio>)}
      </RadioGroup>
      <div className="vb-agent-pair">
        <span>{t('请求位置 · 类别', 'Position · category')}</span>
        <span>{t('估算 Token', 'Est. tokens')}</span>
      </div>
      <ol className="vb-ctx-items" tabIndex={0} aria-label={t('请求结构', 'Request items')}>
        {visible.map(({ position, item }) => {
          const tool = item.kind === 'toolSchema' || item.kind === 'toolResult' || item.kind === 'toolCall'
          return <li key={position}>
            <span className="vb-muted">#{position}</span>
            <span>{labels[item.kind]}{tool && item.name && ' · ' + toolLabel(item.name)}
              {item.count != null && item.count > 1 && ' × ' + count(item.count)}</span>
            <strong>{count(item.tokens)}</strong>
            <span className="vb-ctx-track" aria-hidden="true"><span style={{ width: item.tokens / largest * 100 + '%' }} /></span>
          </li>
        })}
      </ol>
    </section>
  )
}

export function Sources({ sources }: { sources: PromptSources }) {
  return (
    <section className="vb-ctx-stack">
      <h3><BookOpen size={17} />{t('本次调用的来源', 'Sources for this run')}</h3>
      <dl className="vb-ctx-grid">
        <div><dt>{t('带入历史', 'History included')}</dt><dd>{count(sources.historyMessages)}</dd></div>
        <div><dt>{t('排除历史', 'History excluded')}</dt><dd>{count(sources.historyExcluded)}</dd></div>
        <div><dt>{t('附件', 'Attachments')}</dt><dd>{count(sources.attachments)}</dd></div>
        <div><dt>{t('可用工具', 'Available tools')}</dt><dd>{count(sources.toolCount)}</dd></div>
        {sources.memoryEnabled != null && <div><dt>{t('记忆召回与写入', 'Memory access')}</dt>
          <dd>{sources.memoryEnabled ? t('开启', 'Enabled') : t('暂停', 'Paused')}</dd></div>}
        {sources.memoryCount != null && <div><dt>{t('带入记忆', 'Memories')}</dt><dd>{count(sources.memoryCount)}</dd></div>}
        {sources.skillCount != null && <div><dt>{t('技能', 'Skills')}</dt><dd>{count(sources.skillCount)}</dd></div>}
        {sources.goalCount != null && <div><dt>{t('目标', 'Goals')}</dt><dd>{count(sources.goalCount)}</dd></div>}
      </dl>
    </section>
  )
}
