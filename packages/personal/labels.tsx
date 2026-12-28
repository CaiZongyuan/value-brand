import { getLocale, t } from '../ui/i18n'
import { frequencies, modes, type Card, type Execution, type Plan } from './types.ts'

export const editorNames = () => ({
  memory: t('记忆', 'memory'), skill: t('技能', 'skill'), plan: t('任务', 'task'),
  goal: t('分步目标', 'step-by-step goal'), calendar: t('日历', 'event'),
})

export const frequencyNames = () => ({
  once: t(frequencies.once, 'Once'), hourly: t(frequencies.hourly, 'Hourly'),
  daily: t(frequencies.daily, 'Daily'), weekly: t(frequencies.weekly, 'Weekly'),
})

export const modeNames = () => ({
  reminder: t(modes.reminder, 'Reminder'), report: t(modes.report, 'Summary'), watch: t(modes.watch, 'Monitor'),
})

type Status = Card['state'] | Plan['status'] | Execution['status'] | NonNullable<Execution['delivery']>
export function statusName(status: Status) {
  return {
    pending: t('待确认', 'Needs approval'), waiting: t('等待设备', 'Waiting for phone'),
    writing: t('等待设备回执', 'Waiting for receipt'), unknown: t('结果待核对', 'Needs verification'),
    done: t('已完成', 'Completed'), rejected: t('已拒绝', 'Declined'), expired: t('已过期', 'Expired'),
    cancelled: t('已取消', 'Cancelled'), active: t('进行中', 'Active'), paused: t('已暂停', 'Paused'),
    completed: t('已完成', 'Completed'), failed: t('失败', 'Failed'), running: t('执行中', 'Running'),
    queued: t('排队中', 'Queued'), succeeded: t('已完成', 'Completed'), delivered: t('已送达', 'Delivered'),
    muted: t('仅应用内', 'In app only'),
  }[status]
}

export const destination = (messageId?: string) => messageId
  ? t('原私人话题', 'original private chat') : t('助手主对话', 'main assistant chat')

export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
export const stamp = (at: number | string, zone?: string) => new Date(at).toLocaleString(getLocale(), {
  timeZone: zone, dateStyle: 'medium', timeStyle: 'short',
})

// A plan's wall time is already in its selected zone. Format it without applying the device offset.
export const wallTime = (local: string) => stamp(local + 'Z', 'UTC')

