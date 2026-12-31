// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, Draft, Message } from '../contracts/index.ts'
import { chatDraft, draftKey, type DraftStorage } from './draft.ts'
import { HttpError } from './index.ts'

const files = { byteLimit: 1024, fileLimit: 6, limits: () => 'full', exceedsLimits: () => false }
const key = draftKey('https://server', 'demo', 'alice', 'topic')
const path = '/api/conversations/topic/messages'
const target = { deviceId: 'phone', allowHandoff: true }
const original: Draft = {
  text: '原始请求', clientMessageId: 'sent-once', voiceCall: true, replyTo: 'quote', execution: target,
  attachments: [{ id: 'img', name: 'photo.jpg', size: 512, mime: 'image/jpeg' }], mentions: ['member'],
}
const accepted: Message = {
  ...original, mentions: ['member'], id: 'accepted', conversationId: 'topic', status: 'sent',
  seq: 4, version: 1, createdAt: 1, sender: { id: 'alice', name: 'Alice', kind: 'human' },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

function setup(revision = 0, value?: string, messageReceipt = true, userId = 'alice') {
  const lifetime = new AbortController()
  const page = new AbortController()
  const request = vi.fn(async (_path: string, _init?: RequestInit): Promise<Message | null> => null)
  const api = request as Api
  const open = vi.fn<DraftStorage['open']>().mockResolvedValue({ revision, value, generation: 'login' })
  const save = vi.fn<DraftStorage['save']>().mockImplementation(async (_generation, base) => ({ revision: base + 1 }))
  const connect = () => ({ signal: lifetime.signal, userId, roomId: 'topic', messageReceipt, open, save })
  const store = chatDraft(api, draftKey('https://server', 'demo', userId, 'topic'), files, connect)
  const renew = () => store.renewDraft(page.signal)
  return { store, api, request, open, save, renew, page, lifetime, connect }
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

test('a login owns one writer and imports the complete old request only at revision zero', async () => {
  localStorage.setItem(key, JSON.stringify(original))
  const { store, api, renew, open, save, request, connect } = setup(0, undefined, false)
  expect(chatDraft(api, key, files, connect)).toBe(store)
  await Promise.all([renew(), renew()])
  expect(open).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledExactlyOnceWith('login', 0, expect.any(String))
  expect(JSON.parse(save.mock.calls[0][2]!)).toEqual(original)
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(accepted)
  await store.send(path, { ...target, deviceId: 'other' })
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual(original)
  expect(save).toHaveBeenLastCalledWith('login', 2, null)
  expect(localStorage.getItem(key)).toBeNull()
})

test('edits in a rollback build are imported only when the original SQLite revision still matches', async () => {
  const before = JSON.stringify({ text: '已保存', mentions: [], attachments: [] })
  const first = setup(5, before)
  await first.renew()
  first.lifetime.abort()
  const later = JSON.stringify({ text: '回退版本中的新文字', mentions: [], attachments: [] })
  localStorage.setItem(key, later)
  const reopened = setup(5, before)
  await reopened.renew()
  expect(reopened.store.snapshot().text).toBe('回退版本中的新文字')
  expect(reopened.save).toHaveBeenCalledExactlyOnceWith('login', 5, later)
  reopened.lifetime.abort()
  const cleared = setup(7)
  await cleared.renew()
  expect(cleared.store.snapshot().text).toBe('')
  expect(localStorage.getItem(key)).toBeNull()
  expect(cleared.save).not.toHaveBeenCalled()
})

test('a native tombstone wins over the rollback copy and cannot resurrect an old retry', async () => {
  localStorage.setItem(key, JSON.stringify(original))
  const { store, renew, save, request } = setup(12)
  await renew()
  expect(store.snapshot().text).toBe('')
  expect(localStorage.getItem(key)).toBeNull()
  expect(save).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

async function interruptAfterCommit(text = 'A') {
  const first = setup(1, JSON.stringify({ text: '先前草稿' }))
  await first.renew()
  const committed = deferred<{ revision: number; value?: string }>()
  const response = deferred<{ revision: number }>()
  first.save.mockImplementationOnce((_generation, base, value) => {
    committed.resolve({ revision: base + 1, value: value ?? undefined })
    return response.promise
  })
  first.store.editText(text)
  const native = await committed.promise
  expect(native.revision).toBe(2)
  if (text) expect(JSON.parse(native.value!).text).toBe(text)
  else expect(native.value).toBeUndefined()
  first.store.editText('AB')
  first.lifetime.abort()
  return native
}

test.each(['A', ''])('reopening keeps edits after committing "%s" when the response was lost', async text => {
  const native = await interruptAfterCommit(text)
  const reopened = setup(native.revision, native.value)
  await reopened.renew()
  expect(reopened.store.snapshot().text).toBe('AB')
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ text: 'AB' })
  expect(reopened.save).toHaveBeenCalledExactlyOnceWith('login', 2,
    JSON.stringify({ text: 'AB', mentions: [], attachments: [] }))
  expect(reopened.request).not.toHaveBeenCalled()
})

test('an edit during recovery supersedes the queued edit of the interrupted writer', async () => {
  const native = await interruptAfterCommit()
  const reopened = setup(native.revision, native.value)
  const ready = reopened.renew()
  reopened.store.editText('ABC')
  await ready
  expect(reopened.store.snapshot()).toMatchObject({ text: 'ABC', restoring: false })
  expect(reopened.save).toHaveBeenCalledExactlyOnceWith('login', 2,
    JSON.stringify({ text: 'ABC', mentions: [], attachments: [] }))
})

test('recovery metadata is scoped to the owner and keeps no copy of the replaced text', async () => {
  const native = await interruptAfterCommit('已被替换的正文')
  expect(JSON.stringify(localStorage)).not.toContain('已被替换的正文')
  const other = setup(native.revision, native.value, true, 'bob')
  await other.renew()
  expect(other.store.snapshot().text).toBe('已被替换的正文')
  expect(other.save).not.toHaveBeenCalled()
  other.lifetime.abort()

  const reopened = setup(native.revision, native.value)
  await reopened.renew()
  expect(reopened.store.snapshot().text).toBe('AB')
})

test.each([
  { kind: 'a tombstone', revision: 2, value: undefined },
  { kind: 'a later tombstone after a clear', edit: '', revision: 3, value: undefined },
  { kind: 'another write at the expected clear revision', edit: '', revision: 2, value: { text: '新内容', mentions: [], attachments: [] } },
  { kind: 'a different reply with the same text', revision: 2, value: { text: 'A', mentions: [], replyTo: 'other', attachments: [] } },
  { kind: 'a later revision with identical contents', revision: 3, value: { text: 'A', mentions: [], attachments: [] } },
])('an interrupted write cannot override $kind', async ({ edit, revision, value }) => {
  await interruptAfterCommit(edit)
  const reopened = setup(revision, JSON.stringify(value))
  await reopened.renew()
  expect(reopened.store.snapshot()).toMatchObject(value ?? { text: '' })
  expect(localStorage.getItem(key)).toBe(value ? JSON.stringify(value) : null)
  expect(reopened.save).not.toHaveBeenCalled()
  expect(reopened.request).not.toHaveBeenCalled()
})

test('a failed recovery write can still replay the latest edit on the next open', async () => {
  const native = await interruptAfterCommit()
  const failed = setup(native.revision, native.value)
  failed.save.mockRejectedValueOnce(new Error('disk full'))
  await failed.renew()
  expect(failed.store.snapshot()).toMatchObject({ text: 'AB', sendError: expect.any(Error) })
  failed.lifetime.abort()

  const reopened = setup(native.revision, native.value)
  await reopened.renew()
  expect(reopened.store.snapshot().text).toBe('AB')
  expect(reopened.save).toHaveBeenCalledExactlyOnceWith('login', 2, localStorage.getItem(key))
})

test('edits while opening and writing are coalesced without restoring old text over the editor', async () => {
  localStorage.setItem(key, JSON.stringify({ text: '旧版' }))
  const { store, renew, open, save } = setup()
  const opened = deferred<Awaited<ReturnType<DraftStorage['open']>>>()
  const written = deferred<{ revision: number }>()
  open.mockReturnValueOnce(opened.promise)
  save.mockReturnValueOnce(written.promise)
  const ready = renew()
  store.editText('收到前')
  opened.resolve({ revision: 0, generation: 'login' })
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
  store.editText('一')
  store.editText('二')
  store.editText('最后编辑')
  expect(store.snapshot().text).toBe('最后编辑')
  expect(save).toHaveBeenCalledOnce()
  written.resolve({ revision: 1 })
  await ready
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls.map(([token, base, raw]) => [token, base, JSON.parse(raw!).text])).toEqual([
    ['login', 0, '收到前'], ['login', 1, '最后编辑'],
  ])
})

test('a send cannot leave before its full request is durable, including its chosen target', async () => {
  const { store, renew, save, request } = setup(1)
  await renew()
  const written = deferred<{ revision: number }>()
  save.mockReturnValueOnce(written.promise)
  request.mockResolvedValueOnce(accepted)
  store.edit({ text: original.text, attachments: original.attachments, replyTo: original.replyTo, voiceCall: true })
  const sending = store.send(path, target)
  await store.send(path, target)
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
  expect(request).not.toHaveBeenCalled()
  const pending = JSON.parse(save.mock.calls[0][2]!)
  expect(pending).toMatchObject({ text: original.text, execution: target, attachments: original.attachments,
    replyTo: 'quote', voiceCall: true, clientMessageId: expect.any(String) })
  written.resolve({ revision: 2 })
  await sending
  expect(request).toHaveBeenCalledOnce()
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual(pending)
})

test('power loss after acceptance recovers by ID, preserves nextText and never resubmits', async () => {
  const pending = JSON.stringify({ ...original, nextText: '下一条草稿' })
  const { store, renew, request, save } = setup(4, pending)
  request.mockResolvedValueOnce(accepted)
  await renew()
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/conversations/topic/message-receipt', expect.objectContaining({
    body: JSON.stringify({ clientMessageId: original.clientMessageId }),
  }))
  expect(store.snapshot().text).toBe('下一条草稿')
  expect(store.snapshot().clientMessageId).toBeUndefined()
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ text: '下一条草稿', mentions: [], attachments: [] })
  expect(save).toHaveBeenCalledExactlyOnceWith('login', 4, localStorage.getItem(key))
})

