"use client"

import { Checkbox, CheckboxGroup, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { useRef, useState } from 'react'
import type { Conversation } from '../contracts/index.ts'
import { Button, IconButton, Input, Textarea } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { ArrowLeft, Check, UserRoundPlus, X } from '../ui/icons.tsx'
import { Confirm, useDirectoryBack } from './Confirm.tsx'
import { pending, type Invitation } from './Invitations.tsx'
import {
  ActionError, LoadNotice, Person, SearchField, focusOnMount, identity, isMine, matches, memberCount,
  usePost, useRequestId, useResource, type DirectoryProps,
} from './shared.tsx'

function roomPath(room: Conversation, action: string) {
  return '/api/conversations/' + encodeURIComponent(room.id) + '/' + action
}

export function GroupForm(props: DirectoryProps & { room?: Conversation; heading?: string }) {
  const { user, people, room, onClose, heading } = props
  const [title, setTitle] = useState('')
  const [firstMessage, setFirstMessage] = useState('')
  const [memberIds, setMemberIds] = useState<string[]>([])
  const [delegateId, setDelegateId] = useState('')
  const [query, setQuery] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const composing = useRef(false)
  const { busy, error, post, clearError } = usePost(props)
  const { requestId } = useRequestId()
  const invitations = useResource<Invitation[]>(props, room ? '/api/invitations?all=1' : null)
  const invited = new Set(invitations.data?.filter(item => item.conversationId === room?.id && pending(item))
    .map(item => item.participantId))
  const delegates = (room?.members ?? people).filter(person => isMine(person, user.id))
  const delegate = delegates.find(person => person.id === delegateId)
  const candidates = people.filter(person => person.id !== user.id && person.id !== delegate?.id &&
    !room?.members.some(member => member.id === person.id))
  const visible = candidates.filter(person => matches(identity(person, props), query))
  const selected = candidates.filter(person => memberIds.includes(person.id) && !invited.has(person.id))
  const selectedCount = selected.length.toLocaleString(getLocale())
  const stale = selected.length !== memberIds.length || (!!delegateId && !delegate)
  const groupName = room?.title ?? title.trim()
  const message = firstMessage.trim()
  const action = room ? t('邀请', 'invite') : t('建群', 'create')
  const checkingInvites = room && !invitations.data && !invitations.failure
  const valid = !!groupName && selected.length > 0 && selected.length <= 256 && !stale && !checkingInvites

  function edit() {
    clearError()
    setReviewing(false)
    setMemberIds(selected.map(person => person.id))
    if (!delegate) setDelegateId('')
    if (stale) setQuery('')
  }

  function back() {
    if (busy) return
    if (reviewing) edit()
    else onClose()
  }
  useDirectoryBack(true, back)

  function submit() {
    if (!reviewing || !valid || busy) return
    const invitation = { memberIds, delegateId: delegateId || undefined }
    if (room) {
      return post(roomPath(room, 'invite'), { ...invitation, clientRequestId: requestId(invitation) }, () => {
        props.toast(t('已提交邀请', 'Invitations sent'))
        onClose()
      })
    }
    const group = { kind: 'group', title: groupName, ...invitation, firstMessage: message || undefined }
    return post<Conversation>('/api/conversations', { ...group, clientRequestId: requestId(group) }, created => {
      onClose()
      props.openRoom(created.id)
    })
  }

  if (reviewing) {
    const names = selected.map(person => identity(person, props)).join(t('、', ', '))
    const initiator = delegate ? t('委托 ' + delegate.name + ' ', 'Ask ' + delegate.name + ' to ') : ''
    const description = initiator + t(
      (room ? '邀请' : '建群并邀请') + names + '加入「' + groupName + '」' + (message ? '，并发送「' + message + '」' : ''),
      (room ? 'invite ' : 'create a group and invite ') + names + ' to “' + groupName + '”' + (message ? ' and send “' + message + '”' : ''),
    ) + (!room && delegate ? t('。' + delegate.name + ' 将自动入群。', '. ' + delegate.name + ' will join automatically.') : '')
    const sender = delegate ? delegate.name + t('（AI）代你' + action, ' (AI) will ' + action + ' on your behalf')
      : t('由你' + action, room ? 'You will send the invitations' : 'You will create the group')
    return (
      <section className="dir-form" aria-label={room ? t('邀请预览', 'Review invitations') : t('建群预览', 'Review group')}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            back()
          }
        }}>
        <div className="dir-plan" tabIndex={-1} ref={focusOnMount}>
          <h2>{groupName}</h2>
          <p>{sender}{!room && t('，你是群主', '. You’ll be the group owner.')}</p>
          {!room && delegate && <p>{t(delegate.name + ' 将自动入群。', delegate.name + ' will join automatically.')}</p>}
        </div>
        <div>
          <strong>{t('邀请名单', 'Invitees')}</strong>
          {selected.map(person => (
            <div className="dir-row" key={person.id}>
              <Person person={person} directory={props} />
              <span className="dir-note">{person.id === 'agent:events' ? t('直接加入', 'Joins right away') : t('待确认', 'Needs approval')}</span>
            </div>
          ))}
        </div>
        {!room && (
          <div>
            <strong>{t('首条消息', 'First message')}</strong>
            <p className="dir-message">{message || t('建群时不发送消息', 'No message will be sent.')}</p>
            {message && <span className="dir-note">{t('成员从加入时开始查看群消息。', 'Members can only see messages sent after they join.')}</span>}
          </div>
        )}
        {stale && <p className="dir-error" role="alert">{t('成员已变化，请返回核对名单。', 'Membership changed. Go back to review the list.')}</p>}
        <ActionError error={error} />
        <div className="dir-actions dir-footer">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t('取消', 'Cancel')}</Button>
          <Button disabled={busy} onClick={edit}>{t('返回修改', 'Edit')}</Button>
          <Button variant="primary" data-agent-confirm={description} onClick={submit} disabled={busy || !valid} focusableWhenDisabled>
            {busy ? t('提交中…', 'Sending…') : error ? t('重试', 'Retry') : room ? t('确认邀请', 'Invite') : t('确认建群', 'Create')}
          </Button>
        </div>
      </section>
    )
  }

  return (
    <form className="dir-form" onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false }} onSubmit={event => {
        event.preventDefault()
        if (!valid || composing.current) return
        setMemberIds(selected.map(person => person.id))
        setReviewing(true)
      }}>
      {(heading || room) && (
        <div className="dir-back">
          <IconButton aria-label={t('返回', 'Back')} onClick={back}><ArrowLeft aria-hidden="true" /></IconButton>
          {room ? <h2 tabIndex={-1} ref={focusOnMount}>{t('邀请加入「' + room.title + '」', 'Invite to “' + room.title + '”')}</h2>
            : <h1>{heading}</h1>}
        </div>
      )}
      {!room && (
        <Field name="title">
          <FieldLabel>{t('群名', 'Group name')}</FieldLabel>
          <Input required autoFocus={!window.matchMedia?.('(pointer: coarse)').matches} maxLength={200} value={title} placeholder={t('例如，周六看展', 'Saturday at the gallery')}
            onValueChange={setTitle} />
        </Field>
      )}
      {delegates.length > 0 && (
        <Field>
          <FieldLabel>{t('发起人', 'Organizer')}</FieldLabel>
          <RadioGroup value={delegate?.id ?? user.id} onValueChange={id => {
            setDelegateId(id && id !== user.id ? id : '')
            setMemberIds(current => current.filter(member => member !== id))
          }}>
            <label><Radio value={user.id}><RadioIndicator /></Radio>{t('我自己', 'Me')}</label>
            {delegates.map(person => (
              <label key={person.id}>
                <Radio value={person.id}><RadioIndicator /></Radio>
                {t('请 ' + person.name + (room ? ' 代邀' : ' 代建'), person.name + ' on my behalf')}
              </label>
            ))}
          </RadioGroup>
          {!room && delegate && <p className="dir-note">{t(delegate.name + ' 将自动入群。', delegate.name + ' will join automatically.')}</p>}
        </Field>
      )}
      <div className="dir-picker">
        <strong>{t('邀请成员', 'Invite members')}{selected.length > 0 && t(' · 已选 ' + selectedCount + ' 位', ' · ' + selectedCount + ' selected')}</strong>
        {room && <LoadNotice {...invitations} />}
        {candidates.length > 0 && <SearchField label={t('搜索可邀请成员', 'Search invitees')} value={query} onChange={setQuery} />}
        {selected.length > 0 && (
          <div className="dir-selected">
            {selected.map(person => {
              const name = identity(person, props)
              return (
                <Button variant="ghost" key={person.id} aria-label={t('取消选择', 'Deselect ') + name}
                  onClick={() => setMemberIds(current => current.filter(id => id !== person.id))}>
                  <span>{name}</span><X size={16} aria-hidden="true" />
                </Button>
              )
            })}
          </div>
        )}
        <CheckboxGroup aria-label={t('邀请成员', 'Invite members')} value={selected.map(person => person.id)} onValueChange={setMemberIds}>
          {visible.map(person => (
            <label key={person.id} className="dir-row">
              <Person person={person} directory={props} />
              {invited.has(person.id) && <span className="dir-note">{t('已邀请', 'Invited')}</span>}
              <Checkbox value={person.id} aria-label={t('邀请', 'Invite ') + identity(person, props)}
                disabled={invited.has(person.id) || (selected.length >= 256 && !memberIds.includes(person.id))}>
                <CheckboxIndicator><Check size={16} strokeWidth={3} /></CheckboxIndicator>
              </Checkbox>
            </label>
          ))}
        </CheckboxGroup>
        {!visible.length && <p className="dir-note" role="status">{candidates.length ? t('没有匹配的联系人', 'No matching contacts.') : t('暂无可邀请的联系人', 'No contacts to invite.')}</p>}
        {selected.length >= 256 && <p className="dir-note" role="status">{t('每次最多邀请 256 位成员。', 'You can invite up to 256 members at once.')}</p>}
      </div>
      {stale && (
        <div className="dir-error" role="alert">
          {t('成员已变化，请核对发起人和名单。', 'Membership changed. Review the organizer and invitees.')}
          <Button onClick={edit}>{t('更新名单', 'Update list')}</Button>
        </div>
      )}
      {!room && (
        <Field name="firstMessage">
          <FieldLabel>{t('首条消息', 'First message')}</FieldLabel>
          <Textarea rows={3} maxLength={100000} placeholder={t('选填，确认建群后发送', 'Optional. Sent when the group is created.')}
            value={firstMessage} onValueChange={setFirstMessage} />
        </Field>
      )}
      <div className="dir-actions dir-footer">
        <Button onClick={onClose}>{t('取消', 'Cancel')}</Button>
        <Button type="submit" variant="primary" disabled={!valid}>{room ? t('预览邀请', 'Review invites') : t('预览建群', 'Review group')}</Button>
      </div>
    </form>
  )
}

