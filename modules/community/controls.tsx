import { useEffect, useRef, useState, type ReactNode, type SubmitEventHandler } from 'react'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import {
  Select, SelectContent, SelectEmpty, SelectInput, SelectItem, SelectItemIndicator, SelectList, SelectTrigger, SelectValue,
} from '@ui-sdk/react/select'
import { NumberInput, NumberInputControl, NumberInputDecrement, NumberInputGroup, NumberInputIncrement } from '@ui-sdk/react/number-input'
import { jsonPost, type Conversation, type ViewProps } from '../../packages/contracts/index.ts'
import {
  Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, IconButton, Input, Textarea,
} from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Check, ChevronDown, Minus, Plus, RefreshCw, X } from '../../packages/ui/icons'
import { errorMessage, number } from './labels.tsx'

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20)}`
}

export function usePage<T>({ api, revision }: ViewProps, path: string) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<Error>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setError(undefined)
    api<T>(path).then(result => {
      if (live) setData(result)
    }).catch(error => {
      if (!live) return
      if ([401, 403, 404].includes(error?.status)) setData(undefined)
      setError(error instanceof Error ? error : new Error())
    })
    return () => { live = false }
  }, [api, revision, path, attempt])
  return { data, error, retry: () => setAttempt(value => value + 1) }
}

export function Loading({ error, retry }: { error?: Error; retry: () => void }) {
  if (!error) return <p className="cm-meta" role="status">{t('正在读取社群资料…', 'Loading community data…')}</p>
  return <div className="cm-row cm-error">
    <p role="alert">{errorMessage(error)}</p>
    <Button onClick={retry}><RefreshCw size={16} aria-hidden="true" />{t('重试', 'Retry')}</Button>
  </div>
}

export function CheckOption({ text, size, checked, disabled, set }: {
  text: string; size?: string; checked: boolean; disabled?: boolean; set: (checked: boolean) => void
}) {
  return <label className="cm-option">
    <Checkbox className="cm-check" checked={checked} disabled={disabled} onCheckedChange={value => set(value === true)}>
      <CheckboxIndicator><Check size={16} aria-hidden="true" /></CheckboxIndicator>
    </Checkbox>
    <span>{text}</span>
    {size && <span aria-hidden="true" className="cm-meta">{size}</span>}
  </label>
}

export function LongText({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false)
  if (text.length <= 180 && text.split('\n').length <= 5) return <p>{text}</p>
  const action = open ? t('收起', 'Show less') : t('展开全文', 'Read more')
  return <Collapsible className="cm-long" open={open} onOpenChange={setOpen}>
    {!open && <p>{text}</p>}
    <CollapsibleTrigger className="cm-link" aria-label={action + ' · ' + label}>
      {action}<ChevronDown size={16} aria-hidden="true" />
    </CollapsibleTrigger>
    <CollapsiblePanel><p>{text}</p></CollapsiblePanel>
  </Collapsible>
}

export async function chat(view: ViewProps, peerId?: string, prompt?: string) {
  try {
    const body = peerId ? { kind: 'direct', peerId } : { kind: 'ops' }
    const room = await view.api<Conversation>('/api/conversations', jsonPost(body))
    if (prompt) await view.api('/api/conversations/' + encodeURIComponent(room.id) + '/messages',
      jsonPost({ text: prompt, clientMessageId: uid() }))
    view.openRoom(room.id)
  } catch (error) {
    view.toast(errorMessage(error))
  }
}

type ModalProps = {
  title: string
  description?: ReactNode
  className?: string
  step?: string
  close: () => void
  children: ReactNode
  actions?: ReactNode
  busy?: boolean
  onSubmit?: SubmitEventHandler<HTMLFormElement>
}

export function Modal({ title, description, className = '', step, close, children, actions, busy, onSubmit }: ModalProps) {
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (step) content.current?.focus({ preventScroll: true })
  }, [step])
  const body = <div key={step} className="vb-modal-body cm-stack">
    {description && <DialogDescription className="cm-meta">{description}</DialogDescription>}
    {children}
  </div>
  const footer = actions && <div className="cm-actions">{actions}</div>
  return <Dialog defaultOpen dismissible={!busy} onOpenChange={open => { if (!open) close() }}>
    <DialogBackdrop className="vb-overlay" />
    <DialogContent ref={content} className={'vb-modal cm-scope ' + className} initialFocus="content">
      <div className="vb-modal-title">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose disabled={busy} render={<IconButton aria-label={t('关闭窗口', 'Close dialog')} />}>
          <X aria-hidden="true" />
        </DialogClose>
      </div>
      {onSubmit ? <form className="cm-form" onSubmit={onSubmit} aria-busy={busy}>
        {body}
        {footer}
      </form> : <>{body}{footer}</>}
    </DialogContent>
  </Dialog>
}

type SaveProps = Pick<ModalProps, 'title' | 'description' | 'children'> & {
  view: ViewProps
  path: string
  value: (form: FormData) => unknown
  done: () => void
  success: string
  label: string
  cancel?: () => void
  danger?: boolean
  disabled?: boolean
}

export function SaveForm({ title, description, view, path, value, done, success, label, children, cancel, danger, disabled }: SaveProps) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Error>()
  const submit: SubmitEventHandler<HTMLFormElement> = async event => {
    event.preventDefault()
    if (saving || disabled) return
    setSaving(true)
    setError(undefined)
    try {
      const body = value(new FormData(event.currentTarget))
      await view.api('/api/community' + path, jsonPost(body))
      done()
      view.refresh()
      view.toast(success)
    } catch (error) {
      setError(error instanceof Error ? error : new Error())
      if (error instanceof Error && 'status' in error && error.status === 409) view.refresh()
    } finally {
      setSaving(false)
    }
  }
  return <Modal title={title} description={description} close={done} busy={saving} onSubmit={submit} actions={<>
    {error && <p role="alert">{errorMessage(error)}</p>}
    <Button variant="ghost" disabled={saving} onClick={cancel ?? done}>
      {cancel ? t('返回修改', 'Back to edit') : t('取消', 'Cancel')}
    </Button>
    <Button variant={danger ? 'danger' : 'primary'} type="submit" data-agent-confirm={label} disabled={saving || disabled}>
      {saving ? t('提交中…', 'Submitting…') : label}
    </Button>
  </>}>{children}</Modal>
}

export function TextField({ label, name, initial = '', max = 80, multiline, placeholder, optional, rows = 5, validate, type, change }: {
  label: string; name: string; initial?: string; max?: number; multiline?: boolean; placeholder?: string; optional?: boolean
  rows?: number; validate?: (value: string) => string; type?: 'datetime-local'; change?: (value: string) => void
}) {
  const [value, setValue] = useState(initial)
  let error = validate?.(value) ?? ''
  if (!optional && value && !value.trim()) error = t('请填写有效内容。', 'Enter more than spaces.')
  if (value.length > max) error = t('最多 ' + number(max) + ' 个字符。', 'Use up to ' + number(max) + ' characters.')
  const attrs = {
    name, required: !optional, value, maxLength: max, placeholder,
    onValueChange: (next: string) => {
      setValue(next)
      change?.(next)
    },
    ref: (field: HTMLInputElement | HTMLTextAreaElement | null) => { field?.setCustomValidity(error) },
  }
  return <Field className="cm-field" invalid={error ? true : undefined}>
    <FieldLabel>{label}</FieldLabel>
    {multiline ? <Textarea rows={rows} {...attrs} /> : <Input type={type} {...attrs} />}
    <FieldError match="valueMissing">{t('请填写此项。', 'This field is required.')}</FieldError>
    {error && <FieldError match>{error}</FieldError>}
  </Field>
}

export function Quantity({ label, initial, max, min = 0, change }: {
  label: string; initial: number | null; max: number; min?: number; change?: (value: number | null) => void
}) {
  return <Field className="cm-field"><FieldLabel>{label}</FieldLabel>
    <NumberInput name="quantity" defaultValue={initial} onValueChange={change} min={min} max={max} smallStep={1} required locale={getLocale()}>
      <NumberInputGroup className="cm-stepper">
        <NumberInputDecrement aria-label={t('减少', 'Decrease')}><Minus size={16} aria-hidden="true" /></NumberInputDecrement>
        <NumberInputControl />
        <NumberInputIncrement aria-label={t('增加', 'Increase')}><Plus size={16} aria-hidden="true" /></NumberInputIncrement>
      </NumberInputGroup>
    </NumberInput>
    <FieldError>{t('请输入 ' + number(min) + ' 至 ' + number(max) + ' 的整数。',
      'Enter a whole number from ' + number(min) + ' to ' + number(max) + '.')}</FieldError>
  </Field>
}

export function Choice({ label, name, options, initial, value, change }: {
  label: string; name: string; options: [string, string][]; initial?: string; value?: string; change?: (value: string) => void
}) {
  return <Field className="cm-field"><FieldLabel>{label}</FieldLabel>
    <Select name={name} defaultValue={initial} value={value} required placeholder={t('请选择', 'Select an option')}
      items={options.map(([value, label]) => ({ value, label }))}
      onValueChange={value => { if (value !== null) change?.(value) }}>
      <SelectTrigger className="cm-select"><SelectValue /><ChevronDown size={16} aria-hidden="true" /></SelectTrigger>
      <SelectContent className="cm-dropdown">
        {options.length > 8 && <SelectInput aria-label={t('搜索', 'Search') + ' · ' + label} placeholder={t('搜索…', 'Search…')} />}
        <SelectEmpty>{t('没有匹配的选项', 'No matching options')}</SelectEmpty>
        <SelectList>
          {options.map(([value, label]) => <SelectItem key={value} value={value} label={label}>
            <span>{label}</span>
            <SelectItemIndicator><Check size={16} aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>)}
        </SelectList>
      </SelectContent>
    </Select>
    <FieldError>{t('请选择一项。', 'Choose an option.')}</FieldError>
  </Field>
}
