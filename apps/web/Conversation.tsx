import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { Button, IconButton, Textarea } from '../../packages/ui/controls'
import { ArrowDown, ArrowUp, LoaderCircle, RefreshCcw, Square } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bloom } from './ui'

export function ChatFeed({ children, ...props }: ComponentProps<'div'>) {
  return <div className="vb-feed" role="region" aria-label={t('对话记录', 'Conversation history')} {...props}>
    <div className="vb-flow">{children}</div>
  </div>
}

export function ChatDock({ paused, latest, changed, children }: {
  paused: boolean; latest: () => void; changed?: boolean; children: ReactNode
}) {
  return <div className="vb-dock">
    {paused && <Button className="vb-latest" data-ui-round="" onClick={latest}>
      <ArrowDown size={16} />{changed ? t('有新消息', 'New messages') : t('回到最新', 'Jump to latest')}
    </Button>}
    {children}
  </div>
}

export function Timestamp({ at }: { at: number }) {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  const time = date.toLocaleString(getLocale(), {
    ...(today ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit',
  })
  return <time dateTime={date.toISOString()}>{time}</time>
}

export function ChatBubble({ mine = false, agent = false, who, showByline = true, actionsVisible = true, onBubbleClick, at, execution, id, children, actions }: {
  mine?: boolean; agent?: boolean; who?: string; showByline?: boolean; actionsVisible?: boolean
  onBubbleClick?: (event: React.MouseEvent<HTMLDivElement>) => void
  at?: number; execution?: boolean; id?: string; children: ReactNode; actions?: ReactNode
}) {
  return <article className={'vb-message' + (mine ? ' vb-owner' : '')} id={id} tabIndex={-1}
    data-actions-visible={actionsVisible || undefined}
    aria-label={mine ? t('我的消息', 'My message') : who}>
    {!mine && who && showByline && <div className="vb-byline">
      {agent ? <Bloom /> : <span className="vb-initial" aria-hidden="true">{Array.from(who)[0]}</span>}
      <strong>{who}</strong>
      {agent && <small>AI</small>}
      {agent && execution && <small>{t('设备任务', 'Device task')}</small>}
      {at !== undefined && <Timestamp at={at} />}
    </div>}
    <div className="vb-bubble" onClick={onBubbleClick}>{children}</div>
    {actions && <div className="vb-message-actions">{actions}</div>}
  </article>
}

export function ComposerForm({ input, composing, canSend, send, children, ...props }: ComponentProps<'form'> & {
  input: RefObject<HTMLTextAreaElement | null>; composing: RefObject<boolean>; canSend: boolean; send: () => void
}) {
  return <form className="vb-compose" {...props}
    onSubmit={event => {
      event.preventDefault()
      if (!canSend || composing.current) return
      if (!window.matchMedia('(pointer: coarse)').matches) input.current?.focus()
      send()
    }}
    onKeyDown={event => {
      if (event.target !== input.current || event.defaultPrevented || event.key !== 'Enter' || event.shiftKey) return
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (!event.ctrlKey && !event.metaKey && window.matchMedia('(pointer: coarse)').matches) return
      event.preventDefault()
      if (!event.repeat) event.currentTarget.requestSubmit()
    }}>{children}</form>
}

export function MessageField({ composing, ...props }: ComponentProps<typeof Textarea> & { composing: RefObject<boolean> }) {
  return <Textarea autoResize rows={1} aria-label={t('输入消息', 'Message')} {...props}
    onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
}

export function SendMessage({ disabled, pending, retry, stop, label, confirm }: {
  disabled: boolean; pending?: boolean; retry?: boolean; stop?: () => void; label?: string; confirm?: string
}) {
  if (stop) return <IconButton className="vb-submit" data-stop="" variant="primary" data-ui-round="" disabled={disabled}
    onClick={stop} aria-label={label ?? t('停止生成', 'Stop generating')}><Square size={16} fill="currentColor" /></IconButton>
  return <IconButton className="vb-submit" variant="primary" data-ui-round="" type="submit" disabled={disabled}
    onMouseDown={event => event.preventDefault()}
    data-agent-confirm={confirm ?? t('将消息发送到当前对话', 'Send this message to the current conversation')}
    aria-label={label ?? (pending ? t('正在发送', 'Sending') : retry ? t('重试发送', 'Retry send') : t('发送', 'Send'))}>
    {pending ? <LoaderCircle className="vb-spin" /> : retry ? <RefreshCcw /> : <ArrowUp />}
  </IconButton>
}

// Personal conversations and on-device app topics use the same text-only composer.
export function TextConversation({ label, children, value, change, send, stop, busy, blocked, confirm,
  placeholder, inputLabel, actions, notice, personal, maxLength }: {
  label: string; children: ReactNode; value: string; change: (value: string) => void; send: () => void; stop: () => void
  busy: boolean; blocked?: boolean; confirm: string; placeholder: string; inputLabel?: string
  actions?: ReactNode; notice?: ReactNode; personal?: boolean; maxLength?: number
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const feed = useRef<HTMLDivElement>(null)
  const [paused, pause] = useState(false)
  const canSend = !busy && !blocked && !!value.trim()
  useLayoutEffect(() => {
    if (!window.matchMedia('(pointer: coarse)').matches) input.current?.focus()
  }, [])
  useLayoutEffect(() => {
    if (feed.current && !paused) feed.current.scrollTop = feed.current.scrollHeight
  }, [paused, children, busy])
  return <section className="vb-chat" aria-label={label}>
    <ChatFeed ref={feed} tabIndex={0} onScroll={({currentTarget}) => pause(currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop > 24)}>
      {children}
    </ChatFeed>
    <ChatDock paused={paused} latest={() => pause(false)}>
      {notice}
      <ComposerForm input={input} composing={composing} canSend={canSend} send={() => { pause(false); send() }} className="vb-compose vb-compose-box">
        <MessageField ref={input} composing={composing} aria-label={inputLabel ?? t('输入消息', 'Message')} placeholder={placeholder}
          value={value} onValueChange={change} maxLength={maxLength} readOnly={busy && !personal} />
        <div className="vb-composer-actions">
          {actions}
          {busy ? <SendMessage key="stop" disabled={false} stop={stop} label={personal ? t('停止回复', 'Stop reply') : undefined} />
            : <SendMessage key="send" disabled={!canSend} confirm={confirm} label={personal ? t('发送消息', 'Send message') : undefined} />}
        </div>
      </ComposerForm>
    </ChatDock>
  </section>
}
