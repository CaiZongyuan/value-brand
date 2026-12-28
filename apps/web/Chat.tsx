import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { Textarea } from '@ui-sdk/react/textarea'
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Check,
  Compass,
  Copy,
  Download,
  FileText,
  HandHeart,
  LoaderCircle,
  Paperclip,
  RefreshCcw,
  Reply,
  Square,
  UserRoundPlus,
  X,
} from 'lucide-react'
import {
  jsonPost,
  type Message,
  type ViewProps,
  type Attachment,
  type Conversation,
  type Draft,
  type Participant,
} from '../../packages/contracts'
import { HttpError, type createClient } from '../../packages/client-runtime'
import { PendingCards } from '../../packages/personal/view'
import { Handoff } from '../../modules/community/view'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { Bloom, errorMessage } from './ui'
import { saveAttachment } from '../mobile/bridge'

type Props = {
  view: ViewProps
  client: ReturnType<typeof createClient>
  room: Conversation
  server: string
  instanceId: string
  openGroup: () => void
}
const prompts = [
  ['周末看展', '周末想和两位朋友一起看展，帮我看看有什么活动。'],
  ['旅行灵感', '帮我规划一次三天的京都旅行，每天只安排一两个地方。'],
  ['持续关注', '请每周一上午 9 点帮我关注新的艺术活动。'],
]
const toolNames: Record<string, string> = {
  list_contacts: '查找联系人',
  propose_group: '准备建群邀请',
  community_events: '查询社群活动',
  community_knowledge: '查阅社群资料',
  community_attendance: '核算活动到场率',
  community_requests: '查询服务请求',
  community_draft: '拟写顾问回复',
  propose_calendar: '准备日历确认卡',
  propose_plan: '拟定持续任务',
  propose_skill: '整理个人技能',
  propose_goal: '拟定分步目标',
  personal_memory: '核对记忆',
  personal_skill: '读取个人技能',
  web_search: '搜索网页',
  read_webpage: '阅读网页',
  read_attachment: '读取附件',
  create_document: '生成文档',
  create_image: '生成图片',
  mcp_query: '查询外部资料',
  codemode: '处理数据',
}

