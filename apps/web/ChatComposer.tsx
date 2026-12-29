import { useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react'
import { createFileInputController, FileInput, FileInputDropzone, FileInputTrigger } from '@ui-sdk/react/file-input'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import {
  createTriggerMenuController, TriggerMenu, TriggerMenuContent, TriggerMenuEmpty,
  TriggerMenuInput, TriggerMenuItem, TriggerMenuList, TriggerMenuStatus, type TriggerMenuDataItem,
} from '@ui-sdk/react/trigger-menu'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import { AgentBar, useConversationDisplay } from '../../packages/agent-ui'
import { Companion } from '../../packages/companion'
import { Destination, ExecutionNote } from '../../packages/device-client'
import { Button, IconButton, Textarea } from '../../packages/ui/controls'
import {
  ArrowUp, ArrowUpRight, AtSign, CalendarDays, Clock3, Compass, FileText, HandHeart, LoaderCircle,
  MapPin, Paperclip, Plus, RefreshCcw, Reply, Square, UserRoundPlus, X,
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
  hideCompanion?: boolean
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
  if (hour < 5 || hour >= 23) return t('夜深了，', 'Good to see you, ') + name
  if (hour < 11) return t('早上好，', 'Good morning, ') + name
  if (hour < 14) return t('中午好，', 'Hello, ') + name
  if (hour < 18) return t('下午好，', 'Good afternoon, ') + name
  return t('晚上好，', 'Good evening, ') + name
}

function Prompts({ choose, hidden }: { choose: (value: string) => void; hidden: boolean }) {
  const prompts = [
    {
      Icon: MapPin, label: t('周末去哪看展？', 'Find a weekend exhibit'),
      text: t('周末想和两位朋友一起看展，帮我看看有什么活动。', 'Find an exhibition for me and two friends this weekend.'),
    },
    {
      Icon: Compass, label: t('规划京都三日游', 'Plan three days in Kyoto'),
      text: t('帮我规划一次三天的京都旅行，每天只安排一两个地方。', 'Plan three days in Kyoto with just one or two stops each day.'),
    },
    {
      Icon: CalendarDays, label: t('每周推荐新展', 'Track new exhibits weekly'),
      text: t('请每周一上午 9 点帮我关注新的艺术活动。', 'Look for new art events every Monday at 9 AM and let me know.'),
    },
  ]
  return (
    <div className="vb-prompts" inert={hidden}>
      {prompts.map(({ Icon, label, text }) => (
        <Button key={label} data-ui-round="" onClick={() => choose(text)}>
          <Icon size={18} />{label}<ArrowUpRight size={16} />
        </Button>
      ))}
    </div>
  )
}

function ComposerMenu({ attach, disabled, count, openGroup, openHandoff, onLastRun }: {
  attach: () => void
  disabled: boolean
  count: number
  openGroup: () => void
  openHandoff?: () => void
  onLastRun?: () => void
}) {
  const label = t('添加到对话', 'Add to conversation')
  const addLabel = t('添加附件', 'Attach files')
  return (
    <Menu>
      <MenuTrigger className="vb-compose-plus" data-ui-button="ghost" data-ui-icon="" data-ui-round=""
        aria-label={label} title={label}>
        <Plus trigger="none" />
      </MenuTrigger>
      <MenuContent className="vb-compose-menu" side="top" align="start" sideOffset={8} collisionPadding={12}>
        <MenuItem value="attach" label={addLabel} aria-label={addLabel} onSelect={attach} disabled={disabled}>
          <Paperclip />
          <span>{addLabel} <small>{count} / {fileLimit} · {t('每件最多 8 MiB', '8 MiB per file')}</small></span>
        </MenuItem>
        <MenuItem value="group" onSelect={openGroup}>
          <UserRoundPlus />{t('发起群聊', 'Start group chat')}
        </MenuItem>
        {openHandoff && (
          <MenuItem value="advisor" onSelect={openHandoff}>
            <HandHeart />{t('专属顾问', 'Advisor')}
          </MenuItem>
        )}
        {onLastRun && <>
          <MenuSeparator />
          <MenuItem value="last-run" onSelect={onLastRun}>
            <Clock3 />{t('上次调用', 'Last run')}
          </MenuItem>
        </>}
      </MenuContent>
    </Menu>
  )
}

export function ChatComposer({
  draft, view, room, names, input, replyTarget, working, controlling, welcome, hideCompanion, personal,
  loaded, openGroup, openHandoff, onLastRun, conversationBar, stop, send,
}: Props) {
  const { state, edit, upload, dismissUpload } = draft
  const { text, mentions, attachments, replyTo, pending, uploading, uploadError, clientMessageId, sendError } = state
  const composing = useRef(false)
  const context = useRef<HTMLDivElement>(null)
  const [menu] = useState(() => createTriggerMenuController())
  const [review, setReview] = useState<File[]>()
  const [picker] = useState(createFileInputController)
  const display = useConversationDisplay()
  const group = room.kind === 'group'
  const invalidMention = mentions.some(id => !names.has(id))
  const missingReply = !!replyTo && !replyTarget
  const hasContent = !!text.trim() || !!attachments.length
  const activity = pending || uploading ? 'thinking' : hasContent ? 'listening' : 'idle'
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
          {hideCompanion ? <Bloom /> : <Companion state={activity} fallback={<Bloom />} size={92} reduced={display?.motion === false} />}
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
        {personal && (
          <div className="vb-compose-tools">
            <AgentBar />
            {conversationBar}
          </div>
        )}
        <FileInput
          controller={picker}
          aria-label={addLabel}
          multiple
          value={[]}
          disabled={busy}
          accept={fileTypes}
          maxFiles={Math.max(0, fileLimit - attachments.length)}
          minSize={1}
          maxSize={byteLimit}
          announcement={({ added, rejected }) => t(
            '已选 ' + count(added.length) + ' 个附件，跳过 ' + count(rejected.length) + ' 个。',
            count(added.length) + ' selected, ' + count(rejected.length) + ' skipped.',
          )}
          onValueChange={files => {
            if (files.some(file => imageFile(file) || file.type.startsWith('audio/'))) setReview(files)
            else void upload(files)
          }}
          onReject={rejected => view.toast(rejected.some(item => item.reasons.includes('file-type'))
            ? t('支持的格式：', 'Supported formats: ') + fileTypes.replaceAll(',', ', ') : limits())}
        >
          <FileInputDropzone className="vb-compose-box" pasteTarget={() => input.current}>
            {!personal && conversationBar}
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
                    <Button key={file.id} variant="ghost" disabled={pending} title={file.name}
                      aria-label={t('移除附件 ', 'Remove attachment ') + file.name}
                      onClick={() => change({ attachments: attachments.filter(other => file.id !== other.id) })}>
                      <FileText size={16} /><span>{file.name}<small>{fileDetails(file)}</small></span><X size={16} />
                    </Button>
                  ))}
                </div>
              )}
              {!!attachments.length && <div className="vb-attachment-limits" data-missing={invalidFiles} role={invalidFiles ? 'alert' : undefined}>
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
            ) : field}
            <div className="vb-composer-actions">
              {personal ? (
                <>
                  <ComposerMenu attach={() => picker.open()} disabled={busy || full} count={attachments.length}
                    openGroup={openGroup} openHandoff={view.community ? openHandoff : undefined} onLastRun={onLastRun} />
                  <Destination room={room.id} />
                </>
              ) : (
                <FileInputTrigger aria-label={addLabel} disabled={full} title={addLabel + ' · ' + limits()} data-ui-button="ghost" data-ui-icon="">
                  {uploading ? <LoaderCircle className="vb-spin" /> : <Paperclip />}
                </FileInputTrigger>
              )}
              <VoiceRecorder disabled={busy || full} review={setReview} toast={view.toast} />
              {group && (
                <IconButton aria-label={t('提及成员', 'Mention someone')} disabled={pending}
                  onMouseDown={event => event.preventDefault()} onClick={() => { void chooseMember() }}>
                  <AtSign />
                </IconButton>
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
