"use client"

import { Button } from '@ui-sdk/react/button'
import { useEffect, useState } from 'react'
import type { ViewProps } from '../contracts/index.ts'
import type { GroupProposalCard } from '../messaging/proposals.ts'
import { Avatar, usePost } from './shared.tsx'
import './directory.css'
import './group-proposal.css'

type Props = ViewProps & { roomId: string }
const states = { confirmed: '已建群', cancelled: '已取消建群', expired: '建群卡片已过期' }

export function GroupProposal(props: Props) {
  return <RoomProposal key={props.user.id + ':' + props.roomId} {...props} />
}

function RoomProposal(view: Props) {
  const { roomId, api, revision, profile, openRoom } = view
  const path = '/api/conversations/' + encodeURIComponent(roomId) + '/group-proposal'
  const [card, setCard] = useState<GroupProposalCard | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [reload, setReload] = useState(0)
  const { busy, post, error } = usePost(view)

  useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    const { signal } = controller
    api<GroupProposalCard | null>(path, { signal }).then(result => {
      if (signal.aborted) return
      setCard(result)
      setUnavailable(false)
    }).catch(() => {
      if (!signal.aborted) setUnavailable(true)
    })
    return () => controller.abort()
  }, [api, path, revision, reload, busy])

  useEffect(() => {
    if (card?.status !== 'pending') return
    const timer = setTimeout(() => setCard({ ...card, status: 'expired' }), card.expiresAt - Date.now())
    return () => clearTimeout(timer)
  }, [card])

  if (unavailable) return <Button className="dir-link" onClick={() => setReload(n => n + 1)}>重试加载建群卡片</Button>
  if (!card) return null
  if (card.status !== 'pending') {
    return <p className="dir-note" role="status">{states[card.status]} · {card.title}</p>
  }

  const { id, title, firstMessage, members, expiresAt } = card
  const names = members.map(person => person.sameName ? person.name + '（' + person.id + '）' : person.name).join('、')
  const confirm = `委托 ${profile.assistant} 建立「${title}」，邀请${names}并发送「${firstMessage}」`
  function decide(action: 'confirm' | 'cancel') {
    return post<GroupProposalCard>(path, { proposalId: id, action }, result => {
      setCard(result)
      if (action === 'confirm' && result.status === 'confirmed' && result.groupId) openRoom(result.groupId)
    })
  }

  return (
    <section className="dir-root dir-proposal" aria-label="建群确认">
      <div>
        <h2>{title}</h2>
        <span className="dir-note">{profile.assistant}（AI）代你建群并加入，你是群主</span>
      </div>
      <div>
        <strong>邀请名单</strong>
        {card.omitted?.length ? <p className="dir-note">提到但未邀请：{card.omitted.join('、')}。如需调整，请取消后重新指定名单。</p> : null}
        {members.map(person => (
          <div key={person.id} className="dir-row">
            <Avatar {...person} />
            <span className="dir-person">{person.name}
              {person.kind === 'agent' && <span className="dir-ai">AI</span>}
              {person.sameName && <small> · {person.id}</small>}
            </span>
            <span className="dir-note">{person.kind === 'agent' ? '直接加入' : '待本人接受'}</span>
          </div>
        ))}
      </div>
      <div>
        <strong>首条消息</strong>
        <p className="dir-message">{firstMessage}</p>
        <span className="dir-note">成员从加入时开始查看群消息。</span>
      </div>
      <span className="dir-note">请于 {new Date(expiresAt).toLocaleString('zh-CN')} 前决定</span>
      {error && <p className="dir-error" role="alert">{error}</p>}
      <div className="dir-actions">
        <Button className="dir-btn" disabled={busy} data-agent-confirm={'取消建立「' + title + '」'}
          onClick={() => decide('cancel')}>取消建群</Button>
        <Button className="dir-btn dir-primary" disabled={busy} data-agent-confirm={confirm}
          onClick={() => decide('confirm')}>确认建群</Button>
      </div>
    </section>
  )
}
