"use client"

import { useShortcut } from '@ui-sdk/react/shortcuts'
import { useState, type ReactNode } from 'react'
import { jsonPost, type Api } from '../contracts/index.ts'
import { useDirectoryBack } from '../directory/Confirm.tsx'
import { Button, IconButton } from '../ui/controls.tsx'
import { getLocale, t, useLocale } from '../ui/i18n.ts'
import { ArrowLeft, ChevronRight, LayoutDashboard, ListChecks, RefreshCw, UsersRound } from '../ui/icons.tsx'
import { SpaceDetail } from './space-detail.tsx'
import {
  problem, ReadNotice, roleName, spacesPath, useSessionKey, useSpaceData, useSpaceWrite, type Access, type Summary,
} from './space-shared.tsx'
import type { WidgetState } from './widgets/types.ts'
import './spaces.css'

export { CreateSpace } from './space-create.tsx'

export type SpaceProps = {
  api: Api
  userId: string
  revision: number
  initialId?: string
  onClose: () => void
  renderWidget: (input: {
    id: string
    title: string
    html: string
    state: WidgetState
    readOnly: boolean
    commit: (state: WidgetState) => Promise<void>
  }) => ReactNode
}

type Invite = { id: string; spaceId: string; title: string; ownerName: string; role: Access }

export function Spaces(props: SpaceProps) {
  useLocale()
  const key = JSON.stringify([useSessionKey(props.api), props.userId, props.initialId])
  return <SpaceBrowser key={key} {...props} />
}

function SpaceBrowser(props: SpaceProps) {
  const [active, open] = useState(props.initialId)
  const [previous, setPrevious] = useState<string>()
  return <div className="space-view" key={active}>
    {active ? <SpaceDetail {...props} id={active} back={() => {
      setPrevious(active)
      open(undefined)
    }} /> : <Overview {...props} previous={previous} open={open} />}
  </div>
}

function Overview({ api, revision, onClose, previous, open }: SpaceProps & {
  previous?: string
  open: (id: string) => void
}) {
  const spaces = useSpaceData<Summary[]>(api, spacesPath, revision)
  const inbox = useSpaceData<Invite[]>(api, spacesPath + '/invites', revision)
  const write = useSpaceWrite(api, () => { inbox.reload(); spaces.reload() })
  const owned = spaces.data?.filter(item => item.role === 'owner') ?? []
  const joined = spaces.data?.filter(item => item.role !== 'owner') ?? []
  useDirectoryBack(true, onClose)
  useShortcut('escape', onClose)

  function respond(invite: Invite, accept: boolean) {
    const path = spacesPath + '/invites/' + encodeURIComponent(invite.id) + (accept ? '/accept' : '/decline')
    return write.send(path, jsonPost({}), () => {
      if (accept) open(invite.spaceId)
      else {
        inbox.setData(items => items?.filter(item => item.id !== invite.id))
        inbox.reload()
      }
    })
  }

  function group(title: string, items: Summary[]) {
    if (!items.length) return null
    return <section className="space-group">
      <h2>{title}</h2>
      {items.map(item => {
        const Icon = item.kind === 'list' ? ListChecks : LayoutDashboard
        const kind = item.kind === 'list' ? t('清单', 'Checklist') : t('应用', 'App')
        const updated = new Date(item.updatedAt).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
        const meta = [kind, roleName(item.role), updated].join(' · ')
        return <Button variant="plain" key={item.id} className="space-row" autoFocus={previous === item.id}
          aria-label={t('打开「' + item.title + '」', 'Open “' + item.title + '”') + ' · ' + meta}
          onClick={() => open(item.id)}>
          <Icon aria-hidden="true" />
          <span><strong dir="auto">{item.title}</strong><small>{meta}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </Button>
      })}
    </section>
  }

  return <section className="space-page">
    <header className="space-line space-between">
      <Button variant="ghost" autoFocus onClick={onClose}><ArrowLeft aria-hidden="true" />{t('返回应用', 'Back to apps')}</Button>
      <IconButton aria-label={t('刷新空间和邀请', 'Refresh spaces and invitations')} onClick={() => {
        spaces.reload()
        inbox.reload()
        write.clear()
      }}><RefreshCw aria-hidden="true" /></IconButton>
    </header>
    <h1>{t('数据空间', 'Spaces')}</h1>
    <ReadNotice {...inbox} />
    {write.error !== undefined && <p className="vb-error" role="alert">{problem(write.error)}</p>}
    {!!inbox.data?.length && <section className="space-group">
      <h2>{t('收到的邀请', 'Invitations')}</h2>
      {inbox.data.map(invite => {
        const from = t(invite.ownerName + ' 邀请你加入「' + invite.title + '」',
          invite.ownerName + ' invited you to “' + invite.title + '”')
        const accept = t('接受「' + invite.title + '」的邀请', 'Accept invitation to “' + invite.title + '”')
        const decline = t('拒绝「' + invite.title + '」的邀请', 'Decline invitation to “' + invite.title + '”')
        return <div className="space-invite space-line space-between" key={invite.id}>
          <div><strong>{from}</strong><small>{roleName(invite.role)}</small></div>
          <div className="space-line">
            <Button disabled={write.busy} onClick={() => respond(invite, false)}
              aria-label={decline + ' · ' + invite.ownerName} data-agent-confirm={decline}>{t('拒绝', 'Decline')}</Button>
            <Button variant="primary" disabled={write.busy} onClick={() => respond(invite, true)}
              aria-label={accept + ' · ' + invite.ownerName} data-agent-confirm={accept}>{t('接受', 'Accept')}</Button>
          </div>
        </div>
      })}
    </section>}
    <ReadNotice {...spaces} />
    {group(t('我创建的', 'Created by me'), owned)}
    {group(t('我加入的', 'Shared with me'), joined)}
    {spaces.data?.length === 0 && inbox.data?.length === 0 && <div className="space-empty">
      <UsersRound size={36} aria-hidden="true" />
      <p>{t('还没有数据空间', 'No spaces yet')}</p>
      <small>{t('从本机清单或应用创建空间，或在这里接受邀请。',
        'Create a space from a local checklist or app, or accept an invitation here.')}</small>
    </div>}
  </section>
}
