// @vitest-environment happy-dom

import { posix } from 'node:path'
import { runInNewContext } from 'node:vm'
import { fireEvent, screen, waitFor } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import { build } from 'esbuild'
import { afterEach, expect, test, vi } from 'vitest'
import { setLocale } from '../../ui/i18n'
import { projectLimits, type Project, type ProjectTest } from './contract'
import { projectExample } from './examples'

function storage() {
  let state = {}
  const records = new Map<string, unknown>()
  const sdk = {
    state: {
      get: vi.fn(async () => structuredClone(state)),
      set: vi.fn(async (value: object) => { state = structuredClone(value) }),
    },
    db: {
      get: vi.fn(async (table: string, key: string) => structuredClone(records.get(table + '/' + key) ?? null)),
      put: vi.fn(async (table: string, key: string, value: unknown) => {
        records.set(table + '/' + key, structuredClone(value))
      }),
    },
  }
  vi.stubGlobal('fioly', sdk)
  vi.stubGlobal('fetch', vi.fn())
  return sdk
}

afterEach(() => {
  document.body.replaceChildren()
  setLocale('zh-CN')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function compile(project: Project) {
  const result = await build({
    entryPoints: [project.entry], bundle: true, write: false, outfile: 'app.js',
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'example',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ kind, path, importer, namespace }) => {
          if (kind === 'entry-point') return { path, namespace: 'example' }
          if (namespace !== 'example' || !path.startsWith('.')) return
          return { path: posix.join(posix.dirname(importer), path), namespace }
        })
        builder.onLoad({ filter: /.*/, namespace: 'example' }, ({ path }) => ({
          contents: project.files[path], resolveDir: process.cwd(),
          loader: path.endsWith('.css') ? 'css' : 'tsx',
        }))
      },
    }],
  })
  expect(result.outputFiles.find(file => file.path.endsWith('.css'))?.text).toContain('prefers-color-scheme')
  return result.outputFiles.find(file => file.path.endsWith('.js'))!.text
}

async function open(project: Project) {
  if (project.kind === 'web') {
    const page = new DOMParser().parseFromString(project.files[project.entry], 'text/html')
    document.documentElement.lang = page.documentElement.lang
    const script = page.querySelector('script')!.textContent
    document.body.replaceChildren(...page.body.children)
    new Function(script)()
  } else {
    document.body.innerHTML = '<div id="root"></div>'
    new Function(await compile(project))()
  }
}

async function run(steps: ProjectTest[]) {
  for (const { action, selector, value } of steps) {
    const element = await waitFor(() => {
      const target = document.querySelector<HTMLElement>(selector)
      if (!target || target.closest('[hidden]') || target.matches(':disabled')) throw Error(selector)
      return target
    })
    if (action === 'click') element.click()
    if (action === 'fill') fireEvent.input(element, { target: { value } })
    if (action === 'expectText') await waitFor(() => expect(element.textContent).toBe(value))
  }
}

