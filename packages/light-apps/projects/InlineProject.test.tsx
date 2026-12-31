// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { WidgetModel } from '../widgets/types'
import { compileProject } from './compiler'
import type { FrameOptions, ProjectKind } from './contract'
import { createProjectData } from './data'
import { mountFrame } from './frame'
import { runLocalFunction } from './functions'
import { InlineProject } from './InlineProject'
import { emptyProject, openSession, stopProjectJobs } from './session'
import { getProject, saveProject } from './store'

vi.mock('./compiler', () => ({ compileProject: vi.fn() }))
vi.mock('./frame', () => ({ mountFrame: vi.fn() }))
vi.mock('./functions', () => ({ runLocalFunction: vi.fn() }))

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.matchMedia = () => Object.assign(new EventTarget(), { matches: false }) as MediaQueryList
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

const scope = 'local:alice'
const request = '做一个旅行账本'
const source = '<html><title>旅行账本</title><main>旅费</main></html>'
const reactSource = 'export default function App() { return <main>旅费</main> }'
const model = vi.fn<WidgetModel>()
const projectDeveloper = vi.fn<WidgetModel>()
const host = { scope, modelLabel: 'example.test', model, projectDeveloper }
const props = { request, host, open: vi.fn(), resolve: vi.fn(), action: 'create', pending: false } as const
const button = (name: string) => screen.findByRole('button', { name })
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
async function press(ref: string, expected = true) {
  const result = await agent.act({ steps: [{ ref, action: 'press' }] })
  expect(result.ok, result.error?.message).toBe(expected)
}

const frames: FrameOptions[] = []
async function frame(preview: boolean) {
  await waitFor(() => expect(frames.at(-1)).toMatchObject({ preview, signal: { aborted: false } }))
  return frames.at(-1)!
}

async function installed(kind: ProjectKind = 'web') {
  const record = emptyProject(kind, '')
  const project = record.draft
  project.title = '旅行账本'
  project.files[project.entry] = kind === 'plugin' ? 'function handle(input, db) { return db.value = input }'
    : kind === 'react' ? reactSource : source
  return saveProject(scope, { ...record, versions: [{ project, number: 1, createdAt: 1, lock: {} }] })
}

