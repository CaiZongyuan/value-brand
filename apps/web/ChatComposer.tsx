import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react'
import type { ComposeTool } from '../mobile/native-chat'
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
  MapPin, Paperclip, Plus, RefreshCcw, Reply, Sparkles, Square, UserRoundPlus, X,
} from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'
import type { useChatDraft } from './ChatDraft'
import { chatError, excerpt } from './ChatMessage'
import { byteLimit, exceedsLimits, fileDetails, fileLimit, fileTypes, imageFile, limits } from './attachmentFiles'
import { ReviewAttachments } from './ReviewAttachments'
import { VoiceRecorder } from './VoiceRecorder'
import { useVoiceChat, type VoiceOptions } from './VoiceChat'
import Mic from 'kubai-icons-react/line/icons/mic'
import { greeting } from './Garden'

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
  garden: boolean
  hideCompanion?: boolean
  personal: boolean
  loaded: boolean
  openGroup: () => void
  openHandoff: () => void
  onBuild?: () => void
  onLastRun?: () => void
  conversationBar?: ReactNode
  voice?: VoiceOptions
  initialTool?: ComposeTool
  stop: () => void
  send: () => Promise<void>
}

export function chatPrompts(compact = false) {
  return [
    {
      Icon: MapPin, label: compact ? t('周末看展', 'Exhibits') : t('周末去哪看展？', 'Find a weekend exhibit'),
      text: t('周末想和两位朋友一起看展，帮我看看有什么活动。', 'Find an exhibition for me and two friends this weekend.'),
    },
    {
      Icon: Compass, label: compact ? t('京都漫游', 'Kyoto') : t('规划京都三日游', 'Plan three days in Kyoto'),
      text: t('帮我规划一次三天的京都旅行，每天只安排一两个地方。', 'Plan three days in Kyoto with just one or two stops each day.'),
    },
    {
      Icon: CalendarDays, label: compact ? t('每周新展', 'Weekly') : t('每周推荐新展', 'Track new exhibits weekly'),
      text: t('请每周一上午 9 点帮我关注新的艺术活动。', 'Look for new art events every Monday at 9 AM and let me know.'),
    },
  ]
}

function Prompts({ choose, hidden, compact }: { choose: (value: string) => void; hidden: boolean; compact?: boolean }) {
  return (
    <div className="vb-prompts" inert={hidden}>
      {chatPrompts(compact).map(({ Icon, label, text }) => (
        <Button key={label} data-ui-round="" onClick={() => choose(text)}>
          <Icon size={compact ? 16 : 18} />{label}{!compact && <ArrowUpRight size={16} />}
        </Button>
      ))}
    </div>
  )
}

