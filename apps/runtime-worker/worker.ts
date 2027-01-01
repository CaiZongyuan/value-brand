import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context'
import {
  contentText,
  validateToolArguments,
  type AssistantMessage,
  type JsonObject,
  type Tool,
  type ToolCall,
} from '@earendil-works/pi-ai'
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  hook,
  LiveDoc,
  ToolTask,
  wrapTool,
  type Conversation,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { FramedRpcPeer, installStdioGuard } from './framing.ts'
import {
  PROTOCOL_VERSION,
  RPC_ERROR_CODES,
  RpcError,
  type ContentBlock,
  type HandshakeParams,
  type HandshakeResult,
  type HostToolCallResult,
  type PingParams,
  type PingResult,
  type RunCancelParams,
  type RunCancelResult,
  type RunInput,
  type RunStartParams,
  type RunStartResult,
  type ShutdownParams,
  type ShutdownResult,
  type ToolCallPayload,
  type TurnStreamParams,
  type TurnStreamResult,
  type UsageSummary,
} from './protocol.ts'
import {
  buildWorkerModel,
  classifyModelError,
  extractUsage,
  inspectCatalog,
  toPiMessages,
} from './provider.ts'
import { getRuntimeInfo, openWorkerSqliteStorage } from './sqlite-adapter.ts'

// Hijack stdout and console.* IMMEDIATELY so no library logs can corrupt binary protocol framing.
const rawStdout = installStdioGuard()

const DEFAULT_MAX_TURNS = 6
const DEFAULT_MAX_TOOL_CALLS = 16
const DEFAULT_MAX_OUTPUT_BYTES = 32_768
const DEFAULT_MAX_TOOL_INPUT_BYTES = 32_768
const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 24_000
const MAX_TOOL_IMAGE_BASE64_BYTES = 8 * 1024 * 1024
const MAX_INPUT_IMAGE_BASE64_BYTES = 12 * 1024 * 1024
const DEFAULT_RUN_TIMEOUT_MS = 180_000
const DEFAULT_STREAM_TIMEOUT_MS = 60_000
const DEFAULT_PARTIAL_INTERVAL_MS = 40
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

const CALENDAR_CLAIM = /已.{0,9}(?:生成|创建|添加|安排|写入|加入|准备|提交|做好|拟好)|确认卡|点击.{0,8}确认/

type RunDocState = {
  binding: string
  context: string
  observed: boolean
  calls: number[]
}

const RunDoc = defineDoc<RunDocState>({
  kind: 'value.run',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ binding: '', context: '', observed: false, calls: [] }),
  checkpointWhen: () => true,
})

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseContentBlocks(
  raw: unknown,
  options: { maxTextBytes?: number; maxImageBase64Bytes: number; allowEmptyText?: boolean },
): { ok: true; blocks: ContentBlock[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: '内容块列表不能为空。' }
  }
  const blocks: ContentBlock[] = []
  let textBytes = 0
  let imageBytes = 0
  let hasNonEmpty = false
  for (const item of raw) {
    if (!isPlainObject(item)) {
      return { ok: false, error: '内容块格式无效。' }
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      textBytes += Buffer.byteLength(item.text)
      if (item.text.trim().length > 0) hasNonEmpty = true
      blocks.push({ type: 'text', text: item.text })
    } else if (
      item.type === 'image' &&
      typeof item.data === 'string' &&
      item.data.length > 0 &&
      typeof item.mimeType === 'string' &&
      item.mimeType.startsWith('image/')
    ) {
      imageBytes += Buffer.byteLength(item.data)
      hasNonEmpty = true
      blocks.push({ type: 'image', data: item.data, mimeType: item.mimeType })
    } else {
      return { ok: false, error: '内容块包含不支持的类型或无效字段。' }
    }
  }
  if (!options.allowEmptyText && !hasNonEmpty) {
    return { ok: false, error: '消息内容不能为空。' }
  }
  if (options.maxTextBytes !== undefined && textBytes > options.maxTextBytes) {
    return { ok: false, error: '工具返回内容过长，请缩小查询范围。' }
  }
  if (imageBytes > options.maxImageBase64Bytes) {
    return { ok: false, error: '图片内容超过安全大小上限，请缩小范围后重试。' }
  }
  return { ok: true, blocks }
}

function validateRunInput(raw: unknown): RunInput {
  if (typeof raw === 'string') {
    return raw.trim().length > 0 ? raw : '（用户发送了附件或空文本消息）'
  }
  if (Array.isArray(raw)) {
    const parsed = parseContentBlocks(raw, {
      maxImageBase64Bytes: MAX_INPUT_IMAGE_BASE64_BYTES,
    })
    if (!parsed.ok) {
      throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, `Invalid run.start input: ${parsed.error}`)
    }
    const hasText = parsed.blocks.some(b => b.type === 'text' && b.text.trim().length > 0)
    if (!hasText) {
      return [{ type: 'text', text: '（用户发送了图片附件）' }, ...parsed.blocks]
    }
    return parsed.blocks
  }
  throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires string or content block array input')
}

function stripTransportHeader(text: string, streaming = false): string {
  const start = text.trimStart()
  if (!start.startsWith('{')) return text
  const newline = start.indexOf('\n')
  if (newline === -1 && streaming && ('{"id"'.startsWith(start) || start.startsWith('{"id"'))) {
    return ''
  }
  try {
    const header = JSON.parse(newline < 0 ? start : start.slice(0, newline))
    if (
      typeof header?.id === 'string' &&
      typeof header.sender?.id === 'string' &&
      typeof header.time === 'string' &&
      Array.isArray(header.mentions)
    ) {
      return newline < 0 ? '' : start.slice(newline + 1).trimStart()
    }
  } catch {
    // Plain text or incomplete JSON while streaming.
  }
  return text
}