beforeEach(() => {
  approved = false
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('fetch', vi.fn())
  vi.mocked(compileProject).mockImplementation(async project => ({ html: project.files[project.entry], lock: {} }))
  vi.mocked(mountFrame).mockImplementation(async (container, options) => {
    if (container.classList.contains('project-probe')) await options.onCall({ op: 'state.set', args: [{ test: true }] })
    else frames.push(options)
    return { inspect: async () => 'OK', act: async () => {}, destroy: vi.fn() }
  })
})
afterEach(() => {
  cleanup()
  stopProjectJobs(scope)
  localStorage.clear()
  frames.length = 0
  expect(fetch).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

test('接回进行中的制作，可停止并手动重试。重开预览只做本机检查', async () => {
  const record = await saveProject(scope, emptyProject('web', request))
  const session = openSession(scope, record)
  projectDeveloper.mockImplementationOnce(async (_, signal, progress) => {
    progress?.(97531)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }).mockResolvedValueOnce(source)
  const job = session.run(vi.fn(), { model: projectDeveloper })
  const view = render(<InlineProject {...props} id={record.id} />)
  await button('停止')
  expect(document.body.textContent).not.toContain('97531')
  expect(projectDeveloper).toHaveBeenCalledOnce()
  await press('停止')
  await job
  await button('重试')
  expect(projectDeveloper).toHaveBeenCalledOnce()
  approved = true
  await press('重试')
  const preview = await frame(true)
  view.unmount()
  expect(preview.signal.aborted).toBe(true)
  render(<InlineProject {...props} id={record.id} />)
  expect((await frame(true)).html).toBe(source)
  expect(projectDeveloper).toHaveBeenCalledTimes(2)
  expect((await getProject(scope, record.id))?.turns.map(turn => turn.status)).toEqual(['stopped', 'ready'])
})

test('只恢复已落盘的需求时不代发，切换账号立即移除旧应用', async () => {
  const { id } = await saveProject(scope, emptyProject('web', request))
  const view = render(<InlineProject {...props} id={id} />)
  await button('重试')
  expect(projectDeveloper).not.toHaveBeenCalled()
  view.rerender(<InlineProject {...props} id={id} host={{ scope: 'local:bob' }} />)
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  await button('重新打开')
  expect(projectDeveloper).not.toHaveBeenCalled()
})

test('ui-sdk 核对发送与发布，展开保留试用输入，首发带入试用数据，修改沿用正式记录', async () => {
  const { id } = await saveProject(scope, emptyProject('web', request))
  const user = userEvent.setup()
  projectDeveloper.mockResolvedValueOnce(source).mockResolvedValueOnce(source.replace('旅费', '分账'))
  const view = render(<InlineProject {...props} id={id} pending />)
  await button('继续制作')
  await press('继续制作', false)
  expect(props.resolve).not.toHaveBeenCalled()
  expect(projectDeveloper).not.toHaveBeenCalled()
  approved = true
  await press('继续制作')
  const trial = await frame(true)
  expect(props.resolve).toHaveBeenCalledWith(true)
  expect(await trial.onCall({ op: 'state.get', args: [] })).toEqual({})
  await trial.onCall({ op: 'db.put', args: ['ledger', 'a', 12] })
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'closed' && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining(['展开', '保存到应用', '打开应用对话']))
  await press('展开')
  const collapse = await button('收起')
  expect(collapse.getAttribute('aria-expanded')).toBe('true')
  collapse.focus()
  await user.keyboard('{Enter}')
  expect((await button('展开')).getAttribute('aria-expanded')).toBe('false')
  expect(await frame(true)).toBe(trial)
  approved = false
  await press('保存到应用', false)
  expect((await getProject(scope, id))?.versions).toHaveLength(0)
  approved = true
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('private-storage-issue') })
  await press('保存到应用')
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-storage-issue')
  expect(await frame(true)).toBe(trial)
  await press('保存到应用')
  const live = await frame(false)
  expect(await live.onCall({ op: 'db.get', args: ['ledger', 'a'] })).toBe(12)
  await live.onCall({ op: 'db.put', args: ['ledger', 'a', 'local-private'] })
  view.rerender(<InlineProject {...props} id={id} action="revise" request="加上分账" pending />)
  await button('发送并修改')
  expect(screen.getByText(host.modelLabel)).toBeTruthy()
  expect(projectDeveloper).toHaveBeenCalledOnce()
  await press('发送并修改')
  const update = await frame(true)
  expect(projectDeveloper.mock.calls[1][0]).toContain('加上分账')
  expect(projectDeveloper.mock.calls[1][0]).not.toContain('local-private')
  await update.onCall({ op: 'db.put', args: ['ledger', 'a', 99] })
  await press('保存修改')
  const updated = await frame(false)
  expect(await updated.onCall({ op: 'db.get', args: ['ledger', 'a'] })).toBe('local-private')
  expect((await getProject(scope, id))?.versions.map(v => v.number)).toEqual([1, 2])
  await press('打开应用对话')
  expect(props.open).toHaveBeenCalledOnce()
  expect(model).not.toHaveBeenCalled()
})

test('取消发送后不动草稿，询问只发问题和程序，回答保留在本机', async () => {
  const record = await installed()
  const { id } = record
  const data = createProjectData(scope, id, false)
  await data({ op: 'state.set', args: [{ note: 'private-data' }] })
  const view = render(<InlineProject {...props} id={id} pending action="revise" request="增加分类" />)
  await button('取消')
  await press('取消')
  expect(props.resolve).toHaveBeenCalledWith(false)
  expect(await getProject(scope, id)).toEqual(record)
  model.mockResolvedValueOnce('先点新增。')
  view.rerender(<InlineProject {...props} host={{ scope, model }} id={id} pending action="ask" request="怎么用？" />)
  await button('发送并询问')
  expect(model).not.toHaveBeenCalled()
  approved = true
  await press('发送并询问')
  await screen.findByText('先点新增。')
  expect(model).toHaveBeenCalledOnce()
  expect(model.mock.calls[0][0]).toContain('怎么用？')
  expect(model.mock.calls[0][0]).not.toContain('private-data')
  expect(projectDeveloper).not.toHaveBeenCalled()
  expect((await getProject(scope, id))?.versions).toEqual(record.versions)
  view.unmount()
  const saved = (await getProject(scope, id))!
  saved.turns.push({ request: '怎么保存？', status: 'ready', startedAt: 5, steps: ['ask'], answer: '再点保存。' })
  await saveProject(scope, saved)
  render(<InlineProject {...props} id={id} action="ask" request="怎么用？" />)
  await screen.findByText('先点新增。')
  expect(screen.queryByText('再点保存。')).toBeNull()
  expect(model).toHaveBeenCalledOnce()
})