function ToolSteps({ steps }: { steps: NonNullable<Message['toolSteps']> }) {
  const latest = new Map(steps.map((step) => [step.name, step.status]))
  return (
    <div className="vb-steps">
      {Array.from(latest, ([name, status]) => (
        <span key={name} data-progress={status}>
          {status === 'running' ? (
            <LoaderCircle size={14} className="vb-spin" />
          ) : status === 'done' ? (
            <Check size={14} />
          ) : (
            <X size={14} />
          )}
          {toolNames[name] || name}
          {status === 'failed' ? '未完成' : ''}
        </span>
      ))}
    </div>
  )
}
function readDraft(key: string): Partial<Draft> {
  try {
    return JSON.parse(localStorage.getItem(key) || '{}')
  } catch {
    return {}
  }
}
function formatTime(at: number) {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  return date.toLocaleString('zh-CN', {
    ...(today ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
function senderName(who: Participant, view: ViewProps) {
  return who.id === 'agent:' + view.user.id ? view.profile.assistant : who.name
}

export function Chat({ view, client, room, server, instanceId, openGroup }: Props) {
  const { api, user, profile, revision, refresh, toast } = view
  const personal = ['main', 'topic'].includes(room.kind)
  const draftKey = ['vb', server, instanceId, user.id, room.id, 'draft'].join(':')
  const [initial] = useState(() => readDraft(draftKey))
  const [text, setText] = useState(initial.text || '')
  const [files, setFiles] = useState<Attachment[]>(initial.attachments || [])
  const [mentionIds, setMentionIds] = useState<string[]>(initial.mentions || [])
  const [replyTo, reply] = useState(initial.replyTo)
  const [entries, setEntries] = useState<Message[]>([])
  const [error, setError] = useState('')
  const [loaded, ready] = useState(false)
  const [pending, setPending] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [mentionList, showMentions] = useState(false)
  const [handoff, setHandoff] = useState(false)
  const [follow, setFollow] = useState(true)
  const [copied, setCopy] = useState<string>()
  const [sending, setSending] = useState<Draft | undefined>(
    initial.clientMessageId ? (initial as Draft) : undefined,
  )
  const form = useRef<HTMLFormElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const upload = useRef<HTMLInputElement>(null)
  const feed = useRef<HTMLDivElement>(null)
  const attempt = useRef(0)
  const messagesPath = '/api/conversations/' + encodeURIComponent(room.id) + '/messages'
  const isGroup = room.kind === 'group'
  const working = entries.find((m) => m.status === 'streaming' && m.runId)
  const replyTarget = entries.find((m) => m.id === replyTo)
  const mentionables = room.members.filter((m) => m.id !== user.id)
  const sky = loaded && !entries.length && personal
  const canSend = !!(text.trim() || files.length) && !pending && !uploading
  const refetch = useCallback(async () => {
    const cycle = ++attempt.current
    try {
      const rows = await api<Message[]>(messagesPath)
      if (cycle === attempt.current) {
        setEntries(rows)
        setError('')
        ready(true)
      }
    } catch (e) {
      if (cycle === attempt.current) setError(errorMessage(e))
    }
  }, [api, messagesPath])
  useEffect(() => {
    void refetch()
    return () => {
      attempt.current++
    }
  }, [refetch, revision])
  useEffect(() => {
    if (!working) return
    const timer = setInterval(() => {
      if (!document.hidden) void refetch()
    }, 750)
    return () => clearInterval(timer)
  }, [refetch, working?.id])
  useEffect(() => {
    const seq = entries.at(-1)?.seq
    if (!room.unread || !seq || !loaded || document.hidden) return
    void api('/api/conversations/' + room.id + '/read', jsonPost({ seq }))
      .then(refresh)
      .catch(() => {})
  }, [loaded, entries.at(-1)?.seq, room.unread, room.id, api, refresh])
  useEffect(() => {
    if (text || files.length || mentionIds.length || replyTo || sending)
      localStorage.setItem(
        draftKey,
        JSON.stringify({
          text,
          attachments: files,
          mentions: mentionIds,
          replyTo,
          clientMessageId: sending?.clientMessageId,
        }),
      )
    else localStorage.removeItem(draftKey)
  }, [text, files, mentionIds, replyTo, sending, draftKey])
  useLayoutEffect(() => {
    const list = feed.current
    if (!list || !follow || !list.firstElementChild) return
    const scroll = () => {
      list.scrollTop = list.scrollHeight
    }
    const observer = new ResizeObserver(scroll)
    observer.observe(list.firstElementChild)
    observer.observe(list)
    scroll()
    return () => observer.disconnect()
  }, [follow])
  function modify() {
    if (!pending) setSending(undefined)
  }
  async function send(e: FormEvent) {
    e.preventDefault()
    if (!canSend) return
    const draft: Draft = sending ?? {
      text: text.trim(),
      clientMessageId: crypto.randomUUID(),
      replyTo,
      mentions: mentionIds,
      attachments: files,
    }
    setPending(true)
    setSending(draft)
    showMentions(false)
    try {
      await api<Message>(messagesPath, jsonPost(draft))
      setText('')
      setFiles([])
      setMentionIds([])
      setSending(undefined)
      reply(undefined)
      setFollow(true)
      localStorage.removeItem(draftKey)
      await refetch()
      refresh()
    } catch (e) {
      toast(errorMessage(e))
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) setSending(undefined)
    } finally {
      setPending(false)
      input.current?.focus()
    }
  }
  async function addFiles(selection: FileList | null) {
    if (!selection) return
    setUploading(true)
    modify()
    try {
      for (const item of Array.from(selection)) {
        const body = new FormData()
        body.append('file', item)
        const file = await api<Attachment>('/api/files', { method: 'POST', body })
        setFiles((prev) => [...prev, file])
      }
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      setUploading(false)
      if (upload.current) upload.current.value = ''
    }
  }
  async function download(url: string, name: string) {
    try {
      const response = await client.request(url)
      await saveAttachment(await response.blob(), name)
    } catch (e) {
      toast(errorMessage(e))
    }
  }
  async function control(message: Message, action: 'stop' | 'retry') {
    try {
      await api(
        '/api/runs/' + message.runId + '/' + action,
        jsonPost(action === 'retry' ? { clientRequestId: crypto.randomUUID() } : {}),
      )
      void refetch()
      refresh()
    } catch (e) {
      toast(errorMessage(e))
    }
  }
  async function copy(message: Message) {
    try {
      await navigator.clipboard.writeText(message.text)
      setCopy(message.id)
      setTimeout(() => setCopy(undefined), 1800)
    } catch {
      toast('请长按文字后选择复制')
    }
  }
  function choosePerson(p: Participant) {
    setMentionIds((ids) => Array.from(new Set([...ids, p.id])))
    showMentions(false)
    setText((v) => (v.endsWith('@') ? v.slice(0, -1) : v))
    modify()
    input.current?.focus()
  }
  const composer = (
    <form className="vb-compose" onSubmit={send} ref={form}>
      {mentionList && (
        <div className="vb-chooser">
          {mentionables.map((person) => (
            <button key={person.id} type="button" onClick={() => choosePerson(person)}>
              {senderName(person, view)}
              <small>
                {person.ownerId === user.id
                  ? '我的助手'
                  : person.kind === 'agent'
                    ? 'AI 助手 · ' + person.id.slice(-5)
                    : person.id.slice(-5)}
              </small>
            </button>
          ))}
          {!mentionables.length && <span>还没有其他成员</span>}
        </div>
      )}
      {replyTarget && (
        <div className="vb-reply">
          回复 {senderName(replyTarget.sender, view)} · {replyTarget.text.slice(0, 44)}
          <button
            type="button"
            aria-label="取消引用"
            onClick={() => {
              modify()
              reply(undefined)
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {(files.length > 0 || mentionIds.length > 0) && (
        <div className="vb-chips">
          {mentionIds.map((id) => (
            <button
              type="button"
              key={id}
              onClick={() => {
                modify()
                setMentionIds((ids) => ids.filter((v) => v !== id))
              }}
            >
              @{mentionables.find((m) => m.id === id)?.name}
              <X size={14} />
            </button>
          ))}
          {files.map((file) => (
            <button
              type="button"
              key={file.id}
              onClick={() => {
                modify()
                setFiles((rows) => rows.filter((f) => f.id !== file.id))
              }}
            >
              <FileText size={14} />
              {file.name}
              <X size={14} />
            </button>
          ))}
        </div>
      )}
      <Textarea
        autoResize
        aria-label="输入消息"
        rows={sky ? 2 : 1}
        ref={input}
        value={text}
        readOnly={pending}
        placeholder={
          personal ? '和 ' + profile.assistant + ' 聊聊…' : isGroup ? '输入消息，@ 提及助手' : '输入消息…'
        }
        onValueChange={(value) => {
          modify()
          setText(value)
          showMentions(isGroup && value.endsWith('@'))
        }}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault()
            void addFiles(e.clipboardData.files)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') showMentions(false)
          if (
            e.key === 'Enter' &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            e.keyCode !== 229 &&
            !matchMedia('(pointer:coarse)').matches
          ) {
            e.preventDefault()
            form.current?.requestSubmit()
          }
        }}
      />
      <div className="vb-composer-actions">
        <input hidden type="file" multiple ref={upload} onChange={(e) => void addFiles(e.target.files)} />
        <button
          className="vb-icon"
          aria-label="添加附件"
          title="添加附件"
          type="button"
          disabled={uploading || pending}
          onClick={() => upload.current?.click()}
        >
          {uploading ? <LoaderCircle className="vb-spin" /> : <Paperclip />}
        </button>
        {isGroup && (
          <button className="vb-icon" aria-label="提及成员" type="button" onClick={() => showMentions((v) => !v)}>
            <AtSign />
          </button>
        )}
        {personal && (
          <button type="button" className="vb-icon" title="发起群聊" aria-label="发起群聊" onClick={openGroup}>
            <UserRoundPlus />
          </button>
        )}
        <span className="vb-flex" />
        {personal && view.community && (
          <button type="button" className="vb-consult" onClick={() => setHandoff(true)}>
            <HandHeart size={16} />
            专属顾问
          </button>
        )}
        {sending && !pending && <span className="vb-retry">待重试</span>}
        {working && !canSend ? (
          <button
            type="button"
            className="vb-submit"
            onClick={() => control(working, 'stop')}
            aria-label="停止生成"
          >
            <Square size={15} fill="currentColor" />
          </button>
        ) : (
          <button className="vb-submit" type="submit" disabled={!canSend} aria-label="发送">
            <ArrowUp size={21} />
          </button>
        )}
      </div>
    </form>
  )
  const welcome =
    room.kind === 'topic'
      ? room.title
      : (new Date().getHours() < 12 ? '早上好' : new Date().getHours() < 18 ? '下午好' : '晚上好') +
        '，' +
        (profile.nickname || user.name)
  return (
    <div className={'vb-chat' + (sky ? ' vb-empty' : '')}>
      <div
        ref={feed}
        className="vb-feed"
        onScroll={(e) => {
          const el = e.currentTarget
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 95)
        }}
      >
        <div className="vb-flow">
          {error && (
            <button className="vb-warning" onClick={refetch}>
              {error} · 重试
            </button>
          )}
          {!loaded && !error && (
            <div className="vb-loading">
              <Bloom />
            </div>
          )}
          {sky && (
            <div className="vb-welcome">
              <h1>
                <Bloom />
                {welcome}
              </h1>
              {composer}
              <div className="vb-prompts">
                {prompts.map(([label, suggestion], i) => {
                  const Icon = [Compass, ArrowUp, RefreshCcw][i]
                  return (
                    <button
                      type="button"
                      key={label}
                      onClick={() => {
                        modify()
                        setText(suggestion)
                        input.current?.focus()
                      }}
                    >
                      <Icon size={15} />
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          {loaded && !entries.length && !personal && (
            <div className="vb-conversation-empty">
              <Bloom />
              <h2>{room.title}</h2>
              <p>
                {room.kind === 'ops'
                  ? '询问活动数据，或为一条服务请求准备回复。'
                  : isGroup
                    ? '欢迎加入，点名群内的助手即可请它帮忙。'
                    : '发出第一条消息吧。'}
              </p>
            </div>
          )}
          {entries.map((m) => {
            const me = m.sender.id === user.id
            const who = senderName(m.sender, view)
            const agent = m.sender.kind === 'agent'
            const quote = m.replyTo ? entries.find((item) => item.id === m.replyTo) : null
            return (
              <article className={'vb-message' + (me ? ' vb-owner' : '')} key={m.id}>
                {!me && (
                  <div className="vb-byline">
                    {agent ? <Bloom /> : <span className="vb-initial">{who.slice(-1)}</span>}
                    <strong>{who}</strong>
                    {agent && <small>AI</small>}
                    <time>{formatTime(m.createdAt)}</time>
                  </div>
                )}
                <div className={'vb-bubble' + (m.status === 'failed' ? ' vb-failure' : '')}>
                  {quote && (!agent || isGroup) && (
                    <blockquote>
                      {senderName(quote.sender, view)} · {quote.text.slice(0, 110)}
                    </blockquote>
                  )}
                  {!!m.mentions?.length && (
                    <div className="vb-mentions">
                      {m.mentions.map((id) => (
                        <span key={id}>@{room.members.find((p) => p.id === id)?.name || '成员'} </span>
                      ))}
                    </div>
                  )}
                  {m.attachments?.map((file) => (
                    <button
                      key={file.id}
                      className="vb-file"
                      onClick={() => download('/api/files/' + encodeURIComponent(file.id), file.name)}
                    >
                      <FileText size={18} />
                      {file.name}
                      <Download size={16} />
                    </button>
                  ))}
                  {m.toolSteps?.length ? <ToolSteps steps={m.toolSteps} /> : null}
                  {agent ? (
                    <div className="vb-md">
                      <Markdown
                        remarkPlugins={[gfm]}
                        components={{
                          img: ({ alt }) => <span>{alt}</span>,
                          a: ({ href, children }) =>
                            href?.startsWith('/api/files/') ? (
                              <button className="vb-file" onClick={() => download(href, String(children))}>
                                <Download size={16} />
                                {children}
                              </button>
                            ) : href?.startsWith('https://') ? (
                              <a href={href} target="_blank" rel="noreferrer">
                                {children}
                              </a>
                            ) : (
                              <span>{children}</span>
                            ),
                        }}
                      >
                        {m.text}
                      </Markdown>
                    </div>
                  ) : (
                    <span className="vb-plain">{m.text}</span>
                  )}
                  {m.status === 'streaming' && (
                    <span className="vb-working" aria-label="正在生成">
                      <i />
                      <i />
                      <i />
                    </span>
                  )}
                  {m.status === 'stopped' && <small className="vb-muted">已停止</small>}
                </div>
                {m.status !== 'streaming' && (
                  <div className="vb-message-actions">
                    {me && <time>{formatTime(m.createdAt)}</time>}
                    <button className="vb-icon" title="复制" aria-label="复制" onClick={() => copy(m)}>
                      {copied === m.id ? <Check /> : <Copy />}
                    </button>
                    <button
                      className="vb-icon"
                      title="引用回复"
                      aria-label="引用回复"
                      onClick={() => {
                        modify()
                        reply(m.id)
                        input.current?.focus()
                      }}
                    >
                      <Reply />
                    </button>
                    {agent && m.runId && (
                      <button
                        className="vb-icon"
                        aria-label="重新生成"
                        title="重新生成"
                        onClick={() => control(m, 'retry')}
                      >
                        <RefreshCcw />
                      </button>
                    )}
                  </div>
                )}
              </article>
            )
          })}
          {personal && <GroupProposal {...view} roomId={room.id} />}
          {personal && <PendingCards {...view} roomId={room.id} />}
        </div>
      </div>
      {!sky && (
        <div className="vb-dock">
          {!follow && (
            <button className="vb-latest" onClick={() => setFollow(true)} aria-label="跳至最新消息">
              <ArrowDown size={17} />
            </button>
          )}
          {composer}
        </div>
      )}
      {handoff && <Handoff {...view} roomId={room.id} messages={entries} onClose={() => setHandoff(false)} />}
    </div>
  )
}
