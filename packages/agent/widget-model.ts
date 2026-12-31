import { randomUUID } from 'node:crypto'
import { contentText } from '@earendil-works/pi-ai'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Reasoning } from '../contracts/agent.ts'
import { type App, type Services, UserError } from '../contracts/server.ts'
import { widgetProtocol } from '../light-apps/widgets/protocol.ts'
import { widgetLimits } from '../light-apps/widgets/types.ts'
import type { Accounts } from '../model-gateway/accounts.ts'
import { meter } from '../model-gateway/meter.ts'
import { createModelAccess } from './insights.ts'
import { createModel, modelFailure } from './model.ts'

const requestBody = z.strictObject({
  purpose: z.enum(['develop', 'ask']),
  prompt: z.string().refine(text => !!text.trim() && !/[\0\p{Cs}]/u.test(text)),
})
const limit = bodyLimit({ maxSize: 192 * 1024, onError: () => { throw new UserError('轻应用请求过大。', 413) } })
const instructions = {
  develop: '按本次开发约定创建或修改 Fioly 轻应用。只返回完整的单页 HTML，保留已有状态字段。',
  ask: '你是 Fioly 轻应用中的个人助手。仅根据本次提供的材料简洁回答用户的问题。',
}

type Capacity = { active: Map<string, Promise<string>>; maxConcurrentRuns: number; shutdown: AbortSignal }

export function mountWidgetModel(app: App, { db }: Services, accounts: Accounts, { active, maxConcurrentRuns, shutdown }: Capacity) {
  app.post('/api/light-apps/model', limit, async c => {
    const user = c.get('user')
    const session = c.get('authSession')
    if (!user || !session) throw new UserError('请重新登录', 401)
    const body = requestBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw new UserError('轻应用模型请求格式有误。')
    const { purpose, prompt } = body.data
    if (Buffer.byteLength(prompt) > 160 * 1024) throw new UserError('轻应用提示词过长。', 413)
    if (active.size >= maxConcurrentRuns) throw new UserError('模型服务繁忙，请稍后重试。', 429)

    const live = db.prepare(`SELECT 1 FROM auth_session s JOIN auth_user u ON u.id=s.userId
      WHERE s.id=? AND s.userId=? AND u.role=? AND s.expiresAt>?`)
    const client = c.req.raw.signal
    const stop = new AbortController()
    const timeout = AbortSignal.timeout(180_000)
    const signal = AbortSignal.any([client, shutdown, stop.signal, timeout])
    const subject = { kind: 'user' as const, id: user.id, role: user.role }
    const runId = 'widget:' + randomUUID()
    const usage = meter(db, accounts, runId, subject)
    // A random single-turn run can use the purpose as its ledger key without hashing any source.
    const access = createModelAccess(accounts, subject, usage, accounts.selection(subject), 'widget:' + purpose)
    function check() {
      signal.throwIfAborted()
      if (!live.get(session.id, user.id, user.role, new Date().toISOString())) throw new UserError('请重新登录', 401)
      access.check()
    }
    const recheck = setInterval(() => {
      try { check() } catch (error) { stop.abort(error) }
    }, 1000)
    try {
      check()
      const mock = () => ({ text: purpose === 'develop' ? example(prompt) : '【开发示例 · 回显】' + prompt.slice(0, 500) })
      const provider = createModel(mock, access, check, error => stop.abort(error))
      const work = generate(provider, instructions[purpose], prompt, access.reasoning, signal, stop)
      active.set(runId, work)
      const text = await work
      check()
      return c.json({ text })
    } catch (error) {
      if (client.aborted) throw new UserError('已取消轻应用请求。', 499)
      if (shutdown.aborted) throw new UserError('服务正在关闭，请稍后重试。', 503)
      if (timeout.aborted) throw new UserError('模型响应超时，请稍后重试。', 504)
      if (stop.signal.reason instanceof UserError) throw stop.signal.reason
      if (error instanceof UserError) throw error
      throw modelFailure('model_error', undefined)
    } finally {
      clearInterval(recheck)
      active.delete(runId)
    }
  })
}

async function generate({ models, model }: ReturnType<typeof createModel>, systemPrompt: string, prompt: string,
  reasoning: Reasoning, signal: AbortSignal, stop: AbortController) {
  const events = models.streamSimple(model, {
    systemPrompt, messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
  }, { signal, timeoutMs: 60_000, cacheRetention: 'none', ...(reasoning === 'off' ? {} : { reasoning }) })
  const tooLong = new UserError('模型输出过长，请精简需求后重试。', 422)
  let bytes = 0
  for await (const event of events) {
    if (event.type === 'text_delta') {
      bytes += Buffer.byteLength(event.delta)
      // Let the provider finish cancellation and settle the reservation before releasing the slot.
      if (bytes > widgetLimits.html) stop.abort(tooLong)
    }
    if (event.type === 'error') throw modelFailure(event.reason, event.error.errorMessage)
    if (event.type !== 'done') continue
    const text = contentText(event.message.content)
    if (event.reason === 'length' || Buffer.byteLength(text) > widgetLimits.html) throw tooLong
    if (event.reason !== 'stop' || event.message.content.some(block => block.type === 'toolCall') || !text.trim()) {
      throw new UserError('模型未返回可用内容，请重试。', 502)
    }
    return text
  }
  throw modelFailure('model_error', undefined)
}

function example(prompt: string) {
  let request = prompt.replace(widgetProtocol, '')
  const lastLine = prompt.slice(prompt.lastIndexOf('\n') + 1).trim()
  if (lastLine.startsWith('{')) {
    try {
      const payload = JSON.parse(lastLine)
      if (typeof payload.request === 'string') request = payload.request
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
