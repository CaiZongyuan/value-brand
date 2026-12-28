import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  CalendarDays,
  CheckCheck,
  ChevronRight,
  Clock3,
  Globe,
  Headphones,
  LayoutDashboard,
  LogOut,
  Menu,
  MessagesSquare,
  Notebook,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  SquarePen,
  UserRound,
  UsersRound,
  X,
} from 'lucide-react'
import { Input } from '@ui-sdk/react/input'
import { jsonPost, type User, type Conversation, type Profile, type ViewProps } from '../../packages/contracts'
import {
  createClient,
  follow,
  type Connection,
  type ServerInfo,
  type Session,
} from '../../packages/client-runtime'
import Directory from '../../packages/directory/view'
import { Collaborate } from '../../packages/directory/Collaborate'
import PersonalView from '../../packages/personal/view'
import CommunityView from '../../modules/community/view'
import { writeCalendar, onNotification, showNotification } from '../mobile/bridge'
import { Button } from './Button'
import { Bloom, Modal, errorMessage } from './ui'
import { Chat } from './Chat'

type Page = 'chat' | 'messages' | 'services' | 'me' | 'admin' | 'tasks'
type Panel = 'new' | 'search' | 'members' | 'create' | 'leave' | null
const titles = { messages: '消息', services: '服务', me: '我的', admin: '管理面板', tasks: '任务', chat: '助手' }
const statusText = { online: '已连接', connecting: '正在连接', sync: '周期同步', offline: '离线，等待重连' }

