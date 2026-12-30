import type { ConversationRun } from '../contracts/agent'
import { Button } from '../ui/controls'
import { t } from '../ui/i18n'
import { RefreshCw } from '../ui/icons'
import { DisplayButton } from './index'
import { count, windowPercent } from './format'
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
  const capacity = latest?.contextWindow ?? 0
  const percent = usage && windowPercent(usage.used, capacity)
  const ratio = usage?.fraction ?? 0
  const tokens = usage && count(usage.used) + (capacity > 0 ? ' / ' + count(capacity) : '')
  const description = tokens ? t('上下文估算 ', 'Estimated context ') + tokens + t(' Token', ' tokens')
    : loading ? t('正在读取上下文…', 'Loading context…') : undefined
  return <div className="vb-conversation-bar">
    {open && <Button variant="ghost" aria-haspopup="dialog" className="vb-context-trigger" onClick={open}
      title={description} aria-description={description} aria-label={t('上下文管理', 'Manage context')} aria-busy={loading}>
      <span className="vb-window-ring" aria-hidden="true" data-full={ratio >= .85 || undefined}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}>
          <circle cx={12} cy={12} r={9} opacity={.2} />
          <circle cx={12} cy={12} r={9} pathLength="100" strokeDasharray={Math.min(100, ratio * 100) + ' 100'} transform="rotate(-90 12 12)" />
        </svg>
      </span>
      <span className="vb-window-label">{t('上下文', 'Context')}</span>
      {tokens && <span className="vb-window-value">≈ {percent || tokens + t(' Token', ' tokens')}</span>}
      {percent && <span className="vb-window-tokens">{tokens}</span>}
    </Button>}
    {error && <Button variant="ghost" aria-label={t('重新读取调用', 'Reload activity')} onClick={retry}><RefreshCw size={16} /></Button>}
    <DisplayButton />
  </div>
}
