"use client"

import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Toggle, ToggleGroup } from '@ui-sdk/react/toggle'
import { useRef, useState } from 'react'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import { Button } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { MessageCircle, Plus } from '../ui/icons.tsx'
import { GroupForm, Members } from './group.tsx'
import { Invitations, useInvitations, type Invitation } from './Invitations.tsx'
import {
  ActionError, Avatar, LoadNotice, Person, SearchField, identity, matches, memberCount, roomsForUser, usePost, useResource, type DirectoryProps,
} from './shared.tsx'
import './directory.css'

type Props = ViewProps & {
  room?: Conversation
  rooms?: Conversation[] | null
  mode: 'messages' | 'members' | 'create'
  onClose: () => void
}

export default function Directory(props: Props) {
  const roomId = props.mode === 'members' ? props.room?.id : ''
  return <Content key={[props.user.id, props.mode, roomId].join('/')} {...props} />
}

function Content(props: Props) {
  const { mode, room } = props
  const contacts = useResource<Participant[]>(props, '/api/participants')
  const people = contacts.data?.filter(person => person.id !== 'agent:ops' && (props.community || person.id !== 'agent:events'))
  const directory = { ...props, people: people ?? [] }
  return (
    <div className="dir-root" data-mode={mode}>
      {mode === 'messages' ? (
        <Messages {...directory} contacts={contacts} />
      ) : (
        <>
          <LoadNotice {...contacts} />
          {people && mode === 'create' && <GroupForm {...directory} room={undefined} />}
          {people && mode === 'members' && (room
            ? <Members {...directory} room={room} />
            : <p className="dir-note">{t('当前对话不可用。', 'This chat is unavailable.')}</p>)}
        </>
      )}
    </div>
  )
}

function Count({ count, label }: { count: number; label: string }) {
  if (!count) return null
  return <span className="dir-count" data-ui-round="" aria-label={label}>{count > 99 ? '99+' : count.toLocaleString(getLocale())}</span>
}

function unreadLabel(count: number) {
  const number = count.toLocaleString(getLocale())
  return t(number + ' 条未读', number + ' unread')
}

