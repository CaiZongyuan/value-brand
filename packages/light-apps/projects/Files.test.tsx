// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setLocale } from '../../ui/i18n'
import { projectLimits, type Project } from './contract'
import { ProjectFiles } from './Files'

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

const initial: Project = {
  format: 1, kind: 'react', title: '旅行账本', entry: 'src/main.tsx',
  files: { 'src/main.tsx': '<App />', 'src/other.jsx': '<Other />', 'styles.css': 'body {}', 'api.js': 'function handle() {}' },
  dependencies: {}, functions: { expense: 'api.js', refund: 'api.js' }, tests: [],
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const input = (name: string, value: string) => fireEvent.input(screen.getByRole('textbox', { name }), { target: { value } })
const source = (path: string) => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '源码 ' + path })
const file = (path: string) => screen.getByRole('option', { name: path })

function mount(project = initial) {
  const change = vi.fn<(next: Project) => void>()
  function Host({ disabled }: { disabled: boolean }) {
    const [draft, setDraft] = useState(project)
    return <ProjectFiles project={draft} disabled={disabled} onChange={next => {
      change(next)
      setDraft(next)
    }} />
  }
  const view = render(<Host disabled={false} />)
  return {
    user: userEvent.setup(), change, latest: () => change.mock.lastCall![0],
    setDisabled: (disabled: boolean) => view.rerender(<Host disabled={disabled} />),
  }
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

test('只允许同类型入口重命名，支持键盘选择源码和创建文件', async () => {
  const { user, change, latest } = mount()
  expect(source(initial.entry).value).toBe('<App />')
  expect(button('删除文件').disabled).toBe(true)
  await user.click(button('重命名文件'))
  input('文件路径', 'src/main.html')
  await user.click(button('保存名称'))
  expect(within(screen.getByRole('dialog')).getByText('请保留入口文件类型。')).toBeTruthy()
  expect(change).not.toHaveBeenCalled()
  input('文件路径', 'src/index.tsx')
  await user.keyboard('{Enter}')
  expect(latest().entry).toBe('src/index.tsx')
  expect(source('src/index.tsx').value).toBe('<App />')
  await user.click(file('src/other.jsx'))
  await user.keyboard('{ArrowDown}')
  expect(source('styles.css').value).toBe('body {}')
  await user.click(button('新建文件'))
  const create = button('创建')
  for (const path of ['../escape.js', '/root.js', 'js\\test.js', 'src//x', '__proto__', 'styles.css']) {
    input('文件路径', path)
    await user.click(create)
    expect(change).toHaveBeenCalledTimes(1)
  }
  input('文件路径', 'src/收支.ts')
  await user.click(button('创建'))
  input('源码 src/收支.ts', 'let sum = 0')
  await user.click(file('styles.css'))
  expect(latest().files['src/收支.ts']).toBe('let sum = 0')
  expect(latest().files['styles.css']).toBe('body {}')
})

test('重命名同步修改指向同一文件的所有函数绑定', async () => {
  const { user, latest } = mount()
  await user.click(file('api.js'))
  await user.click(button('重命名文件'))
  input('文件路径', 'expenses.ts')
  await user.click(button('保存名称'))
  expect(within(screen.getByRole('dialog')).getByText('已绑定的函数需要 .js 文件。')).toBeTruthy()
  input('文件路径', 'functions/expenses.js')
  await user.click(button('保存名称'))
  expect(latest().functions).toEqual({ expense: 'functions/expenses.js', refund: 'functions/expenses.js' })
  expect(latest().files['functions/expenses.js']).toBe(initial.files['api.js'])
  expect(latest().files['api.js']).toBeUndefined()
  expect(initial.files['api.js']).toBe('function handle() {}')
})

test('ui-sdk 识别并编辑选中文件，删除需另行确认并同步移除绑定', async () => {
  const { user, change, latest } = mount()
  const agent = createAgent()
  const visible = agent.snapshot().filter(item => !item.offPage && item.component !== 'closed' && item.component !== 'more')
  for (const item of visible) expect(item.label, item.component).toBeTruthy()
  expect(visible.map(item => item.label)).toEqual(expect.arrayContaining(['工程文件', '新建文件', '工程设置', '重命名文件', '源码 src/main.tsx']))
  const edit = await agent.act({ steps: [
    { ref: '工程文件', action: 'setValue', args: ['api.js'] },
    { ref: '源码 api.js', action: 'setValue', args: ['function handle() { return 12 }'] },
  ] })
  expect(edit.ok, edit.error?.message).toBe(true)
  expect(latest().files['api.js']).toContain('return 12')
  await user.click(button('删除文件'))
  expect((await screen.findByRole('alertdialog')).textContent).toContain('expense, refund')
  await user.keyboard('{Escape}')
  expect(source('api.js').value).toContain('return 12')
  await user.click(button('删除文件'))
  const deletion = await agent.act({ steps: [{ ref: '确认删除', action: 'press' }] })
  expect(deletion.ok).toBe(false)
  expect(change).toHaveBeenCalledTimes(1)
  await user.click(button('确认删除'))
  expect(latest().files['api.js']).toBeUndefined()
  expect(latest().functions).toEqual({})
  expect(source(initial.entry).value).toBe('<App />')
})

test('同类型入口、精确依赖和函数绑定通过本地校验后一起应用', async () => {
  const { user, change, latest } = mount()
  await user.click(button('工程设置'))
  expect(screen.queryByText('请输入工程标题。')).toBeNull()
  input('工程标题', '夏日旅行')
  await user.click(screen.getByRole('combobox', { name: '入口文件' }))
  const options = within(await screen.findByRole('dialog')).getAllByRole('option')
  expect(options.map(option => option.textContent)).toEqual(['src/main.tsx', 'src/other.jsx'])
  await user.click(options[1])
  await user.click(button('添加依赖'))
  input('npm 包名 1', 'react-dom')
  input('精确版本 1', '^1.11.13')
  await user.click(button('应用设置'))
  expect(screen.getByText(/已内置，请移除/)).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByLabelText('npm 包名 1'))
  input('npm 包名 1', 'dayjs')
  await user.click(button('应用设置'))
  expect(screen.getByText(/请填写精确版本/)).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByLabelText('精确版本 1'))
  input('精确版本 1', '1.11.13-alpha.01')
  expect(screen.getByText(/请填写精确版本/)).toBeTruthy()
  input('精确版本 1', '1.11.13')
  await user.click(button('解除绑定 1'))
  await user.click(button('绑定函数'))
  input('函数名 2', 'refund')
  expect(screen.getByText('名称重复。')).toBeTruthy()
  input('函数名 2', 'total')
  expect(change).not.toHaveBeenCalled()
  await user.click(button('应用设置'))
  expect(change).toHaveBeenCalledTimes(1)
  expect(latest()).toEqual({ ...initial, title: '夏日旅行', entry: 'src/other.jsx', dependencies: { dayjs: '1.11.13' },
    functions: { refund: 'api.js', total: 'api.js' } })
  expect(source('src/other.jsx').value).toBe('<Other />')
  expect(button('删除文件').disabled).toBe(true)
})