function ComposerMenu({ attach, record, disabled, count, openGroup, openHandoff, onLastRun, onBuild, defaultOpen }: {
  defaultOpen: boolean
  attach: () => void
  record: () => void
  disabled: boolean
  count: number
  openGroup?: () => void
  openHandoff?: () => void
  onBuild?: () => void
  onLastRun?: () => void
}) {
  const label = t('添加到对话', 'Add to conversation')
  const addLabel = t('添加附件', 'Attach files')
  return (
    <Menu defaultOpen={defaultOpen}>
      <MenuTrigger className="vb-compose-plus" data-ui-button="ghost" data-ui-icon="" data-ui-round=""
        aria-label={label} title={label}>
        <Plus trigger="none" />
      </MenuTrigger>
      <MenuContent className="vb-compose-menu" side="top" align="start" sideOffset={8} collisionPadding={12}>
        <MenuItem value="attach" label={addLabel} aria-label={addLabel} onSelect={attach} disabled={disabled}>
          <Paperclip />
          <span>{addLabel} <small>{count} / {fileLimit} · {t('每件最多 8 MiB', '8 MiB per file')}</small></span>
        </MenuItem>
        {openGroup && <MenuItem value="group" onSelect={openGroup}>
          <UserRoundPlus />{t('发起群聊', 'Start group chat')}
        </MenuItem>}
        {onBuild && <MenuItem value="build" onSelect={onBuild} disabled={disabled}>
          <Sparkles />{t('制作轻应用', 'Build an app')}
        </MenuItem>}
        <MenuItem value="record" onSelect={record} disabled={disabled}
          data-agent-confirm={t('启用麦克风并开始录音', 'Use the microphone and start recording')}>
          <Mic size={20} />{t('录制语音附件', 'Record audio attachment')}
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
  draft, view, room, names, input, replyTarget, working, controlling, welcome, garden, hideCompanion, personal,
  loaded, openGroup, openHandoff, onLastRun, onBuild, conversationBar, voice, stop, send, initialTool,
}: Props) {
  const { state, edit, upload, dismissUpload } = draft
  const { text, mentions, attachments, replyTo, pending, uploading, uploadError, clientMessageId, sendError } = state
  const composing = useRef(false)
  const context = useRef<HTMLDivElement>(null)
  const [menu] = useState(() => createTriggerMenuController())
  const [openedAdd] = useState(initialTool === 'add')
  const [review, setReview] = useState<File[]>()
  const speech = useVoiceChat(voice, draft, input, view.toast, initialTool === 'voice')
  const callRequested = useRef(initialTool === 'call')
  const openCall = useEffectEvent(() => {
    callRequested.current = false
    if (voice && speech.call && !speech.mode && !working && !review) speech.startCall()
  })
  useEffect(() => {
    if (!callRequested.current) return
    const frame = requestAnimationFrame(openCall)
    return () => cancelAnimationFrame(frame)
  }, [])
  const destination = <Destination room={room.id} defaultOpen={initialTool === 'destination'} />
  const [picker] = useState(createFileInputController)
  const display = useConversationDisplay()
  const group = room.kind === 'group'
  const phone = personal && voice ? speech.phone : undefined
  const holdField = phone && !text && !pending && !clientMessageId && !review && !uploading && !uploadError
  const invalidMention = mentions.some(id => !names.has(id))
  const missingReply = !!replyTo && !replyTarget
  const hasContent = !!text.trim() || !!attachments.length
  const activity = pending || uploading ? 'thinking' : hasContent ? 'listening' : 'idle'
  const busy = !!pending || !!uploading || !!uploadError || !!review
  const full = attachments.length >= fileLimit
  const invalidFiles = exceedsLimits(attachments)
  const canSend = !speech.mode && hasContent && !busy && !invalidMention && !missingReply && !invalidFiles
  const retry = !!clientMessageId && !pending
  useLayoutEffect(() => {
    if (context.current) context.current.scrollTop = context.current.scrollHeight
  }, [uploading, uploadError, pending, retry, attachments.length, mentions.length])
  const memberItems = room.members.filter(person => person.id !== view.user.id && !mentions.includes(person.id))
    .map(person => ({ value: person.id, label: names.get(person.id) + (person.kind === 'agent' ? ' · AI' : '') }))
  const label = t('输入消息', 'Message')
  const field = (
    <Textarea
      {...(holdField ? phone.gestures : {})}
      ref={input}
      autoFocus={!initialTool && room.kind === 'topic' && !room.preview && !speech.mode}
      autoResize
      rows={welcome && !phone ? 2 : 1}
      aria-label={label}
      readOnly={pending || !!speech.mode}
      value={phone?.action ? text : speech.text}
      data-agent-hidden={speech.mode ? '' : undefined}
      placeholder={phone?.action ? t('正在听', 'Listening') : phone ? t('发消息或按住说话', 'Message or hold to talk')
        : personal ? t('和 ', 'Ask ') + view.profile.assistant + t(' 聊聊…', ' anything…')
        : group ? t('输入消息，@ 提及助手', 'Message or @ an assistant') : t('输入消息…', 'Write a message…')}
      onValueChange={value => { if (!speech.mode) edit({ text: value }) }}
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
  const suggestions = !speech.mode && (garden || welcome) && <Prompts compact={garden}
    hidden={!!text || !!attachments.length || !!uploading || !!uploadError} choose={text => change({ text })} />
  return (
    <>
      {welcome && (
        <h1 className="vb-welcome">
          {hideCompanion ? <Bloom /> : <Companion state={activity} fallback={<Bloom />} size={92} reduced={display?.motion === false} />}
          <span>{room.kind === 'topic' ? room.title : greeting(view.profile.nickname || view.user.name)}</span>
        </h1>
      )}
      {garden && suggestions}
      <form
        className="vb-compose"
        data-phone={!!phone || undefined}
        data-holding={phone?.action}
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
        {speech.feedback}
        {personal && (!speech.mode || phone?.action) && (
          <div className="vb-compose-tools">
            <AgentBar />
            {conversationBar}
            {phone && display && destination}
          </div>
        )}
        <FileInput
          controller={picker}
          aria-label={addLabel}
          multiple
          value={[]}
          disabled={busy || (!!speech.mode && !phone?.action)}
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
              {phone?.voiceMode && text && !pending && <Button variant="plain" className="vb-phone-draft"
                aria-label={t('编辑草稿', 'Edit draft')} onClick={phone.keyboard}>{text}</Button>}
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
            ) : speech.mode !== 'live' && (!phone || !!speech.controls) && field}
            {speech.controls || <div className="vb-composer-actions">
              {phone && <>
                {phone.switcher}
                {phone.voiceMode ? phone.hold : field}
                {!display && destination}
              </>}
              {personal || openedAdd ? (
                <>
                  <VoiceRecorder disabled={busy || full} review={setReview} toast={view.toast}>
                    {record => <ComposerMenu defaultOpen={initialTool === 'add' && !busy && !full}
                      attach={() => picker.open()} record={record} disabled={busy || full} count={attachments.length}
                      openGroup={personal ? openGroup : undefined} openHandoff={personal && view.community ? openHandoff : undefined}
                      onLastRun={personal ? onLastRun : undefined} onBuild={personal ? onBuild : undefined} />}
                  </VoiceRecorder>
                  {personal && !phone && destination}
                </>
              ) : (
                <FileInputTrigger aria-label={addLabel} disabled={full} title={addLabel + ' · ' + limits()} data-ui-button="ghost" data-ui-icon="">
                  {uploading ? <LoaderCircle className="vb-spin" /> : <Paperclip />}
                </FileInputTrigger>
              )}
              {personal ? !phone && voice && !review && speech.dictate : !openedAdd && <VoiceRecorder disabled={busy || full} review={setReview} toast={view.toast} />}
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
              ) : voice && !review && speech.call ? speech.call : (
                <IconButton className="vb-submit" variant="primary" data-ui-round="" type="submit" disabled={!canSend}
                  onMouseDown={event => event.preventDefault()}
                  data-agent-confirm={t('将消息发送到当前对话', 'Send this message to the current conversation')}
                  aria-label={pending ? t('正在发送', 'Sending') : retry ? t('重试发送', 'Retry send') : t('发送', 'Send')}>
                  {pending ? <LoaderCircle className="vb-spin" /> : retry ? <RefreshCcw /> : <ArrowUp />}
                </IconButton>
              )}
            </div>}
          </FileInputDropzone>
        </FileInput>
      </form>
      {review && <ReviewAttachments files={review} cancel={() => setReview(undefined)} confirm={files => {
        setReview(undefined)
        void upload(files)
      }} />}
      {welcome && suggestions}
    </>
  )
}
