import { Meter, MeterValue } from '@ui-sdk/react/meter'
import { getLocale } from '../ui/i18n'
import './usage-ring.css'

// When both limits apply, the one closest to exhaustion determines available usage.
export function usagePercent(tokens: number | null, budget: number | null | undefined, usedTokens: number, usedMicros = 0) {
  if (budget === 0 || tokens === 0) return 0
  if (budget == null && tokens == null) return null
  const amount = budget == null ? 0 : (usedMicros * 100) / budget
  const count = tokens == null ? 0 : (usedTokens * 100) / tokens
  const percent = Math.max(amount, count)
  return percent < 1 ? percent : Math.min(100, Math.floor(percent))
}

export function UsageRing({ percent, label }: { percent: number; label: string }) {
  const reading = percent > 0 && percent < 1 ? '<1%' : percent.toLocaleString(getLocale()) + '%'
  return <Meter className="vb-usage-ring" data-ui-round="" value={percent} aria-label={label} getValueLabel={() => reading}>
    <MeterValue>{() => reading}</MeterValue>
  </Meter>
}
