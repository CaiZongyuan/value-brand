import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  Clock3,
  Globe,
  Headphones,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  MessagesSquare,
  Notebook,
  PanelLeft,
  Petals,
  Plus,
  Search,
  Settings2,
  Sparkles,
  SquarePen,
  UserRound,
  UsersRound,
  Workflow,
  X,
} from '../../packages/ui/icons'
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle } from '@ui-sdk/react/drawer'
import { Input, Button, IconButton, Modal } from '../../packages/ui/controls'
import { t, useLocale } from '../../packages/ui/i18n'
import type { MobileTab } from '../../packages/contracts/native-chat'
import { localizeError } from '../../packages/ui/errors'
import {
  jsonPost,
  type User,
  type Conversation,
  type Profile,
} from '../../packages/contracts'
import {
  createClient,
  follow,
  type Connection,
  type ServerInfo,
  type Session,
} from '../../packages/client-runtime'
import { accessLost, forgetHistory, type ChatSyncView } from '../../packages/client-runtime/messages'
import PersonalView from '../../packages/personal/view'
import { roomsForUser, useRequestId, useResource } from '../../packages/directory/shared'
import { CompanionProvider } from '../../packages/companion'
import { AgentControlsProvider } from '../../packages/agent-ui'
import { MemberInvitations } from './MemberInvitations'
import { AttachmentCacheSettings } from './AttachmentCacheSettings'
import { brandName, clientProduct, defaultAssistant } from '../../products/client'
import { AssistantSettings } from './AssistantSettings'
import { AutoReadButton, VoicePreferences } from './VoiceSettings'
import { DeviceProvider } from '../../packages/device-client'
import { draftKey, SessionDrafts } from './ChatDraft'
import { writeCalendar, onNotification, platform, showNotification } from '../mobile/bridge'
import { supportsNativeChat } from '../mobile/native-chat'
import { MobileNavigationBar, useChatTab } from '../mobile/Navigation'
import { mobileSession } from '../mobile/session'
import { Preferences } from './Preferences'
import { Bloom, errorMessage } from './ui'
import { Chat } from './Chat'
import { LocalApps } from './LocalLists'
import { WidgetModelSetup } from './PersonalSetup'
import { instanceHost } from '../../packages/light-apps/widgets/client'
import { discardInlineApps } from '../../packages/light-apps/widgets/inline'
import { stopDevelopment, useDevelopmentTopics } from '../../packages/light-apps/widgets/topics'
import { projectKey, useProjects } from '../../packages/light-apps/projects/library'
import { stopProjectJobs } from '../../packages/light-apps/projects/session'
import { sharedListId } from '../../packages/light-apps/links'
import type { ShareTarget } from './AppShares'
import type { BusinessConsoleProps } from './BusinessConsole'
import { useGardenScene } from './Garden'

type ExtendedBusinessConsoleProps = BusinessConsoleProps & {
  assistantName?: string
  onOpenMainChat?: () => void
}

const Directory = lazy(() => import('../../packages/directory/view'))
const AppShares = lazy(async () => ({ default: (await import('./AppShares')).AppShares }))
const Collaborate = lazy(async () => ({
  default: (await import('../../packages/directory/Collaborate')).Collaborate,
}))
const CommunityView = lazy(() => import('../../modules/community/view'))
const BusinessConsole = lazy<ComponentType<ExtendedBusinessConsoleProps>>(async () => ({
  default: (await import('./BusinessConsole')).BusinessConsole,
}))
const Membership = lazy(() => import('./Membership'))
const MembershipAdmin = lazy(async () => ({ default: (await import('./MembershipAdmin')).MembershipAdmin }))
const ModelAccounts = lazy(async () => ({
  default: (await import('../../modules/community/ModelAccounts')).ModelAccounts,
}))

type Page = MobileTab | 'admin' | 'business' | 'membership' | 'tasks' | 'followups'
type Panel = 'search' | 'members' | 'create' | 'leave' | null

// Refresh lists and cards at most once per second while a reply streams.
function useBatchedRevision() {
  const [revision, bump] = useState(0)
  const next = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refresh = useCallback(() => {
    if (timer.current) return
    function update() {
      timer.current = undefined
      next.current = performance.now() + 1000
      bump(value => value + 1)
    }
    const wait = next.current - performance.now()
    if (wait > 0) timer.current = setTimeout(update, wait)
    else update()
  }, [])
  useEffect(() => () => clearTimeout(timer.current), [])
  return [revision, refresh] as const
}

function pageNames() {
  return {
    messages: t('消息', 'Messages'),
    apps: t('应用', 'Apps'),
    services: t('服务', 'Services'),
    me: t('我的', 'Profile'),
    admin: t('管理面板', 'Admin'),
    business: t('业务控制台', 'Business'),
    membership: t('会员中心', 'Membership'),
    tasks: t('任务', 'Tasks'),
    followups: t('待跟进', 'Follow-ups'),
    chat: t('助手', 'Assistant'),
  }
}

type WorkspaceProps = {
  session: Session
  info: ServerInfo
  signOut: () => void
  onPersonal: () => void
}

export function Workspace(props: WorkspaceProps) {
  const { session, info } = props
  const identity = JSON.stringify([session.server, info.id, session.user.id])
  return <SessionWorkspace key={identity} {...props} />
}

