import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Capacitor } from '@capacitor/core'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { clientProduct } from '../../products/client'
import { jsonPost, type ViewProps } from '../contracts/index.ts'
import { Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from '../ui/controls'
import { getLocale, t } from '../ui/i18n'
import { ArrowUpRight, Bell, BookOpen, CalendarDays, CalendarPlus, Check, CheckCheck, Clock3, ListChecks, ListPlus, MapPin, PencilLine, Plus, RefreshCw, Smartphone, X } from '../ui/icons'
import { deliveryIssue, followUps, needsDecision } from './follow-up/items.ts'
import { FollowUpList, sourceName, type Selection } from './follow-up/list.tsx'
import { Confirm, EditorForm, ProfileForm, refOf, type Action, type Editor, type Send } from './forms.tsx'
import { GoalPreview, GoalSteps } from './goals.tsx'
import { destination, deviceZone, editorNames, feedback, frequencyNames, modeNames, receiptLabel, stamp, statusName, wallTime } from './labels.tsx'
import { activeRun, openCard, receiptTimeout, type Card, type Dashboard, type Entry, type Execution, type PendingCard, type Plan, type Ref } from './types.ts'
import './personal.css'

const actions = { memory: BookOpen, plan: ListPlus, calendar: CalendarPlus, skill: Plus }
const quick = Object.keys(actions) as (keyof typeof actions)[]
const uniqueId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')

export function usePersonal<T>(props: ViewProps, path: string, refreshOnReturn = false) {
  const [snapshot, setSnapshot] = useState<{ api: ViewProps['api']; data: T }>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const { api, revision } = props
  const result = snapshot?.api === api ? snapshot.data : undefined
  const retry = useCallback(() => {
    setError('')
    setReload(n => n + 1)
  }, [])
  const last = useRef<{ payload: string; requestId: string } | null>(null)
  useEffect(() => {
    if (!refreshOnReturn) return
    const resume = () => {
      if (!document.hidden) setReload(n => n + 1)
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    return () => {
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('pageshow', resume)
    }
  }, [refreshOnReturn])
  useEffect(() => {
    let live = true
    api<T>(path).then(data => {
      if (!live) return
      setSnapshot({ api, data })
      setError('')
    }).catch(err => {
      if (live) setError(err instanceof Error && err.message ? err.message : '暂时无法连接服务，请检查网络后重试')
    })
    return () => { live = false }
  }, [path, api, revision, reload])

  const send: Send = async (cmd: Action, success, options) => {
    const payload = JSON.stringify(cmd)
    const requestId = options?.requestId ?? (last.current?.payload === payload ? last.current.requestId : uniqueId())
    last.current = { payload, requestId }
    try {
      const ref = await api<Ref>('/api/personal', jsonPost({ ...cmd, requestId }))
      last.current = null
      if (success) props.toast(success)
      props.refresh()
      return ref
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '操作未完成，请重试'
      if (options?.onError) options.onError(message)
      else props.toast(feedback(message))
    } finally {
      retry()
    }
  }
  return { result, send, retry, error }
}

function SourceLink({ item, view }: { item: Entry; view: ViewProps }) {
  const { source } = item
  return <div className="personal-source">
    <span>{t('来源', 'Source')} · {sourceName(source)} · {stamp(source.at)}</span>
    {source.messageId && <Button variant="ghost" onClick={() => view.openRoom(source.roomId, source.messageId)}>
      {t('查看对话', 'View chat')}<ArrowUpRight size={16} />
    </Button>}
  </div>
}

function CalendarDevice({ card, view, send }: { card: Card; view: ViewProps; send: Send }) {
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [check, setCheck] = useState(Date.now() >= card.updated + receiptTimeout)
  const target = refOf(card)
  const key = 'personal-receipt:' + view.user.id + ':' + card.id
  const cached = useRef<string | null>(null)
  const pending = card.state === 'writing'
  const native = ['android', 'ios'].includes(Capacitor.getPlatform())
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => setCheck(true), Math.max(0, card.updated + receiptTimeout - Date.now()))
    return () => clearTimeout(timer)
  }, [pending, card.updated])
  if (card.kind !== 'calendar') return null
  const { event } = card
  async function receipt(device: string, target: Ref, value?: string) {
    const outcome = await send({ action: 'receipt', device, target, receipt: value },
      value ? t('已写入手机日历', 'Added to your phone calendar') : t('请核对手机日历', 'Check your phone calendar'),
      { requestId: (value ? 'receipt:' : 'unknown:') + device })
    if (outcome) {
      cached.current = null
      localStorage.removeItem(key)
    }
  }
  async function write() {
    const device = uniqueId()
    const validUntil = Math.min(card.expires, Date.now() + receiptTimeout)
    setBusy(true)
    const claim = await send({ action: 'claim', device, target })
    if (claim && mounted.current && Date.now() < validUntil) {
      let value: string | undefined
      try {
        const appointment = { ...event, expires: card.expires, claimExpires: validUntil }
        value = (await view.writeCalendar(appointment)).trim() || undefined
        if (value) {
          cached.current = value
          localStorage.setItem(key, value)
        }
      } catch (error) {
        view.toast(error instanceof Error ? feedback(error.message) : t('设备未返回结果', 'No response from the device'))
      }
      await receipt(device, claim, value)
    }
    setBusy(false)
  }
  if (card.state === 'waiting') return <div className="personal-row">
    {native ? <Button variant="primary" data-agent-confirm={t('写入 ' + clientProduct.name + ' 本机日历', 'Write to the local ' + clientProduct.name + ' calendar')} disabled={busy} onClick={write}>
      <Smartphone size={16} />{busy ? t('正在写入…', 'Adding…') : t('写入本机日历', 'Add to this phone')}
    </Button> : <p>{t('请在手机上打开此卡片，写入本机日历。', 'Open this card on your phone to add the event.')}</p>}
    {!busy && <Confirm label={t('取消写入', 'Cancel request')} title={t('取消写入「' + event.title + '」', 'Cancel the request for “' + event.title + '”')}
      description={t('取消后，如需写入日历，请重新创建并确认日程。', 'To add the event later, create and approve a new request.')}
      submit={() => send({ action: 'cancelCard', target }, t('已取消日历操作', 'Calendar request cancelled'))} />}
  </div>
  if (!pending && card.state !== 'unknown') return null
  const local = cached.current ?? localStorage.getItem(key)
  if (local && card.device && !busy) {
    const claim = { id: card.id, version: card.claimVersion ?? target.version }
    return <Button onClick={() => receipt(card.device!, claim, local)}>{t('重新提交设备回执', 'Resend device receipt')}</Button>
  }
  if (busy || (pending && !check)) return <p role="status">{t('请等待设备回执。若连接中断，一分钟后可核对结果。', 'Waiting for the phone. If disconnected, check the result after one minute.')}</p>
  return <>
    <p>{t('请先在手机日历中核对，避免重复写入。', 'Check your phone calendar first to avoid adding the event twice.')}</p>
    <div className="personal-row">
      <Button data-agent-confirm={t('核对完成', 'Confirm the event exists')} onClick={() => send({ action: 'verify', target, written: true }, t('已核对日程', 'Event verified'))}>
        {t('已找到日程', 'I found the event')}
      </Button>
      <Button data-agent-confirm={t('核对后取消', 'Cancel after verification')} onClick={() => send({ action: 'verify', target, written: false }, t('已取消日历操作', 'Calendar request cancelled'))}>
        {t('未写入，取消操作', 'Event missing, cancel request')}
      </Button>
    </div>
  </>
}

