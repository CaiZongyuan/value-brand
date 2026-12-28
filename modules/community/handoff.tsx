import { useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Textarea } from '@ui-sdk/react/textarea'
import { Check, Paperclip } from 'lucide-react'
import type { Message, ViewProps } from '../../packages/contracts/index.ts'
import type { Person, ServicesPage, Share } from './model.ts'
import { Loading, Modal, SaveForm, uid, usePage } from './controls.tsx'

export function SharedContent({ share }: { share: Share }) {
  return <div className="cm-share">
    <p>{share.summary}</p>
    {share.quotes.map(quote => <blockquote key={quote}>{quote}</blockquote>)}
    {share.attachments.map(item => <div className="cm-row" key={item.id}>
      <Paperclip size={15} aria-hidden="true" />{item.name} · {Math.ceil(item.size / 1024)} KB
    </div>)}
  </div>
}

function Include({ text, checked, set }: { text: string; checked: boolean; set: (checked: boolean) => void }) {
  return <label className="cm-option">
    <Checkbox className="cm-check" checked={checked} onCheckedChange={value => set(value === true)}>
      <CheckboxIndicator><Check size={14} aria-hidden="true" /></CheckboxIndicator>
    </Checkbox>
    <span>{text}</span>
  </label>
}

export function Transfer({ view, advisor, messages = [], initial = '', close }: {
  view: ViewProps; advisor: Person | null; messages?: Message[]; initial?: string; close: () => void
}) {
  const [summary, setSummary] = useState(initial)
  const [selection, setSelection] = useState(new Set<string>())
  const [preview, setPreview] = useState<{ share: Share; advisor: Person; id: string }>()
  const sent = messages.filter(item => item.status === 'sent')
  const own = sent.filter(item => item.sender.id === view.user.id)
  const assistant = sent.findLast(item => item.sender.id === 'agent:' + view.user.id && item.text.trim())
  const quotes = [...new Set(own.map(item => item.text).filter(text => text.trim() && text.length <= 2000))].reverse()
  const attachments = [...new Map(own.flatMap(item => item.attachments ?? []).map(file => [file.id, file])).values()]
  function include(key: string) {
    return { checked: selection.has(key), set: (checked: boolean) => {
      const next = new Set(selection)
      if (checked) next.add(key)
      else next.delete(key)
      setSelection(next)
    } }
  }
  if (!advisor) return <Modal title="专属顾问" close={close}><p>暂未分配顾问，请联系社群管理员。</p></Modal>
  if (preview) return <Modal key="preview" title="确认转交" close={close} description={`收件人 · ${preview.advisor.name}（专属顾问）`}>
    <SaveForm view={view} path="/requests" label="确认转交给顾问" success="已转交，可在「我的服务」查看进度"
      value={() => ({ ...preview.share, id: preview.id, advisorId: preview.advisor.id, confirmed: true })}
      done={close} cancel={() => setPreview(undefined)}>
      <SharedContent share={preview.share} />
      <p className="cm-meta">{preview.share.quotes.length} 条引用 · {preview.share.attachments.length} 个附件。以上内容将发至你与顾问的私聊。</p>
    </SaveForm>
  </Modal>
  return <Modal key="edit" title="向顾问提交需求" close={close} description={`专属顾问 · ${advisor.name}`}>
    <form className="cm-stack" onSubmit={e => {
      e.preventDefault()
      if (!summary.trim()) return
      setPreview({ id: uid(), advisor, share: {
        summary: summary.trim(), quotes: quotes.filter(text => selection.has('text:' + text)),
        attachments: attachments.filter(file => selection.has('file:' + file.id)),
      } })
    }}>
      <Field className="cm-field">
        <FieldLabel>需求摘要</FieldLabel>
        <Textarea className="cm-input" rows={4} value={summary} onValueChange={setSummary} maxLength={1200} required
          placeholder="例如，周六下午三人看展，需要无障碍通道。" />
      </Field>
      {assistant && assistant.text.length <= 1200 && <Button className="cm-link" onClick={() => setSummary(assistant.text)}>使用助手上一条回复</Button>}
      {quotes.length > 0 && <fieldset className="cm-options" data-agent-hidden="">
        <legend>选择引用我的消息</legend>
        {quotes.map(text => <Include key={text} text={text} {...include('text:' + text)} />)}
      </fieldset>}
      {attachments.length > 0 && <fieldset className="cm-options" data-agent-hidden="">
        <legend>选择随附文件</legend>
        {attachments.map(file => <Include key={file.id} text={file.name} {...include('file:' + file.id)} />)}
      </fieldset>}
      <p className="cm-meta">只分享确认的摘要、引用与附件。后续消息由你另行选择。</p>
      <div className="cm-actions">
        <Button className="cm-btn cm-quiet" onClick={close}>取消</Button>
        <Button className="cm-btn cm-primary" type="submit" disabled={!summary.trim()}>预览转交内容</Button>
      </div>
    </form>
  </Modal>
}

type HandoffProps = ViewProps & { roomId: string; messages: Message[]; onClose: () => void }
function SessionHandoff(props: HandoffProps) {
  const { data, error } = usePage<ServicesPage>(props, '/api/community')
  if (error || !data) return <Modal title="专属顾问" close={props.onClose}><Loading error={error} retry={props.refresh} /></Modal>
  return <Transfer view={props} advisor={data.member.advisor} close={props.onClose}
    messages={props.messages.filter(item => item.conversationId === props.roomId)} />
}

export function Handoff(props: HandoffProps) {
  if (!props.community) return null
  return <SessionHandoff key={props.user.id + ':' + props.roomId} {...props} />
}
