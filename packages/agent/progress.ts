import { z } from 'zod'
import { reasoningLevels, type ModelRound, type RunInsights, type ToolInsight } from '../contracts/agent.ts'
import { publicDomain, safeSummary } from './measurements.ts'

export type Round = ModelRound & {
  callId: number
  thinkingSince?: number
  summarySource?: 'personal.responses.summary_text'
}
export type Progress = Omit<RunInsights, 'tools' | 'rounds'> & {
  steps: Record<number, ToolInsight & { startedAt: number }>
  rounds?: Round[]
}

// Only these fields may cross the API boundary, including for older stored records.
const count = z.int().nonnegative()
const optionalCount = count.optional().catch(undefined)
const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const context = z.object({ instructions: count, history: count, input: count, tools: count })
const item = z.object({
  kind: z.enum(['instructions', 'toolSchema', 'user', 'assistant', 'toolResult', 'input']),
  tokens: count, name: toolName.optional().catch(undefined), count: optionalCount,
})
const round = z.object({
  index: count, status: z.enum(['running', 'done', 'failed', 'stopped']), offsetMs: count, durationMs: count,
  firstTokenMs: optionalCount, thinkingMs: optionalCount, thinkingActive: z.boolean().optional(),
  publicSummary: z.string().transform(text => safeSummary(text)).optional().catch(undefined),
  context, items: z.array(item).optional(), toolNames: z.array(toolName),
  inputTokens: count.nullable(), outputTokens: count.nullable(), cacheReadTokens: optionalCount,
  cacheWriteTokens: optionalCount, reasoningTokens: optionalCount, costUsd: z.number().nonnegative().optional().catch(undefined),
})
const tool = z.object({
  name: toolName, status: z.enum(['running', 'done', 'failed']), durationMs: optionalCount, offsetMs: optionalCount,
  round: optionalCount, inputBytes: optionalCount, outputBytes: optionalCount, resultCount: optionalCount,
  domains: z.array(z.string()).transform(list => list.filter(host => publicDomain('https://' + host) === host).slice(0, 5)).optional(),
})
const sources = z.object({
  historyMessages: count, historyExcluded: count, attachments: count, toolCount: count,
  memoryCount: optionalCount, skillCount: optionalCount, goalCount: optionalCount, memoryEnabled: z.boolean().optional(),
})
const run = z.object({
  runId: z.string(), runtime: z.enum(['server', 'device', 'handoff']).optional(), model: z.string(),
  reasoning: z.enum(reasoningLevels), status: z.enum(['running', 'succeeded', 'failed', 'stopped']),
  contextWindow: count, context, inputTokens: count.nullable(), outputTokens: count.nullable(), totalTokens: count.nullable(),
  durationMs: count, firstTokenMs: count.nullable(), tools: z.array(tool), rounds: z.array(round).optional(),
  sources: sources.optional(),
  summary: z.enum(['正在准备上下文', '正在恢复设备执行', '正在生成回复', '正在调用工具', '正在核对工具结果',
    '回复已完成', '执行失败', '执行已停止']).optional().catch(undefined),
  errorCode: z.enum(['settlement_unknown', 'model_error', 'access_denied', 'quota_exhausted', 'rate_limited',
    'gateway_unavailable', 'model_not_allowed', 'account_not_ready']).optional().catch(undefined),
})

export function stopThinking(round: Round, now: number) {
  if (round.thinkingSince === undefined) return
  round.thinkingMs = (round.thinkingMs ?? 0) + Math.max(0, now - round.thinkingSince)
  round.thinkingActive = false
  delete round.thinkingSince
}

export function publicRun(progressJson: string, startedAt: number, details: boolean): RunInsights {
  const data: Progress = JSON.parse(progressJson)
  const now = Date.now()
  if (data.status === 'running') data.durationMs = Math.max(0, now - startedAt)
  for (const current of data.rounds ?? []) {
    if (!details) delete current.items
    if (current.summarySource !== 'personal.responses.summary_text') delete current.publicSummary
    if (current.status === 'running') {
      current.durationMs = Math.max(0, data.durationMs - current.offsetMs)
      if (current.thinkingSince !== undefined) {
        current.thinkingMs = (current.thinkingMs ?? 0) + Math.max(0, now - current.thinkingSince)
      }
    }
  }
  const tools = Object.values(data.steps ?? {}).map(step => ({
    ...step, offsetMs: step.offsetMs ?? Math.max(0, step.startedAt - startedAt),
    durationMs: step.durationMs ?? Math.max(0, now - step.startedAt),
  }))
  return run.parse({ ...data, tools })
}