const messages: Record<string, string> = {
  '请重新登录': 'Sign in again.',
  '离线': 'Offline',
  '暂时无法连接服务，请检查网络后重试': 'Check your connection and try again.',
  '操作未完成，请重试': 'Couldn’t complete the request. Try again.',
  '这条记录已更新，请刷新后再试': 'This record changed. Reopen it to review the latest version.',
  '找不到此记录': 'This record is no longer available.',
  '账号授权已失效': 'Your session has expired. Sign in again.',
  '原私人对话已失效': 'The original private chat is no longer available.',
  '请求已结束或过期': 'This request has closed or expired.',
  '请求编号已使用，请重新提交': 'Please submit again with a new request ID.',
  '请移除密码、验证码和访问凭据': 'Remove passwords, verification codes and access credentials.',
  '关联记忆已删除，请补充任务条件': 'The linked memory was deleted. Update the task requirements.',
  '关联记忆已更正，请确认后恢复': 'The linked memory changed. Review it before resuming.',
  '引用的记忆已更改': 'A memory used for this result changed.',
  '技能内容已更新，请检查后恢复': 'The skill was edited. Review it before resuming.',
  '关联技能已变更，请检查后恢复': 'The linked skill changed. Review it before resuming.',
  '请启用技能或更换关联技能': 'Enable the linked skill or choose another one.',
  '请检查必填内容、格式和长度': 'Check required fields, formats and text lengths.',
  '请输入有效的时区名称，例如 Asia/Shanghai': 'Enter a time zone such as Asia/Shanghai.',
  '免打扰开始和结束时间需要不同': 'Choose different start and end times for quiet hours.',
  '请选择有效日期和时间': 'Choose a valid date and time.',
  '请选择将来的时间': 'Choose a future start time.',
  '请选择将来的执行时间': 'Choose a future run time.',
  '该时刻已经执行过，请另选时间': 'This task already ran at that time. Choose another time.',
  '截止时间应晚于下次执行时间': 'The deadline must be after the next run.',
  '日程结束时间应晚于开始时间': 'The event must end after it starts.',
  '条件巡检需要检查条件、重复频率和截止时间': 'Set a condition, frequency and deadline for monitoring.',
  '目标进度或关联资料已变更，请重新预览': 'Progress or linked information changed. Preview the goal again.',
  '请至少列出两个具体步骤': 'Enter at least two steps.',
  '每个步骤请写在一行内': 'Enter one step per line.',
  '请区分重复的步骤': 'Give each step a different name.',
  '已完成的步骤会保留，请只填写剩余步骤': 'Completed steps are kept. Enter only the remaining steps.',
  '标记阻塞时请填写原因': 'Enter a reason for the blocker.',
  '目标已结束或授权已变更': 'The goal ended or its permissions changed.',
  '这项目标已结束': 'This goal has ended.',
  '请先解除这一步的阻塞': 'Unblock this step first.',
  '当前步骤未阻塞': 'This step is already unblocked.',
  '目标进度已更新': 'Goal progress updated.',
  '计划已修改': 'Schedule changed.',
  '计划已取消': 'Task cancelled.',
  '这项计划已结束': 'This task has ended.',
  '计划已结束或修改': 'The task ended or changed.',
  '已取消的计划无法修改': 'Cancelled tasks can’t be edited.',
  '任务正在执行中': 'This task is already running.',
  '已停止本次执行': 'Run stopped.',
  '本次执行已停止，请改期或立即执行': 'Run stopped. Reschedule or run now.',
  '已过截止时间': 'The deadline passed.',
  '未取得明确的条件判断，请检查巡检内容或稍后重试': 'Inconclusive check. Review the condition or try again later.',
  '助手未返回结果': 'The assistant returned no result.',
  '执行失败，请检查模型或资料是否可用': 'Run failed. Check the model and data sources.',
  '授权、记忆或技能已变更，请重新检查任务': 'Permissions, memories or skills changed. Review this task.',
  '没有可重试的投递': 'There is no failed delivery to retry.',
  '请检查计划是否有效': 'Check that the task is still valid.',
  '已过期或授权已变更': 'Expired or permissions changed.',
  '结果已保存，消息投递失败': 'Result saved. Message delivery failed.',
  '日历操作已失效': 'The calendar request is no longer valid.',
  '设备回执与操作不匹配': 'The device receipt doesn’t match this request.',
  '正在等待设备回执，请稍后核对': 'Waiting for the device receipt. Check again shortly.',
  '本人已核对手机日历': 'Verified on your phone',
  '本人核对后取消': 'Cancelled after verification',
  '请先完成日历授权': 'Finish granting calendar access first.',
  '请在系统设置中允许读取和写入日历后重试': 'Allow calendar read and write access in system settings, then retry.',
  '登录状态已改变，请重新确认日程': 'Your session changed. Confirm the event again.',
  '日程确认已过期': 'Event approval expired.',
  '日程确认已过期，请重新确认': 'Event approval expired. Confirm again.',
  '请检查日程编号、标题与起止时间': 'Check the event ID, title and times.',
  '请登录后重新确认日程': 'Sign in to confirm this event again.',
  '系统拒绝访问日历，请检查读写权限并核对日程': 'Calendar access denied. Check permissions and verify the event.',
  '暂时无法核实日历，请核对日程后重试': 'Couldn’t check the calendar. Verify the event before retrying.',
  '原操作结果待核对，请检查 Vivian 本机日历，避免重复添加': 'Check the Vivian calendar on your phone before adding this event again.',
  '同一操作的日程内容已改变，请重新确认': 'The event details changed. Confirm the new details.',
  '无法创建本机日历': 'Couldn’t create the device calendar.',
}

export function feedback(message: string) {
  return t(message, Object.hasOwn(messages, message) ? messages[message] : message)
}

export function receiptLabel(value: string) {
  const local = /^Vivian 本机日历 · 日程 #(\d+)$/.exec(value)
  return local ? t(value, 'Local Vivian calendar · Event #' + local[1]) : feedback(value)
}
