import * as z from 'zod/mini'
import { validateCopy, type Part } from '../projects/sync-contract.ts'
import { stateSchema, versions } from './store.ts'
import { widgetLimits } from './types.ts'

export const widgetPrefix = 'widget:'
export const widgetKey = (id: string) => widgetPrefix + id
export const syncedWidgetId = (key: string) => key.startsWith(widgetPrefix) ? key.slice(widgetPrefix.length) : undefined

const project = z.strictObject({ versions })
const data = z.strictObject({ state: stateSchema })
const history = z.strictObject({ requests: z.array(z.strictObject({
  version: z.int().check(z.positive()), createdAt: z.int().check(z.nonnegative()),
  request: z.string().check(z.maxLength(widgetLimits.request)),
})).check(z.maxLength(widgetLimits.versions)) })
export type WidgetSnapshot = z.infer<typeof project> | z.infer<typeof data> | z.infer<typeof history>

export function parseWidgetSnapshot(part: Part, raw: unknown): WidgetSnapshot {
  if (part === 'data') return validateCopy(data.parse(raw))
  if (part === 'development') return validateCopy(history.parse(raw))
  const value = project.parse(raw)
  if (value.versions.some(item => item.request)) throw new Error('修改需求须单独同步。')
  return validateCopy(value)
}
