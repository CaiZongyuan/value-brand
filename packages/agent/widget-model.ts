import { randomUUID } from 'node:crypto'
import { contentText } from '@earendil-works/pi-ai'
import { bodyLimit } from 'hono/body-limit'
import { stream } from 'hono/streaming'
import { z } from 'zod'
import type { Reasoning } from '../contracts/agent.ts'
import { type App, type Services, UserError } from '../contracts/server.ts'
import { inlineExample } from '../light-apps/widgets/inline-example.ts'
import { widgetProtocol } from '../light-apps/widgets/protocol.ts'
import { widgetLimits } from '../light-apps/widgets/types.ts'
import { projectInstructions } from '../light-apps/projects/protocol.ts'
import type { Accounts } from '../model-gateway/accounts.ts'
import { meter, pendingCharge } from '../model-gateway/meter.ts'
import { gatewayOrigin } from '../new-api/index.ts'
import { digest } from './context.ts'
import { createModelAccess } from './insights.ts'
import { createModel, modelFailure } from './model.ts'

const identifier = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const requestBody = z.strictObject({
  requestId: identifier.optional(),
  purpose: z.enum(['develop', 'project', 'ask']),
  prompt: z.string().refine(text => !!text.trim() && !/[\0\p{Cs}]/u.test(text)),
})
const limit = bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new UserError('轻应用请求过大。', 413) } })
const instructions = {
  project: projectInstructions,
  develop: '按开发协议创建或修改 Fioly 轻应用。新建时返回完整单页 HTML，协议要求局部编辑时只返回精确替换的 JSON 补丁。保留已有状态字段。仅输出所要求的格式。',
  ask: '你是 Fioly 轻应用中的个人助手。仅根据本次提供的材料简洁回答用户的问题。',
}

type Capacity = { active: Map<string, Promise<string>>; maxConcurrentRuns: number; shutdown: AbortSignal }
type Progress = (characters: number) => void
const ndjson = 'application/x-ndjson'

