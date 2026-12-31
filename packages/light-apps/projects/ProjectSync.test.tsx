// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ProjectShelf } from './library'
import { ProjectPage } from './ProjectPage'
import { WidgetSync } from './ProjectSync'
import { getWidget, publishWidget } from '../widgets/store'
import { emptyProject } from './session'
import { getProject, saveProject } from './store'
import type { SyncHost } from './sync'
import type { Summary } from './sync-contract'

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

const server = 'https://example.test'
const scope = JSON.stringify([server, 'instance', 'me'])
const button = (name: string | RegExp) => screen.findByRole('button', { name })
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const copy: Summary = {
  projectId: 'trip', part: 'development', version: 1, grant: 1, updatedAt: 42, title: null, digest: '0'.repeat(64), bytes: 410,
}
function connection(api: SyncHost['api']): SyncHost {
  return { server, instance: 'instance', userId: 'me', projectSync: true, scope, api }
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

test('Manage app exposes three named scopes, requires human confirmation and sends only the selected history', async () => {
  const user = userEvent.setup()
  const agent = createAgent()
  const saved = await saveProject(scope, { ...emptyProject('web', 'private goal'), id: 'trip' })
  const api = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce({ version: 1, grant: 1 }).mockResolvedValue([copy])
  render(<ProjectPage host={connection(api)} id={saved.id} edit home={vi.fn()} />)
  await user.click(await button('管理应用'))
  expect(api).not.toHaveBeenCalled()
  await user.click(await button('个人同步'))
  const start = await button('开启同步 · 修改记录')
  for (const scope of ['应用版本', '使用记录', '修改记录']) {
    expect(agent.snapshot().some(item => item.label === '开启同步 · ' + scope)).toBe(true)
  }
  await user.click(start)
  expect((await screen.findByRole('alertdialog')).textContent).toContain('仅本人')
  const denied = await agent.act({ steps: [{ ref: '确认开启同步', action: 'press' }] })
  expect(denied.ok).toBe(false)
  await user.click(await button('取消'))
  expect(api).toHaveBeenCalledOnce()
  await user.click(start)
  await user.click(await button('确认开启同步'))
  expect(await button('暂停同步 · 修改记录')).toBeTruthy()
  expect(api.mock.calls[1][0]).toContain('/trip/development?instance=instance')
  expect(JSON.parse(api.mock.calls[1][1].body).value).toEqual({ kind: 'web', prompt: 'private goal', turns: [] })
})

test('同步轻应用时沿用相同授权操作，程序副本与使用记录及原对话分开', async () => {
  const user = userEvent.setup()
  const app = await publishWidget(scope, undefined, { title: '打卡本', html: '<title>打卡本</title><p>打卡</p>' },
    '私人需求', { note: '私人数据' }, 'tracker', 'private-room')
  const api = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce({ version: 1, grant: 1 }).mockResolvedValue([])
  const host = { ...connection(api), widgetSync: true }
  const reload = vi.fn(async () => {})
  render(<WidgetSync host={host} app={app} disabled={false} reload={reload} />)
  expect(api).not.toHaveBeenCalled()
  await user.click(await button('个人同步'))
  await user.click(await button('开启同步 · 应用版本'))
  expect((await screen.findByRole('alertdialog')).textContent).toContain('仅本人')
  expect(api).toHaveBeenCalledOnce()
  await user.click(await button('确认开启同步'))
  await waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(api.mock.calls[1][0]).toContain('widget%3Atracker/project?instance=instance')
  expect(api.mock.calls[1][1].body).not.toMatch(/私人需求|私人数据|private-room/)
  expect((await getWidget(scope, app.id))?.sync?.project?.grant).toBe(1)
})

test('on another device the shelf fetches a selected copy only after confirmation and opens its stable project id', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const value = { kind: 'web', prompt: 'continue', turns: [] }
  const digest = fingerprint(value)
  const api = vi.fn().mockResolvedValueOnce([{ ...copy, digest }]).mockResolvedValueOnce({ version: 1, grant: 1, digest, value })
  render(<ProjectShelf records={[]} open={open} host={connection(api)} />)
  const entry = await button('从其他设备接续应用')
  expect(api).not.toHaveBeenCalled()
  entry.focus()
  await user.keyboard('{Enter}')
  await user.click(await button(/接续 · 同步应用 · 修改记录 · trip/))
  expect(api).toHaveBeenCalledOnce()
  await user.click(await button(/^确认修改记录/))
  await waitFor(() => expect(open).toHaveBeenCalledWith('trip', true))
  expect((await getProject(scope, 'trip'))?.prompt).toBe('continue')
})
