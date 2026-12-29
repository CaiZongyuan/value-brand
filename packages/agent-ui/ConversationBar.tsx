import type { ConversationRun } from '../contracts/agent'
import { Button } from '../ui/controls'
import { getLocale, t } from '../ui/i18n'
import { RefreshCw } from '../ui/icons'
import { DisplayButton } from './index'
import { count } from './format'
import { windowUsage } from './conversation-insights'

type BarProps = {
  latest?: ConversationRun
  open?: () => void
  retry: () => void
  error: boolean
  loading: boolean
}

export function ConversationBar({ latest, open, retry, error, loading }: BarProps) {
  const usage = latest && windowUsage(latest)
  const ratio = usage?.fraction
  const percent = ratio == null ? null : ratio.toLocaleString(getLocale(), { style: 'percent', maximumFractionDigits: 1 })
  const description = latest && usage ? t('本次上下文估算 ', 'Estimated context ') + count(usage.used) + ' / ' + count(latest.contextWindow) : undefined
  return <div className="vb-conversation-bar">
    {open && <Button variant="ghost" aria-haspopup="dialog" className="vb-context-trigger" onClick={open}
      title={description} aria-label={t('上下文管理', 'Manage context')} aria-busy={loading}>
      <span className="vb-window-ring" aria-hidden="true" data-full={ratio != null && ratio >= .85 || undefined}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}>
          <circle cx={12} cy={12} r={9} opacity={.2} />
          <circle cx={12} cy={12} r={9} pathLength="100" strokeDasharray={Math.min(100, Math.max(0, (ratio ?? 0) * 100)) + ' 100'} transform="rotate(-90 12 12)" />
        </svg>
      </span>
      {t('上下文', 'Context')}
      {percent && <span className="vb-window-value">≈ {percent}</span>}
    </Button>}
    {error && <Button variant="ghost" aria-label={t('重新读取调用', 'Reload activity')} onClick={retry}><RefreshCw size={16} /></Button>}
    <DisplayButton />
  </div>
}