test('ui-sdk 可编辑有序测试步骤，拒绝缺少选择器或预期文字的设置', async () => {
  const { user, change, latest } = mount()
  await user.click(button('工程设置'))
  const agent = createAgent()
  for (const [i, action, selector, value] of [[1, 'fill', '#amount', '100'], [2, 'click', '#send'], [3, 'expectText', '.total', '100']] as const) {
    await user.click(button('添加测试步骤'))
    const result = await agent.act({ steps: [{ ref: '测试动作 ' + i, action: 'setValue', args: [action] }] })
    expect(result.ok, result.error?.message).toBe(true)
    if (i === 3) {
      await user.click(button('应用设置'))
      expect(screen.getByText('请填写 CSS 选择器。')).toBeTruthy()
    }
    input('CSS 选择器 ' + i, selector)
    if (i === 3) expect(screen.getByText('请填写预期文字。')).toBeTruthy()
    if (value) input('测试值 ' + i, value)
  }
  expect(change).not.toHaveBeenCalled()
  await user.click(button('应用设置'))
  expect(change).toHaveBeenCalledTimes(1)
  expect(latest().tests).toEqual([
    { action: 'fill', selector: '#amount', value: '100' }, { action: 'click', selector: '#send' },
    { action: 'expectText', selector: '.total', value: '100' },
  ])
})

test('只列出网页入口，切到只读后关闭旧表单', async () => {
  const project: Project = { ...initial, kind: 'web', entry: 'app.html', functions: {},
    files: { 'app.html': '<main/>', 'src/test.html': '<div/>', 'styles.css': '' } }
  const { user, change, setDisabled } = mount(project)
  await user.click(button('工程设置'))
  expect(button('绑定函数').disabled).toBe(true)
  input('工程标题', '未提交的设置')
  await user.click(screen.getByRole('combobox', { name: '入口文件' }))
  const options = within(await screen.findByRole('dialog')).getAllByRole('option')
  expect(options.map(option => option.textContent)).toEqual(['app.html', 'src/test.html'])
  await user.click(options[1])
  setDisabled(true)
  setDisabled(false)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(source('app.html').value).toBe('<main/>')
  expect(change).not.toHaveBeenCalled()
})

test('遵守 UTF-8 大小及数量限制，禁用时仍可切换查看、切换语言', async () => {
  const files = Object.fromEntries(Array.from({ length: projectLimits.files }, (_, i) => [i + '.js', '']))
  files['1.js'] = 'a'.repeat(projectLimits.fileBytes)
  files['2.js'] = 'b'.repeat(projectLimits.fileBytes)
  const { change, user, setDisabled } = mount({ ...initial, kind: 'plugin', files, entry: '0.js', functions: {} })
  expect(button('新建文件').disabled).toBe(true)
  input('源码 0.js', '花'.repeat(Math.ceil(projectLimits.fileBytes / 3)))
  expect(screen.getByRole('alert').textContent).toContain('128 KiB')
  expect(source('0.js').value).toBe('')
  input('源码 0.js', 'a')
  expect(screen.getByRole('alert').textContent).toContain('256 KiB')
  setDisabled(true)
  await user.click(file('1.js'))
  expect(source('1.js').readOnly).toBe(true)
  act(() => setLocale('en'))
  for (const name of ['New file', 'Rename file', 'Delete file', 'Project settings']) expect(button(name).disabled).toBe(true)
  input('Source for 1.js', 'disabled')
  expect(change).not.toHaveBeenCalled()
})
