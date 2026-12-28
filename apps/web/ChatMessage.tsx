import { memo, useCallback, useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { Button, IconButton } from '../../packages/ui/controls'
import { Check, Copy, Download, FileText, LoaderCircle, RefreshCcw, Reply, Square, X } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import type { Message } from '../../packages/contracts'
import { HttpError, type createClient } from '../../packages/client-runtime'
import { saveAttachment } from '../mobile/bridge'
import { Bloom } from './ui'

type Props = {
  message: Message
  quote?: Message
  userId: string
  group: boolean
  names: Map<string, string>
  client: ReturnType<typeof createClient>
  toast: (message: string) => void
  onReply?: (id: string) => void
  control: (message: Message, action: 'stop' | 'retry') => Promise<void>
  controlling?: string
}

export function chatError(reason: unknown) {
  if (reason instanceof HttpError) {
    if (!reason.status) return t('请检查网络后重试', 'Check your connection and try again')
    if (reason.status === 413) return t('每个附件最大 8 MiB', 'Each file must be 8 MiB or smaller')
    if (reason.status === 415) return t(reason.message, 'Choose a text file, PDF, PNG, JPEG, GIF or WebP image')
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

function ToolSteps({ steps }: { steps: NonNullable<Message['toolSteps']> }) {
  const labels: Record<string, string> = {
    list_contacts: t('查找联系人', 'Find contacts'),
    propose_group: t('准备建群邀请', 'Prepare group invitation'),
    community_events: t('查询社群活动', 'Find community events'),
    community_knowledge: t('查阅社群资料', 'Read community resources'),
    community_attendance: t('核算活动到场率', 'Calculate attendance'),
    community_requests: t('查询服务请求', 'Find service requests'),
    community_draft: t('拟写顾问回复', 'Draft advisor reply'),
    propose_calendar: t('准备日历确认卡', 'Prepare calendar request'),
    propose_plan: t('拟定持续任务', 'Plan recurring task'),
    propose_skill: t('整理个人技能', 'Organize skills'),
    propose_goal: t('拟定分步目标', 'Outline goal'),
    personal_memory: t('核对记忆', 'Check memory'),
    personal_skill: t('读取个人技能', 'Read skill'),
    web_search: t('搜索网页', 'Search the web'),
    read_webpage: t('阅读网页', 'Read webpage'),
    read_attachment: t('读取附件', 'Read attachment'),
    create_document: t('生成文档', 'Create document'),
    create_image: t('生成图片', 'Create image'),
    mcp_query: t('查询外部资料', 'Look up external sources'),
    codemode: t('处理数据', 'Process data'),
  }
  const counts = new Map<string, number>()
  return (
    <ul className="vb-steps" aria-label={t('工具进度', 'Tool progress')}>
      {steps.map(({ name, status }) => {
        const count = (counts.get(name) ?? 0) + 1
        counts.set(name, count)
        return (
          <li key={name + ':' + count} data-progress={status}>
            {status === 'running' ? <LoaderCircle size={16} className="vb-spin" />
              : status === 'done' ? <Check size={16} /> : <X size={16} />}
            {labels[name] || name}
            <span>{status === 'running' ? t('进行中', 'In progress')
              : status === 'done' ? t('已完成', 'Done') : t('未完成', 'Failed')}</span>
          </li>
        )
      })}
    </ul>
  )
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

const Answer = memo(function Answer({ text, streaming, download, downloadLabel }: {
  text: string
  streaming: boolean
  download: (url: string, name: string) => Promise<void>
  downloadLabel: string
}) {
  const visible = useStreamText(text, streaming)
  return (
    <div className="vb-md" aria-live="polite" aria-busy={streaming} aria-atomic="true">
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

export function ChatMessage({ message, quote, userId, names, group, client, toast, onReply, control, controlling }: Props) {
  const [copied, setCopied] = useState(false)
  const mine = message.sender.id === userId
  const agent = message.sender.kind === 'agent'
  const who = names.get(message.sender.id) ?? message.sender.name
  const streaming = message.status === 'streaming'
  const canControl = agent && message.runId && (!group || quote?.sender.id === userId)
  const queued = streaming && (message.text === '排队中…' || message.text === '等待前一位助手完成…')
  const download = useCallback(async (url: string, name: string) => {
    try {
      const response = await client.request(url)
      await saveAttachment(await response.blob(), name)
    } catch (error) {
      toast(chatError(error))
    }
  }, [client, toast])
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
  return (
    <article className={'vb-message' + (mine ? ' vb-owner' : '')} id={'vb-message-' + message.id} tabIndex={-1}
      aria-label={mine ? t('我的消息', 'My message') : who}>
      {!mine && (
        <div className="vb-byline">
          {agent ? <Bloom /> : <span className="vb-initial" aria-hidden="true">{Array.from(who)[0]}</span>}
          <strong>{who}</strong>
          {agent && <small>AI</small>}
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
          <Button key={file.id} className="vb-file" variant="ghost"
            aria-label={t('下载 ', 'Download ') + file.name}
            onClick={() => download('/api/files/' + encodeURIComponent(file.id), file.name)}>
            <FileText size={16} /><span>{file.name}</span><Download size={16} />
          </Button>
        ))}
        {!!message.toolSteps?.length && <ToolSteps steps={message.toolSteps} />}
        {agent && !queued && <Answer text={message.text} streaming={streaming} download={download} downloadLabel={t('下载', 'Download')} />}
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
          {streaming && (queued
            ? message.text === '排队中…' ? t('排队中…', 'Queued…') : t('等待前一位助手完成…', 'Waiting for the previous assistant…')
            : !message.text ? t('思考中…', 'Thinking…') : t('正在回复…', 'Writing…'))}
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
      </div>
    </article>
  )
}
