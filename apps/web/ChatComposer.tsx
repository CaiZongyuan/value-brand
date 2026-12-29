import { useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react'
import { FileInput, FileInputDropzone, FileInputTrigger } from '@ui-sdk/react/file-input'
import {
  createTriggerMenuController, TriggerMenu, TriggerMenuContent, TriggerMenuEmpty,
  TriggerMenuInput, TriggerMenuItem, TriggerMenuList, TriggerMenuStatus, type TriggerMenuDataItem,
} from '@ui-sdk/react/trigger-menu'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import { AgentBar, isQueued } from '../../packages/agent-ui'
import { Companion } from '../../packages/companion'
import { ExecutionNote } from '../../packages/device-client'
import { Button, IconButton, Textarea } from '../../packages/ui/controls'
import {
  ArrowUp, AtSign, CalendarDays, Compass, FileText, HandHeart, LoaderCircle,
  MapPin, Paperclip, RefreshCcw, Reply, Square, UserRoundPlus, X,
} from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import type { useChatDraft } from './ChatDraft'
import { chatError, excerpt } from './ChatMessage'
import { byteLimit, exceedsLimits, fileDetails, fileLimit, fileTypes, imageFile, limits } from './attachmentFiles'
import { ReviewAttachments } from './ReviewAttachments'
import { VoiceRecorder } from './VoiceRecorder'

type Props = {
  draft: ReturnType<typeof useChatDraft>
  view: ViewProps
  room: Conversation
  names: Map<string, string>
  input: RefObject<HTMLTextAreaElement | null>
  replyTarget?: Message
  working?: Message
  controlling: boolean
  welcome: boolean
  personal: boolean
  loaded: boolean
  openGroup: () => void
  openHandoff: () => void
  onLastRun?: () => void
  conversationBar?: ReactNode
  stop: () => void
  send: () => Promise<void>
}

function greeting(name: string) {
  const hour = new Date().getHours()
  const hello = hour < 12 ? t('早上好', 'Good morning')
    : hour < 18 ? t('下午好', 'Good afternoon') : t('晚上好', 'Good evening')
  return hello + t('，', ', ') + name
}

function Prompts({ choose, hidden }: { choose: (value: string) => void; hidden: boolean }) {
  const prompts = [
    {
      Icon: MapPin, label: t('周末看展', 'Find an exhibit'),
      text: t('周末想和两位朋友一起看展，帮我看看有什么活动。', 'Find an exhibition for me and two friends this weekend.'),
    },
    {
      Icon: Compass, label: t('旅行灵感', 'Plan a trip'),
      text: t('帮我规划一次三天的京都旅行，每天只安排一两个地方。', 'Plan three days in Kyoto with just one or two stops each day.'),
    },
    {
      Icon: CalendarDays, label: t('持续关注', 'Set a reminder'),
      text: t('请每周一上午 9 点帮我关注新的艺术活动。', 'Look for new art events every Monday at 9 AM and let me know.'),
    },
  ]
  return (
    <div className="vb-prompts" inert={hidden}>
      {prompts.map(({ Icon, label, text }) => (
        <Button key={label} data-ui-round="" onClick={() => choose(text)}>
          <Icon size={16} />{label}
        </Button>
      ))}
    </div>
  )
}

export function ChatComposer({
  draft, view, room, names, input, replyTarget, working, controlling, welcome, personal,
  loaded, openGroup, openHandoff, onLastRun, conversationBar, stop, send,
}: Props) {
  const { state, edit, upload, dismissUpload } = draft
  const { text, mentions, attachments, replyTo, pending, uploading, uploadError, clientMessageId, sendError } = state
  const composing = useRef(false)
  const context = useRef<HTMLDivElement>(null)
  const [menu] = useState(() => createTriggerMenuController())
  const [review, setReview] = useState<File[]>()
  const group = room.kind === 'group'
  const invalidMention = mentions.some(id => !names.has(id))
  const missingReply = !!replyTo && !replyTarget
  const hasContent = !!text.trim() || !!attachments.length
  const activity = working
    ? !working.text || isQueued(working) || working.toolSteps?.some(step => step.status === 'running')
      ? 'thinking' : 'speaking'
    : pending ? 'thinking' : hasContent ? 'listening' : 'idle'
  const busy = !!pending || !!uploading || !!uploadError || !!review
  const full = attachments.length >= fileLimit
  const invalidFiles = exceedsLimits(attachments)
  const canSend = hasContent && !busy && !invalidMention && !missingReply && !invalidFiles
  const retry = !!clientMessageId && !pending
  useLayoutEffect(() => {
    if (context.current) context.current.scrollTop = context.current.scrollHeight
  }, [uploading, uploadError, pending, retry, attachments.length, mentions.length])
  const memberItems = room.members.filter(person => person.id !== view.user.id && !mentions.includes(person.id))
    .map(person => ({ value: person.id, label: names.get(person.id) + (person.kind === 'agent' ? ' · AI' : '') }))
  const label = t('输入消息', 'Message')
  const field = (
    <Textarea
      ref={input}
      autoResize
      rows={welcome ? 2 : 1}
      aria-label={label}
      readOnly={pending}
      value={text}
      placeholder={personal ? t('和 ', 'Ask ') + view.profile.assistant + t(' 聊聊…', ' anything…')
        : group ? t('输入消息，@ 提及助手', 'Message or @ an assistant') : t('输入消息…', 'Write a message…')}
      onValueChange={value => edit({ text: value })}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false }}
    />
  )
  function change(changes: Parameters<typeof edit>[0]) {
    edit(changes)
    input.current?.focus()
  }
  async function chooseMember() {
    const box = input.current
    if (!box) return
    const initial = box.value
    const marker = initial.slice(0, box.selectionStart) + '@' + initial.slice(box.selectionEnd)
    const result = await menu.open({ trigger: '@' })
    if (result.reason === 'escape-key' && input.current === box && box.value === marker) {
      edit({ text: initial })
    }
  }
  const addLabel = t('添加附件', 'Attach files')
  const count = (n: number) => n.toLocaleString(getLocale())
  return (
    <>
      {welcome && (
        <h1 className="vb-welcome">
          <Companion state={activity} fallback={<Bloom />} size={64} />
          <span>{room.kind === 'topic' ? room.title : greeting(view.profile.nickname || view.user.name)}</span>
        </h1>
      )}
      <form
        className="vb-compose"
        onInput={event => {
          const box = input.current
          if (group && box === event.target && !composing.current && box.value[box.selectionStart - 1] === '@') {
            menu.setOpen(true)
          }
        }}
        onSubmit={event => {
          event.preventDefault()
          if (!canSend || composing.current) return
          if (group) menu.close()
          if (!window.matchMedia('(pointer: coarse)').matches) input.current?.focus()
          void send()
        }}
        onKeyDown={event => {
          if (event.target !== input.current || event.defaultPrevented || event.key !== 'Enter' || event.shiftKey) return
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
          if (!event.ctrlKey && !event.metaKey && window.matchMedia('(pointer: coarse)').matches) return
          event.preventDefault()
          if (!event.repeat) event.currentTarget.requestSubmit()
        }}
      >
        <FileInput
          multiple
          value={[]}
          disabled={busy || full}
          accept={fileTypes}
          maxFiles={Math.max(1, fileLimit - attachments.length)}
          minSize={1}
          maxSize={byteLimit}
          onValueChange={files => {
            if (files.some(file => imageFile(file) || file.type.startsWith('audio/'))) setReview(files)
            else void upload(files)
          }}
          onReject={rejected => view.toast(rejected.some(item => item.reasons.includes('file-type'))
            ? t('支持的格式：', 'Supported formats: ') + fileTypes.replaceAll(',', ', ') : limits())}
        >
          <FileInputDropzone className="vb-compose-box" pasteTarget={() => input.current}>
            {conversationBar}
            {personal && <ExecutionNote room={room.id} retry={!!clientMessageId} target={state.execution} />}
            <div className="vb-compose-context" ref={context}>
              {replyTo && (
                <div className="vb-reply" data-missing={missingReply && loaded}>
                  <Reply size={16} />
                  <span>{replyTarget
                    ? t('回复 ', 'Reply to ') + (names.get(replyTarget.sender.id) ?? replyTarget.sender.name) + ' · ' + excerpt(replyTarget)
                    : loaded ? t('原消息不可用，请取消引用', 'Original unavailable. Remove this reply.') : t('加载引用中…', 'Loading reply…')}</span>
                  <IconButton aria-label={t('取消引用', 'Cancel reply')} disabled={pending} onClick={() => change({ replyTo: undefined })}>
                    <X size={16} />
                  </IconButton>
                </div>
              )}
              {(!!mentions.length || !!attachments.length) && (
                <div className="vb-chips">
                  {mentions.map(id => {
                    const name = names.get(id) ?? t('成员已离开', 'Member left')
                    return (
                      <Button key={id} variant="ghost" disabled={pending} data-missing={!names.has(id)}
                        aria-label={t('移除提及 ', 'Remove mention ') + name}
                        onClick={() => change({ mentions: mentions.filter(other => id !== other) })}>
                        <span>@{name}</span><X size={16} />
                      </Button>
                    )
                  })}
                  {attachments.map(file => (
                    <Button key={file.id} variant="ghost" disabled={pending}
                      aria-label={t('移除附件 ', 'Remove attachment ') + file.name}
                      onClick={() => change({ attachments: attachments.filter(other => file.id !== other.id) })}>
                      <FileText size={16} /><span>{file.name}<small>{fileDetails(file)}</small></span><X size={16} />
                    </Button>
                  ))}
                </div>
              )}
              {!!attachments.length && <div className="vb-attachment-limits" data-missing={invalidFiles}>
                {invalidFiles ? limits() : count(attachments.length) + ' / ' + fileLimit + t(' 个附件 · 每个上限 8 MiB', ' files · 8 MiB each')}
              </div>}
              {uploading && <div className="vb-compose-note" role="status">{t('正在上传 ', 'Uploading ')}{uploading}</div>}
              {uploadError && (
                <div className="vb-compose-note" role="alert">
                  <span>{uploadError.files[0].name} · {chatError(uploadError.reason)}</span>
                  <Button variant="ghost" onClick={() => upload(uploadError.files)}>{t('重试上传', 'Retry upload')}</Button>
                  <IconButton aria-label={t('移除上传失败的附件 ', 'Remove failed upload ') + uploadError.files[0].name}
                    onClick={dismissUpload}><X size={16} /></IconButton>
                </div>
              )}
              {pending && <div className="vb-compose-note" role="status">{t('正在发送…', 'Sending…')}</div>}
              {(retry || !!sendError) && (
                <div className="vb-compose-note" role="alert">
                  {sendError ? t('发送失败 · ', 'Send failed · ') + chatError(sendError) : t('尚未确认送达，可重试', 'Delivery unconfirmed. Retry to check.')}
                </div>
              )}
            </div>
            {group ? (
              <TriggerMenu
                controller={menu}
                autoHighlight={false}
                triggers={[{ char: '@', boundary: 'anywhere', items: memberItems, insert: () => '' }]}
                onSelect={id => edit({ mentions: [...mentions, id] })}
              >
                <TriggerMenuInput aria-label={label} render={field} />
                <TriggerMenuStatus className="vb-chat-sr">
                  {({ count: total }) => t(count(total) + ' 位成员，使用方向键选择', count(total) + ' matches. Use the arrow keys to select.')}
                </TriggerMenuStatus>
                <TriggerMenuContent className="vb-chooser" side="top" sideOffset={8} collisionPadding={12} anchor={input.current}>
                  <TriggerMenuEmpty>{t('没有匹配的成员', 'No matching members')}</TriggerMenuEmpty>
                  <TriggerMenuList>
                    {({ items }) => (items as TriggerMenuDataItem<string>[]).map(item => (
                      <TriggerMenuItem key={item.value} value={item.value} label={item.label}>{item.label}</TriggerMenuItem>
                    ))}
                  </TriggerMenuList>
                </TriggerMenuContent>
              </TriggerMenu>
            ) : personal ? (
              <div className="vb-draft-row">
                {!welcome && <Companion state={activity} fallback={null} />}
                {field}
              </div>
            ) : field}
            <div className="vb-composer-actions">
              <FileInputTrigger aria-label={addLabel} title={addLabel + ' · ' + limits()} data-ui-button="ghost" data-ui-icon="">
                {uploading ? <LoaderCircle className="vb-spin" /> : <Paperclip />}
              </FileInputTrigger>
              <VoiceRecorder disabled={busy || full} review={setReview} toast={view.toast} />
              {group && (
                <IconButton aria-label={t('提及成员', 'Mention someone')} disabled={pending}
                  onMouseDown={event => event.preventDefault()} onClick={() => { void chooseMember() }}>
                  <AtSign />
                </IconButton>
              )}
              {personal && (
                <IconButton aria-label={t('发起群聊', 'Start group chat')} onClick={openGroup}><UserRoundPlus /></IconButton>
              )}
              {personal && <AgentBar onLastRun={onLastRun} />}
              {personal && view.community && (
                <Button className="vb-consult" variant="ghost" aria-label={t('专属顾问', 'Advisor')} onClick={openHandoff}>
                  <HandHeart size={18} /><span>{t('专属顾问', 'Advisor')}</span>
                </Button>
              )}
              {working && !hasContent && !pending ? (
                <IconButton className="vb-submit" variant="primary" data-ui-round="" disabled={controlling}
                  onClick={stop} aria-label={t('停止生成', 'Stop generating')}>
                  <Square size={16} fill="currentColor" />
                </IconButton>
              ) : (
                <IconButton className="vb-submit" variant="primary" data-ui-round="" type="submit" disabled={!canSend}
                  onMouseDown={event => event.preventDefault()}
                  data-agent-confirm={t('将消息发送到当前对话', 'Send this message to the current conversation')}
                  aria-label={pending ? t('正在发送', 'Sending') : retry ? t('重试发送', 'Retry send') : t('发送', 'Send')}>
                  {pending ? <LoaderCircle className="vb-spin" /> : retry ? <RefreshCcw /> : <ArrowUp />}
                </IconButton>
              )}
            </div>
          </FileInputDropzone>
        </FileInput>
      </form>
      {review && <ReviewAttachments files={review} cancel={() => setReview(undefined)} confirm={files => {
        setReview(undefined)
        void upload(files)
      }} />}
      {welcome && (
        <Prompts hidden={!!text || !!attachments.length || !!uploading || !!uploadError} choose={text => change({ text })} />
      )}
    </>
  )
}
