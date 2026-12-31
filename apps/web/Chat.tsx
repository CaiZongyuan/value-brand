import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown } from '../../packages/ui/icons'
import { Button } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { jsonPost, type Conversation, type Message, type ViewProps } from '../../packages/contracts'
import { HttpError, type createClient } from '../../packages/client-runtime'
import { messageReader, type ChatSyncView } from '../../packages/client-runtime/messages'
import { conversationRuns, RunHistory, useConversationDisplay } from '../../packages/agent-ui'
import { useConversationInsights } from '../../packages/agent-ui/conversation-insights'
import { ConversationBar } from '../../packages/agent-ui/ConversationBar'
import { PendingCards } from '../../packages/personal/view'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { identity } from '../../packages/directory/shared'
import { Bloom } from './ui'
import { draftKey, useChatDraft } from './ChatDraft'
import { ChatComposer } from './ChatComposer'
import { SpeechService } from './localSpeech'
import { useVoicePreferences } from './VoiceSettings'
import { ChatMessage, chatError } from './ChatMessage'
import { useDestination } from '../../packages/device-client'
import { AssistantHome, type AssistantSlot } from './AssistantHome'
import { appRequest } from '../../packages/light-apps/widgets/client'

const Handoff = lazy(async () => ({ default: (await import('../../modules/community/view')).Handoff }))
const GroupPolls = lazy(async () => ({ default: (await import('../../modules/community/Polls')).GroupPolls }))
const PollDrafts = lazy(async () => ({ default: (await import('../../modules/community/Polls')).PollDrafts }))
const ContextPanel = lazy(() => import('../../packages/agent-ui/context'))

type Props = {
  view: ChatSyncView
  client: ReturnType<typeof createClient>
  room: Conversation
  server: string
  instanceId: string
  openGroup: () => void
  onBuild?: (prompt: string) => void
  assistant?: AssistantSlot
  source?: { roomId: string; messageId: string }
  onLocated?: () => void
}

function memberLabels(room: Conversation, { profile, user }: ViewProps) {
  const people = room.members.map(person => person.id === 'agent:' + user.id
    ? { ...person, name: profile.assistant } : person)
  return new Map(people.map(person => [person.id,
    room.kind === 'group' ? identity(person, { people, user }) : person.name,
  ]))
}

function useMessages(view: ChatSyncView, path: string) {
  const { api, messageRevision = view.revision } = view
  const [entries, setEntries] = useState<Message[]>()
  const [error, setError] = useState<unknown>()
  const load = useRef(() => {})
  const lastReceipt = useRef(0)
  useEffect(() => {
    const reader = messageReader(api, path)
    const controller = new AbortController()
    const { signal } = controller
    let fetching = false
    let queued = false
    let streaming = false
    let offline = navigator.onLine === false
    let failed = false
    let stalled: ReturnType<typeof setTimeout> | undefined
    async function refetch() {
      clearTimeout(stalled)
      if (fetching || document.hidden || offline) {
        queued = true
        return
      }
      queued = false
      fetching = true
      const receipt = lastReceipt.current
      try {
        const rows = await reader.read(signal, () => setEntries(undefined))
        if (signal.aborted) return
        if (receipt !== lastReceipt.current) {
          queued = true
          return
        }
        reader.remember(rows)
        failed = false
        streaming = rows.some(message => message.status === 'streaming')
        setEntries(rows)
        setError(undefined)
      } catch (reason) {
        if (signal.aborted) return
        failed = true
        if (reason instanceof HttpError && [401, 403, 404, 410].includes(reason.status)) {
          reader.remember([])
          streaming = false
          setEntries(undefined)
        }
        setError(reason)
      } finally {
        fetching = false
        if (!signal.aborted && !document.hidden && !offline) {
          if (queued) void refetch()
          else if (streaming) stalled = setTimeout(refetch, failed ? 4000 : 1000)
        }
      }
    }
    function resume(event: Event) {
      if (event.type === 'offline') offline = true
      if (event.type === 'online') offline = false
      if (document.hidden || offline) clearTimeout(stalled)
      else if (queued || streaming || failed) void refetch()
    }
    load.current = refetch
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    window.addEventListener('offline', resume)
    return () => {
      controller.abort()
      clearTimeout(stalled)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', resume)
    }
  }, [api, path])
  useEffect(() => { load.current() }, [messageRevision, api, path])
  function received(sent: Message) {
    lastReceipt.current++
    setEntries(rows => {
      if (rows?.some(row => row.id === sent.id)) return rows
      return [...(rows ?? []), sent].sort((a, b) => a.seq - b.seq)
    })
    const refresh = view.refreshMessages ?? view.refresh
    refresh()
  }
  return { entries, error, received, retry: () => load.current() }
}

