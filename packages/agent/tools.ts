import { CodemodeSandbox, parseCodemodeSource, type CodemodeRunOptions } from '@earendil-works/pi-codemode'
import { contentText } from '@earendil-works/pi-ai'
import { createCodemodeExtension, CODEMODE_TOOL_NAME } from '@earendil-works/pi-durable/codemode'
import {
  createRegistry, defineDoc, defineExtension, defineTool, hook, ToolTask, wrapTool, type ToolRegistration,
} from '@earendil-works/pi-durable'
import { type ToolSpec, UserError } from '../contracts/server.ts'
import { digest, interruptible } from './context.ts'
import type { Insight } from './insights.ts'
import { measureTool } from './measurements.ts'

export const maxCalls = 16
export const maxOutputBytes = 24_000
export const maxInputBytes = 32_768
const maxScriptMs = 12_000

type RunState = { binding: string; context: string; observed: boolean; calls: number[] }

export const RunDoc = defineDoc<RunState>({
  kind: 'value.run', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ binding: '', context: '', observed: false, calls: [] }),
  checkpointWhen: () => true,
})

// The durable extension calls start(), whose per-run timeout defaults to infinity.
// Count discovery globals too, before they can fill the durable journal.
class LimitedSandbox extends CodemodeSandbox {
  override start(code: string, options: CodemodeRunOptions) {
    let calls = 0
    return super.start(code, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? maxScriptMs, maxScriptMs),
      onCall(call) {
        if (++calls > maxCalls) throw new Error('脚本调用次数超限')
        options.onCall(call)
      },
    })
  }
}

function boundedCode(code: string) {
  const source = parseCodemodeSource(code)
  const limits = {
    timeout_ms: Math.min(source.options.timeoutMs ?? maxScriptMs, maxScriptMs),
    max_output_tokens: Math.min(source.options.maxOutputTokens ?? 2000, 2000),
  }
  return '// @options: ' + JSON.stringify(limits) + '\n' + source.code
}

function isInput(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function executeTool(spec: ToolSpec, input: Record<string, unknown>, signal: AbortSignal, check: () => void) {
  try {
    const result = await interruptible(spec.execute(input, signal), signal)
    signal.throwIfAborted()
    check()
    if (Buffer.byteLength(result) > maxOutputBytes) throw new UserError('工具返回内容过长，请缩小查询范围。')
    return result
  } catch (error) {
    throw new Error(error instanceof UserError ? error.message : '工具执行失败，请检查参数或稍后重试。')
  }
}

export function createTools(specs: ToolSpec[], refresh: () => ToolSpec[], check: () => void,
  record: Insight['tool'], location: 'instance' | 'standalone') {
  const registry = createRegistry()
  const sandbox = location === 'standalone' ? new LimitedSandbox({ memoryLimitBytes: 16 * 1024 * 1024 }) : undefined
  const permitted = new Map<string, string>()
  for (const spec of specs) {
    if (spec.name === CODEMODE_TOOL_NAME || permitted.has(spec.name)) {
      throw new UserError('助手工具名称冲突，请联系管理员。', 503)
    }
    permitted.set(spec.name, digest(spec.parameters))
  }

  function resolve(name: string) {
    check()
    const spec = refresh().find(candidate => candidate.name === name)
    if (!spec || digest(spec.parameters) !== permitted.get(name)) throw new UserError('工具权限或参数已变更。', 403)
    return spec
  }

  let executing = 0
  const business = specs.map(({ name, description, parameters }) => defineTool({
    name, description, parameters, replay: 'unsafe', callers: ['model', 'tools'],
    outputLimits: { maxBytes: maxOutputBytes },
    async execute(input, _api, context) {
      if (!isInput(input)) throw new Error('工具参数必须是对象')
      if (executing >= 4) throw new Error('同时调用的工具过多，请分批执行')
      const signal = context.abortSignal
      if (!signal) throw new Error('工具缺少取消信号')
      signal.throwIfAborted()
      const spec = resolve(name)
      executing++
      try {
        const result = await executeTool(spec, input, signal, check)
        return { output: [{ type: 'text', text: result }] }
      } finally {
        executing--
      }
    },
  }))
  const code = sandbox && createCodemodeExtension({ sandbox, models: false })
  const scripts = (code?.tools ?? []).map(tool => ({
    ...tool,
    description: '在隔离的 QuickJS 中运行 JavaScript。code 是异步函数正文，使用 await tools.工具名(参数) 调用本次获准的工具，使用 text(值) 或 return 输出。限时 12 秒。',
    outputLimits: { maxBytes: maxOutputBytes },
  }))
  const tools: ToolRegistration[] = [...business, ...scripts]
  if (code) registry.install({ ...code, tools: scripts })
  registry.install(defineExtension({
    name: 'value', tools: business,
    hooks: [hook(ToolTask, {
      beforeTool(call) {
        check()
        if (Buffer.byteLength(JSON.stringify(call.arguments)) > maxInputBytes) return { block: '工具输入过长' }
        if (sandbox && call.name === CODEMODE_TOOL_NAME) {
          if (call.parent || typeof call.arguments.code !== 'string') return { block: '禁止脚本嵌套' }
          return { arguments: { code: boundedCode(call.arguments.code) } }
        }
        resolve(call.name)
        return undefined
      },
      afterTool(call, result, api) {
        // Pi also calls this hook for arbitrary, unavailable names supplied by the model.
        if (call.name === CODEMODE_TOOL_NAME || permitted.has(call.name)) {
          const output = result.output && contentText(result.output, '')
          record(api.taskId, { name: call.name, status: result.isError ? 'failed' : 'done' },
            measureTool(call.name, call.arguments, output, result.isError))
        }
      },
    })],
    // Count a resumed script once. Pi journals nested call identities and commits intent before execution.
    wraps: tools.map(tool => wrapTool(tool, original => ({
      ...original,
      async execute(args, api, context) {
        const allowed = await api.commit(async tx => {
          const state = await tx.doc(RunDoc, api.conversationId)
          if (state.calls.includes(api.taskId)) return true
          if (state.calls.length >= maxCalls) return false
          state.calls.push(api.taskId)
          return true
        }, context)
        if (!allowed) throw new Error('本次工具调用次数已达上限')
        check()
        record(api.taskId, { name: tool.name, status: 'running' }, measureTool(tool.name, args))
        return original.execute(args, api, context)
      },
    }))),
  }))
  return { registry, tools, sandbox }
}