function Approval({ card, view, send, edit, data }: {
  card: PendingCard; view: ViewProps; send: Send; edit?: (edit: Editor) => void; data?: Dashboard
}) {
  const target = refOf(card)
  const previous = card.kind === 'memory' && data?.memories.find(m => m.id === card.previous?.id)
  const decision = card.kind === 'goal' ? (card.previous ? t('确认修改', 'Approve changes') : t('接受目标', 'Accept goal')) : undefined
  const name = editorNames()[card.kind]
  const title = name.charAt(0).toUpperCase() + name.slice(1)
  const [submitting, setSubmitting] = useState(false)
  async function decide(action: 'approve' | 'reject') {
    if (submitting) return
    setSubmitting(true)
    const success = action === 'reject' ? t('已拒绝', 'Declined') : card.kind === 'calendar'
      ? t('已确认，等待手机写入', 'Approved. Add it on your phone.') : t('已确认', 'Approved')
    try {
      await send({ action, target }, success)
    } finally {
      setSubmitting(false)
    }
  }
  return <article className="personal-card" data-pending={openCard(card)} data-state={card.state}>
    <div className="personal-row personal-between">
      <h3>{title} · {statusName(card.state)}</h3>
      {edit && card.kind === 'calendar' && ['pending', 'waiting'].includes(card.state) &&
        <Button variant="ghost" disabled={submitting} onClick={() => edit({ type: 'calendar', item: card })}><PencilLine size={16} />{t('修改日程', 'Edit event')}</Button>}
    </div>
    {card.kind === 'calendar' && <>
      <div className="personal-event">
        <strong>{card.event.title}</strong>
        <p><CalendarDays size={16} />{new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
          .formatRange(new Date(card.event.start), new Date(card.event.end))}</p>
        {card.event.location && <p><MapPin size={16} />{card.event.location}</p>}
        <p><Smartphone size={16} />{t(clientProduct.name + ' 本机日历', 'Local ' + clientProduct.name + ' calendar')} · {deviceZone()}</p>
      </div>
      {card.receipt && <p>{t('回执', 'Receipt')} · {receiptLabel(card.receipt)}</p>}
      <CalendarDevice {...{ card, view, send }} />
    </>}
    {card.kind === 'memory' && card.text && <>
      <strong>{card.text}</strong>
      {previous || card.replaces ? <p>{t('确认后替换「', 'Approval replaces “')}{previous ? previous.text : card.replaces}{t('」', '”')}</p> :
        <p>{card.previous ? t('确认后替换原记忆', 'Approval replaces the previous memory.') : t('允许助手在今后的私人对话中使用这条记忆吗？', 'Allow your assistant to use this memory in future private chats?')}</p>}
    </>}
    {card.kind === 'skill' && <>
      <strong>{card.skill.name}</strong><p className="personal-text">{card.skill.instructions}</p>
      <p>{t('使用能力 · 整理与分析资料', 'Capabilities · Organize and analyze information')}</p>
    </>}
    {card.kind === 'goal' && <GoalPreview card={card} />}
    {card.kind === 'plan' && <>
      <strong>{card.plan.text}</strong>
      <p>{modeNames()[card.plan.mode]} · {frequencyNames()[card.plan.repeat]} · {wallTime(card.plan.start)} · {card.plan.zone}</p>
      {card.plan.condition && <p>{t('首次满足时通知', 'Notify on first match')} · {card.plan.condition}</p>}
      {card.plan.end && <p>{t('截止', 'Deadline')} · {wallTime(card.plan.end)}</p>}
      {card.plan.skillId && <p>{t('使用技能', 'Skill')} · {data?.skills.find(s => s.id === card.plan.skillId)?.name ?? t('个人技能', 'Personal skill')}</p>}
      {card.plan.memoryId && <p>{t('依赖记忆', 'Memory')} · {data?.memories.find(m => m.id === card.plan.memoryId)?.text ?? t('个人记忆', 'Personal memory')}</p>}
      <p>{t('结果送到原私人对话', 'Results go to the original private chat.')}</p>
    </>}
    {card.state === 'pending' && <>
      <p>{t('请于 ' + stamp(card.expires) + ' 前决定', 'Decide by ' + stamp(card.expires))}</p>
      <div className="personal-row personal-decision" aria-busy={submitting}>
        <Button variant="primary" disabled={submitting} data-agent-confirm={decision ?? t('同意' + name, 'Approve ' + name)}
          onClick={() => decide('approve')}>
          <Check size={16} />{decision ?? (card.kind === 'calendar' ? t('确认日程', 'Approve event') : t('确认保存', 'Approve and save'))}
        </Button>
        <Button disabled={submitting} data-agent-confirm={t('拒绝此请求', 'Decline this request')} onClick={() => decide('reject')}>
          {t('拒绝', 'Decline')}
        </Button>
      </div>
    </>}
  </article>
}

