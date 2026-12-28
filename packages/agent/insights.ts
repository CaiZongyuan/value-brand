import { getSystemMessageText, type TranscriptContext } from '@earendil-works/pi-ai'
import type { RunInsights } from '../contracts/agent.ts'
import type { Message } from '../contracts/index.ts'
import { type App, type Run, type Services, UserError } from '../contracts/server.ts'
import { describeFile } from '../files/media.ts'
import type { RunUsage } from './index.ts'
import { type Accounts, billingSubject, denied, ModelError } from '../model-gateway/accounts.ts'
import { meter } from '../model-gateway/meter.ts'
import { digest } from './context.ts'

type ToolStep = NonNullable<Message['toolSteps']>[number]
type Progress = Omit<RunInsights, 'tools'> & {
  steps: Record<number, ToolStep & { startedAt: number; durationMs?: number }>
}

function estimate(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return Math.ceil(Buffer.byteLength(text) / 3)
}

function contextSize({ messages }: TranscriptContext): RunInsights['context'] {
  const size = { instructions: 0, history: 0, input: 0, tools: 0 }
  const input = messages.findLastIndex(item => item.role === 'user')
  for (const [index, item] of messages.entries()) {
    if (item.role === 'system') {
      size.instructions += estimate(getSystemMessageText(item))
      if (item.toolsAdded) size.tools += estimate(item.toolsAdded)
    } else if (index === input) size.input += estimate(item.content)
    else if (item.role === 'toolResult') size.tools += estimate(item.content)
    else size.history += estimate(item.content)
  }
  return size
}

