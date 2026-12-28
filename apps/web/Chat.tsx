import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown } from '../../packages/ui/icons'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { jsonPost, type Conversation, type Message, type Participant, type ViewProps } from '../../packages/contracts'
import { HttpError, type createClient } from '../../packages/client-runtime'
import { conversationRuns, RunHistory, useAdvancedControls } from '../../packages/agent-ui'
import { PendingCards } from '../../packages/personal/view'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { Bloom } from './ui'
import { draftKey, useChatDraft } from './ChatDraft'
import { ChatComposer } from './ChatComposer'
import { ChatMessage, chatError } from './ChatMessage'
import { useDestination } from '../../packages/device-client'

const Handoff = lazy(async () => ({ default: (await import('../../modules/community/view')).Handoff }))

type Props = {
  view: ViewProps
  client: ReturnType<typeof createClient>
  room: Conversation
  server: string
  instanceId: string
  openGroup: () => void
}

function memberLabels(members: Participant[], { profile, user }: ViewProps) {
  const names = new Map(members.map(person => [person.id, person.id === 'agent:' + user.id ? profile.assistant : person.name]))
  const labels = new Map<string, string>()
  for (const person of members) {
    const name = names.get(person.id)!
    const matches = members.filter(other => names.get(other.id) === name)
    if (matches.length === 1) {
      labels.set(person.id, name)
      continue
    }
    const owner = person.ownerId && names.get(person.ownerId)
    const uniqueOwner = owner && matches.every(other => other.id === person.id || names.get(other.ownerId ?? '') !== owner)
    const suffix = person.ownerId === user.id || person.id === 'agent:' + user.id
      ? t('我的助手', 'My assistant')
      : uniqueOwner ? t(owner + '的助手', owner + '’s assistant') : person.id
    labels.set(person.id, name + ' · ' + suffix)
  }
  return labels
}

function useMessages(view: ViewProps, path: string) {
  const { api, revision } = view
  const [entries, setEntries] = useState<Message[]>()
  const [error, setError] = useState<unknown>()
  const load = useRef(() => {})
  const lastReceipt = useRef(0)
  const streaming = entries?.some(message => message.status === 'streaming')
  useEffect(() => {
    let active = true
    let fetching = false
    let queued = false
    async function refetch() {
      if (fetching) {
        queued = true
        return
      }
      fetching = true
      const receipt = lastReceipt.current
      try {
        const rows = await api<Message[]>(path)
        if (!active) return
        if (receipt !== lastReceipt.current) {
          queued = true
          return
        }
        setEntries(rows)
        setError(undefined)
      } catch (reason) {
        if (!active) return
        if (reason instanceof HttpError && [403, 404].includes(reason.status)) setEntries(undefined)
        setError(reason)
      } finally {
        fetching = false
        if (active && queued) {
          queued = false
          void refetch()
        }
      }
    }
    load.current = refetch
    return () => { active = false }
  }, [api, path])
  useEffect(() => { load.current() }, [revision, api, path])
  useEffect(() => {
    if (!streaming) return
    const timer = setInterval(() => {
      if (!document.hidden) load.current()
    }, 750)
    return () => clearInterval(timer)
  }, [streaming])
  function received(sent: Message) {
    lastReceipt.current++
    setEntries(rows => {
      if (rows?.some(row => row.id === sent.id)) return rows
      return [...(rows ?? []), sent].sort((a, b) => a.seq - b.seq)
    })
    view.refresh()
  }
  return { entries, error, received, retry: () => load.current() }
}