function extractThinkingText(content: readonly { type: string; thinking?: string }[]): string {
  return content
    .filter((block): block is { type: 'thinking'; thinking: string } =>
      block.type === 'thinking' && typeof block.thinking === 'string')
    .map(block => block.thinking)
    .join('')
}

function emptyUsage(model: string): UsageSummary {
  return {
    model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: null,
  }
}

async function measureHarnessUsage(harness: Harness, fallbackModel: string): Promise<UsageSummary> {
  const { models } = await harness.usage(background)
  const keys = Object.keys(models)
  if (keys.length === 0) return emptyUsage(fallbackModel)

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let hasReasoning = false
  let totalTokens = 0
  let costTotal = 0
  let hasCost = false
  let costFromProvider = false

  for (const key of keys) {
    const u = models[key]
    const input = u.input + u.cacheRead + u.cacheWrite
    inputTokens += input
    outputTokens += u.output
    cacheReadTokens += u.cacheRead
    cacheWriteTokens += u.cacheWrite
    if (u.reasoning !== undefined) {
      reasoningTokens += u.reasoning
      hasReasoning = true
    }
    totalTokens += u.totalTokens || input + u.output
    if (u.cost.total > 0 || u.cost.totalFromProvider) {
      costTotal += u.cost.total
      hasCost = true
      if (u.cost.totalFromProvider) costFromProvider = true
    }
  }

  const reportedModel = keys.length === 1 ? keys[0] : fallbackModel
  return {
    model: reportedModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(hasReasoning && { reasoningTokens }),
    totalTokens,
    costUsd: hasCost ? costTotal : null,
    ...(costFromProvider && { costFromProvider: true }),
  }
}

async function conversationReplies(root: Conversation): Promise<AssistantMessage[]> {
  const { messages } = await root.context(background)
  const lastUserIdx = messages.findLastIndex(message => message.role === 'user')
  return messages
    .slice(lastUserIdx + 1)
    .filter((message): message is AssistantMessage => message.role === 'assistant')
}

async function missingCalendarReceipt(root: Conversation): Promise<boolean> {
  const { messages } = await root.context(background)
  return !messages.some(item =>
    item.role === 'toolResult' && item.toolName === 'propose_calendar' && !item.isError)
}

function validateTurnToolCall(call: ToolCall, tools: Tool[]): ToolCallPayload {
  const spec = tools.find(tool => tool.name === call.name)
  if (!spec) {
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '模型请求了不可用的工具。', { status: 403 })
  }
  if (call.argumentsError || Buffer.byteLength(JSON.stringify(call.arguments)) > DEFAULT_MAX_TOOL_INPUT_BYTES) {
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '模型返回的工具参数无效或过长。', { status: 422 })
  }
  try {
    const validated = validateToolArguments(spec, call) as Record<string, unknown>
    return { id: call.id, name: call.name, arguments: validated }
  } catch {
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '模型返回的工具参数不符合要求。', { status: 422 })
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

// ============================================================================
// Worker Runtime State
// ============================================================================

const bootTimestamp = Date.now()
const runtimeInfo = getRuntimeInfo()
let defaultAgentDir = process.env.FIOLY_AGENT_DIR?.trim() || join(process.cwd(), 'data', 'agent')

const shutdownController = new AbortController()
let shuttingDown = false
let exitScheduled = false

const activeRuns = new Map<string, AbortController>()
const activeTurns = new Map<string, AbortController>()
const activeWork = new Set<Promise<unknown>>()