test('a retry keeps its original delivery mode and never sends the device app identity', async () => {
  const intent = { id: 'device-only-id', kind: 'revise' } as const
  const first = setup(1, undefined, false)
  await first.renew()
  first.store.editText('加上多人分账')
  first.request.mockRejectedValueOnce(new HttpError('offline', 0))
  await first.store.send(path, target, intent)
  const pending = first.save.mock.calls.at(-1)![2]!
  expect(JSON.parse(pending).localApp).toEqual(intent)
  const [url, init] = first.request.mock.calls[0]
  expect(url).toBe(path + '?localApp=1')
  expect(JSON.parse(String(init?.body))).toEqual({ text: '加上多人分账', clientMessageId: expect.any(String), attachments: [], mentions: [] })
  first.lifetime.abort()
  const reopened = setup(2, pending, false)
  await reopened.renew()
  reopened.request.mockRejectedValue(new HttpError('offline', 0))
  await reopened.store.send(path, target)
  expect(init?.signal?.aborted).toBe(true)
  const liveSignal = expect.objectContaining({ aborted: false })
  expect(reopened.request.mock.calls[0]).toEqual([url, { ...init, signal: liveSignal }])
  reopened.store.editText('普通消息')
  await reopened.store.send(path)
  await reopened.store.send(path, target, intent)
  expect(reopened.request.mock.calls[1][0]).toBe(path)
  expect(reopened.request.mock.calls[2]).toEqual([path, { ...reopened.request.mock.calls[1][1], signal: liveSignal }])
})

