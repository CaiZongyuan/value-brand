// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from '../contracts/index.ts'
import type { SpaceItemCommand } from '../contracts/spaces.ts'
import { setLocale } from '../ui/i18n.ts'
import { CreateSpace, Spaces, type SpaceProps } from './Spaces.tsx'
import type { Detail } from './space-shared.tsx'
import type { LocalList } from './store.ts'
import type { Widget } from './widgets/types.ts'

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
document.head.append(Object.assign(document.createElement('style'), { textContent: '[popover] { display: block !important }' }))

let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
const path = '/api/light-apps/spaces'
const space = path + '/home'
const uuid = expect.stringMatching(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
const list: LocalList = {
  id: 'local', title: '京都行李', saved: true, draft: '私人草稿', revision: 2, updatedAt: 15,
  items: [{ id: 'old', text: '护照', checked: true }, { id: 'hidden', text: '钥匙', checked: false }],
}
const widget: Widget = {
  id: 'device', updatedAt: 25, revision: 4, state: { count: 7 },
  versions: [
    { title: '旧版', html: '<b>old</b>', version: 1, createdAt: 10, request: 'private' },
    { title: 'Counter', html: '<script>update()</script>', version: 2, createdAt: 12, request: 'sensitive' },
  ],
}
const detail: Detail = {
  id: 'home', kind: 'list', version: 1, role: 'owner', title: '全家出行', updatedAt: 1, state: { items: list.items },
  members: [{ id: 'me', name: '小满', role: 'owner' }, { id: 'other', name: '小夏', role: 'editor' }],
}
const family = { ...detail, itemGrant: detail.id, state: { items: list.items } }
const itemsPath = space + '/items'

afterEach(() => {
  cleanup()
  approved = false
  setLocale('zh-CN')
})

function setup(answer: (route: string, method: string, body?: unknown) => unknown) {
  const request = vi.fn(answer)
  const api: Api = async <T,>(route: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    return await request(route, init?.method ?? 'GET', body) as T
  }
  const props: SpaceProps = { api, userId: 'me', revision: 0, renderWidget: vi.fn(), onClose: vi.fn() }
  const create = { api, server: 'https://family.test', onCreated: vi.fn(), onClose: vi.fn() }
  return { request, props, create }
}

function button(name: string | RegExp) {
  return screen.getByRole('button', { name })
}

function names(...labels: string[]) {
  const controls = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'closed' && entry.component !== 'more')
  for (const entry of controls) expect(entry.label, entry.component).toBeTruthy()
  expect(controls.map(entry => entry.label)).toEqual(expect.arrayContaining(labels))
}

function systemBack() {
  act(() => { window.dispatchEvent(new Event('value-brand-back', { cancelable: true })) })
}

function fail(status: number): never {
  throw Object.assign(new Error('Request failed'), { status })
}

test('预览只复制所选清单项，替换来源 ID，批准上传后断线重试使用相同请求', async () => {
  const user = userEvent.setup()
  const { request, create } = setup(() => detail)
  request.mockImplementationOnce(() => fail(0))
  render(<CreateSpace {...create} source={list} />)
  await screen.findByRole('dialog')
  expect(screen.getByText(create.server)).toBeTruthy()
  expect(screen.getByText(/只有你能访问/)).toBeTruthy()
  expect(screen.getByText(/本机清单与空间副本各自保存/)).toBeTruthy()
  expect(screen.queryByText(list.draft)).toBeNull()
  names('创建数据空间', '复制第 1 · 护照', '复制第 2 · 钥匙', '取消全选', '确认创建')
  await user.click(button('取消全选'))
  expect(screen.getByText('已选 0 项')).toBeTruthy()
  await user.click(button('全选'))
  for (const box of screen.getAllByRole('checkbox')) {
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).toBe('false')
  }
  const choose = await agent.act({ steps: [{ ref: '复制第 1', action: 'setChecked', args: [true] }] })
  expect(choose.ok, choose.error?.message).toBe(true)
  const upload = { steps: [{ ref: '确认创建', action: 'press' }] }
  expect((await agent.act(upload)).ok).toBe(false)
  expect(request).not.toHaveBeenCalled()
  approved = true
  expect((await agent.act(upload)).ok).toBe(true)
  await screen.findByRole('alert')
  expect(request).toHaveBeenCalledExactlyOnceWith(path, 'POST', {
    requestId: uuid, kind: 'list', title: list.title, state: { items: [{ id: uuid, text: '护照', checked: true }] },
  })
  await user.click(button('确认创建'))
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  expect(create.onCreated).toHaveBeenCalledExactlyOnceWith('home')
  expect(list.items.map(item => item.id)).toEqual(['old', 'hidden'])
  expect(list.draft).toBe('私人草稿')
})

