// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Hub } from './Hub'
import { listWidgets, publishWidget } from './store'
import type { WidgetHost, WidgetRunner } from './types'
import { widgetExamples } from './examples'

const bytes = readFileSync(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'))
vi.mock('./sandbox', async () => {
  const { prepareWidget } = await import('./engine')
  const { runEngine } = await import('./engine.worker')
  const runWidget: WidgetRunner = async (html, state, event, signal) => {
    signal?.throwIfAborted()
    return runEngine(prepareWidget(html, state, event))
  }
  return { runWidget }
})
Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class { observe() {}; unobserve() {}; disconnect() {} }
window.matchMedia = () => Object.assign(new EventTarget(), { matches: false }) as MediaQueryList
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))
const scope = 'apps-integration'
const agent = createAgent({allow: () => true})
const button = (name:string) => screen.findByRole('button', { name }, { timeout: 3500 })
const host: WidgetHost = {scope}

beforeEach(() => {
  vi.stubGlobal('fetch',vi.fn(async () => new Response(bytes)))
  vi.stubGlobal('indexedDB',undefined)
  vi.stubGlobal('BroadcastChannel',undefined)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('本机生成、预览与发布、沿用用户试填、连续输入、对话改版和恢复', async () => {
  const user = userEvent.setup({pointerEventsCheck:0})
  const [sample] = widgetExamples()
  const develop = vi.fn().mockResolvedValueOnce(sample.html)
    .mockResolvedValueOnce(sample.html.replace('state.total) /', 'state.total) * 2 /'))
  const ask = vi.fn(async (_prompt: string) => '在合计金额里填入总额，再填同行人数。')
  const client = {...host, develop, model: ask, modelLabel:'test model'}
  const first = render(<Hub host={client} initialPrompt="制作一个分账计算器" />)
  await screen.findByDisplayValue('制作一个分账计算器',{}, {timeout:3500})
  expect(develop).not.toHaveBeenCalled()
  expect(screen.queryByText(/编辑源码|粘贴 HTML|新建工程|React 工程|自定义插件|网页应用/)).toBeNull()
  const request = await agent.act({steps:[{ref:'发送',action:'press'}]})
  expect(request.ok,request.error?.message).toBe(true)
  const save = await button('保存到应用')
  await screen.findByText('180.00')
  expect(await listWidgets(scope)).toHaveLength(0)
  fireEvent.input(screen.getByLabelText('合计金额'),{target:{value:'120'}})
  await screen.findByText('60.00')
  await user.type(screen.getByLabelText('输入消息'), '怎么用？')
  await user.click(await button('发送'))
  await screen.findByText('在合计金额里填入总额，再填同行人数。')
  expect(ask).toHaveBeenCalledOnce()
  expect(develop).toHaveBeenCalledOnce()
  expect(screen.getByText('60.00')).toBeTruthy()
  await user.click(save)
  await button('让助手修改')
  await screen.findByText('60.00')
  expect((await listWidgets(scope))[0].state.total).toBe('120')
  const amount = screen.getByLabelText('合计金额')
  for (const value of ['1','19','199','1998']) fireEvent.input(amount,{target:{value}})
  await screen.findByText('999.00')
  expect((await listWidgets(scope))[0].state.total).toBe('1998')
  await user.click(await button('让助手修改'))
  await user.type(await screen.findByLabelText('输入消息'),'结果翻倍')
  await user.click(await button('发送'))
  await user.click(await button('保存修改'))
  await screen.findByText('1998.00')
  expect(develop.mock.calls[1][0]).not.toContain('1998')
  await user.click(await button('让助手修改'))
  await user.click(await button('版本记录'))
  await user.click(await button('预览并恢复 v1'))
  await user.click(await button('保存修改'))
  await screen.findByText('999.00')
  const records = await listWidgets(scope)
  expect(records).toHaveLength(1)
  expect(records[0].versions.map(entry => entry.version)).toEqual([1,2,3])
  first.unmount()
  render(<Hub host={host} />)
  await user.click(await screen.findByRole('button',{name:/打开应用「旅行分账」/}))
  await screen.findByText('999.00')
  expect(await listWidgets('other')).toHaveLength(0)
  expect(develop).toHaveBeenCalledTimes(2)
})

test('本机示例不依赖模型，失败草稿不替换已有版本', async () => {
  const user = userEvent.setup({pointerEventsCheck:0})
  const page = render(<Hub host={host} />)
  await user.click(await button('创建应用'))
  await user.click(await button('每周目标'))
  await user.click(await button('保存到应用'))
  await screen.findByText('43%')
  const develop = vi.fn(async () => '<title>Broken</title><iframe></iframe>')
  page.rerender(<Hub host={{ ...host, develop }} />)
  await user.click(await button('让助手修改'))
  expect(screen.queryByLabelText('轻应用 HTML 源码')).toBeNull()
  fireEvent.input(await screen.findByLabelText('输入消息'), {target:{value:'加上每月统计'}})
  await user.click(await button('发送'))
  await screen.findByRole('alert')
  expect(develop).toHaveBeenCalled()
  expect(screen.queryByText(/iframe|Broken|编辑源码/)).toBeNull()
  expect(screen.queryByText('保存修改')).toBeNull()
  expect((await listWidgets(scope))[0].versions).toHaveLength(1)
})

test('取消生成时忽略迟到的代码，应用清单保持为空', async () => {
  let finish!: (code: string) => void
  const job = new Promise<string>(resolve => { finish = resolve })
  render(<Hub host={{...host,develop:()=>job}} initialPrompt="做个应用" />)
  fireEvent.click(await button('发送'))
  fireEvent.click(await button('停止生成'))
  await act(async () => finish(widgetExamples()[0].html))
  expect(screen.queryByText('保存到应用')).toBeNull()
  expect(await listWidgets(scope)).toHaveLength(0)
})

test('退出空白制作页没有残留草稿，两个开发话题能分别恢复', async () => {
  render(<Hub host={{ ...host, develop: vi.fn() }} />)
  fireEvent.click(await button('创建应用'))
  fireEvent.click(await button('返回'))
  await button('创建应用')
  expect(screen.queryByText('本机草稿')).toBeNull()
  for (const request of ['记录茶叶', '记录书籍']) {
    fireEvent.click(await button('创建应用'))
    fireEvent.input(await screen.findByLabelText('输入消息'), { target: { value: request } })
    fireEvent.click(await button('返回'))
  }
  fireEvent.click(await button('继续开发「记录茶叶」'))
  expect(await screen.findByLabelText('输入消息')).toHaveProperty('value', '记录茶叶')
})

test('切走再打开接续同一轮工作，失败保留刚才的预览和对话，重试后关联发布版本', async () => {
  let done!: (source: string) => void
  const pending = new Promise<string>(resolve => { done = resolve })
  const develop = vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('网络断开'))
    .mockResolvedValueOnce(widgetExamples()[1].html)
  const client = { ...host, develop, modelLabel: 'demo' }
  const first = render(<Hub host={client} initialPrompt="做个计算器" />)
  fireEvent.click(await button('发送'))
  await screen.findByText('正在制作应用…')
  fireEvent.click(await button('返回'))
  fireEvent.click(await button('继续开发「做个计算器」'))
  await screen.findByText('正在制作应用…')
  await act(async () => done(widgetExamples()[0].html))
  await screen.findByText('180.00')
  expect(develop).toHaveBeenCalledTimes(1)
  fireEvent.input(await screen.findByLabelText('输入消息'), { target: { value: '改为阅读进度' } })
  fireEvent.click(await button('发送'))
  await screen.findByText(/连接中断了/)
  expect(screen.getByText('180.00')).toBeTruthy()
  expect(screen.getByLabelText('输入消息')).toHaveProperty('value', '改为阅读进度')
  fireEvent.click(await button('发送'))
  await screen.findByText('43%')
  fireEvent.click(await button('保存到应用'))
  await button('让助手修改')
  const [widget] = await listWidgets(scope)
  first.unmount()
  render(<Hub host={client} initialTopic={widget.id} />)
  await screen.findByText('已保存到这台设备的「应用」。')
  expect(screen.getByText('做个计算器')).toBeTruthy()
  expect(screen.getAllByText('改为阅读进度')).toHaveLength(2)
  expect(develop).toHaveBeenCalledTimes(3)
  expect(develop.mock.calls.map(call => call[3])).toEqual([widget.id, widget.id, widget.id])
  expect(develop.mock.calls[1][0]).toBe(develop.mock.calls[2][0])
})

test('同一设备不同账号各自打开对应的应用', async () => {
  await publishWidget(scope,undefined,widgetExamples()[2],'new',{})
  const page=render(<Hub host={host} />)
  await screen.findByText('灵感手记')
  page.rerender(<Hub key="new" host={{scope:'bob'}} />)
  await waitFor(()=>expect(screen.queryByText('灵感手记')).toBeNull())
})

test('迁移旧草稿，流式进度和局部改版局限在本机开发话题内', async () => {
  const key = 'fioly.widget-draft:' + JSON.stringify([scope, null])
  const html = '<title>计数</title><h2>次数</h2><button data-action="add">加一</button>' +
    '<output data-bind="n"></output><script>function update(s,e){s.n ??= 0;if(e.name==="add")s.n++}</script>'
  localStorage.setItem(key, JSON.stringify({ version: 0, html, prompt: '太简单了' }))
  let finish!: (text: string) => void
  const develop = vi.fn<NonNullable<WidgetHost['develop']>>((_request, _signal, progress) => {
    progress?.(536)
    return new Promise(resolve => { finish = resolve })
  })
  render(<Hub host={{ scope, develop, modelLabel: 'test' }} />)
  fireEvent.click(await button('创建应用'))
  expect(await screen.findByLabelText('输入消息')).toHaveProperty('value', '太简单了')
  expect(screen.queryByLabelText('轻应用 HTML 源码')).toBeNull()
  expect(localStorage.getItem(key)).toBeNull()
  expect(develop).not.toHaveBeenCalled()
  fireEvent.click(await button('发送'))
  await screen.findByText('正在制作应用…')
  expect(screen.queryByText('536 字符')).toBeNull()
  await act(async () => finish(JSON.stringify({ edits: [{old:'加一',new:'加十'}, {old:'s.n++',new:'s.n+=10'}] })))
  await screen.findByText(/做好了/)
  fireEvent.click(await button('加十'))
  await screen.findByText('10')
  expect(JSON.stringify(localStorage)).not.toContain('"n":10')
  expect(await listWidgets(scope)).toHaveLength(0)
})
