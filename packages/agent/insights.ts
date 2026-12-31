import type { AssistantMessageEvent, TranscriptContext, Usage } from '@earendil-works/pi-ai'
import type { Reasoning, RunInsights } from '../contracts/agent.ts'
import type { Message } from '../contracts/index.ts'
import { type App, type Run, type Services, UserError } from '../contracts/server.ts'
import { describeFile } from '../files/media.ts'
import type { RunUsage } from './index.ts'
import { type Accounts, billingSubject, denied, type MemberFunding, ModelError } from '../model-gateway/accounts.ts'
import { directKey, type CatalogModel } from '../model-gateway/catalog.ts'
import { meter } from '../model-gateway/meter.ts'
import { digest, interruptible, personalRun } from './context.ts'
import { measureContext, promptSources, responseSummary, type ToolMeasurements } from './measurements.ts'
import { publicRun, stopThinking, type Progress, type Round } from './progress.ts'
import { createRunContent } from './run-content.ts'

export { publicRun }

type ToolStep = NonNullable<Message['toolSteps']>[number]

// Provider access and billing do not require a chat run, transcript archive or Pi storage.
export function createModelAccess(accounts: Accounts, subject: Parameters<Accounts['check']>[0], usage: ReturnType<typeof meter>,
  { model, reasoning }: { model?: CatalogModel; reasoning: Reasoning }, turn?: string) {
  const catalog = accounts.catalog()
  function check() {
    if (!catalog.models.length && catalog.mode === 'new-api') {
      throw new UserError('暂无可用模型，请管理员在「模型账户」配置 New API 渠道并同步。', 503)
    }
    if (!catalog.models.length) throw new UserError('尚未配置助手模型，请管理员设置 MODEL_ID。', 503)
    if (!model?.levels.includes(reasoning)) throw denied()
    accounts.check(subject, model.id)
    if (model.channelId && accounts.catalog().models.find(item => item.id === model.id)?.channelVersion !== model.channelVersion) {
      throw new ModelError('account_not_ready', '模型渠道已变更，请重新选择模型。', 409)
    }
    return model
  }
  function credentials(funding?: MemberFunding) {
    return accounts.credentials(subject, check(), funding)
  }
  function preparePricing() {
    return accounts.preparePricing(subject, check().id)
  }
  function attempt(transcript: TranscriptContext, outputLimit: number) {
    const selected = check()
    const key = turn ?? digest(transcript.messages.map(({ role, content }) => ({ role, content })))
    // Reserve by UTF-8 byte size plus framing, independently of the approximate UI token breakdown.
    const bound = Buffer.byteLength(JSON.stringify(transcript.messages)) + 256
    // Pi enforces a minimum of 16 for Responses. Budget-based Claude thinking also needs answer room.
    let minOutput = selected.api === 'openai-responses' ? 16 : 1
    if (selected.api === 'anthropic-messages' && reasoning !== 'off' && !selected.compat?.forceAdaptiveThinking) {
      minOutput = 2048
    }
    return usage.reserve(selected.id, key, bound, outputLimit, minOutput)
  }
  return { catalog, reasoning, check, credentials, preparePricing, attempt, reject: usage.reject, settle: usage.settle }
}

