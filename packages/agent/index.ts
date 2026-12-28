import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context'
import { contentText } from '@earendil-works/pi-ai'
import { type Conversation, Harness, LiveDoc } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { type Respond, type Run, type Services, UserError } from '../contracts/server.ts'
import { authorize, contextFor, digest, interruptible, messageText, personalRun, transcript } from './context.ts'
import { createModel, modelFailure } from './model.ts'
import { createTools, RunDoc } from './tools.ts'

const maxConcurrentRuns = 4

export type RunUsage = {
  runId: string
  status: 'succeeded' | 'failed' | 'stopped'
  model: string
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cost: number | null
}

declare module '../contracts/server.ts' {
  interface Community {
    recordUsage?(usage: RunUsage): void
  }
}

async function measure(harness: Harness, run: RunUsage) {
  // Each Pi database belongs to one run, including all tool rounds and resumed attempts.
  const { models } = await harness.usage(background)
  const reported = Object.keys(models)
  if (reported.length === 1) run.model = reported[0]
  const usage = models[run.model]
  if (!usage) return
  const input = usage.input + usage.cacheRead + usage.cacheWrite
  const total = usage.totalTokens || input + usage.output
  if (total > 0) {
    run.inputTokens = input
    run.outputTokens = usage.output
    run.totalTokens = total
  }
  if (usage.cost.total > 0 || usage.cost.totalFromProvider) run.cost = usage.cost.total
}

// LiveDoc is cumulative within one model turn. Earlier tool turns may have visible text of their own.
async function replies(root: Conversation) {
  const { messages } = await root.context(background)
  return messages.slice(messages.findLastIndex(message => message.role === 'user') + 1)
    .filter(message => message.role === 'assistant')
}