test.each(['web', 'react', 'plugin'] as const)('%s starts with independent, editable local files', kind => {
  const project = projectExample(kind)
  expect(project).toMatchObject({ kind, format: 1, dependencies: {}, functions: {} })
  expect(project.files[project.entry]).toBeTruthy()
  expect(Object.keys(project.files).length).toBeLessThanOrEqual(projectLimits.files)
  expect(project.tests.length).toBeLessThanOrEqual(projectLimits.tests)
  expect(Buffer.byteLength(JSON.stringify(project))).toBeLessThan(projectLimits.bytes)
  for (const text of Object.values(project.files)) {
    expect(Buffer.byteLength(text)).toBeLessThan(projectLimits.fileBytes)
    expect(text).not.toMatch(/https?:|localStorage|sessionStorage|indexedDB|document\.cookie|fetch\(/)
  }
  project.files[project.entry] = ''
  expect(projectExample(kind).files[project.entry]).toBeTruthy()
})

test.each(['zh-CN', 'en'] as const)('garden checks in, renames, switches weeks and restores in %s', async locale => {
  setLocale(locale)
  storage()
  const project = projectExample('web')
  await open(project)
  await run(project.tests)
  expect(document.documentElement.lang).toBe(locale)
  expect(screen.queryAllByRole('button', { name: '' })).toHaveLength(0)
  const user = userEvent.setup()
  const previous = screen.getByRole('button', { name: locale === 'en' ? 'Previous week' : '上一周' })
  previous.focus()
  await user.keyboard('{Enter}')
  expect(document.querySelector('#weekly')?.textContent).toBe('0')
  expect(document.querySelectorAll('#days button:not([disabled])')).toHaveLength(7)
  await user.click(screen.getByRole('button', { name: /Riverside walk|沿河散步/ }))
  expect(document.querySelector('#weekly')?.textContent).toBe('1')
  await open(project)
  await screen.findByRole('button', { name: /Riverside walk|沿河散步/, pressed: false })
  expect(screen.getByRole('button', { name: /Bedtime reading|睡前阅读/, pressed: true })).toBeTruthy()
  expect(document.querySelector('#weekly')?.textContent).toBe('1')
  expect(document.querySelectorAll('#days [aria-current=date] .filled')).toHaveLength(1)
  expect(fetch).not.toHaveBeenCalled()
})

test('garden only commits successful writes and preserves the original state on retry', async () => {
  const { state } = storage()
  state.get.mockResolvedValue({ extra: 'keep' })
  state.set.mockRejectedValueOnce(Error('full'))
  await open(projectExample('web'))
  const button = await screen.findByRole('button', { name: /晨间散步/ })
  button.click()
  await screen.findByText(/保存失败/)
  expect(button.getAttribute('aria-pressed')).toBe('false')
  button.click()
  await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
  expect(state.set).toHaveBeenLastCalledWith(expect.objectContaining({ extra: 'keep' }))
})

test('rapid check-ins keep their original day while the user navigates away', async () => {
  const { state } = storage()
  const project = projectExample('web')
  await open(project)
  const walk = await screen.findByRole('button', { name: /晨间散步/ })
  walk.click()
  screen.getByRole('button', { name: /舒展身体/ }).click()
  screen.getByRole('button', { name: '上一周' }).click()
  await waitFor(() => expect(state.set).toHaveBeenCalledTimes(2))
  expect(document.querySelector('#weekly')?.textContent).toBe('0')
  screen.getByRole('button', { name: '今天' }).click()
  await waitFor(() => expect(document.querySelector('#weekly')?.textContent).toBe('2'))
  expect(document.querySelectorAll('#days [aria-current=date] .filled')).toHaveLength(2)
})

test.each(['zh-CN', 'en'] as const)('ledger runs its edits, reopens and filters the saved amounts in %s', async locale => {
  setLocale(locale)
  storage()
  const project = projectExample('react')
  await open(project)
  await run(project.tests)
  await open(project)
  const note = locale === 'en' ? 'Station coffee' : '车站咖啡'
  await screen.findByText(note)
  expect(document.documentElement.lang).toBe(locale)
  expect(screen.queryAllByRole('button', { name: '' })).toHaveLength(0)
  expect(document.querySelector('#sum')?.textContent).toBe('¥18.75')
  expect(document.querySelectorAll('.bars button')).toHaveLength(7)
  expect(document.querySelector('.bars button:last-child')?.getAttribute('aria-label')).toContain('¥18.75')
  const user = userEvent.setup()
  const transit = screen.getByRole('button', { name: /Transit|交通/ })
  await user.click(transit)
  expect(screen.queryByText(note)).toBeNull()
  await user.click(transit)
  await user.click(screen.getByText(note))
  expect(document.activeElement).toBe(screen.getByLabelText(/用途|Description/))
  await user.keyboard('{Escape}')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: new RegExp(note) }))
  expect(fetch).not.toHaveBeenCalled()
})

test('ledger retries reads and saves, rejects sub-cent amounts and keeps edits when removing samples', async () => {
  const { db } = storage()
  db.get.mockRejectedValueOnce(Error('unavailable'))
  db.put.mockRejectedValueOnce(Error('full'))
  const user = userEvent.setup()
  const project = projectExample('react')
  await open(project)
  await user.click(await screen.findByRole('button', { name: '重试' }))
  await user.click(await screen.findByText('河畔茶屋'))
  const amount = screen.getByLabelText<HTMLInputElement>(/金额/)
  await user.clear(amount)
  await user.type(amount, '1.023')
  await user.click(screen.getByRole('button', { name: '保存' }))
  expect(db.put).not.toHaveBeenCalled()
  await user.clear(amount)
  await user.type(amount, '1.02')
  await user.selectOptions(screen.getByLabelText('分类'), 'rail')
  await user.click(screen.getByRole('button', { name: '保存' }))
  await screen.findByText(/保存失败/)
  expect(amount.value).toBe('1.02')
  await user.click(screen.getByRole('button', { name: '保存' }))
  await user.click(await screen.findByRole('button', { name: '移除示例' }))
  await waitFor(() => expect(document.querySelector('#sum')?.textContent).toBe('¥1.02'))
  expect(document.querySelector('#records [data-kind=rail] b')?.textContent).toBe('河畔茶屋')
  await user.click(screen.getByText('河畔茶屋'))
  await user.click(screen.getByRole('button', { name: '删除' }))
  await user.click(screen.getByRole('button', { name: '确认删除' }))
  await screen.findByText('没有符合条件的支出')
  await open(project)
  await screen.findByText('没有符合条件的支出')
  expect(document.querySelector('#sum')?.textContent).toBe('¥0.00')
})

test('plugin converts compatible units synchronously and always returns JSON', () => {
  const project = projectExample('plugin')
  expect(Object.keys(project.files)).toEqual(['plugin.js'])
  const handle = runInNewContext(project.files['plugin.js'] + '\nhandle')
  expect(handle({}, {})).toMatchObject({ value: 5, from: 'km', to: 'mi', result: expect.closeTo(3.106856, 6) })
  expect(handle({ value: 0, from: 'm', to: 'ft' }, {}).result).toBe(0)
  expect(handle({ value: 1, from: 'lb', to: 'oz' }, {}).result).toBe(16)
  expect(handle({ from: 'km', to: 'kg' }, {}).error).toBeTruthy()
  expect(handle({ value: '5' }, {}).error).toBeTruthy()
})