export function LoadError({ error, retry, room }: { error: string; retry: () => void; room?: boolean }) {
  return <div className="personal-row personal-error">
    <p role="alert">{feedback(error)}</p>
    <Button onClick={retry}><RefreshCw size={16} />{room ? t('重试加载确认卡', 'Retry approvals') : t('重新加载', 'Reload')}</Button>
  </div>
}

function RoomCards({ view, roomId }: { view: ViewProps; roomId: string }) {
  const { result, send, error, retry } = usePersonal<PendingCard[]>(view, '/api/personal/pending?roomId=' + encodeURIComponent(roomId))
  const [receipt, setReceipt] = useState<{ id: string; title: string }>()
  const submit: Send = async (command, success, options) => {
    const ref = await send(command, success, options)
    if (ref && ((command.action === 'receipt' && command.receipt) || (command.action === 'verify' && command.written))) {
      const card = result?.find(item => item.id === ref.id)
      if (card?.kind === 'calendar') setReceipt({ id: card.id, title: card.event.title })
    }
    return ref
  }
  if (!result?.length && !error && !receipt) return null
  return <div className="personal-ui personal-pending">
    {error && <LoadError {...{ error, retry }} room />}
    {receipt && <p role="status" className="personal-receipt">
      <CheckCheck size={18} />{receipt.title} · {t('已写入手机日历', 'Added to your phone calendar')}
    </p>}
    {result?.map(card => card.id !== receipt?.id && <Approval key={card.id} {...{ card, view }} send={submit} />)}
  </div>
}