export function mountWidgetModel(app: App, { db }: Services, accounts: Accounts, { active, maxConcurrentRuns, shutdown }: Capacity) {
  // A client can recover a lost final frame briefly. Neither the prompt nor the result enters durable storage.
  const replies = new Map<string, { text: string; sessionId: string; model: string; binding: string; expiry: NodeJS.Timeout }>()
  function forget(runId: string) {
    clearTimeout(replies.get(runId)?.expiry)
    replies.delete(runId)
  }
  shutdown.addEventListener('abort', () => {
    for (const id of replies.keys()) forget(id)
  }, { once: true })
  app.post('/api/light-apps/model', limit, async c => {
    const user = c.get('user')
    const session = c.get('authSession')
    if (!user || !session) throw new UserError('请重新登录', 401)
    const raw = await c.req.text()
    const payload = JSON.parse(raw)
    if (payload?.purpose !== 'project' && Buffer.byteLength(raw) > 192 * 1024) throw new UserError('轻应用请求过大。', 413)
    const body = requestBody.safeParse(payload)
    if (!body.success) throw new UserError('轻应用模型请求格式有误。')
    const { purpose, prompt } = body.data
    const ids = c.req.queries('requestId')
    const query = ids?.[0]
    if (ids && (ids.length !== 1 || !identifier.safeParse(query).success || body.data.requestId && body.data.requestId !== query)) {
      throw new UserError('轻应用调用编号有误。')
    }
    const requestId = query ?? body.data.requestId
    if (Buffer.byteLength(prompt) > (purpose === 'project' ? 640 : 160) * 1024) throw new UserError('轻应用提示词过长。', 413)

    const live = db.prepare(`SELECT 1 FROM auth_session s JOIN auth_user u ON u.id=s.userId
      WHERE s.id=? AND s.userId=? AND u.role=? AND s.expiresAt>?`)
    const client = c.req.raw.signal
    const stop = new AbortController()
    const timeout = AbortSignal.timeout(180_000)
    const signal = AbortSignal.any([client, shutdown, stop.signal, timeout])
    const subject = { kind: 'user' as const, id: user.id, role: user.role }
    const runId = 'widget:' + (requestId ? digest([user.id, requestId]) : randomUUID())
    const usage = meter(db, accounts, runId, subject)
    const selection = accounts.selection(subject)
    const { model } = selection
    const mode = accounts.catalog().mode
    const previous = db.prepare('SELECT turn FROM agent_model_calls WHERE runId=? AND subject=? ORDER BY id LIMIT 1')
      .get(runId, user.id)
    const input = 'widget:' + purpose + (requestId ? ':' + digest([requestId, prompt]) : '')
    // Preserve pre-upgrade call IDs. New attempts also bind the recipient, including address changes under the same model ID.
    const destination = mode === 'new-api' ? gatewayOrigin() : model?.baseUrl
    const binding = !requestId || previous?.turn === input ? input
      : input + ':' + digest([mode, model?.id, model?.api, model?.upstream, destination])
    const access = createModelAccess(accounts, subject, usage, selection, binding)
    function check() {
      signal.throwIfAborted()
      if (!live.get(session.id, user.id, user.role, new Date().toISOString())) throw new UserError('请重新登录', 401)
      return access.check()
    }
    function failure(error: unknown) {
      if (client.aborted) return new UserError('已取消轻应用请求。', 499)
      if (shutdown.aborted) return new UserError('服务正在关闭，请稍后重试。', 503)
      if (timeout.aborted) return new UserError('模型响应超时，请稍后重试。', 504)
      if (stop.signal.reason instanceof UserError) return stop.signal.reason
      return error instanceof UserError ? error : modelFailure('model_error', undefined)
    }
    if (signal.aborted) throw failure(signal.reason)
    check()
    if (previous && previous.turn !== binding) throw new UserError('轻应用请求或模型接收方已变更，请核对后重新发送。', 409)
    const cached = replies.get(runId)
    if (cached) {
      if (cached.sessionId !== session.id) throw new UserError('请在原登录会话中恢复本次轻应用结果。', 409)
      if (cached.binding !== binding) throw new UserError('调用编号已用于其他轻应用请求。', 409)
      accounts.check(subject, cached.model)
      return c.json({ text: cached.text })
    }
    if (active.has(runId)) throw pendingCharge()
    if (active.size >= maxConcurrentRuns) throw new UserError('模型服务繁忙，请稍后重试。', 429)
    const mock = () => ({ text: purpose === 'project' ? projectSample(prompt)
      : purpose === 'develop' ? example(prompt) : '【开发示例 · 回显】' + prompt.slice(0, 500) })
    const provider = createModel(mock, { ...access, widget: purpose === 'ask' ? 'ask' : 'develop' }, check, error => stop.abort(error))
    async function run(onProgress?: Progress) {
      const recheck = setInterval(() => {
        try { check() } catch (error) { stop.abort(error) }
      }, 1000)
      try {
        const work = generate(provider, instructions[purpose], prompt, access.reasoning, signal, stop, onProgress)
        active.set(runId, work)
        const text = await work
        const selected = check()
        if (requestId) {
          if (replies.size >= 16) forget(replies.keys().next().value!)
          const expiry = setTimeout(forget, 60_000, runId).unref()
          replies.set(runId, { text, sessionId: session.id, model: selected.id, binding, expiry })
        }
        return text
      } finally {
        clearInterval(recheck)
        active.delete(runId)
      }
    }
    if (!c.req.header('Accept')?.split(',').some(type => type.trim() === ndjson)) {
      try {
        return c.json({ text: await run() })
      } catch (error) {
        throw failure(error)
      }
    }
    c.header('Content-Type', ndjson + '; charset=utf-8')
    c.header('X-Accel-Buffering', 'no')
    return stream(c, async output => {
      output.onAbort(() => stop.abort(new UserError('已取消轻应用请求。', 499)))
      // A slow reader must not block cancellation, settlement or shutdown on a progress write.
      let writing = false
      let nextProgress = 0
      try {
        const text = await run(characters => {
          if (writing || Date.now() < nextProgress) return
          try {
            check()
          } catch (error) {
            // Suppress progress now, but let Pi settle any final usage already in this chunk.
            writing = true
            setImmediate(() => stop.abort(error))
            return
          }
          nextProgress = Date.now() + 100
          writing = true
          void output.writeln(JSON.stringify({ characters })).finally(() => { writing = false })
        })
        await output.writeln(JSON.stringify({ text }))
      } catch (error) {
        const { message, status } = failure(error)
        await output.writeln(JSON.stringify({ error: message, status }))
      }
    })
  })
}

