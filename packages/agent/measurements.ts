import { getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { ContextItem, ContextUsage, PromptSources, ToolInsight } from '../contracts/agent.ts'
import type { Run } from '../contracts/server.ts'
import { publicUrl, serverSecrets } from '../files/network.ts'
import { personalRun, recentHistory } from './context.ts'

export function estimate(value: unknown) {
  return Math.ceil(Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value)) / 3)
}

export function measureContext({ messages }: Pick<TranscriptContext, 'messages'>, priorTools: string[]) {
  const instructions = estimate(getCurrentSystemPrompt(messages))
  const context: ContextUsage = { instructions, history: 0, input: 0, tools: 0 }
  const items: ContextItem[] = [{ kind: 'instructions', tokens: instructions }]
  const tools = getCurrentTools(messages)
  const toolNames = tools.map(tool => tool.name)
  for (const tool of tools) {
    const tokens = estimate(tool)
    context.tools += tokens
    items.push({ kind: 'toolSchema', name: tool.name, tokens })
  }
  const input = messages.findLastIndex(item => item.role === 'user')
  for (const [index, item] of messages.entries()) {
    if (item.role === 'system') continue
    const tokens = item.role === 'assistant'
      ? estimate(item.content.filter(block => block.type !== 'thinking'))
      : estimate(item.content)
    if (index === input) {
      context.input += tokens
      items.push({ kind: 'input', tokens })
    } else if (item.role === 'toolResult') {
      context.tools += tokens
      // Pi can also return an error for an arbitrary name invented by the model.
      const name = toolNames.includes(item.toolName) || priorTools.includes(item.toolName) ? item.toolName : undefined
      items.push({ kind: 'toolResult', name, tokens })
    } else {
      context.history += tokens
      items.push({ kind: item.role, tokens })
    }
  }
  return { context, items, toolNames }
}

export function promptSources(run: Run, items: ContextItem[], toolCount: number): PromptSources {
  const personal = personalRun(run)
  const sources = personal ? run.personalSources : undefined
  const historyMessages = items.filter(item => item.kind === 'user' || item.kind === 'assistant').length
  const history = recentHistory(run)
  const included = history.slice(0, historyMessages).filter(message => message.sender.id !== run.agent.id)
  const attachments = new Set([...included, run.source].flatMap(message => message.attachments?.map(file => file.id) ?? []))
  return {
    historyMessages,
    historyExcluded: (run.historyExcluded ?? 0) + Math.max(0, history.length - historyMessages),
    attachments: attachments.size,
    memoryCount: sources?.memoryCount,
    skillCount: sources?.skillCount,
    goalCount: sources?.goalCount,
    memoryEnabled: personal ? run.contextPolicy?.memoryEnabled : undefined,
    toolCount,
  }
}

export function publicDomain(value: unknown) {
  if (typeof value !== 'string') return
  try {
    const host = publicUrl(value).hostname.replace(/\.$/, '')
    if (host.length <= 253 && /^(?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}$/.test(host)) return host
  } catch {
    // A bad or private source must not prevent settling a completed tool.
  }
}

export type ToolMeasurements = Pick<ToolInsight, 'inputBytes' | 'outputBytes' | 'resultCount' | 'domains'>

export function measureTool(name: string, args: unknown, output?: string, failed?: boolean): ToolMeasurements {
  const data: ToolMeasurements = { inputBytes: Buffer.byteLength(JSON.stringify(args)) }
  if (output === undefined) return data
  data.outputBytes = Buffer.byteLength(output)
  if (failed || (name !== 'web_search' && name !== 'read_webpage')) return data
  try {
    const result = JSON.parse(output)
    const domains = new Set<string>()
    if (name === 'web_search' && Array.isArray(result?.results)) {
      data.resultCount = result.results.length
      for (const entry of result.results) {
        const host = publicDomain(entry?.url)
        if (host) domains.add(host)
      }
    } else if (name === 'read_webpage') {
      const host = publicDomain(result?.source)
      if (host) domains.add(host)
    }
    if (domains.size) data.domains = [...domains].slice(0, 5)
  } catch {
    // Non-JSON results still have measured byte counts.
  }
  return data
}

const reasoningItem = z.object({ type: z.literal('reasoning'), summary: z.array(z.unknown()) })
const summaryText = z.object({ type: z.literal('summary_text'), text: z.string() })
const responseEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('response.output_item.done'), item: z.unknown() }),
  z.object({ type: z.literal('response.completed'), response: z.object({ output: z.array(z.unknown()) }) }),
])

// Read only provider-labelled summary parts, before Pi combines them with private reasoning.
export function responseSummary(event: unknown, transcript: TranscriptContext, apiKey?: string) {
  if (!event || typeof event !== 'object' || !('type' in event) ||
    (event.type !== 'response.output_item.done' && event.type !== 'response.completed')) return
  const parsed = responseEvent.safeParse(event).data
  if (!parsed) return
  const items = parsed.type === 'response.completed' ? parsed.response.output : [parsed.item]
  const parts: string[] = []
  for (const item of items) {
    for (const part of reasoningItem.safeParse(item).data?.summary ?? []) {
      const text = summaryText.safeParse(part).data?.text
      if (text) parts.push(text)
    }
  }
  const summary = safeSummary(parts.join(' '), apiKey)
  if (!summary) return
  const instructions = getCurrentSystemPrompt(transcript.messages)
  if (instructions.includes(summary) || instructions.split('\n').some(line => line.length >= 4 && summary.includes(line))) return
  return summary
}

export function safeSummary(text: string, apiKey?: string) {
  const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
  if (!clean || [apiKey, ...serverSecrets()].some(secret => secret && clean.includes(secret))) return
  if (/https?:|[<>@\\/{}]|\b(?:bearer|authorization|cookie|password|secret|token|signature|api[_ -]?key|system prompt)\b|sk-|\d{7}|[\w\p{L}]\.[a-z0-9]{2,}\b/iu.test(clean)) return
  if (/密钥|密码|令牌|凭据|提示词|私有备注|私人备注|心率|血压|血氧|步数|健康数据/.test(clean)) return
  return Array.from(clean).slice(0, 480).join('')
}