export function PendingCards(props: ViewProps & { roomId: string }) {
  return <RoomCards key={props.user.id + ':' + props.roomId} view={props} roomId={props.roomId} />
}

function RunLog({ run, plan, send, view }: { run: Execution; plan: Plan; send: Send; view: ViewProps }) {
  return <div className="personal-log">
    <p>{stamp(run.scheduled, plan.zone)} · {run.manual ? t('手动', 'Manual') : t('按计划', 'Scheduled')} · {statusName(run.status)}
      {run.matched !== undefined && (run.matched ? t(' · 条件已满足', ' · Matched') : t(' · 条件未满足', ' · No match'))}
      {run.delivery && ' · ' + (run.delivery === 'pending' ? t('等待投递', 'Pending delivery') : statusName(run.delivery))}</p>
    {run.result && <div className="personal-text">{run.result}</div>}
    {run.error && <p className="personal-warning">{feedback(run.error)}</p>}
    {deliveryIssue(plan, run, Date.now()) && <Button data-agent-confirm={t('重新投递已保存的结果', 'Send the saved result again')}
      onClick={() => send({ action: 'retryDelivery', id: run.id }, t('已重新提交投递', 'Delivery requested again'))}>
      {t('重试投递', 'Retry delivery')}
    </Button>}
    {run.messageId && <Button variant="ghost" onClick={() => view.openRoom(plan.source.roomId, run.messageId)}>{t('打开结果对话', 'View result in chat')}<ArrowUpRight size={16} /></Button>}
  </div>
}

