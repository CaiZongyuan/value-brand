import { awaitWithContext, BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context'
import { isJsonValue } from '@earendil-works/chord/json'
import { utf8ByteLength } from '@earendil-works/chord/output'
import {
  createAssistantMessageEventStream, createModels, createProvider, lazyStream,
  type AssistantMessage, type Model, type StreamFunction,
} from '@earendil-works/pi-ai'
import {
  createRegistry, defineExtension, defineTool, Harness, type Storage, type ToolExecutionResult,
} from '@earendil-works/pi-durable'
import { builtInDeviceTools, localToolNames, type DeviceCall, type DeviceHooks, type DeviceJob } from '../contracts/device.ts'

export type LoopJob = Pick<DeviceJob, 'runId' | 'prompt' | 'tools'>

const maxPayloadBytes = 2 * 1024 * 1024
const maxCalls = 64
const maxTurns = 16
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const model: Model<'device'> = {
  api: 'device', provider: 'instance', id: 'relay', name: 'Instance relay', baseUrl: '',
  input: ['text'], reasoning: false, contextWindow: 128_000, maxTokens: 32_768, cost,
}

// The instance owns the transcript and metering. Pi receives one complete assistant message per request.
function relay(generate: () => Promise<AssistantMessage['content']>) {
  const stream: StreamFunction = (selected, _transcript, options) => lazyStream(selected, async () => {
    const content = await generate()
    const reason = content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop'
    const events = createAssistantMessageEventStream()
    events.push({ type: 'done', reason, message: {
      role: 'assistant', content, api: selected.api, provider: selected.provider, model: selected.id,
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, stopReason: reason, timestamp: Date.now(),
    } })
    return events
  }, undefined, options?.signal)
  const models = createModels()
  models.setProvider(createProvider({
    id: model.provider, models: [model], api: { stream, streamSimple: stream },
    auth: { apiKey: { name: 'Host', resolve: async () => ({ auth: {} }) } },
  }))
  return models
}

// Each claim owns a fresh database. Recovery replays the instance's journal from round zero.
export async function runLoop(
  storage: Storage, job: DeviceJob | LoopJob, hooks: DeviceHooks, signal: AbortSignal,
): Promise<void> {
  const stop = new AbortController()
  const cancelled = AbortSignal.any([signal, stop.signal])
  const context = withAbortSignal(cancelled, background)
  // Older servers also offer web_search and document tools, but expect a server step for them.
  const localNames = new Set<string>(builtInDeviceTools)
  for (const tool of job.tools) {
    if (tool.local && localToolNames.some(name => name === tool.name)) localNames.add(tool.name)
  }
  const pending: DeviceCall[] = []
  const seen = new Set<string>()
  let remaining = maxPayloadBytes
  let round = 0

  function countPayload(value: unknown) {
    remaining -= utf8ByteLength(JSON.stringify(value))
    if (remaining < 0) throw new Error('设备执行内容过长')
  }

  // Pi treats tool exceptions as model-visible results. Host/RPC failures must end the entire submission.
  async function request<T>(operation: () => Promise<T>) {
    cancelled.throwIfAborted()
    try {
      return await awaitWithContext(operation(), context)
    } catch (error) {
      stop.abort(error)
      throw new Error('设备执行中断')
    }
  }

  async function generate() {
    if (pending.length) throw new Error('设备工具未执行，请检查参数或权限。')
    const reply = await hooks.step({ kind: 'generate', round })
    cancelled.throwIfAborted()
    if (reply.kind !== 'turn') throw new Error('模型轮次回执无效')
    countPayload(reply.turn)
    const { text, calls } = reply.turn
    if (seen.size + calls.length > maxCalls) throw new Error('设备工具调用次数超限')
    const content: AssistantMessage['content'] = []
    if (text) content.push({ type: 'text', text })
    for (const call of calls) {
      if (!call.id || seen.has(call.id) || !isJsonValue(call.args)) throw new Error('工具调用无效')
      seen.add(call.id)
      pending.push(call)
      content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: call.args })
    }
    round++
    return content
  }

  async function execute(name: string, callId: string): Promise<ToolExecutionResult> {
    // Pi may reject a malformed call before execute. Never skip ahead to a later approval in that round.
    const call = pending.shift()
    if (call?.id !== callId || call.name !== name) throw new Error('工具调用与模型轮次不匹配')
    const local = localNames.has(name) && !call.completed ? await hooks.local(call) : undefined
    cancelled.throwIfAborted()
    if (local) countPayload(local)
    const reply = await hooks.step({ kind: 'tool', callId, ...(local && { local }) })
    cancelled.throwIfAborted()
    if (reply.kind !== 'result') throw new Error('工具回执无效')
    countPayload(reply.result)
    return { output: [{ type: 'text', text: reply.result.text }], isError: !!reply.result.error }
  }

  let harness: Harness | undefined
  const timeout = setTimeout(() => stop.abort(new DOMException('设备执行超时', 'TimeoutError')), 180_000)
  try {
    cancelled.throwIfAborted()
    countPayload([job.runId, job.prompt, job.tools])
    // Harness.open automatically resumes every pending task in its storage.
    const existing = await storage.scanConversations({}, 1, undefined, context)
    cancelled.throwIfAborted()
    if (existing.items.length) throw new Error('设备执行需要独立的新数据库')
    const models = relay(() => request(generate))
    const tools = job.tools.map(({ name, description, parameters }) => defineTool({
      name, description, parameters, callers: ['model'], replay: 'unsafe',
      outputLimits: { maxBytes: maxPayloadBytes, maxLines: maxPayloadBytes },
      execute: (_args, { callId }) => request(() => execute(name, callId)),
    }))
    const registry = createRegistry()
    registry.install(defineExtension({ name: 'device', tools }))
    harness = await Harness.open(storage, {
      models, registry,
      settings: {
        toolExecution: 'sequential', compaction: { enabled: false }, retry: { maxRetries: 0 },
        stream: { maxRetries: 0, cacheRetention: 'none' },
      },
    }, background)
    const root = await harness.root(context, {
      agent: { model: { provider: model.provider, modelId: model.id }, tools, modelTools: tools, maxTurns },
    })
    const submission = await root.submit({ type: 'input', content: job.prompt, requestId: job.runId }, context)
    const result = await submission.wait(context)
    cancelled.throwIfAborted()
    if (result.status !== 'done' || pending.length) throw new Error('设备执行未完成')
    const reply = await awaitWithContext(hooks.step({ kind: 'finish' }), context)
    cancelled.throwIfAborted()
    if (reply.kind !== 'done') throw new Error('任务完成回执无效')
  } catch (error) {
    cancelled.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timeout)
    stop.abort()
    if (harness) await harness.close(background)
    else await storage.close(background)
  }
}
