import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { useDirectoryBack } from '../../directory/Confirm'
import { Button, IconButton, Input, Modal, Textarea } from '../../ui/controls'
import { ChevronDown, FileText, PencilLine, Plus, Settings2, X } from '../../ui/icons'
import { t, useLocale } from '../../ui/i18n'
import { projectLimits, type Project, type ProjectTest } from './contract'
import { relativePath, safeName } from './validate'
import './files.css'

type Props = { project: Project; onChange: (next: Project) => void; disabled: boolean }
type FileNameProps = { project: Project; previous?: string; onChange: (next: Project, path: string) => void; close: () => void }
const entries = { web: /\.html$/, react: /\.[jt]sx$/, plugin: /\.js$/ }
const codeProps = { dir: 'ltr', autoCapitalize: 'off', autoComplete: 'off', autoCorrect: 'off', spellCheck: false } as const

function pathError(project: Project, path: string, previous?: string) {
  if (!relativePath(path)) {
    return t('请输入工程内的相对路径，例如 src/main.js。', 'Enter a relative path such as src/main.js.')
  }
  if (previous !== path && Object.hasOwn(project.files, path)) return t('文件已存在。', 'This file already exists.')
  if (previous === project.entry && !entries[project.kind].test(path)) {
    return t('请保留入口文件类型。', 'Keep the entry file type.')
  }
  if (previous && Object.values(project.functions).includes(previous) && !path.endsWith('.js')) {
    return t('已绑定的函数需要 .js 文件。', 'Bound functions require a .js file.')
  }
}

function FileName({ project, previous, onChange, close }: FileNameProps) {
  const [name, setName] = useState(previous ?? '')
  const [submitted, setSubmitted] = useState(false)
  const path = name.trim()
  const error = pathError(project, path, previous)
  return <Modal title={previous ? t('重命名文件', 'Rename file') : t('新建文件', 'New file')} onClose={close} initialFocus="input">
    <form onSubmit={event => {
      event.preventDefault()
      setSubmitted(true)
      if (error) return
      if (!previous) return onChange({ ...project, files: { ...project.files, [path]: '' } }, path)
      const files = Object.entries(project.files).map(([key, source]) => [key === previous ? path : key, source])
      const bindings = Object.entries(project.functions).map(([key, file]) => [key, file === previous ? path : file])
      onChange({
        ...project, files: Object.fromEntries(files), functions: Object.fromEntries(bindings),
        entry: project.entry === previous ? path : project.entry,
      }, path)
    }}>
      <Field className="project-file-field" invalid={submitted && !!error}>
        <FieldLabel>{t('文件路径', 'File path')}</FieldLabel>
        <Input {...codeProps} value={name} onValueChange={setName} placeholder="src/main.js" />
        {previous && <FieldDescription>{t('重命名后，请同步修改源码中的引用。', 'Update references in your code after renaming.')}</FieldDescription>}
        {submitted && error && <FieldError match className="vb-error">{error}</FieldError>}
      </Field>
      <div className="vb-actions">
        <Button onClick={close}>{t('取消', 'Cancel')}</Button>
        <Button variant="primary" type="submit" disabled={previous === path}>{previous ? t('保存名称', 'Save name') : t('创建', 'Create')}</Button>
      </div>
    </form>
  </Modal>
}

function DeleteFile({ project, path, disabled, onChange }: Props & { path: string }) {
  const [open, setOpen] = useState(false)
  useDirectoryBack(open, () => setOpen(false))
  const locked = disabled || project.entry === path
  const bound = Object.keys(project.functions).filter(name => project.functions[name] === path)
  const question = t('删除「' + path + '」？', 'Delete “' + path + '”?')
  const detail = bound.length
    ? t('同时移除函数绑定 ', 'This also removes the function bindings for ') + bound.join(', ')
    : t('将从工程草稿中移除此文件。', 'This removes the file from the project draft.')
  return <AlertDialog open={open} onOpenChange={(next, details) => {
    setOpen(next)
    if (next || locked || details.returnValue !== 'confirm') return
    const files = { ...project.files }
    const functions = { ...project.functions }
    delete files[path]
    for (const name of bound) delete functions[name]
    onChange({ ...project, files, functions })
  }}>
    <AlertDialogTrigger data-ui-button="ghost" disabled={locked}
      title={path === project.entry ? t('请先在工程设置中更换入口。', 'Change the entry in project settings first.') : undefined}>
      {t('删除文件', 'Delete file')}
    </AlertDialogTrigger>
    <AlertDialogBackdrop />
    <AlertDialogContent className="project-file-delete">
      <AlertDialogTitle>{question}</AlertDialogTitle>
      <AlertDialogDescription>{detail}</AlertDialogDescription>
      <div className="vb-actions">
        <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
        <AlertDialogClose value="confirm" data-ui-button="danger" disabled={locked} data-agent-confirm={question + ' ' + detail}>
          {t('确认删除', 'Confirm deletion')}
        </AlertDialogClose>
      </div>
    </AlertDialogContent>
  </AlertDialog>
}

