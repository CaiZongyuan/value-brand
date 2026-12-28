import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@ui-sdk/react/dialog'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { Textarea } from '@ui-sdk/react/textarea'
import { NumberInput, NumberInputControl, NumberInputDecrement, NumberInputGroup, NumberInputIncrement } from '@ui-sdk/react/number-input'
import { ChevronDown, Minus, Plus, X } from 'lucide-react'
import { jsonPost, type Conversation, type ViewProps } from '../../packages/contracts/index.ts'

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20)}`
}

export function usePage<T>({ api, revision }: ViewProps, path: string) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    api<T>(path).then(result => {
      if (!live) return
      setData(result)
      setError('')
    }).catch(error => { if (live) setError(error.message) })
    return () => { live = false }
  }, [api, revision, path])
  return { data, error }
}

export function Loading({ error, retry }: { error: string; retry: () => void }) {
  if (!error) return <p className="cm-meta" role="status">正在读取社群资料…</p>
  return <div className="cm-row"><p role="alert">{error}</p><Button className="cm-btn" onClick={retry}>重试</Button></div>
}

export async function chat(view: ViewProps, peerId?: string, prompt?: string) {
  try {
    const body = peerId ? { kind: 'direct', peerId } : { kind: 'ops' }
    const room = await view.api<Conversation>('/api/conversations', jsonPost(body))
    if (prompt) await view.api('/api/conversations/' + encodeURIComponent(room.id) + '/messages',
      jsonPost({ text: prompt, clientMessageId: uid() }))
    view.openRoom(room.id)
  } catch (error) {
    view.toast((error as Error).message)
  }
}

export function Modal({ title, description, close, children }: {
  title: string; description?: string; close: () => void; children: ReactNode
}) {
  return <Dialog defaultOpen onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="cm-dialog cm-scope">
      <div className="cm-between">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose aria-label="关闭窗口" className="cm-btn cm-quiet"><X size={20} aria-hidden="true" /></DialogClose>
      </div>
      {description && <DialogDescription className="cm-meta">{description}</DialogDescription>}
      {children}
    </DialogContent>
  </Dialog>
}

export function SaveForm({ view, path, value, done, success, label, children, cancel }: {
  view: ViewProps; path: string; value: (form: FormData) => unknown; done: () => void; success: string
  label: string; children: ReactNode; cancel?: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  return <form className="cm-stack" onSubmit={async e => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    setError('')
    try {
      const body = value(new FormData(e.currentTarget))
      await view.api('/api/community' + path, jsonPost(body))
      done()
      view.refresh()
      view.toast(success)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }}>
    {children}
    {error && <p role="alert">{error}</p>}
    <div className="cm-actions">
      <Button className="cm-btn cm-quiet" disabled={saving} onClick={cancel ?? done}>{cancel ? '返回修改' : '取消'}</Button>
      <Button className="cm-btn cm-primary" type="submit" data-agent-confirm={label} disabled={saving}>{saving ? '提交中…' : label}</Button>
    </div>
  </form>
}

export function TextField({ label, name, initial, max = 80, multiline, placeholder, optional, rows = 5 }: {
  label: string; name: string; initial?: string; max?: number; multiline?: boolean; placeholder?: string; optional?: boolean; rows?: number
}) {
  const attrs = { name, required: !optional, className: 'cm-input', defaultValue: initial, maxLength: max, placeholder }
  return <Field className="cm-field"><FieldLabel>{label}</FieldLabel>
    {multiline ? <Textarea rows={rows} {...attrs} /> : <Input {...attrs} />}
  </Field>
}

export function Quantity({ label, initial, max, min = 0 }: {
  label: string; initial: number | null; max: number; min?: number
}) {
  return <Field className="cm-field"><FieldLabel>{label}</FieldLabel>
    <NumberInput name="quantity" defaultValue={initial} min={min} max={max} required locale="zh-CN">
      <NumberInputGroup className="cm-stepper">
        <NumberInputDecrement className="cm-btn cm-quiet" aria-label="减少"><Minus size={16} /></NumberInputDecrement>
        <NumberInputControl />
        <NumberInputIncrement className="cm-btn cm-quiet" aria-label="增加"><Plus size={16} /></NumberInputIncrement>
      </NumberInputGroup>
    </NumberInput>
  </Field>
}

export function Choice({ label, name, options, initial, value, change }: {
  label: string; name: string; options: [string, string][]; initial?: string; value?: string; change?: (value: string) => void
}) {
  return <Field className="cm-field"><FieldLabel>{label}</FieldLabel>
    <Select name={name} defaultValue={initial} value={value} required placeholder="请选择" items={options.map(([value, label]) => ({ value, label }))}
      onValueChange={value => { if (value !== null) change?.(value) }}>
      <SelectTrigger className="cm-input cm-between"><SelectValue /><ChevronDown size={16} aria-hidden="true" /></SelectTrigger>
      <SelectContent className="cm-dropdown">
        {options.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
      </SelectContent>
    </Select>
  </Field>
}
