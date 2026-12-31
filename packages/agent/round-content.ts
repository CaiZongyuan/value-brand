import { getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Message } from '@earendil-works/pi-ai'
import type { ContextItem, ModelRound } from '../contracts/agent.ts'
import { replyBody } from '../contracts/reply.ts'
import { serverSecrets } from '../files/network.ts'
import { estimate } from './measurements.ts'

export type Thinking = Pick<ModelRound, 'thinkingText' | 'thinkingTruncated' | 'thinkingWithheld'>

// A tool can put arbitrary data into an otherwise ordinary assistant answer in the following round.
const protectedTools = new Set([
  'device_notes', 'health_today', 'calendar_busy', 'folder_read', 'folder_list', 'read_attachment',
  'personal_memory', 'create_document', 'create_image', 'mcp_query', 'codemode',
  'community_appointment', 'linux_shell', 'linux_python',
])
const credential = /(?:\bbearer\s+\S+|\bsk-[\w-]{10,}|(?:\b(?:api[_-]?key|password|access[_-]?token|refresh[_-]?token|authorization|cookie|signature|secret|token)\b|密码|密钥|令牌)["']?\s*[:=：]\s*["']?\S+|https?:\/\/[^\s/?#]+@)/i
const privateData = /(?:心率|血压|血氧|步数|血糖|heart rate|blood pressure|steps today).{0,15}\d|\d{2,6}\s*(?:步|bpm|mmHg)|(?:私人备注|私有备注|private note)\s*[:：]/iu

function restricted(text: string, key?: string) {
  return credential.test(text) || privateData.test(text) || [key, ...serverSecrets()].some(value => value && text.includes(value))
}

function clipped(text: string, limit: number) {
  if (text.length <= limit) return text
  const end = text.charCodeAt(limit - 1)
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit)
}

// The only text source here is the provider's non-redacted display block. Responses summaries
// use the separate summary_text path. Replay signatures and encrypted parts are never serialized.
export function visibleThinking(message: AssistantMessage, blocked: boolean, key?: string): Thinking {
  if (message.api !== 'openai-completions' && message.api !== 'anthropic-messages') return {}
  const blocks = message.content.filter(part => part.type === 'thinking')
  if (!blocks.length) return {}
  if (blocked || blocks.some(block => block.redacted)) return { thinkingWithheld: true }
  const text = blocks.map(block => block.thinking).join('\n\n').trim()
  if (!text) return {}
  if (restricted(text, key)) return { thinkingWithheld: true }
  const thinkingText = clipped(text, 24576)
  return { thinkingText, ...(text !== thinkingText && { thinkingTruncated: true }) }
}

function instructionText(messages: Message[], key?: string) {
  const prompt = getCurrentSystemPrompt(messages)
  // These lines combine a real instruction with a private data set. Retain the instruction itself.
  return prompt.split('\n').map(line => {
    if (line.startsWith('长期偏好只参考有效记忆') || line.startsWith('本话题附件（文件名仅为数据）')) {
      return line.replace(/\[\{.*$/, '[…]')
    }
    return restricted(line, key) ? '[…]' : line
  }).join('\n')
}

function withBody(item: ContextItem, text: string, key?: string, blocked = false): ContextItem {
  if (blocked || restricted(text, key)) return { ...item, withheld: true }
  const body = clipped(text, item.kind === 'instructions' ? 32768 : 16384)
  return { ...item, body, ...(text !== body && { truncated: true }) }
}

function pretty(value: unknown) {
  return JSON.stringify(value, null, 2)
}

function assistantItems(message: AssistantMessage, tools: Set<string>, blocked: boolean, key?: string) {
  const items: ContextItem[] = []
  for (const part of message.content) {
    if (part.type === 'toolCall') {
      const name = tools.has(part.name) ? part.name : undefined
      items.push(withBody({ kind: 'toolCall', name, tokens: estimate(part) }, pretty(part.arguments), key,
        blocked || !name || protectedTools.has(name) || !!part.argumentsError))
    } else if (part.type === 'text' && part.text.trim()) {
      items.push(withBody({ kind: 'assistant', tokens: estimate(part) }, replyBody(part.text), key, blocked))
    }
  }
  return items
}

export function requestContent(messages: Message[], items: ContextItem[], key?: string) {
  const tools = getCurrentTools(messages)
  const names = new Set(tools.map(tool => tool.name))
  const result = [withBody(items[0], instructionText(messages, key), key)]
  for (const [index, tool] of tools.entries()) {
    const { name, description, parameters } = tool
    result.push(withBody(items[index + 1], pretty({ name, description, parameters }), key))
  }
  let index = tools.length + 1
  let blocked = false
  for (const message of messages) {
    if (message.role === 'system') continue
    const item = items[index++]
    if (message.role === 'assistant') {
      const parts = assistantItems(message, names, blocked, key)
      // Preserve the request's token estimate, including array framing, when splitting a message into calls.
      if (parts.length) {
        parts[0].tokens = Math.max(0, item.tokens - parts.slice(1).reduce((sum, part) => sum + part.tokens, 0))
        result.push(...parts)
      } else result.push({ ...item, withheld: true })
      continue
    }
    const text = typeof message.content === 'string' ? message.content
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
    if (message.role === 'toolResult') {
      const hidden = !item.name || protectedTools.has(message.toolName) || message.isError
      const projected = withBody(item, text, key, hidden)
      blocked ||= !!projected.withheld
      result.push(projected)
    } else {
      const input = withBody(item, replyBody(text), key)
      blocked ||= !!input.withheld
      result.push(input)
    }
  }
  return { items: result, blocked, names }
}

export function responseContent(message: AssistantMessage, request: ReturnType<typeof requestContent>, key?: string) {
  return {
    response: assistantItems(message, request.names, request.blocked, key),
    ...visibleThinking(message, request.blocked, key),
  }
}
