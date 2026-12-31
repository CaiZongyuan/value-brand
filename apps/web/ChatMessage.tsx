import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type Ref } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { Button, IconButton } from '../../packages/ui/controls'
import { Check, Copy, Download, LoaderCircle, RefreshCcw, Reply, Square, Workflow } from '../../packages/ui/icons'
import { ToolProgress, isQueued, streamingStatus } from '../../packages/agent-ui'
import { getLocale, t } from '../../packages/ui/i18n'
import { localizeError } from '../../packages/ui/errors'
import type { Message } from '../../packages/contracts'
import type { ActivityPreferences, RunInsights } from '../../packages/contracts/agent'
import { HttpError, type createClient } from '../../packages/client-runtime'
import { saveAttachment } from '../mobile/bridge'
import { readAttachment } from './attachmentCache'
import { MessageAttachment } from './MessageAttachment'
import { ReadAloud } from './ReadAloud'
import { ChecklistReply } from './LocalLists'
import { Bloom } from './ui'

const Activity = lazy(() => import('../../packages/agent-ui/activity'))

type Props = {
  message: Message
  autoRead?: boolean
  quote?: Message
  userId: string
  group: boolean
  personal?: boolean
  localRequest?: string
  names: Map<string, string>
  client: ReturnType<typeof createClient>
  attachmentScope: string
  toast: (message: string) => void
  onReply?: (id: string) => void
  control: (message: Message, action: 'stop' | 'retry') => Promise<void>
  controlling?: string
  inspect?: () => void
  display?: ActivityPreferences
  activity?: RunInsights
  openContext?: () => void
}

export function chatError(reason: unknown) {
  if (reason instanceof HttpError) {
    if (reason.message.startsWith('The device ') || reason.message.startsWith('This device ')) return reason.message
    if (!reason.status) return t('请检查网络后重试', 'Check your connection and try again')
    if (reason.status === 413) return t(reason.message, 'Check available storage and the 8 MiB file limit')
    if (reason.status === 415) return t(reason.message, 'Choose a supported document, image or audio file')
    if (reason.status === 429) return t('请求过于频繁，请稍后重试', 'Rate limit reached. Try again shortly.')
    if (reason.status === 401 || reason.status === 410) return t('访问已过期，请重新登录或重选附件', 'Access expired. Sign in again or reselect the file.')
    if (reason.status === 403) return t(reason.message, 'Access denied. Check the conversation and its members.')
    if (reason.status === 404) return t(reason.message, 'This item is no longer available')
    if (reason.status === 409) return t(reason.message, 'This request has changed. Review it and try again.')
    if (reason.status === 400) return t(reason.message, 'Check the message and attachments and try again')
  }
  if (reason instanceof Error && reason.message && (getLocale() === 'zh-CN' || !/[\u3400-\u9fff]/.test(reason.message))) {
    return reason.message
  }
  return t('操作失败，请重试', 'Something went wrong. Please try again.')
}

export function excerpt(message: Message) {
  return message.text || message.attachments?.map(file => file.name).join(t('、', ', ')) || t('消息', 'Message')
}

