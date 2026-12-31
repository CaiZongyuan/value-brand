import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, Smartphone } from '../../packages/ui/icons'
import { Button, IconButton } from '../../packages/ui/controls'
import { t, useLocale } from '../../packages/ui/i18n'
import { jsonPost, type Conversation, type Message, type ViewProps } from '../../packages/contracts'
import type { createClient } from '../../packages/client-runtime'
import type { LocalAppIntent } from '../../packages/client-runtime/draft'
import { accessLost, conversationHistory, type ChatSyncView } from '../../packages/client-runtime/messages'
import { NativePage, useNativeChat, type NativeRoute } from './useNativeChat'
import { useNativeChecklists } from './useNativeChecklists'
import { conversationRuns, RunHistory, useConversationDisplay } from '../../packages/agent-ui'
import { useConversationInsights } from '../../packages/agent-ui/conversation-insights'
import { ConversationBar } from '../../packages/agent-ui/ConversationBar'
import { PendingCards } from '../../packages/personal/view'
import { GroupProposal } from '../../packages/directory/GroupProposal'
import { identity } from '../../packages/directory/shared'
import { Bloom } from './ui'
import { draftKey, useChatDraft } from './ChatDraft'
import { ChatComposer, chatPrompts } from './ChatComposer'
import { canDictate, emptyDraft, type VoiceOptions } from './VoiceChat'
import type { NativeVoice } from '../../packages/contracts/native-chat'
import type { ComposeTool } from '../mobile/native-chat'
import { SpeechService } from './localSpeech'
import { useVoicePreferences } from './VoiceSettings'
import { ChatMessage, chatError } from './ChatMessage'
import { useDestination } from '../../packages/device-client'
import { AssistantHome, type AssistantSlot } from './AssistantHome'
import { appAction, useInlineApps } from '../../packages/light-apps/widgets/inline'
import type { WidgetHost } from '../../packages/light-apps/widgets/types'
import { aboutApps } from '../../packages/light-apps/guidance'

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
  appGeneration?: boolean
  appHost?: WidgetHost
  inlineApps?: boolean
  onDevelopment?: (id: string) => void
  assistant?: AssistantSlot
  native?: NativeRoute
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

function useMessages(view: ChatSyncView, roomId: string, paged: boolean) {
  const { api, messageRevision = view.revision } = view
  const [entries, setEntries] = useState<Message[]>()
  const [error, setError] = useState<unknown>()
  const [hasEarlier, setHasEarlier] = useState(false)
  const history = useRef<ReturnType<typeof conversationHistory>>(null)
  const [startPaged] = useState(paged)
  useLayoutEffect(() => {
    const stream = conversationHistory(api, roomId, startPaged, (rows, reason, earlier) => {
      setEntries(rows)
      setError(reason)
      setHasEarlier(!!earlier)
    })
    history.current = stream
    return () => {
      history.current = null
      stream.close()
    }
  }, [api, roomId, startPaged])
  useEffect(() => { void history.current?.refetch() }, [messageRevision, api, roomId])
  const read = useCallback((seq: number) => {
    void history.current?.read(seq, view.refreshRooms ?? view.refresh)
  }, [view.refreshRooms, view.refresh])
  function received(sent: Message) {
    if (!history.current) return
    history.current.received(sent)
    const refresh = view.refreshMessages ?? view.refresh
    refresh()
  }
  return { entries, error, received, read, hasEarlier, retry: () => history.current?.refetch(),
    earlier: () => history.current?.earlier(), loadAll: () => history.current?.earlier(true) }
}

