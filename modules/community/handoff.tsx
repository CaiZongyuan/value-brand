import { useState } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import type { Attachment, Message, ViewProps } from '../../packages/contracts/index.ts'
import { Button, Textarea } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { Paperclip } from '../../packages/ui/icons'
import type { Person, ServicesPage, Share } from './model.ts'
import { CheckOption, Loading, Modal, SaveForm, uid, usePage } from './controls.tsx'
import { number } from './labels.tsx'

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

export function Transfer({ view, advisor, messages = [], initial = '', close, error, retry }: {
  view: ViewProps; advisor: Person | null; messages?: Message[]; initial?: string; close: () => void
  error?: Error; retry?: () => void
}) {
  const [summary, setSummary] = useState(initial)
  const [selection, setSelection] = useState(new Set<string>())
  const [preview, setPreview] = useState<{ share: Share; advisor: Person; id: string }>()
  const sent = messages.filter(item => item.status === 'sent')
  const own = sent.filter(item => item.sender.id === view.user.id)
  const assistant = sent.findLast(item => item.sender.id === 'agent:' + view.user.id && item.text.trim())
  const quotes = [...new Set(own.map(item => item.text).filter(text => text.trim() && text.length <= 2000))].reverse()
  const attachments = [...new Map(own.flatMap(item => item.attachments ?? []).map(file => [file.id, file])).values()]
  const selectedQuotes = quotes.filter(text => selection.has('text:' + text))
  const selectedFiles = attachments.filter(file => selection.has('file:' + file.id))
  const share = { summary: summary.trim(), quotes: selectedQuotes, attachments: selectedFiles }
  // Match the server's message envelope, including the separators and quote prefixes.
  const tooLong = ['服务请求', share.summary, ...selectedQuotes.map(quote => '引用：' + quote)].join('\n\n').length > 4000
  const invalid = !share.summary || summary.length > maxSummary || tooLong
  const warning = error && retry && <Loading error={error} retry={retry} />
  function include(key: string, full: boolean) {
    const checked = selection.has(key)
    return { checked, disabled: full && !checked, set: (checked: boolean) => {
      const next = new Set(selection)
      if (checked) next.add(key)
      else next.delete(key)
      setSelection(next)
    } }
  }
  if (!advisor) return <Modal title={t('专属顾问', 'Personal advisor')} close={close}>
    {warning}<p>{t('暂未分配顾问，请联系社群管理员。', 'Contact a community administrator to get an advisor.')}</p>
  </Modal>
  const changed = preview && (preview.advisor.id !== advisor.id || preview.advisor.name !== advisor.name ||
    JSON.stringify(preview.share) !== JSON.stringify(share))
  if (preview && !changed) {
    const quoteCount = selectedQuotes.length
    const fileCount = selectedFiles.length
    return <SaveForm key="preview" view={view} path="/requests" title={t('确认转交', 'Review request')}
      description={t('收件人 · ' + advisor.name + '（专属顾问）', 'To ' + advisor.name + ' · Personal advisor')}
      label={t('确认转交给顾问', 'Send to advisor')} success={t('已转交，可在「我的服务」查看进度', 'Sent. Track progress in My requests.')}
      value={() => ({ ...preview.share, id: preview.id, advisorId: preview.advisor.id, confirmed: true })}
      done={close} cancel={() => setPreview(undefined)}>
      {warning}
      <p className="cm-meta">{t(
        number(quoteCount) + ' 条引用 · ' + number(fileCount) + ' 个附件。以下内容将发至你与顾问的私聊。',
        number(quoteCount) + (quoteCount === 1 ? ' quote' : ' quotes') + ' · ' + number(fileCount) +
          (fileCount === 1 ? ' attachment. ' : ' attachments. ') + 'Only the content below goes to your private chat.',
      )}</p>
      <SharedContent share={preview.share} />
    </SaveForm>
  }
  return <Modal key="edit" title={t('向顾问提交需求', 'Request assistance')} close={close}
    description={t('专属顾问 · ', 'Personal advisor · ') + advisor.name}
    onSubmit={event => {
      event.preventDefault()
      if (!invalid) setPreview({ id: uid(), advisor, share })
    }} actions={<>
      {tooLong && <p role="alert">{t('转交内容较长，请精简摘要或减少引用。', 'Shorten the summary or remove some quotes.')}</p>}
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" type="submit" disabled={invalid}>{t('预览转交内容', 'Review request')}</Button>
    </>}>
    {warning}
    {changed && <p role="alert">{t('收件人或转交内容已变化，请重新预览。', 'The recipient or content changed. Review the request again.')}</p>}
    <Field className="cm-field" invalid={summary.length > maxSummary || (!!summary && !share.summary) || undefined}>
      <FieldLabel>{t('需求摘要', 'Request summary')}</FieldLabel>
      <Textarea rows={4} value={summary} onValueChange={setSummary} maxLength={maxSummary} required
        placeholder={t('例如，周六下午三人看展，需要无障碍通道。', 'Three visitors on Saturday afternoon. We need step-free access.')} />
      <FieldError>{t('请填写有效的需求摘要。', 'Enter a valid summary.')}</FieldError>
      <FieldDescription className="cm-meta cm-count">{number(summary.length)} / {number(maxSummary)}</FieldDescription>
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
  return <Transfer view={props} advisor={data.member.advisor} close={props.onClose} error={error} retry={retry}
    messages={props.messages.filter(item => item.conversationId === props.roomId)} />
}

export function Handoff(props: HandoffProps) {
  if (!props.community) return null
  return <SessionHandoff key={props.user.id + ':' + props.roomId} {...props} />
}