function Messages({ contacts, rooms: suppliedRooms, ...props }: DirectoryProps & {
  contacts: ReturnType<typeof useResource<Participant[]>>
  rooms?: Conversation[] | null
}) {
  const [creation, setCreation] = useState<'initial' | 'open' | 'closed'>('initial')
  const [tab, setTab] = useState('rooms')
  const [roomQuery, setRoomQuery] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('all')
  const contactTab = useRef<HTMLButtonElement>(null)
  const managed = suppliedRooms !== undefined
  const conversations = useResource<Conversation[]>(props, managed ? null : '/api/conversations')
  const invitations = useResource<Invitation[]>(props, '/api/invitations?all=1')
  const list = useInvitations(props, invitations.data ?? [])
  const available = managed ? suppliedRooms : conversations.data && roomsForUser(conversations.data, props.user.id)
  const rooms = (available ?? []).filter(room => room.kind === 'direct' || room.kind === 'group')
    .sort((first, second) => second.updatedAt - first.updatedAt)
  const unread = rooms.reduce((total, room) => total + room.unread, 0)
  const count = list.incoming.length.toLocaleString(getLocale())
  const visible = rooms.filter(room => (!unreadOnly || room.unread) && matches(room.title + ' ' + room.preview, roomQuery))

  if (creation === 'open') {
    return (
      <section className="dir-page dir-create">
        <LoadNotice {...contacts} />
        <GroupForm {...props} room={undefined} heading={t('创建群聊', 'New group')} onClose={() => setCreation('closed')} />
      </section>
    )
  }

  return (
    <section className="dir-page">
      <header className="dir-heading">
        <h1>{t('消息', 'Messages')}</h1>
        <Button variant="primary" disabled={!contacts.data} autoFocus={creation === 'closed'} onClick={() => setCreation('open')}>
          <Plus size={16} aria-hidden="true" />{t('创建群聊', 'New group')}
        </Button>
      </header>
      <Tabs value={tab} onValueChange={value => setTab(value ?? 'rooms')}>
        <TabsList className="dir-tabs" aria-label={t('消息分类', 'Message categories')}>
          <TabsTab value="rooms">{t('会话', 'Chats')}<Count count={unread} label={t('共 ', 'Total ') + unreadLabel(unread)} /></TabsTab>
          <TabsTab value="contacts" ref={contactTab}>{t('联系人', 'Contacts')}</TabsTab>
          <TabsTab value="invites">{t('群邀请', 'Invites')}<Count count={list.incoming.length} label={t(count + ' 份待处理', count + ' pending')} /></TabsTab>
        </TabsList>
        <TabsPanel value="rooms">
          {!managed && <LoadNotice {...conversations} />}
          {contacts.failure && <LoadNotice {...contacts} />}
          {rooms.length > 0 && (
            <div className="dir-tools">
              <SearchField label={t('搜索会话或近期消息', 'Search chats')} value={roomQuery} onChange={setRoomQuery} />
              <Toggle className="dir-filter" pressed={unreadOnly} onPressedChange={setUnreadOnly}>
                {t('仅未读', 'Unread')}
              </Toggle>
            </div>
          )}
          {visible.map(room => {
            const group = room.kind === 'group'
            const peer = room.members.find(member => member.id !== props.user.id)
            const title = !group && peer ? identity(peer, props) : room.title
            return (
              <Button key={room.id} variant="plain" className="dir-row dir-link" data-unread={room.unread > 0 || undefined}
                onClick={() => props.openRoom(room.id)}>
                <Avatar kind={group ? 'group' : peer?.kind ?? 'human'} name={title} />
                <span className="dir-summary">
                  <strong>{title}</strong>
                  <span>{room.preview || (group ? memberCount(room.members.length) : t('还没有消息', 'No messages yet'))}</span>
                </span>
                <span className="dir-meta">
                  <time dateTime={new Date(room.updatedAt).toISOString()}>{timeLabel(room.updatedAt)}</time>
                  <Count count={room.unread} label={unreadLabel(room.unread)} />
                </span>
              </Button>
            )
          })}
          {available && !visible.length && (
            <div className="dir-empty">
              {!rooms.length ? (
                <>
                  <p>{t('暂无会话', 'No chats yet.')}</p>
                  <Button onClick={() => {
                    setTab('contacts')
                    contactTab.current?.focus()
                  }}>{t('查看联系人', 'View contacts')}</Button>
                </>
              ) : (
                <>
                  <p role="status">{unreadOnly && !unread ? t('消息已全部读完', 'All caught up.') : t('没有匹配的会话', 'No matching chats.')}</p>
                  <Button onClick={() => { setRoomQuery(''); setUnreadOnly(false) }}>{t('查看全部会话', 'Show all chats')}</Button>
                </>
              )}
            </div>
          )}
        </TabsPanel>
        <TabsPanel value="contacts">
          <LoadNotice {...contacts} />
          {contacts.data && (
            <>
              <div className="dir-tools">
                <SearchField label={t('搜索联系人', 'Search contacts')} value={query} onChange={setQuery} />
                <ToggleGroup aria-label={t('联系人类型', 'Contact type')} value={[kind]} deselectable={false}
                  onValueChange={values => setKind(values[0] ?? 'all')} className="dir-filters">
                  <Toggle className="dir-filter" value="all">{t('全部', 'All')}</Toggle>
                  <Toggle className="dir-filter" value="human">{t('真人', 'People')}</Toggle>
                  <Toggle className="dir-filter" value="agent">{t('助手', 'Assistants')}</Toggle>
                </ToggleGroup>
              </div>
              <Contacts directory={props} rooms={rooms} query={query} kind={kind} />
            </>
          )}
        </TabsPanel>
        <TabsPanel value="invites">
          <LoadNotice {...invitations} />
          {invitations.data && <LoadNotice {...contacts} />}
          {invitations.data && contacts.data && <Invitations directory={props} {...list} />}
        </TabsPanel>
      </Tabs>
    </section>
  )
}

function Contacts({ directory, rooms, query, kind }: {
  directory: DirectoryProps
  rooms: Conversation[]
  query: string
  kind: string
}) {
  const { post, busy, error } = usePost(directory)
  const [opening, setOpening] = useState('')
  const contacts = directory.people.filter(person => person.id !== directory.user.id)
  const visible = contacts.filter(person => (kind === 'all' || person.kind === kind) && matches(identity(person, directory), query))

  function direct(peerId: string) {
    const existing = rooms.find(room => room.kind === 'direct' && room.members.some(person => person.id === peerId))
    if (existing) return directory.openRoom(existing.id)
    setOpening(peerId)
    return post<Conversation>('/api/conversations', { kind: 'direct', peerId }, room => directory.openRoom(room.id))
  }

  if (!visible.length) return (
    <p className="dir-note dir-empty" role="status">
      {contacts.length ? t('没有匹配的联系人', 'No matching contacts.') : t('暂无联系人', 'No contacts yet.')}
    </p>
  )
  return (
    <>
      <ActionError error={error} />
      {visible.map(person => person.kind === 'human' ? (
        <Button key={person.id} variant="plain" className="dir-row dir-link" onClick={() => direct(person.id)}
          disabled={busy} focusableWhenDisabled>
          <Person person={person} directory={directory} />
          <span className="dir-action"><MessageCircle aria-hidden="true" size={16} />
            {busy && opening === person.id ? t('正在打开…', 'Opening…') : t('发起私聊', 'Chat')}
          </span>
        </Button>
      ) : (
        <div key={person.id} className="dir-row"><Person person={person} directory={directory} /></div>
      ))}
    </>
  )
}

function timeLabel(timestamp: number) {
  const date = new Date(timestamp)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString(getLocale(), {
    month: 'short', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  })
}
