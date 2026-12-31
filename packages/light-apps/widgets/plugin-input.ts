import { widgetLimits } from './types.ts'

export function externalInput(name: string, input: string) {
  if (input.length > widgetLimits.request || (name !== 'web' && name !== 'mcp')) return
  if (name === 'web' && /^https:\/\//i.test(input)) return { name: 'read_webpage', args: { url: input } }
  try {
    const args = JSON.parse(input)
    if (!args || typeof args !== 'object' || Array.isArray(args)) return
    if (name === 'web') return { name: 'web_search', args: args as Record<string, unknown> }
    return { name: Object.hasOwn(args, 'arguments') ? 'mcp_query' : 'mcp_list', args: args as Record<string, unknown> }
  } catch {
    return
  }
}