async function generate({ models, model }: ReturnType<typeof createModel>, systemPrompt: string, prompt: string,
  reasoning: Reasoning, signal: AbortSignal, stop: AbortController, onProgress?: Progress) {
  const events = models.streamSimple(model, {
    systemPrompt, messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
  }, { signal, timeoutMs: 60_000, cacheRetention: 'none', ...(reasoning === 'off' ? {} : { reasoning }) })
  const tooLong = new UserError('生成内容超过 128 KiB，请精简应用后重试。', 422)
  let bytes = 0
  let characters = 0
  for await (const event of events) {
    if (event.type === 'text_delta' && event.delta) {
      bytes += Buffer.byteLength(event.delta)
      // Let the provider finish cancellation and settle the reservation before releasing the slot.
      if (bytes > widgetLimits.html) stop.abort(tooLong)
      else if (onProgress && !signal.aborted) {
        characters += [...event.delta].length
        onProgress(characters)
      }
    }
    if (event.type === 'error') throw modelFailure(event.reason, event.error.errorMessage)
    if (event.type !== 'done') continue
    const text = contentText(event.message.content)
    if (Buffer.byteLength(text) > widgetLimits.html) throw tooLong
    if (event.reason === 'length') throw new UserError('模型已达到本次输出上限，内容未生成完整。请切换模型或分步修改。', 422)
    if (event.reason !== 'stop' || event.message.content.some(block => block.type === 'toolCall') || !text.trim()) {
      throw new UserError('模型未返回可用内容，请重试。', 502)
    }
    return text
  }
  throw modelFailure('model_error', undefined)
}

function projectSample(prompt: string) {
  const plugin = prompt.startsWith('FIOLY_PROJECT_V1\nBuild a working, polished plugin ')
  const react = prompt.startsWith('FIOLY_PROJECT_V1\nBuild a working, polished react ')
  const entry = plugin ? 'plugin.js' : react ? 'src/main.tsx' : 'index.html'
  const contents = plugin ? 'function handle(input, db) { db.count = (db.count || 0) + 1; return db.count }'
    : react ? 'import React from "react"; import {createRoot} from "react-dom/client"; createRoot(document.getElementById("root")!).render(<h1>React · 开发示例</h1>)'
    : '<!doctype html><html><body><h1>Web · 开发示例</h1></body></html>'
  return JSON.stringify({ title: '开发示例', entry, files: { [entry]: contents } })
}

function example(prompt: string) {
  let request = prompt.replace(widgetProtocol, '')
  const lastLine = prompt.slice(prompt.lastIndexOf('\n') + 1).trim()
  if (lastLine.startsWith('{')) {
    try {
      const payload = JSON.parse(lastLine)
      if (typeof payload.request === 'string') {
        request = payload.request
        const example = inlineExample(payload.request, payload.html)
        if (example) return example
      }
    } catch { /* Direct clients can also supply a plain-language prompt. */ }
  }
  if (/计算器|四则运算|加减乘除|calculator/i.test(request)) {
    return `<title>简易计算器</title>
<h2>简易计算器 · 开发示例</h2>
<label>第一个数<input name="a" type="number"></label>
<label>运算<select name="op">
  <option value="+">+</option><option value="-">−</option>
  <option value="*">×</option><option value="/">÷</option>
</select></label>
<label>第二个数<input name="b" type="number"></label>
<p><label>结果 <output data-bind="result"></output></label></p>
<script>
function update(state, event) {
  state.a ??= '12'
  state.b ??= '3'
  state.op ??= '+'
  const a = Number(state.a)
  const b = Number(state.b)
  switch (state.op) {
    case '-': state.result = a - b; break
    case '*': state.result = a * b; break
    case '/': state.result = b === 0 ? '除数不能为零' : a / b; break
    default: state.result = a + b
  }
}
</script>`
  }
  if (/图表|柱状图|条形图|折线图|进度图|可视化|chart|graph/i.test(request)) {
    return `<title>进度图表</title>
<h2>进度图表 · 开发示例</h2>
<label>阅读进度（%）<input name="reading" type="number" min="0" max="100"></label>
<label>阅读 <progress data-bind="reading" max="100"></progress></label>
<label>运动进度（%）<input name="exercise" type="number" min="0" max="100"></label>
<label>运动 <progress data-bind="exercise" max="100"></progress></label>
<script>
function update(state, event) {
  state.reading ??= '70'
  state.exercise ??= '45'
}
</script>`
  }
  return `<title>登记表单</title>
<h2>登记表单 · 开发示例</h2>
<label>姓名<input name="name"></label>
<label>备注<textarea name="note"></textarea></label>
<button data-action="save">保存到本机</button>
<p><label>登记结果 <output data-bind="saved"></output></label></p>
<script>
function update(state, event) {
  state.name ??= ''
  state.note ??= ''
  if (event.type === 'action' && event.name === 'save') {
    state.saved = state.name.trim() ? [state.name, state.note].filter(Boolean).join(' · ') : '请填写姓名'
  }
}
</script>`
}
