import type { Reasoning } from '../contracts/agent'
import { getLocale, t } from '../ui/i18n'

export function intensity(level: Reasoning) {
  return {
    off: t('不思考', 'Off'), minimal: t('极低', 'Minimal'), low: t('低', 'Low'), medium: t('中', 'Medium'),
    high: t('高', 'High'), xhigh: t('极高', 'Extra high'), max: t('最高', 'Max'),
  }[level]
}

export function count(value: number | null) {
  return value == null ? t('未提供', 'Unavailable') : value.toLocaleString(getLocale())
}

export function duration(ms: number | null) {
  if (ms == null) return t('未提供', 'Unavailable')
  const seconds = ms >= 1000
  return (seconds ? ms / 1000 : ms).toLocaleString(getLocale(), {
    style: 'unit', unit: seconds ? 'second' : 'millisecond', maximumFractionDigits: 2,
  })
}
