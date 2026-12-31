// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../../packages/ui/i18n'
import * as runtime from '../../packages/client-runtime'
import { PersonalMode } from './PersonalMode'
import { usePreferences } from './Preferences'
import { Workspace } from './Workspace'
import { listApps } from '../../packages/light-apps/store'
import { listWidgets } from '../../packages/light-apps/widgets/store'
import { listProjects } from '../../packages/light-apps/projects/store'
import * as compiler from '../../packages/light-apps/projects/compiler'
import * as frames from '../../packages/light-apps/projects/frame'
import { inlineExample } from '../../packages/light-apps/widgets/inline-example'
import { prepareWidget } from '../../packages/light-apps/widgets/engine'
import * as sandbox from '../../packages/light-apps/widgets/sandbox'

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
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))

const base = 'https://provider.test/v1'
const instance = 'https://instance.test'
const token = 'mock-provider-key'
const onExit = vi.fn()
let approve = false
const agent = createAgent({ allow: step => !step.confirm || approve })
const fetchMock = vi.fn<typeof fetch>()
const answer = (content: string) => Response.json({ choices: [{ message: { content } }] })

function delayedReply() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function Page({ scope }: { scope: string }) {
  usePreferences()
  return <PersonalMode key={scope} scope={scope} instance={instance} onExit={onExit} />
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
  onExit.mockReset()
  setLocale('zh-CN')
  localStorage.clear()
  sessionStorage.clear()
  approve = false
})

test('settings stay reachable during a stalled workspace load and reconnect restarts live notifications', async () => {
  const session: runtime.Session = {
    server: instance, serverId: 'instance', token: 'test-only',
    user: { id: 'alice', name: 'Alice', email: 'alice@example.test', role: 'user' },
  }
  const info = { id: 'instance', name: 'Test', version: 1, community: false, development: false, model: null, realtime: null }
  fetchMock.mockReturnValue(new Promise(() => {}))
  const disconnect = vi.fn()
  const follow = vi.spyOn(runtime, 'follow').mockImplementation((api, session, info, change, status) => {
    status('sync')
    return disconnect
  })
  const onPersonal = vi.fn()
  render(<Workspace session={session} info={info} signOut={vi.fn()} onPersonal={onPersonal} />)
  screen.getByText(/实时通知未连接/)
  fireEvent.click(screen.getByText('重试连接'))
  expect(follow).toHaveBeenCalledTimes(2)
  expect(disconnect).toHaveBeenCalledOnce()
  act(() => follow.mock.calls[1][4]('offline'))
  screen.getByText(/群聊和同步暂不可用/)
  fireEvent.click(screen.getAllByRole('button', { name: '我的' })[0])
  const open = await agent.act({ steps: [{ ref: '个人模式', action: 'press' }] })
  expect(open.ok, open.error?.message).toBe(true)
  expect(onPersonal).toHaveBeenCalledOnce()
})

function fill(label: string, value: string) {
  fireEvent.input(screen.getByLabelText(label), { target: { value } })
}
async function start(key = token, url = base) {
  fill('接口地址', url)
  fill('模型名称', 'test-model')
  fill('API 密钥', key)
  fireEvent.click(screen.getByText('确认开启个人模式'))
  return screen.findByLabelText('输入个人消息')
}

