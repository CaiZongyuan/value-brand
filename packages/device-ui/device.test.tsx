// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { DeviceJob, DeviceOutcome } from '../contracts/device'
import { setLocale } from '../ui/i18n'
import { DeviceApproval, DeviceDataSettings, type DeviceAdapters } from './index'
import { changeNote, readNotes, type Note } from './notes'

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

const job: DeviceJob = {
  deviceId: 'target', runId: 'run', roomId: 'room', lease: 'lease', allowHandoff: false,
  tools: [], prompt: '从我的另一台设备委派的私人问题',
}
const user = userEvent.setup()
const resolve = vi.fn<(outcome: DeviceOutcome) => void>()
let allowed = false
const agent = createAgent({ allow: step => !step.confirm || allowed })
const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
const button = (name: string) => screen.getByRole('button', { name })
const click = async (name: string) => user.click(await screen.findByRole('button', { name }))
const approval = (name: string, adapters: DeviceAdapters, args = {}, storageKey = 'account') => (
  <DeviceApproval storageKey={storageKey} platform={name.startsWith('folder_') ? 'desktop' : 'android'}
    job={job} call={{ name, id: 'call', args }} adapters={adapters} resolve={resolve} />
)

afterEach(() => {
  cleanup()
  allowed = false
  setLocale('zh-CN')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resolve.mockClear()
})

function noteStore() {
  const records = new Map<string, Note[]>()
  const open = vi.fn(() => {
    const transaction = {
      oncomplete() {},
      abort() {},
      objectStore: () => ({
        get(key: string) {
          const request = { result: structuredClone(records.get(key)), onsuccess() {} }
          queueMicrotask(() => {
            request.onsuccess()
            transaction.oncomplete()
          })
          return request
        },
        put: (notes: Note[], key: string) => records.set(key, structuredClone(notes)),
      }),
    }
    const request = { result: { transaction: () => transaction, close() {} }, onsuccess() {} }
    queueMicrotask(() => request.onsuccess())
    return request
  })
  vi.stubGlobal('indexedDB', { open })
  return open
}

test('private notes are account-local, editable and removable only after confirming the deletion', async () => {
  const open = noteStore()
  const settings = (storageKey: string) => <DeviceDataSettings platform="web" storageKey={storageKey} adapters={{}} />
  const panel = render(settings('one'))
  const entries = agent.snapshot().filter(item => !item.offPage)
  expect(entries.map(item => item.label)).toEqual(['本机私有备注'])
  expect((await press('本机私有备注')).ok).toBe(false)
  expect(open).not.toHaveBeenCalled()
  allowed = true
  expect((await press('本机私有备注')).ok).toBe(true)
  await click('新增备注')
  expect(button('保存').hasAttribute('disabled')).toBe(true)
  await user.type(screen.getByRole('textbox', { name: '新增备注' }), '不要公开的内容')
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/不要公开|保存/)
  await click('保存')
  await click('编辑备注 1')
  const field = screen.getByRole('textbox', { name: '编辑备注' })
  await user.clear(field)
  await user.type(field, '日常偏好')
  act(() => setLocale('en'))
  expect(screen.getByRole('textbox', { name: 'Edit note' })).toHaveProperty('value', '日常偏好')
  await click('Save')
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/日常偏好|Delete note/)
  expect((await readNotes('one'))[0].text).toBe('日常偏好')
  panel.rerender(settings('two'))
  expect(screen.queryByRole('dialog')).toBeNull()
  await click('Private notes on this device')
  await screen.findByRole('button', { name: 'New note' })
  expect(screen.queryByText('日常偏好')).toBeNull()
  panel.rerender(settings('one'))
  await click('Private notes on this device')
  await click('Delete note 1')
  await click('Cancel')
  await click('Delete note 1')
  await click('Delete note')
  expect(await readNotes('one')).toEqual([])
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

test('note search waits for permission, hides the prompt and sends only selected text', async () => {
  const open = noteStore()
  await changeNote('account', undefined, 'other')
  await changeNote('account', undefined, 'Trip secret')
  await changeNote('account', undefined, 'trip target')
  await changeNote('another', undefined, 'trip unrelated')
  open.mockClear()
  render(approval('device_notes', {}, { query: 'Trip' }))
  await screen.findByText(job.prompt)
  expect(open).not.toHaveBeenCalled()
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/私人问题|Trip|允许本次读取/)
  await click('允许本次读取')
  expect(screen.queryByText(/other|unrelated/)).toBeNull()
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  expect(screen.queryByText('确认发送')).toBeNull()
  await user.click(screen.getByRole('checkbox', { name: 'trip target' }))
  expect(resolve).not.toHaveBeenCalled()
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/trip|secret|确认发送/i)
  expect(JSON.stringify(await agent.query({ text: 'trip' }))).not.toMatch(/target|secret/)
  allowed = true
  expect((await press('确认发送')).ok).toBe(false)
  await click('确认发送')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: 'trip target' })
})

