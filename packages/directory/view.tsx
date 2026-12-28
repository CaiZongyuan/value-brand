"use client"

import { Button } from '@ui-sdk/react/button'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { MessageCircle, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import { GroupForm, Members } from './group.tsx'
import { Avatar, Person, errorMessage, identity, isMine, usePost, type DirectoryProps } from './shared.tsx'
import './directory.css'

type Props = ViewProps & {
  room?: Conversation
  mode: 'messages' | 'members' | 'create'
  onClose: () => void
}

type Invitation = {
  id: string
  conversationId: string
  title: string
  inviter: string
  inviterId?: string
  onBehalfOf?: string
  participantId: string
  status?: string
}

type Data = { people: Participant[]; rooms: Conversation[]; invitations: Invitation[] }

export default function Directory(props: Props) {
  const roomId = props.mode === 'members' ? props.room?.id : ''
  return <Content key={[props.user.id, props.mode, roomId].join('/')} {...props} />
}

function Content(props: Props) {
  const { api, revision, mode, room } = props
  const [data, setData] = useState<Data>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    Promise.all([
      api<Participant[]>('/api/participants', { signal }),
      mode === 'messages' ? api<Conversation[]>('/api/conversations', { signal }) : [],
      mode === 'messages' ? api<Invitation[]>('/api/invitations?all=1', { signal }) : [],
    ]).then(([participants, rooms, invitations]) => {
      if (signal.aborted) return
      const people = participants.filter(person => person.id !== 'agent:ops')
      setData({ people, rooms, invitations })
    }).catch(error => {
      if (!signal.aborted) setError(errorMessage(error))
    })
    return () => controller.abort()
  }, [api, mode, revision, retry])

  return (
    <div className="dir-root" data-mode={mode}>
      {error && (
        <div className="dir-error" role="alert">
          {error}
          <Button className="dir-btn" onClick={() => setRetry(value => value + 1)}>重新加载</Button>
        </div>
      )}
      {!data && !error && <p className="dir-note" role="status">正在加载…</p>}
      {data && mode === 'messages' && <Messages {...props} {...data} />}
      {data && mode === 'create' && <GroupForm {...props} room={undefined} people={data.people} />}
      {data && mode === 'members' && (room
        ? <Members {...props} people={data.people} room={room} />
        : <p className="dir-note">当前对话不可用。</p>)}
    </div>
  )
}

