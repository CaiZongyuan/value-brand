import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { prepareWidget, type WidgetReply, type WidgetRequest } from './engine.ts'
import { widgetLimits, type WidgetEvent, type WidgetState } from './types.ts'
import { checkWidget, developWidget, readSource } from './development.ts'
import { widgetExamples } from './examples.ts'

const init: WidgetEvent = { type: 'init', name: '', value: null }
const wasm = readFileSync(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))
const load = vi.fn(async () => new Response(wasm))
const scope = {
  onmessage: async (_event: { data: WidgetRequest }) => {},
  postMessage: vi.fn<(reply: WidgetReply) => void>(),
}

beforeEach(async () => {
  vi.resetModules()
  load.mockClear()
  vi.stubGlobal('fetch', load)
  vi.stubGlobal('self', scope)
  await import('./engine.worker.ts')
})

afterEach(() => vi.unstubAllGlobals())

async function run(html: string, state: WidgetState = {}, event: WidgetEvent = init) {
  scope.postMessage.mockClear()
  await scope.onmessage({ data: prepareWidget(html, state, event) })
  expect(scope.postMessage).toHaveBeenCalledOnce()
  const [reply] = scope.postMessage.mock.calls[0]
  if ('error' in reply) throw new Error(reply.error)
  return reply.output
}

function script(code: string) {
  return '<script>' + code + '</script>'
}

test('local examples pass startup, interaction and reopen tests in QuickJS', async () => {
  for (const source of widgetExamples()) {
    expect(readSource(source.html)).toEqual(source)
    await checkWidget(source, run, new AbortController().signal)
  }
  const [calculator, chart, notes, plugin] = widgetExamples()
  const first = await run(calculator.html)
  expect(first.state.amount).toBe('180.00')
  const updated = await run(calculator.html, first.state, { type: 'input', name: 'people', value: '3' })
  expect(updated.state.amount).toBe('120.00')
  expect((await run(chart.html)).state.percent).toBe('43%')
  const entry = await run(notes.html, { idea: 'Weekend' }, { type: 'action', name: 'save', value: '' })
  expect((await run(notes.html, entry.state)).state.notes).toBe('Weekend')
  expect((await run(plugin.html, {}, { type: 'plugin', name: 'agent', value: 'hello' })).state.response).toBe('hello')
})

test('a generated budget tool uses the host font and can calculate without a repair', async () => {
  const html = '<title>咖啡预算</title><section style="max-width:420px;margin:0 auto;padding:12px;font-family:sans-serif">' +
    '<label>单价<input type="number" name="price"></label><output data-bind="total"></output></section>' +
    script('function update(s){s.price ??= "18";s.total = Number(s.price) * 5}')
  const model = vi.fn().mockResolvedValue(html)
  const result = await developWidget(model, '每周 5 杯咖啡', '', run, new AbortController().signal, () => {})
  expect(result.repaired).toBe(false)
  expect((await run(result.source.html)).state.total).toBe(90)
  expect(model).toHaveBeenCalledOnce()
})

test('repair receives the unsupported style name and the original goal', async () => {
  const model = vi.fn().mockResolvedValueOnce('<title>咖啡预算</title><p style="position:fixed">test</p>')
    .mockResolvedValueOnce(widgetExamples()[0].html)
  await developWidget(model, '预算', '', run, new AbortController().signal, () => {})
  const repair = JSON.parse(model.mock.calls[1][0].split('\n').at(-1))
  expect(repair.request).toBe('预算')
  expect(repair.diagnostic).toContain('position')
})

test('failed app checks drive at most one repair', async () => {
  const source = widgetExamples()[0]
  const model = vi.fn().mockResolvedValueOnce('<title>Broken</title><script>function update(s){throw null}</script>')
    .mockResolvedValueOnce(source.html)
  const stages: string[] = []
  const checked = await developWidget(model, 'Split expenses', '', run, new AbortController().signal, stage => stages.push(stage))
  expect(checked.repaired).toBe(true)
  expect(checked.source).toEqual(source)
  expect(stages).toEqual(['generate', 'check', 'repair', 'check'])
  expect(model.mock.calls[1][0]).toContain('diagnostic')
  expect(model.mock.calls[1][0]).toContain('<title>Broken')
  model.mockClear().mockResolvedValue('<script src="https://example.com"></script>')
  await expect(developWidget(model, 'Invalid', '', run, new AbortController().signal)).rejects.toThrow()
  expect(model).toHaveBeenCalledTimes(2)
})