export function createInsights(services: Pick<Services, 'db'> & { dir?: string }, accounts: Accounts, app?: App,
  content = createRunContent(services)) {
  const { db } = services
  db.exec(`CREATE TABLE IF NOT EXISTS agent_runs(
    runId TEXT PRIMARY KEY, requester TEXT NOT NULL, subject TEXT NOT NULL, mode TEXT NOT NULL,
    startedAt INTEGER NOT NULL, binding TEXT NOT NULL, progress TEXT NOT NULL
  )`)
  app?.get('/api/agent/runs/:runId', c => {
    const row = db.prepare('SELECT startedAt,progress,subject FROM agent_runs WHERE runId=? AND requester=?')
      .get(c.req.param('runId'), c.get('user').id)
    if (!row) throw new UserError('执行记录不存在。', 404)
    const info = publicRun(String(row.progress), Number(row.startedAt), true)
    if (info.errorCode === 'settlement_unknown' || info.errorCode === 'model_error') {
      const calls = db.prepare(`SELECT id,state,inputTokens,outputTokens,costMicros,totalTokens,hasResult,reviewedAt
        FROM agent_model_calls WHERE runId=? AND subject=?`).all(info.runId, row.subject)
      const progress: Progress = JSON.parse(String(row.progress))
      for (const round of info.rounds ?? []) {
        const id = progress.rounds?.find(item => item.index === round.index)?.callId
        const call = calls.find(item => item.id === id && item.reviewedAt && item.state === 'settled')
        if (!call) continue
        round.inputTokens = Number(call.inputTokens)
        round.outputTokens = Number(call.outputTokens)
        if (typeof call.costMicros === 'number') round.costUsd = call.costMicros / 1_000_000
      }
      if (calls.some(item => item.reviewedAt) && calls.every(item => item.state === 'settled' || item.state === 'rejected')) {
        if (info.errorCode === 'settlement_unknown') delete info.errorCode
        for (const field of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
          info[field] = calls.reduce((sum, call) => sum + Number(call[field]), 0)
        }
        if (calls.some(item => item.reviewedAt && !item.hasResult && item.state === 'settled')) {
          info.summary = '模型调用已计费，结果缺失。'
        }
      }
    }
    if (c.req.query('content') === '1' && info.runId === c.req.param('runId')) content.attachDetails(info, c.get('user').id)
    return c.json(info)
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
      steps: {}, rounds: [], summary: '正在准备上下文',
    }
    if (run.execution && progress.status === 'stopped') throw new DOMException('已停止回复', 'AbortError')
    const resuming = progress.status === 'failed' && (run.execution || progress.errorCode === 'settlement_unknown')
    if (resuming) {
      progress.status = 'running'
      progress.summary = run.execution ? '正在恢复设备执行' : '正在准备上下文'
      delete progress.errorCode
    }
    if (!previous) {
      db.prepare(`INSERT INTO agent_runs(runId,requester,subject,mode,startedAt,binding,progress) VALUES (?,?,?,?,?,?,?)`)
        .run(run.id, run.requester.id, subject.id, catalog.mode, startedAt, binding, JSON.stringify(progress))
    }
    const usage = meter(db, accounts, run.id, subject)
    const replay = progress.status !== 'running'
    const model = previous && previous.mode !== catalog.mode ? undefined : catalog.models.find(item => item.id === progress.model)
    const access = createModelAccess(accounts, subject, usage, { model, reasoning: progress.reasoning })
    const { check, credentials, preparePricing } = access
    function save() {
      if (replay) return
      db.prepare('UPDATE agent_runs SET progress=? WHERE runId=?').run(JSON.stringify(progress), run.id)
    }
    if (resuming) save()
    function updateTokens() {
      const totals = usage.totals()
      progress.inputTokens = totals.unknown ? null : totals.inputTokens
      progress.outputTokens = totals.unknown ? null : totals.outputTokens
      progress.totalTokens = totals.unknown ? null : totals.totalTokens
      if (totals.unknown) progress.errorCode = 'settlement_unknown'
      else if (progress.errorCode === 'settlement_unknown') delete progress.errorCode
    }
    function readCounts(round: Round, counts?: Usage) {
      const row = db.prepare("SELECT inputTokens,outputTokens,costMicros FROM agent_model_calls WHERE id=? AND runId=? AND state='settled'")
        .get(round.callId, run.id)
      if (!row) return
      round.inputTokens = Number(row.inputTokens)
      round.outputTokens = Number(row.outputTokens)
      if (typeof row.costMicros === 'number') round.costUsd = row.costMicros / 1_000_000
      if (counts) {
        round.cacheReadTokens = counts.cacheRead
        round.cacheWriteTokens = counts.cacheWrite
        round.reasoningTokens = counts.reasoning
      }
    }
    function endRound(round: Round, status: Round['status'], now: number) {
      stopThinking(round, now)
      round.durationMs = Math.max(0, now - startedAt - round.offsetMs)
      round.status = status
    }
    function beginRound(transcript: TranscriptContext, id: number | bigint, apiKey?: string) {
      const now = Date.now()
      const rounds = progress.rounds ??= []
      const last = rounds.at(-1)
      if (last?.status === 'running') endRound(last, 'failed', now)
      const measured = measureContext(transcript, Object.values(progress.steps).map(step => step.name))
      const round: Round = {
        ...measured, callId: Number(id), index: rounds.length + 1, status: 'running',
        offsetMs: Math.max(0, now - startedAt), durationMs: 0, inputTokens: null, outputTokens: null,
      }
      rounds.push(round)
      progress.context = round.context
      progress.sources ??= promptSources(run, measured.items, round.toolNames.length)
      progress.sources.toolCount = round.toolNames.length
      progress.summary = '正在生成回复'
      save()

      const capture = content.begin(run, round.index, transcript, measured.items, apiKey)
      const allowSummary = model?.api === 'openai-responses' && personalRun(run) && !run.id.startsWith('plan:') &&
        !progress.sources.attachments && !transcript.messages.some(message => message.role === 'toolResult')
      function providerEvent(event: unknown) {
        if (!allowSummary) return
        const summary = responseSummary(event, transcript, apiKey)
        if (summary) {
          round.summarySource = 'personal.responses.summary_text'
          round.publicSummary = summary
        }
      }
      function stream(event: AssistantMessageEvent) {
        if (round.status !== 'running') return
        capture?.(event)
        const now = Date.now()
        if (event.type === 'done' || event.type === 'error') {
          const counts = (event.type === 'done' ? event.message : event.error).usage
          readCounts(round, counts)
          endRound(round, event.type === 'done' ? 'done' : event.reason === 'aborted' ? 'stopped' : 'failed', now)
          updateTokens()
          save()
          return
        }
        if (event.type === 'thinking_start' || event.type === 'thinking_delta') {
          if (round.thinkingActive) return
          round.thinkingSince = now
          round.thinkingActive = true
          save()
          return
        }
        // Completions can defer thinking_end until after the entire answer has streamed.
        const changed = round.thinkingActive
        stopThinking(round, now)
        if (round.firstTokenMs === undefined &&
          ((event.type === 'text_delta' && event.delta) || (event.type === 'text_end' && event.content))) {
          round.firstTokenMs = Math.max(0, now - startedAt - round.offsetMs)
          progress.firstTokenMs ??= Math.max(0, now - startedAt)
          save()
        } else if (changed) save()
      }
      return { providerEvent, stream }
    }
    const attachments = new Map<string, Promise<string>>()
    function attachmentRoute(signal: AbortSignal, funding: () => MemberFunding | undefined) {
      if (catalog.mode === 'new-api') return { mode: catalog.mode, credentials: () => interruptible(credentials(funding()), signal) }
      const apiKey = directKey(catalog, check())
      if (catalog.mode === 'direct' && apiKey) return { mode: catalog.mode, apiKey }
      throw new UserError('当前模型接入方式暂不支持图片或 PDF 识读，请提供文字版。', 403)
    }
    const readAttachment: NonNullable<Run['readAttachment']> = async (id, mime, data, access) => {
      function authorize() {
        access.check()
        if (!personalRun(run)) throw denied()
        return check()
      }
      if (catalog.mode === 'new-api') await preparePricing()
      const selected = authorize()
      let result = attachments.get(id)
      if (!result) {
        let funding: MemberFunding | undefined
        let callId: number | bigint
        const route = attachmentRoute(access.signal, () => funding)
        const upstream = selected.upstream ? { ...selected, id: selected.upstream } : selected
        result = describeFile(mime, data, { signal: access.signal, check: authorize }, upstream, route, () => {
          // Encoded size cannot bound page count or visual tokens. Hold the configured input window.
          const attempt = usage.reserve(selected.id, 'attachment:' + digest(id), selected.contextWindow,
            Math.min(selected.maxTokens, 2500), 1)
          callId = attempt.id
          funding = attempt.funding
          return {
            maxTokens: attempt.maxTokens,
            reject: () => usage.reject(attempt.id),
            settle(counts, status) {
              usage.settle(attempt.id, counts, status)
              updateTokens()
              save()
            },
          }
        }).then(text => {
          db.prepare('UPDATE agent_model_calls SET hasResult=1 WHERE id=? AND runId=?').run(callId, run.id)
          return text
        })
        attachments.set(id, result)
        result.catch(() => attachments.delete(id))
      }
      const text = await result
      authorize()
      return text
    }
    function reconcile(measured: RunUsage) {
      if (!run.execution) {
        usage.reconcile(measured)
        for (const round of progress.rounds ?? []) {
          if (round.inputTokens === null) readCounts(round)
        }
      }
      // Pi measures its own stream only. Include the separately metered attachment in the operations report.
      const totals = usage.totals()
      measured.cost = totals.costMicros === null ? null : totals.costMicros / 1_000_000
      // Device turns stream directly through the meter, without a second server-side Pi Harness.
      if (!totals.attachments && !run.execution) return
      measured.inputTokens = totals.unknown ? null : totals.inputTokens
      measured.outputTokens = totals.unknown ? null : totals.outputTokens
      measured.totalTokens = totals.unknown ? null : totals.totalTokens
    }
    function tool(taskId: number, step: ToolStep, measurements?: ToolMeasurements, round?: number) {
      const previous = progress.steps[taskId]
      if (previous?.status === step.status) return
      const now = Date.now()
      const start = previous?.startedAt ?? now
      progress.steps[taskId] = {
        name: step.name, status: step.status, ...measurements, startedAt: start,
        durationMs: step.status === 'running' ? undefined : Math.max(0, now - start),
        offsetMs: Math.max(0, start - startedAt), round: previous?.round ?? round ?? progress.rounds?.at(-1)?.index,
      }
      progress.summary = step.status === 'running' ? '正在调用工具' : '正在核对工具结果'
      save()
    }
    function finish(status: Exclude<RunInsights['status'], 'running'>, error?: unknown) {
      content.end(run.id)
      if (replay) return
      updateTokens()
      progress.durationMs = Math.max(0, Date.now() - startedAt)
      progress.status = status
      progress.summary = { succeeded: '回复已完成', failed: '执行失败', stopped: '执行已停止' }[status]
      if (error instanceof ModelError) progress.errorCode = error.code
      else if (error instanceof UserError && error.status === 403) progress.errorCode = 'access_denied'
      else if (status === 'failed') progress.errorCode ??= 'model_error'
      for (const round of progress.rounds ?? []) {
        if (round.status === 'running') endRound(round, status === 'stopped' ? 'stopped' : 'failed', Date.now())
      }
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
    return { ...access, beginRound, readAttachment, tool, finish, handoff, reconcile }
  }
}

export type Insight = ReturnType<ReturnType<typeof createInsights>>