function SessionWorkspace({ session, info, signOut, onPersonal }: WorkspaceProps) {
  useLocale()
  const titles = pageNames()
  const statusText = {
    online: t('已连接', 'Connected'),
    connecting: t('正在连接', 'Connecting…'),
    sync: t('实时通知未连接，消息改为定期同步。', 'Live notifications disconnected. Messages sync periodically.'),
    offline: t('实例连接中断，群聊和同步暂不可用。', 'Server disconnected. Groups and sync are unavailable.'),
  }
  const [account, setAccount] = useState<User>()
  const user = account ?? session.user
  const ready = !!account
  const [roomList, setRooms] = useState<Conversation[]>()
  const rooms = ready && roomList ? roomList : []
  const [roomId, setRoomId] = useState('')
  const [fullChat, setFullChat] = useState(false)
  const [returning, setReturning] = useState(false)
  const [source, setSource] = useState<{ roomId: string; messageId: string }>()
  const [assistantHeader, setAssistantHeader] = useState<HTMLDivElement | null>(null)
  const [page, setPage] = useState<Page>(() =>
    info.community && new URLSearchParams(location.search).get('event') ? 'services' : 'chat',
  )
  const [panel, setPanel] = useState<Panel>(null)
  const [share, setShare] = useState<ShareTarget>()
  const [appPrompt, setAppPrompt] = useState<{ text: string; submitted: boolean; fromLibrary: boolean }>()
  const [resumeTopic, setResumeTopic] = useState<string>()
  const [libraryVisit, visitLibrary] = useState(0)
  const [editingTopic, setEditingTopic] = useState<string>()
  const clientKey = JSON.stringify([session.server, info.id, user.id])
  const widgetTopics = useDevelopmentTopics(clientKey)
  const projects = useProjects(clientKey)
  const developmentTopics = [...widgetTopics, ...projects.records.map(record => ({
    id: projectKey(record.id), title: record.draftTitle, updatedAt: record.updatedAt, working: record.working,
  }))]
  useEffect(() => () => {
    stopDevelopment(clientKey)
    stopProjectJobs(clientKey)
  }, [clientKey])
  const [updatedAppInfo, setUpdatedAppInfo] = useState<ServerInfo>()
  const appInfo = updatedAppInfo ?? info
  const [appRevision, refreshApps] = useState(0)
  const sharing = info.capabilities?.listShares
  const [draft, setDraft] = useState('')
  const [openDrawer, drawer] = useState(false)
  const garden = useGardenScene(clientKey, openDrawer || panel !== null)
  const [compact, toggleCompact] = useState(() => localStorage.getItem('vb-compact') === 'yes')
  const [panelError, setPanelError] = useState('')
  const [leaving, setLeaving] = useState(false)
  const [note, setNote] = useState('')
  const [revision, bump] = useState(0)
  const [status, setStatus] = useState<Connection>('connecting')
  const [connectionAttempt, reconnect] = useState(0)
  const [accountError, setError] = useState('')
  const [roomError, setRoomError] = useState('')
  const error = roomError || accountError
  const [creating, setCreating] = useState(false)
  const { requestId, resetRequest } = useRequestId()
  const expire = useRef<(() => void) | null>(signOut)
  useLayoutEffect(() => {
    expire.current = signOut
    return () => { expire.current = null }
  }, [signOut])
  const client = useMemo(
    () => createClient(session.server, session.token, () => expire.current?.(), session.user.id),
    [session],
  )
  const { api } = client
  const preferences = useResource<Profile>({ api, revision }, ready ? '/api/profile' : null)
  const invitations = useResource<unknown[]>({ api, revision }, ready ? '/api/invitations' : null)
  const profile = preferences.data ?? {
    assistant: defaultAssistant,
    nickname: user.name,
    tone: '',
    instructions: '',
    autoMemory: true,
  }
  const invites = invitations.data?.length ?? 0
  const widgetHost = useMemo(() => instanceHost(clientKey, session, appInfo, api, platform === 'android' || platform === 'ios', setUpdatedAppInfo),
    [clientKey, session, appInfo, api])
  const inlineApps = appInfo.capabilities?.inlineApps === true
  const main = rooms.find((r) => r.kind === 'main')
  const current = page === 'chat' && roomId ? rooms.find((r) => r.id === roomId) : main
  const waitingForRoom = page === 'chat' ? !current : !roomList
  const topics = [...rooms.filter(r => r.kind === 'topic'), ...developmentTopics].sort((a, b) => b.updatedAt - a.updatedAt)
  const appChat = page === 'chat' && (!!appPrompt || !!resumeTopic)
  const active = page === 'chat' && !appChat && ['direct', 'group'].includes(current?.kind ?? '') ? 'messages' : page
  const unread = rooms
    .filter((r) => ['direct', 'group'].includes(r.kind))
    .reduce((n, r) => n + r.unread, invites)
  const [roomRevision, refreshRooms] = useBatchedRevision()
  const previousUnread = useRef(new Map<string, number>())
  const membershipRevision = useRef(0)
  const [cardRevision, refreshCards] = useBatchedRevision()
  const [viewRevision, refreshView] = useState(0)
  const [messageRevision, bumpMessages] = useState(0)
  const [personalRevision, refreshPersonal] = useState(0)
  const [agentRevision, refreshAgent] = useState(0)
  const [pollRevision, refreshPolls] = useState(0)
  const [deviceSignal, wakeDevice] = useState(0)
  const refresh = useCallback(() => bump((v) => v + 1), [])
  const refreshMessages = useCallback(() => {
    refreshRooms()
    bumpMessages(value => value + 1)
  }, [refreshRooms])
  const deferred = useRef(false)
  const syncChanges = useEffectEvent((kinds: Set<string>, keys?: Map<string, Set<string>>) => {
    const removed = keys?.get('removed')
    if (removed) removeRooms(removed)
    if (document.hidden) {
      // Native notifications depend on unread counts. Defer the other views until foreground.
      if (kinds.has('conversation') || kinds.has('read') || removed) refreshRooms()
      deferred.current = true
      return
    }
    if (!kinds.size || kinds.has('device')) wakeDevice(value => value + 1)
    if (!kinds.size || kinds.has('agent')) refreshAgent(value => value + 1)
    if (kinds.has('poll')) refreshPolls(value => value + 1)
    if (!kinds.size || kinds.has('lightSpace') || kinds.has('lightWatch')) refreshApps(value => value + 1)
    const scoped = ['device', 'agent', 'poll', 'conversation', 'read', 'context', 'personal', 'community', 'lightSpace', 'lightWatch']
    if (!kinds.size || [...kinds].some(kind => !scoped.includes(kind)) ||
        keys?.get('personal')?.has(user.id) || keys?.get('community')?.has('assistants')) {
      refresh()
      return
    }
    if (kinds.has('conversation') || kinds.has('read')) refreshRooms()
    if (kinds.has('conversation') && page === 'chat' && current && (!keys || keys.get('conversation')?.has(current.id))) {
      bumpMessages(value => value + 1)
      refreshCards()
    }
    if (kinds.has('personal')) refreshPersonal(value => value + 1)
    if (kinds.has('context') || kinds.has('community') || (kinds.has('agent') && (page === 'admin' || page === 'me'))) {
      refreshView(value => value + 1)
    }
  })
  const toast = useCallback((message: string) => setNote(localizeError(message)), [])
  const navigate = useCallback((next: Page) => {
    setSource(undefined)
    setFullChat(false)
    setReturning(false)
    setAppPrompt(undefined)
    setResumeTopic(undefined)
    if (next === 'apps') visitLibrary(n => n + 1)
    setPage(next)
    drawer(false)
    setPanel(null)
    if (next === 'chat') setRoomId('')
  }, [])
  const barEnabled = ready && !panel && !share && !openDrawer && !leaving
  const chatTab = useChatTab(navigate, barEnabled && supportsNativeChat())
  function removeRooms(removed: Set<string>) {
    membershipRevision.current++
    for (const id of removed) {
      forgetHistory(api, id)
      void discardInlineApps(clientKey, id).catch(reason => toast(errorMessage(reason)))
      previousUnread.current.delete(id)
    }
    setRooms(rows => rows?.filter(room => !removed.has(room.id)))
    if (page === 'chat' && removed.has(roomId)) navigate('messages')
  }
  useEffect(() => {
    if (!sharing) return
    function openLink() {
      if (!location.hash.startsWith('#light=')) return
      const id = sharedListId(location.href, { server: session.server, instance: info.id })
      history.replaceState(history.state, '', location.pathname + location.search)
      if (id) {
        navigate('apps')
        setShare({ link: id })
      } else toast(t('请在分享链接所属实例登录。', 'Sign in to the server that shared this list.'))
    }
    openLink()
    window.addEventListener('hashchange', openLink)
    return () => window.removeEventListener('hashchange', openLink)
  }, [sharing, session.server, info.id, navigate, toast])
  const openRoom = useCallback(
    (id: string, messageId?: string, notification = false) => {
      setAppPrompt(undefined)
      setResumeTopic(undefined)
      setSource(messageId ? { roomId: id, messageId } : undefined)
      setFullChat(!!messageId || notification)
      setReturning(false)
      setRoomId(id)
      setPage('chat')
      setPanel(null)
      drawer(false)
      if (!previousUnread.current.has(id)) refreshRooms()
    },
    [refreshRooms],
  )
  useEffect(() => {
    if (!note) return
    const timeout = setTimeout(() => setNote(''), 3500)
    return () => clearTimeout(timeout)
  }, [note])
  useEffect(() => {
    const host = session.token && (platform === 'android' || platform === 'ios') && mobileSession()
    return follow(api, session, info, (kinds, keys) => syncChanges(kinds, keys), setStatus, platform !== 'web',
      host ? { host, expire: () => expire.current?.() } : undefined)
  }, [api, session, info, connectionAttempt])
  const loadAccount = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const me = await api<User>('/api/me', { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) })
      if (signal.aborted) return
      if (!me?.id || me.id !== session.user.id) {
        setAccount(undefined)
        setRooms(undefined)
        expire.current?.()
        return
      }
      setAccount(me)
      setError('')
      // Role changes may come from outside the account's change stream.
      if (ready && me.role !== user.role) refresh()
    } catch (reason) {
      if (signal.aborted) return
      if (accessLost(reason)) {
        setAccount(undefined)
        setRooms(undefined)
      }
      setError(errorMessage(reason))
    }
  })
  const retryMissing = useEffectEvent(() => {
    if (document.hidden || navigator.onLine === false) return
    if (preferences.failure) preferences.reload()
    if (invitations.failure) {
      invitations.reload()
      if (page === 'messages') refreshView(value => value + 1)
    }
  })
  useEffect(() => {
    if (!preferences.failure && !invitations.failure) return
    const timer = setTimeout(retryMissing, 30000)
    return () => clearTimeout(timer)
  }, [preferences.failure, invitations.failure])
  const revalidate = useEffectEvent((signal: AbortSignal) => {
    if (deferred.current || error || !ready || preferences.failure || invitations.failure) {
      deferred.current = false
      syncChanges(new Set())
      return
    }
    void loadAccount(signal)
  })
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let controller = new AbortController()
    void loadAccount(controller.signal)
    function resume() {
      clearTimeout(timer)
      if (document.hidden || navigator.onLine === false) return
      timer = setTimeout(() => {
        controller.abort()
        controller = new AbortController()
        revalidate(controller.signal)
      }, 120)
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
    }
  }, [api, revision])
  const pushRegistered = useRef(false)
  useEffect(() => onNotification(id => openRoom(id, undefined, true), {
    server: session.server, serverId: info.id, userId: user.id, api, platforms: info.capabilities?.mobilePush,
  }, enabled => { pushRegistered.current = enabled }), [openRoom, session.server, info.id, user.id, api, info.capabilities?.mobilePush])
  const reconcileRooms = useEffectEvent((rows: Conversation[] | undefined, requested: string) => {
    const visible = new Set(rows?.map(room => room.id))
    for (const id of previousUnread.current.keys()) {
      if (!visible.has(id)) {
        forgetHistory(api, id)
        // A denied list hides previews but cannot confirm which trials lost their source.
        if (rows) void discardInlineApps(clientKey, id).catch(reason => toast(errorMessage(reason)))
      }
    }
    if (page === 'chat' && roomId && (roomId === requested || current) && !visible.has(roomId)) navigate('messages')
    setRooms(rows)
  })
  useEffect(() => {
    if (page === 'messages' && roomList) refreshRooms()
  }, [page])
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    const { signal } = controller
    const membership = membershipRevision.current
    api<Conversation[]>('/api/conversations', { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) })
      .then((result) => {
        if (signal.aborted || membership !== membershipRevision.current) return
        const rows = roomsForUser(result, user.id)
        setRoomError('')
        reconcileRooms(rows, roomId)
        for (const r of rows) {
          const previous = previousUnread.current.get(r.id)
          if (document.hidden && !pushRegistered.current && previous !== undefined && r.unread > previous) {
            void showNotification(r.id).catch(() => {})
          }
        }
        previousUnread.current = new Map(rows.map(r => [r.id, r.unread]))
      })
      .catch((reason) => {
        if (signal.aborted || membership !== membershipRevision.current) return
        if (accessLost(reason)) reconcileRooms(undefined, roomId)
        setRoomError(errorMessage(reason))
      })
    return () => controller.abort()
  }, [api, revision, roomRevision, ready])
  const isAdmin = ready && user.role === 'admin'
  const membershipTitle = isAdmin ? t('会员与方案', 'Members & plans') : titles.membership
  useEffect(() => {
    if (!isAdmin && (page === 'admin' || page === 'business')) navigate('me')
  }, [isAdmin, page, navigate])
  const closeShare = useEffectEvent((event: Event) => {
    if (!share) return
    event.preventDefault()
    event.stopImmediatePropagation()
    setShare(undefined)
  })
  useLayoutEffect(() => {
    const back = (event: Event) => closeShare(event)
    window.addEventListener('value-brand-back', back, true)
    return () => window.removeEventListener('value-brand-back', back, true)
  }, [])
  useEffect(() => {
    const back = (event: Event) => {
      if (event.defaultPrevented) return
      if (panel) setPanel(null)
      else if (openDrawer) drawer(false)
      else if (active === 'messages' && page === 'chat') navigate('messages')
      else if (page === 'admin' || page === 'business' || page === 'membership') navigate('me')
      else if (page !== 'chat' || roomId) navigate('chat')
      else return
      event.preventDefault()
    }
    function keyboard(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (panel || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
        drawer(false)
        setDraft('')
        setPanel('search')
      }
    }
    window.addEventListener('value-brand-back', back)
    window.addEventListener('keydown', keyboard)
    return () => {
      window.removeEventListener('value-brand-back', back)
      window.removeEventListener('keydown', keyboard)
    }
  }, [active, openDrawer, roomId, panel, navigate, page])
  useEffect(() => {
    const layout = window.matchMedia('(min-width: 801px)')
    const closeDrawer = () => drawer(false)
    layout.addEventListener('change', closeDrawer)
    return () => layout.removeEventListener('change', closeDrawer)
  }, [])
  const view: ChatSyncView = {
    api,
    user,
    profile,
    community: info.community,
    revision: revision + viewRevision + personalRevision + (page === 'messages' ? roomRevision : cardRevision),
    messageRevision: revision + messageRevision,
    refreshMessages,
    refreshRooms,
    pollRevision,
    agentRevision,
    refresh,
    openRoom,
    toast,
    writeCalendar,
  }
  const openPanel = (kind: Panel) => {
    drawer(false)
    setPanelError('')
    setDraft('')
    setPanel(kind)
  }
  async function createTopic() {
    if (!ready || creating) return
    setCreating(true)
    try {
      const room = await api<Conversation>('/api/conversations',
        jsonPost({ kind: 'topic', clientRequestId: requestId('topic') }))
      resetRequest()
      setRooms(old => [room, ...(old ?? []).filter(other => other.id !== room.id)])
      openRoom(room.id)
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setCreating(false)
    }
  }
  async function leave() {
    setLeaving(true)
    try {
      await api('/api/logout', jsonPost({}))
    } catch (e) {
      setPanelError(errorMessage(e))
      setLeaving(false)
      return
    }
    signOut()
  }
  function toggleSidebar() {
    localStorage.setItem('vb-compact', compact ? 'no' : 'yes')
    toggleCompact(!compact)
  }
  function roomTitle(room: Conversation) {
    if (room.kind === 'main') return profile.assistant
    return room.title
  }
  function continueTopic(id: string) {
    if (editingTopic === id) {
      drawer(false)
      setPanel(null)
      return
    }
    navigate('chat')
    visitLibrary(n => n + 1)
    setResumeTopic(id)
  }
  function startApp(text: string, submitted = false) {
    setResumeTopic(undefined)
    setAppPrompt({ text, submitted, fromLibrary: page === 'apps' })
    setPage('chat')
    visitLibrary(n => n + 1)
  }
  function leaveAppChat() {
    if (appPrompt?.fromLibrary) navigate('apps')
    else if (current) openRoom(current.id)
    else navigate('chat')
  }
  const localMatches = panel === 'search' ? developmentTopics.filter(topic =>
    topic.title.toLowerCase().includes(draft.trim().toLowerCase())) : []
  const matches =
    panel === 'search'
      ? rooms.filter((r) =>
          (roomTitle(r) + ' ' + r.preview).toLowerCase().includes(draft.trim().toLowerCase()),
        )
      : []
  function dismiss() {
    if (!leaving) {
      setPanel(null)
    }
  }
  const items: [MobileTab, typeof UserRound][] = [
    ['chat', Headphones],
    ['messages', MessagesSquare],
    ['apps', ListChecks],
  ]
  if (info.community) items.push(['services', Globe])
  items.push(['me', UserRound])
  const tabs = items.map(([id]) => ({
    id, label: titles[id], selected: id === active || (id === 'me' && ['admin', 'business', 'membership', 'tasks', 'followups'].includes(active)),
    unread: id === 'messages' ? unread : 0,
  }))
  const backToMessages = active === 'messages' && page === 'chat'
  const privateChat = ready && page === 'chat' && !appChat && (current?.kind === 'main' || current?.kind === 'topic')
  const onGardenHome = !!(garden && privateChat && current?.kind === 'main' && !roomId && !source)
  const nativeRoom = current && current.kind !== 'ops' && (current.kind !== 'direct' ||
    current.members.length === 2 && current.members.every(member => member.kind === 'human')) ? current.kind : undefined
  function navigateFromChat(tab: MobileTab) {
    navigate(tab)
    if (tab !== 'chat') return
    if (garden) setReturning(true)
    else if (current?.kind === 'main') setFullChat(true)
  }
  const currentTitle = appChat || editingTopic ? profile.assistant
    : page === 'chat' && current ? roomTitle(current) : page === 'membership' ? membershipTitle : titles[page]
  const label = {
    new: t('新建话题', 'New topic'),
    search: t('搜索对话', 'Search chats'),
    members: t('群成员', 'Group members'),
    create: t('创建群聊', 'New group'),
    leave: t('退出登录', 'Sign out'),
  }
  const navigation = (bottom: boolean) =>
    items.map(([key, Icon]) => (
      <Button variant="plain"
        key={key}
        type="button"
        className="vb-nav-btn"
        title={titles[key]}
        aria-label={titles[key]}
        aria-current={
          active === key && (bottom || (!editingTopic && (key !== 'chat' || current?.kind !== 'topic'))) ? 'page' : undefined
        }
        onClick={() => navigate(key)}
      >
        {key === 'chat' ? (garden ? <Petals /> : <Bloom />) : <Icon />}
        <span>{titles[key]}</span>
        {key === 'messages' && unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
      </Button>
    ))
  const sidebar = (
    <>
      <button
        type="button"
        className="vb-nav-btn vb-new"
        disabled={!ready || creating} onClick={() => void createTopic()}
        aria-label={label.new}
        title={label.new}
      >
        <SquarePen />
        <span>{label.new}</span>
      </button>
      <button
        type="button"
        className="vb-nav-btn"
        onClick={() => openPanel('search')}
        aria-label={label.search}
        title={label.search}
        aria-keyshortcuts="Control+k Meta+k"
      >
        <Search />
        <span>{label.search}</span>
        <kbd>{navigator.platform.includes('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>
      </button>
      <nav aria-label={t('主导航', 'Main navigation')}>
        {navigation(false)}
        {(['followups', 'tasks'] as const).map(section => (
          <button key={section} type="button" className="vb-nav-btn"
            aria-current={page === section ? 'page' : undefined}
            onClick={() => navigate(section)} aria-label={titles[section]} title={titles[section]}>
            {section === 'followups' ? <Bell /> : <Clock3 />}
            <span>{titles[section]}</span>
          </button>
        ))}
        {isAdmin && (
          <>
            <button
              type="button"
              className="vb-nav-btn"
              aria-current={page === 'admin' ? 'page' : undefined}
              onClick={() => navigate('admin')}
              aria-label={titles.admin}
              title={titles.admin}
            >
              <LayoutDashboard />
              <span>{titles.admin}</span>
            </button>
            <button
              type="button"
              className="vb-nav-btn"
              aria-current={page === 'business' ? 'page' : undefined}
              onClick={() => navigate('business')}
              aria-label={titles.business}
              title={titles.business}
            >
              <Workflow />
              <span>{titles.business}</span>
            </button>
          </>
        )}
      </nav>
      <div className="vb-list-heading">{t('最近话题', 'Recent topics')}</div>
      <div className="vb-topics">
        {topics.map((r) => 'kind' in r ? (
          <button
            key={r.id}
            className="vb-nav-btn"
            title={r.title}
            onClick={() => openRoom(r.id)}
            aria-current={page === 'chat' && !appChat && current?.id === r.id ? 'page' : undefined}
          >
            <span>{r.title}</span>
          </button>
        ) : <Button key={'app:' + r.id} variant="plain" className="vb-nav-btn" title={r.title}
          aria-label={t('应用对话：', 'App conversation: ') + r.title} aria-current={editingTopic === r.id ? 'page' : undefined}
          onClick={() => continueTopic(r.id)}>
          <Sparkles size={16} /><span>{r.title}</span>{r.working && <small>{t('制作中', 'Working')}</small>}
        </Button>)}
        {ready && !topics.length && (
          <button className="vb-blank-link" disabled={creating} onClick={() => void createTopic()}>
            <Plus size={16} />
            {t('开启第一个话题', 'Start your first topic')}
          </button>
        )}
      </div>
      <div className="vb-account">
        <button onClick={() => navigate('me')} aria-label={user.name} title={user.name}>
          <span className="vb-initial">{Array.from(user.name).at(-1)}</span>
          <span>
            {user.name}
            <small>{isAdmin ? t('管理员', 'Administrator') : t('个人账号', 'Personal account')}</small>
          </span>
        </button>
        <IconButton aria-label={label.leave} onClick={() => openPanel('leave')}>
          <LogOut />
        </IconButton>
      </div>
    </>
  )
  return (
    <SessionDrafts api={api} session={session} info={info} rooms={rooms}>
    <VoicePreferences key={clientKey} storageKey={'vb-voice:' + clientKey} service={info.capabilities?.neuTts ? client.request : undefined}>
    <CompanionProvider storageKey={'vb-companion:' + clientKey}>
      <AgentControlsProvider view={view} storageKey={'vb-controls:' + clientKey}>
        <DeviceProvider key={clientKey} storageKey={clientKey} view={view} signal={deviceSignal}
          capabilities={info.capabilities} supportsLocalOnly={info.capabilities?.localOnly === true}>
          <div className={'vb-app' + (compact ? ' compact' : '')}>
            <a
              href="#main"
              className="vb-skip"
              onClick={(event) => {
                event.preventDefault()
                document.getElementById('main')?.focus()
              }}
            >
              {t('跳至主内容', 'Skip to content')}
            </a>
            <aside className="vb-aside vb-desktop">
              <div className="vb-brand" translate="no">
                <Bloom />
                <span>{brandName}</span>
              </div>
              {sidebar}
            </aside>
            <Drawer side="left" open={openDrawer} onOpenChange={drawer} preventEdgeSwipe>
              <DrawerBackdrop className="vb-drawer-shade" />
              <DrawerContent className="vb-aside vb-drawer" initialFocus="content">
                <div className="vb-brand">
                  <Bloom />
                  <DrawerTitle translate="no">{brandName}</DrawerTitle>
                  <DrawerClose className="vb-icon" aria-label={t('收起菜单', 'Close menu')}>
                    <X />
                  </DrawerClose>
                </div>
                {sidebar}
              </DrawerContent>
            </Drawer>
            <div className="vb-stage" data-page={page} data-view-kind={onGardenHome ? 'garden' : page === 'chat' && !appChat ? 'chat' : 'page'}>
              <header className="vb-topbar">
                <IconButton
                  className="vb-desktop"
                  aria-label={t('切换侧栏', 'Toggle sidebar')}
                  aria-expanded={!compact}
                  onClick={toggleSidebar}
                >
                  <PanelLeft />
                </IconButton>
                {page === 'membership' || page === 'business' ? (
                  <IconButton aria-label={t('返回我的', 'Back to profile')} onClick={() => navigate('me')}><ArrowLeft /></IconButton>
                ) : backToMessages ? (
                  <IconButton
                    aria-label={t('返回消息', 'Back to messages')}
                    onClick={() => navigate('messages')}
                  >
                    <ArrowLeft />
                  </IconButton>
                ) : (
                  <IconButton
                    className="vb-mobile"
                    aria-label={t('菜单', 'Menu')}
                    aria-expanded={openDrawer}
                    onClick={() => drawer(true)}
                  >
                    <Menu />
                  </IconButton>
                )}
                {privateChat ? <div className="vb-assistant-slot" ref={setAssistantHeader} /> : <div className="vb-title" ref={backToMessages ? setAssistantHeader : undefined}>
                  <span title={currentTitle}>{currentTitle || clientProduct.name}</span>
                  <i
                    title={statusText[status]}
                    aria-label={statusText[status]}
                    className={'vb-dot ' + status}
                  />
                </div>}
                <span className="vb-flex" />
                {page === 'chat' && !appChat && current?.kind === 'group' && (
                  <>
                    <Suspense>
                      <Collaborate view={view} room={current} />
                    </Suspense>
                    <Button
                      variant="ghost"
                      className="vb-members"
                      aria-label={label.members}
                      onClick={() => openPanel('members')}
                    >
                      <UsersRound />
                      <span>
                        {current.members.length}
                        {t(' 位成员', ' members')}
                      </span>
                    </Button>
                  </>
                )}
                {privateChat && !onGardenHome && <AutoReadButton />}
                {page === 'apps' && !editingTopic && sharing && <Button variant="ghost" onClick={() => setShare({ manage: true })}>
                  {t('清单链接', 'List links')}
                </Button>}
                {privateChat && (
                  <IconButton
                    title={label.new}
                    aria-label={t('创建独立话题', 'Create a topic')}
                    disabled={creating} onClick={() => void createTopic()}
                  >
                    <SquarePen />
                  </IconButton>
                )}
                {page === 'admin' && isAdmin && info.capabilities?.membership && (
                  <Button variant="ghost" onClick={() => navigate('membership')}>{membershipTitle}</Button>
                )}
                {(page === 'admin' || page === 'membership') && isAdmin && <MemberInvitations api={api} server={session.server} />}
                {page === 'me' && (
                  <>
                    <Button className="vb-personal-entry" variant="ghost" onClick={onPersonal}>
                      {t('个人模式', 'Personal mode')}
                    </Button>
                    <Preferences profile />
                    <IconButton aria-label={label.leave} onClick={() => openPanel('leave')}>
                      <LogOut />
                    </IconButton>
                  </>
                )}
              </header>
              {(error || status === 'offline' || status === 'sync') && (
                <div className="vb-warning vb-connection" data-periodic={!error && status === 'sync' || undefined} role="status">
                  <span>{status === 'offline' ? statusText.offline : error || statusText.sync}</span>
                  <Button variant="ghost" onClick={() => {
                    refresh()
                    setStatus('connecting')
                    reconnect(value => value + 1)
                  }}>
                    {t('重试连接', 'Reconnect')}
                  </Button>
                  {page !== 'me' && status !== 'sync' && (
                    <Button variant="ghost" onClick={onPersonal}>{t('个人模式', 'Personal mode')}</Button>
                  )}
                </div>
              )}
              <main className="vb-view" id="main" tabIndex={-1}>
                {page === 'apps' || appChat ? (
                  <LocalApps key={libraryVisit} initialTopic={resumeTopic} onDevelopment={setEditingTopic}
                    host={{ ...widgetHost, assistantName: profile.assistant }}
                    revision={appRevision} modelSetup={WidgetModelSetup}
                    initialPrompt={appPrompt?.text} submitted={appPrompt?.submitted}
                    onCreate={() => startApp('')} returnToChat={appChat ? leaveAppChat : undefined}
                    onShare={sharing ? list => setShare({ list }) : undefined} />
                ) : !ready || (waitingForRoom && !error) ? (
                  <div className="vb-loading" aria-busy="true" aria-label={t('正在加载', 'Loading')}>
                    <Bloom />
                  </div>
                ) : (
                  <Suspense
                    fallback={
                      <div className="vb-loading">
                        <Bloom />
                      </div>
                    }
                  >
                    {page === 'chat' && current && (
                      <Chat
                        key={current.id}
                        view={view}
                        client={client}
                        room={current}
                        onBuild={startApp}
                        appHost={widgetHost} inlineApps={inlineApps} onDevelopment={continueTopic}
                        appGeneration={!!appInfo.capabilities?.widgetModel}
                        server={session.server}
                        instanceId={info.id}
                        native={nativeRoom && supportsNativeChat() ? {
                          roomKind: nativeRoom, header: assistantHeader,
                          connection: status === 'online' ? '' : statusText[status],
                          tabs,
                          navigate: navigateFromChat,
                          presented: chatTab.finish,
                          topics: () => drawer(true),
                          newTopic: createTopic,
                          revoked: () => removeRooms(new Set([current.id])),
                          garden: !!garden, landing: !!garden && !roomId, returning, full: fullChat,
                          blocked: !!(share || panel || openDrawer || source || note || creating || roomId && roomId !== current.id),
                          showFull: () => setFullChat(true),
                          reopen: () => openRoom(current.id),
                          back: () => navigateFromChat(backToMessages ? 'messages' : 'chat'),
                        } : undefined}
                        assistant={privateChat && assistantHeader ? {
                          header: assistantHeader, rooms, revision: revision + personalRevision,
                          connection: status, connectionLabel: statusText[status],
                          garden: garden && current.kind === 'main' && !roomId ? {
                            ...garden, continueChat: () => openRoom(current.id),
                          } : undefined,
                        } : undefined}
                        source={source?.roomId === current.id ? source : undefined}
                        onLocated={() => setSource(undefined)}
                        openGroup={() => openPanel('create')}
                      />
                    )}
                    {page === 'messages' && (
                      <Directory {...view} mode="messages" rooms={roomList ?? null} onClose={() => navigate('chat')} />
                    )}
                    {page === 'membership' && info.capabilities?.membership && (
                      isAdmin ? <MembershipAdmin key={clientKey} view={view} /> : <Membership key={clientKey} view={view} />
                    )}
                    {(page === 'me' || page === 'tasks' || page === 'followups') && (
                      <div className="vb-personal" data-profile={page === 'me' || undefined}>
                        {page === 'me' && (isAdmin || info.capabilities?.membership) && (
                          <div className="vb-profile-links">
                            {isAdmin && <Button variant="ghost" className="vb-admin-link" onClick={() => navigate('admin')}>
                              <Settings2 size={18} />{titles.admin}<ChevronRight size={16} />
                            </Button>}
                            {isAdmin && <Button variant="ghost" className="vb-admin-link" onClick={() => navigate('business')}>
                              <Workflow size={18} />{titles.business}<ChevronRight size={16} />
                            </Button>}
                            {info.capabilities?.membership && <Button variant="ghost" className="vb-admin-link vb-vip-entry"
                              onClick={() => navigate('membership')}>
                              <Sparkles size={18} />{membershipTitle}<ChevronRight size={16} />
                            </Button>}
                          </div>
                        )}
                        <PersonalView {...view} section={page} onSectionChange={page === 'me' ? undefined : navigate}>
                          {main ? (
                            <AssistantSettings
                              view={view}
                              mainId={main.id}
                              mainKey={draftKey(session.server, info.id, user.id, main.id)}
                            >
                              <AttachmentCacheSettings scope={clientKey} />
                            </AssistantSettings>
                          ) : <AttachmentCacheSettings scope={clientKey} />}
                        </PersonalView>
                      </div>
                    )}
                    {(page === 'services' || (page === 'admin' && isAdmin)) && info.community && (
                      <CommunityView {...view} section={page} />
                    )}
                    {page === 'admin' && isAdmin && !info.community && (
                      <div className="cm-scope vb-accounts">
                        <ModelAccounts view={view} />
                      </div>
                    )}
                    {page === 'business' && isAdmin && (
                      <BusinessConsole
                        key={clientKey}
                        view={view}
                        instanceId={info.id}
                        assistantName={main?.title || info.name || t('Vivian', 'Vivian')}
                        onOpenMainChat={() => {
                          if (main) openRoom(main.id)
                          else navigate('chat')
                        }}
                      />
                    )}
                  </Suspense>
                )}
              </main>
            </div>
            <MobileNavigationBar key={clientKey} tabs={tabs} garden={!!garden} navigate={chatTab.select} enabled={barEnabled}>
              {navigation(true)}
            </MobileNavigationBar>
            {share && sharing && <Suspense>
              <AppShares key={'link' in share ? share.link : clientKey} scope={clientKey} server={session.server}
                instance={info.id} api={api} target={share} close={() => setShare(undefined)} />
            </Suspense>}
            {panel && (
              <Modal
                title={label[panel]}
                onClose={dismiss}
                wide={panel === 'members' || panel === 'create'}
                initialFocus={
                  panel === 'search' && window.matchMedia('(pointer: fine)').matches
                    ? '#topic-query'
                    : 'auto'
                }
              >
                {panel === 'search' && (
                  <form
                    className="vb-topic-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (matches.length) openRoom(matches[0].id)
                      else if (localMatches.length) continueTopic(localMatches[0].id)
                    }}
                  >
                    <Input
                      aria-label={t('搜索名称或近期内容', 'Search titles or recent messages')}
                      name="search"
                      type="search"
                      autoComplete="off"
                      id="topic-query"
                      maxLength={72}
                      className="vb-field"
                      value={draft}
                      onValueChange={setDraft}
                      placeholder={t('搜索名称或近期内容…', 'Search titles or recent messages…')}
                    />
                    <div className="vb-results">
                      {matches.length === 0 && localMatches.length === 0 && (
                        <p className="vb-muted" role="status">
                          {t('未找到对话，试试其他关键词。', 'No chats found. Try another search.')}
                        </p>
                      )}
                      {matches.map((r) => (
                        <button type="button" key={r.id} onClick={() => openRoom(r.id)}>
                          {r.kind === 'group' ? <UsersRound /> : <Notebook />}
                          <span>
                            {roomTitle(r)}
                            {r.preview && <small>{r.preview}</small>}
                          </span>
                        </button>
                      ))}
                      {localMatches.map(topic => <Button key={'app:' + topic.id} variant="plain" onClick={() => continueTopic(topic.id)}>
                        <Sparkles /><span>{topic.title}<small>{t('本机应用', 'Local app')}</small></span>
                      </Button>)}
                    </div>
                  </form>
                )}
                {(panel === 'members' || panel === 'create') && (
                  <Suspense
                    fallback={
                      <div className="vb-loading">
                        <Bloom />
                      </div>
                    }
                  >
                    <Directory
                      {...view}
                      mode={panel}
                      room={panel === 'members' ? current : undefined}
                      onClose={dismiss}
                    />
                  </Suspense>
                )}
                {panel === 'leave' && (
                  <>
                    <p className="vb-muted">
                      {t(
                        '退出 ' + user.name + ' 在当前设备上的登录？',
                        'Sign out ' + user.name + ' on this device?',
                      )}
                    </p>
                    <div className="vb-actions">
                      <Button variant="ghost" onClick={dismiss} disabled={leaving}>
                        {t('取消', 'Cancel')}
                      </Button>
                      <Button variant="danger" onClick={leave} disabled={leaving}>
                        {leaving ? t('正在退出…', 'Signing out…') : t('确认退出', 'Sign out')}
                      </Button>
                    </div>
                    {panelError && (
                      <Button variant="ghost" onClick={signOut}>
                        {t('仅退出本机', 'Sign out locally')}
                      </Button>
                    )}
                  </>
                )}
                {panelError && (
                  <p className="vb-error" role="alert">
                    {panelError}
                  </p>
                )}
              </Modal>
            )}
            {note && (
              <div className="vb-toast" role="status">
                {note}
              </div>
            )}
          </div>
        </DeviceProvider>
      </AgentControlsProvider>
    </CompanionProvider>
    </VoicePreferences>
    </SessionDrafts>
  )
}
