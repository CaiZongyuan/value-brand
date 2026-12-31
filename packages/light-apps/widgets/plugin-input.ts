import { z } from 'zod'
import { widgetLimits } from './types.ts'

export const pluginBase = '/api/light-apps/plugins'

const query = z.strictObject({
  tool: z.string().regex(/^[\w.-]{1,64}$/),
  arguments: z.record(z.string().regex(/^[a-zA-Z][\w-]{0,39}$/), z.union([z.string().max(500), z.number(), z.boolean()])),
})

export function mcpInput(input: string) {
  if (input.length > widgetLimits.request) return
  try {
    const parsed = query.safeParse(JSON.parse(input))
    if (parsed.success && Object.keys(parsed.data.arguments).length <= 16) return parsed.data
  } catch {
    return
  }
}

export function webInput(input: string) {
  if (input.length > widgetLimits.request || !/^https:\/\//i.test(input) || /[\s\\#]/.test(input)) return
  try {
    const url = new URL(input)
    if (!url.port && !url.username && !url.password && url.href.length <= widgetLimits.request) return url.href
  } catch {
    return
  }
}