test('a stale note cannot be overwritten or sent after deletion in another view', async () => {
  noteStore()
  const [note] = await changeNote('account', undefined, '即将删除')
  render(approval('device_notes', {}))
  await click('允许本次读取')
  await user.click(screen.getByRole('checkbox', { name: note.text }))
  await changeNote('account', note)
  await expect(changeNote('account', note, 'stale')).rejects.toThrow()
  await click('确认发送')
  await screen.findByRole('alert')
  expect(screen.queryByText('即将删除')).toBeNull()
  expect(resolve).not.toHaveBeenCalled()
  await click('拒绝')
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
})

test('health values start unchecked, retain zero, relocalize and require a human to send', async () => {
  const readToday = vi.fn(async () => ({ steps: 0, distanceMeters: 3456, sleepMinutes: 437, other: 'sensitive' }))
  render(approval('health_today', { readToday }))
  await screen.findByText(job.prompt)
  allowed = true
  expect((await press('允许本次读取')).ok).toBe(false)
  expect(readToday).not.toHaveBeenCalled()
  await click('允许本次读取')
  expect(readToday).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('确认发送')).toBeNull()
  for (const name of ['步数', '距离', '睡眠']) {
    const box = screen.getByRole('checkbox', { name })
    expect(box.getAttribute('aria-checked')).toBe('false')
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).toBe('true')
  }
  await user.keyboard(' ')
  act(() => setLocale('en'))
  expect(screen.getByText(/Steps 0 Distance/).textContent).toBe('Steps 0\nDistance 3,456 m')
  expect(screen.getByText(/Server and model/)).toBeTruthy()
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/3,456|437|私人问题|Confirm and send/)
  expect((await press('Confirm and send')).ok).toBe(false)
  expect(resolve).not.toHaveBeenCalled()
  await click('Confirm and send')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: 'Steps 0\nDistance 3,456 m' })
})

test('busy times reveal only start and end, and invalid dates never reach the adapter', async () => {
  const readBusy = vi.fn(async () => [{ start: '09:15', end: '10:45', title: 'private', location: 'home' }])
  const view = render(approval('calendar_busy', { readBusy }, { date: '2027-02-29' }))
  await screen.findByRole('alert')
  expect(screen.queryByText('允许本次读取')).toBeNull()
  view.rerender(approval('calendar_busy', { readBusy }, { date: '2028-02-29' }))
  await screen.findByText(/2028-02-29/)
  expect(readBusy).not.toHaveBeenCalled()
  await click('允许本次读取')
  expect(readBusy).toHaveBeenCalledExactlyOnceWith('2028-02-29')
  await screen.findByText('09:15 – 10:45')
  expect(document.body.textContent).not.toMatch(/private|home/)
  expect(resolve).not.toHaveBeenCalled()
  await click('确认发送')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: '09:15 – 10:45' })
})

function desktop() {
  return {
    chooseFolder: vi.fn(async (): Promise<string | null> => '私人资料目录'),
    forgetFolder: vi.fn(async () => {}),
    listFolder: vi.fn(async () => ['sub/公开.txt', 'private.md', 'C:/outside.md', '../escape.txt', 'sub/公开.txt']),
    readFile: vi.fn(async () => '正文 <script>unsafe</script>'),
  }
}