function PlanRow({ plan, data, view, edit, send, followUp = false }: {
  plan: Plan; data: Dashboard; view: ViewProps; edit: (e: Editor) => void; send: Send; followUp?: boolean
}) {
  const target = refOf(plan)
  const runs = data.runs.filter(r => r.planId === plan.id)
  const active = runs.find(activeRun)
  const ended = ['cancelled', 'completed', 'expired'].includes(plan.status)
  const skill = data.skills.find(s => s.id === plan.skillId)
  const memory = data.memories.find(m => m.id === plan.memoryId)
  const control = (op: 'pause' | 'resume' | 'run' | 'stop' | 'cancel' | 'delete') => send({ action: 'control', target, op }, {
    pause: t('后续执行已暂停', 'Future runs paused'), resume: t('任务已恢复', 'Task resumed'), run: t('已提交执行', 'Run requested'),
    stop: t('已停止本次执行', 'Run stopped'), cancel: t('任务已取消', 'Task cancelled'), delete: t('任务已删除', 'Task deleted'),
  }[op])
  const visible: Execution[] = []
  const earlier: Execution[] = []
  for (const run of runs) {
    if (run === runs[0] || (followUp && deliveryIssue(plan, run, Date.now()))) visible.push(run)
    else earlier.push(run)
  }
  const count = earlier.length.toLocaleString(getLocale())
  return <article className="personal-item">
    <p className="personal-label">{plan.mode === 'goal' ? t('分步目标', 'Step-by-step goal') : modeNames()[plan.mode]} · {statusName(plan.status)}
      {active && ' · ' + statusName(active.status)}</p>
    <h3>{plan.text}</h3>
    <p>{frequencyNames()[plan.repeat]} · {plan.zone} · {t('送达', 'Delivery')} · {destination(plan.source.messageId)}</p>
    {plan.next !== null && <p>{plan.mode === 'goal' ? t('下次跟进', 'Next follow-up') : t('下次执行', 'Next run')} · {stamp(plan.next, plan.zone)}</p>}
    {plan.mode === 'goal' && <GoalSteps goal={plan} ended={ended} send={send} />}
    {plan.condition && <p>{t('首次满足时通知', 'Notify on first match')} · {plan.condition}</p>}
    {plan.end && <p>{t('截止', 'Deadline')} · {wallTime(plan.end)}</p>}
    {plan.skillId && <p>{t('使用技能', 'Skill')} · {skill?.name ?? t('已删除', 'Deleted')}{skill && !skill.enabled && t('（已停用）', ' (disabled)')}</p>}
    {plan.memoryId && <p>{t('依赖记忆', 'Memory')} · {memory?.text ?? t('已删除', 'Deleted')}</p>}
    {plan.reason && <p className="personal-warning">{feedback(plan.reason)}</p>}
    <SourceLink item={plan} view={view} />
    <div className="personal-row">
      {!ended && <>
        {active ? <Confirm label={t('停止本次', 'Stop run')} title={t('停止本次执行「' + plan.text + '」', 'Stop the current run of “' + plan.text + '”')}
          description={t('停止当前执行。后续计划可单独暂停或取消。', 'Stops this run. You can pause or cancel future runs separately.')} submit={() => control('stop')} /> :
          <Button data-agent-confirm={t('立即执行任务', 'Start a run now')} onClick={() => control('run')}>{t('立即执行', 'Run now')}</Button>}
        {plan.status === 'active' ? <Button onClick={() => control('pause')}>{t('暂停', 'Pause')}</Button> :
          <Button data-agent-confirm={t('恢复任务', 'Resume task')} onClick={() => control('resume')}>{t('恢复', 'Resume')}</Button>}
      </>}
      {plan.mode === 'goal' ? !ended && <Button onClick={() => edit({ type: 'goal', item: plan })}>{t('修改剩余计划', 'Edit remaining steps')}</Button> :
        plan.status !== 'cancelled' && <Button onClick={() => edit({ type: 'plan', item: plan })}>{t('修改计划', 'Edit schedule')}</Button>}
      {ended ? <Confirm label={t('删除', 'Delete')} title={t('删除任务「' + plan.text + '」', 'Delete task “' + plan.text + '”')}
        description={t('删除计划和执行记录，已发送的消息保留。', 'Deletes the schedule and run history. Delivered messages stay in chat.')} submit={() => control('delete')} /> :
        <Confirm label={t('取消任务', 'Cancel task')} title={t('取消任务「' + plan.text + '」', 'Cancel task “' + plan.text + '”')}
          description={t('停止本次执行与后续提醒，已送达的结果保留。', 'Stops the current run and future reminders. You keep delivered results.')} submit={() => control('cancel')} />}
    </div>
    {active && !ended && <p>{t('暂停只影响后续执行。', 'Pausing only affects future runs.')}</p>}
    {visible.map(run => <RunLog key={run.id} {...{ run, plan, send, view }} />)}
    {earlier.length > 0 && <details><summary>{t('更早的执行记录（' + count + '）', 'Earlier runs (' + count + ')')}</summary>
      {earlier.map(run => <RunLog key={run.id} {...{ run, plan, send, view }} />)}
    </details>}
  </article>
}