function useFeed(entries: Message[] | undefined, room: Conversation, read: (seq: number) => void, visible: boolean) {
  const feed = useRef<HTMLDivElement>(null)
  const [paused, pause] = useState<Map<string, number>>()
  const seq = entries?.at(-1)?.seq
  const changed = paused && entries?.some(row => paused.get(row.id) !== row.version)
  function onScroll() {
    if (!visible) return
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
    if (!visible || !list || !list.firstElementChild || paused) return
    const scroll = () => { list.scrollTop = list.scrollHeight }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(list.firstElementChild)
    observer.observe(list)
    return () => observer.disconnect()
  }, [paused, visible])
  useEffect(() => {
    if (!visible || paused || !room.unread || !seq) return
    const markRead = () => read(seq)
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [visible, read, room.unread, seq, paused])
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

function RoomChat({ view, client, server, instanceId, room, openGroup, draftKey, assistant, source, onLocated, onBuild,
  appGeneration, appHost, inlineApps, onDevelopment, native }: Props & { draftKey: string }) {
  const { api, user, refresh, toast } = view
  const attachmentScope = JSON.stringify([server, instanceId, user.id])
  const personal = room.kind === 'main' || room.kind === 'topic'
  const draft = useChatDraft(api, draftKey, (source, intent) => {
    void apps.accept(source, intent, source.text, true)
  })
  const state = draft.state
  const { target, pending: awaitingDevice, wake, approval, label, available: hasDestination } = useDestination(room.id,
    state.clientMessageId ? state.execution ?? null : undefined)
  const path = '/api/conversations/' + encodeURIComponent(room.id) + '/messages'
  const paged = !!native && !native.full && !source && !state.replyTo
  const { entries, error, received, retry, read, earlier, loadAll, hasEarlier } = useMessages(view, room.id, paged)
  const apps = useInlineApps(personal ? appHost : undefined, room.id, entries)
  const [editorRequest, setEditorRequest] = useState<string>()
  const canGenerate = inlineApps && !!appHost?.develop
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
  const [tool, setTool] = useState<ComposeTool>()
  const [voiceMode, setVoiceMode] = useState<NativeVoice['mode']>()
  const [contextHint, setContextHint] = useState(false)
  const [homeOpen, setHomeOpen] = useState(false)
  const [controlling, setControlling] = useState<string>()
  const busyRun = useRef(false)
  const [inspected, inspect] = useState<string>()
  const preferences = useConversationDisplay()
  const display = room.kind === 'direct' && !room.members.some(member => member.kind === 'agent') ? undefined : preferences
  const advanced = !!display
  const [context, setContext] = useState<{ runId?: string }>()
  const enabled = !!display && (display.context || display.thinking !== 'hidden' || display.tools !== 'hidden' || !!context)
  const input = useRef<HTMLTextAreaElement>(null)
  const mentionCaret = useRef<number | null>(null)
  const chat = useRef<HTMLDivElement>(null)
  const locale = useLocale()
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
  const inCall = !!native && !native.full && voiceMode === 'live'
  const resume = !!source || (!inCall && !native?.returning && !!(working || error || room.unread || state.replyTo || state.clientMessageId))
  const garden = resume ? undefined : landing
  const welcome = personal && !garden && !resume && !editorRequest && entries?.length === 0
  const mobile = !!native
  const unsupported = useMemo(() => mobile && entries?.some(row =>
    row.conversationId !== room.id || (!native?.landing && 'localApp' in row && row.localApp === true) ||
    !native?.landing && row.sender.kind === 'agent' && row.text.includes('/api/files/')),
  [mobile, native?.landing, entries, room.id])
  const unavailable = !entries && (!!error || navigator.onLine === false)
  const group = room.kind === 'group'
  const member = room.members.some(person => person.kind === 'human' && person.id === user.id)
  const permitted = personal ? room.ownerId === user.id : member && (group || room.kind === 'direct')
  const supported = permitted && !unsupported && !source && !homeOpen && !handoff && !context && !inspected && !approval &&
    (garden ? !state.replyTo && (inCall || !state.clientMessageId) : !advanced) &&
    !(group && state.text.includes('@')) && (personal || (!state.execution && !state.voiceCall)) &&
    !state.attachments.length && !state.mentions.length && !state.uploading && !state.uploadError &&
    !unavailable && !accessLost(error) && !accessLost(state.sendError) &&
    !(state.replyTo && entries && !messages.has(state.replyTo))
  const checklists = useNativeChecklists(attachmentScope, messages,
    !!native && personal && supported && !native.full && !native.landing && !native.blocked,
    localRequest, native?.showFull)
  const rows = useMemo(() => mobile && supported && !native?.landing && entries?.map(message => {
    const { id, seq, version, status, sender } = message
    const original = message.replyTo ? messages.get(message.replyTo) : undefined
    const allowed = !!message.runId && sender.kind === 'agent' && !controlling &&
      (personal || (group && original?.sender.id === user.id && names.has(sender.id)))
    const mentions = message.mentions?.map(id => '@' + (names.get(id) ?? t('成员', 'Member')))
    const text = mentions?.length ? mentions.join(' ') + '\n' + message.text : message.text
    return {
      id, seq, version, status, text, replyTo: original?.id,
      mine: sender.id === user.id, name: names.get(sender.id) ?? sender.name,
      attachments: message.attachments, toolSteps: message.toolSteps,
      checklist: checklists.rows.get(id),
      canStop: allowed && status === 'streaming', canRegenerate: allowed && status !== 'streaming',
    }
  }), [mobile, native?.landing, entries, supported, names, user.id, controlling, messages, group, personal, locale, checklists.rows])
  const visibleRows = garden && entries ? [] : rows
  const voice: VoiceOptions | undefined = personal && entries && !error ? {
    messages: entries,
    approval,
    assistant: view.profile.assistant,
    modeChanged: setVoiceMode,
    begin: clearAutoRead,
    reduced: display?.motion === false,
    stop: message => control(message, 'stop'),
    send: async readReply => {
      const read = !!readReply && automatic
      const sent = await deliver(read)
      if (sent && !read && !view.refreshMessages) retry()
      return sent
    },
  } : undefined
  const { active: nativeOpen, canReopen, page } = useNativeChat(api, native, supported, native && visibleRows && !state.restoring ? {
    rows: visibleRows, title: room.kind === 'main' ? view.profile.assistant : room.title, locale, garden: native.garden,
    roomKind: native.roomKind, tabs: native.tabs, connection: native.connection,
    target: personal ? label : '', earlier: !garden && hasEarlier,
    draft: { text: state.nextText ?? state.text, replyTo: state.replyTo, pending: !!state.pending, retry: !!state.clientMessageId && !state.pending },
    error: contextHint && state.text === '/context'
      ? t('请在「我的」开启高级控制后查看上下文。', 'Enable advanced controls in Profile to view context.')
      : state.sendError || error ? chatError(state.sendError || error) : undefined,
  } : undefined, { draft, options: voice, automaticReply: readReply ? readReply.id : undefined }, (action, showFull, close) => {
    const current = draft.snapshot()
    if (group && (action.kind === 'edit' || action.kind === 'send') && action.text.includes('@')) {
      mentionCaret.current = action.text.lastIndexOf('@') + 1
      draft.editText(action.text)
      showFull()
      return
    }
    switch (action.kind) {
      case 'checklist':
        checklists.act(action)
        break
      case 'compose':
        if (!personal && action.tool !== 'add') return
        if (document.hidden || current.pending || current.restoring || current.uploading || current.uploadError) return
        if (action.tool === 'destination' && !hasDestination) return
        if ((action.tool === 'voice' || action.tool === 'call') && (!entries || error || !canDictate(current))) return
        if (action.tool === 'call' && (working || !emptyDraft(current))) return
        setTool(action.tool)
        showFull()
        break
      case 'edit':
        setContextHint(false)
        if (action.text !== (current.nextText ?? current.text)) draft.editText(action.text)
        break
      case 'send':
        if (current.pending || !action.text.trim()) break
        if (current.text !== action.text) draft.editText(action.text)
        if (personal && !advanced && action.text === '/context') {
          setContextHint(true)
          break
        }
        void submit(showFull, close)
        break
      case 'retry':
        if (current.clientMessageId && !current.pending) void submit()
        break
      case 'reply':
        if (messages.has(action.id) && messages.get(action.id)?.status !== 'streaming') reply(action.id)
        break
      case 'clearReply':
        if (current.replyTo) draft.edit({ replyTo: undefined })
        break
      case 'read':
        read(action.seq)
        break
      case 'earlier':
        earlier()
        break
      case 'refresh':
        void retry()
        break
      case 'stop': case 'regenerate': {
        const message = messages.get(action.id)
        const row = rows && rows.find(row => row.id === action.id)
        if (message && row && (action.kind === 'stop' ? row.canStop : row.canRegenerate)) {
          void control(message, action.kind === 'stop' ? 'stop' : 'retry')
        }
      }
    }
  })
  useLayoutEffect(() => {
    if (!nativeOpen && tool) setTool(undefined)
  }, [nativeOpen, tool])
  const previousFailure = useRef(state.sendError)
  useLayoutEffect(() => {
    const rejected = previousFailure.current !== state.sendError && accessLost(state.sendError)
    previousFailure.current = state.sendError
    if (!personal && native && (accessLost(error) || (!native.full && rejected))) native.revoked()
  }, [error, state.sendError, personal, mobile, native?.full])
  useLayoutEffect(() => {
    const field = input.current
    const caret = mentionCaret.current
    if (nativeOpen || !field || !caret) return
    mentionCaret.current = null
    if (field.value[caret - 1] !== '@' || field.readOnly) return
    field.focus()
    field.setSelectionRange(caret, caret)
    // Replay the committed trigger through the existing composer so it owns member IDs and keyboard selection.
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '@' }))
  }, [nativeOpen])
  const { feed, onScroll, latest, locate, holdPosition, paused, changed } = useFeed(entries, room, read,
    !nativeOpen && !native?.landing && !garden)
  useEffect(() => {
    if (native && !nativeOpen && !native.landing && hasEarlier && !error) loadAll()
  }, [nativeOpen, native?.landing, hasEarlier, entries, error])

  useLayoutEffect(() => {
    if (resume && landing) landing.continueChat()
  }, [resume, landing])
  useLayoutEffect(() => {
    if (native?.landing) clearAutoRead()
  }, [native?.landing, clearAutoRead])

  useEffect(() => {
    if (!source || source.roomId !== room.id || !entries || (native && hasEarlier && !error)) return
    const original = messages.get(source.messageId)
    if (original) locate(original.seq)
    else toast(t('原消息已不可用', 'The original message is unavailable'))
    onLocated?.()
  }, [source, entries, room.id, messages, onLocated, toast, mobile, hasEarlier, error])

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const panel = chat.current
    if (!viewport || !panel || nativeOpen) return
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
      panel.style.maxHeight = ''
    }
  }, [nativeOpen])

  const control = useCallback(async (message: Message, action: 'stop' | 'retry') => {
    if (!message.runId || busyRun.current) return
    busyRun.current = true
    setControlling(message.runId)
    try {
      await api('/api/runs/' + encodeURIComponent(message.runId) + '/' + action,
        jsonPost(action === 'retry' ? { clientRequestId: crypto.randomUUID() } : {}))
      refresh()
    } catch (reason) {
      toast(chatError(reason))
    } finally {
      busyRun.current = false
      setControlling(undefined)
    }
  }, [api, toast, refresh])
  const reply = useCallback((id: string) => {
    draft.edit({ replyTo: id })
    input.current?.focus()
  }, [draft.edit])
  async function deliver(read = false, close?: () => void, intent?: LocalAppIntent) {
    if (!intent && personal && awaitingDevice && !draft.snapshot().clientMessageId) {
      wake?.()
      toast(t('本机正在连接，请稍后重试或切换执行位置。', 'Connecting this device. Try again or change the execution target.'))
      return
    }
    clearAutoRead()
    const generation = readGeneration.current
    if (read && speech?.onDevice) speech.prepare(voicePreferences?.speaker)
    if (!nativeOpen && !native?.landing) latest()
    if (garden && !inCall) {
      close?.()
      garden.continueChat()
    }
    const sent = await draft.send(path, personal ? target : undefined, intent)
    if (sent && personal) {
      setLocalRequest(sent.id)
      if (!intent) wake?.()
    }
    if (sent) {
      received(sent)
      if (intent && 'localApp' in sent && sent.localApp === true) {
        await apps.accept({ id: sent.id, version: sent.version }, intent, sent.text)
      }
      if (read && readGeneration.current === generation && !document.hidden) {
        setReadSource(sent.id)
        if (!view.refreshMessages) retry()
      }
    }
    return sent
  }
  async function submit(showFull?: () => void, close?: () => void) {
    const { text, attachments, replyTo, mentions, clientMessageId, pending, localApp } = draft.snapshot()
    if (pending || (replyTo && !messages.has(replyTo))) return
    setEditorRequest(undefined)
    const appCommand = personal && onBuild && !attachments.length && !mentions.length && !replyTo && !clientMessageId
    const action = appCommand ? appAction(text, apps.current) : undefined
    const intent = localApp ?? action?.intent
    if (intent && canGenerate && personal) {
      const sending = deliver(false, undefined, intent)
      showFull?.()
      await sending
      return
    }
    if (localApp) {
      toast(t('当前实例暂时无法接续这次应用请求。', 'App requests are unavailable on this server right now.'))
      return
    }
    if (onBuild && action?.editor !== undefined) {
      if (intent) {
        garden?.continueChat()
        showFull?.()
        latest()
        setEditorRequest(action.editor)
        return
      }
      showFull?.()
      onBuild(action.editor)
      draft.edit({ text: '' })
      return
    }
    if (display && text.trim() === '/context' && !attachments.length && !mentions.length && !replyTo) {
      close?.()
      draft.edit({ text: '' })
      setContext({})
      return
    }
    const sending = deliver(automatic, close)
    if (appCommand && showFull && aboutApps(text)) showFull()
    await sending
  }
  const nativeGarden = garden && page ? {
    ...page,
    prompts: chatPrompts(true).map(({ label, text }) => ({ label, text })),
    choose(text: string) {
      const current = draft.snapshot()
      if (!current.text && !current.pending && !current.clientMessageId) draft.editText(text)
    },
  } : undefined
  const question = personal && onBuild && !garden && !nativeOpen && entries?.findLast(row => row.sender.id === user.id)
  const history = useMemo(() => garden || nativeOpen ? undefined : entries?.map(message => (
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
  )), [garden, nativeOpen, entries, messages, names, user.id, room.kind, personal, localRequest, client, attachmentScope, toast, draft.state.pending, reply, control, controlling, locale,
    insights, display, byRun, firstLoaded, loadMore, readReply])
  const conversation = personal && onDevelopment && history ? entries?.map((message, index) => {
    if (message.sender.id !== user.id || !('localApp' in message && message.localApp === true)) return history[index]
    return <Fragment key={message.id}>{history[index]}{apps.reply({ ...message, localApp: true }, message.text, onDevelopment)}</Fragment>
  }) : history

  return (
    <div className={'vb-chat' + (welcome ? ' vb-empty' : '')} ref={chat} data-garden={!!garden || undefined} data-reduced={display?.motion === false || undefined}
      inert={nativeOpen} data-agent-hidden={nativeOpen ? '' : undefined}>
      {page && !garden && <NativePage {...page} />}
      {canReopen && !voiceMode && native?.header && createPortal(
        <IconButton aria-label={t('打开原生对话', 'Open native chat')} onClick={native.reopen}><Smartphone /></IconButton>, native.header)}
      {personal && assistant && <AssistantHome slot={assistant} view={view} room={room} welcome={welcome} nativeOpen={nativeOpen}
        garden={garden && { ...garden, native: nativeGarden, obscured: garden.obscured || inCall }}
        working={working} latest={entries?.at(-1)} typing={!!voiceMode || !!draft.state.text.trim() || !!draft.state.attachments.length}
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
          </Suspense> : conversation}
          {apps.error && <p role="alert" className="vb-error">{apps.error}</p>}
          {onBuild && (editorRequest || question && !('localApp' in question && question.localApp) && aboutApps(question.text)) && (
            <div className="vb-app-help">
              {appGeneration === false && <span>{t('当前服务器尚未提供轻应用生成。可在制作页连接自己的模型，或在服务器升级后重新检测。',
                'This server does not offer app generation yet. Connect your own model in the editor or check again after an upgrade.')}</span>}
              <Button onClick={() => {
                if (editorRequest && state.text.trim() === editorRequest) draft.edit({ text: '' })
                onBuild(editorRequest ?? '')
              }}>{t('打开制作页', 'Open app builder')}</Button>
            </div>
          )}
          {view.community && room.kind === 'ops' && user.role === 'admin' && <Suspense fallback={null}>
            <PollDrafts view={view} />
          </Suspense>}
          {personal && !garden && <GroupProposal {...view} roomId={room.id} />}
          {personal && !garden && <PendingCards {...view} roomId={room.id} />}
        </div>
      </div>
      {!nativeOpen && <div className="vb-dock">
        {paused && !welcome && !garden && (
          <Button className="vb-latest" data-ui-round="" onClick={latest}>
            <ArrowDown size={16} />{changed ? t('有新消息', 'New messages') : t('回到最新', 'Jump to latest')}
          </Button>
        )}
        <ChatComposer {...{ draft, view, room, welcome, personal, names, input, openGroup, working }}
          initialTool={supported && !native?.blocked ? tool : undefined}
          voice={voice}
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
          send={submit}
        />
      </div>}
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