test('a missing or mismatched receipt keeps a manual retry and an interrupted retry is checked once', async () => {
  const { store, renew, request } = setup(3, JSON.stringify(original))
  request.mockResolvedValueOnce({ ...accepted, text: '不同内容' }).mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new HttpError('offline', 0)).mockResolvedValueOnce(accepted)
  await renew()
  await renew()
  expect(store.snapshot()).toMatchObject(original)
  expect(await store.send(path)).toEqual(accepted)
  expect(request.mock.calls.filter(([url]) => url === path)).toHaveLength(1)
  expect(request.mock.calls.filter(([url]) => url.endsWith('/message-receipt'))).toHaveLength(3)
  expect(store.snapshot().clientMessageId).toBeUndefined()
})

test('reconciliation accepts only a matching local app receipt and hands off the original app once', async () => {
  const localApp = { kind: 'create', id: 'local-1' }
  const draft = { text: '做个旅行记账本', clientMessageId: 'build-1', localApp }
  const receipt = { ...accepted, text: draft.text, attachments: [], mentions: [], voiceCall: undefined, execution: undefined, replyTo: undefined }
  const marked: Message = { ...receipt, localApp: true }
  const restored = setup(4, JSON.stringify(draft))
  restored.request.mockResolvedValueOnce(receipt).mockResolvedValueOnce(marked)
  const resume = vi.fn()
  await restored.store.renewDraft(restored.page.signal, resume)
  expect(resume).not.toHaveBeenCalled()
  expect(restored.store.snapshot().clientMessageId).toBe('build-1')
  await restored.store.reconcile(restored.page.signal, resume)
  await restored.store.reconcile(restored.page.signal, resume)
  expect(resume).toHaveBeenCalledExactlyOnceWith(marked, localApp)
  expect(restored.store.snapshot().clientMessageId).toBeUndefined()
  expect(restored.request.mock.calls.every(([url]) => url.endsWith('/message-receipt'))).toBe(true)
})

