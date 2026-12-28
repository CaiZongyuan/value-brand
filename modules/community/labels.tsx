import { localizeError } from '../../packages/ui/errors'
import { getLocale, t } from '../../packages/ui/i18n'
import { timeZone, type Ticket } from './model.ts'

export function dateLabel(time: number) {
  return new Date(time).toLocaleString(getLocale(), {
    month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone,
  })
}

export function dayLabel(date: string) {
  return new Date(date).toLocaleDateString(getLocale(), { dateStyle: 'medium', timeZone })
}

export function number(value: number) {
  return value.toLocaleString(getLocale())
}

export function percentage(rate: number) {
  return new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 2 }).format(rate)
}

export function statusLabel(value: Ticket['status']) {
  return t(value, { 待接手: 'Awaiting pickup', 跟进中: 'In progress', 已办结: 'Resolved' }[value])
}

export function errorMessage(error: unknown) {
  return error instanceof Error && error.message ? localizeError(error.message) : t('操作未完成，请重试。', 'Something went wrong. Try again.')
}
