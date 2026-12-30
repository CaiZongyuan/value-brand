import { useEffect, useRef, useState } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { HttpError } from '../../packages/client-runtime'
import { jsonPost, type ViewProps } from '../../packages/contracts'
import {
  levels, membershipAdminPath, type Member, type MemberChange, type MemberLevel,
  type MembershipAdmin as Report, type MembershipPolicy,
} from '../../packages/contracts/membership'
import { Button, IconButton, Input } from '../../packages/ui/controls'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import { Check, ChevronDown, RefreshCw, Search } from '../../packages/ui/icons'
import { levelName, MembershipAdminPlans, planSummary, policyScope } from './MembershipAdminPlans'
import { errorMessage } from './ui'
import './membership-admin.css'

type Change = { member: Member; change: Omit<MemberChange, 'operationId'> } | { policy: MembershipPolicy }
type Review = (change: Change) => void

function validDays(value: string) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 3650
}

function Duration({ days, setDays, label, readOnly }: {
  days: string; setDays: (days: string) => void; label: string; readOnly?: boolean
}) {
  const invalid = !validDays(days)
  return <Field className="ma-field" invalid={invalid || undefined}>
    <FieldLabel>{label}</FieldLabel>
    <Input inputMode="numeric" required readOnly={readOnly} value={days} onValueChange={setDays} />
    {invalid && <FieldError match>{t('请输入 1 到 3650 的整数。', 'Enter a whole number from 1 to 3,650.')}</FieldError>}
  </Field>
}

function MemberEditor({ member, review }: { member: Member; review: Review }) {
  const [level, setLevel] = useState(member.level)
  const [days, setDays] = useState('30')
  const free = level === 'free'
  const canExtend = !free && level === member.level
  const invalid = free ? member.level === 'free' && member.managed : !validDays(days)
  function submit(action: 'set' | 'extend') {
    review({ member, change: { version: member.version, action, level, days: free ? 0 : Number(days) } })
  }
  return <div className="ma-editor">
    <fieldset>
      <legend>{t('会员等级', 'Membership tier')}</legend>
      <RadioGroup<MemberLevel> className="vb-segments" value={level} aria-label={t('会员等级', 'Membership tier')}
        onValueChange={value => { if (value) setLevel(value) }}>
        {levels.map(item => <Radio key={item} value={item}>{levelName(item)}</Radio>)}
      </RadioGroup>
    </fieldset>
    {!free && <Duration label={t('有效天数', 'Membership days')} days={days} setDays={setDays} />}
    <div className="ma-actions">
      <Button disabled={invalid} variant={canExtend ? 'outline' : 'primary'} onClick={() => submit('set')}>
        {free ? (member.level === 'free' ? t('应用免费套餐', 'Apply Free') : t('降为免费', 'Downgrade to Free'))
          : t('从现在起设置', 'Start from now')}
      </Button>
      {canExtend && <Button variant="primary" disabled={invalid} onClick={() => submit('extend')}>
        {t('续期', 'Extend')}
      </Button>}
    </div>
  </div>
}

function Members({ members, review }: { members: Member[]; review: Review }) {
  const [query, setQuery] = useState('')
  const [pendingOnly, setPendingOnly] = useState(false)
  const [editing, setEditing] = useState<string>()
  const dates = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
  const needle = query.trim().toLowerCase()
  const pendingCount = members.filter(member => member.pending).length
  const visible = members.filter(({ user, pending }) => (!pendingOnly || pending) &&
    (user.name + ' ' + user.email + ' ' + user.id).toLowerCase().includes(needle))
    .sort((a, b) => Number(!!b.pending) - Number(!!a.pending))
  const search = t('搜索姓名、邮箱或 ID', 'Search by name, email or ID')
  return <>
    <div className="ma-filters">
      <div className="ma-search">
        <Search size={18} aria-hidden="true" />
        <Input type="search" aria-label={search} placeholder={search} value={query} onValueChange={setQuery} />
      </div>
      <label className="ma-option">
        <Checkbox checked={pendingOnly} onCheckedChange={value => setPendingOnly(value === true)}>
          <CheckboxIndicator><Check size={16} /></CheckboxIndicator>
        </Checkbox>
        {t('待审批', 'Pending')} {pendingCount.toLocaleString(getLocale())}
      </label>
    </div>
    {!visible.length && <p role="status" className="ma-empty">{needle ? t('未找到匹配的会员', 'No matching members.')
      : pendingOnly ? t('暂无待审批的升级申请', 'No pending requests.') : t('暂无普通会员', 'No members yet.')}</p>}
    <ul className="ma-list">
      {visible.map(member => {
        const { user, pending } = member
        const identity = user.name + ' · ' + user.email
        function decide(action: 'approve' | 'decline') {
          if (!pending) return
          review({ member, change: { action, version: member.version, requestId: pending.id,
            level: pending.level, days: action === 'approve' ? 30 : 0 } })
        }
        return <li key={user.id}>
          <Collapsible open={editing === user.id} onOpenChange={open => setEditing(open ? user.id : undefined)}>
            <div className="ma-person">
              <div><strong>{user.name}</strong><p>{user.email}</p></div>
              <div>
                <span className="ma-tier" data-level={member.level}>{levelName(member.level)}</span>
                {member.expiresAt != null && <p>{t('到期 ', 'Expires ')}{dates.format(member.expiresAt)}</p>}
                {!member.managed && <p>{t('沿用原配置', 'Legacy settings')}</p>}
              </div>
              <CollapsibleTrigger data-ui-button="outline" aria-label={t('调整 ', 'Edit ') + identity}>
                {t('调整', 'Edit')}<ChevronDown size={16} aria-hidden="true" />
              </CollapsibleTrigger>
            </div>
            {pending && <div className="ma-request">
              <div><strong>{t('申请升级到 ', 'Upgrade to ')}{levelName(pending.level)}</strong>
                <p>{dates.format(pending.requestedAt)}</p>
              </div>
              <div className="ma-actions">
                <Button variant="ghost" aria-label={t('拒绝 ', 'Decline ') + identity} onClick={() => decide('decline')}>
                  {t('拒绝', 'Decline')}
                </Button>
                <Button variant="primary" aria-label={t('通过 ', 'Approve ') + identity} onClick={() => decide('approve')}>
                  {t('通过', 'Approve')}
                </Button>
              </div>
            </div>}
            <CollapsiblePanel>
              <MemberEditor key={member.version} member={member} review={review} />
            </CollapsiblePanel>
          </Collapsible>
        </li>
      })}
    </ul>
  </>
}

