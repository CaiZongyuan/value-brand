import { useRef, useState } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { jsonPost, type Attachment, type Message, type ViewProps } from '../../packages/contracts/index.ts'
import { Button, Textarea } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { Check, MessageCircle, Paperclip, UserRound } from '../../packages/ui/icons'
import type { Person, ServicesPage, Share, Ticket } from './model.ts'
import { CheckOption, Loading, Modal, uid, usePage } from './controls.tsx'
import { errorMessage, number, statusLabel } from './labels.tsx'

function fileSize(file: Attachment) {
  return number(Math.ceil(file.size / 1024)) + ' KB'
}

export function SharedContent({ share }: { share: Share }) {
  return <div className="cm-share">
    <p>{share.summary}</p>
    {share.quotes.map(quote => <blockquote key={quote}>{quote}</blockquote>)}
    {share.attachments.map(item => <div className="cm-file" key={item.id}>
      <Paperclip size={16} aria-hidden="true" /><span>{item.name}</span><span className="cm-meta">{fileSize(item)}</span>
    </div>)}
  </div>
}

const maxQuotes = 8
const maxFiles = 5
const maxSummary = 1200

type Preview = { share: Share; advisor: Person; id: string }
type TransferState =
  | { step: 'edit'; changed?: boolean; error?: Error }
  | { step: 'review'; preview: Preview; error?: Error }
  | { step: 'sending'; preview: Preview }
  | { step: 'sent'; preview: Preview; roomId: string }

function Recipient({ advisor, sent = false }: { advisor: Person; sent?: boolean }) {
  const Icon = sent ? Check : UserRound
  return <span className="cm-recipient" data-sent={sent || undefined}>
    <Icon size={20} aria-hidden="true" />
    <span>
      <strong>{sent ? t('已转交给' + advisor.name, 'Sent to ' + advisor.name) : t('收件人 · ' + advisor.name, 'To ' + advisor.name)}</strong>
      {t('专属顾问 · 一对一私聊', 'Personal advisor · Private chat')}
    </span>
  </span>
}

function itemCount({ quotes, attachments }: Share) {
  const count = number(quotes.length)
  const files = number(attachments.length)
  return t(count + ' 条引用 · ' + files + ' 个附件',
    count + (quotes.length === 1 ? ' quote' : ' quotes') + ' · ' + files + (attachments.length === 1 ? ' attachment' : ' attachments'))
}