async function drainActiveWork(timeoutMs: number): Promise<void> {
  if (activeWork.size === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled([...activeWork]),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function terminateProcess(exitCode: number, timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  if (exitScheduled) return
  exitScheduled = true
  shuttingDown = true
  if (!shutdownController.signal.aborted) {
    shutdownController.abort(new DOMException('Worker shutting down', 'AbortError'))
  }
  await drainActiveWork(timeoutMs)
  await peer.flush().catch(() => undefined)
  peer.close('Worker exited')
  process.exit(exitCode)
}

const peer = new FramedRpcPeer({
  input: process.stdin,
  output: rawStdout,
  idPrefix: 'w',
  onEof() {
    // Closing stdin drains the worker cleanly on Windows and Unix (matches crates/control-plane/src/worker.rs).
    void terminateProcess(0)
  },
  onError(error) {
    console.error('[pi-worker] transport error:', error.message)
  },
})

process.on('SIGTERM', () => {
  void terminateProcess(0)
})
process.on('SIGINT', () => {
  void terminateProcess(0)
})

// ============================================================================
// RPC Handlers
// ============================================================================

peer.handleRequest('handshake', (rawParams): HandshakeResult => {
  const params = (isPlainObject(rawParams) ? rawParams : {}) as HandshakeParams
  if (params.protocolVersion !== undefined && params.protocolVersion !== PROTOCOL_VERSION) {
    throw new RpcError(
      RPC_ERROR_CODES.INVALID_PARAMS,
      `Unsupported protocolVersion ${params.protocolVersion}; expected ${PROTOCOL_VERSION}`,
    )
  }
  if (typeof params.agentDir === 'string' && params.agentDir.trim()) {
    defaultAgentDir = resolve(params.agentDir.trim())
  }
  return {
    protocolVersion: PROTOCOL_VERSION,
    runtime: runtimeInfo.runtime,
    runtimeVersion: runtimeInfo.runtimeVersion,
    pid: process.pid,
    sqliteBackend: runtimeInfo.sqliteBackend,
    capabilities: [
      'turn.stream',
      'run.start',
      'run.cancel',
      'catalog.models',
      'host.tool_call',
      'shutdown',
    ],
  }
})

peer.handleRequest('ping', (rawParams): PingResult => {
  const params = (isPlainObject(rawParams) ? rawParams : {}) as PingParams
  return {
    ok: true,
    ts: Date.now(),
    ...(typeof params.ts === 'number' && { echoTs: params.ts }),
    uptimeMs: Date.now() - bootTimestamp,
    activeRuns: activeRuns.size,
    activeTurns: activeTurns.size,
  }
})

peer.handleRequest('catalog.models', rawParams => {
  const params = (isPlainObject(rawParams) ? rawParams : undefined) as
    | { provider?: 'zai' | 'all'; validate?: TurnStreamParams['model'][] }
    | undefined
  return inspectCatalog(params)
})

peer.handleRequest('run.cancel', (rawParams): RunCancelResult => {
  if (!isPlainObject(rawParams) || typeof rawParams.runId !== 'string' || !rawParams.runId.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.cancel requires non-empty runId')
  }
  const { runId, reason } = rawParams as unknown as RunCancelParams
  const abortError = new DOMException(reason || 'Run cancelled by host', 'AbortError')
  let cancelled = false

  const turnAbort = activeTurns.get(runId)
  if (turnAbort && !turnAbort.signal.aborted) {
    turnAbort.abort(abortError)
    cancelled = true
  }
  const runAbort = activeRuns.get(runId)
  if (runAbort && !runAbort.signal.aborted) {
    runAbort.abort(abortError)
    cancelled = true
  }

  if (cancelled) {
    void peer.notify('run.status', {
      runId,
      kind: 'status',
      status: 'cancelling',
      ...(reason ? { detail: reason } : {}),
    })
  }

  return { ok: true, runId, cancelled }
})

peer.handleRequest('shutdown', async (rawParams): Promise<ShutdownResult> => {
  const params = (isPlainObject(rawParams) ? rawParams : {}) as ShutdownParams
  const timeoutMs = typeof params.timeoutMs === 'number' && params.timeoutMs > 0
    ? params.timeoutMs
    : DEFAULT_SHUTDOWN_TIMEOUT_MS

  shuttingDown = true
  const drainedRuns = activeRuns.size
  const drainedTurns = activeTurns.size

  if (!shutdownController.signal.aborted) {
    shutdownController.abort(new DOMException('Worker shutting down', 'AbortError'))
  }
  await drainActiveWork(timeoutMs)

  if (!exitScheduled) {
    exitScheduled = true
    setImmediate(async () => {
      await peer.flush().catch(() => undefined)
      peer.close('Shutdown complete')
      process.exit(0)
    })
  }

  return { ok: true, drainedRuns, drainedTurns }
})

// ============================================================================
// Mode 1: Single-Turn Streaming (`turn.stream`)
// ============================================================================

async function executeTurnStream(params: TurnStreamParams): Promise<TurnStreamResult> {
  if (shuttingDown) {
    throw new RpcError(RPC_ERROR_CODES.SHUTTING_DOWN, 'Worker is shutting down')
  }
  if (!isPlainObject(params) || typeof params.runId !== 'string' || !params.runId.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'turn.stream requires non-empty runId')
  }
  if (!isPlainObject(params.model) || typeof params.model.id !== 'string' || !params.model.id.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'turn.stream requires model.id')
  }
  if (!Array.isArray(params.messages) || params.messages.length === 0) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'turn.stream requires non-empty messages array')
  }
  if (activeTurns.has(params.runId)) {
    throw new RpcError(RPC_ERROR_CODES.RUN_CONFLICT, `Turn ${params.runId} is already active`)
  }

  const runAbort = new AbortController()
  const timeoutMs = params.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS
  const timeoutController = new AbortController()
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '模型响应超时，请稍后重试。', {
      status: 504,
      reason: 'timeout',
    }))
  }, timeoutMs)
  timeoutTimer.unref()

  const signal = AbortSignal.any([runAbort.signal, shutdownController.signal, timeoutController.signal])
  activeTurns.set(params.runId, runAbort)

  const stripHeader = Boolean(params.stripReplyHeader)
  const reasoning = params.reasoning ?? 'off'

  try {
    const built = buildWorkerModel({
      config: params.model,
      reasoning,
      purpose: params.purpose,
      clampToContext: params.clampToContext,
      maxTokensOverride: params.maxTokens,
      requestId: params.requestId,
      headers: params.headers,
    })

    const piMessages = toPiMessages(params.messages, built.model)
    const piTools: Tool[] | undefined = params.tools?.length
      ? params.tools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
      : undefined

    const events = built.models.streamSimple(
      built.model,
      {
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        messages: piMessages,
        ...(piTools ? { tools: piTools } : {}),
      },
      {
        signal,
        timeoutMs,
        maxRetries: 0,
        cacheRetention: 'none',
        ...(reasoning !== 'off' ? { reasoning } : {}),
      },
    )

    let rawBytes = 0
    let lastVisibleText = ''
    let accumulatedThinking = ''
    const emittedToolCalls = new Map<string, ToolCallPayload>()

    for await (const event of events) {
      signal.throwIfAborted()

      if (event.type === 'text_delta') {
        if (event.delta) {
          rawBytes += Buffer.byteLength(event.delta)
          if (params.maxOutputBytes && rawBytes > params.maxOutputBytes) {
            const err = new RpcError(
              RPC_ERROR_CODES.MODEL_ERROR,
              `生成内容超过 ${params.maxOutputBytes} 字节限制，请精简后重试。`,
              { status: 422, reason: 'output_too_large' },
            )
            runAbort.abort(err)
            throw err
          }
        }
        const rawCumulative = contentText(event.partial.content)
        const visible = stripHeader ? stripTransportHeader(rawCumulative, true) : rawCumulative
        const delta = visible.startsWith(lastVisibleText)
          ? visible.slice(lastVisibleText.length)
          : event.delta
        lastVisibleText = visible
        if (delta) {
          await peer.notify('run.delta', {
            runId: params.runId,
            kind: 'delta',
            delta,
            text: visible,
            contentIndex: event.contentIndex,
          })
        }
        continue
      }

      if (event.type === 'thinking_delta') {
        if (event.delta) {
          accumulatedThinking += event.delta
          await peer.notify('run.thinking', {
            runId: params.runId,
            kind: 'thinking',
            delta: event.delta,
            thinking: accumulatedThinking,
            contentIndex: event.contentIndex,
          })
        }
        continue
      }

      if (event.type === 'toolcall_end') {
        const validated = piTools
          ? validateTurnToolCall(event.toolCall, piTools)
          : {
            id: event.toolCall.id,
            name: event.toolCall.name,
            arguments: event.toolCall.arguments as Record<string, unknown>,
          }
        emittedToolCalls.set(validated.id, validated)
        await peer.notify('run.tool_call', {
          runId: params.runId,
          kind: 'tool_call',
          call: validated,
        })
        continue
      }

      if (event.type === 'error') {
        const usage = extractUsage(event.error.usage, built.qualifiedModel)
        if (usage.totalTokens > 0 || usage.costUsd !== null) {
          await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
        }
        if (signal.aborted) {
          signal.throwIfAborted()
        }
        const classified = classifyModelError(event.reason, event.error.errorMessage)
        await peer.notify('run.error', {
          runId: params.runId,
          kind: 'error',
          code: classified.code,
          message: classified.message,
          status: classified.status,
          reason: classified.reason,
          recoverable: classified.recoverable,
        })
        throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, classified.message, classified)
      }

      if (event.type === 'done') {
        const rawText = contentText(event.message.content)
        const finalText = stripHeader ? stripTransportHeader(rawText, false) : rawText
        if (params.maxOutputBytes && Buffer.byteLength(finalText) > params.maxOutputBytes) {
          const err = new RpcError(
            RPC_ERROR_CODES.MODEL_ERROR,
            `生成内容超过 ${params.maxOutputBytes} 字节限制，请精简后重试。`,
            { status: 422, reason: 'output_too_large' },
          )
          await peer.notify('run.error', {
            runId: params.runId,
            kind: 'error',
            code: 'output_too_large',
            message: err.message,
            status: 422,
            reason: 'output_too_large',
            recoverable: false,
          })
          throw err
        }

        const finalThinking = extractThinkingText(event.message.content) || accumulatedThinking
        const finalCalls: ToolCallPayload[] = []
        for (const block of event.message.content) {
          if (block.type !== 'toolCall') continue
          const existing = emittedToolCalls.get(block.id)
          if (existing) {
            finalCalls.push(existing)
          } else {
            const validated = piTools
              ? validateTurnToolCall(block, piTools)
              : { id: block.id, name: block.name, arguments: block.arguments as Record<string, unknown> }
            finalCalls.push(validated)
            await peer.notify('run.tool_call', {
              runId: params.runId,
              kind: 'tool_call',
              call: validated,
            })
          }
        }

        const usage = extractUsage(event.message.usage, built.qualifiedModel)
        await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })

        const result: TurnStreamResult = {
          runId: params.runId,
          kind: 'done',
          text: finalText,
          ...(finalThinking ? { thinking: finalThinking } : {}),
          toolCalls: finalCalls,
          stopReason: event.message.stopReason,
          usage,
          model: built.qualifiedModel,
        }
        await peer.notify('run.done', result)
        return result
      }
    }

    signal.throwIfAborted()
    const classified = classifyModelError('model_error', undefined)
    await peer.notify('run.error', {
      runId: params.runId,
      kind: 'error',
      code: classified.code,
      message: classified.message,
      status: classified.status,
      reason: classified.reason,
      recoverable: classified.recoverable,
    })
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, classified.message, classified)
  } catch (error) {
    if (error instanceof RpcError) throw error

    if (shutdownController.signal.aborted) {
      await peer.notify('run.error', {
        runId: params.runId,
        kind: 'error',
        code: 'shutting_down',
        message: '服务正在关闭，请稍后重试。',
        status: 503,
        reason: 'shutdown',
        recoverable: true,
      })
      throw new RpcError(RPC_ERROR_CODES.SHUTTING_DOWN, 'Worker shutting down')
    }

    if (timeoutController.signal.aborted) {
      const reason = timeoutController.signal.reason
      const message = reason instanceof Error ? reason.message : '模型响应超时，请稍后重试。'
      await peer.notify('run.error', {
        runId: params.runId,
        kind: 'error',
        code: 'timeout',
        message,
        status: 504,
        reason: 'timeout',
        recoverable: true,
      })
      throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, message, { status: 504, reason: 'timeout' })
    }

    if (runAbort.signal.aborted || isAbortError(error)) {
      if (runAbort.signal.reason instanceof RpcError) {
        const rpcErr = runAbort.signal.reason
        await peer.notify('run.error', {
          runId: params.runId,
          kind: 'error',
          code: 'model_error',
          message: rpcErr.message,
          recoverable: false,
        })
        throw rpcErr
      }
      await peer.notify('run.error', {
        runId: params.runId,
        kind: 'error',
        code: 'cancelled',
        message: '已停止回复。',
        status: 499,
        reason: 'aborted',
        recoverable: false,
      })
      throw new RpcError(RPC_ERROR_CODES.RUN_CANCELLED, 'Turn cancelled', { reason: 'aborted' })
    }

    const classified = classifyModelError('model_error', error instanceof Error ? error.message : String(error))
    await peer.notify('run.error', {
      runId: params.runId,
      kind: 'error',
      code: classified.code,
      message: classified.message,
      status: classified.status,
      reason: classified.reason,
      recoverable: classified.recoverable,
    })
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, classified.message, classified)
  } finally {
    clearTimeout(timeoutTimer)
    activeTurns.delete(params.runId)
  }
}

