import { z } from 'zod'
import { UserError } from '../contracts/server.ts'
import { instant, localAt } from './time.ts'

const text = (length: number) => z.string().trim().min(1).max(length)
const id = text(160)
const version = z.int().positive()
const ref = z.strictObject({ id, version })
const zone = text(80).refine(value => {
  try {
    localAt(Date.now(), value)
    return true
  } catch { return false }
}, '请输入有效的时区名称，例如 Asia/Shanghai')
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).refine(value => {
  try {
    instant(value, 'UTC')
    return true
  } catch { return false }
}, '请选择有效日期和时间')
export const profileInput = z.strictObject({
  assistant: text(60), nickname: text(60), tone: text(200), instructions: z.string().trim().max(3000), autoMemory: z.boolean(),
})
const preferences = z.strictObject({ proactive: z.boolean(), quiet: z.boolean(), from: time, until: time, zone })
  .refine(p => !p.quiet || p.from !== p.until, '免打扰开始和结束时间需要不同')
export const skillInput = z.strictObject({ name: text(60), instructions: text(3000) })
const schedule = { start: date, zone, end: date.optional() }
const links = { skillId: id.optional(), memoryId: id.optional() }
export const planInput = z.strictObject({
  text: text(2000), mode: z.enum(['reminder', 'report', 'watch']), repeat: z.enum(['once', 'hourly', 'daily', 'weekly']),
  ...schedule, condition: text(600).optional(), ...links,
}).refine(p => p.mode !== 'watch' || (p.condition && p.end && p.repeat !== 'once'), '条件巡检需要检查条件、重复频率和截止时间')
  .refine(p => p.mode !== 'reminder' || (!p.skillId && !p.memoryId), '定时提醒只发送提醒文字')
  .refine(p => p.mode === 'watch' || !p.condition, '请选择条件巡检')
export const eventInput = z.strictObject({
  title: text(200), start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }), location: text(300).optional(),
}).refine(e => Date.parse(e.start) < Date.parse(e.end), '日程结束时间应晚于开始时间')
const edit = { previous: ref.optional() }
const goalInput = z.strictObject({
  text: text(200), ...schedule, ...links, repeat: z.enum(['hourly', 'daily', 'weekly']),
  steps: z.array(text(180).regex(/^.+$/, '每个步骤请写在一行内')).min(1).max(24)
    .refine(steps => new Set(steps).size === steps.length, '请区分重复的步骤'),
})
export const goalProposal = goalInput.extend(edit)
export const command = z.intersection(z.object({ requestId: id }), z.discriminatedUnion('action', [
  z.object({ action: z.literal('settings'), profile: profileInput, notifications: preferences, version: z.int().nonnegative() }),
  z.object({ action: z.literal('memory'), text: text(600), ...edit }),
  z.object({ action: z.literal('skill'), skill: skillInput, ...edit }),
  z.object({ action: z.literal('plan'), plan: planInput, ...edit }),
  z.object({ action: z.literal('goal'), goal: goalInput, ...edit }),
  z.object({ action: z.literal('goalStep'), target: ref, op: z.enum(['complete', 'block', 'unblock']), reason: text(300).optional() })
    .refine(cmd => (cmd.op === 'block') === !!cmd.reason, '标记阻塞时请填写原因'),
  z.object({ action: z.literal('calendar'), event: eventInput, ...edit }),
  z.object({ action: z.enum(['forget', 'deleteSkill', 'toggleSkill', 'approve', 'reject', 'cancelCard']), target: ref }),
  z.object({ action: z.literal('control'), target: ref, op: z.enum(['pause', 'resume', 'cancel', 'delete', 'run', 'stop']) }),
  z.object({ action: z.literal('claim'), target: ref, device: id }),
  z.object({ action: z.literal('receipt'), target: ref, device: id, receipt: text(600).optional() }),
  z.object({ action: z.literal('verify'), target: ref, written: z.boolean() }),
  z.object({ action: z.literal('retryDelivery'), id }),
]))
export type Command = z.infer<typeof command>
export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    const message = result.error.issues[0]?.message ?? ''
    throw new UserError(/[\u4e00-\u9fa5]/.test(message) ? message : '请检查必填内容、格式和长度')
  }
  return result.data
}