export function Workspace({
  session,
  info,
  signOut,
}: {
  session: Session
  info: ServerInfo
  signOut: () => void
}) {
  const [user, setUser] = useState(session.user)
  const [rooms, setRooms] = useState<Conversation[]>([])
  const [profile, setProfile] = useState<Profile>({
    assistant: 'Vivian',
    nickname: user.name,
    tone: '',
    instructions: '',
    autoMemory: true,
  })
  const [roomId, setRoomId] = useState('')
  const [page, setPage] = useState<Page>('chat')
  const [panel, setPanel] = useState<Panel>(null)
  const [draft, setDraft] = useState('')
  const [openDrawer, drawer] = useState(false)
  const [compact, toggleCompact] = useState(false)
  const [note, setNote] = useState('')
  const [revision, bump] = useState(0)
  const [status, setStatus] = useState<Connection>('connecting')
  const [invites, setInvites] = useState(0)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const expire = useRef(signOut)
  expire.current = signOut
  const client = useMemo(
    () => createClient(session.server, session.token, () => expire.current(), session.user.id),
    [session],
  )
  const { api } = client
  const main = rooms.find((r) => r.kind === 'main')
  const current = rooms.find((r) => r.id === roomId) ?? main
  const topics = rooms.filter((r) => r.kind === 'topic')
  const active = page === 'chat' && ['direct', 'group'].includes(current?.kind ?? '') ? 'messages' : page
  const unread = rooms.filter((r) => ['direct', 'group'].includes(r.kind)).reduce((n, r) => n + r.unread, invites)
  const refresh = useCallback(() => bump((v) => v + 1), [])
  const toast = useCallback((message: string) => setNote(message), [])
  const navigate = useCallback((next: Page) => {
    setPage(next)
    drawer(false)
    setPanel(null)
    if (next === 'chat') setRoomId('')
  }, [])
  const openRoom = useCallback(
    (id: string) => {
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
  useEffect(() => follow(api, session, info, refresh, setStatus), [api, session, info, refresh])
  useEffect(() => onNotification(openRoom), [openRoom])
  const previousUnread = useRef(new Map<string, number>())
  useEffect(() => {
    let active = true
    Promise.all([
      api<Conversation[]>('/api/conversations'),
      api<Profile>('/api/profile'),
      api<unknown[]>('/api/invitations'),
      api<User>('/api/me'),
    ])
      .then(([rows, preferences, invitations, me]) => {
        if (!active) return
        setRooms(rows)
        setProfile(preferences)
        setInvites(invitations.length)
        setUser(me)
        setReady(true)
        setError('')
        for (const r of rows) {
          if (
            document.hidden &&
            previousUnread.current.has(r.id) &&
            r.unread > (previousUnread.current.get(r.id) || 0)
          )
            void showNotification(r.id).catch(() => {})
          previousUnread.current.set(r.id, r.unread)
        }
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
      else if (page !== 'chat' || roomId) navigate('chat')
      else return
      event.preventDefault()
    }
    function keyboard(e: KeyboardEvent) {
      if (e.key === 'Escape') drawer(false)
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault()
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
  const view: ViewProps = {
    api,
    user,
    profile,
    community: info.community,
    revision,
    refresh,
    openRoom,
    toast,
    writeCalendar,
  }
  const newTopic = (kind: Panel) => {
    setDraft('')
    setPanel(kind)
  }
  async function createTopic() {
    if (!draft.trim() || creating) return
    setCreating(true)
    try {
      const r = await api<Conversation>('/api/conversations', jsonPost({ kind: 'topic', title: draft.trim() }))
      setRooms((old) => [r, ...old.filter((o) => o.id !== r.id)])
      openRoom(r.id)
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      setCreating(false)
    }
  }
  async function leave() {
    try {
      await api('/api/logout', jsonPost({}))
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      signOut()
    }
  }
  const navItems: [Page, typeof UserRound][] = [
    ['chat', Headphones],
    ['messages', MessagesSquare],
    ...(info.community ? [['services', Globe] as [Page, typeof Globe]] : []),
    ['me', UserRound],
  ]
  const nav = (mobile: boolean) =>
    navItems.map(([key, Icon]) => (
      <button
        key={key}
        type="button"
        className="vb-nav-btn"
        aria-current={active === key && (key !== 'chat' || !roomId) ? 'page' : undefined}
        onClick={() => navigate(key)}
      >
        {key === 'chat' ? <Bloom /> : <Icon />}
        <span>{titles[key]}</span>
        {key === 'messages' && unread > 0 && <b>{Math.min(99, unread)}</b>}
        {key === 'me' && !mobile && <span className="vb-flex" />}
      </button>
    ))
  const currentTitle =
    page === 'chat' ? (current?.kind === 'main' ? profile.assistant : current?.title) : titles[page]
  const backToMessages = active === 'messages' && page === 'chat'
  return (
    <div className={'vb-app' + (compact ? ' compact' : '') + (openDrawer ? ' has-drawer' : '')}>
      {openDrawer && <button aria-label="收起侧栏" onClick={() => drawer(false)} className="vb-scrim" />}
      <aside className="vb-aside">
        <div className="vb-brand">
          <Bloom />
          Vivian
          <span className="vb-flex" />
          <button aria-label="收起菜单" className="vb-icon vb-mobile" onClick={() => drawer(false)}>
            <X />
          </button>
        </div>
        <button type="button" className="vb-nav-btn vb-new" onClick={() => newTopic('new')}>
          <SquarePen />
          新建话题
        </button>
        <button type="button" className="vb-nav-btn" onClick={() => newTopic('search')}>
          <Search />
          搜索对话<kbd>Ctrl K</kbd>
        </button>
        <nav>{nav(false)}</nav>
        <button
          type="button"
          className="vb-nav-btn"
          aria-current={page === 'tasks' ? 'page' : undefined}
          onClick={() => navigate('tasks')}
        >
          <Clock3 />
          任务
        </button>
        {isAdmin && info.community && (
          <button
            type="button"
            className="vb-nav-btn"
            aria-current={page === 'admin' ? 'page' : undefined}
            onClick={() => navigate('admin')}
          >
            <LayoutDashboard />
            管理面板
          </button>
        )}
        <div className="vb-list-heading">最近话题</div>
        <div className="vb-topics">
          {topics.map((r) => (
            <button
              key={r.id}
              className="vb-nav-btn"
              aria-current={page === 'chat' && current?.id === r.id ? 'page' : undefined}
              onClick={() => openRoom(r.id)}
            >
              <span>{r.title}</span>
            </button>
          ))}
          {!topics.length && (
            <button className="vb-blank-link" onClick={() => newTopic('new')}>
              <Plus size={14} />
              开启第一个话题
            </button>
          )}
        </div>
        <div className="vb-account">
          <button onClick={() => navigate('me')}>
            <span className="vb-initial">{user.name.slice(-1)}</span>
            <span>
              {user.name}
              <small>{isAdmin ? '管理员' : '个人账号'}</small>
            </span>
          </button>
          <button className="vb-icon" aria-label="退出登录" onClick={() => setPanel('leave')}>
            <LogOut />
          </button>
        </div>
      </aside>
      <div className="vb-stage">
        <header className="vb-topbar">
          <button className="vb-icon vb-desktop" aria-label="切换侧栏" onClick={() => toggleCompact((v) => !v)}>
            <PanelLeft />
          </button>
          {backToMessages ? (
            <button aria-label="返回消息" className="vb-icon" onClick={() => navigate('messages')}>
              <ArrowLeft />
            </button>
          ) : (
            <button className="vb-icon vb-mobile" aria-label="菜单" onClick={() => drawer(true)}>
              <Menu />
            </button>
          )}
          <div className="vb-title">
            <span>{currentTitle || 'Vivian'}</span>
            <i title={statusText[status]} aria-label={statusText[status]} className={'vb-dot ' + status} />
          </div>
          <span className="vb-flex" />
          {page === 'chat' && current?.kind === 'group' && <Collaborate view={view} room={current} />}
          {page === 'chat' && current?.kind === 'group' && (
            <button className="vb-action" onClick={() => setPanel('members')}>
              <UsersRound />
              {current.members.length} 位成员
            </button>
          )}
          {page === 'chat' && ['main', 'topic'].includes(current?.kind ?? '') && (
            <>
              <button className="vb-icon" title="我的任务" aria-label="我的任务" onClick={() => navigate('tasks')}>
                <CalendarDays />
              </button>
              <button
                className="vb-icon"
                title="新建话题"
                aria-label="创建独立话题"
                onClick={() => newTopic('new')}
              >
                <SquarePen />
              </button>
            </>
          )}
          {page === 'me' && (
            <button className="vb-action" onClick={() => setPanel('leave')}>
              <LogOut />
              退出登录
            </button>
          )}
        </header>
        {error && (
          <button className="vb-warning" onClick={refresh}>
            {error} · 点击重试
          </button>
        )}
        <main className="vb-view">
          {!ready ? (
            <div className="vb-loading">
              <Bloom />
            </div>
          ) : (
            <>
              {page === 'chat' && current && (
                <Chat
                  key={current.id}
                  view={view}
                  client={client}
                  room={current}
                  server={session.server}
                  instanceId={info.id}
                  openGroup={() => setPanel('create')}
                />
              )}
              {page === 'messages' && <Directory {...view} mode="messages" onClose={() => navigate('chat')} />}
              {(page === 'me' || page === 'tasks') && (
                <div className="vb-personal">
                  {page === 'me' && isAdmin && info.community && (
                    <button className="vb-admin-link" onClick={() => navigate('admin')}>
                      <Settings2 size={18} />
                      管理面板
                      <ChevronRight size={16} />
                    </button>
                  )}
                  <PersonalView {...view} section={page} />
                </div>
              )}
              {(page === 'services' || (page === 'admin' && isAdmin)) && info.community && (
                <CommunityView {...view} section={page} />
              )}
            </>
          )}
        </main>
      </div>
      <nav className="vb-bottom">{nav(true)}</nav>
      {panel && (
        <Modal
          title={
            { new: '新建话题', search: '搜索对话', members: '群成员', create: '创建群聊', leave: '退出登录' }[
              panel
            ]
          }
          onClose={() => setPanel(null)}
        >
          {(panel === 'new' || panel === 'search') && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (panel === 'new') void createTopic()
              }}
            >
              <Input
                aria-label={panel === 'new' ? '话题名称' : '搜索名称或近期内容'}
                autoFocus
                maxLength={72}
                className="vb-field"
                value={draft}
                onValueChange={setDraft}
                placeholder={panel === 'new' ? '例如：周末去看展' : '搜索名称或近期内容'}
              />
              {panel === 'new' ? (
                <Button className="vb-primary w-full mt-4" disabled={creating || !draft.trim()} type="submit">
                  创建话题
                </Button>
              ) : (
                <div className="vb-results">
                  {rooms
                    .filter((r) => (r.title + ' ' + r.preview).toLowerCase().includes(draft.toLowerCase()))
                    .map((r) => (
                      <button type="button" key={r.id} onClick={() => openRoom(r.id)}>
                        <Notebook size={15} />
                        {r.title}
                      </button>
                    ))}
                </div>
              )}
            </form>
          )}
          {(panel === 'members' || panel === 'create') && (
            <Directory
              {...view}
              mode={panel}
              room={panel === 'members' ? current : undefined}
              onClose={() => setPanel(null)}
            />
          )}
          {panel === 'leave' && (
            <>
              <p className="vb-muted">退出 {user.name} 在当前设备上的登录？</p>
              <Button className="vb-primary mt-5 w-full" onClick={leave}>
                确认退出
              </Button>
            </>
          )}
        </Modal>
      )}
      {note && (
        <div className="vb-toast" role="status">
          <CheckCheck size={16} />
          {note}
        </div>
      )}
    </div>
  )
}