test('a delayed lookup cannot erase a newer edit or affect a closed page', async () => {
  const { store, request, renew, page } = setup(7, JSON.stringify(original))
  const receipt = deferred<Message>()
  request.mockReturnValueOnce(receipt.promise)
  const recovering = renew()
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  store.editText('后来的内容')
  page.abort()
  receipt.resolve(accepted)
  await recovering
  expect(store.snapshot().text).toBe('后来的内容')
  expect(JSON.parse(localStorage.getItem(key)!).text).toBe('后来的内容')
})

test.each(['conflict', 'storage', 'mirror'])('blocks unreliable delivery after %s and keeps the draft', async failure => {
  const { store, renew, save, request } = setup(10)
  await renew()
  if (failure === 'storage') save.mockRejectedValue(new Error('full'))
  if (failure === 'conflict') save.mockResolvedValue({ revision: 15 })
  if (failure === 'mirror') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  store.editText('不可丢失')
  await store.send(path)
  expect(request).not.toHaveBeenCalled()
  expect(store.snapshot()).toMatchObject({ text: '不可丢失', pending: false, sendError: expect.any(Error) })
})

test('editing during a conflicting open keeps both versions separate and blocks delivery', async () => {
  const { store, renew, request, save } = setup(8, JSON.stringify(original))
  const loading = renew()
  store.editText('刚输入的内容')
  await loading
  await store.send(path)
  expect(store.snapshot()).toMatchObject({ text: '刚输入的内容', sendError: expect.any(Error), pending: false })
  expect(JSON.parse(localStorage.getItem(key)!).text).toBe('刚输入的内容')
  expect(save).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

test('a failed open retains the rollback copy and never submits from stale data', async () => {
  localStorage.setItem(key, JSON.stringify(original))
  const { store, open, renew, request } = setup()
  open.mockRejectedValueOnce(new Error('unavailable'))
  await renew()
  await store.send(path)
  expect(store.snapshot()).toMatchObject({ ...original, pending: false, sendError: expect.any(Error) })
  expect(request).not.toHaveBeenCalled()
})

test('a rejected native write can be retried with the original identity and target', async () => {
  const { store, request, save, renew } = setup(2)
  await renew()
  save.mockRejectedValueOnce(new Error('disk full'))
  store.editText('重试')
  await store.send(path, target)
  const first = JSON.parse(save.mock.calls[0][2]!)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(accepted)
  await store.send(path, { deviceId: 'other', allowHandoff: false })
  expect(JSON.parse(String(request.mock.calls[0][1]!.body))).toEqual(first)
  expect(request).toHaveBeenCalledOnce()
})

test('a late acceptance from a signed-out account cannot delete a new draft', async () => {
  const { store, request, renew, lifetime, save } = setup(2)
  const receipt = deferred<Message>()
  request.mockReturnValueOnce(receipt.promise)
  await renew()
  store.editText('发出')
  const sending = store.send(path)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  lifetime.abort()
  localStorage.setItem(key, 'new session')
  receipt.resolve(accepted)
  expect(await sending).toBeUndefined()
  expect(localStorage.getItem(key)).toBe('new session')
  expect(save).toHaveBeenCalledOnce()
})

test('late native saves from a revoked login cannot send or modify the new mirror', async () => {
  const { store, renew, save, request, lifetime } = setup(1)
  await renew()
  const writing = deferred<{ revision: number }>()
  save.mockReturnValueOnce(writing.promise)
  store.editText('上一代')
  const submitted = store.send(path)
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
  lifetime.abort()
  localStorage.setItem(key, 'new session')
  writing.resolve({ revision: 2 })
  await submitted
  expect(request).not.toHaveBeenCalled()
  expect(localStorage.getItem(key)).toBe('new session')
})