export function Members(props: DirectoryProps & { room: Conversation }) {
  const { room, user } = props
  const [inviting, setInviting] = useState(false)
  const [returning, setReturning] = useState(false)
  const [query, setQuery] = useState('')
  const { busy, error, post, clearError } = usePost(props)
  const group = room.kind === 'group'
  const owner = user.id === room.ownerId
  const exit = owner ? t('关闭群聊', 'Close group') : t('退出群聊', 'Leave group')
  const members = room.members.filter(person => matches(identity(person, props), query))
  const { audienceVersion } = room
  const confirmationKey = audienceVersion ?? JSON.stringify(room.members.map(person => person.id))

  if (inviting && group) return <GroupForm {...props} onClose={() => { setInviting(false); setReturning(true) }} />
  return (
    <section className="dir-members" aria-busy={busy}>
      <div className="dir-heading">
        <strong>{memberCount(room.members.length)}</strong>
        {group && (
          <Button autoFocus={returning} disabled={busy} onClick={() => { clearError(); setInviting(true) }}>
            <UserRoundPlus aria-hidden="true" size={16} />{t('邀请成员', 'Invite members')}
          </Button>
        )}
      </div>
      {group && (room.members.length > 6 || query) && (
        <SearchField label={t('搜索群成员', 'Search members')} value={query} onChange={setQuery} />
      )}
      {!members.length && <p className="dir-note" role="status">{t('没有匹配的成员', 'No matching members.')}</p>}
      {members.map(person => {
        const me = person.id === user.id
        const ownAgent = isMine(person, user.id)
        const verb = ownAgent ? t('撤回', 'Withdraw') : t('移除', 'Remove')
        const target = identity(person, props)
        return (
          <div className="dir-row" key={person.id}>
            <Person person={person} directory={props} />
            {me && <span className="dir-note">{t('我', 'You')}</span>}
            {group && person.id === room.ownerId && <span className="dir-note">{t('群主', 'Owner')}</span>}
            {group && !me && (owner || ownAgent) && (
              <Confirm key={confirmationKey} label={verb} title={verb + t('', ' ') + target} disabled={busy}
                detail={t(target + '将离开「' + room.title + '」，并停止接收群消息。', target + ' will leave “' + room.title + '” and stop receiving messages.')}
                onConfirm={() => post(roomPath(room, 'remove'), { participantId: person.id, audienceVersion }, () => {
                  props.toast(t('已' + verb + target, target + ' left the group.'))
                })} />
            )}
          </div>
        )
      })}
      {busy && <p className="dir-note" role="status">{t('正在更新成员…', 'Updating membership…')}</p>}
      <ActionError error={error} />
      {group && (
        <div className="dir-actions dir-footer">
          <Confirm key={confirmationKey} label={exit} title={exit} disabled={busy}
            detail={owner ? t('「' + room.title + '」将对所有成员关闭。', '“' + room.title + '” will close for everyone.')
              : t('你将离开「' + room.title + '」，并停止接收群消息。', 'You’ll leave “' + room.title + '” and stop receiving messages.')}
            onConfirm={() => post(roomPath(room, owner ? 'close' : 'leave'), owner ? {} : { audienceVersion }, () => {
              props.toast(owner ? t('群聊已关闭', 'Group closed') : t('已退出群聊', 'You left the group'))
              props.onClose()
            })} />
        </div>
      )}
    </section>
  )
}
