import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  Clock3,
  Globe,
  Headphones,
  LayoutDashboard,
  LogOut,
  Menu,
  MessagesSquare,
  Notebook,
  LoaderCircle,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  SquarePen,
  UserRound,
  UsersRound,
  X,
} from '../../packages/ui/icons'
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle } from '@ui-sdk/react/drawer'
import { Input, Button, IconButton, Modal } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { localizeError } from '../../packages/ui/errors'
import {
  jsonPost,
  type User,
  type Conversation,
  type Profile,
  type ViewProps,
} from '../../packages/contracts'
import {
  createClient,
  follow,
  type Connection,
  type ServerInfo,
  type Session,
} from '../../packages/client-runtime'
import PersonalView from '../../packages/personal/view'
import { CompanionProvider } from '../../packages/companion'
import { AgentControlsProvider } from '../../packages/agent-ui'
import { MemberInvitations } from './MemberInvitations'
import { AttachmentCacheSettings } from './AttachmentCacheSettings'
import { clientProduct } from '../../products/client'
import { AssistantSettings } from './AssistantSettings'
import { DeviceProvider } from '../../packages/device-client'
import { draftKey } from './ChatDraft'
import { writeCalendar, onNotification, showNotification } from '../mobile/bridge'
import { Preferences } from './Preferences'
import { Bloom, errorMessage } from './ui'
import { Chat } from './Chat'
import type { GardenChoice } from './Garden'

const Directory = lazy(() => import('../../packages/directory/view'))
const Collaborate = lazy(async () => ({
  default: (await import('../../packages/directory/Collaborate')).Collaborate,
}))
const CommunityView = lazy(() => import('../../modules/community/view'))
const ModelAccounts = lazy(async () => ({
  default: (await import('../../modules/community/ModelAccounts')).ModelAccounts,
}))

type Page = 'chat' | 'messages' | 'services' | 'me' | 'admin' | 'tasks' | 'followups'
type Panel = 'new' | 'search' | 'members' | 'create' | 'leave' | null
function pageNames() {
  return {
    messages: t('消息', 'Messages'),
    services: t('服务', 'Services'),
    me: t('我的', 'Profile'),
    admin: t('管理面板', 'Admin'),
    tasks: t('任务', 'Tasks'),
    followups: t('待跟进', 'Follow-ups'),
    chat: t('助手', 'Assistant'),
  }
}