test('agent needs confirmation to activate, send and delete, and the instance never receives personal content', async () => {
  localStorage.setItem('vb:instance:user:main:draft', 'private server draft')
  sessionStorage.setItem('vb-session', 'private session token')
  const user = userEvent.setup()
  render(<Page scope="alice" />)
  const entries = agent.snapshot().filter(entry => !entry.offPage && !['more', 'closed'].includes(entry.component))
  for (const entry of entries) expect(entry.label, entry.component).toBeTruthy()
  expect(entries.map(entry => entry.label)).toEqual(expect.arrayContaining([
    '返回实例', '重试实例连接', '模型供应商', '接口地址', '模型名称', 'API 密钥', '确认开启个人模式', '外观与语言',
  ]))
  expect(screen.getByText('确认开启个人模式')).toHaveProperty('disabled', true)
  const configure = await agent.act({ steps: [
    { ref: '模型供应商', action: 'setValue', args: ['Anthropic'] },
    { ref: '模型供应商', action: 'setValue', args: ['OpenAI 兼容'] },
    { ref: '接口地址', action: 'setValue', args: [base] },
    { ref: '模型名称', action: 'setValue', args: ['test-model'] },
    { ref: 'API 密钥', action: 'setValue', args: [token] },
  ] })
  expect(configure.ok, configure.error?.message).toBe(true)
  expect(JSON.stringify(agent.snapshot())).not.toContain(token)
  const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
  expect((await press('确认开启个人模式')).ok).toBe(false)
  approve = true
  expect((await press('确认开启个人模式')).ok).toBe(true)
  await screen.findByLabelText('输入个人消息')
  expect((await agent.act({ steps: [{ ref: '输入个人消息', action: 'setValue', args: ['hello'] }] })).ok).toBe(true)
  approve = false
  expect((await press('发送消息')).ok).toBe(false)
  expect(fetchMock).not.toHaveBeenCalled()
  approve = true
  fetchMock.mockResolvedValueOnce(answer('world'))
  expect((await press('发送消息')).ok).toBe(true)
  await screen.findByText('world')
  const [target, init] = fetchMock.mock.calls[0]
  expect(target).toBe(base + '/chat/completions')
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
  expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: 'user', content: 'hello' }])
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + token)
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(token)
  fetchMock.mockResolvedValueOnce(Response.json({ version: 1, id: 'server' }))
  expect((await press('重试实例连接')).ok).toBe(true)
  await screen.findByText(/实例已可用/)
  expect(fetchMock.mock.calls[1][0]).toBe(instance + '/api/server-info')
  expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('Authorization')).toBe(false)
  expect(fetchMock.mock.calls[1][1]?.body).toBeUndefined()
  expect((await press('模型设置')).ok).toBe(true)
  expect(screen.getByLabelText('API 密钥')).toHaveProperty('value', '')
  const remove = screen.getByText('删除配置')
  await user.click(remove)
  await user.click(await screen.findByText('取消'))
  await waitFor(() => expect(document.activeElement).toBe(remove))
  expect(onExit).not.toHaveBeenCalled()
  approve = false
  const erase = () => agent.act({ steps: [{ ref: '删除配置', action: 'press', args: ['确认清除'] }] })
  expect((await erase()).ok).toBe(false)
  expect(localStorage.getItem('alice')).toBeTruthy()
  approve = true
  const erased = await erase()
  expect(erased.ok, erased.error?.message).toBe(true)
  expect(onExit).toHaveBeenCalledOnce()
  expect(Object.keys(localStorage)).toEqual(['vb:instance:user:main:draft'])
})