function useFeed(entries: Message[] | undefined, room: Conversation, view: ChatSyncView) {
  const { api, refreshRooms = view.refresh } = view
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
  function holdPosition() {
    if (!paused) {
      pause(new Map(entries?.map(item => [item.id, item.version])))
      requestAnimationFrame(() => {
        const list = feed.current
        if (list && list.scrollHeight <= list.clientHeight) pause(undefined)
      })
    }
  }
  function locate(replySeq: number) {
    const message = entries?.find(item => item.seq === replySeq)
    if (!message) return
    holdPosition()
    requestAnimationFrame(() => {
      const article = document.getElementById('vb-message-' + message.id)
      if (!article || !feed.current?.contains(article)) return
      article.scrollIntoView({ block: 'center' })
      article.focus({ preventScroll: true })
    })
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
        .then(refreshRooms)
        .catch(() => {})
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [api, refreshRooms, room.id, room.unread, seq, paused])
  return { feed, onScroll, latest, locate, holdPosition, paused, changed }
}

export function Chat(props: Props) {
  const key = draftKey(props.server, props.instanceId, props.view.user.id, props.room.id)
  const personal = props.room.kind === 'main' || props.room.kind === 'topic'
  const settings = useVoicePreferences()
  return <SpeechService value={personal ? settings?.service : undefined}>
    <RoomChat key={key} {...props} draftKey={key} />
  </SpeechService>
}