function describe(update: Change, days: string) {
  if ('policy' in update) return {
    title: t('确认应用三档套餐？', 'Apply all three plans?'),
    description: policyScope(update.policy.enabled),
    details: update.policy.plans.map(planSummary),
  }
  const { member, change } = update
  const level = levelName(change.level)
  const duration = Number(days).toLocaleString(getLocale()) + t(' 天', Number(days) === 1 ? ' day' : ' days')
  const description = [member.user.name, member.user.email, levelName(member.level)].join(' · ')
  if (change.action === 'decline') return {
    title: t('拒绝升级申请？', 'Decline this request?'), description,
    details: [t('拒绝升级到 ', 'Decline the upgrade to ') + level],
  }
  if (change.action === 'approve') return {
    title: t('通过升级申请？', 'Approve this request?'), description,
    details: [t('开通 ', 'Activate ') + level + (validDays(days) ? ' · ' + duration : '')],
  }
  if (change.action === 'extend' && member.expiresAt != null) return {
    title: t('确认续期？', 'Extend membership?'), description,
    details: [level + ' · ' + t('从原到期时间续期 ', 'Extend from the current expiry by ') + duration,
      t('原到期时间 ', 'Current expiry ') + new Date(member.expiresAt).toLocaleString(getLocale())],
  }
  return {
    title: t('确认调整会员？', 'Change membership?'), description,
    details: [change.level === 'free' ? t('立即改用免费套餐', 'Apply Free immediately')
      : level + ' · ' + t('从现在起重新计算 ', 'Restart from now for ') + duration],
  }
}

function Confirmation({ update, submit, close, reload }: {
  update: Change; submit: (update: Change) => Promise<void>; close: () => void; reload: () => void
}) {
  const [failure, setFailure] = useState<Error>()
  const [busy, setBusy] = useState(false)
  const [days, setDays] = useState('change' in update ? String(update.change.days) : '')
  const approval = 'change' in update && update.change.action === 'approve'
  const conflict = failure instanceof HttpError && failure.status === 409
  const { title, description, details } = describe(update, days)
  const saving = t('提交中…', 'Submitting…')
  async function apply() {
    setBusy(true)
    try {
      await submit(approval ? { ...update, change: { ...update.change, days: Number(days) } } : update)
    } catch (error) {
      setFailure(error instanceof Error ? error : new Error(errorMessage(error)))
      throw error
    } finally {
      setBusy(false)
    }
  }
  return <AlertDialog defaultOpen onOpenChange={open => { if (!open) close() }} pendingAnnouncement={saving}>
    <AlertDialogBackdrop />
    <AlertDialogContent className="vb-modal ma-confirm" initialFocus="content">
      <div className="vb-modal-title"><AlertDialogTitle>{title}</AlertDialogTitle></div>
      <div className="vb-modal-body">
        <AlertDialogDescription>{description}</AlertDialogDescription>
        {details.map(detail => <p className="ma-detail" key={detail}>{detail}</p>)}
        {approval && <Duration label={t('批准天数', 'Approved days')} days={days} setDays={setDays} readOnly={busy || !!failure} />}
        {failure && <p role="alert" className="vb-error">{conflict
          ? t('数据已变更，请刷新后重新核对。', 'The data changed. Refresh and review it again.')
          : errorMessage(failure)}</p>}
      </div>
      <div className="vb-actions">
        <AlertDialogClose data-ui-button="ghost">{t('取消', 'Cancel')}</AlertDialogClose>
        {conflict ? <AlertDialogClose data-ui-button="primary" onClick={reload}>
          {t('刷新并核对', 'Refresh to review')}
        </AlertDialogClose> : <AlertDialogClose data-ui-button="primary" value="confirm" action={apply}
          disabled={approval && !validDays(days)} data-agent-confirm={[title, description, ...details].join(' · ')}>
          {busy ? saving : failure ? t('重试同一操作', 'Retry same operation') : t('确认提交', 'Confirm changes')}
        </AlertDialogClose>}
      </div>
    </AlertDialogContent>
  </AlertDialog>
}