function Choice<T extends string>({ label, value, options, change }: {
  label: string; value: T; options: { value: T; label: string }[]; change: (value: T) => void
}) {
  return <Select items={options} value={value} onValueChange={next => { if (next !== null) change(next) }}>
    <SelectTrigger aria-label={label} className="vb-field">
      <SelectValue /><ChevronDown size={16} aria-hidden="true" />
    </SelectTrigger>
    <SelectContent className="project-file-options">
      {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>
}

type Row<T> = { id: number; value: T }
type Issue = { field: 'name' | 'version' | 'selector' | 'value'; message: string }
type RowControls<T> = {
  change: (value: T) => void
  index: number
  autoFocus: boolean
  validity: (field: Issue['field']) => { 'aria-invalid': true; 'aria-describedby': string } | undefined
}

function editable<T>(items: T[]): Row<T>[] {
  return items.map((value, id) => ({ value, id }))
}

function SettingsGroup<T>({ title, add, remove, hint, rows, update, empty, disabled, errors, children }: {
  title: string; add: string; remove: string; hint?: string; rows: Row<T>[]; update: (rows: Row<T>[]) => void
  empty: T; disabled: boolean; errors?: (Issue | undefined)[]
  children: (value: T, controls: RowControls<T>) => ReactNode
}) {
  const id = useId()
  const nextId = useRef(-1)
  return <section className="project-file-group">
    <div>
      <h3>{title}</h3>
      <IconButton aria-label={add} disabled={disabled} onClick={() => update([...rows, { id: nextId.current--, value: empty }])}>
        <Plus aria-hidden="true" />
      </IconButton>
    </div>
    {hint && <small>{hint}</small>}
    {rows.map((row, i) => {
      const error = errors?.[i]
      const description = id + '-' + row.id
      return <div key={row.id} className="project-file-row">
        {children(row.value, {
          index: i + 1, autoFocus: row.id < 0,
          change: value => update(rows.map(item => item === row ? { ...row, value } : item)),
          validity: field => error?.field === field ? { 'aria-invalid': true, 'aria-describedby': description } : undefined,
        })}
        <IconButton aria-label={remove + ' ' + (i + 1)} onClick={() => update(rows.filter(item => item !== row))}>
          <X aria-hidden="true" />
        </IconButton>
        {error && <span id={description} className="vb-error" role="alert">{error.message}</span>}
      </div>
    })}
  </section>
}

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const exactVersion = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/

function bindingErrors(rows: Row<[string, string]>[], scripts?: string[]) {
  const names = new Set<string>()
  return rows.map(({ value: [name, target] }): Issue | undefined => {
    if (!name || !safeName(name) || /[\s\p{Cc}]/u.test(name)) {
      return { field: 'name', message: t('请输入有效名称。', 'Enter a valid name.') }
    }
    if (names.has(name)) return { field: 'name', message: t('名称重复。', 'This name is already in use.') }
    names.add(name)
    if (scripts) {
      if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return { field: 'name', message: t('请使用有效的函数名。', 'Use a valid function name.') }
      if (name.length > 128) return { field: 'name', message: t('函数名最多 128 个字符。', 'Use up to 128 characters for the function name.') }
      if (!scripts.includes(target)) return { field: 'name', message: t('请选择工程中的 .js 文件。', 'Choose a .js file in the project.') }
      return
    }
    if (name === 'react' || name === 'react-dom') {
      return { field: 'name', message: t('已内置，请移除此项。', 'Already built in. Remove this entry.') }
    }
    if (!packageName.test(name) || name.length > 214) return { field: 'name', message: t('请检查 npm 包名。', 'Check the npm package name.') }
    const match = exactVersion.exec(target)
    if (!match || match[1]?.split('.').some(part => /^0\d+$/.test(part))) {
      return { field: 'version', message: t('请填写精确版本，例如 1.11.13。', 'Enter an exact version such as 1.11.13.') }
    }
  })
}

function ProjectSettings({ project, onChange, close }: Omit<Props, 'disabled'> & { close: () => void }) {
  const [title, setTitle] = useState(project.title)
  const [entry, setEntry] = useState(project.entry)
  const [packages, setPackages] = useState(() => editable(Object.entries(project.dependencies)))
  const [bindings, setBindings] = useState(() => editable(Object.entries(project.functions)))
  const [tests, setTests] = useState(() => editable(project.tests))
  const form = useRef<HTMLFormElement>(null)
  const [attempts, setAttempts] = useState(0)
  const submitted = attempts > 0
  useEffect(() => {
    if (attempts) form.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus()
  }, [attempts])
  const paths = Object.keys(project.files)
  const scripts = paths.filter(path => path.endsWith('.js'))
  const option = (value: string) => ({ value, label: value })
  const actions: { value: ProjectTest['action']; label: string }[] = [
    { value: 'click', label: t('点击', 'Click') }, { value: 'fill', label: t('填写', 'Fill') },
    { value: 'expectText', label: t('验证文字', 'Expect text') },
  ]
  const packageErrors = bindingErrors(packages)
  const bindingIssues = bindingErrors(bindings, scripts)
  const testErrors = tests.map(({ value: step }): Issue | undefined => {
    if (!step.selector.trim()) return { field: 'selector', message: t('请填写 CSS 选择器。', 'Enter a CSS selector.') }
    if (step.action === 'expectText' && !step.value) return { field: 'value', message: t('请填写预期文字。', 'Enter the expected text.') }
  })
  const invalid = !title.trim() || [...packageErrors, ...bindingIssues, ...testErrors].some(Boolean)
  return <Modal wide title={t('工程设置', 'Project settings')} onClose={close}>
    <form ref={form} className="project-file-settings" onSubmit={event => {
      event.preventDefault()
      if (invalid) return setAttempts(attempts + 1)
      onChange({
        ...project, title: title.trim(), entry,
        dependencies: Object.fromEntries(packages.map(row => row.value)),
        functions: Object.fromEntries(bindings.map(row => row.value)), tests: tests.map(row => row.value),
      })
    }}>
      <Field className="project-file-field" invalid={submitted && !title.trim()}>
        <FieldLabel>{t('工程标题', 'Project title')}</FieldLabel>
        <Input value={title} maxLength={160} onValueChange={setTitle} />
        {submitted && !title.trim() && <FieldError match className="vb-error">{t('请输入工程标题。', 'Enter a project title.')}</FieldError>}
      </Field>
      <Field className="project-file-field">
        <FieldLabel>{t('入口文件', 'Entry file')}</FieldLabel>
        <Choice label={t('入口文件', 'Entry file')} value={entry} change={setEntry}
          options={paths.filter(path => entries[project.kind].test(path)).map(option)} />
      </Field>
      {project.kind !== 'plugin' && <>
      <SettingsGroup title={t('npm 依赖', 'npm dependencies')} add={t('添加依赖', 'Add dependency')} remove={t('移除依赖', 'Remove dependency')}
        hint={t('React 和 ReactDOM 已内置。其他包需指定精确版本，下载前会征求确认。',
          'React and ReactDOM are built in. Pin other packages to exact versions. Downloads require confirmation.')}
        rows={packages} update={setPackages} empty={['', '']} errors={submitted ? packageErrors : undefined}
        disabled={packages.length >= projectLimits.dependencies}>
        {([name, version], { change, index, autoFocus, validity }) => <>
          <Input {...codeProps} {...validity('name')} aria-label={t('npm 包名 ', 'npm package ') + index} placeholder="dayjs" autoFocus={autoFocus}
            value={name} onValueChange={next => change([next, version])} />
          <Input {...codeProps} {...validity('version')} aria-label={t('精确版本 ', 'Exact version ') + index} placeholder="1.11.13"
            value={version} onValueChange={next => change([name, next])} />
        </>}
      </SettingsGroup>
      <SettingsGroup title={t('函数绑定', 'Function bindings')} add={t('绑定函数', 'Bind function')} remove={t('解除绑定', 'Unbind function')}
        hint={!scripts.length ? t('请先创建 .js 文件。', 'Create a .js file first.') : t('函数在本机沙箱中运行，每次调用都需确认。', 'Functions run in a local sandbox with approval for each call.')}
        rows={bindings} update={setBindings} empty={['', scripts[0]]} errors={submitted ? bindingIssues : undefined} disabled={!scripts.length}>
        {([name, file], { change, index, autoFocus, validity }) => <>
          <Input {...codeProps} {...validity('name')} aria-label={t('函数名 ', 'Function name ') + index} placeholder={t('函数名', 'Name')} autoFocus={autoFocus}
            value={name} onValueChange={next => change([next, file])} />
          <Choice label={t('函数文件 ', 'Function file ') + index} value={file} change={next => change([name, next])} options={scripts.map(option)} />
        </>}
      </SettingsGroup>
      <SettingsGroup title={t('测试步骤', 'Test steps')} add={t('添加测试步骤', 'Add test step')} remove={t('移除测试步骤', 'Remove test step')}
        rows={tests} update={setTests} empty={{ action: 'click', selector: '' }} errors={submitted ? testErrors : undefined}
        disabled={tests.length >= projectLimits.tests}>
        {(step, { change, index, autoFocus, validity }) => <>
          <Choice label={t('测试动作 ', 'Test action ') + index} value={step.action} options={actions}
            change={action => change(action === 'click' ? { action, selector: step.selector } : { ...step, action, value: step.value ?? '' })} />
          <Input {...codeProps} {...validity('selector')} aria-label={t('CSS 选择器 ', 'CSS selector ') + index} placeholder="#submit" autoFocus={autoFocus}
            value={step.selector} onValueChange={selector => change({ ...step, selector })} />
          {step.action !== 'click' && <Input {...validity('value')} className="project-file-value" value={step.value ?? ''}
            aria-label={t('测试值 ', 'Test value ') + index} onValueChange={value => change({ ...step, value })}
            placeholder={step.action === 'fill' ? t('填写内容', 'Input value') : t('预期文字', 'Expected text')} />}
        </>}
      </SettingsGroup>
      </>}
      <div className="vb-actions">
        <Button onClick={close}>{t('取消', 'Cancel')}</Button>
        <Button variant="primary" type="submit">{t('应用设置', 'Apply settings')}</Button>
      </div>
    </form>
  </Modal>
}

function Source({ path, project, disabled, onChange }: Props & { path: string }) {
  const [limit, setLimit] = useState<'file' | 'project'>()
  return <>
    <Textarea {...codeProps} className="project-file-source" aria-label={t('源码 ', 'Source for ') + path}
      readOnly={disabled} value={project.files[path]} onValueChange={(source, details) => {
        if (disabled) return details.cancel()
        const encoder = new TextEncoder()
        const size = encoder.encode(source).length
        if (size > projectLimits.fileBytes) {
          setLimit('file')
          return details.cancel()
        }
        let total = size
        for (const [file, text] of Object.entries(project.files)) {
          if (file !== path) total += encoder.encode(text).length
        }
        if (total > projectLimits.bytes) {
          setLimit('project')
          return details.cancel()
        }
        setLimit(undefined)
        onChange({ ...project, files: { ...project.files, [path]: source } })
      }} />
    {limit && <div className="vb-error" role="alert">{limit === 'file'
      ? t('单个文件上限 ', 'File limit ') + projectLimits.fileBytes / 1024
      : t('工程上限 ', 'Project limit ') + projectLimits.bytes / 1024} KiB</div>}
  </>
}

export function ProjectFiles({ project, onChange, disabled }: Props) {
  useLocale()
  const [selected, select] = useState<string>()
  const [dialog, setDialog] = useState<'new' | 'rename' | 'settings'>()
  const path = selected && Object.hasOwn(project.files, selected) ? selected : project.entry
  const paths = Object.keys(project.files)
  const full = paths.length >= projectLimits.files
  const close = () => setDialog(undefined)
  useDirectoryBack(!!dialog, close)
  useEffect(() => {
    if (disabled) setDialog(undefined)
  }, [disabled])

  function apply(next: Project, current: string) {
    close()
    select(current)
    onChange(next)
  }

  return <div className="project-files">
    <div className="project-file-layout">
      <div className="project-file-browser">
        <div className="project-file-actions">
          <Button variant="ghost" disabled={disabled || full} onClick={() => setDialog('new')}>
            <Plus size={17} aria-hidden="true" />{t('新建文件', 'New file')}
          </Button>
          <IconButton disabled={disabled} aria-label={t('工程设置', 'Project settings')} onClick={() => setDialog('settings')}>
            <Settings2 aria-hidden="true" />
          </IconButton>
        </div>
        <Listbox aria-label={t('工程文件', 'Project files')} value={path} onValueChange={next => { if (next) select(next) }}>
          {paths.map(file => <ListboxItem key={file} value={file} label={file}>
            <FileText size={16} aria-hidden="true" /><bdi dir="ltr">{file}</bdi>
            {file === project.entry && <small>{t('入口', 'Entry')}</small>}
          </ListboxItem>)}
        </Listbox>
        {full && <small>{t('文件数量已达上限', 'File limit reached')}</small>}
      </div>
      <div className="project-file-editor">
        <div className="project-file-actions">
          <bdi dir="ltr" title={path}>{path}</bdi>
          <IconButton aria-label={t('重命名文件', 'Rename file')} disabled={disabled} onClick={() => setDialog('rename')}>
            <PencilLine aria-hidden="true" />
          </IconButton>
          <DeleteFile key={path} path={path} project={project} disabled={disabled} onChange={next => apply(next, next.entry)} />
        </div>
        <Source key={path} path={path} project={project} disabled={disabled} onChange={onChange} />
      </div>
    </div>
    {!disabled && dialog === 'settings' && <ProjectSettings project={project} close={close}
      onChange={next => apply(next, next.entry === project.entry ? path : next.entry)} />}
    {!disabled && (dialog === 'new' || dialog === 'rename') && <FileName project={project} close={close}
      previous={dialog === 'rename' ? path : undefined} onChange={apply} />}
  </div>
}