test('IME, cancellation, a late response, rate limits and retry preserve a single turn and the current draft', async () => {
  const deferred = delayedReply()
  fetchMock.mockReturnValueOnce(deferred.promise).mockResolvedValueOnce(new Response(token, { status: 429 }))
    .mockResolvedValueOnce(answer('completed'))
  render(<Page scope="alice" />)
  const input = await start()
  expect(document.activeElement).toBe(input)
  fill('输入个人消息', '你好')
  fireEvent.compositionStart(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(fetchMock).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  fill('输入个人消息', 'draft')
  fireEvent.click(await screen.findByLabelText('停止回复'))
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
  fireEvent.click(screen.getByText('重试消息'))
  await screen.findByText(/达到调用上限/)
  expect(document.body.textContent).not.toContain(token)
  fireEvent.click(screen.getByText('重试消息'))
  await screen.findByText('completed')
  await act(async () => deferred.resolve(answer('late')))
  expect(screen.queryByText('late')).toBeNull()
  expect(screen.getAllByText('你好')).toHaveLength(1)
  expect(new Set(fetchMock.mock.calls.map(([, init]) => init?.body)).size).toBe(1)
  act(() => setLocale('en'))
  expect(screen.getByLabelText('Personal message')).toHaveProperty('value', 'draft')
  act(() => window.dispatchEvent(new Event('value-brand-back', { cancelable: true })))
  expect(onExit).toHaveBeenCalledOnce()
})

test('only the same profile, credential and destination restore history, and exit invalidates pending replies', async () => {
  fetchMock.mockResolvedValueOnce(answer('private reply'))
  const page = render(<Page scope="alice" />)
  await start()
  fill('输入个人消息', 'my question')
  fireEvent.click(screen.getByLabelText('发送消息'))
  await screen.findByText('private reply')
  page.rerender(<Page scope="bob" />)
  await start()
  expect(screen.queryByText('private reply')).toBeNull()
  page.rerender(<Page scope="alice" />)
  await start('another-credential')
  expect(screen.queryByText('private reply')).toBeNull()
  fireEvent.click(screen.getByLabelText('模型设置'))
  await start(token, 'https://other.test')
  expect(screen.queryByText('private reply')).toBeNull()
  fireEvent.click(screen.getByLabelText('模型设置'))
  await start()
  expect(screen.getByText('private reply')).toBeTruthy()
  expect(fetchMock).toHaveBeenCalledOnce()
  const pending = delayedReply()
  fetchMock.mockReturnValueOnce(pending.promise)
  fill('输入个人消息', 'new question')
  fireEvent.click(screen.getByLabelText('发送消息'))
  page.unmount()
  expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true)
  await act(async () => pending.resolve(answer('discard this')))
  expect(JSON.stringify(localStorage)).not.toContain('discard this')
})

