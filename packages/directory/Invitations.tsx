"use client"

import { useEffect, useState } from 'react'
import { t } from '../ui/i18n.ts'
import { Confirm } from './Confirm.tsx'
import { ActionError, Avatar, identity, isMine, usePost, type DirectoryProps } from './shared.tsx'

export type Invitation = {
  id: string
  conversationId: string
  title: string
  inviter: string
  inviterId?: string
  onBehalfOf?: string | null
  participantId: string
  status?: string
  assistantActive?: boolean
  expiresAt?: number
}

export function pending(invite: Invitation) {
  return (!invite.status || invite.status === 'pending') && (invite.expiresAt === undefined || invite.expiresAt > Date.now())
}

function statusLabel(status: string) {
  switch (status) {
    case 'pending': return t('等待接受', 'Awaiting reply')
    case 'accepted': return t('已接受', 'Accepted')
    case 'withdrawn': return t('助手已离群', 'Assistant left')
    case 'rejected':
    case 'declined': return t('已拒绝', 'Declined')
    case 'cancelled':
    case 'canceled': return t('已取消', 'Canceled')
    case 'expired': return t('已过期', 'Expired')
    default: return t('已处理', 'Resolved')
  }
}

export function useInvitations(directory: DirectoryProps, invitations: Invitation[]) {
  const { people, user } = directory
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const [, update] = useState(0)
  const rows = invitations.map(invite => {
    const target = people.find(person => person.id === invite.participantId)
    const personal = invite.participantId === user.id
    const owner = target && isMine(target, user.id)
    let status = invite.status && invite.status !== 'pending' ? invite.status
      : decisions[invite.id] ?? (pending(invite) ? 'pending' : 'expired')
    if (owner && (invite.assistantActive === false || decisions[invite.id] === 'withdrawn')) status = 'withdrawn'
    const recipient = target ? identity(target, directory) : invite.participantId
    return {
      ...invite, status, recipient: personal ? t('你', 'you') : recipient,
      canAnswer: status === 'pending' && (personal || owner),
      canWithdraw: owner && status === 'accepted' && invite.assistantActive === true,
      canCancel: status === 'pending' && (invite.onBehalfOf ?? invite.inviterId) === user.id,
    }
  })
  const nextExpiry = rows.reduce((next, row) => row.status === 'pending' && row.expiresAt !== undefined
    ? Math.min(next, row.expiresAt) : next, Infinity)
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return
    const timer = setTimeout(() => update(value => value + 1), nextExpiry - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [nextExpiry])

  const incoming = rows.filter(invite => invite.canAnswer)
  const history = rows.filter(invite => !invite.canAnswer)
  function record(id: string, status: string) {
    setDecisions(current => ({ ...current, [id]: status }))
  }
  return { incoming, history, record }
}

type List = ReturnType<typeof useInvitations>
type Row = List['incoming'][number]

export function Invitations({ directory, incoming, history, record }: List & { directory: DirectoryProps }) {
  const { post, busy, error } = usePost(directory)
  const [targetId, setTargetId] = useState('')
  function decide(invite: Row, action: 'accept' | 'decline' | 'cancel') {
    const cancel = action === 'cancel'
    const path = '/api/invitations/' + encodeURIComponent(invite.id) + (cancel ? '/cancel' : '')
    setTargetId(invite.id)
    return post<{ status: string }>(path, cancel ? {} : { accept: action === 'accept' }, result => {
      const { status } = result
      record(invite.id, status)
      if (status === 'accepted') {
        directory.toast(t('已接受邀请', 'Invitation accepted'))
        if (invite.participantId === directory.user.id) directory.openRoom(invite.conversationId)
      } else if (status === 'declined') {
        directory.toast(t('已拒绝邀请', 'Invitation declined'))
      } else {
        directory.toast(statusLabel(status))
      }
    })
  }

  function renderInvite(invite: Row) {
    const actor = directory.people.find(person => person.id === invite.onBehalfOf)
    const sponsor = actor ? identity(actor, directory) : invite.onBehalfOf
    const delegated = sponsor && invite.onBehalfOf !== invite.inviterId
    const inviter = directory.people.find(person => person.id === invite.inviterId)
    const sender = inviter?.kind === 'human' && inviter.name === invite.inviter
      ? identity(inviter, directory)
      : invite.inviter + (invite.inviterId?.startsWith('agent:') ? t('（AI）', ' (AI)') : '')
    const from = sender + (delegated ? t(' 代表' + sponsor, ' on behalf of ' + sponsor) : '')
    const { recipient, title } = invite
    const label = t(recipient + '加入「' + title + '」的邀请', ' invitation for ' + recipient + ' to join “' + title + '”')
    return (
      <div className="dir-row dir-invite" key={invite.id}>
        <Avatar kind="group" name={title} />
        <div className="dir-person">
          <strong>{title}</strong>
          <div className="dir-note">{t(from + ' 邀请' + recipient + '加入群聊', from + ' invited ' + recipient + ' to join.')}</div>
        </div>
        {invite.canAnswer ? (
          <div className="dir-actions">
            <Confirm variant="outline" label={t('拒绝', 'Decline')} title={t('拒绝', 'Decline') + label}
              detail={t('拒绝后，需要重新邀请才能加入「' + title + '」。', 'Joining “' + title + '” will require a new invitation.')}
              disabled={busy} onConfirm={() => decide(invite, 'decline')} />
            <Confirm variant="primary" label={t('接受', 'Accept')} title={t('接受', 'Accept') + label}
              detail={t(recipient + '将从加入时开始接收群消息。', 'New messages will be visible to ' + recipient + ' from the time of joining.')}
              disabled={busy} onConfirm={() => decide(invite, 'accept')} />
          </div>
        ) : (
          <div className="dir-actions">
            <span className="dir-note">{statusLabel(invite.status)}</span>
            {invite.canWithdraw && (
              <Confirm label={t('撤回助手', 'Withdraw assistant')}
                title={t('从「' + title + '」撤回我的助手', 'Withdraw my assistant from “' + title + '”')}
                detail={t('助手将停止接收这个群的消息。再次加入需要新邀请。',
                  'Your assistant will stop receiving group messages. Rejoining requires a new invitation.')}
                disabled={busy} onConfirm={() => {
                  setTargetId(invite.id)
                  return post('/api/invitations/' + encodeURIComponent(invite.id) + '/withdraw', {}, () => {
                    record(invite.id, 'withdrawn')
                    directory.toast(t('已撤回助手', 'Assistant withdrawn'))
                  })
                }} />
            )}
            {invite.canCancel && (
              <Confirm label={t('撤销邀请', 'Revoke')} title={t('撤销', 'Revoke') + label}
                detail={t(recipient + '将无法通过这份邀请加入「' + title + '」。', 'This invitation to “' + title + '” will no longer work for ' + recipient + '.')}
                disabled={busy} onConfirm={() => decide(invite, 'cancel')} />
            )}
          </div>
        )}
        {targetId === invite.id && busy && <p className="dir-note" role="status">{t('正在处理…', 'Saving…')}</p>}
        {targetId === invite.id && <ActionError error={error} />}
      </div>
    )
  }

  if (!incoming.length && !history.length) {
    return <p className="dir-note dir-empty">{t('暂无群邀请', 'No group invitations yet.')}</p>
  }
  return (
    <>
      {incoming.length > 0 && <h2 className="dir-section">{t('待你处理', 'Needs your reply')}</h2>}
      {incoming.map(renderInvite)}
      {history.length > 0 && <h2 className="dir-section">{t('邀请记录', 'Invitation history')}</h2>}
      {history.map(renderInvite)}
    </>
  )
}