test('发布版源码按文本核对，默认空状态，选择后只上传当前数据，取消时不发请求', async () => {
  setLocale('en')
  const user = userEvent.setup()
  const { request, create } = setup(() => detail)
  const source = {
    ...widget, grants: ['calendar'], credentials: { token: 'private' }, draft: 'unpublished',
    state: { count: 7, grants: ['calendar'], profile: { api_key: 'private', privateDraft: 'draft', unit: 'day' } },
  }
  const preview = <CreateSpace {...create} source={source} />
  const first = render(preview)
  await screen.findByRole('dialog')
  names('Create a space', 'View published source', 'Include current data', 'Create space')
  await user.click(button('View published source'))
  expect((await screen.findByText(widget.versions[1].html)).tagName).toBe('PRE')
  expect(document.querySelector('script')).toBeNull()
  expect(screen.getByText(/"count": 7/)).toBeTruthy()
  expect(screen.queryByText(/"private"/)).toBeNull()
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  await user.click(button('Cancel'))
  expect(create.onClose).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
  first.unmount()
  const second = render(preview)
  await user.click(await screen.findByRole('button', { name: 'Create space' }))
  const body = { requestId: uuid, kind: 'widget', title: 'Counter', html: widget.versions[1].html, state: {} }
  expect(request).toHaveBeenCalledExactlyOnceWith(path, 'POST', body)
  second.unmount()
  render(preview)
  const box = await screen.findByRole('checkbox')
  box.focus()
  await user.keyboard(' ')
  expect(box.getAttribute('aria-checked')).toBe('true')
  await user.click(button('Create space'))
  expect(request).toHaveBeenLastCalledWith(path, 'POST', { ...body, state: { count: 7, profile: { unit: 'day' } } })
})

test('空间按所有者与成员分组，按通知刷新，拒绝和接受邀请，成员只读与确认退出', async () => {
  const user = userEvent.setup()
  const shared = { ...detail, id: 'other', title: '行程', role: 'viewer' }
  let inbox = [
    { id: 'a', title: '笔记', role: 'editor', ownerName: '王', spaceId: 'notes' },
    { id: 'b', title: '行程', role: 'viewer', ownerName: '李', spaceId: 'other' },
  ]
  const { props, request } = setup((url, method) => {
    if (url === path) return [detail, shared]
    if (url === path + '/invites') return inbox
    if (url === path + '/other') return shared
    if (method === 'POST') {
      inbox = inbox.filter(item => !url.includes('/' + item.id + '/'))
      return { ok: true }
    }
    return null
  })
  const view = render(<Spaces {...props} />)
  await screen.findByText('我创建的')
  expect(screen.getByText('我加入的')).toBeTruthy()
  names('返回应用', '刷新空间和邀请', '拒绝「笔记」的邀请 · 王', '接受「行程」的邀请 · 李')
  view.rerender(<Spaces {...props} />)
  expect(request).toHaveBeenCalledTimes(2)
  view.rerender(<Spaces {...props} revision={1} />)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  await user.click(button(/拒绝「笔记」/))
  expect(request).toHaveBeenCalledWith(path + '/invites/a/decline', 'POST', {})
  await waitFor(() => expect(screen.queryByText(/王 邀请/)).toBeNull())
  await user.click(button(/接受「行程」/))
  expect(request).toHaveBeenCalledWith(path + '/invites/b/accept', 'POST', {})
  const box = await screen.findByRole('checkbox', { name: /护照/ })
  box.focus()
  await user.keyboard(' ')
  expect(box.getAttribute('aria-checked')).toBe('true')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /删除空间/ })).toBeNull()
  await user.click(button(/成员/))
  await screen.findByText('空间成员')
  expect(screen.queryByText('邀请成员')).toBeNull()
  expect(request.mock.calls.some(([url, method]) => method === 'PUT' || url.endsWith('/contacts'))).toBe(false)
  systemBack()
  await waitFor(() => expect(screen.queryByText('空间成员')).toBeNull())
  await user.click(button(/退出空间/))
  await user.click(await screen.findByRole('button', { name: '确认退出空间' }))
  expect(request).toHaveBeenCalledWith(path + '/other/members/me', 'DELETE', undefined)
  await screen.findByText('我创建的')
  systemBack()
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('所有者按同名联系人 ID 和所选角色邀请，撤销邀请、移除成员、取消与确认删除', async () => {
  const user = userEvent.setup()
  const contacts = [{ id: 'one', name: '安' }, { id: 'two', name: '安' }]
  let members = detail.members
  let pending: unknown[] = []
  const { request, props } = setup((url, method) => {
    if (url === path + '/contacts') return [...contacts, ...members]
    if (url === space + '/invites' && method === 'GET') return pending
    if (method === 'POST') pending = [{ id: 'pending', name: '安', role: 'editor', recipientId: 'two' }]
    if (method === 'DELETE' && url.endsWith('/pending')) pending = []
    if (method === 'DELETE' && url.endsWith('/other')) members = members.slice(0, 1)
    if (url === path + '/invites' || url === path) return []
    return { ...detail, members }
  })
  render(<Spaces {...props} initialId="home" />)
  const trigger = await screen.findByRole('button', { name: /成员/ })
  trigger.focus()
  await user.keyboard('{Enter}')
  const person = await screen.findByRole('radio', { name: /安 · one/ })
  names('选择联系人', '邀请权限', '发送邀请', '移除成员「小夏」', '删除空间「全家出行」')
  expect(screen.queryByRole('radio', { name: '小夏' })).toBeNull()
  expect(button('发送邀请').hasAttribute('disabled')).toBe(true)
  person.focus()
  await user.keyboard(' {ArrowDown}')
  expect(screen.getByRole('radio', { name: /安 · two/ }).getAttribute('aria-checked')).toBe('true')
  screen.getByRole('radio', { name: '只读' }).focus()
  await user.keyboard('{ArrowRight}{ArrowLeft}{ArrowRight}')
  expect(screen.getByRole('radio', { name: '可编辑' }).getAttribute('aria-checked')).toBe('true')
  const send = { steps: [{ ref: '发送邀请', action: 'press' }] }
  expect((await agent.act(send)).ok).toBe(false)
  expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false)
  approved = true
  const result = await agent.act(send)
  expect(result.ok, result.error?.message).toBe(true)
  expect(request).toHaveBeenCalledWith(space + '/invites', 'POST', { recipientId: 'two', requestId: uuid, role: 'editor' })
  await user.click(await screen.findByRole('button', { name: /撤销对「安 · two」/ }))
  expect(request).toHaveBeenCalledWith(space + '/invites/pending', 'DELETE', undefined)
  await waitFor(() => expect(screen.queryByText('等待接受')).toBeNull())
  await user.click(button('移除成员「小夏」'))
  await user.click(await screen.findByRole('button', { name: '确认移除' }))
  expect(request).toHaveBeenCalledWith(space + '/members/other', 'DELETE', undefined)
  await waitFor(() => expect(screen.queryByRole('button', { name: '移除成员「小夏」' })).toBeNull())
  expect(screen.getByRole('radio', { name: '小夏' })).toBeTruthy()
  const remove = button(/删除空间/)
  await user.click(remove)
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: '取消' }))
  await waitFor(() => expect(document.activeElement).toBe(remove))
  await user.click(remove)
  systemBack()
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  await user.click(remove)
  approved = false
  const confirm = { steps: [{ ref: '确认删除空间', action: 'press' }] }
  expect((await agent.act(confirm)).ok).toBe(false)
  expect(request).not.toHaveBeenCalledWith(space, 'DELETE', undefined)
  approved = true
  expect((await agent.act(confirm)).ok).toBe(true)
  expect(request).toHaveBeenCalledWith(space, 'DELETE', undefined)
  await screen.findByText('还没有数据空间')
})