test('React 依赖按次确认，拒绝后保留正式版，重试后可放弃新版', async () => {
  const record = await installed('react')
  const change = { title: '修改版', files: { 'src/main.tsx': 'const secretSource = 1' } }
  projectDeveloper.mockResolvedValueOnce(JSON.stringify({ ...change, dependencies: { sample: '1.2.3' } }))
    .mockResolvedValueOnce(JSON.stringify(change))
  render(<InlineProject {...props} id={record.id} pending action="revise" request="加上分账" />)
  await button('发送并修改')
  approved = true
  await press('发送并修改')
  expect((await screen.findByRole('dialog')).textContent).toContain('sample@1.2.3')
  await userEvent.setup().click(await button('取消'))
  await button('重试')
  expect(projectDeveloper).toHaveBeenCalledOnce()
  expect((await frame(false)).html).toBe(reactSource)
  await press('重试')
  await frame(true)
  expect(document.body.textContent).not.toContain('secretSource')
  await press('放弃修改')
  expect((await frame(false)).html).toBe(reactSource)
  expect((await getProject(scope, record.id))?.draft).toEqual(record.draft)
})

test('只使用正式版时跳过未发布修改，加载和运行失败可本机重试', async () => {
  const record = await installed()
  const { id } = record
  record.draft.files['index.html'] = source.replace('旅费', '未发布')
  record.turns.push({ request: '改版', status: 'ready', startedAt: 5, steps: [] })
  await saveProject(scope, record)
  vi.mocked(compileProject).mockRejectedValueOnce(new Error('private-compile-issue'))
  render(<InlineProject {...props} id={id} action="use" />)
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-compile-issue')
  await press('重新加载')
  const live = await frame(false)
  expect(live.html).toBe(source)
  act(() => live.onError('private-runtime-issue'))
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-runtime-issue')
  await press('重新加载')
  expect(await frame(false)).not.toBe(live)
  expect(projectDeveloper).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()
})

test('正式版的函数调用逐次核对，取消时不运行', async () => {
  const record = await installed()
  const { project } = record.versions[0]
  project.functions = { total: 'total.js' }
  project.files['total.js'] = 'function handle(input) { return input.amount }'
  await saveProject(scope, record)
  vi.mocked(runLocalFunction).mockResolvedValueOnce({ result: 45, db: {} })
  render(<InlineProject {...props} id={record.id} action="use" />)
  const live = await frame(false)
  const call = () => live.onCall({ op: 'server', args: ['total', { amount: 45 }] })
  const refused = expect(call()).rejects.toThrow()
  expect((await screen.findByRole('dialog')).textContent).toContain('45')
  await press('仅允许本次', false)
  await userEvent.setup().click(await button('取消'))
  await refused
  expect(runLocalFunction).not.toHaveBeenCalled()
  const confirmed = call()
  await button('仅允许本次')
  approved = true
  await press('仅允许本次')
  expect(await confirmed).toBe(45)
  expect(runLocalFunction).toHaveBeenCalledOnce()
})

test('使用已安装插件只执行本机操作，隐藏运行错误并支持重试', async () => {
  const { id } = await installed('plugin')
  vi.mocked(runLocalFunction).mockRejectedValueOnce(new Error('private-stack-trace'))
    .mockResolvedValueOnce({ result: '完成', db: { value: '早饭' } })
  render(<InlineProject {...props} id={id} action="use" />)
  await userEvent.setup().type(await screen.findByRole('textbox', { name: '输入要处理的内容' }), '早饭')
  approved = true
  await press('运行')
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-stack-trace')
  await press('运行')
  await screen.findByText('完成')
  expect(await createProjectData(scope, id, false)({ op: 'state.get', args: [] })).toEqual({ value: '早饭' })
  expect(projectDeveloper).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()
  expect(props.resolve).not.toHaveBeenCalled()
})
