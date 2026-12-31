import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context'
import { contentText } from '@earendil-works/pi-ai'
import { replyBody, topicReply } from '../contracts/reply.ts'
import { type Conversation, Harness, LiveDoc } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { type Respond, type Run, type Services, UserError } from '../contracts/server.ts'
import type { OpenGateway } from '../contracts/gateway.ts'
import { createAccounts } from '../model-gateway/accounts.ts'
import { memoryRevisionReader } from '../personal/store.ts'
import { authorize, calendarClaim, contextFor, digest, interruptible, maxTurns, personalRun, preparePrompt } from './context.ts'
import { dispatchDevice } from './device.ts'
import { deviceJournal } from './device-journal.ts'
import { createInsights, type Insight } from './insights.ts'
import { createRunContent } from './run-content.ts'
import { createModel, modelFailure } from './model.ts'
import { pendingModelCleanup, recoverModel } from './model-recovery.ts'
import { createTools, RunDoc } from './tools.ts'
import { mountWidgetModel } from './widget-model.ts'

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

export function createAgent(services: Services, app?: import('../contracts/server.ts').App, openGateway?: OpenGateway,
  content = createRunContent(services)) {
  const accounts = createAccounts(services, app, openGateway)
  const start = createInsights(services, accounts, app, content)
  const memoryRevision = memoryRevisionReader(services.db)
  const directory = join(services.dir, 'agent')
  mkdirSync(directory, { recursive: true })
  const active = new Map<string, Promise<string>>()
  const shutdown = new AbortController()
  if (app) mountWidgetModel(app, services, accounts, { active, maxConcurrentRuns, shutdown: shutdown.signal })

  async function execute(run: Run, onText: (text: string) => void, signal: AbortSignal, insight: Insight, usage: RunUsage) {
    const stop = new AbortController()
    const cancelled = AbortSignal.any([signal, stop.signal, shutdown.signal])
    let revision: number | undefined
    const validate = () => {
      try {
        authorize(services, run)
        insight.check()
        if (revision !== undefined && memoryRevision?.(run.requester.id) !== revision) {
          throw new UserError('个人记忆已更改，请重新发送。', 409)
        }
      } catch (error) {
        stop.abort(error)
      }
    }
    const check = () => {
      if (!cancelled.aborted) validate()
      cancelled.throwIfAborted()
    }
    check()
    if (run.execution && (!personalRun(run) || run.id.startsWith('plan:'))) {
      throw new UserError('仅本人的私人对话可使用设备执行。', 403)
    }
    if (run.execution && !services.devices) throw new UserError('设备执行服务不可用，请选择服务端。', 503)
    const released = recoverModel(services.db, run)
    const mock = () => ({ text: '【开发模式 · 回显】' + run.source.text.slice(0, 500), tokensPerSecond: 60 })
    const provider = createModel(mock, insight, check, error => stop.abort(error), id => {
      if (!journal) return
      const step = 'round:' + journal.turns.length
      services.db.prepare('UPDATE agent_model_calls SET deviceStep=? WHERE id=? AND runId=?').run(step, id, run.id)
      journal.begin(step)
    })
    const { model, models } = provider
    usage.model = model.provider + '/' + model.id
    const prompt = preparePrompt(services, run, model, insight.readAttachment)
    const { history, input, binding, calendarRequest, instructions } = prompt
    // Resolve this turn's own edits first. Pi retains the initial prompt and tool results
    // across requests, including when resuming a submission after restart.
    if (personalRun(run) && !run.id.startsWith('plan:')) revision = memoryRevision?.(run.requester.id)
    const material = revision ? digest([prompt.material, revision]) : prompt.material
    const record: Insight['tool'] = (taskId, step, measurements, round) => {
      insight.tool(taskId, step, measurements, round)
      services.chat.recordToolStep?.(run, taskId, step)
    }
    const journal = run.execution && deviceJournal(services.db, run.id, binding, material)
    let last = ''
    function publish(text: string) {
      check()
      if (text.length > 32_768) throw new UserError('回复超过长度限制，请缩小问题范围后重试。', 422)
      if (text && text !== last) {
        onText(text)
        last = text
      }
    }
    const timeout = setTimeout(() => stop.abort(new UserError('助手执行超时，请稍后重试。', 504)), 180_000)
    const recheck = setInterval(validate, 1000)
    let harness: Harness | undefined
    let server: ReturnType<typeof createTools> | undefined
    try {
      if (journal) {
        return await dispatchDevice(services, run, { journal, provider, prompt, insight, usage, check, record, publish, signal: cancelled })
      }
      server = createTools(prompt.tools, () => contextFor(services, run, insight.readAttachment).tools, check, record,
        services.devices ? 'instance' : 'standalone')
      const { registry, tools } = server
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
          instructions, tools, modelTools: tools, maxTurns,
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
      const checkMaterial = () => {
        if (state.context !== material) throw new UserError('上下文或工具权限已变更，请重新发送。', 409)
      }
      if (saved?.status !== 'done') checkMaterial()
      let prior: string[] = []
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
        const submission = saved?.status === 'unanswered' && released
          ? await root.submit({ type: 'continue', requestId: run.id + ':resume:' + released }, background)
          : await root.submit({ type: 'input', content: input, requestId: run.id }, background)
        const result = await submission.wait(withAbortSignal(cancelled, background))
        await watch?.stop()
        check()
        if (result.status !== 'done') {
          if (result.reason === 'aborted') throw new DOMException('已停止回复', 'AbortError')
          throw modelFailure(result.reason ?? 'model_error', result.detail)
        }
        let messages = await replies(root)
        if (calendarRequest) {
          if (messages.some(item => calendarClaim.test(contentText(item.content))) && await missingCalendarReceipt(root)) {
            checkMaterial()
            const correction = await root.submit({ type:'input', requestId:run.id + ':calendar-check',
              content:'系统核对结果：本次尚无日历确认卡。请现在调用 propose_calendar，缺少时间请直接提问。' }, background)
            const retry = await correction.wait(withAbortSignal(cancelled, background))
            check()
            if (retry.status !== 'done') throw new UserError('未能建立日历确认卡，请在「我的」中创建日程。')
            messages = await replies(root)
            if (messages.some(item => calendarClaim.test(contentText(item.content))) && await missingCalendarReceipt(root)) {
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
          services.personal.observe(run, run.nameTopic ? topicReply(answer).body : answer)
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
          const selected = usage.model
          await measure(harness, usage).catch(() => console.warn('未能读取模型用量'))
          if (model.id.startsWith('direct:')) usage.model = selected
        }
        if ((harness || journal) && !shutdown.signal.aborted) insight.reconcile(usage)
      } finally {
        try {
          await harness?.close(background)
        } finally {
          await server?.sandbox?.close()
        }
      }
    }
  }

  const respond: Respond = async (run, onText, signal) => {
    const cleanup = pendingModelCleanup(services.db, run, signal)
    if (cleanup) await cleanup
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
    if (personalRun(run) && services.personal.forget?.(run)) {
      return '已处理这条消息的遗忘请求。原聊天记录仍会保留，之后重新保存的记忆以新操作为准。'
    }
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
  return { respond, close, accounts }
}
