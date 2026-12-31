import { contentText, type Message, type ToolCall } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { DeviceSession } from '../contracts/device-server.ts'
import { imageCard } from '../contracts/image-card.ts'
import { topicReply } from '../contracts/reply.ts'
import type { DeviceOutcome, DeviceStep, DeviceStepResult, DeviceTurn } from '../contracts/device.ts'
import { type Run, type Services, UserError } from '../contracts/server.ts'
import { calendarClaim, digest, interruptible, maxTurns, preparePrompt } from './context.ts'
import type { deviceJournal } from './device-journal.ts'
import { calls, deviceTools, local, streamTurn } from './device-model.ts'
import type { RunUsage } from './index.ts'
import type { Insight } from './insights.ts'
import { measureTool } from './measurements.ts'
import { type createModel, modelFailure } from './model.ts'
import { executeTool, maxOutputBytes } from './tools.ts'

const request = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('generate'), round: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal('tool'), callId: z.string().min(1).max(512), local: z.strictObject({
    text: z.string().refine(value => Buffer.byteLength(value) <= maxOutputBytes), error: z.boolean().optional(),
  }).optional() }),
  z.strictObject({ kind: z.literal('finish') }),
])

type Execution = {
  journal: ReturnType<typeof deviceJournal>
  provider: ReturnType<typeof createModel>
  prompt: ReturnType<typeof preparePrompt>
  insight: Insight
  usage: RunUsage
  check: () => void
  record: Insight['tool']
  publish: (text: string) => void
  signal: AbortSignal
}

const outOfOrder = () => new UserError('执行步骤与当前模型轮次不符。', 409)
const needsDevice = () => new UserError('该步骤需要原设备确认并返回结果。', 409)