function AdminPage({ view }: { view: ViewProps }) {
  const { api, user } = view
  const [loaded, setLoaded] = useState<{ api: typeof api; data: Report }>()
  const report = loaded?.api === api ? loaded.data : undefined
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error>()
  const [review, setReview] = useState<Change>()
  const [attempt, setAttempt] = useState(0)
  const reload = () => setAttempt(value => value + 1)
  const operation = useRef<{ api: typeof api; key: string; operationId: string }>(null)
  const session = useRef<typeof api | null>(api)
  useEffect(() => {
    let active = true
    session.current = api
    setLoading(true)
    setError(undefined)
    setReview(undefined)
    api<Report>(membershipAdminPath).then(data => {
      if (active) setLoaded({ api, data })
    }).catch(reason => {
      if (!active) return
      if (reason instanceof HttpError && [401, 403, 404].includes(reason.status)) setLoaded(undefined)
      setError(reason instanceof Error ? reason : new Error(errorMessage(reason)))
    }).finally(() => { if (active) setLoading(false) })
    return () => {
      active = false
      session.current = null
    }
  }, [api, attempt])

  async function submit(update: Change) {
    const path = membershipAdminPath + ('policy' in update ? '/policy' : '/members/' + encodeURIComponent(update.member.user.id))
    const payload = 'policy' in update ? update.policy : update.change
    const key = JSON.stringify([path, payload])
    if (operation.current?.api !== api || operation.current.key !== key) {
      operation.current = { api, key, operationId: crypto.randomUUID() }
    }
    try {
      const data = await api<Report>(path, jsonPost({ ...payload, operationId: operation.current.operationId }))
      if (session.current !== api) return
      operation.current = null
      setLoaded({ api, data })
      view.toast('policy' in update ? t('套餐已应用', 'Plans applied') : t('会员信息已更新', 'Membership updated'))
    } catch (reason) {
      if (session.current !== api) return
      if (reason instanceof HttpError && [401, 403].includes(reason.status)) {
        setReview(undefined)
        setLoaded(undefined)
        setError(reason)
        return
      }
      throw reason
    }
  }

  const members = report?.members.filter(member => member.user.role === 'user' && member.user.id !== user.id) ?? []
  const title = t('会员管理', 'Membership management')
  return <section className="ma-page" aria-label={title}>
    <div className="ma-content" aria-busy={loading}>
      {error && <div className="ma-actions">
        <p className="vb-error" role="alert">{errorMessage(error)}</p>
        <Button onClick={reload}>{t('重新加载', 'Reload')}</Button>
      </div>}
      {loading && !report && <p role="status">{t('正在读取会员信息…', 'Loading memberships…')}</p>}
      {report && <Tabs defaultValue="members">
        <div className="ma-header">
          <TabsList aria-label={title}>
            <TabsTab value="members">{t('会员', 'Members')} {members.length.toLocaleString(getLocale())}</TabsTab>
            <TabsTab value="plans">{t('套餐设置', 'Plans')}</TabsTab>
          </TabsList>
          <IconButton aria-label={t('刷新会员信息', 'Refresh memberships')} disabled={loading} onClick={reload}>
            <RefreshCw className={loading ? 'vb-spin' : undefined} />
          </IconButton>
        </div>
        <div inert={loading}>
          <TabsPanel value="members" keepMounted><Members members={members} review={setReview} /></TabsPanel>
          <TabsPanel value="plans" keepMounted>
            <MembershipAdminPlans key={report.policy.version} report={report} apply={policy => setReview({ policy })} />
          </TabsPanel>
        </div>
      </Tabs>}
      {report && review && <Confirmation update={review} submit={submit} close={() => setReview(undefined)} reload={reload} />}
    </div>
  </section>
}

export function MembershipAdmin({ view }: { view: ViewProps }) {
  useLocale()
  if (view.user.role !== 'admin') return <p role="alert">{t('需要管理员权限', 'Admin access required.')}</p>
  return <AdminPage key={view.user.id} view={view} />
}
