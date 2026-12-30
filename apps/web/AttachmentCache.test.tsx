// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createClient, HttpError } from '../../packages/client-runtime'
import { setLocale } from '../../packages/ui/i18n'
import { AttachmentCacheSettings } from './AttachmentCacheSettings'
import { MessageAttachment } from './MessageAttachment'
import { ChatMessage } from './ChatMessage'
import { cacheCapacity, cachedBytes, clearAttachments, readAttachment } from './attachmentCache'

Object.assign(globalThis, { __UI_SDK_STRICT__: true })
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const scope = JSON.stringify(['https://example.test', 'one', 'alice'])
const path = '/api/files/same'

// jsdom has no IndexedDB. Use the same asynchronous open, read and commit callbacks as the browser.
function storage() {
  const records = new Map<string, unknown>()
  const store = {
    get(key: IDBValidKey) {
      const value = records.get(JSON.stringify(key))
      const read = { result: Array.isArray(key) ? value : structuredClone(value), onsuccess() {} }
      queueMicrotask(() => read.onsuccess())
      return read
    },
    put(value: unknown, key: IDBValidKey) { records.set(JSON.stringify(key), value) },
    delete(key: IDBValidKey) { records.delete(JSON.stringify(key)) },
  }
  const db = {
    close() {},
    transaction() {
      const tx = { objectStore: () => store, oncomplete() {} }
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete()))
      return tx
    },
  }
  return {
    open() {
      const open = { result: db, onsuccess() {} }
      queueMicrotask(() => open.onsuccess())
      return open
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', storage())
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  setLocale('zh-CN')
  approved = false
})

test('按地址、实例和账号隔离，复用前在线鉴权，拒绝后移除副本', async () => {
  const request = vi.fn(async (_: string, init?: RequestInit) => new Response(init?.method === 'GET' ? 'data' : null))
  for (const account of [scope, JSON.stringify(['https://example.test', 'two', 'alice']),
    JSON.stringify(['https://example.test', 'one', 'bob']), JSON.stringify(['https://other.test', 'one', 'alice'])]) {
    await readAttachment(account, path, request)
    expect(request).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'GET', cache: 'no-store' }))
  }
  expect((await readAttachment(scope, path, request)).size).toBe(4)
  expect(request).toHaveBeenCalledTimes(5)
  expect(request).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'HEAD', cache: 'no-store' }))
  for (const status of [0, 429, 403]) {
    request.mockRejectedValueOnce(new HttpError('denied', status))
    await expect(readAttachment(scope, path, request)).rejects.toMatchObject({ status })
    expect(await cachedBytes(scope)).toBe(status === 403 ? 0 : 4)
  }
  await readAttachment(scope, path, request)
  expect(request).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'GET' }))
})

test('并发预览和下载只传输一份正文，复用者单独验权，同长度新版本重新下载', async () => {
  let version = 'one'
  const request = vi.fn(async (_: string, init?: RequestInit) => new Response(init?.method === 'GET' ? version : null,
    { headers: { ETag: version, 'Content-Length': '3' } }))
  const [first, next] = await Promise.all([readAttachment(scope, path, request), readAttachment(scope, path, request)])
  expect(first).toBe(next)
  version = 'two'
  const changed = await readAttachment(scope, path, request)
  expect(changed).not.toBe(first)
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'HEAD', 'HEAD', 'GET'])
  expect(await cachedBytes(scope)).toBe(3)
})

test('并发复用时第二位读取者被拒绝，缓存同时清除', async () => {
  const request = vi.fn(async (_: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') throw new HttpError('revoked', 403)
    return new Response('photo')
  })
  const results = await Promise.allSettled([readAttachment(scope, path, request), readAttachment(scope, path, request)])
  expect(results).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { status: 403 } }])
  expect(await cachedBytes(scope)).toBe(0)
})

test('超过容量时先淘汰最久未读的文件，读取过的附件保留', async () => {
  const large = new Blob([new Uint8Array(8 * 1024 * 1024)])
  const request = vi.fn(async (_: string, _init?: RequestInit) => {
    const response = new Response()
    response.blob = async () => large
    return response
  })
  for (let i = 0; i < cacheCapacity / large.size; i++) await readAttachment(scope, path + i, request)
  await readAttachment(scope, path + 0, request)
  await readAttachment(scope, path + 'new', request)
  expect(await cachedBytes(scope)).toBe(cacheCapacity)
  await readAttachment(scope, path + 0, request)
  await readAttachment(scope, path + 1, request)
  expect(request.mock.calls.slice(-2).map(([, init]) => init?.method)).toEqual(['HEAD', 'GET'])
})

test('清理后晚到的下载可保存，缓存保持为空；禁用存储仍可下载', async () => {
  let finish!: (response: Response) => void
  const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
  const download = readAttachment(scope, path, request)
  await waitFor(() => expect(request).toHaveBeenCalled())
  await clearAttachments(scope)
  finish(new Response('saved'))
  expect((await download).size).toBe(5)
  expect(await cachedBytes(scope)).toBe(0)
  vi.stubGlobal('indexedDB', undefined)
  expect((await readAttachment(scope, path, async () => new Response('download'))).size).toBe(8)
})

