import { useEffect, useRef, useState } from 'react'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import type { MemberInvitation, RegistrationSettings } from '../../packages/contracts/registration'
import { HttpError } from '../../packages/client-runtime'
import { jsonPost, type Api } from '../../packages/contracts'
import { Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger, IconButton } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Copy, RefreshCw, UserRoundPlus, X } from '../../packages/ui/icons'
import { errorMessage } from './ui'
import './registration.css'

const path = '/api/admin/member-invitations'
type Props = { api: Api; server: string }
type Issued = MemberInvitation & { code: string; instanceId: string }
type InvitationPage = { registration: RegistrationSettings; invitations: MemberInvitation[] }

export function MemberInvitations(props: Props) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger data-ui-button="ghost" className="shrink-0">
        <UserRoundPlus size={18} />
        {t('邀请会员', 'Invite members')}
      </DialogTrigger>
      <DialogBackdrop className="vb-overlay" />
      <DialogContent className="vb-modal">
        <div className="vb-modal-title">
          <DialogTitle>{t('会员入驻邀请', 'Member invitations')}</DialogTitle>
          <DialogClose className="vb-icon" aria-label={t('关闭', 'Close')}><X size={19} /></DialogClose>
        </div>
        {open && <InvitationList {...props} />}
      </DialogContent>
    </Dialog>
  )
}

function InvitationList({ api, server }: Props) {
  const [items, setItems] = useState<MemberInvitation[]>([])
  const [registration, setRegistration] = useState<RegistrationSettings>()
  const [issued, setIssued] = useState<Issued>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const requestId = useRef<string | null>(null)
  const dates = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' })
  const labels = {
    active: t('待领取', 'Available'),
    revoked: t('已撤销', 'Revoked'),
    claimed: t('已领取', 'Used'),
    expired: t('已过期', 'Expired'),
  }

  async function refresh() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api<InvitationPage | MemberInvitation[]>(path + '?registration=1')
      const rows = Array.isArray(result) ? result : result.invitations
      setRegistration(Array.isArray(result) ? undefined : result.registration)
      setItems(rows)
      setIssued(current => rows.some(row => row.id === current?.id && row.status === 'active') ? current : undefined)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { void refresh() }, [api])

  async function changeMode(mode: string | null) {
    if (busy || !registration || !mode || mode === registration.mode) return
    setBusy(true)
    setNotice('')
    setError('')
    try {
      const updated = await api<RegistrationSettings>('/api/admin/registration', jsonPost({ ...registration, mode }))
      setRegistration(updated)
    } catch (e) {
      if (e instanceof HttpError && (e.status === 409 || e.status === 0)) await refresh()
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function issue() {
    setBusy(true)
    setError('')
    setNotice('')
    requestId.current ??= crypto.randomUUID()
    try {
      const result = await api<Issued>(path, jsonPost({ requestId: requestId.current }))
      requestId.current = null
      setIssued(result)
      const { id, createdAt, expiresAt, status } = result
      setItems(rows => [{ id, createdAt, expiresAt, status }, ...rows.filter(row => row.id !== id)])
    } catch (e) {
      if (e instanceof HttpError && e.status === 410) {
        requestId.current = null
        setError(t('邀请已失效，请重新创建', 'Invitation unavailable. Create a new one.'))
      } else setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function revoke(id: string) {
    setBusy(true)
    setNotice('')
    setError('')
    try {
      const result = await api<MemberInvitation>(path + '/' + id + '/revoke', jsonPost({}))
      setItems(rows => rows.map(row => row.id === id ? result : row))
      if (issued?.id === id) setIssued(undefined)
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) await refresh()
      else setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setNotice(t('已复制', 'Copied'))
    } catch {
      setNotice(t('请长按或选中文字手动复制', 'Select the text to copy it manually.'))
    }
  }

  const link = issued && server + '/#' + new URLSearchParams({ join: issued.code, instance: issued.instanceId })
  const createLabel = t('创建邀请', 'Create invitation')
  const copyLink = t('复制链接', 'Copy link')
  const copyCode = t('复制邀请码', 'Copy code')
  return (
    <div className="vb-modal-body grid gap-4" aria-busy={busy}>
      {registration && (
        <Field className="vb-registration-mode">
          <FieldLabel>{t('注册方式', 'Registration')}</FieldLabel>
          <SegmentedControl value={registration.mode} readOnly={busy} onValueChange={changeMode}
            data-agent-confirm={registration.mode === 'open'
              ? t('改为仅凭邀请码注册', 'Require an invitation to sign up')
              : t('允许任何人用邮箱注册', 'Allow anyone to sign up with email')}>
            <SegmentedControlItem value="invite">{t('仅凭邀请码', 'Invite only')}</SegmentedControlItem>
            <SegmentedControlItem value="open">{t('开放注册', 'Open sign-up')}</SegmentedControlItem>
          </SegmentedControl>
          <FieldDescription aria-live="polite">
            {registration.mode === 'open'
              ? t('任何人都可以用邮箱注册，已有邀请仍可领取。', 'Anyone can sign up with email. Existing invitations still work.')
              : t('新会员需要有效的邀请码或邀请链接。', 'New members need an invitation code or link.')}
          </FieldDescription>
        </Field>
      )}
      <p className="text-sm text-(--muted)">
        {t('每份邀请可创建一个普通账号，24 小时内有效。', 'Each invitation creates one member account and expires in 24 hours.')}
      </p>
      <div className="flex items-center gap-2">
        <Button variant="primary" className="flex-1" disabled={busy} onClick={issue} data-agent-confirm={createLabel}>
          {createLabel}
        </Button>
        <IconButton aria-label={t('刷新邀请列表', 'Refresh invitations')} disabled={busy} onClick={refresh}>
          <RefreshCw />
        </IconButton>
      </div>
      {error && <div role="alert" className="vb-error">{error}</div>}
      {issued && link && (
        <div className="grid min-w-0 gap-2 rounded-xl bg-(--wash) p-3 text-sm">
          <strong>{t('请现在保存链接或邀请码', 'Save this link or code now')} · {issued.id.slice(0, 8)}</strong>
          <div className="wrap-anywhere select-all" data-agent-hidden="">{link}</div>
          <code className="wrap-anywhere select-all" data-agent-hidden="">{issued.code}</code>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => copy(link)} data-agent-confirm={copyLink}><Copy size={16} />{copyLink}</Button>
            <Button onClick={() => copy(issued.code)} data-agent-confirm={copyCode}>{copyCode}</Button>
          </div>
          {notice && <span role="status">{notice}</span>}
        </div>
      )}
      {!busy && !error && !items.length && <p>{t('还没有入驻邀请', 'No invitations yet.')}</p>}
      <ul className="grid gap-3 text-sm">
        {items.map(item => {
          const id = item.id.slice(0, 8)
          const revokeLabel = t('撤销邀请 ', 'Revoke invitation ') + id
          return (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <strong>{labels[item.status]}</strong> · {id}
                <div className="text-(--muted)">
                  {item.status === 'active' ? t('到期时间 ', 'Expires ') + dates.format(item.expiresAt)
                    : t('创建时间 ', 'Created ') + dates.format(item.createdAt)}
                </div>
              </div>
              {item.status === 'active' && (
                <Button variant="danger" disabled={busy} aria-label={revokeLabel} data-agent-confirm={revokeLabel}
                  onClick={() => revoke(item.id)}>
                  {t('撤销', 'Revoke')}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