// Batch cumulative snapshots into short runs. Only growing text is paced, never history or a terminal result.
function useStreamText(text: string, streaming: boolean) {
  const [visible, setVisible] = useState(text)
  const shown = useRef(text)
  useEffect(() => {
    const start = shown.current
    if (!streaming || !text.startsWith(start) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      shown.current = text
      setVisible(text)
      return
    }
    if (text === start) return
    const segmenter = new Intl.Segmenter(getLocale(), { granularity: 'word' })
    const ends = Array.from(segmenter.segment(text.slice(start.length)), unit => start.length + unit.index + unit.segment.length)
    let started: number | undefined
    const batch = Math.ceil(ends.length / 8)
    function reveal(now: number) {
      started ??= now
      const count = Math.min(ends.length, (1 + Math.floor((now - started) / 40)) * batch)
      if (count > 0 && ends[count - 1] > shown.current.length) {
        shown.current = text.slice(0, ends[count - 1])
        setVisible(shown.current)
      }
      if (count < ends.length) frame = requestAnimationFrame(reveal)
    }
    let frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [text, streaming])
  return streaming && text.startsWith(visible) ? visible : text
}

const Answer = memo(function Answer({ ref, text, streaming, download, downloadLabel }: {
  ref: Ref<HTMLDivElement>
  text: string
  streaming: boolean
  download: (url: string, name: string) => Promise<void>
  downloadLabel: string
}) {
  const visible = useStreamText(text, streaming)
  return (
    <div ref={ref} className="vb-md" aria-live="polite" aria-busy={streaming} aria-atomic="true">
      <Markdown remarkPlugins={[gfm]} components={{
        img: ({ alt }) => <span>{alt}</span>,
        a: ({ href, children }) => {
          if (href && /^\/api\/files\/[\w-]+$/.test(href)) {
            const name = String(children).replace(/^下载 /, '')
            return (
              <Button className="vb-file" variant="ghost" onClick={() => download(href, name)}>
                <Download size={16} />{downloadLabel} {name}
              </Button>
            )
          }
          return href?.startsWith('https://')
            ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>
        },
      }}>{visible}</Markdown>
    </div>
  )
})

function Timestamp({ at }: { at: number }) {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  const time = date.toLocaleString(getLocale(), {
    ...(today ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit',
  })
  return <time dateTime={date.toISOString()}>{time}</time>
}

export function ChatMessage({ message, autoRead, quote, userId, names, group, personal, localRequest, client, attachmentScope, toast, onReply, control, controlling, inspect, display, activity, openContext }: Props) {
  const [copied, setCopied] = useState(false)
  const mine = message.sender.id === userId
  const agent = message.sender.kind === 'agent'
  const who = names.get(message.sender.id) ?? message.sender.name
  const streaming = message.status === 'streaming'
  const canControl = agent && message.runId && (!group || quote?.sender.id === userId)
  const queued = isQueued(message)
  const liveProcess = streaming && inspect && display && display.thinking !== 'hidden' && !queued
  const answer = useRef<HTMLDivElement>(null)
  const downloads = useRef<AbortController>(null)
  useEffect(() => () => {
    downloads.current?.abort()
    downloads.current = null
  }, [client, attachmentScope])
  const download = useCallback(async (url: string, name: string) => {
    downloads.current ??= new AbortController()
    const { signal } = downloads.current
    try {
      const blob = await readAttachment(attachmentScope, url, client.request, signal)
      if (!signal.aborted) await saveAttachment(blob, name)
    } catch (error) {
      if (!signal.aborted) toast(chatError(error))
    }
  }, [attachmentScope, client, toast])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(message.text)
      setCopied(true)
    } catch {
      toast(t('请选择文字后复制', 'Select the text and copy it manually.'))
    }
  }
  const body = agent && !queued && (
    <Answer ref={answer} text={message.status === 'failed' ? localizeError(message.text) : message.text}
      streaming={streaming && display?.motion !== false} download={download} downloadLabel={t('下载', 'Download')} />
  )
  return (
    <article className={'vb-message' + (mine ? ' vb-owner' : '')} id={'vb-message-' + message.id} tabIndex={-1}
      aria-label={mine ? t('我的消息', 'My message') : who}>
      {!mine && (
        <div className="vb-byline">
          {agent ? <Bloom /> : <span className="vb-initial" aria-hidden="true">{Array.from(who)[0]}</span>}
          <strong>{who}</strong>
          {agent && <small>AI</small>}
          {agent && message.execution && <small>{t('设备任务', 'Device task')}</small>}
          <Timestamp at={message.createdAt} />
        </div>
      )}
      <div className="vb-bubble">
        {quote && (!agent || group) && (
          <Button variant="plain" className="vb-quote" onClick={() => {
            const original = document.getElementById('vb-message-' + quote.id)
            original?.scrollIntoView({ block: 'center' })
            original?.focus({ preventScroll: true })
          }}>
            <span>{names.get(quote.sender.id) ?? quote.sender.name} · {excerpt(quote)}</span>
          </Button>
        )}
        {!!message.mentions?.length && (
          <div className="vb-mentions">
            {message.mentions.map(id => <span key={id}>@{names.get(id) ?? t('成员', 'Member')}</span>)}
          </div>
        )}
        {message.attachments?.map(file => (
          <MessageAttachment key={file.id} file={file} request={client.request} scope={attachmentScope}
            download={download} onError={reason => toast(chatError(reason))} />
        ))}
        {agent && display && inspect ? (
          <Suspense fallback={liveProcess && <span role="status">{streamingStatus(message)}</span>}>
            <Activity message={message} run={activity} preferences={display} openContext={openContext}
              api={!group && quote?.sender.id === userId ? client.api : undefined} />
          </Suspense>
        ) : display?.tools !== 'hidden' && !!message.toolSteps?.length && <ToolProgress steps={message.toolSteps} />}
        {body && personal && message.status === 'sent' && !message.voiceCall && !quote?.voiceCall ? (
          <ChecklistReply scope={attachmentScope} source={JSON.stringify([message.conversationId, message.id])}
            existingOnly={!!message.replyTo && message.replyTo !== localRequest} text={message.text}>{body}</ChecklistReply>
        ) : body}
        {!agent && <span className="vb-plain">{message.text}</span>}
      </div>
      <div className="vb-message-actions">
        {mine && (
          <span className="vb-delivery">
            <Timestamp at={message.createdAt} />
            <Check size={16} /><span className="vb-chat-sr">{t('已送达', 'Delivered')}</span>
          </span>
        )}
        <span role="status" className={streaming ? 'vb-working' : 'vb-chat-status'} data-state={message.status}>
          {streaming && !liveProcess && (display && !queued ? t('处理中…', 'Working…') : streamingStatus(message))}
          {message.status === 'stopped' && t('已停止', 'Stopped')}
          {message.status === 'failed' && t('回复未完成', 'Reply incomplete')}
          {copied && t('已复制', 'Copied')}
        </span>
        {streaming ? canControl && (
          <IconButton aria-label={t('停止回复 · ', 'Stop reply from ') + who} disabled={!!controlling}
            onClick={() => control(message, 'stop')}><Square size={16} /></IconButton>
        ) : (
          <>
            {!!message.text && (
              <IconButton aria-label={t('复制', 'Copy')} onClick={copy}>
                {copied ? <Check size={16} /> : <Copy size={16} />}
              </IconButton>
            )}
            {agent && message.status === 'sent' && !!message.text.trim() && (
              <ReadAloud key={JSON.stringify([attachmentScope, message.conversationId, message.id])} automatic={autoRead}
                answer={answer} text={message.text} seq={message.seq} toast={toast} />
            )}
            <IconButton aria-label={t('引用回复', 'Reply')} disabled={!onReply} onClick={() => onReply?.(message.id)}>
              <Reply size={16} />
            </IconButton>
            {canControl && (
              <IconButton aria-label={t('重新生成', 'Regenerate')} disabled={!!controlling}
                onClick={() => control(message, 'retry')}>
                {controlling === message.runId ? <LoaderCircle size={16} className="vb-spin" /> : <RefreshCcw size={16} />}
              </IconButton>
            )}
          </>
        )}
        {inspect && (
          <IconButton aria-label={t('调用详情', 'Run details') + ' · ' + who + ' · ' + message.seq.toLocaleString(getLocale())}
            aria-haspopup="dialog" title={t('调用详情', 'Run details')} onClick={inspect}><Workflow size={16} /></IconButton>
        )}
      </div>
    </article>
  )
}