peer.handleRequest('turn.stream', rawParams => {
  const work = executeTurnStream(rawParams as TurnStreamParams)
  activeWork.add(work)
  return work.finally(() => {
    activeWork.delete(work)
  })
})

// ============================================================================
// Mode 2: Durable Multi-Turn Execution (`run.start`)
// ============================================================================

async function executeDurableRun(params: RunStartParams): Promise<RunStartResult> {
  if (shuttingDown) {
    throw new RpcError(RPC_ERROR_CODES.SHUTTING_DOWN, 'Worker is shutting down')
  }
  if (!isPlainObject(params) || typeof params.runId !== 'string' || !params.runId.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires non-empty runId')
  }
  if (typeof params.runToken !== 'string' || !params.runToken.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires non-empty runToken')
  }
  if (typeof params.binding !== 'string' || !params.binding) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires binding digest')
  }
  if (typeof params.contextDigest !== 'string' || !params.contextDigest) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires contextDigest')
  }
  if (!isPlainObject(params.model) || typeof params.model.id !== 'string' || !params.model.id.trim()) {
    throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'run.start requires model.id')
  }
  const validatedInput = validateRunInput(params.input)
  if (activeRuns.has(params.runId)) {
    throw new RpcError(RPC_ERROR_CODES.RUN_CONFLICT, `Run ${params.runId} is already active`)
  }

  const runAbort = new AbortController()
  const timeoutMs = params.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
  const timeoutController = new AbortController()
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '助手执行超时，请稍后重试。', {
      status: 504,
      reason: 'timeout',
    }))
  }, timeoutMs)
  timeoutTimer.unref()

  const cancelled = AbortSignal.any([runAbort.signal, shutdownController.signal, timeoutController.signal])
  activeRuns.set(params.runId, runAbort)

  const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS
  const maxToolCalls = params.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
  const maxOutputBytes = params.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const maxToolInputBytes = params.maxToolInputBytes ?? DEFAULT_MAX_TOOL_INPUT_BYTES
  const maxToolOutputBytes = params.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES
  const streamTimeoutMs = params.streamTimeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS
  const partialIntervalMs = params.partialIntervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS
  const reasoning = params.reasoning ?? 'off'
  const stripHeader = Boolean(params.stripReplyHeader)

  const sqlitePath = params.sqlitePath
    ? resolve(params.sqlitePath)
    : join(params.agentDir ? resolve(params.agentDir) : defaultAgentDir, `${digest(params.runId)}.sqlite`)

  let harness: Harness | undefined

  try {
    const built = buildWorkerModel({
      config: params.model,
      reasoning,
      purpose: 'chat',
    })
    const { models, model, qualifiedModel } = built

    const registry = createRegistry()
    const toolSpecs = params.tools ?? []
    const permittedTools = new Set<string>()
    for (const spec of toolSpecs) {
      if (permittedTools.has(spec.name)) {
        throw new RpcError(RPC_ERROR_CODES.INVALID_PARAMS, `Duplicate tool name: ${spec.name}`)
      }
      permittedTools.add(spec.name)
    }

    let executingTools = 0
    const toolRegistrations: ToolRegistration[] = toolSpecs.map(spec => defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      replay: spec.replay ?? 'unsafe',
      callers: ['model', 'tools'],
      outputLimits: { maxBytes: spec.maxOutputBytes ?? maxToolOutputBytes },
      async execute(input, api, context) {
        if (!isPlainObject(input)) {
          return { output: [{ type: 'text', text: '工具参数必须是对象' }], isError: true }
        }
        if (Buffer.byteLength(JSON.stringify(input)) > maxToolInputBytes) {
          return { output: [{ type: 'text', text: '工具输入过长' }], isError: true }
        }
        if (executingTools >= 4) {
          return { output: [{ type: 'text', text: '同时调用的工具过多，请分批执行' }], isError: true }
        }
        const toolSignal = context.abortSignal
          ? AbortSignal.any([context.abortSignal, cancelled])
          : cancelled
        toolSignal.throwIfAborted()

        executingTools++
        try {
          const reply = await peer.call<HostToolCallResult>(
            'host.tool_call',
            {
              runId: params.runId,
              callId: api.callId,
              name: spec.name,
              arguments: input as Record<string, unknown>,
              runToken: params.runToken,
            },
            { signal: toolSignal },
          )
          toolSignal.throwIfAborted()
          if (!reply || !reply.ok) {
            return {
              output: [{ type: 'text', text: reply?.error || '工具执行失败，请检查参数或稍后重试。' }],
              isError: true,
            }
          }
          const outputCap = spec.maxOutputBytes ?? maxToolOutputBytes
          if (Array.isArray(reply.contentBlocks) && reply.contentBlocks.length > 0) {
            const parsed = parseContentBlocks(reply.contentBlocks, {
              maxTextBytes: outputCap,
              maxImageBase64Bytes: MAX_TOOL_IMAGE_BASE64_BYTES,
              allowEmptyText: true,
            })
            if (!parsed.ok) {
              return {
                output: [{ type: 'text', text: parsed.error }],
                isError: true,
              }
            }
            return { output: parsed.blocks }
          }
          const content = typeof reply.content === 'string' ? reply.content : ''
          if (Buffer.byteLength(content) > outputCap) {
            return {
              output: [{ type: 'text', text: '工具返回内容过长，请缩小查询范围。' }],
              isError: true,
            }
          }
          return { output: [{ type: 'text', text: content }] }
        } catch (error) {
          if (toolSignal.aborted || isAbortError(error)) {
            throw toolSignal.reason instanceof Error
              ? toolSignal.reason
              : new DOMException('Tool execution aborted', 'AbortError')
          }
          return {
            output: [{
              type: 'text',
              text: error instanceof Error ? error.message : '工具执行失败，请检查参数或稍后重试。',
            }],
            isError: true,
          }
        } finally {
          executingTools--
        }
      },
    }))

    registry.install(defineExtension({
      name: 'value-worker',
      tools: toolRegistrations,
      hooks: [hook(ToolTask, {
        beforeTool(call) {
          cancelled.throwIfAborted()
          if (Buffer.byteLength(JSON.stringify(call.arguments)) > maxToolInputBytes) {
            return { block: '工具输入过长' }
          }
          if (!permittedTools.has(call.name)) {
            return { block: '工具不可用' }
          }
          return undefined
        },
        afterTool(call, result) {
          if (!permittedTools.has(call.name)) return
          void peer.notify('run.status', {
            runId: params.runId,
            kind: 'status',
            status: result.isError ? 'tool_failed' : 'tool_done',
            tool: {
              callId: call.id,
              name: call.name,
              state: result.isError ? 'failed' : 'done',
              ...(result.isError && result.output ? { error: contentText(result.output, '') } : {}),
            },
          })
        },
      })],
      // Durable RunDoc call counter: counts each taskId once across restarts & resumes.
      wraps: toolRegistrations.map(tool => wrapTool(tool, original => ({
        ...original,
        async execute(args, api, context) {
          const allowed = await api.commit(async tx => {
            const state = await tx.doc(RunDoc, api.conversationId)
            if (state.calls.includes(api.taskId)) return true
            if (state.calls.length >= maxToolCalls) return false
            state.calls.push(api.taskId)
            return true
          }, context)
          if (!allowed) throw new Error('本次工具调用次数已达上限')
          cancelled.throwIfAborted()
          void peer.notify('run.status', {
            runId: params.runId,
            kind: 'status',
            status: 'tool_running',
            tool: {
              callId: api.callId,
              name: tool.name,
              state: 'running',
            },
          })
          return original.execute(args, api, context)
        },
      }))),
    }))

    const { storage } = await openWorkerSqliteStorage(sqlitePath)

    // retry.enabled=false guarantees crashed runs settle `unanswered` instead of auto-retrying and double-billing.
    harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: {
          toolExecution: 'sequential',
          compaction: { enabled: false },
          stream: { timeoutMs: streamTimeoutMs, maxRetries: 0, cacheRetention: 'none' },
          retry: { enabled: false, maxRetries: 0, baseDelayMs: 500 },
          progress: { partialIntervalMs },
        },
      },
      background,
    )

    const historyMessages = params.history?.length ? toPiMessages(params.history, model) : []

    const root = await harness.root(background, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        thinkingLevel: reasoning,
        ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
        tools: toolRegistrations,
        modelTools: toolRegistrations,
        maxTurns,
      },
      async init(tx, id) {
        const state = await tx.doc(RunDoc, id)
        state.binding = params.binding
        state.context = params.contextDigest
        if (historyMessages.length) {
          await tx.appendEntry(id, { kind: 'value.history', model: historyMessages })
        }
      },
    })

    const runState = await harness.snapshot(RunDoc, root.id, background)
    if (runState?.binding !== params.binding) {
      throw new RpcError(
        RPC_ERROR_CODES.RUN_CONFLICT,
        '请求与原对话范围或消息不一致，请重新发送。',
        { status: 409 },
      )
    }

    const resumeRequestId = params.resumeReleaseId
      ? `${params.runId}:resume:${params.resumeReleaseId}`
      : undefined
    const saved = await root.commit(tx => tx.submissionByRequest(root.id, params.runId), background)
    const savedResume = resumeRequestId
      ? await root.commit(tx => tx.submissionByRequest(root.id, resumeRequestId), background)
      : undefined

    const alreadyDone = saved?.status === 'done' || savedResume?.status === 'done'
    const checkContext = () => {
      if (runState.context !== params.contextDigest) {
        throw new RpcError(
          RPC_ERROR_CODES.RUN_CONFLICT,
          '上下文或工具权限已变更，请重新发送。',
          { status: 409 },
        )
      }
    }
    if (!alreadyDone) checkContext()

    // Case 1: Replay already completed submission idempotently (0 LLM calls, 0 tool calls).
    if (alreadyDone) {
      const messages = await conversationReplies(root)
      const answer = messages
        .map(m => (stripHeader ? stripTransportHeader(contentText(m.content)) : contentText(m.content)))
        .filter(Boolean)
        .join('\n\n')
      const usage = await measureHarnessUsage(harness, qualifiedModel)
      await peer.notify('run.status', { runId: params.runId, kind: 'status', status: 'replayed' })
      await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
      await peer.notify('run.done', {
        runId: params.runId,
        kind: 'done',
        text: answer,
        toolCalls: [],
        stopReason: 'stop',
        usage,
        model: usage.model,
        replayed: true,
        resumed: savedResume?.status === 'done',
      })
      return {
        runId: params.runId,
        status: 'done',
        text: answer,
        usage,
        model: usage.model,
        replayed: true,
        resumed: savedResume?.status === 'done',
        sqlitePath,
      }
    }

    // Case 2: Previously explicitly cancelled (terminal; never resumed).
    if (saved?.status === 'unanswered' && saved.reason === 'aborted') {
      const usage = await measureHarnessUsage(harness, qualifiedModel)
      await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
      await peer.notify('run.error', {
        runId: params.runId,
        kind: 'error',
        code: 'cancelled',
        message: '已停止回复。',
        status: 499,
        reason: 'aborted',
        recoverable: false,
      })
      return {
        runId: params.runId,
        status: 'cancelled',
        usage,
        model: usage.model,
        replayed: true,
        resumed: false,
        reason: 'aborted',
        recoverable: false,
        sqlitePath,
      }
    }

    // Case 3: Previously settled `unanswered` (e.g. crash/interrupted) and host has NOT supplied a resumeReleaseId.
    if (saved?.status === 'unanswered' && !resumeRequestId) {
      const detail = typeof saved.detail === 'string' ? saved.detail : undefined
      const usage = await measureHarnessUsage(harness, qualifiedModel)
      const classified = classifyModelError(saved.reason, detail)
      await peer.notify('run.status', {
        runId: params.runId,
        kind: 'status',
        status: 'unanswered',
        reason: saved.reason,
        detail,
        recoverable: true,
      })
      await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
      await peer.notify('run.error', {
        runId: params.runId,
        kind: 'error',
        code: 'unanswered',
        message: classified.message,
        status: 409,
        reason: saved.reason,
        recoverable: true,
      })
      return {
        runId: params.runId,
        status: 'unanswered',
        usage,
        model: usage.model,
        replayed: false,
        resumed: false,
        reason: saved.reason,
        detail,
        recoverable: true,
        sqlitePath,
      }
    }

    // Watch LiveDoc for incremental streaming deltas & thinking across turns.
    let priorReplies: string[] = []
    let lastPublishedText = ''
    let lastPublishedThinking = ''
    const watch = await harness.watchDoc(LiveDoc, root.id, background)

    watch?.start(async event => {
      if (params.calendarRequest) return
      if (event.kind !== 'value') return
      const liveMessage = event.value?.generation?.message
      if (!liveMessage) return
      try {
        cancelled.throwIfAborted()
        const turns = event.value?.run?.turns ?? 0
        if (turns !== priorReplies.length) {
          priorReplies = (await conversationReplies(root))
            .slice(0, turns)
            .map(item => (stripHeader ? stripTransportHeader(contentText(item.content)) : contentText(item.content)))
        }

        const thinkingNow = extractThinkingText(liveMessage.content)
        if (thinkingNow && thinkingNow !== lastPublishedThinking) {
          const thinkingDelta = thinkingNow.startsWith(lastPublishedThinking)
            ? thinkingNow.slice(lastPublishedThinking.length)
            : thinkingNow
          lastPublishedThinking = thinkingNow
          if (thinkingDelta) {
            void peer.notify('run.thinking', {
              runId: params.runId,
              kind: 'thinking',
              delta: thinkingDelta,
              thinking: thinkingNow,
            })
          }
        }

        const currentRaw = contentText(liveMessage.content)
        const currentVisible = stripHeader ? stripTransportHeader(currentRaw, true) : currentRaw
        const combined = [...priorReplies, currentVisible].filter(Boolean).join('\n\n')
        if (Buffer.byteLength(combined) > maxOutputBytes) {
          runAbort.abort(new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '回复超过长度限制，请缩小问题范围后重试。', {
            status: 422,
            reason: 'output_too_large',
          }))
          return
        }
        if (combined && combined !== lastPublishedText) {
          const delta = combined.startsWith(lastPublishedText)
            ? combined.slice(lastPublishedText.length)
            : combined
          lastPublishedText = combined
          if (delta) {
            void peer.notify('run.delta', {
              runId: params.runId,
              kind: 'delta',
              delta,
              text: combined,
            })
          }
        }
      } catch (error) {
        if (!runAbort.signal.aborted) runAbort.abort(error)
      }
    })

    let resumed = false
    try {
      cancelled.throwIfAborted()
      let result
      if (saved?.status === 'unanswered' && resumeRequestId) {
        resumed = true
        await peer.notify('run.status', { runId: params.runId, kind: 'status', status: 'resuming' })
        const submission = await root.submit({ type: 'continue', requestId: resumeRequestId }, background)
        result = await submission.wait(withAbortSignal(cancelled, background))
      } else {
        await peer.notify('run.status', { runId: params.runId, kind: 'status', status: 'started' })
        const submission = await root.submit(
          { type: 'input', content: validatedInput, requestId: params.runId },
          background,
        )
        result = await submission.wait(withAbortSignal(cancelled, background))

        // If a crashed `placed` submission just settled `unanswered` (`interrupted`) and the host
        // already provided a resumeReleaseId, continue immediately without re-running committed tools.
        if (result.status === 'unanswered' && result.reason === 'interrupted' && resumeRequestId) {
          resumed = true
          await peer.notify('run.status', { runId: params.runId, kind: 'status', status: 'resuming' })
          const resumedSub = await root.submit({ type: 'continue', requestId: resumeRequestId }, background)
          result = await resumedSub.wait(withAbortSignal(cancelled, background))
        }
      }

      await watch?.stop()
      cancelled.throwIfAborted()

      if (result.status !== 'done') {
        const detail = typeof result.detail === 'string' ? result.detail : undefined
        const usage = await measureHarnessUsage(harness, qualifiedModel)

        if (result.reason === 'aborted') {
          await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
          await peer.notify('run.error', {
            runId: params.runId,
            kind: 'error',
            code: 'cancelled',
            message: '已停止回复。',
            status: 499,
            reason: 'aborted',
            recoverable: false,
          })
          return {
            runId: params.runId,
            status: 'cancelled',
            usage,
            model: usage.model,
            replayed: false,
            resumed,
            reason: 'aborted',
            recoverable: false,
            sqlitePath,
          }
        }

        if (result.reason === 'interrupted') {
          const classified = classifyModelError('interrupted', detail)
          await peer.notify('run.status', {
            runId: params.runId,
            kind: 'status',
            status: 'unanswered',
            reason: 'interrupted',
            detail,
            recoverable: true,
          })
          await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
          await peer.notify('run.error', {
            runId: params.runId,
            kind: 'error',
            code: 'unanswered',
            message: classified.message,
            status: 409,
            reason: 'interrupted',
            recoverable: true,
          })
          return {
            runId: params.runId,
            status: 'unanswered',
            usage,
            model: usage.model,
            replayed: false,
            resumed,
            reason: 'interrupted',
            detail,
            recoverable: true,
            sqlitePath,
          }
        }

        const classified = classifyModelError(result.reason ?? 'model_error', detail)
        await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
        await peer.notify('run.error', {
          runId: params.runId,
          kind: 'error',
          code: classified.code,
          message: classified.message,
          status: classified.status,
          reason: classified.reason,
          recoverable: classified.recoverable,
        })
        throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, classified.message, classified)
      }

      let messages = await conversationReplies(root)
      if (params.calendarRequest) {
        if (
          messages.some(item => CALENDAR_CLAIM.test(contentText(item.content))) &&
          await missingCalendarReceipt(root)
        ) {
          checkContext()
          const correction = await root.submit({
            type: 'input',
            requestId: `${params.runId}:calendar-check`,
            content: '系统核对结果：本次尚无日历确认卡。请现在调用 propose_calendar，缺少时间请直接提问。',
          }, background)
          const retry = await correction.wait(withAbortSignal(cancelled, background))
          cancelled.throwIfAborted()
          if (retry.status !== 'done') {
            throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '未能建立日历确认卡，请在「我的」中创建日程。', { status: 422 })
          }
          messages = await conversationReplies(root)
          if (
            messages.some(item => CALENDAR_CLAIM.test(contentText(item.content))) &&
            await missingCalendarReceipt(root)
          ) {
            throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '没有取得日历工具回执，请在「我的」中创建日程。', { status: 422 })
          }
        }
      }

      const final = messages.at(-1)
      const finalBody = final
        ? (stripHeader ? stripTransportHeader(contentText(final.content)) : contentText(final.content))
        : ''
      if (!final || !finalBody.trim()) {
        throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '模型未返回可显示的内容，请重新生成。', { status: 502 })
      }
      if (final.stopReason === 'length') {
        throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '回复超过长度限制，请缩小问题范围后重试。', { status: 422 })
      }

      const answer = messages
        .map(m => (stripHeader ? stripTransportHeader(contentText(m.content)) : contentText(m.content)))
        .filter(Boolean)
        .join('\n\n')

      if (Buffer.byteLength(answer) > maxOutputBytes) {
        throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, '回复超过长度限制，请缩小问题范围后重试。', { status: 422 })
      }

      if (answer && answer !== lastPublishedText) {
        const tailDelta = answer.startsWith(lastPublishedText)
          ? answer.slice(lastPublishedText.length)
          : answer
        lastPublishedText = answer
        if (tailDelta) {
          await peer.notify('run.delta', {
            runId: params.runId,
            kind: 'delta',
            delta: tailDelta,
            text: answer,
          })
        }
      }

      const usage = await measureHarnessUsage(harness, qualifiedModel)
      await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
      await peer.notify('run.status', { runId: params.runId, kind: 'status', status: 'completed' })
      await peer.notify('run.done', {
        runId: params.runId,
        kind: 'done',
        text: answer,
        toolCalls: [],
        stopReason: final.stopReason,
        usage,
        model: usage.model,
        replayed: false,
        resumed,
      })

      return {
        runId: params.runId,
        status: 'done',
        text: answer,
        usage,
        model: usage.model,
        replayed: false,
        resumed,
        sqlitePath,
      }
    } catch (error) {
      await watch?.stop().catch(() => undefined)

      // Explicit cancel/timeout is terminal (`root.abort`). Shutdown only closes Harness so next process can resume.
      if (cancelled.aborted && !shutdownController.signal.aborted) {
        await root.abort(background).catch(() => undefined)
        const usage = await measureHarnessUsage(harness, qualifiedModel).catch(() => emptyUsage(qualifiedModel))

        if (runAbort.signal.reason instanceof RpcError) {
          const rpcErr = runAbort.signal.reason
          await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
          await peer.notify('run.error', {
            runId: params.runId,
            kind: 'error',
            code: 'model_error',
            message: rpcErr.message,
            recoverable: false,
          })
          throw rpcErr
        }
        if (timeoutController.signal.aborted) {
          const msg = timeoutController.signal.reason instanceof Error
            ? timeoutController.signal.reason.message
            : '助手执行超时，请稍后重试。'
          await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
          await peer.notify('run.error', {
            runId: params.runId,
            kind: 'error',
            code: 'timeout',
            message: msg,
            status: 504,
            reason: 'timeout',
            recoverable: false,
          })
          throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, msg, { status: 504, reason: 'timeout' })
        }

        await peer.notify('run.usage', { runId: params.runId, kind: 'usage', usage })
        await peer.notify('run.error', {
          runId: params.runId,
          kind: 'error',
          code: 'cancelled',
          message: '已停止回复。',
          status: 499,
          reason: 'aborted',
          recoverable: false,
        })
        return {
          runId: params.runId,
          status: 'cancelled',
          usage,
          model: usage.model,
          replayed: false,
          resumed,
          reason: 'aborted',
          recoverable: false,
          sqlitePath,
        }
      }

      if (shutdownController.signal.aborted) {
        throw new RpcError(RPC_ERROR_CODES.SHUTTING_DOWN, 'Worker shutting down')
      }

      throw error
    }
  } catch (error) {
    if (error instanceof RpcError) throw error
    const classified = classifyModelError('model_error', error instanceof Error ? error.message : String(error))
    await peer.notify('run.error', {
      runId: params.runId,
      kind: 'error',
      code: classified.code,
      message: classified.message,
      status: classified.status,
      reason: classified.reason,
      recoverable: classified.recoverable,
    })
    throw new RpcError(RPC_ERROR_CODES.MODEL_ERROR, classified.message, classified)
  } finally {
    clearTimeout(timeoutTimer)
    activeRuns.delete(params.runId)
    if (harness) {
      await harness.close(background).catch(error => {
        console.warn('[pi-worker] failed closing harness:', error instanceof Error ? error.message : String(error))
      })
    }
  }
}

peer.handleRequest('run.start', rawParams => {
  const work = executeDurableRun(rawParams as RunStartParams)
  activeWork.add(work)
  return work.finally(() => {
    activeWork.delete(work)
  })
})

// Emit startup readiness notification frame to the host.
void peer.notify('worker.ready', {
  protocolVersion: PROTOCOL_VERSION,
  runtime: runtimeInfo.runtime,
  runtimeVersion: runtimeInfo.runtimeVersion,
  pid: process.pid,
})