test('个人模式清单随身份保存，切换模型和离线重开仍能用，勾选和自行添加的内容不发给模型', async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const page = render(<Page scope="alice" />)
  fetchMock.mockResolvedValueOnce(answer('## 出行清单\n- [ ] 护照\n- [ ] 转接头'))
  await start()
  fill('输入个人消息', '去京都要带什么')
  fireEvent.click(screen.getByLabelText('发送消息'))
  const box = await screen.findByRole('checkbox', { name: /护照/ })
  await user.click(box)
  fill('添加一项', '仅在本机的私人条目')
  await user.click(screen.getByLabelText('添加到清单'))
  expect(await listApps('alice')).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '保存到应用' }))
  await screen.findByText('已保存到应用')
  expect(await listApps('alice')).toMatchObject([{ title: '出行清单', items: [
    { checked: true }, { checked: false }, { text: '仅在本机的私人条目' },
  ] }])
  fetchMock.mockResolvedValueOnce(answer('收到'))
  fill('输入个人消息', '下一条')
  fireEvent.click(screen.getByLabelText('发送消息'))
  await screen.findByText('收到')
  expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('仅在本机的私人条目')
  page.rerender(<Page scope="bob" />)
  await user.click(screen.getByText('应用'))
  await screen.findByText('这台设备上还没有应用')
  page.rerender(<Page scope="alice" />)
  await user.click(screen.getByText('应用'))
  await user.click(await screen.findByRole('button', { name: /打开「出行清单」/ }))
  const restored = await screen.findByRole('checkbox', { name: /护照/ })
  expect(restored.getAttribute('aria-checked')).toBe('true')
  screen.getByText('仅在本机的私人条目')
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('在个人对话生成真实可交互的账本，试用并首存、离线重开、记账、拒绝发源码、放弃并确认新版', async () => {
  const { runEngine } = await import('../../packages/light-apps/widgets/engine.worker')
  vi.spyOn(sandbox, 'runWidget').mockImplementation(async (html, state, event) => runEngine(prepareWidget(html, state, event)))
  const bytes = readFileSync(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'))
  const prompts: { request: string; html?: string; history?: string[] }[] = []
  let broken = false
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).includes('quickjs.wasm')) return new Response(bytes)
    expect(url).toBe(base + '/chat/completions')
    const messages = JSON.parse(String(init?.body)).messages
    expect(messages).toHaveLength(1)
    const payload = JSON.parse(messages[0].content.split('\n').at(-1))
    prompts.push(payload)
    return answer(broken ? '<title>失败版本</title><iframe></iframe>' : inlineExample(payload.request, payload.html)!)
  })
  const send = (text: string) => {
    fill('输入个人消息', text)
    fireEvent.click(screen.getByLabelText('发送消息'))
  }
  const press = async (name: string) => {
    const button = await screen.findByRole('button', { name }, { timeout: 4000 })
    await waitFor(() => expect(button).toHaveProperty('disabled', false))
    fireEvent.click(button)
  }
  const page = render(<Page scope="alice" />)
  await start()
  send('做个旅行记账本')
  await screen.findByLabelText('金额', {}, { timeout: 5000 })
  expect(prompts).toEqual([{ request: '做个旅行记账本' }])
  expect(await listWidgets('alice')).toHaveLength(0)
  const enter = async (ref: string, value: string) => {
    const result = await agent.act({ steps: [{ ref, action: 'setValue', args: [value] }] })
    expect(result.ok, result.error?.message).toBe(true)
  }
  await enter('金额', '37.25')
  await enter('分类', '私密午餐')
  await press('记一笔')
  await screen.findByText('私密午餐 37.25')
  await press('展开')
  await press('收起')
  expect((await agent.act({ steps: [{ ref: '保存到应用', action: 'press' }] })).ok).toBe(false)
  await press('保存到应用')
  await screen.findByText(/已保存到应用 ·/)
  const [app] = await listWidgets('alice')
  expect(app.state.entries).toEqual([{ amount: 37.25, category: '私密午餐' }])
  expect(JSON.stringify(localStorage)).not.toContain(token)
  page.unmount()
  const before = fetchMock.mock.calls.length
  render(<Page scope="alice" />)
  await start()
  await screen.findByText('私密午餐 37.25')
  send('再记一笔 车费 12.75 元')
  await screen.findByText('已记入本机账本。')
  await screen.findByText('50.00')
  expect(fetchMock).toHaveBeenCalledTimes(before)
  expect(await listWidgets('alice')).toMatchObject([{ id: app.id, versions: [{ version: 1 }], state: { entries: [
    { amount: 37.25, category: '私密午餐' }, { amount: 12.75, category: '车费' },
  ] } }])
  send('加上多人分账')
  await press('取消修改')
  expect(prompts).toHaveLength(1)
  broken = true
  send('加上多人分账')
  await press('发送并生成修改版')
  await screen.findByRole('alert')
  expect((await listWidgets('alice'))[0].versions).toHaveLength(1)
  expect(prompts).toHaveLength(3)
  broken = false
  await press('重新生成')
  await screen.findByText('25.00')
  await press('放弃新版')
  await waitFor(() => expect(screen.queryByLabelText('分账人数')).toBeNull())
  send('加上多人分账')
  await press('发送并生成修改版')
  await screen.findByText('25.00')
  expect((await listWidgets('alice'))[0].versions).toHaveLength(1)
  await press('发布新版本')
  await screen.findByText('v2')
  expect(await listWidgets('alice')).toMatchObject([{ id: app.id, versions: [{ version: 1 }, { version: 2 }], state: { ledgerTotal: '50.00' } }])
  expect(prompts.at(-1)).toMatchObject({ request: '加上多人分账', history: ['做个旅行记账本'], html: app.versions[0].html })
  expect(JSON.stringify(prompts)).not.toMatch(/私密午餐|37\.25|车费|12\.75/)
  await press('让助手修改')
  await press('版本记录')
  await press('预览并恢复 v1')
  await press('保存修改')
  await screen.findByText('50.00')
  expect(await listWidgets('alice')).toMatchObject([{ id: app.id, versions: [{ version: 1 }, { version: 2 }, { version: 3 }], state: { ledgerTotal: '50.00' } }])
})