test('cancelled generations cannot start a preview or repair', async () => {
  const controller = new AbortController()
  const model = vi.fn(async () => { controller.abort(); return widgetExamples()[0].html })
  const runner = vi.fn(run)
  await expect(developWidget(model, 'Cancel', '', runner, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(runner).not.toHaveBeenCalled()
  expect(model).toHaveBeenCalledOnce()
})

const counter = '<title>计数</title><output data-bind="n"></output><button data-action="add">加一</button>' +
  script('function update(s,e){s.n ??= 0;if(e.type==="action")s.n++}')

function patch(old: string, replacement: string) {
  return JSON.stringify({ edits: [{ old, new: replacement }] })
}

function payload(prompt: string) {
  return JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
}

test('revises a working widget with a short patch, forwarding progress and recent goals only', async () => {
  const history = ['最早一轮', '制作计数器', '需要保留计数', '记录次数', '加一个按钮', '<title>private-html</title>', '{"n":"private-state"}']
  const onProgress = vi.fn()
  const stage = vi.fn()
  const model = vi.fn(async (_prompt: string, _signal: AbortSignal, progress?: (count: number) => void) => {
    progress?.(12)
    return '```json\n' + JSON.stringify({ edits: [{ old: '加一', new: '加十' }, { old: 's.n++', new: 's.n+=10' }] }) + '\n```'
  })
  const result = await developWidget(model, '太简单了', counter, run, new AbortController().signal, stage, { history, onProgress })
  expect(model).toHaveBeenCalledOnce()
  expect(onProgress).toHaveBeenCalledWith(12)
  const prompt = model.mock.calls[0][0]
  expect(payload(prompt)).toEqual({ request: '太简单了', html: counter, history: history.slice(1, 5) })
  expect(prompt).toContain('"edits"')
  expect(prompt).toContain('data-ui=')
  expect(prompt).toContain('data-chart=')
  expect(result).toMatchObject({ edits: 2, tested: 1, repaired: false })
  expect(stage.mock.calls).toEqual([['generate'], ['check', result.source.html]])
  expect(result.source.html).toContain('加十')
  const clicked = await run(result.source.html, { n: 6 }, { type: 'action', name: 'add', value: '' })
  expect((await run(result.source.html, clicked.state)).state.n).toBe(16)
})

test.each([
  JSON.stringify({ edits: [{ old: '计数', new: 'discard-me' }, { old: 'absent', new: 'bad' }] }),
  '{"edits":[{"old":"计数","new":"discard-me',
  '<title>discard-me</title><script>function update(s){',
  '<title>discard-me</title><label>金额<input name="partial',
  patch('</script>', ''),
  patch('计数', 'discard-me' + '大'.repeat(44_000)),
])('retries invalid or incomplete output against the original HTML without staging partial changes (%#)', async reply => {
  const model = vi.fn().mockResolvedValueOnce(reply).mockResolvedValueOnce(patch('计数', '每日计数'))
  const stage = vi.fn()
  const result = await developWidget(model, '改标题', counter, run, new AbortController().signal, stage)
  expect(result).toMatchObject({ source: { title: '每日计数' }, edits: 1, repaired: true })
  const retry = payload(model.mock.calls[1][0])
  expect(retry).toMatchObject({ request: '改标题', html: counter, diagnostic: expect.any(String) })
  expect(model.mock.calls[1][0]).not.toContain('discard-me')
  expect(stage.mock.calls).toEqual([['generate'], ['repair'], ['check', result.source.html]])
})

test('repairs a failed action against the edited draft and rechecks the patched script in QuickJS', async () => {
  const model = vi.fn().mockResolvedValueOnce(patch('s.n++', 'throw null')).mockResolvedValueOnce(patch('throw null', 's.n+=2'))
  const result = await developWidget(model, 'Double', counter, run, new AbortController().signal)
  expect(payload(model.mock.calls[1][0])).toMatchObject({
    request: 'Double', html: counter.replace('s.n++', 'throw null'), diagnostic: expect.stringContaining('action'),
  })
  expect(result).toMatchObject({ repaired: true, tested: 1, edits: 2 })
  expect(result.source.html).toBe(counter.replace('s.n++', 's.n+=2'))
})

test('checks the UTF-8 size of the complete edited HTML before running or staging it', async () => {
  const room = widgetLimits.html - new TextEncoder().encode(counter + '<!---->').length
  const base = counter + '<!--' + 'x'.repeat(room) + '-->'
  const model = vi.fn().mockResolvedValue(patch('计数', '计数器'))
  const runner = vi.fn(run)
  const stage = vi.fn()
  await expect(developWidget(model, '改标题', base, runner, new AbortController().signal, stage)).rejects.toThrow(/128 KiB/)
  expect(model).toHaveBeenCalledTimes(2)
  expect(payload(model.mock.calls[1][0]).html).toBe(base)
  expect(runner).not.toHaveBeenCalled()
  expect(stage.mock.calls).toEqual([['generate'], ['repair']])
})

test.each(['模型输出过长，请精简需求后重试。', 'The model response was truncated.',
  '模型已达到本次输出上限，内容未生成完整。请切换模型或分步修改。', '生成内容达到输出上限，请切换模型或分步修改。',
  'The app reached the output limit. Change models or split up the changes.'])(
  'recovers from %s with a single short patch', async message => {
    const model = vi.fn().mockRejectedValueOnce(new Error(message + ' private-provider-detail')).mockResolvedValueOnce(patch('计数', '总计'))
    const onProgress = vi.fn()
    const signal = new AbortController().signal
    const result = await developWidget(model, '太简单了', counter, run, signal, { history: ['计数器'], onProgress })
    expect(result).toMatchObject({ source: { title: '总计' }, repaired: true, edits: 1 })
    expect(model).toHaveBeenCalledTimes(2)
    const retry = model.mock.calls[1][0]
    expect(payload(retry)).toMatchObject({ request: '太简单了', html: counter, history: ['计数器'], diagnostic: expect.stringContaining('truncated') })
    expect(retry).toContain('short JSON patch')
    expect(retry).not.toContain('private-provider-detail')
    expect(model.mock.calls[1].slice(1)).toEqual([signal, onProgress])
  },
)

test('a new app can retry with compact HTML, while a length failure and a failed check share the same retry', async () => {
  const model = vi.fn().mockRejectedValueOnce(new Error('模型回复被截断。')).mockResolvedValueOnce('```html\n' + counter + '\n```')
  const signal = new AbortController().signal
  const result = await developWidget(model, '计数器', '', run, signal)
  expect(result.source.html).toBe(counter)
  expect(payload(model.mock.calls[1][0]).html).toBeUndefined()
  expect(model.mock.calls[1][0]).toContain('compact, complete raw HTML')
  model.mockClear().mockRejectedValueOnce(new Error('模型输出过长。')).mockResolvedValue(patch('s.n++', 'throw null'))
  await expect(developWidget(model, 'Double', counter, run, signal)).rejects.toThrow()
  expect(model).toHaveBeenCalledTimes(2)
})

test('checks only synthetic state and keeps arbitrary runner errors out of repair prompts', async () => {
  const model = vi.fn().mockResolvedValue(counter)
  const runner = vi.fn(run).mockRejectedValueOnce(new Error('private-input'))
  await developWidget(model, 'Revise', counter, runner, new AbortController().signal)
  expect(runner.mock.calls[0][1]).toEqual({})
  expect(model.mock.calls[1][0]).not.toContain('private-input')
})

test('never retries cancellations, authentication or quota failures', async () => {
  const signal = new AbortController().signal
  for (const error of [new DOMException('模型输出过长', 'AbortError'), new Error('请重新登录'), new Error('余额不足')]) {
    const model = vi.fn().mockRejectedValue(error)
    await expect(developWidget(model, 'Revise', counter, run, signal)).rejects.toBe(error)
    expect(model).toHaveBeenCalledOnce()
  }
  const model = vi.fn().mockResolvedValue(counter)
  const cancelled = vi.fn().mockRejectedValue(new DOMException('Stopped', 'AbortError'))
  await expect(developWidget(model, 'Revise', counter, cancelled, signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(model).toHaveBeenCalledOnce()
})

test('stopping before the repair call prevents a second model request', async () => {
  const controller = new AbortController()
  const model = vi.fn().mockRejectedValue(new Error('模型输出过长'))
  const job = developWidget(model, '改标题', counter, run, controller.signal, phase => {
    if (phase === 'repair') controller.abort()
  })
  await expect(job).rejects.toMatchObject({ name: 'AbortError' })
  expect(model).toHaveBeenCalledOnce()
})

test('extracts a static form and updates named fields without loading the VM', async () => {
  const form = '<label>已付<input type="checkbox" name="paid"></label><textarea name="note"></textarea>'
  const html = '<!doctype html><html><head><title>登记</title></head><body>' + form + '</body></html>'
  const state = { note: '初稿' }
  const output = await run(html, state, { type: 'input', name: 'paid', value: false })
  expect(output).toEqual({ html: form, state: { note: '初稿', paid: false } })
  expect(state).toEqual({ note: '初稿' })
  expect(load).not.toHaveBeenCalled()
})

test('a failed WASM load can be retried in the same worker', async () => {
  load.mockResolvedValueOnce(new Response(null, { status: 404 }))
  const html = script('function update(s){s.loaded=true}')
  await expect(run(html)).rejects.toThrow(/无法加载/)
  expect((await run(html)).state).toEqual({ loaded: true })
  expect(load).toHaveBeenCalledTimes(2)
})

test('runs a real QuickJS calculation after each input, preserves state on init and isolates globals', async () => {
  const form = '<input name="days"><output data-bind="cost"></output><progress data-bind="cost" max="500"></progress>'
  const html = '<title>预算</title>' + script(`
    let count = 0
    function update(state, event) {
      state.days ??= '2'
      state.cost = Number(state.days) * 50
      state.count = ++count
      if (event.type === 'action' && event.name === 'add') state.cost += Number(event.value)
    }
  `) + form
  const initial = await run(html, { saved: [true, null] })
  expect(initial).toEqual({ html: form, state: { days: '2', cost: 100, count: 1, saved: [true, null] } })
  const edited = await run(html, initial.state, { type: 'input', name: 'days', value: '4' })
  expect(edited.state).toEqual({ ...initial.state, days: '4', cost: 200 })
  expect(await run(html, edited.state)).toEqual(edited)
  const added = await run(html, edited.state, { type: 'action', name: 'add', value: '80' })
  expect(added.state.cost).toBe(280)
  expect(load).toHaveBeenCalledOnce()
})

test('renders the replacement state, handles plugin results as text and drops the original script and body', async () => {
  const html = '<p>旧页面</p>' + script(`
    const update = (s, e) => ({ ...s, [e.name]: e.value, ratio: 75 })
    function render(s) { return '<section><meter max="100" value="' + s.ratio + '"></meter></section>' }
  `)
  const text = '"</script>\nthrow 1;\u0000旅行🧳'
  const output = await run(html, { paid: false }, { type: 'plugin', name: 'agent', value: text })
  expect(output).toEqual({ html: '<section><meter max="100" value="75"></meter></section>', state: { paid: false, ratio: 75, agent: text } })
})

test('exposes only the guest runtime and keeps its serializer private', async () => {
  const output = await run(script(`
    function update(s) {
      const names = ['window', 'document', 'self', 'fetch', 'WebSocket', 'postMessage', 'console', 'navigator',
        'localStorage', 'indexedDB', 'require', 'process', 'Capacitor', 'WebAssembly', 'setTimeout', 'Worker',
        'queueMicrotask', 'eval', 'Function', 'Proxy', 'Date', 'performance']
      JSON.stringify = () => '{}'
      s.exposed = names.filter(key => key in globalThis)
    }
  `))
  expect(output.state).toEqual({ exposed: [] })
})

test('rejects additional, external, inert and generated scripts as well as unsupported markup', async () => {
  for (const html of [
    script('function update(){}') + '<div><SCRIPT></SCRIPT></div>',
    '<script src=""></script>', '<script SRC="https://example.org/x.js">function update(){}</script>',
    '<script type="module">function update(){}</script>', '<script>function update(){}',
    '<template>' + script('function update(){}') + '</template>', '<svg><script>function update(){}</script></svg>',
    '<noscript>' + script('function update(){}') + '</noscript>',
    '<iframe srcdoc=""></iframe>', '<input>', '<input name="constructor">', '<button onclick="x()">x</button>',
    '<div style="background:url(https://example.org)"></div>', '<div>'.repeat(40),
    script('function update(){} function render(){return "<scr"+"ipt>1</scr"+"ipt>"}'),
    script('function update(){} function render(){return "<section>".repeat(50)}'),
  ]) await expect(run(html)).rejects.toThrow()
})

test('rejects unsupported synchronous API shapes, syntax errors and module loads', async () => {
  for (const code of [
    '', 'const x = ;', 'function render() {}', 'async function update(){}', 'function* update(){}',
    'function update(){ return null }', 'function update(){ return [] }', 'function update(){ return 0 }',
    'function update(){} async function render() {return "x"}', 'function update(){} const render = 9',
    'function update(){} function render(){return {}}', 'function update(){fetch("https://example.org")}',
    'import x from "node:fs"; function update(){}', 'function update(){void import("node:fs")}',
  ]) await expect(run(script(code))).rejects.toThrow()
  await expect(run(script('function update(s){throw new Error(s.secret)}'), { secret: 'private' })).rejects.toThrow(/^请检查应用脚本和 JSON 数据格式$/)
})

test('rejects non-JSON guest state, getters, cycles, dangerous keys, deep graphs and oversized output', async () => {
  for (const body of [
    's.x = undefined', 's.x = Infinity', 's.x = NaN', 's.x = 1n', 's.x = () => 1', 's.x = Symbol()',
    's.x = new Map()', 's.x = new Set()', 's.x = /x/', 's.x = Array(50)', 's.x = s', 's[Symbol()] = 1',
    's.x = { get x(){return 1} }', 's.x = { toJSON(){return 1} }', 's.x = Object.create({hidden: true})',
    's.x = [{ ["__proto__"]: 1 }]', 's.x = {prototype: {}}', 's.x = {constructor: 1}',
    'for (let i = 0; i < 50; i++) s.x = {x: s.x ?? null}', 's.x = "a".repeat(65536)', 's.x = "中".repeat(30000)',
  ]) await expect(run(script('function update(s){' + body + '}'))).rejects.toThrow()
  await expect(run(script('function update(){} function render(){return "x".repeat(131073)}'))).rejects.toThrow(/render/)
  await expect(run(script('function update(){} function render(){return "京".repeat(50000)}'))).rejects.toThrow(/过大/)
  await expect(run('>'.repeat(widgetLimits.html))).rejects.toThrow(/过大/)
  const expanded = '<p><b title="' + 'x'.repeat(4096) + '">a</p>' + '<p>b</p>'.repeat(64)
  await expect(run(expanded)).rejects.toThrow(/过大/)
})

test('interrupts runaway code, bounds heap and stack, then runs a clean VM', async () => {
  await expect(run(script('function update(){while (true) {}}'))).rejects.toThrow(/超时/)
  await expect(run(script('function update(){const huge = "x".repeat(16 * 1024 * 1024)}'))).rejects.toThrow()
  await expect(run(script('function update(){update()}'))).rejects.toThrow()
  expect((await run(script('function update(s){s.ok = true}'))).state).toEqual({ ok: true })
})