test('打开我加入的空间，编辑者键盘勾选、中文输入、增删与按原编号重试，返回焦点恢复', async () => {
  const user = userEvent.setup()
  let current = { ...detail, role: 'editor', state: { items: list.items } }
  let offline = true
  const { props, request } = setup((url, method, body) => {
    if (url === path) return [current]
    if (url === path + '/invites') return []
    if (method === 'PUT') {
      if (offline) return fail(0)
      const next = body as { state: typeof current.state }
      current = { ...current, version: current.version + 1, state: next.state }
    }
    return current
  })
  render(<Spaces {...props} />)
  const open = await screen.findByRole('button', { name: /打开「全家出行」/ })
  open.focus()
  await user.keyboard('{Enter}')
  const input = await screen.findByRole('textbox')
  names('勾选「护照」', '移除「钥匙」', '添加一项', '添加到清单', '返回空间列表')
  expect(button('添加到清单').hasAttribute('disabled')).toBe(true)
  expect(screen.queryByRole('button', { name: /删除空间/ })).toBeNull()
  fireEvent.compositionStart(input)
  fireEvent.input(input, { target: { value: '机票' } })
  fireEvent.submit(input.closest('form')!)
  expect(request.mock.calls.some(([, method]) => method === 'PUT')).toBe(false)
  fireEvent.compositionEnd(input)
  input.focus()
  await user.keyboard('{Enter}')
  await screen.findByText('添加「机票」')
  systemBack()
  expect(screen.getByText('我的更改')).toBeTruthy()
  offline = false
  await user.click(button('重试保存'))
  const puts = request.mock.calls.filter(([, method]) => method === 'PUT')
  expect(puts).toHaveLength(2)
  expect(puts[1]).toEqual(puts[0])
  expect(puts[0]).toEqual([space, 'PUT', { requestId: uuid, version: 1,
    state: { items: [...list.items, { id: uuid, text: '机票', checked: false }] } }])
  for (const box of screen.getAllByRole('checkbox')) {
    const before = box.getAttribute('aria-checked')
    box.focus()
    await user.keyboard(' ')
    expect(box.getAttribute('aria-checked')).not.toBe(before)
  }
  expect(current.state.items.map(item => item.checked)).toEqual([false, true, true])
  await user.click(button('移除「机票」'))
  expect(current.version).toBe(6)
  expect(current.state.items.map(item => item.text)).toEqual(['护照', '钥匙'])
  const edit = await agent.act({ steps: [{ ref: '添加一项', action: 'setValue', args: ['未提交'] }] })
  expect(edit.ok, edit.error?.message).toBe(true)
  expect(JSON.stringify(request.mock.calls)).not.toContain('未提交')
  await user.click(button('返回空间列表'))
  await waitFor(() => expect(document.activeElement).toBe(button(/打开「全家出行」/)))
})

