"use client"

import { useEffect, useState } from 'react'
import type { ViewProps } from '../contracts/index.ts'
import type { GroupProposalCard } from '../messaging/proposals.ts'
import { Button } from '../ui/controls.tsx'
import { getLocale, t } from '../ui/i18n.ts'
import { ChevronRight } from '../ui/icons'
import { ActionError, Avatar, usePost } from './shared.tsx'
import './directory.css'
import './group-proposal.css'

type Props = ViewProps & { roomId: string; reviewInChat?: () => void }

export function GroupProposal(props: Props) {
  return <RoomProposal key={props.user.id + ':' + props.roomId} {...props} />
}

function RoomProposal(view: Props) {
  const { roomId, api, revision, profile, openRoom } = view
  const path = '/api/conversations/' + encodeURIComponent(roomId) + '/group-proposal'
  const [card, setCard] = useState<GroupProposalCard | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [reload, setReload] = useState(0)
  const { busy, post, error } = usePost(view)

  useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    const { signal } = controller
    api<GroupProposalCard | null>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }).then(result => {
      if (signal.aborted) return
      setCard(result)
      setUnavailable(false)
    }).catch(() => {
      if (!signal.aborted) setUnavailable(true)
    }).finally(() => {
      if (!signal.aborted) setRetrying(false)
    })
    return () => controller.abort()
  }, [api, path, revision, reload, busy])

  useEffect(() => {
    if (card?.status !== 'pending') return
    const timer = setTimeout(() => setCard({ ...card, status: 'expired' }), card.expiresAt - Date.now())
    return () => clearTimeout(timer)
  }, [card])

  if (view.reviewInChat) return card?.status === 'pending' ? (
    <Button variant="plain" onClick={view.reviewInChat}>
      {t('核对建群邀请', 'Review group invitation')}<ChevronRight size={16} />
    </Button>
  ) : null
  if (unavailable) return (
    <Button disabled={retrying} onClick={() => { setRetrying(true); setReload(n => n + 1) }}>
      {retrying ? t('正在加载…', 'Loading…') : t('重试加载建群卡片', 'Reload group proposal')}
    </Button>
  )
  if (!card) return null
  if (card.status !== 'pending') {
    const states = {
      confirmed: t('已建群', 'Group created'),
      cancelled: t('已取消建群', 'Group creation canceled'),
      expired: t('建群卡片已过期', 'Group proposal expired'),
    }
    return <p className="dir-note" role="status">{states[card.status]} · {card.title}</p>
  }

  const { id, title, firstMessage, members, expiresAt } = card
  const names = members.map(person => person.sameName ? person.name + t('（' + person.id + '）', ' (' + person.id + ')') : person.name).join(t('、', ', '))
  const confirm = t('委托 ' + profile.assistant + ' 建立「' + title + '」，邀请' + names + '并发送「' + firstMessage + '」',
    'Ask ' + profile.assistant + ' to create “' + title + '”, invite ' + names + ' and send “' + firstMessage + '”.')
  function decide(action: 'confirm' | 'cancel') {
    return post<GroupProposalCard>(path, { proposalId: id, action }, result => {
      setCard(result)
      if (action === 'confirm' && result.status === 'confirmed' && result.groupId) openRoom(result.groupId)
    })
  }

  return (
    <section className="dir-root dir-proposal" aria-label={t('建群确认', 'Review group')}>
      <div>
        <h2>{title}</h2>
        <span className="dir-note">{profile.assistant}{t('（AI）代你建群并加入，你是群主', ' (AI) will create and join the group. You’ll be the owner.')}</span>
      </div>
      <div>
        <strong>{t('邀请名单', 'Invitees')}</strong>
        {card.omitted?.length ? (
          <p className="dir-note">{t('提到但未邀请：' + card.omitted.join('、') + '。如需调整，请取消后重新指定名单。',
            'You mentioned ' + card.omitted.join(', ') + ' but they aren’t on this list. Cancel and request a new list to make changes.')}</p>
        ) : null}
        {members.map(person => (
          <div key={person.id} className="dir-row">
            <Avatar {...person} />
            <span className="dir-person">{person.name}
              {person.kind === 'agent' && <span className="dir-ai" data-ui-round="">AI</span>}
              {person.sameName && <small> · {person.id}</small>}
            </span>
            <span className="dir-note">{person.id === 'agent:events' ? t('直接加入', 'Joins right away') : t('待本人接受', 'Needs approval')}</span>
          </div>
        ))}
      </div>
      <div>
        <strong>{t('首条消息', 'First message')}</strong>
        <p className="dir-message">{firstMessage}</p>
        <span className="dir-note">{t('成员从加入时开始查看群消息。', 'Members can only see messages sent after they join.')}</span>
      </div>
      <span className="dir-note">{t('请于 ', 'Decide by ')}<time dateTime={new Date(expiresAt).toISOString()}>
        {new Date(expiresAt).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })}
      </time>{t(' 前决定', '')}</span>
      <ActionError error={error} />
      <div className="dir-actions">
        <Button disabled={busy} data-agent-confirm={t('取消建立「' + title + '」', 'Cancel creation of “' + title + '”')}
          onClick={() => decide('cancel')}>{t('取消建群', 'Cancel')}</Button>
        <Button variant="primary" disabled={busy} data-agent-confirm={confirm}
          onClick={() => decide('confirm')}>{t('确认建群', 'Create group')}</Button>
      </div>
      {busy && <p className="dir-note" role="status">{t('正在处理…', 'Saving…')}</p>}
    </section>
  )
}