export function Workspace({
  session,
  info,
  signOut,
  onPersonal,
}: {
  session: Session
  info: ServerInfo
  signOut: () => void
  onPersonal: () => void
}) {
  const titles = pageNames()
  const statusText = {
    online: t('已连接', 'Connected'),
    connecting: t('正在连接', 'Connecting…'),
    sync: t('实时通知未连接，消息改为定期同步。', 'Live notifications disconnected. Messages sync periodically.'),
    offline: t('实例连接中断，群聊和同步暂不可用。', 'Server disconnected. Groups and sync are unavailable.'),
  }
  const [user, setUser] = useState(session.user)
  const [rooms, setRooms] = useState<Conversation[]>([])
  const [profile, setProfile] = useState<Profile>({
    assistant: clientProduct.name,
    nickname: user.name,
    tone: '',
    instructions: '',
    autoMemory: true,
  })
  const [roomId, setRoomId] = useState('')
  const [gardenChoice, setGardenChoice] = useState<GardenChoice>('auto')
  const [source, setSource] = useState<{ roomId: string; messageId: string }>()
  const [assistantHeader, setAssistantHeader] = useState<HTMLDivElement | null>(null)
  const [page, setPage] = useState<Page>(() =>
    info.community && new URLSearchParams(location.search).get('event') ? 'services' : 'chat',
  )
  const [panel, setPanel] = useState<Panel>(null)
  const [draft, setDraft] = useState('')
  const [openDrawer, drawer] = useState(false)
  const [compact, toggleCompact] = useState(() => localStorage.getItem('vb-compact') === 'yes')
  const [panelError, setPanelError] = useState('')
  const [leaving, setLeaving] = useState(false)
  const [note, setNote] = useState('')
  const [revision, bump] = useState(0)
  const [status, setStatus] = useState<Connection>('connecting')
  const [connectionAttempt, reconnect] = useState(0)
  const [invites, setInvites] = useState(0)
  const [ready, setReady] = useState(false)
  const [accountError, setError] = useState('')
  const [roomError, setRoomError] = useState('')
  const error = roomError || accountError
  const [creating, setCreating] = useState(false)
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
  const main = rooms.find((r) => r.kind === 'main')
  const current = rooms.find((r) => r.id === roomId) ?? main
  const topics = rooms.filter((r) => r.kind === 'topic')
  const active = page === 'chat' && ['direct', 'group'].includes(current?.kind ?? '') ? 'messages' : page
  const unread = rooms
    .filter((r) => ['direct', 'group'].includes(r.kind))
    .reduce((n, r) => n + r.unread, invites)
  const [roomRevision, refreshRooms] = useState(0)
  const [agentRevision, refreshAgent] = useState(0)
  const [pollRevision, refreshPolls] = useState(0)
  const [deviceSignal, wakeDevice] = useState(0)
  const refresh = useCallback(() => bump((v) => v + 1), [])
  const syncChanges = useCallback(
    (kinds: Set<string>) => {
      if (kinds.has('poll')) {
        refreshPolls(value => value + 1)
        if (kinds.size === 1) return
      }
      if (!kinds.size || kinds.has('device')) wakeDevice((value) => value + 1)
      if (kinds.size === 1 && kinds.has('device')) return
      if (!kinds.size || kinds.has('agent')) refreshAgent((value) => value + 1)
      if (kinds.size && [...kinds].every((kind) => kind === 'conversation' || kind === 'read')) {
        refreshRooms((value) => value + 1)
      } else refresh()
    },
    [refresh],
  )
  const toast = useCallback((message: string) => setNote(localizeError(message)), [])
  const navigate = useCallback((next: Page) => {
    setSource(undefined)
    setPage(next)
    drawer(false)
    setPanel(null)
    if (next === 'chat') setRoomId('')
  }, [])
  const openRoom = useCallback(
    (id: string, messageId?: string) => {
      setSource(messageId ? { roomId: id, messageId } : undefined)
      setRoomId(id)
      setPage('chat')
      setPanel(null)
      drawer(false)
      refresh()
    },
    [refresh],
  )
  useEffect(() => {
    if (!note) return
    const timeout = setTimeout(() => setNote(''), 3500)
    return () => clearTimeout(timeout)
  }, [note])
  useEffect(() => follow(api, session, info, syncChanges, setStatus), [api, session, info, syncChanges, connectionAttempt])
  useEffect(() => onNotification(openRoom), [openRoom])
  const previousUnread = useRef(new Map<string, number>())
  useEffect(() => {
    let active = true
    api<Conversation[]>('/api/conversations')
      .then((rows) => {
        if (!active) return
        setRoomError('')
        setRooms(rows)
        for (const r of rows) {
          const previous = previousUnread.current.get(r.id)
          if (document.hidden && previous !== undefined && r.unread > previous) {
            void showNotification(r.id).catch(() => {})
          }
          previousUnread.current.set(r.id, r.unread)
        }
      })
      .catch((reason) => {
        if (active) setRoomError(errorMessage(reason))
      })
    return () => {
      active = false
    }
  }, [api, revision, roomRevision])
  useEffect(() => {
    let active = true
    Promise.all([api<Profile>('/api/profile'), api<unknown[]>('/api/invitations'), api<User>('/api/me')])
      .then(([preferences, invitations, me]) => {
        if (!active) return
        setProfile(preferences)
        setInvites(invitations.length)
        setUser(me)
        setReady(true)
        setError('')
      })
      .catch((e) => {
        if (active) setError(errorMessage(e))
      })
    return () => {
      active = false
    }
  }, [api, revision])
  const isAdmin = user.role === 'admin'
  useEffect(() => {
    if (!isAdmin && page === 'admin') navigate('me')
  }, [isAdmin, page, navigate])
  useEffect(() => {
    const back = (event: Event) => {
      if (panel) setPanel(null)
      else if (openDrawer) drawer(false)
      else if (active === 'messages' && page === 'chat') navigate('messages')
      else if (page === 'admin') navigate('me')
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
  const view: ViewProps = {
    api,
    user,
    profile,
    community: info.community,
    revision: revision + roomRevision,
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
    if (!draft.trim() || creating) return
    setCreating(true)
    setPanelError('')
    try {
      const r = await api<Conversation>(
        '/api/conversations',
        jsonPost({ kind: 'topic', title: draft.trim() }),
      )
      setRooms((old) => [r, ...old.filter((o) => o.id !== r.id)])
      openRoom(r.id)
    } catch (e) {
      setPanelError(errorMessage(e))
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
  const matches =
    panel === 'search'
      ? rooms.filter((r) =>
          (roomTitle(r) + ' ' + r.preview).toLowerCase().includes(draft.trim().toLowerCase()),
        )
      : []
  function dismiss() {
    if (!creating && !leaving) {
      setPanel(null)
    }
  }
  const items: [Page, typeof UserRound][] = [
    ['chat', Headphones],
    ['messages', MessagesSquare],
  ]
  if (info.community) items.push(['services', Globe])
  items.push(['me', UserRound])
  const backToMessages = active === 'messages' && page === 'chat'
  const privateChat = ready && page === 'chat' && (current?.kind === 'main' || current?.kind === 'topic')
  const currentTitle = page === 'chat' && current ? roomTitle(current) : titles[page]
  const label = {
    new: t('新建话题', 'New topic'),
    search: t('搜索对话', 'Search chats'),
    members: t('群成员', 'Group members'),
    create: t('创建群聊', 'New group'),
    leave: t('退出登录', 'Sign out'),
  }
  const navigation = (bottom: boolean) =>
    items.map(([key, Icon]) => (
      <button
        key={key}
        type="button"
        className="vb-nav-btn"
        title={titles[key]}
        aria-label={titles[key]}
        aria-current={
          active === key && (bottom || key !== 'chat' || current?.kind !== 'topic') ? 'page' : undefined
        }
        onClick={() => navigate(key)}
      >
        {key === 'chat' ? <Bloom /> : <Icon />}
        <span>{titles[key]}</span>
        {key === 'messages' && unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
      </button>
    ))
  const sidebar = (
    <>
      <button
        type="button"
        className="vb-nav-btn vb-new"
        onClick={() => openPanel('new')}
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
        )}
      </nav>
      <div className="vb-list-heading">{t('最近话题', 'Recent topics')}</div>
      <div className="vb-topics">
        {topics.map((r) => (
          <button
            key={r.id}
            className="vb-nav-btn"
            title={r.title}
            onClick={() => openRoom(r.id)}
            aria-current={page === 'chat' && current?.id === r.id ? 'page' : undefined}
          >
            <span>{r.title}</span>
          </button>
        ))}
        {ready && !topics.length && (
          <button className="vb-blank-link" onClick={() => openPanel('new')}>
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
  const clientKey = JSON.stringify([session.server, info.id, user.id])
  return (
    <CompanionProvider storageKey={'vb-companion:' + clientKey}>
      <AgentControlsProvider view={view} storageKey={'vb-controls:' + clientKey}>
        <DeviceProvider key={clientKey} storageKey={clientKey} view={view} signal={deviceSignal}>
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
                <span>{clientProduct.name}</span>
              </div>
              {sidebar}
            </aside>
            <Drawer side="left" open={openDrawer} onOpenChange={drawer} preventEdgeSwipe>
              <DrawerBackdrop className="vb-drawer-shade" />
              <DrawerContent className="vb-aside vb-drawer" initialFocus="content">
                <div className="vb-brand">
                  <Bloom />
                  <DrawerTitle translate="no">{clientProduct.name}</DrawerTitle>
                  <DrawerClose className="vb-icon" aria-label={t('收起菜单', 'Close menu')}>
                    <X />
                  </DrawerClose>
                </div>
                {sidebar}
              </DrawerContent>
            </Drawer>
            <div className="vb-stage">
              <header className="vb-topbar">
                <IconButton
                  className="vb-desktop"
                  aria-label={t('切换侧栏', 'Toggle sidebar')}
                  aria-expanded={!compact}
                  onClick={toggleSidebar}
                >
                  <PanelLeft />
                </IconButton>
                {backToMessages ? (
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
                {privateChat ? <div className="vb-assistant-slot" ref={setAssistantHeader} /> : <div className="vb-title">
                  <span title={currentTitle}>{currentTitle || clientProduct.name}</span>
                  <i
                    title={statusText[status]}
                    aria-label={statusText[status]}
                    className={'vb-dot ' + status}
                  />
                </div>}
                <span className="vb-flex" />
                {page === 'chat' && current?.kind === 'group' && (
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
                {privateChat && (
                  <IconButton
                    title={label.new}
                    aria-label={t('创建独立话题', 'Create a topic')}
                    onClick={() => openPanel('new')}
                  >
                    <SquarePen />
                  </IconButton>
                )}
                {page === 'admin' && isAdmin && <MemberInvitations api={api} server={session.server} />}
                {page === 'me' && (
                  <>
                    <Button className="vb-personal-entry" variant="ghost" onClick={onPersonal}>
                      {t('个人模式', 'Personal mode')}
                    </Button>
                    <Preferences />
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
                {!ready || (!current && !error) ? (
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
                        server={session.server}
                        instanceId={info.id}
                        assistant={privateChat && assistantHeader ? {
                          header: assistantHeader, rooms, revision, connection: status, connectionLabel: statusText[status],
                          garden: current.kind === 'main' && !roomId ? {
                            choice: gardenChoice, select: setGardenChoice, continueChat: () => setRoomId(current.id),
                          } : undefined,
                        } : undefined}
                        source={source?.roomId === current.id ? source : undefined}
                        onLocated={() => setSource(undefined)}
                        openGroup={() => openPanel('create')}
                      />
                    )}
                    {page === 'messages' && (
                      <Directory {...view} mode="messages" onClose={() => navigate('chat')} />
                    )}
                    {(page === 'me' || page === 'tasks' || page === 'followups') && (
                      <div className="vb-personal">
                        {page === 'me' && isAdmin && (
                          <button className="vb-admin-link" onClick={() => navigate('admin')}>
                            <Settings2 size={18} />
                            {titles.admin}
                            <ChevronRight size={16} />
                          </button>
                        )}
                        <PersonalView {...view} section={page} onSectionChange={page === 'me' ? undefined : navigate}>
                          {main && (
                            <AssistantSettings
                              view={view}
                              mainId={main.id}
                              mainKey={draftKey(session.server, info.id, user.id, main.id)}
                            />
                          )}
                          <AttachmentCacheSettings scope={clientKey} />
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
                  </Suspense>
                )}
              </main>
            </div>
            <nav className="vb-bottom" aria-label={t('底部导航', 'Bottom navigation')}>
              {navigation(true)}
            </nav>
            {panel && (
              <Modal
                title={label[panel]}
                onClose={dismiss}
                wide={panel === 'members' || panel === 'create'}
                initialFocus={
                  (panel === 'search' || panel === 'new') && window.matchMedia('(pointer: fine)').matches
                    ? '#topic-query'
                    : 'auto'
                }
              >
                {(panel === 'new' || panel === 'search') && (
                  <form
                    className="vb-topic-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (panel === 'new') void createTopic()
                      else if (matches.length) openRoom(matches[0].id)
                    }}
                  >
                    <Input
                      aria-label={
                        panel === 'new'
                          ? t('话题名称', 'Topic title')
                          : t('搜索名称或近期内容', 'Search titles or recent messages')
                      }
                      name={panel}
                      type={panel === 'search' ? 'search' : 'text'}
                      autoComplete="off"
                      id="topic-query"
                      maxLength={72}
                      disabled={creating}
                      className="vb-field"
                      value={draft}
                      onValueChange={setDraft}
                      placeholder={
                        panel === 'new'
                          ? t('例如：周末去看展…', 'e.g. Weekend exhibitions…')
                          : t('搜索名称或近期内容…', 'Search titles or recent messages…')
                      }
                    />
                    {panel === 'new' ? (
                      <Button variant="primary" disabled={creating || !draft.trim()} type="submit">
                        {creating && <LoaderCircle className="vb-spin" />}
                        {creating ? t('正在创建…', 'Creating…') : t('创建话题', 'Create topic')}
                      </Button>
                    ) : (
                      <div className="vb-results">
                        {matches.length === 0 && (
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
                      </div>
                    )}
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
  )
}
