"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Button } from '@ui-sdk/react/button'
import { Checkbox, CheckboxGroup, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { Textarea } from '@ui-sdk/react/textarea'
import { Check, UserRoundPlus } from 'lucide-react'
import { useState } from 'react'
import type { Conversation } from '../contracts/index.ts'
import { Person, identity, isMine, usePost, type DirectoryProps } from './shared.tsx'

function roomPath(room: Conversation, action: string) {
  return '/api/conversations/' + encodeURIComponent(room.id) + '/' + action
}

export function GroupForm(props: DirectoryProps & { room?: Conversation }) {
  const { user, people, room, onClose } = props
  const [title, setTitle] = useState('')
  const [firstMessage, setFirstMessage] = useState('')
  const [memberIds, setMemberIds] = useState<string[]>([])
  const [delegateId, setDelegateId] = useState('')
  const [requestId, setRequestId] = useState('')
  const { busy, error, post, clearError } = usePost(props)
  const candidates = people.filter(person => person.id !== user.id && !room?.members.some(member => member.id === person.id))
  const delegates = (room?.members ?? people).filter(person => isMine(person, user.id))
  const delegate = delegates.find(person => person.id === delegateId)
  const selected = candidates.filter(person => memberIds.includes(person.id))
  const stale = selected.length !== memberIds.length || (!!delegateId && !delegate)
  const groupName = room?.title ?? title.trim()
  const action = room ? '邀请' : '建群'

  function review() {
    if (!selected.length || !groupName) return
    setMemberIds(selected.map(person => person.id))
    if (!delegate) setDelegateId('')
    setRequestId(crypto.getRandomValues(new Uint32Array(4)).join('-'))
  }

  function submit() {
    if (!requestId || busy || stale) return
    const invitation = { memberIds, delegateId: delegateId || undefined, clientRequestId: requestId }
    if (room) {
      return post(roomPath(room, 'invite'), invitation, () => {
        props.toast('已提交邀请')
        onClose()
      })
    }
    return post<Conversation>('/api/conversations', {
      kind: 'group', title: groupName, ...invitation, firstMessage: firstMessage.trim() || undefined,
    }, created => {
      onClose()
      props.openRoom(created.id)
    })
  }

  if (requestId) {
    const names = selected.map(person => identity(person, props)).join('、')
    const initiator = delegate ? '委托 ' + delegate.name + ' ' : ''
    const description = initiator + (room ? '邀请' : '建群并邀请') + names + '加入「' + groupName + '」'
    const message = firstMessage.trim()
    return (
      <section className="dir-form" aria-label={action + '预览'}>
        <div className="dir-plan" tabIndex={-1} ref={focusOnMount}>
          <h2>{groupName}</h2>
          <p>{delegate ? delegate.name + '（AI）代你' + action : '由你' + action}{!room && '，你是群主'}</p>
        </div>
        <div>
          <strong>邀请名单</strong>
          {selected.map(person => (
            <div className="dir-row" key={person.id}>
              <Person person={person} directory={props} />
              <span className="dir-note">{person.id === 'agent:events' ? '直接加入' : '待确认'}</span>
            </div>
          ))}
        </div>
        {!room && (
          <div>
            <strong>首条消息</strong>
            <p className="dir-message">{message || '建群时不发送消息'}</p>
            {message && <span className="dir-note">成员从加入时开始查看群消息。</span>}
          </div>
        )}
        {stale && <p className="dir-error" role="alert">成员已变化，请返回核对名单。</p>}
        {error && <p className="dir-error" role="alert">{error}</p>}
        <div className="dir-actions">
          <Button className="dir-btn" disabled={busy} onClick={onClose}>取消</Button>
          <Button className="dir-btn" disabled={busy} onClick={() => {
            clearError()
            setRequestId('')
            setMemberIds(selected.map(person => person.id))
            if (!delegate) setDelegateId('')
          }}>返回修改</Button>
          <Button className="dir-btn dir-primary" data-agent-confirm={message ? description + '，并发送「' + message + '」' : description}
            onClick={submit} disabled={busy || stale} focusableWhenDisabled>
            {busy ? '提交中…' : error ? '重试' : '确认' + action}
          </Button>
        </div>
      </section>
    )
  }

  return (
    <form className="dir-form" onSubmit={event => {
      event.preventDefault()
      review()
    }}>
      {room ? <h2 tabIndex={-1} ref={focusOnMount}>邀请加入「{room.title}」</h2> : (
        <Field name="title">
          <FieldLabel>群名</FieldLabel>
          <Input required value={title} placeholder="例如，周六看展" onValueChange={setTitle} />
        </Field>
      )}
      {delegates.length > 0 && (
        <Field>
          <FieldLabel>发起人</FieldLabel>
          <RadioGroup value={delegate?.id ?? user.id} onValueChange={id => setDelegateId(id && id !== user.id ? id : '')}>
            <label><Radio value={user.id}><RadioIndicator /></Radio>我自己</label>
            {delegates.map(person => (
              <label key={person.id}>
                <Radio value={person.id}><RadioIndicator /></Radio>请 {person.name} {room ? '代邀' : '代建'}
              </label>
            ))}
          </RadioGroup>
        </Field>
      )}
      <Field>
        <FieldLabel>邀请成员{selected.length > 0 && ' · 已选 ' + selected.length + ' 位'}</FieldLabel>
        <CheckboxGroup value={selected.map(person => person.id)} onValueChange={setMemberIds}>
          {candidates.map(person => (
            <label key={person.id} className="dir-row">
              <Person person={person} directory={props} />
              <Checkbox value={person.id} aria-label={'邀请' + identity(person, props)}>
                <CheckboxIndicator><Check size={15} strokeWidth={3} /></CheckboxIndicator>
              </Checkbox>
            </label>
          ))}
        </CheckboxGroup>
        {!candidates.length && <p className="dir-note">暂无可邀请的联系人</p>}
      </Field>
      {stale && <p className="dir-error" role="alert">成员已变化，请核对发起人和名单。</p>}
      {!room && (
        <Field name="firstMessage">
          <FieldLabel>首条消息</FieldLabel>
          <Textarea rows={3} placeholder="选填，确认建群后发送" value={firstMessage} onValueChange={setFirstMessage} />
        </Field>
      )}
      <div className="dir-actions">
        <Button className="dir-btn" onClick={onClose}>取消</Button>
        <Button type="submit" className="dir-btn dir-primary" disabled={!selected.length || !groupName}>预览{action}</Button>
      </div>
    </form>
  )
}

function focusOnMount(element: HTMLElement | null) {
  element?.focus()
}

export function Members(props: DirectoryProps & { room: Conversation }) {
  const { room, user } = props
  const [inviting, setInviting] = useState(false)
  const { busy, error, post } = usePost(props)
  const group = room.kind === 'group'
  const owner = user.id === room.ownerId
  const exit = owner ? '关闭群聊' : '退出群聊'

  if (inviting) return <GroupForm {...props} onClose={() => setInviting(false)} />
  return (
    <section className="dir-members">
      <div className="dir-heading">
        <strong>{room.members.length} 位成员</strong>
        {group && (
          <Button className="dir-btn" disabled={busy} onClick={() => setInviting(true)}>
            <UserRoundPlus size={16} />邀请成员
          </Button>
        )}
      </div>
      {room.members.map(person => {
        const me = person.id === user.id
        const ownAgent = isMine(person, user.id)
        const verb = ownAgent ? '撤回' : '移除'
        const target = identity(person, props)
        return (
          <div className="dir-row" key={person.id}>
            <Person person={person} directory={props} />
            {me && <span className="dir-note">我</span>}
            {group && person.id === room.ownerId && <span className="dir-note">群主</span>}
            {group && !me && (owner || ownAgent) && (
              <Confirm label={verb} title={verb + target} disabled={busy}
                detail={target + '将离开「' + room.title + '」，并停止接收群消息。'}
                onConfirm={() => post(roomPath(room, 'remove'), { participantId: person.id }, () => props.toast('已' + verb + target))} />
            )}
          </div>
        )
      })}
      {error && <p className="dir-error" role="alert">{error}</p>}
      {group && (
        <div className="dir-actions">
          <Confirm label={exit} title={exit} disabled={busy}
            detail={owner ? '「' + room.title + '」将对所有成员关闭。' : '你将离开「' + room.title + '」，并停止接收群消息。'}
            onConfirm={() => post(roomPath(room, owner ? 'close' : 'leave'), {}, () => {
              props.toast(owner ? '群聊已关闭' : '已退出群聊')
              props.onClose()
            })} />
        </div>
      )}
    </section>
  )
}

type Confirmation = {
  label: string
  title: string
  detail: string
  disabled: boolean
  onConfirm: () => Promise<void>
}

function Confirm({ label, title, detail, disabled, onConfirm }: Confirmation) {
  return (
    <AlertDialog onOpenChange={(open, details) => {
      if (!open && details.returnValue === 'confirm') void onConfirm()
    }}>
      <AlertDialogTrigger className="dir-btn dir-danger" disabled={disabled} aria-label={title}>{label}</AlertDialogTrigger>
      <AlertDialogBackdrop className="dir-shade" />
      <AlertDialogContent className="dir-confirm">
        <AlertDialogTitle>{title}？</AlertDialogTitle>
        <AlertDialogDescription>{detail}</AlertDialogDescription>
        <div className="dir-actions">
          <AlertDialogClose className="dir-btn">取消</AlertDialogClose>
          <AlertDialogClose value="confirm" data-agent-confirm={detail} className="dir-btn dir-primary">确认{label}</AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
