"use client"

import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { useState } from 'react'
import { jsonPost, type Api } from '../contracts/index.ts'
import { Confirm } from '../directory/Confirm.tsx'
import { Button } from '../ui/controls.tsx'
import { t } from '../ui/i18n.ts'
import { Check, UserRoundPlus } from '../ui/icons.tsx'
import {
  problem, ReadNotice, roleName, spacesPath, useSpaceData, useSpaceWrite,
  type Access, type Contact, type Detail,
} from './space-shared.tsx'

type Sent = Contact & { recipientId: string; role: Access }
type Props = {
  api: Api
  userId: string
  path: string
  revision: number
  detail: Detail
  reload: () => void
  fail: (status: number) => void
}

function nameFor(person: Contact, people: Contact[]) {
  return people.some(other => other.name === person.name && other.id !== person.id)
    ? person.name + ' · ' + person.id : person.name
}

export function SpaceMembers(props: Props) {
  const { api, userId, path, detail, reload, fail } = props
  const remove = useSpaceWrite(api, status => {
    if (status === 401 || status === 403) fail(status)
    else reload()
  })
  return <section className="space-members">
    <h2>{t('空间成员', 'Space members')}</h2>
    <ul>{detail.members.map(person => {
      const name = nameFor(person, detail.members)
      const me = person.id === userId
      return <li className="space-line space-between" key={person.id}>
        <span><bdi>{name}</bdi>{me && t('（你）', ' (you)')}<small>{roleName(person.role)}</small></span>
        {detail.role === 'owner' && !me && person.role !== 'owner' && <Confirm
          title={t('移除成员「' + name + '」', 'Remove “' + name + '”')}
          label={t('移除', 'Remove')} disabled={remove.busy}
          detail={t('移除后，对方将无法再访问这个空间。', 'This member will lose access to the space.')}
          onConfirm={async () => {
            await remove.send(path + '/members/' + encodeURIComponent(person.id), { method: 'DELETE' }, reload)
          }} />}
      </li>
    })}</ul>
    {remove.error !== undefined && <p className="vb-error" role="alert">{problem(remove.error)}</p>}
    {detail.role === 'owner' && <Invitations {...props} />}
  </section>
}

function Invitations({ api, path, revision, userId, detail, reload, fail }: Props) {
  const contacts = useSpaceData<Contact[]>(api, spacesPath + '/contacts', revision)
  const sent = useSpaceData<Sent[]>(api, path + '/invites', revision)
  const [role, setRole] = useState<Access>('viewer')
  const [recipientId, setRecipientId] = useState<string | null>(null)
  const write = useSpaceWrite(api, status => {
    if (status === 401 || status === 403) fail(status)
    else if (status === 404 || status === 409) {
      sent.reload()
      reload()
    }
  })
  const people = contacts.data ?? []
  const excluded = new Set([userId, ...detail.members.map(member => member.id), ...(sent.data ?? []).map(item => item.recipientId)])
  const available = people.filter(person => !excluded.has(person.id))
  const recipient = available.find(person => person.id === recipientId)
  const name = recipient ? nameFor(recipient, people) : ''

  function invite() {
    if (!recipient) return
    const body = write.identified({ recipientId: recipient.id, role })
    return write.send<Detail>(path + '/invites', jsonPost(body), () => {
      setRecipientId(null)
      setRole('viewer')
      sent.reload()
      reload()
    })
  }

  return <>
    <ReadNotice {...sent} />
    {!!sent.data?.length && <>
      <h2>{t('等待接受', 'Pending invitations')}</h2>
      <ul>{sent.data.map(item => {
        const label = nameFor({ id: item.recipientId, name: item.name }, people)
        const revoke = t('撤销对「' + label + '」的邀请', 'Revoke invitation to “' + label + '”')
        return <li className="space-line space-between" key={item.id}>
          <span><bdi>{label}</bdi><small>{roleName(item.role)}</small></span>
          <Button aria-label={revoke} data-agent-confirm={revoke} disabled={write.busy}
            onClick={() => write.send(path + '/invites/' + encodeURIComponent(item.id), { method: 'DELETE' }, sent.reload)}>
            {t('撤销邀请', 'Revoke')}
          </Button>
        </li>
      })}</ul>
    </>}
    <h2>{t('邀请成员', 'Invite a member')}</h2>
    <ReadNotice {...contacts} />
    {contacts.data && sent.data && (available.length ? <div className="space-invite-form">
      <RadioGroup className="space-people" aria-label={t('选择联系人', 'Choose a contact')}
        value={recipient?.id ?? null} disabled={write.busy} onValueChange={value => {
          setRecipientId(value)
          write.clear()
        }}>
        {available.map(person => <Radio key={person.id} value={person.id}>
          <bdi>{nameFor(person, people)}</bdi><Check aria-hidden="true" size={16} />
        </Radio>)}
      </RadioGroup>
      <RadioGroup<Access> aria-label={t('邀请权限', 'Access level')} className="vb-segments" value={role}
        disabled={write.busy} onValueChange={value => { if (value) setRole(value) }}>
        <Radio value="viewer">{roleName('viewer')}</Radio>
        <Radio value="editor">{roleName('editor')}</Radio>
      </RadioGroup>
      <Button variant="primary" disabled={!recipient || write.busy} onClick={invite}
        data-agent-confirm={t('邀请「' + name + '」加入「' + detail.title + '」· ' + roleName(role),
          'Invite “' + name + '” to “' + detail.title + '” · ' + roleName(role))}>
        <UserRoundPlus size={18} aria-hidden="true" />{t('发送邀请', 'Send invitation')}
        {recipient && <bdi> · {name}</bdi>}
      </Button>
    </div> : <small>{t('暂无可邀请的联系人。', 'No contacts available to invite.')}</small>)}
    {write.error !== undefined && <p className="vb-error" role="alert">{problem(write.error)}</p>}
  </>
}
