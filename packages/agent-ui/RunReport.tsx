import { useState } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import type { RunInsights } from '../contracts/agent'
import { ChevronDown } from '../ui/icons'
import { t } from '../ui/i18n'
import { count, duration, intensity } from './format'
import { ToolProgress } from './tools'
import { localizeError } from '../ui/errors'
import { Composition, Requests } from './context/Requests'

export function runStatus(status: RunInsights['status']) {
  return {
    running: t('运行中', 'Running'), succeeded: t('已完成', 'Completed'),
    stopped: t('已停止', 'Stopped'), failed: t('调用失败', 'Failed'),
  }[status]
}

export function RunSummary({ run }: { run: RunInsights }) {
  return (
    <>
      <section className="vb-run-overview">
        <div className="vb-agent-pair">
          <h3>{run.model || t('未知模型', 'Unknown model')} · {t('思考强度 ', 'Reasoning effort ')}{intensity(run.reasoning)}</h3>
          <strong role="status" data-run={run.status}>{runStatus(run.status)}</strong>
        </div>
        {run.summary && <p>{localizeError(run.summary)}</p>}
        {run.runtime && <div className="vb-agent-pair">
          <span>{t('执行位置', 'Execution')}</span>
          <strong>{{ server: t('服务器', 'Server'), device: t('设备', 'Device'), handoff: t('服务器接续', 'Server handoff') }[run.runtime]}</strong>
        </div>}
        {run.errorCode && <p className="vb-error">{t('错误代码 ', 'Error code ')}{run.errorCode}</p>}
        <dl className="vb-run-metrics">
          <div><dt>{t('首字耗时', 'First token')}</dt><dd>{duration(run.firstTokenMs)}</dd></div>
          <div><dt>{t('总耗时', 'Duration')}</dt><dd>{duration(run.durationMs)}</dd></div>
        </dl>
      </section>
      <section>
        <h3>{t('供应商实际用量 · 整次调用', 'Provider usage · entire run')}</h3>
        <dl className="vb-run-metrics">
          <div><dt>{t('输入 Token', 'Input tokens')}</dt><dd>{count(run.inputTokens)}</dd></div>
          <div><dt>{t('输出 Token', 'Output tokens')}</dt><dd>{count(run.outputTokens)}</dd></div>
          <div><dt>{t('Token 合计', 'Total tokens')}</dt><dd>{count(run.totalTokens)}</dd></div>
        </dl>
      </section>
    </>
  )
}

export default function RunReport({ run }: { run: RunInsights }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <RunSummary run={run} />
      {(!open || !run.rounds?.length) && <Composition context={run.rounds?.at(-1)?.context ?? run.context} contextWindow={run.contextWindow} />}
      {!!run.rounds?.length && <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="vb-ctx-expand" data-ui-button="outline">
          {t('分轮详情', 'Request details')} · {count(run.rounds.length)}<ChevronDown size={16} />
        </CollapsibleTrigger>
        <CollapsiblePanel><Requests run={run} /></CollapsiblePanel>
      </Collapsible>}
      {!!run.tools.length && (
        <section>
          <h3>{t('工具步骤', 'Tool steps')}</h3>
          <ToolProgress steps={run.tools} detailed />
        </section>
      )}
    </>
  )
}