export function createInsights({ db }: Pick<Services, 'db'>, accounts: Accounts, app?: App) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_runs(
    runId TEXT PRIMARY KEY, requester TEXT NOT NULL, subject TEXT NOT NULL, mode TEXT NOT NULL,
    startedAt INTEGER NOT NULL, binding TEXT NOT NULL, progress TEXT NOT NULL
  )`)
  app?.get('/api/agent/runs/:runId', c => {
    const row = db.prepare('SELECT startedAt,progress FROM agent_runs WHERE runId=? AND requester=?')
      .get(c.req.param('runId'), c.get('user').id)
    if (!row) throw new UserError('执行记录不存在。', 404)
    const { steps, ...data }: Progress = JSON.parse(String(row.progress))
    if (data.status === 'running') data.durationMs = Math.max(0, Date.now() - Number(row.startedAt))
    const tools = Object.values(steps).map(({ name, status, startedAt, durationMs }) => ({
      name, status, durationMs: durationMs ?? Math.max(0, Date.now() - startedAt),
    }))
    return c.json({ ...data, tools } satisfies RunInsights)
  })

  return function start(run: Run) {
    const payer = billingSubject(run, db)
    const subject = { ...payer, role: payer.kind === 'user' ? run.requester.role : undefined }
    const catalog = accounts.catalog()
    const previous = db.prepare('SELECT * FROM agent_runs WHERE runId=?').get(run.id)
    const binding = digest([run.requester.id, run.conversationId, run.scope, run.agent.id, run.audienceVersion, run.source,
      ...(run.execution ? [run.execution.deviceId, run.execution.allowHandoff] : [])])
    if (previous && (previous.binding !== binding || previous.subject !== subject.id)) {
      throw new UserError('请求与原对话范围或消息不一致，请重新发送。', 409)
    }
    const startedAt = Number(previous?.startedAt ?? Date.now())
    const selected = accounts.selection(subject)
    const progress: Progress = previous ? JSON.parse(String(previous.progress)) : {
      runId: run.id, runtime: run.execution ? 'device' : 'server',
      model: selected.model?.id ?? '', reasoning: selected.reasoning, status: 'running',
      contextWindow: selected.model?.contextWindow ?? 0, context: { instructions: 0, history: 0, input: 0, tools: 0 },
      inputTokens: null, outputTokens: null, totalTokens: null, durationMs: 0, firstTokenMs: null,
      steps: {}, summary: '正在准备上下文',
    }
    if (run.execution && progress.status === 'stopped') throw new DOMException('已停止回复', 'AbortError')
    const resuming = run.execution && progress.status === 'failed'
    if (resuming) {
      progress.status = 'running'
      progress.summary = '正在恢复设备执行'
      delete progress.errorCode
    }
    if (!previous) {
      db.prepare(`INSERT INTO agent_runs(runId,requester,subject,mode,startedAt,binding,progress) VALUES (?,?,?,?,?,?,?)`)
        .run(run.id, run.requester.id, subject.id, catalog.mode, startedAt, binding, JSON.stringify(progress))
    }
    const usage = meter(db, accounts, run.id, subject)
    const replay = progress.status !== 'running'
    const model = catalog.models.find(item => item.id === progress.model)
    function save() {
      if (replay) return
      db.prepare('UPDATE agent_runs SET progress=? WHERE runId=?').run(JSON.stringify(progress), run.id)
    }
    if (resuming) save()
    function check() {
      if (!catalog.models.length) throw new UserError('尚未配置助手模型，请管理员设置 MODEL_ID。', 503)
      if (!model?.levels.includes(progress.reasoning) || (previous && previous.mode !== catalog.mode)) throw denied()
      accounts.check(subject, model.id)
      return model
    }
    function attempt(transcript: TranscriptContext, outputLimit: number) {
      const selected = check()
      const body = transcript.messages.map(({ role, content }) => ({ role, content }))
      progress.context = contextSize(transcript)
      progress.summary = '正在生成回复'
      save()
      // Reserve by UTF-8 byte size plus framing, independently of the approximate UI token breakdown.
      const bound = Buffer.byteLength(JSON.stringify(transcript.messages)) + 256
      // Pi enforces a minimum of 16 for Responses. Budget-based Claude thinking also needs answer room.
      let minOutput = selected.api === 'openai-responses' ? 16 : 1
      if (selected.api === 'anthropic-messages' && progress.reasoning !== 'off' && !selected.compat?.forceAdaptiveThinking) {
        minOutput = 2048
      }
      return usage.reserve(progress.model, digest(body), bound, outputLimit, minOutput)
    }
    function updateTokens() {
      const totals = usage.totals()
      progress.inputTokens = totals.unknown ? null : totals.inputTokens
      progress.outputTokens = totals.unknown ? null : totals.outputTokens
      progress.totalTokens = totals.unknown ? null : totals.totalTokens
      if (totals.unknown) progress.errorCode = 'settlement_unknown'
      else if (progress.errorCode === 'settlement_unknown') delete progress.errorCode
    }
    function settle(...args: Parameters<typeof usage.settle>) {
      usage.settle(...args)
      updateTokens()
      save()
    }
    const attachments = new Map<string, Promise<string>>()
    const readAttachment: NonNullable<Run['readAttachment']> = async (id, mime, data, access) => {
      const selected = check()
      if (catalog.mode !== 'direct' || !catalog.apiKey) {
        throw new UserError('当前模型接入方式暂不支持图片或 PDF 识读，请提供文字版。', 403)
      }
      const cached = attachments.get(id)
      if (cached) return cached
      const result = describeFile(mime, data, {
        signal: access.signal,
        check() {
          access.check()
          check()
        },
      }, selected, catalog.apiKey, () => {
        // Encoded size cannot bound page count or visual tokens. Hold the configured input window.
        const attempt = usage.reserve(selected.id, 'attachment:' + digest(id), selected.contextWindow,
          Math.min(selected.maxTokens, 2500), 1)
        return { maxTokens: attempt.maxTokens, settle: (counts, status) => settle(attempt.id, counts, status) }
      })
      attachments.set(id, result)
      return result
    }
    function reconcile(measured: RunUsage) {
      if (!run.execution) usage.reconcile(measured)
      // Pi measures its own stream only. Include the separately metered attachment in the operations report.
      const totals = usage.totals()
      // Device turns stream directly through the meter, without a second server-side Pi Harness.
      if (!totals.attachments && !run.execution) return
      measured.inputTokens = totals.unknown ? null : totals.inputTokens
      measured.outputTokens = totals.unknown ? null : totals.outputTokens
      measured.totalTokens = totals.unknown ? null : totals.totalTokens
      if (totals.attachments || totals.unknown) measured.cost = null
    }
    function token() {
      if (progress.firstTokenMs !== null) return
      progress.firstTokenMs = Math.max(0, Date.now() - startedAt)
      save()
    }
    function tool(taskId: number, step: ToolStep) {
      if (run.execution && progress.steps[taskId]?.status === step.status) return
      const now = Date.now()
      const startedAt = progress.steps[taskId]?.startedAt ?? now
      const durationMs = step.status === 'running' ? undefined : Math.max(0, now - startedAt)
      progress.steps[taskId] = { ...step, startedAt, durationMs }
      progress.summary = step.status === 'running' ? '正在调用工具' : '正在核对工具结果'
      save()
    }
    function finish(status: Exclude<RunInsights['status'], 'running'>, error?: unknown) {
      if (replay) return
      updateTokens()
      progress.durationMs = Math.max(0, Date.now() - startedAt)
      progress.status = status
      progress.summary = { succeeded: '回复已完成', failed: '执行失败', stopped: '执行已停止' }[status]
      if (error instanceof ModelError) progress.errorCode = error.code
      else if (error instanceof UserError && error.status === 403) progress.errorCode = 'access_denied'
      else if (status === 'failed') progress.errorCode ??= 'model_error'
      for (const step of Object.values(progress.steps)) {
        if (step.status === 'running') {
          step.status = 'failed'
          step.durationMs = Math.max(0, Date.now() - step.startedAt)
        }
      }
      save()
    }
    function handoff() {
      progress.runtime = 'handoff'
      save()
    }
    return { check, attempt, settle, reject: usage.reject, readAttachment, token, tool, finish, handoff, reconcile, catalog, reasoning: progress.reasoning,
      credentials: () => accounts.credentials(subject, check()) }
  }
}

export type Insight = ReturnType<ReturnType<typeof createInsights>>