test('the chosen folder is shared with the approval for this account only and each file needs a new preview', async () => {
  const adapters = desktop()
  const settings = (key: string) => <DeviceDataSettings platform="desktop" storageKey={key} adapters={adapters} />
  const view = render(settings('laptop'))
  adapters.chooseFolder.mockResolvedValueOnce(null)
  await click('选择目录')
  expect(screen.queryByText('解除授权')).toBeNull()
  await click('选择目录')
  await screen.findByText('私人资料目录')
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/私人资料目录|解除授权/)
  view.rerender(settings('different account'))
  expect(screen.queryByText('私人资料目录')).toBeNull()
  view.rerender(approval('folder_list', adapters, {}, 'laptop'))
  await screen.findByText('私人资料目录')
  expect(adapters.listFolder).not.toHaveBeenCalled()
  await click('允许本次读取')
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  await user.click(screen.getByRole('checkbox', { name: 'sub/公开.txt' }))
  expect(resolve).not.toHaveBeenCalled()
  await click('确认发送')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: 'sub/公开.txt' })
  resolve.mockClear()
  view.rerender(approval('folder_read', adapters, { path: 'sub/公开.txt' }, 'laptop'))
  await screen.findByText(/sub\/公开.txt/)
  expect(adapters.readFile).not.toHaveBeenCalled()
  await click('允许本次读取')
  expect(adapters.readFile).toHaveBeenCalledExactlyOnceWith('sub/公开.txt')
  await screen.findByText('正文 <script>unsafe</script>')
  expect(JSON.stringify(agent.snapshot())).not.toMatch(/私人资料目录|公开.txt|正文|unsafe/)
  expect(resolve).not.toHaveBeenCalled()
  await click('解除授权')
  expect(adapters.forgetFolder).toHaveBeenCalledTimes(1)
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
  expect(JSON.stringify(resolve.mock.calls)).not.toMatch(/正文|公开|私人资料目录/)
  expect(screen.queryByRole('dialog')).toBeNull()
  view.rerender(settings('laptop'))
  expect(screen.queryByText('私人资料目录')).toBeNull()
})

test('a generated file stays on the device until the person approves the preview', async () => {
  render(approval('create_document', {}, { name: '旅行.md', content: '京都行程' }))
  await click('在本机预览')
  expect(await screen.findByText('京都行程')).toBeTruthy()
  expect(resolve).not.toHaveBeenCalled()
  expect((await press('保存为对话附件')).ok).toBe(false)
  await click('保存为对话附件')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: '京都行程' })
})

test('folder paths, platform, completed calls and unsupported arguments are checked before reading', async () => {
  const adapters = desktop()
  const view = render(approval('folder_read', adapters, {}))
  for (const path of ['/absolute', 'X:/data', '../x', 'a/../x', 'a\\..\\x', '.env', 'x\nname', 'dir//x', 'file:ads']) {
    view.rerender(approval('folder_read', adapters, { path }, 'invalid'))
    await screen.findByRole('alert')
    expect(screen.queryByText('允许本次读取')).toBeNull()
    expect(screen.queryByText('选择目录')).toBeNull()
  }
  for (const call of [
    { name: 'folder_list', args: {} },
    { name: 'device_notes', args: {}, completed: true },
    { name: 'device_notes', args: { query: 'q', path: 'other' } },
    { name: 'unknown', args: {} },
  ]) {
    view.rerender(<DeviceApproval job={job} storageKey="invalid" platform="web" resolve={resolve}
      adapters={adapters} call={{ id: 'id', ...call }} />)
    await screen.findByRole('alert')
    expect(screen.queryByText('允许本次读取')).toBeNull()
  }
  await click('关闭')
  expect(adapters.readFile).not.toHaveBeenCalled()
  expect(adapters.listFolder).not.toHaveBeenCalled()
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
})

test('the 12 KiB limit counts UTF-8 bytes and a new path invalidates the previous preview', async () => {
  const adapters = desktop()
  const limit = '读'.repeat(4096)
  adapters.readFile.mockResolvedValueOnce(limit + '!').mockResolvedValueOnce(limit)
  const view = render(approval('folder_read', adapters, { path: 'large.md' }, 'limits'))
  await click('选择目录')
  await click('允许本次读取')
  expect((await screen.findByRole('alert')).textContent).toMatch(/12 KiB/)
  expect(button('确认发送').hasAttribute('disabled')).toBe(true)
  await click('确认发送')
  expect(resolve).not.toHaveBeenCalled()
  view.rerender(approval('folder_read', adapters, { path: 'at-limit.md' }, 'limits'))
  expect(screen.queryByText('确认发送')).toBeNull()
  await click('允许本次读取')
  await click('确认发送')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: limit })
})

test('denial and Escape settle once without sharing anything even when a native read fails', async () => {
  const readToday = vi.fn(async () => { throw new Error('Private error data') })
  const view = render(approval('health_today', { readToday }))
  await click('拒绝')
  expect(readToday).not.toHaveBeenCalled()
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
  resolve.mockClear()
  view.rerender(approval('health_today', { readToday }, {}, 'other-account'))
  await click('允许本次读取')
  await screen.findByRole('alert')
  expect(document.body.textContent).not.toMatch(/Private error data/)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true })))
  expect(JSON.stringify(resolve.mock.calls)).not.toMatch(/Private error data/)
})

