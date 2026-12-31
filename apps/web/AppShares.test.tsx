// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import { AppShares } from './AppShares'
import { sharedListId } from '../../packages/light-apps/links'
import { listApps, type LocalList } from '../../packages/light-apps/store'
import { HttpError } from '../../packages/client-runtime'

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
document.head.append(Object.assign(document.createElement('style'), {
  textContent: '[popover] { display: block !important }',
}))

let approve = false
const agent = createAgent({ allow: step => !step.confirm || approve })
const instance = { server: 'https://a.example.org', instance: 'sample', scope: 'alice' }
const link = { id: 'abcdef0123456789_0123456789', title: '周末行李', expiresAt: Date.now() + 3600000, kind: 'template' }
const list: LocalList = {
  id: 'private-id', title: link.title, saved: true, revision: 1, updatedAt: 0, draft: '未提交的条目',
  items: [{ id: 'a', text: '帽子', checked: true }, { id: 'b', text: '私人备注', checked: false }],
}
const path = '/api/light-apps/shares'
const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })

afterEach(() => {
  cleanup()
  localStorage.clear()
  approve = false
  vi.restoreAllMocks()
})

test('分享前在本机预览，明确批准后仅传所选条目，重试沿用请求编号', async () => {
  const api = vi.fn().mockRejectedValueOnce(new HttpError('请重试', 503)).mockResolvedValue(link)
  render(<AppShares {...instance} api={api} target={{ list }} close={vi.fn()} />)
  const labels = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component)).map(item => item.label)
  expect(labels).toContain('分享清单')
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const second = screen.getByRole('checkbox', { name: /私人备注/ })
  await user.click(second)
  expect(second.getAttribute('aria-checked')).toBe('false')
  await user.keyboard(' ')
  expect(second.getAttribute('aria-checked')).toBe('true')
  await user.keyboard(' ')
  expect(second.getAttribute('aria-checked')).toBe('false')
  expect((await press('生成分享链接')).ok).toBe(false)
  expect(api).not.toHaveBeenCalled()
  approve = true
  expect((await press('生成分享链接')).ok).toBe(true)
  await screen.findByRole('alert')
  expect((await press('生成分享链接')).ok).toBe(true)
  const url = (await screen.findByLabelText<HTMLInputElement>('分享链接')).value
  expect(api).toHaveBeenCalledTimes(2)
  expect(api.mock.calls[0][0]).toBe(path)
  expect(api.mock.calls[0][1].body).toBe(api.mock.calls[1][1].body)
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({
    title: '周末行李', kind: 'template', items: [{ text: '帽子', checked: false }], requestId: expect.any(String),
  })
  expect(sharedListId(url, instance)).toBe(link.id)
  expect(sharedListId(url.replace('https://a.', 'https://else.'), instance)).toBeUndefined()
  expect(sharedListId(url, { ...instance, instance: 'other' })).toBeUndefined()
  expect(sharedListId(url.replace(link.id, '../test'), instance)).toBeUndefined()
})

test('快照包含当前进度，接收方只读，逐项检查后再上传', async () => {
  const snapshot = { ...link, kind: 'snapshot', items: list.items.map(({ text, checked }) => ({ text, checked })) }
  const api = vi.fn().mockResolvedValue(snapshot)
  const page = render(<AppShares {...instance} api={api} target={{ list }} close={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: '进度快照' }))
  fireEvent.click(screen.getByRole('button', { name: /生成分享链接/ }))
  await screen.findByLabelText('分享链接')
  expect(JSON.parse(api.mock.calls[0][1].body).items).toEqual(snapshot.items)
  page.unmount()
  render(<AppShares {...instance} api={api} target={{ link: link.id }} close={vi.fn()} />)
  await screen.findByText(/帽子/)
  expect(screen.queryByText('保存为本机清单')).toBeNull()
  expect(await listApps(instance.scope)).toHaveLength(0)
})

test('模板安装时复核链接，失效后不保存，重复安装保留一份', async () => {
  const api = vi.fn().mockResolvedValue({ ...link, items: [{ text: '帽子', checked: false }] })
  render(<AppShares {...instance} api={api} target={{ link: link.id }} close={vi.fn()} />)
  const install = await screen.findByText('保存为本机清单')
  api.mockRejectedValueOnce(new HttpError('失效', 404))
  fireEvent.click(install)
  await screen.findByText(/已撤回/)
  expect(await listApps(instance.scope)).toHaveLength(0)
  fireEvent.click(install)
  await screen.findByText('已保存到本机应用。')
  cleanup()
  render(<AppShares {...instance} api={api} target={{ link: link.id }} close={vi.fn()} />)
  fireEvent.click(await screen.findByText('保存为本机清单'))
  await screen.findByText('已保存到本机应用。')
  expect(await listApps(instance.scope)).toHaveLength(1)
})

test('管理链接时可取消撤回，确认后仅移除目标链接', async () => {
  const api = vi.fn().mockResolvedValueOnce([link]).mockResolvedValue(undefined)
  render(<AppShares {...instance} api={api} target={{ manage: true }} close={vi.fn()} />)
  fireEvent.click(await screen.findByText('撤回'))
  fireEvent.click(screen.getByText('取消'))
  expect(api).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('撤回'))
  fireEvent.click(screen.getByText('确认撤回'))
  await waitFor(() => expect(api).toHaveBeenCalledWith(path + '/' + link.id, { method: 'DELETE' }))
  await screen.findByText('暂无有效链接')
})