export function Transfer({ view, advisor, tickets, messages = [], initial = '', close, error, retry }: {
  view: ViewProps; advisor: Person | null; tickets?: Ticket[]; messages?: Message[]; initial?: string; close: () => void
  error?: Error; retry?: () => void
}) {
  const [summary, setSummary] = useState(initial)
  const [selection, setSelection] = useState(new Set<string>())
  const [state, setState] = useState<TransferState>({ step: 'edit' })
  const submitting = useRef(false)
  const sent = messages.filter(item => item.status === 'sent')
  const own = sent.filter(item => item.sender.id === view.user.id)
  const assistant = sent.findLast(item => item.sender.id === 'agent:' + view.user.id && item.text.trim())
  const quotes = [...new Set(own.map(item => item.text).filter(text => text.trim() && text.length <= 2000))].reverse()
  const attachments = [...new Map(own.flatMap(item => item.attachments ?? []).map(file => [file.id, file])).values()]
  const selectedQuotes = quotes.filter(text => selection.has('text:' + text))
  const selectedFiles = attachments.filter(file => selection.has('file:' + file.id))
    .map(({ id, name, mime, size }) => ({ id, name, mime, size }))
  const share = { summary: summary.trim(), quotes: selectedQuotes, attachments: selectedFiles }
  // Match the server's message envelope, including the separators and quote prefixes.
  const tooLong = ['服务请求', share.summary, ...selectedQuotes.map(quote => '引用：' + quote)].join('\n\n').length > 4000
  const invalid = !share.summary || summary.length > maxSummary || tooLong
  const warning = error && retry && <Loading error={error} retry={retry} />

  async function send(preview: Preview) {
    if (submitting.current) return
    submitting.current = true
    setState({ step: 'sending', preview })
    try {
      const result = await view.api<Pick<Ticket, 'id' | 'roomId'>>('/api/community/requests', jsonPost({
        ...preview.share, id: preview.id, advisorId: preview.advisor.id, confirmed: true,
      }))
      if (result.id !== preview.id || !result.roomId) throw new Error()
      setState({ step: 'sent', preview, roomId: result.roomId })
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error()
      if ('status' in error && error.status === 409) setState({ step: 'edit', error })
      else setState({ step: 'review', preview, error })
    } finally {
      submitting.current = false
      view.refresh()
    }
  }

  function include(key: string, full: boolean) {
    const checked = selection.has(key)
    return { checked, disabled: full && !checked, set: (checked: boolean) => {
      const next = new Set(selection)
      if (checked) next.add(key)
      else next.delete(key)
      setSelection(next)
    } }
  }
  if (state.step !== 'edit') {
    const { preview } = state
    const ticket = tickets?.find(item => item.id === preview.id)
    const roomId = state.step === 'sent' ? state.roomId : ticket?.roomId
    const sending = state.step === 'sending'
    if (!roomId && !sending && (preview.advisor.id !== advisor?.id || preview.advisor.name !== advisor.name ||
        JSON.stringify(preview.share) !== JSON.stringify(share))) {
      setState({ step: 'edit', changed: true })
      return null
    }
    const failure = state.step === 'review' && state.error
    const status = failure && 'status' in failure ? Number(failure.status) : 0
    const uncertain = failure && (!status || status >= 500)
    const count = itemCount(preview.share)
    const confirm = t('确认转交给顾问', 'Send to advisor')
    return <Modal className="cm-handoff" step={roomId ? 'sent' : 'review'} close={close} busy={sending}
      title={roomId ? t('转交成功', 'Request sent') : t('确认转交', 'Review request')}
      description={<Recipient advisor={preview.advisor} sent={!!roomId} />}
      actions={roomId ? <>
        <Button key="done" variant="ghost" onClick={close}>{t('完成', 'Done')}</Button>
        <Button key="chat" variant="primary" onClick={() => { close(); view.openRoom(roomId) }}>
          <MessageCircle size={16} aria-hidden="true" />{t('打开顾问私聊', 'Open advisor chat')}
        </Button>
      </> : <>
        {failure && <p role="alert">{uncertain ? t('尚未收到回执，可重试同一份转交。',
          'Delivery is unconfirmed. Retry this same request.') : errorMessage(failure)}</p>}
        <Button key="back" variant="ghost" disabled={sending} onClick={uncertain ? close : () => setState({ step: 'edit' })}>
          {uncertain ? t('稍后核对', 'Check later') : t('返回修改', 'Back to edit')}
        </Button>
        <Button key="send" variant="primary" disabled={sending} data-agent-confirm={[confirm, preview.advisor.name, count].join(' · ')}
          onClick={() => send(preview)}>
          {sending ? t('转交中…', 'Sending…') : uncertain ? t('重试转交', 'Retry delivery') : confirm}
        </Button>
      </>}>
      {warning}
      {roomId && <div className="cm-progress" role="status" aria-label={t('服务进度', 'Request status')}>
        {ticket && <span className="cm-status" data-status={ticket.status}>{statusLabel(ticket.status)}</span>}
        <p>{t('可在「服务 → 我的服务」查看处理进度。', 'Track progress in Services → My requests.')}</p>
      </div>}
      <div className="cm-receipt">
        <div className="cm-between"><strong>{t('需求摘要', 'Request summary')}</strong><span className="cm-meta">{count}</span></div>
        <SharedContent share={preview.share} />
      </div>
      {!roomId && <p className="cm-meta">{t('只发送以上内容。后续消息由你另行选择。',
        'Only these items will be sent. Choose later messages separately.')}</p>}
    </Modal>
  }
  if (!advisor) return <Modal title={t('专属顾问', 'Personal advisor')} close={close}>
    {warning}<p>{t('暂未分配顾问，请联系社群管理员。', 'Contact a community administrator to get an advisor.')}</p>
  </Modal>
  return <Modal className="cm-handoff" step="edit" title={t('向顾问提交需求', 'Request assistance')} close={close}
    description={<Recipient advisor={advisor} />}
    onSubmit={event => {
      event.preventDefault()
      if (!invalid) setState({ step: 'review', preview: { id: uid(), advisor, share } })
    }} actions={<>
      {tooLong && <p role="alert">{t('转交内容较长，请精简摘要或减少引用。', 'Shorten the summary or remove some quotes.')}</p>}
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" type="submit" disabled={invalid}>{t('预览转交内容', 'Review request')}</Button>
    </>}>
    {warning}
    {state.changed && <p role="alert">{t('收件人或转交内容已变化，请重新预览。', 'The recipient or content changed. Review the request again.')}</p>}
    {state.error && <p role="alert">{errorMessage(state.error)}</p>}
    <Field className="cm-field" invalid={summary.length > maxSummary || (!!summary && !share.summary) || undefined}>
      <div className="cm-between">
        <FieldLabel>{t('需求摘要', 'Request summary')}</FieldLabel>
        <FieldDescription className="cm-meta cm-count">{number(summary.length)} / {number(maxSummary)}</FieldDescription>
      </div>
      <Textarea rows={4} value={summary} onValueChange={setSummary} maxLength={maxSummary} required
        placeholder={t('例如，周六下午三人看展，需要无障碍通道。', 'Three visitors on Saturday afternoon. We need step-free access.')} />
      <FieldError>{t('请填写有效的需求摘要。', 'Enter a valid summary.')}</FieldError>
    </Field>
    {assistant && assistant.text.length <= maxSummary && <Button variant="plain" className="cm-link" onClick={() => setSummary(assistant.text)}>
      {t('使用助手上一条回复', 'Use the last assistant reply')}
    </Button>}
    <p className="cm-meta">{t('只分享确认的摘要、引用与附件。后续消息由你另行选择。',
      'Only the summary and items you confirm are shared. Choose later messages separately.')}</p>
    {quotes.length > 0 && <fieldset className="cm-options" data-agent-hidden="">
      <legend>{t('选择引用我的消息', 'Quote my messages')} · {number(selectedQuotes.length)} / {number(maxQuotes)}</legend>
      {quotes.map(text => <CheckOption key={text} text={text} {...include('text:' + text, selectedQuotes.length >= maxQuotes)} />)}
    </fieldset>}
    {attachments.length > 0 && <fieldset className="cm-options" data-agent-hidden="">
      <legend>{t('选择随附文件', 'Attach files')} · {number(selectedFiles.length)} / {number(maxFiles)}</legend>
      {attachments.map(file => <CheckOption key={file.id} text={file.name} size={fileSize(file)}
        {...include('file:' + file.id, selectedFiles.length >= maxFiles)} />)}
    </fieldset>}
  </Modal>
}

type HandoffProps = ViewProps & { roomId: string; messages: Message[]; onClose: () => void }
function SessionHandoff(props: HandoffProps) {
  const { data, error, retry } = usePage<ServicesPage>(props, '/api/community')
  if (!data) return <Modal title={t('专属顾问', 'Personal advisor')} close={props.onClose}>
    <Loading error={error} retry={retry} />
  </Modal>
  return <Transfer view={props} advisor={data.member.advisor} tickets={data.tickets} close={props.onClose} error={error} retry={retry}
    messages={props.messages.filter(item => item.conversationId === props.roomId)} />
}

export function Handoff(props: HandoffProps) {
  if (!props.community) return null
  return <SessionHandoff key={props.user.id + ':' + props.roomId} {...props} />
}