export async function dispatchDevice(services: Services, run: Run, execution: Execution) {
  const broker = services.devices!
  const { journal, prompt, provider, insight, publish, record } = execution
  const { turns, receipts } = journal
  const closed = new AbortController()
  const signal = AbortSignal.any([execution.signal, closed.signal])
  const tools = journal.finished ? [] : deviceTools(prompt.tools, broker.capabilities(run))
  function check() {
    signal.throwIfAborted()
    execution.check()
  }
  function requireCapability(name: string) {
    if (local(name) && !broker.capabilities(run).includes(name)) throw new UserError('设备工具权限已失效。', 403)
  }
  function refresh() {
    check()
    const current = preparePrompt(services, run, provider.model, insight.readAttachment)
    if (current.binding !== prompt.binding || current.material !== prompt.material) {
      throw new UserError('上下文或工具权限已变更，请重新发送。', 409)
    }
    return current.tools
  }
  function text(partial = '') {
    return [...turns.map(turn => contentText(turn.content)), partial].filter(Boolean).join('\n\n')
  }
  function final() {
    const last = turns.at(-1)
    return last && !calls(last).length && last.stopReason === 'stop'
  }
  function hasCalendarReceipt() {
    return turns.flatMap(calls).some(call => {
      const receipt = receipts.get(call.id)
      return call.name === 'propose_calendar' && receipt && !receipt.result.error
    })
  }
  function answer() {
    check()
    if (!journal.finished || !final()) throw outOfOrder()
    return text()
  }
  function messages() {
    const history: Message[] = [...prompt.history, { role: 'user', content: prompt.input, timestamp: run.source.createdAt }]
    for (const turn of turns) {
      history.push(turn)
      for (const call of calls(turn)) {
        const receipt = receipts.get(call.id)
        if (!receipt) throw outOfOrder()
        history.push({ role: 'toolResult', toolName: call.name, toolCallId: call.id, timestamp: turn.timestamp,
          content: [{ type: 'text', text: receipt.result.text }], isError: !!receipt.result.error })
      }
    }
    return history
  }

  async function generate(round: number, handoff: boolean): Promise<DeviceTurn> {
    if (round >= maxTurns) throw modelFailure('turn_limit', undefined)
    if (!turns[round]) {
      if (round !== turns.length || final() || journal.finished) throw outOfOrder()
      const history = messages()
      const capabilities = handoff ? [] : broker.capabilities(run)
      const available = tools.filter(tool => !local(tool.name) || capabilities.includes(tool.name))
      const instructions = prompt.instructions + (handoff
        ? '\n原设备已离线。仅使用已确认的结果和当前工具，依赖本机的新步骤请本人回到原设备处理。'
        : '\n查询本机时间、备注、健康、日历忙闲或文件时使用对应的本机工具。仅依据本人确认的结果，拒绝或无法取得时说明缺口。')
      journal.ready()
      const turn = await streamTurn(provider, insight.reasoning, instructions, history, available, turns, signal, partial => {
        if (!prompt.calendarRequest) publish(text(partial))
      })
      refresh()
      const requested = calls(turn)
      if (requested.length && round + 1 === maxTurns) throw modelFailure('turn_limit', undefined)
      if (prompt.calendarRequest && !requested.length && calendarClaim.test(text(contentText(turn.content))) && !hasCalendarReceipt()) {
        throw new UserError('没有取得日历工具回执，请在「我的」中创建日程。')
      }
      journal.commit(turn)
      turns.push(turn)
      if (!prompt.calendarRequest) publish(text())
      // Chat orders steps by first insertion. Register mixed local/server calls in the model's order.
      for (const call of requested) recordTool(call)
    }
    const saved = turns[round]
    const requested = calls(saved).map(({ id, name, arguments: args }) => {
      const completed = receipts.has(id)
      if (!completed) requireCapability(name)
      return { id, name, args: structuredClone(args), ...(completed && { completed: true }) }
    })
    return { text: contentText(saved.content), calls: requested }
  }

  function recordTool({ id, name, arguments: args }: ToolCall) {
    const taskId = turns.flatMap(calls).findIndex(call => call.id === id) + 1
    const round = turns.findIndex(turn => calls(turn).some(call => call.id === id)) + 1
    const result = receipts.get(id)?.result
    record(taskId, { name, status: !result ? 'running' : result.error ? 'failed' : 'done' },
      measureTool(name, args, result?.text, result?.error), round)
  }
  function approvedFile(call: ToolCall, supplied: DeviceOutcome) {
    if (supplied.error) return
    const image = call.name === 'create_image'
    if (!image && call.name !== 'create_document') return
    const args = call.arguments
    const name = image ? '生活卡片.svg' : String(args.name)
    const expected = image ? imageCard(String(args.title), args.lines as string[]) : args.content
    if (!services.files.publishDeviceFile || supplied.text !== expected) {
      throw new UserError('设备交付的文件与已确认的内容不一致。', 409)
    }
    return { name, image, publish: services.files.publishDeviceFile }
  }

  async function tool(callId: string, supplied?: DeviceOutcome) {
    const saved = receipts.get(callId)
    const localDigest = supplied && digest(supplied)
    if (saved) {
      if (supplied && saved.localDigest !== localDigest) throw new UserError('工具回执与原结果冲突。', 409)
      return { ...saved.result }
    }
    const last = turns.at(-1)
    const call = last && calls(last).find(item => item.id === callId)
    if (!call || journal.finished) throw outOfOrder()
    const { name } = call
    let result: DeviceOutcome
    if (local(name)) {
      if (!supplied) throw needsDevice()
      requireCapability(name)
      const file = approvedFile(call, supplied)
      journal.begin('tool:' + callId)
      if (file) {
        const link = await file.publish(run, file.name, supplied.text, file.image, signal, () => {
          check()
          requireCapability(name)
        })
        result = { text: link }
      } else {
        result = supplied.error ? { text: '本人未分享或设备无法提供该资料。', error: true } : supplied
      }
    } else {
      if (supplied) throw new UserError('服务端工具不能由设备回填。', 403)
      const spec = refresh().find(item => item.name === name)
      if (!spec) throw new UserError('工具权限已失效。', 403)
      journal.begin('tool:' + callId)
      try {
        result = { text: await executeTool(spec, structuredClone(call.arguments), signal, check) }
      } catch (error) {
        check()
        result = { text: (error as Error).message, error: true }
      }
      refresh()
    }
    const receipt = { result, localDigest }
    journal.commit(receipt)
    receipts.set(callId, receipt)
    recordTool(call)
    return { ...result }
  }

  async function step(input: DeviceStep): Promise<DeviceStepResult> {
    check()
    const parsed = request.safeParse(input)
    if (!parsed.success) throw new UserError('设备执行参数无效。')
    const data = parsed.data
    if (!journal.finished) refresh()
    if (data.kind === 'generate') return { kind: 'turn', turn: await generate(data.round, false) }
    if (data.kind === 'tool') return { kind: 'result', result: await tool(data.callId, data.local) }
    if (!final()) throw outOfOrder()
    journal.mark('finish')
    return { kind: 'done' }
  }

  async function complete() {
    insight.handoff()
    while (!journal.finished) {
      refresh()
      journal.ready()
      if (final()) {
        journal.mark('finish')
        break
      }
      const pending = turns.flatMap(calls).filter(call => !receipts.has(call.id))
      if (pending.some(call => local(call.name))) throw needsDevice()
      for (const call of pending) await tool(call.id)
      await generate(turns.length, true)
    }
    return answer()
  }

  // Accept a single ordered stream of steps. Handoff fences new RPCs immediately and waits for
  // already accepted operations to record their authoritative outcomes before continuing.
  let queue = Promise.resolve()
  let takeover: Promise<string> | undefined
  const session: DeviceSession = {
    tools: structuredClone(tools), answer,
    async step(input) {
      if (takeover || closed.signal.aborted) throw outOfOrder()
      const result = queue.then(() => step(input))
      queue = result.then(() => {}, () => {})
      return result
    },
    async handoff() {
      check()
      if (!run.execution?.allowHandoff) throw new UserError('本人未允许服务端接续。', 403)
      takeover ??= queue.then(complete)
      return takeover
    },
  }
  try {
    journal.ready()
    if (!journal.finished) {
      // A shutdown may have interrupted the chat/insight update after SQLite committed a receipt.
      for (const call of turns.flatMap(calls)) recordTool(call)
      await interruptible(broker.dispatch(run, session, signal), signal)
    }
    const result = answer()
    publish(result)
    check()
    if (!journal.observed) {
      services.personal.observe(run, run.nameTopic ? topicReply(result).body : result)
      journal.mark('observed')
    }
    return result
  } finally {
    closed.abort()
    await Promise.allSettled([queue, takeover])
    for (const { usage: { cost } } of turns) {
      if (cost.total > 0 || cost.totalFromProvider) execution.usage.cost = (execution.usage.cost ?? 0) + cost.total
    }
  }
}