test('backgrounding cancels a pending read even after returning to the foreground', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let finish!: (data: { steps: number }) => void
  const readToday = () => new Promise<{ steps: number }>(done => { finish = done })
  render(approval('health_today', { readToday }))
  await click('允许本次读取')
  act(() => {
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pagehide'))
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await act(async () => finish({ steps: 777 }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toMatch(/777/)
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
})

test('a replaced account cannot receive late data and a paused device discards the visible preview', async () => {
  let finish!: (data: { steps: number }) => void
  const readToday = () => new Promise<{ steps: number }>(done => { finish = done })
  const view = render(approval('health_today', { readToday }))
  await click('允许本次读取')
  view.rerender(approval('health_today', { readToday: async () => ({ steps: 42, sleepMinutes: NaN, distanceMeters: -1 }) }, {}, 'new'))
  await act(async () => finish({ steps: 777 }))
  expect(document.body.textContent).not.toMatch(/777/)
  await click('允许本次读取')
  await user.click(screen.getByRole('checkbox'))
  await screen.findByText('确认发送')
  expect(resolve).not.toHaveBeenCalled()
  act(() => document.dispatchEvent(new Event('pause')))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
})

test('unavailable storage fails privately and Escape returns focus to the settings entry', async () => {
  vi.stubGlobal('indexedDB', { open() { throw new Error('private path') } })
  render(<DeviceDataSettings storageKey="blocked" platform="web" adapters={{}} />)
  const entry = button('本机私有备注')
  entry.focus()
  await user.keyboard('{Enter}')
  expect((await screen.findByRole('alert')).textContent).not.toContain('private path')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(entry))
})

test('revoking the folder during a delayed read suppresses the result and an old picker is discarded', async () => {
  const adapters = desktop()
  let finish!: (value: string) => void
  adapters.readFile.mockImplementationOnce(() => new Promise(done => { finish = done }))
  const view = render(approval('folder_read', adapters, { path: 'delayed.md' }, 'revoking'))
  await click('选择目录')
  await click('允许本次读取')
  await click('解除授权')
  await act(async () => finish('private file'))
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
  expect(document.body.textContent).not.toContain('private file')
  adapters.chooseFolder.mockImplementationOnce(() => new Promise(done => { finish = done }))
  view.rerender(approval('folder_list', adapters, {}, 'picker'))
  await click('选择目录')
  await click('拒绝')
  await act(async () => finish('unwanted folder'))
  expect(adapters.forgetFolder).toHaveBeenCalledTimes(2)
  expect(adapters.listFolder).not.toHaveBeenCalled()
  expect(resolve).toHaveBeenCalledTimes(2)
})

test('calendar data with embedded event text is rejected and an empty day can be confirmed separately', async () => {
  const readBusy = vi.fn(async () => [{ start: '09:00 private event', end: '11:00' }])
  render(approval('calendar_busy', { readBusy }))
  await click('允许本次读取')
  await screen.findByRole('alert')
  expect(document.body.textContent).not.toContain('private event')
  readBusy.mockResolvedValueOnce([])
  await click('允许本次读取')
  await screen.findByText('没有忙碌时段。')
  expect(resolve).not.toHaveBeenCalled()
  await click('确认发送')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: '没有忙碌时段。' })
})

test('native ISO intervals preview and return the identical localized times without event metadata', async () => {
  const start = new Date(2027, 2, 2, 8, 30)
  const end = new Date(2027, 2, 2, 9, 45)
  const readBusy = async () => [{ start: start.toISOString(), end: end.toISOString(), title: 'private event' }]
  render(approval('calendar_busy', { readBusy }))
  await click('允许本次读取')
  act(() => setLocale('en'))
  const format = new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'medium' })
  const expected = format.format(start) + ' – ' + format.format(end)
  expect(document.body.textContent).toContain(expected)
  expect(document.body.textContent).not.toContain('private event')
  await click('Confirm and send')
  expect(resolve).toHaveBeenCalledExactlyOnceWith({ text: expected })
})

test('a lost adapter or interrupted session cancels once and clears the preview', async () => {
  const view = render(approval('health_today', { readToday: async () => ({ steps: 703 }) }))
  await click('允许本次读取')
  await screen.findByText('步数 703')
  view.rerender(approval('health_today', {}))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
  resolve.mockClear()
  const readToday = vi.fn().mockRejectedValue({ code: 'SESSION_CHANGED', message: 'sensitive' })
  view.rerender(approval('health_today', { readToday }, {}, 'another'))
  await click('允许本次读取')
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: true }))
  expect(JSON.stringify(resolve.mock.calls)).not.toContain('sensitive')
})
