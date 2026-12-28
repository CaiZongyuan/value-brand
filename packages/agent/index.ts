import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context'
import { contentText } from '@earendil-works/pi-ai'
import { replyBody } from '../contracts/reply.ts'
import { type Conversation, Harness, LiveDoc } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { type Respond, type Run, type Services, UserError } from '../contracts/server.ts'
import type { OpenGateway } from '../contracts/gateway.ts'
import { createAccounts } from '../model-gateway/accounts.ts'
import { authorize, contextFor, digest, interruptible, messageText, personalRun, transcript } from './context.ts'
import { createInsights, type Insight } from './insights.ts'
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

async function missingCalendarReceipt(root: Conversation) {
  const { messages } = await root.context(background)
  return !messages.some(item => item.role === 'toolResult' && item.toolName === 'propose_calendar' && !item.isError)
}

export function createAgent(services: Services, app?: import('../contracts/server.ts').App, openGateway?: OpenGateway) {
  const accounts = createAccounts(services, app, openGateway)
  const start = createInsights(services, accounts, app)
  const directory = join(services.dir, 'agent')
  mkdirSync(directory, { recursive: true })
  const active = new Map<string, Promise<string>>()
  const shutdown = new AbortController()

  async function execute(run: Run, onText: (text: string) => void, signal: AbortSignal, insight: Insight, usage: RunUsage) {
    const stop = new AbortController()
    const cancelled = AbortSignal.any([signal, stop.signal, shutdown.signal])
    const validate = () => {
      try {
        authorize(services, run)
        insight.check()
      } catch (error) {
        stop.abort(error)
      }
    }
    const check = () => {
      if (!cancelled.aborted) validate()
      cancelled.throwIfAborted()
    }
    check()
    const { model, models } = createModel(run.source.text, insight, check, error => stop.abort(error))
    usage.model = model.provider + '/' + model.id
    const context = contextFor(services, run, insight.readAttachment)
    const calendarRequest = context.tools.some(t => t.name === 'propose_calendar') &&
      /日历|日程/.test(run.source.text) && /创建|添加|加入|加到|加进|写[入进到]|安排|记[到进]|放[到进]/.test(run.source.text)
    const { tools, registry, sandbox } = createTools(context.tools, () => contextFor(services, run, insight.readAttachment).tools, check,
      (taskId, step) => {
        insight.tool(taskId, step)
        services.chat.recordToolStep?.(run, taskId, step)
      })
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
          model: { provider: model.provider, modelId: model.id }, thinkingLevel: insight.reasoning,
          instructions: context.instructions + (calendarRequest
            ? '本轮有日历请求。时间地点明确时必须使用 propose_calendar 生成确认卡，缺少信息就追问。设备实际写入需要本人操作。'
            : ''), tools, modelTools: tools, maxTurns: 6,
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
        // Publish a calendar proposal only after the tool receipt has been checked.
        if (calendarRequest) return
        if (event.kind !== 'value') return
        const message = event.value?.generation?.message
        if (!message) return
        try {
          const turns = event.value?.run?.turns ?? 0
          if (turns !== prior.length) prior = (await replies(root)).slice(0, turns).map(item => replyBody(contentText(item.content)))
          publish([...prior, replyBody(contentText(message.content), true)].filter(Boolean).join('\n\n'))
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
        let messages = await replies(root)
        if (calendarRequest) {
          const claimed = /已.{0,9}(?:生成|创建|添加|安排|写入|加入|准备|提交|做好|拟好)|确认卡|点击.{0,8}确认/
          if (messages.some(item => claimed.test(contentText(item.content))) && await missingCalendarReceipt(root)) {
            const correction = await root.submit({ type:'input', requestId:run.id + ':calendar-check',
              content:'系统核对结果：本次尚无日历确认卡。请现在调用 propose_calendar，缺少时间请直接提问。' }, background)
            const retry = await correction.wait(withAbortSignal(cancelled, background))
            check()
            if (retry.status !== 'done') throw new UserError('未能建立日历确认卡，请在「我的」中创建日程。')
            messages = await replies(root)
            if (messages.some(item => claimed.test(contentText(item.content))) && await missingCalendarReceipt(root)) {
              throw new UserError('没有取得日历工具回执，请在「我的」中创建日程。')
            }
          }
        }
        const final = messages.at(-1)
        if (!final || !replyBody(contentText(final.content)).trim()) throw new UserError('模型未返回可显示的内容，请重新生成。', 502)
        if (final.stopReason === 'length') {
          throw new UserError('回复超过长度限制，请缩小问题范围后重试。', 422)
        }
        const answer = messages.map(message => replyBody(contentText(message.content))).filter(Boolean).join('\n\n')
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
      try {
        if (harness && !shutdown.signal.aborted) {
          await measure(harness, usage).catch(() => console.warn('未能读取模型用量'))
          insight.reconcile(usage)
        }
      } finally {
        try {
          await harness?.close(background)
        } finally {
          await sandbox.close()
        }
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
    const usage: RunUsage = {
      runId: digest(run.id), status: 'failed', model: '',
      inputTokens: null, outputTokens: null, totalTokens: null, cost: null,
    }
    signal.throwIfAborted()
    authorize(services, run)
    const insight = start(run)
    const work = execute(run, onText, signal, insight, usage)
    active.set(run.id, work)
    try {
      const answer = await work
      insight.finish('succeeded')
      usage.status = 'succeeded'
      return answer
    } catch (error) {
      const stopped = signal.aborted || (error instanceof Error && error.name === 'AbortError')
      if (!shutdown.signal.aborted) insight.finish(stopped ? 'stopped' : 'failed', error)
      if (stopped) usage.status = 'stopped'
      throw error
    } finally {
      active.delete(run.id)
      if (record && !shutdown.signal.aborted) {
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