test('409 保留本次勾选，核对后仅修改目标项，另一端的新增和更改一起保留', async () => {
  const user = userEvent.setup()
  const newer = [list.items[0], { ...list.items[1], checked: true }, { id: 'new', text: '相机', checked: false }]
  let conflict = false
  const { request, props } = setup((url, method) => {
    if (url !== space) throw new Error(url)
    if (method === 'PUT') {
      if (!conflict) {
        conflict = true
        return fail(409)
      }
      return { ...detail, version: 3, state: { items: [{ ...newer[0], checked: false }, ...newer.slice(1)] } }
    }
    return conflict ? { ...detail, version: 2, state: { items: newer } } : detail
  })
  render(<Spaces {...props} initialId="home" />)
  await user.click(await screen.findByRole('checkbox', { name: /护照/ }))
  await screen.findByText('取消勾选「护照」')
  expect(screen.getByText('相机')).toBeTruthy()
  expect(screen.getByRole('checkbox', { name: /钥匙/ }).getAttribute('aria-checked')).toBe('true')
  expect(request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(1)
  await user.click(button('应用我的更改'))
  expect(request).toHaveBeenLastCalledWith(space, 'PUT', {
    version: 2, requestId: uuid, state: { items: [{ ...newer[0], checked: false }, ...newer.slice(1)] },
  })
  const writes = request.mock.calls.filter(([, method]) => method === 'PUT')
  expect(writes[0][2]).not.toMatchObject({ requestId: (writes[1][2] as { requestId: string }).requestId })
  expect(screen.queryByText('我的更改')).toBeNull()
  expect(screen.getByRole('checkbox', { name: /护照/ }).getAttribute('aria-checked')).toBe('false')
})

test('Widget 由宿主渲染，冲突对照双方状态，切为只读或撤权后旧提交失效', async () => {
  const user = userEvent.setup()
  let current: Detail = { ...detail, kind: 'widget', state: { count: 5 }, html: '<title>Steps</title>' }
  let revoked = false
  const { request, props } = setup((url, method) => {
    if (url !== space || revoked) return fail(403)
    if (method === 'PUT') {
      current = { ...current, state: { count: 8 }, version: 2 }
      return fail(409)
    }
    return current
  })
  const host = vi.fn<SpaceProps['renderWidget']>(input => <output>{input.readOnly ? 'readonly' : 'editable'}</output>)
  const page = (revision: number) => <Spaces {...props} initialId="home" renderWidget={host} revision={revision} />
  const view = render(page(0))
  await screen.findByText('editable')
  const editor = host.mock.calls.at(-1)![0]
  expect(editor).toMatchObject({ id: 'home', html: current.html, state: { count: 5 }, readOnly: false, title: '全家出行' })
  await act(async () => { await expect(editor.commit({ count: 6 })).rejects.toThrow() })
  expect(request).toHaveBeenCalledWith(space, 'PUT', { requestId: uuid, version: 1, state: { count: 6 } })
  expect(screen.getByText(/"count": 6/)).toBeTruthy()
  expect(screen.getByText(/"count": 8/)).toBeTruthy()
  await user.click(button('放弃我的更改'))
  expect(host.mock.calls.at(-1)![0]).toMatchObject({ state: { count: 8 }, readOnly: false })
  current = { ...current, role: 'viewer' }
  view.rerender(page(1))
  await screen.findByText('readonly')
  await expect(editor.commit({ count: 10 })).rejects.toThrow()
  await expect(host.mock.calls.at(-1)![0].commit({ count: 11 })).rejects.toThrow()
  revoked = true
  view.rerender(page(2))
  await screen.findByText(/失去访问权限/)
  expect(screen.queryByText('readonly')).toBeNull()
  expect(screen.queryByText('全家出行')).toBeNull()
  expect(request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(1)
})

test('撤权清除本地草稿和内容，迟到的写入与旧账号读取不能恢复空间', async () => {
  const user = userEvent.setup()
  let resolve!: (detail: Detail) => void
  const delayed = new Promise<Detail>(done => { resolve = done })
  let status = 200
  const { props } = setup((url, method) => {
    if (method === 'PUT' || status === 202) return delayed
    if (status === 404) return fail(404)
    return detail
  })
  const page = (revision: number, userId = 'me') => <Spaces {...props} userId={userId} initialId="home" revision={revision} />
  const view = render(page(0))
  await user.type(await screen.findByRole('textbox'), '未提交')
  await user.click(screen.getByRole('checkbox', { name: /护照/ }))
  status = 404
  view.rerender(page(1))
  await screen.findByText(/失去访问权限/)
  expect(screen.queryByDisplayValue('未提交')).toBeNull()
  expect(screen.queryByText('护照')).toBeNull()
  status = 202
  view.rerender(page(2))
  status = 404
  view.rerender(page(2, 'new-user'))
  await act(async () => resolve({ ...detail, version: 2 }))
  expect(screen.queryByText('全家出行')).toBeNull()
  expect(screen.queryByText('护照')).toBeNull()
  expect(screen.getByText(/失去访问权限/)).toBeTruthy()
})

test('新条目已写入但回执丢失时，按通知确认成功，保留下一项草稿且不重复写入', async () => {
  const user = userEvent.setup()
  let current = detail
  const { props, request } = setup((url, method, body) => {
    if (url !== space) return fail(404)
    if (method === 'PUT') {
      current = { ...detail, version: 2, state: (body as Pick<Detail, 'state'>).state }
      return fail(0)
    }
    return current
  })
  const view = render(<Spaces {...props} initialId="home" />)
  const input = await screen.findByRole('textbox')
  await user.type(input, '雨伞{Enter}')
  await screen.findByText('添加「雨伞」')
  await user.type(input, '待定')
  act(() => setLocale('en'))
  view.rerender(<Spaces {...props} initialId="home" revision={1} />)
  await screen.findByText('The latest checklist already includes this change.')
  await user.click(button('Continue editing'))
  expect(screen.getByDisplayValue('待定')).toBe(input)
  expect(screen.getAllByText('雨伞')).toHaveLength(1)
  expect(request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(1)
  await user.click(button(/Members/))
  await screen.findByText('Space members')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByText('Space members')).toBeNull())
  expect(document.activeElement).toBe(button(/Members/))
})

test('切换同名账号所在的实例时卸载旧控件，忽略迟到的创建和读取结果', async () => {
  let finish!: (value: Detail) => void
  const delayed = new Promise<Detail>(resolve => { finish = resolve })
  const first = setup((url, method) => method === 'POST' || url === space ? delayed : [])
  const second = setup(() => ({ ...detail, title: '新实例', state: { items: [] } }))
  const view = render(<Spaces {...first.props} initialId="home" />)
  view.rerender(<Spaces {...second.props} initialId="home" />)
  await screen.findByText('新实例')
  const preview = render(<CreateSpace {...first.create} source={list} />)
  fireEvent.click(await screen.findByRole('button', { name: '确认创建' }))
  expect(first.request).toHaveBeenCalledWith(path, 'POST', expect.objectContaining({ kind: 'list' }))
  preview.rerender(<CreateSpace {...second.create} server="https://new.test" source={widget} />)
  await act(async () => finish(detail))
  expect(first.create.onCreated).not.toHaveBeenCalled()
  expect(second.create.onCreated).not.toHaveBeenCalled()
  expect(screen.queryByText('全家出行')).toBeNull()
  expect(screen.queryByText('护照')).toBeNull()
  expect(screen.getByText('https://new.test')).toBeTruthy()
  expect(screen.getByRole('checkbox', { name: '发送当前数据' }).getAttribute('aria-checked')).toBe('false')
})

test('条目改名支持键盘取消、输入法、代理确认和改名期间来自另一端的勾选', async () => {
  const user = userEvent.setup()
  let current = family
  const { props, request } = setup((url, method) => {
    if (method === 'POST') current = { ...current, version: 3,
      state: { items: [{ ...current.state.items[0], text: '新护照' }, list.items[1]] } }
    return current
  })
  const page = (revision: number) => <Spaces {...props} initialId="home" revision={revision} />
  const view = render(page(0))
  const trigger = await screen.findByRole('button', { name: '改名「护照」' })
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '条目名称' }))
  await user.keyboard('临时名称{Escape}')
  expect(document.activeElement).toBe(button('改名「护照」'))
  await user.keyboard(' ')
  systemBack()
  expect(document.activeElement).toBe(button('改名「护照」'))
  const rename = await agent.act({ steps: [{ ref: '改名「护照」', action: 'press' }] })
  expect(rename.ok, rename.error?.message).toBe(true)
  names('条目名称', '取消改名', '确认改名', '刷新空间')
  const input = screen.getByRole('textbox', { name: '条目名称' })
  await user.clear(input)
  expect(button('确认改名').hasAttribute('disabled')).toBe(true)
  fireEvent.compositionStart(input)
  fireEvent.input(input, { target: { value: '新' } })
  fireEvent.submit(input.closest('form')!)
  fireEvent.compositionEnd(input)
  expect(request).toHaveBeenCalledTimes(1)
  const type = await agent.act({ steps: [{ ref: '条目名称', action: 'setValue', args: [' 新护照 '] }] })
  expect(type.ok, type.error?.message).toBe(true)
  current = { ...family, version: 2, state: { items: [{ ...list.items[0], checked: false }, list.items[1]] } }
  view.rerender(page(1))
  await screen.findByText('已完成 0/2')
  expect(screen.getByRole('textbox', { name: '条目名称' })).toBe(input)
  expect(input).toHaveProperty('value', ' 新护照 ')
  const press = { steps: [{ ref: '确认改名', action: 'press' }] }
  expect((await agent.act(press)).ok).toBe(false)
  expect(request).toHaveBeenCalledTimes(2)
  approved = true
  const save = await agent.act(press)
  expect(save.ok, save.error?.message).toBe(true)
  const renamed = await screen.findByRole('checkbox', { name: '勾选「新护照」' })
  expect(renamed.getAttribute('aria-checked')).toBe('false')
  expect(request).toHaveBeenLastCalledWith(itemsPath, 'POST', {
    requestId: uuid, itemGrant: 'home', version: 2, change: { op: 'rename', itemId: 'old', text: '新护照' },
  })
  expect(request).toHaveBeenCalledTimes(3)
})

