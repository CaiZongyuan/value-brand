import type { ContextItem, ContextUsage, Reasoning } from '../contracts/agent'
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

export function estimate(context: ContextUsage) {
  return context.instructions + context.history + context.input + context.tools
}

export function windowPercent(used: number, capacity: number) {
  if (capacity <= 0) return null
  const fraction = used / capacity
  const options = { style: 'percent', maximumFractionDigits: 1 } as const
  if (fraction > 0 && fraction < .001) return '<' + (.001).toLocaleString(getLocale(), options)
  return fraction.toLocaleString(getLocale(), options)
}

export function signed(value: number) {
  return (value > 0 ? '+' : '') + count(value)
}

export function visibleBody(item: ContextItem) {
  const body = !item.withheld && typeof item.body === 'string' ? item.body : undefined
  const note = item.withheld ? t('内容受保护', 'Protected content')
    : item.truncated ? t('已截断', 'Truncated')
    : body == null ? t('未采集正文', 'Body not recorded')
    : !body.trim() ? t('正文为空', 'Empty body') : undefined
  return { body, note }
}

export function duration(ms: number | null) {
  if (ms == null) return t('未提供', 'Unavailable')
  const seconds = ms >= 1000
  return (seconds ? ms / 1000 : ms).toLocaleString(getLocale(), {
    style: 'unit', unit: seconds ? 'second' : 'millisecond', maximumFractionDigits: 2,
  })
}
