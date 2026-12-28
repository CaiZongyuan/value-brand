import { contentText, validateToolArguments, type AssistantMessage, type Message, type ToolCall } from '@earendil-works/pi-ai'
import { z } from 'zod'
import { localToolNames, type DeviceToolSpec, type LocalToolName } from '../contracts/device.ts'
import { replyBody } from '../contracts/reply.ts'
import { type ToolSpec, UserError } from '../contracts/server.ts'
import { digest } from './context.ts'
import type { Insight } from './insights.ts'
import { type createModel, modelFailure } from './model.ts'
import { maxCalls, maxInputBytes } from './tools.ts'

const empty = z.strictObject({})
const localTools = {
  device_time: ['查询目标设备当前本地日期、时间和时区。', empty],
  device_notes: ['按可选关键词查询目标设备的私人备注。', z.strictObject({ query: z.string().optional() })],
  health_today: ['读取目标设备上本人选择分享的今日健康摘要。', empty],
  calendar_busy: ['查询目标设备指定当地日期的日历忙闲时段，省略日期表示今天。', z.strictObject({ date: z.iso.date().optional() })],
  folder_list: ['列出目标电脑上本人选择的目录中的可读文件。', empty],
  folder_read: ['读取本人确认的文件。path 使用 folder_list 返回的相对路径。', z.strictObject({
    path: z.string().min(1).regex(/^(?![\/\\]|.*(?:^|[\/\\])\.\.(?:[\/\\]|$))[^:\0\r\n]+$/),
  })],
} as const satisfies Record<LocalToolName, readonly [string, z.ZodObject]>

export function local(name: string): name is LocalToolName {
  return Object.hasOwn(localTools, name)
}

export function deviceTools(specs: ToolSpec[], capabilities: LocalToolName[]) {
  const tools: DeviceToolSpec[] = []
  for (const { name, description, parameters } of specs) {
    if (local(name) || tools.some(tool => tool.name === name)) throw new UserError('助手工具名称冲突，请联系管理员。', 503)
    tools.push({ name, description, parameters })
  }
  for (const name of localToolNames) {
    if (!capabilities.includes(name)) continue
    const [description, schema] = localTools[name]
    tools.push({ name, description, parameters: z.toJSONSchema(schema, { target: 'draft-7' }) })
  }
  return tools
}

export function calls(message: AssistantMessage) {
  return message.content.filter(block => block.type === 'toolCall')
}

function validateCall(call: ToolCall, tools: DeviceToolSpec[]): ToolCall {
  const spec = tools.find(tool => tool.name === call.name)
  if (!spec) throw new UserError('模型请求了不可用的工具。', 403)
  if (call.argumentsError || Buffer.byteLength(JSON.stringify(call.arguments)) > maxInputBytes) {
    throw new UserError('模型返回的工具参数无效或过长。', 422)
  }
  try {
    const args = local(call.name) ? localTools[call.name][1].parse(call.arguments) : validateToolArguments(spec, call)
    return { type: 'toolCall', id: call.id, name: call.name, arguments: args }
  } catch {
    throw new UserError('模型返回的工具参数不符合要求。', 422)
  }
}

// Only text and validated calls cross the device boundary or enter the replay journal.
function publicTurn(message: AssistantMessage, tools: DeviceToolSpec[], previous: AssistantMessage[]): AssistantMessage {
  const { api, provider, model, timestamp, usage, stopReason } = message
  if (stopReason === 'length') throw new UserError('回复超过长度限制，请缩小问题范围后重试。', 422)
  const text = replyBody(contentText(message.content))
  const requested = calls(message)
  if ((stopReason !== 'stop' && stopReason !== 'toolUse') || (!requested.length && (stopReason !== 'stop' || !text.trim()))) {
    throw new UserError('模型未返回可显示的内容，请重新生成。', 502)
  }
  const ids = new Set(previous.flatMap(calls).map(call => call.id))
  if (ids.size + requested.length > maxCalls) throw new UserError('本次工具调用次数已达上限。', 422)
  const content: AssistantMessage['content'] = text ? [{ type: 'text', text }] : []
  for (const item of requested) {
    const call = validateCall(item, tools)
    // Some compatible providers restart IDs at zero in every turn. RPC IDs are unique for the whole run.
    if (!call.id || call.id.length > 512 || call.id.includes('\0') || ids.has(call.id)) {
      call.id = 'call_' + digest([previous.length, content.length, item.id]).slice(0, 32)
    }
    if (ids.has(call.id)) throw new UserError('模型返回的工具调用编号重复。', 502)
    ids.add(call.id)
    content.push(call)
  }
  return { role: 'assistant', content, api, provider, model, timestamp, usage, stopReason }
}

export async function streamTurn(provider: ReturnType<typeof createModel>, reasoning: Insight['reasoning'],
  systemPrompt: string, messages: Message[], tools: DeviceToolSpec[], previous: AssistantMessage[],
  signal: AbortSignal, partial: (text: string) => void) {
  const events = provider.models.streamSimple(provider.model, { systemPrompt, messages, tools }, {
    signal, timeoutMs: 60_000, maxRetries: 0, cacheRetention: 'none',
    ...(reasoning === 'off' ? {} : { reasoning }),
  })
  let next = 0
  for await (const event of events) {
    signal.throwIfAborted()
    if (event.type === 'error') throw modelFailure(event.reason, event.error.errorMessage)
    if (event.type === 'done') return publicTurn(event.message, tools, previous)
    if (event.type === 'text_delta' && Date.now() >= next) {
      partial(replyBody(contentText(event.partial.content), true))
      next = Date.now() + 40
    }
  }
  signal.throwIfAborted()
  throw modelFailure('model_error', undefined)
}