function useFeed(entries: Message[] | undefined, room: Conversation, view: ViewProps) {
  const { api, refresh } = view
  const feed = useRef<HTMLDivElement>(null)
  const [paused, pause] = useState<Map<string, number>>()
  const seq = entries?.at(-1)?.seq
  const changed = paused && entries?.some(row => paused.get(row.id) !== row.version)
  function onScroll() {
    const list = feed.current!
    if (list.scrollHeight - list.scrollTop - list.clientHeight <= 24) pause(undefined)
    else if (!paused) pause(new Map(entries?.map(row => [row.id, row.version])))
  }
  function latest() {
    pause(undefined)
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }
  useLayoutEffect(() => {
    const list = feed.current
    if (!list || !list.firstElementChild || paused) return
    const scroll = () => { list.scrollTop = list.scrollHeight }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(list.firstElementChild)
    observer.observe(list)
    return () => observer.disconnect()
  }, [paused])
  useEffect(() => {
    if (paused || !room.unread || !seq) return
    function markRead() {
      if (document.hidden) return
      void api('/api/conversations/' + encodeURIComponent(room.id) + '/read', jsonPost({ seq }))
        .then(refresh)
        .catch(() => {})
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [api, refresh, room.id, room.unread, seq, paused])
  return { feed, onScroll, latest, paused, changed }
}

export function Chat(props: Props) {
  const key = draftKey(props.server, props.instanceId, props.view.user.id, props.room.id)
  return <RoomChat key={key} {...props} draftKey={key} />
}

function RoomChat({ view, client, room, openGroup, draftKey }: Props & { draftKey: string }) {
  const { api, user, refresh, toast } = view
  const personal = room.kind === 'main' || room.kind === 'topic'
  const { target, wake } = useDestination(room.id)
  const path = '/api/conversations/' + encodeURIComponent(room.id) + '/messages'
  const { entries, error, received, retry } = useMessages(view, path)
  const { feed, onScroll, latest, paused, changed } = useFeed(entries, room, view)
  const draft = useChatDraft(api, draftKey)
  const [handoff, setHandoff] = useState(false)
  const [controlling, setControlling] = useState<string>()
  const [inspected, inspect] = useState<string>()
  const advanced = useAdvancedControls()
  const input = useRef<HTMLTextAreaElement>(null)
  const chat = useRef<HTMLDivElement>(null)
  const locale = getLocale()
  const names = useMemo(() => memberLabels(room.members, view), [room.members, user.id, view.profile.assistant, locale])
  const messages = useMemo(() => new Map(entries?.map(row => [row.id, row])), [entries])
  const insights = useMemo(() => advanced ? conversationRuns(messages, user.id, room.kind === 'group') : null,
    [advanced, messages, room.kind, user.id])
  const welcome = personal && entries?.length === 0
  const working = entries?.find(row => row.status === 'streaming' && row.runId &&
    (room.kind !== 'group' || messages.get(row.replyTo ?? '')?.sender.id === user.id))

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const panel = chat.current
    if (!viewport || !panel) return
    // Some mobile browsers shrink only the visual viewport when the keyboard opens.
    const fitKeyboard = () => {
      const available = viewport.height + viewport.offsetTop - panel.getBoundingClientRect().top
      panel.style.maxHeight = viewport.scale === 1 && available > 0 ? available + 'px' : ''
    }
    fitKeyboard()
    viewport.addEventListener('resize', fitKeyboard)
    viewport.addEventListener('scroll', fitKeyboard)
    return () => {
      viewport.removeEventListener('resize', fitKeyboard)
      viewport.removeEventListener('scroll', fitKeyboard)
    }
  }, [])

  const control = useCallback(async (message: Message, action: 'stop' | 'retry') => {
    if (!message.runId || controlling) return
    setControlling(message.runId)
    try {
      await api('/api/runs/' + encodeURIComponent(message.runId) + '/' + action,
        jsonPost(action === 'retry' ? { clientRequestId: crypto.randomUUID() } : {}))
      refresh()
    } catch (reason) {
      toast(chatError(reason))
    } finally {
      setControlling(undefined)
    }
  }, [api, toast, refresh, controlling])
  const reply = useCallback((id: string) => {
    draft.edit({ replyTo: id })
    input.current?.focus()
  }, [draft.edit])
  const history = useMemo(() => entries?.map(message => (
    <ChatMessage
      key={message.id}
      message={message}
      quote={messages.get(message.replyTo ?? '')}
      names={names}
      userId={user.id}
      group={room.kind === 'group'}
      client={client}
      toast={toast}
      onReply={draft.state.pending ? undefined : reply}
      control={control}
      controlling={controlling}
      inspect={insights?.runs.has(message.id) ? () => inspect(message.runId) : undefined}
    />
  )), [entries, messages, names, user.id, room.kind, client, toast, draft.state.pending, reply, control, controlling, locale, insights])

  return (
    <div className={'vb-chat' + (welcome ? ' vb-empty' : '')} ref={chat}>
      <div className="vb-feed" ref={feed} onScroll={onScroll} tabIndex={welcome ? -1 : 0}
        role="region" aria-label={t('对话记录', 'Conversation history')}>
        <div className="vb-flow">
          {!!error && (
            <Button className="vb-chat-warning" variant="ghost" onClick={retry}>
              {chatError(error)} · {t('重试加载', 'Reload')}
            </Button>
          )}
          {!entries && !error && (
            <div className="vb-loading" role="status" aria-label={t('正在加载对话', 'Loading conversation')}>
              <Bloom />
            </div>
          )}
          {entries?.length === 0 && !personal && (
            <div className="vb-conversation-empty">
              <Bloom />
              <h2>{room.title}</h2>
              <p>{room.kind === 'ops'
                ? t('询问活动数据，或为一条服务请求准备回复。', 'Ask about events or draft a reply to a service request.')
                : room.kind === 'group'
                  ? t('用 @ 选择助手，或直接回复它的消息。', 'Choose an assistant with @ or reply to its message.')
                  : t('发出第一条消息吧。', 'Send a message to get started.')}</p>
            </div>
          )}
          {history}
          {personal && <GroupProposal {...view} roomId={room.id} />}
          {personal && <PendingCards {...view} roomId={room.id} />}
        </div>
      </div>
      <div className="vb-dock">
        {paused && !welcome && (
          <Button className="vb-latest" data-ui-round="" onClick={latest}>
            <ArrowDown size={16} />{changed ? t('有新消息', 'New messages') : t('回到最新', 'Jump to latest')}
          </Button>
        )}
        <ChatComposer {...{ draft, view, room, welcome, personal, names, input, openGroup, working }}
          replyTarget={messages.get(draft.state.replyTo ?? '')}
          loaded={!!entries}
          onLastRun={insights?.lastRun ? () => inspect(insights.lastRun) : undefined}
          openHandoff={() => setHandoff(true)}
          stop={() => working && control(working, 'stop')}
          controlling={!!controlling}
          send={async () => {
            latest()
            const sent = await draft.send(path, personal ? target : undefined)
            if (sent && personal) wake?.()
            if (sent) received(sent)
          }}
        />
      </div>
      {insights && inspected && (
        <RunHistory api={api} runs={Array.from(insights.runs.values())} selected={inspected} select={inspect} />
      )}
      {handoff && <Suspense fallback={<div className="vb-toast" role="status">{t('正在加载…', 'Loading…')}</div>}>
        <Handoff {...view} roomId={room.id} messages={entries ?? []} onClose={() => setHandoff(false)} />
      </Suspense>}
    </div>
  )
}
