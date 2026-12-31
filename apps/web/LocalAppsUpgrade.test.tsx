// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as compiler from '../../packages/light-apps/projects/compiler'
import * as frame from '../../packages/light-apps/projects/frame'
import { listProjects } from '../../packages/light-apps/projects/store'
import { prepareWidget } from '../../packages/light-apps/widgets/engine'
import * as sandbox from '../../packages/light-apps/widgets/sandbox'
import { listWidgets } from '../../packages/light-apps/widgets/store'
import { OfflineApps } from './LocalLists'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

const server = 'https://example.test'
const owner = JSON.stringify([server, 'demo', 'alice'])
const personal = 'vb.personal:' + owner
const offline = <OfflineApps owner={owner} server={server} instance="demo" onExit={vi.fn()} />

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  // Seed the pre-upgrade fallback directly, independent of the current writers and defaults.
  localStorage.setItem('vb-light-widgets', 'localStorage')
  localStorage.setItem('vb-light-projects', 'localStorage')
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  const requests = fetch
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  expect(requests).not.toHaveBeenCalled()
})

async function press(name: string | RegExp) {
  const button = await screen.findByRole('button', { name }, { timeout: 4000 })
  await waitFor(() => expect(button).toHaveProperty('disabled', false))
  fireEvent.click(button)
}

test('离线打开旧版轻应用，恢复版本时沿用本机记录，账号与个人模式各自保留同名应用', async () => {
  const { runEngine } = await import('../../packages/light-apps/widgets/engine.worker')
  vi.spyOn(sandbox, 'runWidget').mockImplementation((html, state, event) => runEngine(prepareWidget(html, state, event)))
  const id = 'trip'
  const title = '旅行手记'
  const first = '<title>旅行手记</title><label>地点<input name="place"></label>'
  const versions = [
    { version: 1, createdAt: 10, title, html: first, request: '记录地点' },
    { version: 2, createdAt: 20, title, html: first.replace('地点', '下一站'), request: '换个名称' },
  ]
  for (const [scope, place] of [[owner, '京都'], [personal, '台北']]) {
    localStorage.setItem('vb-light-widgets:' + JSON.stringify(scope) + ':' + id, JSON.stringify({
      id, revision: 7, updatedAt: 30, versions, state: { place },
    }))
  }
  localStorage.setItem('fioly.widget-draft:' + JSON.stringify([owner, id]), JSON.stringify({
    version: 2, html: versions[1].html, prompt: '增加同行人',
  }))

  const page = render(offline)
  await press('打开应用「旅行手记」')
  const place = await screen.findByLabelText('下一站')
  expect(place).toHaveProperty('value', '京都')
  fireEvent.input(place, { target: { value: '奈良' } })
  await press('让助手修改')
  await screen.findByDisplayValue('增加同行人')
  await press('版本记录')
  await press('预览并恢复 v1')
  await press('保存修改')
  await screen.findByRole('button', { name: '让助手修改' })
  await press('个人模式应用')
  await press('打开应用「旅行手记」')
  expect(await screen.findByLabelText('下一站')).toHaveProperty('value', '台北')
  page.unmount()

  render(offline)
  await press('打开应用「旅行手记」')
  expect(await screen.findByLabelText('地点')).toHaveProperty('value', '奈良')
  expect(await listWidgets(owner)).toMatchObject([{ id, versions: [...versions, { version: 3, html: first }] }])
  expect(await listWidgets(personal)).toMatchObject([{ id, versions, state: { place: '台北' } }])
})

function webProject(title: string) {
  return {
    format: 1, kind: 'web', title, entry: 'index.html', dependencies: {}, functions: {}, tests: [],
    files: { 'index.html': '<main>' + title + '</main><script src="./app.js"></script>', 'app.js': 'fioly.state.get()' },
  }
}