test('缓存管理显示实际字节，键盘取消还原焦点，代理清理须经确认且保留其他数据', async () => {
  const user = userEvent.setup()
  const request = async () => new Response('123')
  for (const key of ['draft', 'session', 'pending', 'personal']) localStorage.setItem(key, key)
  await readAttachment(scope, path, request)
  await readAttachment('other', path, request)
  render(<AttachmentCacheSettings scope={scope} />)
  await screen.findByText(/3 字节/)
  const trigger = screen.getByRole('button', { name: '清理缓存' })
  trigger.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('alertdialog')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(await cachedBytes(scope)).toBe(3)
  await user.click(trigger)
  await user.click(await screen.findByRole('button', { name: '取消' }))
  expect(await cachedBytes(scope)).toBe(3)
  await user.click(trigger)
  await screen.findByRole('alertdialog')
  const controls = agent.snapshot().filter(item => !item.offPage && !['more', 'closed'].includes(item.component))
  for (const item of controls) expect(item.label, item.component).toBeTruthy()
  const clear = () => agent.act({ steps: [{ ref: '确认清理', action: 'press' }] })
  expect((await clear()).ok).toBe(false)
  expect(await cachedBytes(scope)).toBe(3)
  approved = true
  expect((await clear()).ok).toBe(true)
  await screen.findByText(/0 字节/)
  expect(await cachedBytes('other')).toBe(3)
  for (const key of ['draft', 'session', 'pending', 'personal']) expect(localStorage.getItem(key)).toBe(key)
})

test('图片断网时立即关闭，重新打开复核鉴权，撤权后清除预览和缓存', async () => {
  const user = userEvent.setup()
  const request = vi.fn(async () => new Response('photo'))
  const onError = vi.fn()
  const file = { id: 'same', name: 'a.jpg', size: 5, mime: 'image/jpeg' }
  render(<MessageAttachment {...{ scope, file, request, onError }} download={vi.fn()} />)
  const preview = screen.getByRole('button', { name: '预览 a.jpg' })
  await user.click(preview)
  expect((await screen.findByAltText('a.jpg')).getAttribute('src')).toBe('blob:preview')
  act(() => { window.dispatchEvent(new Event('offline')) })
  expect(screen.queryByAltText('a.jpg')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  request.mockRejectedValueOnce(new HttpError('lost', 404))
  await user.click(preview)
  await waitFor(() => expect(onError).toHaveBeenCalledOnce())
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  expect(await cachedBytes(scope)).toBe(0)
})

test('播放中复核权限，失效时停止音频并释放本机地址', async () => {
  setLocale('en')
  const request = vi.fn(async () => new Response('voice'))
  const file = { id: 'same', name: 'test.ogg', size: 5, mime: 'audio/ogg' }
  const onError = vi.fn()
  render(<MessageAttachment {...{ scope, file, request, onError }} download={vi.fn()} />)
  vi.useFakeTimers()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play test.ogg' })) })
  const player = screen.getByLabelText('test.ogg', { selector: 'audio' })
  Object.defineProperty(player, 'paused', { value: false })
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  expect(player.getAttribute('src')).toBe('blob:preview')
  request.mockRejectedValueOnce(new HttpError('revoked', 403))
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(pause).toHaveBeenCalledOnce()
  expect(screen.queryByLabelText('test.ogg')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  expect(onError).toHaveBeenCalledOnce()
  expect(await cachedBytes(scope)).toBe(0)
})

test('文档和历史 Markdown 链接走同一鉴权下载路径，限流时不保存副本且可重试', async () => {
  const user = userEvent.setup()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const request = vi.fn(async () => new Response('doc'))
  const file = { id: 'same', name: 'doc.pdf', size: 3, mime: 'application/pdf' }
  const toast = vi.fn()
  render(<ChatMessage client={{ ...createClient('local'), request }} attachmentScope={scope} names={new Map()}
    userId="alice" group={false} control={vi.fn()} toast={toast} message={{
      sender: { id: 'a', name: 'Vivian', kind: 'agent' }, status: 'sent', id: 'msg', conversationId: 'room',
      createdAt: Date.now(), version: 1, seq: 1, mentions: [], text: '[下载 old.pdf](' + path + ')', attachments: [file],
    }} />)
  await user.click(screen.getByRole('button', { name: '下载 doc.pdf' }))
  await waitFor(() => expect(click).toHaveBeenCalledOnce())
  expect(click.mock.instances[0]).toHaveProperty('download', 'doc.pdf')
  request.mockRejectedValueOnce(new HttpError('limited', 429))
  const old = screen.getByRole('button', { name: '下载 old.pdf' })
  await user.click(old)
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('稍后重试')))
  expect(click).toHaveBeenCalledOnce()
  await user.click(old)
  await waitFor(() => expect(click).toHaveBeenCalledTimes(2))
  expect(request).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'HEAD' }))
  expect(click.mock.instances[1]).toHaveProperty('download', 'old.pdf')
})