test('编辑者勾选遇到 409，保留同一项的新名称与另一项进度，换版本只自动提交一次', async () => {
  const user = userEvent.setup()
  const editor = { ...family, role: 'editor', itemGrant: 'invitation' }
  const items = [{ ...list.items[0], text: '证件' }, { ...list.items[1], checked: true }]
  let current = editor
  const { props, request } = setup((url, method) => {
    if (method === 'POST' && current.version === 1) {
      current = { ...editor, version: 2, state: { items } }
      return fail(409)
    }
    if (method === 'POST') current = { ...current, version: 3, state: { items: [{ ...items[0], checked: false }, items[1]] } }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  const box = await screen.findByRole('checkbox', { name: /护照/ })
  box.focus()
  await user.keyboard(' ')
  await screen.findByText('证件')
  const command = { requestId: uuid, itemGrant: 'invitation', change: { op: 'check', itemId: 'old', checked: false } }
  await waitFor(() => expect(request.mock.calls).toEqual([
    [space, 'GET', undefined], [itemsPath, 'POST', { ...command, version: 1 }],
    [space, 'GET', undefined], [itemsPath, 'POST', { ...command, version: 2 }],
  ]))
  const commands = request.mock.calls.map(call => call[2] as SpaceItemCommand)
  expect(commands[1].requestId).not.toBe(commands[3].requestId)
  expect(screen.getAllByRole('checkbox').map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'true'])
  expect(screen.queryByText('我的更改')).toBeNull()
})

test('同字段冲突显示双方，英文界面明确采用我的改名，保留空间勾选', async () => {
  setLocale('en')
  const user = userEvent.setup()
  let current = family
  const { props, request } = setup((url, method) => {
    if (method === 'POST' && current.version === 1) {
      current = { ...family, version: 2, state: { items: [{ ...list.items[0], text: 'ID card', checked: false }] } }
      return fail(409)
    }
    if (method === 'POST') current = { ...current, version: 3, state: { items: [{ ...current.state.items[0], text: 'Passport' }] } }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  await user.click(await screen.findByRole('button', { name: 'Rename “护照”' }))
  await user.keyboard('Passport{Enter}')
  const review = (await screen.findByText('Latest in the space')).closest('.space-notice')!
  expect(review.textContent).toContain('Rename “护照” to “Passport”')
  expect(review.textContent).toContain('ID card · Not done')
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1)
  names('Apply my change', 'Discard my change')
  const apply = { steps: [{ ref: 'Apply my change', action: 'press' }] }
  expect((await agent.act(apply)).ok).toBe(false)
  approved = true
  expect((await agent.act(apply)).ok).toBe(true)
  expect(request).toHaveBeenLastCalledWith(itemsPath, 'POST', {
    version: 2, itemGrant: 'home', requestId: uuid, change: { op: 'rename', itemId: 'old', text: 'Passport' },
  })
  expect(screen.queryByText('My change')).toBeNull()
  expect(screen.getByRole('checkbox', { name: 'Check “Passport”' }).getAttribute('aria-checked')).toBe('false')
})

test('改名草稿遇到远端删除，重连后仍可核对，明确恢复才重建条目', async () => {
  const user = userEvent.setup()
  let current = family
  const { props, request } = setup((url, method) => {
    if (method === 'POST') current = { ...family, version: 3, state: { items: [{ ...list.items[0], text: '签证' }] } }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  await user.click(await screen.findByRole('button', { name: '改名「护照」' }))
  await user.keyboard('签证')
  current = { ...family, version: 2, state: { items: [] } }
  act(() => { window.dispatchEvent(new Event('online')) })
  await screen.findByText(/此项已被移除，保存前请核对/)
  expect(screen.getByDisplayValue('签证')).toBe(document.activeElement)
  await user.keyboard('{Enter}')
  await screen.findByText('此项已被移除')
  expect(screen.getByText('将「护照」改为「签证」')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  await user.click(button('恢复此项并应用更改'))
  expect(request).toHaveBeenLastCalledWith(itemsPath, 'POST', {
    version: 2, itemGrant: 'home', requestId: uuid, change: { op: 'add', item: { ...list.items[0], text: '签证' } },
  })
  await screen.findByText('签证')
})

test('移除遇到另一端修改后须人工核对，后续通知不能自动移除，放弃后仍保留下一项草稿', async () => {
  const user = userEvent.setup()
  let current = family
  const { props, request } = setup((url, method) => {
    if (method === 'POST') {
      current = { ...family, version: 2, state: { items: [{ ...list.items[1], checked: true }] } }
      return fail(409)
    }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  await user.type(await screen.findByRole('textbox'), '下一项')
  await user.click(button('移除「钥匙」'))
  const review = (await screen.findByText('空间最新版本')).closest('.space-notice')!
  expect(review.textContent).toContain('移除「钥匙」')
  expect(review.textContent).toContain('钥匙 · 已完成')
  current = { ...family, version: 3, state: { items: [list.items[1]] } }
  await user.click(button('刷新空间'))
  await screen.findByText('已完成 0/1')
  expect(review.textContent).toContain('钥匙 · 未完成')
  await user.click(button('放弃我的更改'))
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  expect(screen.getByDisplayValue('下一项')).toBeTruthy()
  expect(request.mock.calls.filter(([, method]) => method !== 'GET')).toEqual([
    [itemsPath, 'POST', { version: 1, requestId: uuid, itemGrant: 'home', change: { op: 'remove', itemId: 'hidden' } }],
  ])
})

test('丢失新增回执后另一个设备已删除该项，重连只核对原编号，保留下一项输入', async () => {
  const user = userEvent.setup()
  let current = family
  let receipt: SpaceItemCommand | undefined
  let offline = false
  const { props, request } = setup((url, method, body) => {
    if (offline) return fail(0)
    if (method === 'POST' && !receipt) {
      receipt = body as SpaceItemCommand
      offline = true
      return fail(0)
    }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  const input = await screen.findByRole('textbox')
  await user.type(input, '伞{Enter}')
  await screen.findByText('添加「伞」')
  expect(receipt).toEqual({ version: 1, requestId: uuid, itemGrant: 'home',
    change: { op: 'add', item: { id: uuid, text: '伞', checked: false } } })
  await user.type(input, '未发送')
  await user.click(button('刷新空间'))
  expect(screen.getByDisplayValue('未发送')).toBe(input)
  offline = false
  current = { ...family, version: 3, state: { items: [{ ...list.items[0], text: '相机' }] } }
  act(() => { window.dispatchEvent(new Event('online')) })
  await screen.findByText('相机')
  expect(screen.getByDisplayValue('未发送')).toBe(input)
  await user.click(button('重试保存'))
  expect(request.mock.calls.filter(([, method]) => method !== 'GET')).toEqual([
    [itemsPath, 'POST', receipt], [itemsPath, 'POST', receipt],
  ])
  expect(screen.queryByText('伞')).toBeNull()
  expect(screen.getByDisplayValue('未发送')).toBe(input)
})

test('持续冲突只自动合并一次，拉新失败期间保留待提交修改并等待重新核实权限', async () => {
  const user = userEvent.setup()
  let version = 1
  let offline = false
  const { props, request } = setup((url, method) => {
    if (method === 'POST') {
      version++
      offline = version === 2
      return fail(409)
    }
    if (offline) return fail(0)
    return { ...family, version, state: { items: [list.items[0], { ...list.items[1], text: '钥匙' + version }] } }
  })
  render(<Spaces {...props} initialId="home" />)
  await user.click(await screen.findByRole('checkbox', { name: /护照/ }))
  await screen.findByText(/连接中断/)
  expect(screen.getByText('取消勾选「护照」')).toBeTruthy()
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1)
  offline = false
  await user.click(button('获取最新版本'))
  await screen.findByText('钥匙3')
  expect(screen.getByText('取消勾选「护照」')).toBeTruthy()
  expect(button('应用我的更改')).toBeTruthy()
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(2)
})

test('清单重新邀请时即使角色相同也清除待提交修改、草稿和旧视图，旧请求不再发出', async () => {
  const user = userEvent.setup()
  let current = { ...family, role: 'editor', itemGrant: 'original' }
  const { props, request } = setup((url, method) => {
    if (method === 'POST' && current.itemGrant === 'original') {
      current = { ...current, version: 2, itemGrant: 'rejoined', state: { items: [list.items[1]] } }
      return fail(409)
    }
    if (method === 'POST') current = { ...current, version: 3, state: { items: [{ ...list.items[1], checked: true }] } }
    return current
  })
  render(<Spaces {...props} initialId="home" />)
  const input = await screen.findByRole('textbox')
  await user.type(input, '旧草稿')
  await user.click(button('改名「护照」'))
  await user.keyboard('旧改名{Enter}')
  await waitFor(() => expect(screen.getByRole('textbox')).not.toBe(input))
  expect(screen.queryByText(/旧改名|护照/)).toBeNull()
  expect(screen.queryByDisplayValue('旧草稿')).toBeNull()
  expect(screen.queryByText('我的更改')).toBeNull()
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1)
  await user.click(screen.getByRole('checkbox'))
  expect(request).toHaveBeenLastCalledWith(itemsPath, 'POST', {
    version: 2, requestId: uuid, itemGrant: 'rejoined', change: { op: 'check', itemId: 'hidden', checked: true },
  })
})

test('只读或换号后忽略迟到的写入及旧读取，撤权后不显示任何清单内容', async () => {
  const user = userEvent.setup()
  let current: Detail = { ...family, role: 'editor', itemGrant: 'edit' }
  let release!: (value: Detail) => void
  const delayed = new Promise<Detail>(resolve => { release = resolve })
  let delayRead = false
  const { props, request } = setup((url, method) => {
    if (method === 'POST' || delayRead) return delayed
    return current
  })
  const page = (revision: number, userId = 'me') => <Spaces {...props} initialId="home" revision={revision} userId={userId} />
  const view = render(page(0))
  await user.type(await screen.findByRole('textbox'), '个人输入')
  await user.click(screen.getByRole('checkbox', { name: /护照/ }))
  delayRead = true
  view.rerender(page(1))
  delayRead = false
  current = { ...current, role: 'viewer', version: 2, state: { items: [list.items[1]] } }
  view.rerender(page(2))
  await screen.findByText('只读')
  await act(async () => { release({ ...family, version: 5 }) })
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /改名|移除/ })).toBeNull()
  expect(screen.queryByText('护照')).toBeNull()
  await user.click(screen.getByRole('checkbox'))
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1)
  current = { ...family, title: '新账号的空间' }
  view.rerender(page(2, 'new'))
  await screen.findByText('新账号的空间')
  expect(screen.queryByDisplayValue('个人输入')).toBeNull()
  await user.type(screen.getByRole('textbox'), '未提交')
  request.mockImplementationOnce(() => fail(403))
  await user.click(button('移除「钥匙」'))
  await screen.findByText(/失去访问权限/)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('新账号的空间')).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

test('选中条目创建副本，本人的第二台设备能接续成员修改，私人条目和草稿各自保留', async () => {
  const user = userEvent.setup()
  let items: LocalList['items'] = []
  let version = 1
  function client(owner: boolean) {
    return setup((url, method, body) => {
      if (url === path && method === 'POST') items = (body as { state: typeof family.state }).state.items
      if (url === itemsPath && method === 'POST') {
        const { change } = body as SpaceItemCommand
        if (change.op === 'check') {
          items = items.map(item => item.id === change.itemId ? { ...item, checked: change.checked } : item)
          version++
        }
      }
      return { ...family, version, role: owner ? 'owner' : 'editor', itemGrant: owner ? 'home' : 'invite', state: { items } }
    })
  }
  const first = client(true)
  const preview = render(<CreateSpace {...first.create} source={list} />)
  await user.click(await screen.findByRole('checkbox', { name: /钥匙/ }))
  await user.click(button('确认创建'))
  expect(first.create.onCreated).toHaveBeenCalledWith('home')
  expect(items).toEqual([{ id: uuid, text: '护照', checked: true }])
  preview.unmount()
  const second = client(true)
  const member = client(false)
  const editor = render(<Spaces {...member.props} userId="other" initialId="home" />)
  const box = await screen.findByRole('checkbox')
  expect(screen.queryByText('钥匙')).toBeNull()
  await user.type(screen.getByRole('textbox'), '成员草稿')
  box.focus()
  await user.keyboard(' ')
  expect(member.request).toHaveBeenLastCalledWith(itemsPath, 'POST', {
    version: 1, itemGrant: 'invite', requestId: uuid, change: { op: 'check', itemId: items[0].id, checked: false },
  })
  expect(screen.getByDisplayValue('成员草稿')).toBeTruthy()
  editor.unmount()
  render(<Spaces {...second.props} initialId="home" />)
  await screen.findByText('已完成 0/1')
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('textbox')).toHaveProperty('value', '')
  expect(screen.queryByText('钥匙')).toBeNull()
  expect(list.items).toEqual([{ id: 'old', text: '护照', checked: true }, { id: 'hidden', text: '钥匙', checked: false }])
  expect(list.draft).toBe('私人草稿')
})