test('旧网页工程从发布版进入独立草稿，恢复旧程序后保留当前数据、附件和开发记录', async () => {
  const id = 'ledger'
  const versions = [
    { number: 1, createdAt: 10, project: webProject('旅费'), lock: {} },
    { number: 2, createdAt: 20, project: webProject('旅行账本'), lock: {} },
  ]
  const turns = [{ request: '加上分类', status: 'ready', startedAt: 25, steps: ['检查'] }]
  const draft = webProject('分类账本')
  localStorage.setItem('vb-light-projects:' + JSON.stringify(owner) + ':' + id, JSON.stringify({
    record: { id, revision: 9, updatedAt: 30, versions, draft, turns, prompt: '下次增加预算' },
    data: { generation: 1, value: { state: { total: 39 }, tables: { expenses: { lunch: 39 } }, files: { '票据.txt': '午餐' } } },
  }))

  // Stand in for the compiler worker and iframe, exercising the same host calls as the embedded app.
  vi.spyOn(compiler, 'compileProject').mockImplementation(async project => ({ html: project.files[project.entry], lock: {} }))
  const mount = vi.spyOn(frame, 'mountFrame').mockResolvedValue({ inspect: async () => '', act: async () => {}, destroy() {} })
  async function mounted(title: string, preview: boolean) {
    return waitFor(() => {
      const options = mount.mock.lastCall?.[1]
      expect(options).toMatchObject({ html: expect.stringContaining(title), preview, signal: { aborted: false } })
      return options!.onCall
    })
  }
  const page = render(offline)
  await press('打开应用「旅行账本」')
  const live = await mounted('旅行账本', false)
  expect(await live({ op: 'state.get', args: [] })).toEqual({ total: 39 })
  await live({ op: 'state.set', args: [{ total: 51 }] })
  await press('让助手修改')
  await screen.findByText('加上分类')
  const input = await screen.findByDisplayValue('下次增加预算')
  await screen.findByRole('complementary', { name: '应用预览' })
  const preview = await mounted('分类账本', true)
  await preview({ op: 'state.set', args: [{ total: 999 }] })
  fireEvent.input(input, { target: { value: '预算按天统计' } })
  await press('返回')
  await press('打开应用「旅行账本」')
  const reopened = await mounted('旅行账本', false)
  expect(await reopened({ op: 'state.get', args: [] })).toEqual({ total: 51 })
  await press('让助手修改')
  await screen.findByDisplayValue('预算按天统计')
  await press('版本记录')
  await press('还原到草稿 v1')
  await press('保存修改')
  await mounted('旅费', false)
  page.unmount()

  render(offline)
  await press('打开应用「旅费」')
  const restored = await mounted('旅费', false)
  expect(await restored({ op: 'state.get', args: [] })).toEqual({ total: 51 })
  expect(await restored({ op: 'db.get', args: ['expenses', 'lunch'] })).toBe(39)
  expect(await restored({ op: 'files.read', args: ['票据.txt'] })).toBe('午餐')
  expect(await listProjects(owner)).toMatchObject([{
    id, versions: [...versions, { number: 3, project: versions[0].project }], turns: [...turns, { version: 3 }],
  }])
})

test('升级后接续中断的 React 草稿，切换账号或实例时隔离同一编号的修改', async () => {
  const id = 'budget'
  const draft = {
    format: 1, kind: 'react', title: '行程预算', entry: 'main.tsx', dependencies: {}, functions: {}, tests: [],
    files: { 'main.tsx': 'export default function Budget() { return <main>预算</main> }' },
  }
  const scopes = [
    { instance: 'demo', user: 'alice', request: '按月份统计' },
    { instance: 'demo', user: 'bob', request: '改成日元' },
    { instance: 'other', user: 'alice', request: '导出表格' },
  ]
  for (const { instance, user, request } of scopes) {
    const scope = JSON.stringify([server, instance, user])
    const turns = [{ request, startedAt: 10, steps: [], status: 'running' }]
    localStorage.setItem('vb-light-projects:' + JSON.stringify(scope) + ':' + id, JSON.stringify({
      record: { id, revision: 2, updatedAt: 12, draft, prompt: '', turns, versions: [] },
      data: { generation: 1, value: { state: {}, tables: {}, files: {} } },
    }))
  }

  const page = render(offline)
  await press(/行程预算/)
  fireEvent.input(await screen.findByDisplayValue('按月份统计'), { target: { value: '按季度统计' } })
  for (const { instance, user, request } of scopes.slice(1)) {
    const scope = JSON.stringify([server, instance, user])
    page.rerender(<OfflineApps owner={scope} server={server} instance={instance} onExit={vi.fn()} />)
    expect(screen.queryByDisplayValue('按季度统计')).toBeNull()
    await press(/行程预算/)
    await screen.findByDisplayValue(request)
  }
  page.rerender(offline)
  await press(/行程预算/)
  await screen.findByDisplayValue('按季度统计')
  expect(await listProjects(owner)).toMatchObject([{
    id, draft, versions: [], turns: [{ request: '按月份统计', status: 'stopped' }],
  }])
})