type DashboardProps = { data: Dashboard; view: ViewProps; send: Send }

export function MemoryList({ data, view, send, edit }: DashboardProps & { edit: (item: Editor) => void }) {
  return <>
    {!data.memories.length && <p>{t('保存的偏好仅用于你的私人对话。', 'Saved preferences apply only to your private chats.')}</p>}
    {data.memories.map(item => <article key={item.id} className="personal-item">
      <h3>{item.text}</h3>
      <SourceLink {...{ item, view }} />
      <div className="personal-row">
        <Button onClick={() => edit({ type: 'memory', item })}><PencilLine size={16} />{t('更正', 'Correct')}</Button>
        <Confirm title={t('忘记「' + item.text + '」', 'Forget “' + item.text + '”')} label={t('忘记', 'Forget')}
          description={t('助手将停止调用这条记忆，原对话保留。依赖它的任务会暂停，等你补充条件。', 'Your assistant will stop using this memory. The original chat stays. Tasks that rely on it will pause until you update their requirements.')}
          submit={() => send({ action: 'forget', target: refOf(item) }, t('已忘记这条记忆', 'Memory forgotten'))} />
      </div>
    </article>)}
  </>
}

export function PersonalDetails({ data, view, send, children }: DashboardProps & {
  children?: (open: (item: Selection) => void, edit: (item: Editor) => void) => ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  const [selection, select] = useState<Selection>()
  const [editor, edit] = useState<Editor>()
  const [, tick] = useState(0)
  const now = Date.now()
  const groups = followUps(data, now)
  useEffect(() => {
    const timer = setTimeout(() => tick(n => n + 1), Math.max(0, groups.nextChange - Date.now()))
    return () => clearTimeout(timer)
  }, [groups.nextChange])
  const card = selection?.type === 'card' && data.cards.find(item => item.id === selection.id)
  const plan = selection?.type === 'plan' && data.plans.find(item => item.id === selection.id)
  const save: Send = async (command, success, options) => {
    const result = await send(command, success, options)
    if (selection && result && (command.action === 'calendar' || command.action === 'goal')) {
      select({ ...selection, type: 'card', id: result.id })
    }
    return result
  }
  return <div className="follow-up-list" ref={list} tabIndex={-1}>
    {children ? children(select, edit) : <FollowUpList {...{ groups, now, view }} zone={data.notifications.zone} open={select} />}
    {selection && <Dialog defaultOpen onOpenChangeComplete={open => { if (!open) select(undefined) }}>
      <DialogBackdrop />
      <DialogContent className="personal-ui vb-modal vb-wide" initialFocus="content"
        finalFocus={() => selection.trigger.isConnected ? selection.trigger : list.current}>
        <div className="vb-modal-title">
          <DialogTitle>{selection.type === 'card' ? t('操作详情', 'Request details') : t('任务详情', 'Task details')}</DialogTitle>
          <DialogClose className="vb-icon" aria-label={t('关闭', 'Close')}><X size={18} /></DialogClose>
        </div>
        <div className="vb-modal-body">
          {card && (needsDecision(card, now) || (card.kind === 'calendar' && card.state === 'done')) ? <>
            <SourceLink item={card} view={view} />
            <Approval key={card.id} {...{ card, data, view, send, edit }} />
          </> : plan ? <PlanRow key={plan.id} {...{ plan, data, view, send, edit }} followUp /> :
            <p role="status">{card && !openCard(card) ? statusName(card.state) : t('这项操作已结束或过期。', 'This request has closed or expired.')}</p>}
        </div>
        {editor && <EditorForm edit={editor} data={data} send={save} saved={() => {}} close={() => edit(undefined)} />}
      </DialogContent>
    </Dialog>}
    {!selection && editor && <EditorForm edit={editor} data={data} send={send} saved={() => {}} close={() => edit(undefined)} />}
  </div>
}

type Section = 'me' | 'tasks' | 'followups'
type SectionProps = { section: Section; children?: ReactNode; onSectionChange?: (section: 'tasks' | 'followups') => void }

function Workspace({ view, section, children, onSectionChange }: { view: ViewProps } & SectionProps) {
  const [following, setFollowing] = useState(section === 'followups')
  const { result: data, error, retry, send } = usePersonal<Dashboard>(view, '/api/personal', following)
  const [tab, setTab] = useState<string>(section === 'me' ? 'profile' : 'plan')
  const [editor, edit] = useState<Editor>()
  const tabs = { profile: t('偏好', 'Profile'), memory: t('记忆', 'Memory'), skill: t('技能', 'Skills'), plan: t('任务', 'Tasks'), calendar: t('日历', 'Calendar') }
  const names = editorNames()
  const pending = data?.cards.filter(card => openCard(card) && (tab === 'profile' || tab === card.kind || (tab === 'plan' && card.kind === 'goal'))) ?? []
  const history = data?.cards.filter(card => card.kind !== 'calendar' && !openCard(card)) ?? []
  const events = data?.cards.filter(card => card.kind === 'calendar' && !openCard(card)) ?? []
  return <div className="personal-ui personal-view">
    <div className="personal-inner">
      <header className="personal-heading personal-row personal-between">
        <div className="personal-heading-id">
          {!following && section === 'me' && <span className="personal-avatar" aria-hidden="true">{Array.from(view.user.name.trim()).at(-1)}</span>}
          <div>
            <h2>{following ? t('待跟进', 'Follow-ups') : section === 'me' ? view.user.name : t('我的任务', 'My tasks')}</h2>
            {!following && <p>{section === 'me' ? view.user.email : view.profile.assistant + ' · ' + deviceZone()}</p>}
          </div>
        </div>
        {tab === 'plan' && <Button className="follow-up-switch" onClick={() => {
          if (onSectionChange) onSectionChange(following ? 'tasks' : 'followups')
          else setFollowing(!following)
        }}>
          {following ? <CalendarDays size={18} /> : <Bell size={18} />}
          {following ? t('全部任务', 'All tasks') : t('待跟进', 'Follow-ups')}
        </Button>}
      </header>
      {error && <LoadError {...{ error, retry }} />}
      {!data && !error && <p role="status">{t('正在加载…', 'Loading…')}</p>}
      {data && <>
        {following ? <section aria-label={t('待跟进', 'Follow-ups')}>
          <PersonalDetails {...{ data, view, send }} />
        </section> : <div className="personal-quick">
          {quick.map(type => {
            const Icon = actions[type]
            return <Button key={type} onClick={() => edit({ type })}><Icon size={20} />{t('新建' + names[type], 'New ' + names[type])}</Button>
          })}
        </div>}
        <Tabs hidden={following} value={tab} onValueChange={value => value && setTab(value)}>
          <TabsList aria-label={t('个人助手设置', 'Assistant settings')}>
            {Object.entries(tabs).map(([value, name]) => <TabsTab key={value} value={value}>{name}</TabsTab>)}
          </TabsList>
          {!following && pending.length > 0 && <section className="personal-stack">
            <h3><Bell size={16} />{t('待处理', 'Needs your attention')}</h3>
            {pending.map(card => <Approval key={card.id} {...{ card, view, send, data, edit }} />)}
          </section>}
          <TabsPanel value="profile" keepMounted>
            {tab === 'profile' && children}
            <ProfileForm {...{ data, send }} />
          </TabsPanel>
          <TabsPanel value="memory">
            <MemoryList {...{ data, view, send, edit }} />
          </TabsPanel>
          <TabsPanel value="skill">
            {!data.skills.length && <p>{t('保存常用做法，交给助手在对话和多项任务中使用。', 'Save instructions to reuse across chats and tasks.')}</p>}
            {data.skills.map(item => {
              const plans = data.plans.filter(p => p.skillId === item.id)
              const target = refOf(item)
              const toggle = () => send({ action: 'toggleSkill', target }, item.enabled ? t('技能已停用', 'Skill disabled') : t('技能已启用', 'Skill enabled'))
              return <article key={item.id} className="personal-item">
                <h3>{item.name}</h3>
                <p>{t('整理与分析', 'Organize and analyze')} · {item.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}</p>
                <div className="personal-text">{item.instructions}</div>
                {plans.length > 0 && <p className="personal-warning">{t('修改、停用或删除后将暂停关联任务', 'Editing, disabling or deleting pauses linked tasks')} · {plans.map(p => p.text).join(t('、', ', '))}</p>}
                <div className="personal-row">
                  <Button onClick={() => edit({ type: 'skill', item })}>{t('修改技能', 'Edit skill')}</Button>
                  {item.enabled && plans.length > 0 ? <Confirm label={t('停用', 'Disable')} title={t('停用技能「' + item.name + '」', 'Disable skill “' + item.name + '”')}
                    description={t('关联任务会暂停，重新启用技能后可逐一恢复任务。', 'Linked tasks will pause. You can resume them individually after enabling the skill.')} submit={toggle} /> :
                    <Button data-agent-confirm={t('更改技能启用状态', 'Change skill status')} onClick={toggle}>{item.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}</Button>}
                  <Confirm label={t('删除', 'Delete')} title={t('删除技能「' + item.name + '」', 'Delete skill “' + item.name + '”')}
                    description={t('删除后需要为关联任务更换技能。', 'Linked tasks will need a replacement skill.')}
                    submit={() => send({ action: 'deleteSkill', target }, t('技能已删除', 'Skill deleted'))} />
                </div>
              </article>
            })}
          </TabsPanel>
          <TabsPanel value="plan">{!following && <>
            <Button className="personal-new-goal" onClick={() => edit({ type: 'goal' })}><ListChecks size={20} />{t('新建分步目标', 'New step-by-step goal')}</Button>
            {!data.plans.length && <p>{t('新建任务后，可以在这里查看下次执行时间和每次结果。', 'Create a task to see its next run and past results here.')}</p>}
            {data.plans.map(plan => <PlanRow key={plan.id} {...{ plan, view, data, send, edit }} />)}
          </>}</TabsPanel>
          <TabsPanel value="calendar">
            {!events.length && !pending.length && <p>{t('创建日程并确认后，可在手机写入日历。', 'Create and approve an event, then add it to your phone’s calendar.')}</p>}
            {events.map(card => <Approval key={card.id} {...{ card, view, send }} />)}
          </TabsPanel>
        </Tabs>
        {!following && history.length > 0 && <details>
          <summary><Clock3 size={16} /> {t('确认记录', 'Approval history')}</summary>
          {history.map(card => <p key={card.id}>{stamp(card.updated)} · {names[card.kind]} · {statusName(card.state)}</p>)}
        </details>}
        {editor && <EditorForm key={editor.type + ':' + editor.item?.id} edit={editor} data={data} send={send}
          saved={() => setTab(editor.type === 'goal' ? 'plan' : editor.type)} close={() => edit(undefined)} />}
      </>}
    </div>
  </div>
}

export default function PersonalView(props: ViewProps & SectionProps) {
  return <Workspace key={props.user.id + ':' + props.section} view={props} section={props.section}
    onSectionChange={props.onSectionChange}>{props.children}</Workspace>
}
