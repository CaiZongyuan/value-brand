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

const errors: Record<string, string> = {
  '暂时无法连接服务，请检查网络后重试': 'Check your connection and try again.',
  '社群服务已停用。': 'Community services are disabled.',
  '请重新登录。': 'Please sign in again.',
  '仅管理员可访问。': 'Administrator access required.',
  '提交内容不完整或格式有误，请检查后重试。': 'Check the required fields and try again.',
  '请选择有效的会员和顾问。': 'Choose an active member and advisor.',
  '请选择有效的账号。': 'Choose an active account.',
  '请指定可见分组。': 'Choose a group that can see this content.',
  '请设置未来的活动时间。': 'Choose a future start time.',
  '签到人数不能超过报名人数。': 'Check-ins cannot exceed registrations.',
  '统计月份请使用 YYYY-MM 格式。': 'Enter a month in YYYY-MM format.',
  '内容已更新，请重新查看后再提交。': 'The content changed. Reopen it to review the latest version.',
  '活动已开始或已下架。': 'The event has started or is no longer available.',
  '预约已变更，请核对当前人数。': 'The booking changed. Check the current seat count.',
  '剩余席位不足，请调整人数。': 'Too few seats left. Reduce your party size.',
  '转交内容已变化，请重新预览。': 'The request changed. Review it again.',
  '专属顾问已变更，请重新确认收件人。': 'Your advisor changed. Review the recipient again.',
  '附件已变更，请重新选择。': 'An attachment changed. Select the files again.',
  '转交内容较长，请精简摘要或减少引用。': 'Shorten the summary or remove some quotes.',
  '服务请求不可用。': 'This request is no longer available.',
  '请求进度已变化，请重新查看。': 'The request changed. Review its latest status.',
  '会员已停用。': 'This member account is inactive.',
  '回复正在发送，请先核对会话。': 'A reply is being sent. Check the conversation first.',
  '该版本已确认其他回复，请核对会话。': 'Another reply was confirmed. Check the conversation.',
}

export function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  return t(message || '操作未完成，请重试。', errors[message] ?? 'Something went wrong. Try again.')
}