export function createAgent(services: Services) {
  const directory = join(services.dir, 'agent')
  mkdirSync(directory, { recursive: true })
  const active = new Map<string, Promise<string>>()
  const shutdown = new AbortController()

  async function execute(run: Run, onText: (text: string) => void, signal: AbortSignal, usage?: RunUsage) {
    const stop = new AbortController()
    const cancelled = AbortSignal.any([signal, stop.signal, shutdown.signal])
    const validate = () => {
      try {
        authorize(services, run)
      } catch (error) {
        stop.abort(error)
      }
    }
    const check = () => {
      if (!cancelled.aborted) validate()
      cancelled.throwIfAborted()
    }
    check()
    const { model, models } = createModel(run.source.text, check)
    if (usage) usage.model = model.provider + '/' + model.id
    const context = contextFor(services, run)
    const { tools, registry, sandbox } = createTools(context.tools, () => contextFor(services, run).tools, check,
      (taskId, step) => services.chat.recordToolStep?.(run, taskId, step))
    const history = transcript(run, model)
    const input = messageText(run.source)
    const binding = digest([
      run.id, run.scope, run.conversationId, run.audienceVersion, run.agent.id, run.requester.id,
      run.requester.role, run.source.seq, input, history, context.tools.map(tool => tool.name),
    ])
    const material = digest([context, model.provider, model.id, model.baseUrl])
    const timeout = setTimeout(() => stop.abort(new UserError('助手执行超时，请稍后重试。', 504)), 180_000)
    const recheck = setInterval(validate, 1000)
    let harness: Harness | undefined
    try {
      // A Harness resumes every pending task in its storage. Open only this authorized request's database.
      const storage = await openNodeSqliteStorage(join(directory, digest(run.id) + '.sqlite'))
      harness = await Harness.open(storage, {
        models, registry,
        settings: {
          toolExecution: 'sequential', compaction: { enabled: false },
          stream: { timeoutMs: 60_000, maxRetries: 0, cacheRetention: 'none' },
          retry: { maxRetries: 1, baseDelayMs: 500 },
          progress: { partialIntervalMs: 40 },
        },
      }, background)
      const root = await harness.root(background, {
        agent: {
          model: { provider: model.provider, modelId: model.id }, thinkingLevel: 'off',
          instructions: context.instructions, tools, modelTools: tools, maxTurns: 6,
        },
        async init(tx, id) {
          const state = await tx.doc(RunDoc, id)
          state.binding = binding
          state.context = material
          if (history.length) await tx.appendEntry(id, { kind: 'value.history', model: history })
        },
      })
      const state = await harness.snapshot(RunDoc, root.id, background)
      if (state?.binding !== binding) throw new UserError('请求与原对话范围或消息不一致，请重新发送。', 409)
      const saved = await root.commit(tx => tx.submissionByRequest(root.id, run.id), background)
      if (saved?.status !== 'done' && state.context !== material) {
        throw new UserError('上下文或工具权限已变更，请重新发送。', 409)
      }
      let last = ''
      let prior: string[] = []
      function publish(text: string) {
        check()
        if (text.length > 32_768) throw new UserError('回复超过长度限制，请缩小问题范围后重试。', 422)
        if (text && text !== last) {
          onText(text)
          last = text
        }
      }
      const watch = await harness.watchDoc(LiveDoc, root.id, background)
      watch?.start(async event => {
        if (event.kind !== 'value') return
        const message = event.value?.generation?.message
        if (!message) return
        try {
          const turns = event.value?.run?.turns ?? 0
          if (turns !== prior.length) prior = (await replies(root)).slice(0, turns).map(item => contentText(item.content))
          publish([...prior, contentText(message.content)].filter(Boolean).join('\n\n'))
        } catch (error) {
          stop.abort(error)
        }
      })
      try {
        check()
        const submission = await root.submit({ type: 'input', content: input, requestId: run.id }, background)
        const result = await submission.wait(withAbortSignal(cancelled, background))
        await watch?.stop()
        check()
        if (result.type !== 'input' || result.status !== 'done') {
          if (result.reason === 'aborted') throw new DOMException('已停止回复', 'AbortError')
          throw modelFailure(result.reason ?? 'model_error', result.detail)
        }
        const messages = await replies(root)
        const final = messages.at(-1)
        if (!final || !contentText(final.content).trim()) throw new UserError('模型未返回可显示的内容，请重新生成。', 502)
        if (final.stopReason === 'length') {
          throw new UserError('回复超过长度限制，请缩小问题范围后重试。', 422)
        }
        const answer = messages.map(message => contentText(message.content)).filter(Boolean).join('\n\n')
        publish(answer)
        check()
        if (personalRun(run) && !state.observed) {
          services.personal.observe(run, answer)
          await root.commit(async tx => {
            const completed = await tx.doc(RunDoc, root.id)
            completed.observed = true
          }, background)
        }
        return answer
      } catch (error) {
        // Stop is terminal. Shutdown only closes the Harness so another process can resume the submission.
        if (cancelled.aborted && !shutdown.signal.aborted) await root.abort(background)
        cancelled.throwIfAborted()
        throw error
      }
    } finally {
      clearTimeout(timeout)
      clearInterval(recheck)
      if (usage && harness && !shutdown.signal.aborted) {
        await measure(harness, usage).catch(() => console.warn('未能读取模型用量'))
      }
      try {
        await harness?.close(background)
      } finally {
        await sandbox.close()
      }
    }
  }

  const respond: Respond = async (run, onText, signal) => {
    // Serialize duplicate deliveries before opening SQLite. Pi returns the original submission on replay.
    while (active.has(run.id) || active.size >= maxConcurrentRuns) {
      signal.throwIfAborted()
      shutdown.signal.throwIfAborted()
      const next = active.get(run.id) ?? Promise.race(active.values())
      await interruptible(next.catch(() => undefined), AbortSignal.any([signal, shutdown.signal]))
    }
    shutdown.signal.throwIfAborted()
    const record = services.community ? services.communityModule?.recordUsage : undefined
    const usage: RunUsage | undefined = record && {
      runId: digest(run.id), status: 'failed', model: '',
      inputTokens: null, outputTokens: null, totalTokens: null, cost: null,
    }
    const work = execute(run, onText, signal, usage)
    active.set(run.id, work)
    try {
      const answer = await work
      if (usage) usage.status = 'succeeded'
      return answer
    } catch (error) {
      if (usage && (signal.aborted || (error instanceof Error && error.name === 'AbortError'))) usage.status = 'stopped'
      throw error
    } finally {
      active.delete(run.id)
      if (usage && record && !shutdown.signal.aborted) {
        try {
          record(usage)
        } catch {
          console.warn('未能保存模型用量')
        }
      }
    }
  }

  async function close() {
    shutdown.abort()
    await Promise.allSettled(active.values())
  }
  return { respond, close }
}