test.each(['个人对话', '应用'])('%s 制作需要实时计时的教练时只提交一次完整应用请求', async entry => {
  const goal = '帮我做一个有组间休息倒计时的健身教练应用'
  const source = '<html><title>训练搭档</title><body>开始训练</body></html>'
  vi.spyOn(compiler, 'compileProject').mockImplementation(async project => ({ html: project.files[project.entry], lock: {} }))
  vi.spyOn(frames, 'mountFrame').mockResolvedValue({ inspect: async () => '开始训练', act: async () => {}, destroy: vi.fn() })
  fetchMock.mockResolvedValueOnce(answer(source))
  render(<Page scope="alice" />)
  await start()
  const library = entry === '应用'
  if (library) {
    fireEvent.click(screen.getByText('应用'))
    fireEvent.click(await screen.findByRole('button', {name:'创建应用'}))
  }
  const fieldName = library ? '输入消息' : '输入个人消息'
  await screen.findByLabelText(fieldName)
  fill(fieldName, goal)
  fireEvent.click(screen.getByLabelText(library ? '发送' : '发送消息'))
  const publish = await screen.findByRole('button', { name: '保存到应用' }, { timeout: 5000 })
  expect(fetchMock).toHaveBeenCalledOnce()
  const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages[0].content
  expect(request).toContain('FIOLY_PROJECT_V1')
  expect(request).toContain(goal)
  expect(screen.queryByText(/编辑源码|粘贴 HTML|新建工程|React 工程|网页应用/)).toBeNull()
  expect(await listWidgets('alice')).toEqual([])
  fireEvent.click(publish)
  await waitFor(async () => expect(await listProjects('alice')).toMatchObject([{ versions: [{ project: { kind: 'web', title: '训练搭档' } }] }]))
  expect(JSON.stringify(localStorage)).not.toContain(token)
})

test.each(['帮我做一个分账计算器', '/app 帮我做一个分账计算器'])('个人对话发送「%s」后直接开始，返回时保留原对话', async prompt => {
  const pending = delayedReply()
  fetchMock.mockReturnValueOnce(pending.promise)
  render(<Page scope="alice" />)
  await start()
  fill('输入个人消息', prompt)
  fireEvent.click(screen.getByLabelText('发送消息'))
  await screen.findByText('正在制作应用…', {}, { timeout: 4000 })
  expect(screen.getByText('帮我做一个分账计算器')).toBeTruthy()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(localStorage)).not.toContain(token)
  expect(screen.queryByText(/编辑源码|粘贴 HTML|生成轻应用/)).toBeNull()
  fireEvent.click(screen.getByRole('button', {name:'停止生成'}))
  if (prompt.startsWith('/app')) fireEvent.click(screen.getByRole('button', {name:'返回'}))
  else expect(screen.queryByRole('button', {name:'返回'})).toBeNull()
  expect(await screen.findByLabelText('输入个人消息')).toHaveProperty('value', '')
})

test('an invalid destination clears the key and a provider outage can be retried without persistent storage', async () => {
  render(<Page scope="guest" />)
  fill('API 密钥', token)
  fill('接口地址', instance + '/api')
  expect(screen.getByLabelText('API 密钥')).toHaveProperty('value', '')
  expect(screen.getByText('确认开启个人模式')).toHaveProperty('disabled', true)
  screen.getByText(/请使用独立的 HTTPS/)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('storage full') })
  fetchMock.mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce(answer('echo ' + token))
  await start()
  screen.getByText(/无法保存到本机/)
  fill('输入个人消息', 'hello ' + token)
  expect(screen.getByLabelText('发送消息')).toHaveProperty('disabled', true)
  fill('输入个人消息', 'hello')
  fireEvent.click(screen.getByLabelText('发送消息'))
  await screen.findByText(/无法连接自选模型/)
  expect(document.body.textContent).not.toContain(token)
  fireEvent.click(screen.getByText('重试消息'))
  await screen.findByText('echo •••')
  expect(localStorage.length).toBe(0)
  fireEvent.click(screen.getByText('返回实例'))
  expect(onExit).toHaveBeenCalledOnce()
})