function Messages(props: DirectoryProps & Data) {
  const { people, user } = props
  const [creating, setCreating] = useState(false)
  const [tab, setTab] = useState('rooms')
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const { post, busy, error, clearError } = usePost(props)
  const contacts = people.filter(person => person.id !== user.id && person.kind === 'human')
  const rooms = props.rooms.filter(room => room.kind === 'direct' || room.kind === 'group')
    .sort((first, second) => second.updatedAt - first.updatedAt)
  const unread = rooms.reduce((total, room) => total + room.unread, 0)

  const invitations = props.invitations.map(invite => {
    const target = people.find(person => person.id === invite.participantId)
    const personal = invite.participantId === user.id
    const owner = target && isMine(target, user.id)
    const status = !invite.status || invite.status === 'pending' ? decisions[invite.id] ?? 'pending' : invite.status
    const recipient = target ? identity(target, props) : invite.participantId
    return {
      ...invite, status, recipient: personal ? '你' : recipient,
      canAnswer: status === 'pending' && (personal || owner),
    }
  })
  const incoming = invitations.filter(invite => invite.canAnswer)
  const history = invitations.filter(invite => !invite.canAnswer)

  function direct(peerId: string) {
    const existing = rooms.find(room => room.kind === 'direct' && room.members.some(person => person.id === peerId))
    if (existing) return props.openRoom(existing.id)
    return post<Conversation>('/api/conversations', { kind: 'direct', peerId }, room => props.openRoom(room.id))
  }

  function answer(invite: Invitation, accept: boolean) {
    return post('/api/invitations/' + encodeURIComponent(invite.id), { accept }, () => {
      setDecisions(current => ({ ...current, [invite.id]: accept ? 'accepted' : 'rejected' }))
      props.toast(accept ? '已接受邀请' : '已拒绝邀请')
      if (accept && invite.participantId === user.id) props.openRoom(invite.conversationId)
    })
  }

  if (creating) {
    return (
      <section className="dir-page dir-create">
        <h1>创建群聊</h1>
        <GroupForm {...props} room={undefined} onClose={() => setCreating(false)} />
      </section>
    )
  }

  const humans = contacts.map(person => (
    <Button key={person.id} className="dir-row dir-link" onClick={() => direct(person.id)} disabled={busy}>
      <Person person={person} directory={props} />
      <span className="dir-action"><MessageCircle size={16} />发起私聊</span>
    </Button>
  ))

  return (
    <section className="dir-page">
      <header className="dir-heading">
        <h1>消息</h1>
        <Button className="dir-btn dir-primary" disabled={busy} onClick={() => setCreating(true)}>
          <Plus size={17} />创建群聊
        </Button>
      </header>
      <Tabs value={tab} onValueChange={value => { setTab(value ?? 'rooms'); clearError() }}>
        <TabsList className="dir-tabs" aria-label="消息分类">
          <TabsTab value="rooms">会话{unread > 0 && <span className="dir-count">{unread}</span>}</TabsTab>
          <TabsTab value="contacts">联系人</TabsTab>
          <TabsTab value="invites">群邀请{incoming.length > 0 && <span className="dir-count">{incoming.length}</span>}</TabsTab>
        </TabsList>
        {error && <p role="alert" className="dir-error">{error}</p>}
        <TabsPanel value="rooms">
          {rooms.map(room => (
            <Button key={room.id} className="dir-row dir-link" onClick={() => props.openRoom(room.id)}>
              <Avatar kind={room.kind === 'group' ? 'group' : 'human'} name={room.title} />
              <span className="dir-summary">
                <strong>{room.title}</strong>
                <span>{room.preview || (room.kind === 'group' ? room.members.length + ' 位成员' : '还没有消息')}</span>
              </span>
              <span className="dir-meta">
                <time dateTime={new Date(room.updatedAt).toISOString()}>{timeLabel(room.updatedAt)}</time>
                {room.unread > 0 && <span className="dir-count" aria-label={room.unread + ' 条未读'}>{room.unread}</span>}
              </span>
            </Button>
          ))}
          {!rooms.length && <p className="dir-note">{contacts.length ? '选择联系人，开始第一段对话。' : '暂无会话'}</p>}
          {!rooms.length && humans}
        </TabsPanel>
        <TabsPanel value="contacts">
          {humans}
          {people.filter(person => person.kind === 'agent').map(person => (
            <div key={person.id} className="dir-row"><Person person={person} directory={props} /></div>
          ))}
          {!people.some(person => person.id !== user.id) && <p className="dir-note">暂无联系人</p>}
        </TabsPanel>
        <TabsPanel value="invites">
          {!invitations.length && <p className="dir-note">暂无群邀请</p>}
          {[...incoming, ...history].map(invite => {
            const sponsor = people.find(person => person.id === invite.onBehalfOf)?.name ?? invite.onBehalfOf
            const delegated = sponsor && invite.onBehalfOf !== invite.inviterId
            const agent = invite.inviterId?.startsWith('agent:')
            const label = invite.recipient + '加入「' + invite.title + '」的邀请'
            return (
              <div className="dir-row dir-invite" key={invite.id}>
                <Avatar kind="group" name={invite.title} />
                <div className="dir-person">
                  <strong>{invite.title}</strong>
                  <div className="dir-note">
                    {invite.inviter}{agent && '（AI）'}{delegated && ' 代表' + sponsor} 邀请{invite.recipient}加入群聊
                  </div>
                </div>
                {invite.canAnswer ? (
                  <div className="dir-actions">
                    <Button className="dir-btn" aria-label={'拒绝' + label} data-agent-confirm={'拒绝' + label}
                      disabled={busy} onClick={() => answer(invite, false)}>拒绝</Button>
                    <Button className="dir-btn dir-primary" aria-label={'接受' + label} data-agent-confirm={'接受' + label}
                      disabled={busy} onClick={() => answer(invite, true)}>接受</Button>
                  </div>
                ) : <span className="dir-note">{statuses[invite.status] ?? '已处理'}</span>}
              </div>
            )
          })}
        </TabsPanel>
      </Tabs>
    </section>
  )
}

const statuses: Record<string, string> = {
  pending: '等待接受', accepted: '已接受', rejected: '已拒绝', declined: '已拒绝',
  cancelled: '已取消', canceled: '已取消', expired: '已过期',
}

function timeLabel(timestamp: number) {
  const date = new Date(timestamp)
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}