function RoomChat({ view, client, server, instanceId, room, openGroup, draftKey, assistant, source, onLocated, onBuild }: Props & { draftKey: string }) {
  const { api, user, refresh, toast } = view
  const attachmentScope = JSON.stringify([server, instanceId, user.id])
  const personal = room.kind === 'main' || room.kind === 'topic'
  const { target, pending: awaitingDevice, wake } = useDestination(room.id)
  const path = '/api/conversations/' + encodeURIComponent(room.id) + '/messages'
  const { entries, error, received, retry } = useMessages(view, path)
  const { feed, onScroll, latest, locate, holdPosition, paused, changed } = useFeed(entries, room, view)
  const draft = useChatDraft(api, draftKey)
  const [localRequest, setLocalRequest] = useState<string>()
  const voicePreferences = useVoicePreferences()
  const automatic = !!voicePreferences?.automatic && personal
  const speech = voicePreferences?.service
  const [readSource, setReadSource] = useState<string>()
  const readGeneration = useRef(0)
  const clearAutoRead = useCallback(() => {
    readGeneration.current++
    setReadSource(undefined)
  }, [])
  useLayoutEffect(() => {
    if (!automatic) return clearAutoRead()
    document.addEventListener('visibilitychange', clearAutoRead)
    window.addEventListener('offline', clearAutoRead)
    window.addEventListener('pagehide', clearAutoRead)
    return () => {
      readGeneration.current++
      document.removeEventListener('visibilitychange', clearAutoRead)
      window.removeEventListener('offline', clearAutoRead)
      window.removeEventListener('pagehide', clearAutoRead)
    }
  }, [automatic, clearAutoRead])
  const readReply = readSource && entries?.find(row => row.replyTo === readSource && row.runId && row.sender.kind === 'agent')
  const [handoff, setHandoff] = useState(false)
  const [homeOpen, setHomeOpen] = useState(false)
  const [controlling, setControlling] = useState<string>()
  const [inspected, inspect] = useState<string>()
  const preferences = useConversationDisplay()
  const display = room.kind === 'direct' && !room.members.some(member => member.kind === 'agent') ? undefined : preferences
  const advanced = !!display
  const [context, setContext] = useState<{ runId?: string }>()
  const enabled = !!display && (display.context || display.thinking !== 'hidden' || display.tools !== 'hidden' || !!context)
  const input = useRef<HTMLTextAreaElement>(null)
  const chat = useRef<HTMLDivElement>(null)
  const locale = getLocale()
  const names = useMemo(() => memberLabels(room, view), [room.members, room.kind, user.id, view.profile.assistant, locale])
  const messages = useMemo(() => new Map(entries?.map(row => [row.id, row])), [entries])
  const insights = useMemo(() => advanced ? conversationRuns(messages, user.id, room.kind === 'group') : null,
    [advanced, messages, room.kind, user.id])
  const replies = useMemo(() => Array.from(insights?.runs.values() ?? []), [insights])
  const includeThinking = personal && !!display && display.thinking !== 'hidden'
  const activity = useConversationInsights(api, room.id, enabled ? replies : undefined, includeThinking)
  const { loadMore } = activity
  const firstLoaded = includeThinking && activity.more ? activity.runs.at(-1)?.replySeq : undefined
  const byRun = useMemo(() => new Map(activity.runs.map(item => [item.runId, item])), [activity.runs])
  const working = entries?.find(row => row.status === 'streaming' && row.runId &&
    (room.kind !== 'group' || messages.get(row.replyTo ?? '')?.sender.id === user.id))
  const landing = room.kind === 'main' ? assistant?.garden : undefined
  const resume = !!(working || error || source || room.unread || draft.state.replyTo || draft.state.clientMessageId)
  const garden = resume ? undefined : landing
  const welcome = personal && !garden && !resume && entries?.length === 0

  useLayoutEffect(() => {
    if (resume && landing) landing.continueChat()
  }, [resume, landing])

  useEffect(() => {
    if (!source || source.roomId !== room.id || !entries) return
    const original = messages.get(source.messageId)
    if (original) locate(original.seq)
    else toast(t('原消息已不可用', 'The original message is unavailable'))
    onLocated?.()
  }, [source, entries, room.id, messages, onLocated, toast])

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
  async function deliver(read = false) {
    if (personal && awaitingDevice && !draft.snapshot().clientMessageId) {
      wake?.()
      toast(t('本机正在连接，请稍后重试或切换执行位置。', 'Connecting this device. Try again or change the execution target.'))
      return
    }
    clearAutoRead()
    const generation = readGeneration.current
    if (read && speech?.onDevice) speech.prepare(voicePreferences?.speaker)
    latest()
    garden?.continueChat()
    const sent = await draft.send(path, personal ? target : undefined)
    if (sent && personal) {
      setLocalRequest(sent.id)
      wake?.()
    }
    if (sent) {
      received(sent)
      if (read && readGeneration.current === generation && !document.hidden) {
        setReadSource(sent.id)
        if (!view.refreshMessages) retry()
      }
    }
    return sent
  }
  const history = useMemo(() => garden ? undefined : entries?.map(message => (
    <Fragment key={message.id}>
      {message.seq === firstLoaded && <Button variant="ghost" onClick={() => loadMore().catch(reason => toast(chatError(reason)))}>
        {t('加载更早的思考内容', 'Load earlier thinking')}
      </Button>}
      <ChatMessage
        message={message}
        autoRead={readReply === message}
        quote={messages.get(message.replyTo ?? '')}
        names={names}
        userId={user.id}
        group={room.kind === 'group'}
        personal={personal}
        localRequest={localRequest}
        client={client}
        attachmentScope={attachmentScope}
        toast={toast}
        onReply={draft.state.pending ? undefined : reply}
        control={control}
        controlling={controlling}
        display={display && firstLoaded && message.seq < firstLoaded ? { ...display, thinking: 'hidden' } : display}
        activity={message.runId && insights?.runs.has(message.id) ? byRun.get(message.runId) : undefined}
        openContext={display?.context && message.runId && byRun.has(message.runId) && insights?.runs.has(message.id)
          ? () => setContext({ runId: message.runId }) : undefined}
        inspect={insights?.runs.has(message.id) ? () => inspect(message.runId) : undefined}
      />
    </Fragment>
  )), [garden, entries, messages, names, user.id, room.kind, personal, localRequest, client, attachmentScope, toast, draft.state.pending, reply, control, controlling, locale,
    insights, display, byRun, firstLoaded, loadMore, readReply])

  return (
    <div className={'vb-chat' + (welcome ? ' vb-empty' : '')} ref={chat} data-garden={!!garden || undefined} data-reduced={display?.motion === false || undefined}>
      {personal && assistant && <AssistantHome slot={assistant} view={view} room={room} welcome={welcome} garden={garden}
        working={working} latest={entries?.at(-1)} typing={!!draft.state.text.trim() || !!draft.state.attachments.length}
        open={homeOpen} onOpenChange={setHomeOpen} controlling={!!controlling}
        stop={() => working && control(working, 'stop')} />}
      <div className="vb-feed" ref={feed} hidden={!!garden} onScroll={onScroll} tabIndex={welcome ? -1 : 0}
        onClickCapture={event => {
          if ((event.target as Element).closest('.vb-activity button[aria-expanded="false"]')) holdPosition()
        }}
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
          {view.community && room.kind === 'group' ? <Suspense fallback={history}>
            <GroupPolls view={view} room={room}>
              {cards => entries?.map(({ id }, index) => (
                <Fragment key={id}>{history?.[index]}{cards.get(id)}</Fragment>
              ))}
            </GroupPolls>
          </Suspense> : history}
          {view.community && room.kind === 'ops' && user.role === 'admin' && <Suspense fallback={null}>
            <PollDrafts view={view} />
          </Suspense>}
          {personal && !garden && <GroupProposal {...view} roomId={room.id} />}
          {personal && !garden && <PendingCards {...view} roomId={room.id} />}
        </div>
      </div>
      <div className="vb-dock">
        {paused && !welcome && !garden && (
          <Button className="vb-latest" data-ui-round="" onClick={latest}>
            <ArrowDown size={16} />{changed ? t('有新消息', 'New messages') : t('回到最新', 'Jump to latest')}
          </Button>
        )}
        <ChatComposer {...{ draft, view, room, welcome, personal, names, input, openGroup, working }}
          voice={personal && entries && !error ? {
            messages: entries,
            assistant: view.profile.assistant,
            begin: clearAutoRead,
            reduced: display?.motion === false,
            stop: message => control(message, 'stop'),
            send: async readReply => {
              const read = !!readReply && automatic
              const sent = await deliver(read)
              if (sent && !read && !view.refreshMessages) retry()
              return sent
            },
          } : undefined}
          garden={!!garden}
          hideCompanion={homeOpen}
          conversationBar={display && <ConversationBar latest={activity.runs[0]} error={activity.error}
            loading={activity.loading} retry={activity.reload} open={display.context ? () => setContext({}) : undefined} />}
          replyTarget={messages.get(draft.state.replyTo ?? '')}
          loaded={!!entries}
          onLastRun={insights?.lastRun ? () => inspect(insights.lastRun) : undefined}
          onBuild={personal && onBuild ? () => onBuild(draft.state.text.trim()) : undefined}
          openHandoff={() => setHandoff(true)}
          stop={() => working && control(working, 'stop')}
          controlling={!!controlling}
          send={async () => {
            const { text, attachments, replyTo, mentions } = draft.state
            if (personal && onBuild && !attachments.length && !mentions.length && !replyTo && !draft.state.clientMessageId) {
              const goal = appRequest(text)
              if (goal !== undefined) {
                onBuild(goal)
                draft.edit({ text: '' })
                return
              }
            }
            if (display && text.trim() === '/context' && !attachments.length && !mentions.length && !replyTo) {
              draft.edit({ text: '' })
              setContext({})
              return
            }
            await deliver(automatic)
          }}
        />
      </div>
      {insights && inspected && (
        <RunHistory api={api} runs={replies} selected={inspected} select={inspect} />
      )}
      {advanced && context && <Suspense fallback={<div className="vb-toast" role="status">{t('正在加载上下文…', 'Loading context…')}</div>}>
        <ContextPanel view={view} room={room} runs={activity.runs} more={activity.more} loadMore={activity.loadMore}
          locate={seq => { setContext(undefined); garden?.continueChat(); locate(seq) }}
          initialRunId={context.runId} close={() => setContext(undefined)} />
      </Suspense>}
      {handoff && <Suspense fallback={<div className="vb-toast" role="status">{t('正在加载…', 'Loading…')}</div>}>
        <Handoff {...view} roomId={room.id} messages={entries ?? []} onClose={() => setHandoff(false)} />
      </Suspense>}
    </div>
  )
}
