import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter'
import type { RunInsights } from '../contracts/agent'
import { getLocale, t } from '../ui/i18n'
import { count, duration, intensity } from './format'
import { ToolProgress } from './tools'
import { localizeError } from '../ui/errors'

function Composition({ context, contextWindow }: Pick<RunInsights, 'context' | 'contextWindow'>) {
  const labels = {
    instructions: t('指令', 'Instructions'), history: t('历史消息', 'History'),
    input: t('本次输入', 'Current input'), tools: t('工具', 'Tools'),
  }
  const parts = Object.keys(labels) as (keyof typeof labels)[]
  const used = parts.reduce((sum, key) => sum + context[key], 0)
  const label = t('上下文组成（估算）', 'Context breakdown (estimated)')
  const percent = contextWindow > 0
    ? (used / contextWindow).toLocaleString(getLocale(), { style: 'percent', maximumFractionDigits: 1 })
    : null
  const ratio = count(used) + (contextWindow > 0 ? ' / ' + count(contextWindow) : '') + t(' Token', ' tokens')
  return (
    <section className="vb-run-context">
      <div className="vb-agent-pair"><h3>{label}</h3><strong>{percent}</strong></div>
      <p>{ratio}</p>
      {contextWindow > 0 && (
        <Meter aria-label={label} max={contextWindow} value={used} getValueLabel={() => ratio}>
          <MeterTrack><MeterIndicator /></MeterTrack>
        </Meter>
      )}
      {used > 0 && <div className="vb-context-share" aria-hidden="true">
        {parts.map(key => <span key={key} data-part={key} style={{ flexGrow: context[key] }} />)}
      </div>}
      <dl>{parts.map(key => (
        <div key={key} data-part={key}>
          <dt>{labels[key]}</dt><dd>{count(context[key])}</dd>
        </div>
      ))}</dl>
    </section>
  )
}

export default function RunReport({ run }: { run: RunInsights }) {
  const status = {
    running: t('运行中', 'Running'), succeeded: t('已完成', 'Completed'),
    stopped: t('已停止', 'Stopped'), failed: t('调用失败', 'Failed'),
  }
  return (
    <>
      <section className="vb-run-overview">
        <div className="vb-agent-pair">
          <h3>{run.model} · {t('思考强度 ', 'Reasoning effort ')}{intensity(run.reasoning)}</h3>
          <strong role="status" data-run={run.status}>{status[run.status]}</strong>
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
      <dl className="vb-run-metrics">
        <div><dt>{t('输入 Token', 'Input tokens')}</dt><dd>{count(run.inputTokens)}</dd></div>
        <div><dt>{t('输出 Token', 'Output tokens')}</dt><dd>{count(run.outputTokens)}</dd></div>
        <div><dt>{t('Token 合计', 'Total tokens')}</dt><dd>{count(run.totalTokens)}</dd></div>
      </dl>
      <Composition context={run.context} contextWindow={run.contextWindow} />
      {!!run.tools.length && (
        <section>
          <h3>{t('工具步骤', 'Tool steps')}</h3>
          <ToolProgress steps={run.tools} detailed />
        </section>
      )}
    </>
  )
}
