import { useEffect, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Button } from '@ui-sdk/react/button'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { ArrowUpRight, Bell, BookOpen, CalendarPlus, Check, Clock3, ListChecks, ListPlus, PencilLine, Plus, Smartphone } from 'lucide-react'
import { jsonPost, type ViewProps } from '../contracts/index.ts'
import { Confirm, deviceZone, EditorForm, editorNames, ProfileForm, refOf, stamp, type Action, type Editor, type Send } from './forms.tsx'
import { GoalPreview, GoalSteps } from './goals.tsx'
import { activeRun, frequencies, modes, openCard, receiptTimeout, type Card, type Dashboard, type Entry, type Execution, type PendingCard, type Plan, type Ref } from './types.ts'
import './personal.css'

const stateNames = {
  pending: '待确认', waiting: '等待设备', writing: '等待设备回执', unknown: '结果待核对',
  done: '已完成', rejected: '已拒绝', expired: '已过期', cancelled: '已取消',
  active: '进行中', paused: '已暂停', completed: '已完成', failed: '失败', running: '执行中',
  queued: '排队中', succeeded: '已完成', delivered: '已送达', muted: '仅应用内',
}
const tabs = { profile: '偏好', memory: '记忆', skill: '技能', plan: '任务', calendar: '日历' }
const actions = { memory: BookOpen, plan: ListPlus, calendar: CalendarPlus, skill: Plus }
const quick = Object.keys(actions) as (keyof typeof actions)[]
const uniqueId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')

function usePersonal<T>(props: ViewProps, path: string) {
  const [result, setResult] = useState<T>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const { api, revision } = props
  const retry = () => setReload(n => n + 1)
  const last = useRef<{ payload: string; requestId: string } | null>(null)
  useEffect(() => {
    let live = true
    api<T>(path).then(data => {
      if (!live) return
      setResult(data)
      setError('')
    }).catch(err => { if (live) setError(err.message || '暂时无法加载，请重试') })
    return () => { live = false }
  }, [path, api, revision, reload])

  const send: Send = async (cmd: Action, success, explicitId) => {
    const payload = JSON.stringify(cmd)
    const requestId = explicitId ?? (last.current?.payload === payload ? last.current.requestId : uniqueId())
    last.current = { payload, requestId }
    try {
      const ref = await api<Ref>('/api/personal', jsonPost({ ...cmd, requestId }))
      last.current = null
      if (success) props.toast(success)
      props.refresh()
      return ref
    } catch (err) {
      props.toast(err instanceof Error ? err.message : '操作未完成，请重试')
    } finally {
      retry()
    }
  }
  return { result, send, retry, error }
}

function SourceLink({ item, view }: { item: Entry; view: ViewProps }) {
  const { source } = item
  const from = { chat: '私人对话', settings: '我的设置', automatic: '私人对话自动提取' }[source.via]
  return <div className="personal-source">
    <span>来源 · {from} · {stamp(source.at)}</span>
    {source.messageId && <Button title={source.messageId} onClick={() => view.openRoom(source.roomId)}>
      查看对话<ArrowUpRight size={15} />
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
  const native = Capacitor.getPlatform() === 'android'
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => setCheck(true), Math.max(0, card.updated + receiptTimeout - Date.now()))
    return () => clearTimeout(timer)
  }, [pending, card.updated])
  if (card.kind !== 'calendar') return null
  const { event } = card
  async function receipt(device: string, target: Ref, value?: string) {
    const outcome = await send({ action: 'receipt', device, target, receipt: value },
      value ? '已写入手机日历' : '请核对手机日历', (value ? 'receipt:' : 'unknown:') + device)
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
        const appointment = { ...event, expires: card.expires }
        value = (await view.writeCalendar(appointment)).trim() || undefined
        if (value) {
          cached.current = value
          localStorage.setItem(key, value)
        }
      } catch (error) {
        view.toast(error instanceof Error ? error.message : '设备未返回结果')
      }
      await receipt(device, claim, value)
    }
    setBusy(false)
  }
  if (card.state === 'waiting') return <div className="personal-row">
    {native ? <Button className="personal-primary" data-agent-confirm="写入 Vivian 本机日历" disabled={busy} onClick={write}>
      <Smartphone size={17} />写入本机日历
    </Button> : <p>请在 Android 手机上打开此卡片，写入本机日历。</p>}
    <Button onClick={() => send({ action: 'cancelCard', target }, '已取消日历操作')}>取消写入</Button>
  </div>
  if (!pending && card.state !== 'unknown') return null
  const local = cached.current ?? localStorage.getItem(key)
  if (local && card.device) {
    const claim = { id: card.id, version: card.claimVersion ?? target.version }
    return <Button onClick={() => receipt(card.device!, claim, local)}>重新提交设备回执</Button>
  }
  if (busy || (pending && !check)) return <p>请等待设备回执。若连接中断，一分钟后可核对结果。</p>
  return <>
    <p>请先在手机日历中核对，避免重复写入。</p>
    <div className="personal-row">
      <Button data-agent-confirm="核对完成" onClick={() => send({ action: 'verify', target, written: true })}>已找到日程</Button>
      <Button data-agent-confirm="核对后取消" onClick={() => send({ action: 'verify', target, written: false })}>未写入，取消操作</Button>
    </div>
  </>
}

function Approval({ card, view, send, edit, data }: {
  card: PendingCard; view: ViewProps; send: Send; edit?: (edit: Editor) => void; data?: Dashboard
}) {
  const target = refOf(card)
  const previous = card.kind === 'memory' && data?.memories.find(m => m.id === card.previous?.id)
  const decision = card.kind === 'goal' ? (card.previous ? '确认修改' : '接受目标') : undefined
  return <article className="personal-card">
    <div className="personal-row personal-between">
      <h3>{editorNames[card.kind]} · {stateNames[card.state]}</h3>
      {edit && card.kind === 'calendar' && ['pending', 'waiting'].includes(card.state) &&
        <Button onClick={() => edit({ type: 'calendar', item: card })}>修改日程</Button>}
    </div>
    {card.kind === 'calendar' && <>
      <strong>{card.event.title}</strong>
      <p>Vivian 本机日历 · {deviceZone()}<br />{stamp(card.event.start)} 至 {stamp(card.event.end)}</p>
      {card.event.location && <p>地点 · {card.event.location}</p>}
      {card.receipt && <p>回执 · {card.receipt}</p>}
      <CalendarDevice {...{ card, view, send }} />
    </>}
    {card.kind === 'memory' && card.text && <>
      <strong>{card.text}</strong>
      {previous || card.replaces ? <p>确认后替换「{previous ? previous.text : card.replaces}」</p> :
        <p>{card.previous ? '确认后替换原记忆' : '允许助手在今后的私人对话中使用这条记忆吗？'}</p>}
    </>}
    {card.kind === 'skill' && <><strong>{card.skill.name}</strong><p>{card.skill.instructions}</p></>}
    {card.kind === 'goal' && <GoalPreview card={card} />}
    {card.kind === 'plan' && <>
      <strong>{card.plan.text}</strong>
      <p>{modes[card.plan.mode]} · {frequencies[card.plan.repeat]} · {card.plan.start.replace('T', ' ')} · {card.plan.zone}</p>
      {card.plan.condition && <p>{card.plan.condition}</p>}
      {card.plan.end && <p>截止至 {card.plan.end.replace('T', ' ')}</p>}
      <p>结果送到原私人对话</p>
    </>}
    {card.state === 'pending' && <>
      <p>请于 {stamp(card.expires)} 前决定</p>
      <div className="personal-row">
        <Button className="personal-primary" data-agent-confirm={decision ?? '同意' + editorNames[card.kind]}
          onClick={() => send({ action: 'approve', target }, card.kind === 'calendar' ? '已确认，等待手机写入' : '已确认')}>
          <Check size={16} />{decision ?? (card.kind === 'calendar' ? '确认日程' : '确认保存')}
        </Button>
        <Button onClick={() => send({ action: 'reject', target }, '已拒绝')}>拒绝</Button>
      </div>
    </>}
  </article>
}

function RoomCards({ view, roomId }: { view: ViewProps; roomId: string }) {
  const { result, send, error, retry } = usePersonal<PendingCard[]>(view, '/api/personal/pending?roomId=' + encodeURIComponent(roomId))
  if (error) return <div className="personal-ui"><Button onClick={retry}>重试加载确认卡</Button></div>
  if (!result?.length) return null
  return <div className="personal-ui personal-pending">
    {result.map(card => <Approval key={card.id} {...{ card, send, view }} />)}
  </div>
}

export function PendingCards(props: ViewProps & { roomId: string }) {
  return <RoomCards key={props.user.id + ':' + props.roomId} view={props} roomId={props.roomId} />
}

function RunLog({ run, plan, send, view }: { run: Execution; plan: Plan; send: Send; view: ViewProps }) {
  return <div className="personal-log">
    <p>{stamp(run.scheduled, plan.zone)} · {run.manual ? '手动' : '按计划'} · {stateNames[run.status]}
      {run.matched !== undefined && (run.matched ? ' · 条件已满足' : ' · 条件未满足')}
      {run.delivery && ' · ' + (run.delivery === 'pending' ? '等待投递' : stateNames[run.delivery])}</p>
    {run.result && <div>{run.result}</div>}
    {run.error && <p>{run.error}</p>}
    {run.delivery === 'failed' && <Button onClick={() => send({ action: 'retryDelivery', id: run.id })}>重试投递</Button>}
    {run.messageId && <Button onClick={() => view.openRoom(plan.source.roomId)}>打开结果对话<ArrowUpRight size={15} /></Button>}
  </div>
}

function PlanRow({ plan, data, view, edit, send }: {
  plan: Plan; data: Dashboard; view: ViewProps; edit: (e: Editor) => void; send: Send
}) {
  const target = refOf(plan)
  const runs = data.runs.filter(r => r.planId === plan.id)
  const active = runs.find(activeRun)
  const ended = ['cancelled', 'completed', 'expired'].includes(plan.status)
  const skill = data.skills.find(s => s.id === plan.skillId)
  const memory = data.memories.find(m => m.id === plan.memoryId)
  const control = (op: 'pause' | 'resume' | 'run' | 'stop' | 'cancel' | 'delete') => send({ action: 'control', target, op })
  return <article className="personal-item">
    <p className="personal-label">{plan.mode === 'goal' ? editorNames.goal : modes[plan.mode]} · {active ? stateNames[active.status] : stateNames[plan.status]}</p>
    <h3>{plan.text}</h3>
    <p>{frequencies[plan.repeat]} · {plan.zone} · {plan.source.messageId ? '原私人话题' : '助手主对话'}</p>
    {plan.next !== null && <p>{plan.mode === 'goal' ? '下次跟进' : '下次执行'} · {stamp(plan.next, plan.zone)}{plan.status === 'paused' ? '（已暂停）' : ''}</p>}
    {plan.mode === 'goal' && <GoalSteps goal={plan} ended={ended} send={send} />}
    {plan.condition && <p>首次满足时通知 · {plan.condition}</p>}
    {plan.end && <p>截止 · {plan.end.replace('T', ' ')}</p>}
    {plan.skillId && <p>使用技能 · {skill?.name ?? '已删除'}</p>}
    {plan.memoryId && <p>依赖记忆 · {memory?.text ?? '已删除'}</p>}
    {plan.reason && <p className="personal-label">{plan.reason}</p>}
    <SourceLink item={plan} view={view} />
    <div className="personal-row">
      {!ended && <>
        {active ? <Button onClick={() => control('stop')}>停止本次</Button> :
          <Button data-agent-confirm="立即执行任务" onClick={() => control('run')}>立即执行</Button>}
        {plan.status === 'active' ? <Button onClick={() => control('pause')}>暂停</Button> :
          <Button onClick={() => control('resume')}>恢复</Button>}
      </>}
      {plan.mode === 'goal' ? !ended && <Button onClick={() => edit({ type: 'goal', item: plan })}>修改剩余计划</Button> :
        plan.status !== 'cancelled' && <Button onClick={() => edit({ type: 'plan', item: plan })}>修改计划</Button>}
      {ended ? <Confirm label="删除" title={'删除任务「' + plan.text + '」'} description="删除计划和执行记录，已发送的消息保留。" submit={() => control('delete')} /> :
        <Confirm label="取消任务" title={'取消任务「' + plan.text + '」'} description="停止本次执行与后续提醒，已送达的结果保留。" submit={() => control('cancel')} />}
    </div>
    {runs[0] && <RunLog run={runs[0]} {...{ plan, send, view }} />}
    {runs.length > 1 && <details><summary>更早的执行记录（{runs.length - 1}）</summary>
      {runs.slice(1).map(run => <RunLog key={run.id} {...{ run, plan, send, view }} />)}
    </details>}
  </article>
}

function Workspace({ view, section }: { view: ViewProps; section: 'me' | 'tasks' }) {
  const { result: data, error, retry, send } = usePersonal<Dashboard>(view, '/api/personal')
  const [tab, setTab] = useState<string>(section === 'tasks' ? 'plan' : 'profile')
  const [editor, edit] = useState<Editor>()
  const launch = (e: Editor) => { edit(e); setTab(e.type === 'goal' ? 'plan' : e.type) }
  const pending = data?.cards.filter(openCard) ?? []
  return <div className="personal-ui personal-view">
    <div className="personal-inner">
      <header className="personal-heading">
        <h2>{section === 'me' ? '我的助手' : '我的任务'}</h2>
        <p>{section === 'me' ? view.user.name + ' · ' + view.user.email : view.profile.assistant + ' · ' + deviceZone()}</p>
      </header>
      {error && <div className="personal-row"><p>{error}</p><Button onClick={retry}>重新加载</Button></div>}
      {!data && !error && <p>正在加载…</p>}
      {data && <>
        <div className="personal-quick">
          {quick.map(type => {
            const Icon = actions[type]
            return <Button key={type} onClick={() => launch({ type })}><Icon size={19} />新建{editorNames[type]}</Button>
          })}
        </div>
        {editor && <EditorForm key={editor.type + ':' + editor.item?.id} edit={editor} data={data} send={send} close={() => edit(undefined)} />}
        {pending.length > 0 && <div className="personal-stack">
          <h3><Bell size={18} />待处理</h3>
          {pending.map(card => <Approval key={card.id} {...{ card, view, send, data }} edit={launch} />)}
        </div>}
        <Tabs value={tab} onValueChange={value => value && setTab(value)}>
          <TabsList aria-label="个人助手设置">
            {Object.entries(tabs).map(([value, name]) => <TabsTab key={value} value={value}>{name}</TabsTab>)}
          </TabsList>
          <TabsPanel value="profile" keepMounted><ProfileForm {...{ data, send }} /></TabsPanel>
          <TabsPanel value="memory">
            {!data.memories.length && <p>你保存的偏好会在私人对话中使用。</p>}
            {data.memories.map(item => <article key={item.id} className="personal-item">
              <h3>{item.text}</h3>
              <SourceLink {...{ item, view }} />
              <div className="personal-row">
                <Button onClick={() => launch({ type: 'memory', item })}><PencilLine size={16} />更正</Button>
                <Confirm title={'忘记「' + item.text + '」'} label="忘记" description="助手将停止调用这条记忆，原对话保留。依赖它的任务会暂停，等你补充条件。"
                  submit={() => send({ action: 'forget', target: refOf(item) }, '已忘记这条记忆')} />
              </div>
            </article>)}
          </TabsPanel>
          <TabsPanel value="skill">
            {!data.skills.length && <p>保存常用做法，交给助手在对话和多项任务中使用。</p>}
            {data.skills.map(item => {
              const plans = data.plans.filter(p => p.skillId === item.id)
              const target = refOf(item)
              return <article key={item.id} className="personal-item">
                <h3>{item.name}</h3>
                <p>整理与分析 · {item.enabled ? '已启用' : '已停用'}</p>
                <div>{item.instructions}</div>
                {plans.length > 0 && <p>修改、停用或删除后将暂停关联任务 · {plans.map(p => p.text).join('、')}</p>}
                <div className="personal-row">
                  <Button onClick={() => launch({ type: 'skill', item })}>修改技能</Button>
                  <Button onClick={() => send({ action: 'toggleSkill', target })}>{item.enabled ? '停用' : '启用'}</Button>
                  <Confirm label="删除" title={'删除技能「' + item.name + '」'} description="删除后需要为关联任务更换技能。"
                    submit={() => send({ action: 'deleteSkill', target })} />
                </div>
              </article>
            })}
          </TabsPanel>
          <TabsPanel value="plan">
            <Button className="personal-new-goal" onClick={() => launch({ type: 'goal' })}><ListChecks size={18} />新建分步目标</Button>
            {!data.plans.length && <p>新建任务后，可以在这里查看下次执行时间和每次结果。</p>}
            {data.plans.map(plan => <PlanRow key={plan.id} {...{ plan, view, data, send }} edit={launch} />)}
          </TabsPanel>
          <TabsPanel value="calendar">
            {!data.cards.some(c => c.kind === 'calendar') && <p>创建日程并确认后，可在 Android 手机写入日历。</p>}
            <div className="personal-stack">
              {data.cards.filter(c => c.kind === 'calendar' && !openCard(c)).map(card => <Approval key={card.id} {...{ card, view, send }} />)}
            </div>
          </TabsPanel>
        </Tabs>
        {data.cards.some(c => c.kind !== 'calendar' && !openCard(c)) && <details>
          <summary><Clock3 size={15} /> 确认记录</summary>
          {data.cards.filter(c => c.kind !== 'calendar' && !openCard(c)).map(card =>
            <p key={card.id}>{stamp(card.updated)} · {editorNames[card.kind]} · {stateNames[card.state]}</p>)}
        </details>}
      </>}
    </div>
  </div>
}

export default function PersonalView(props: ViewProps & { section: 'me' | 'tasks' }) {
  return <Workspace key={props.user.id + ':' + props.section} view={props} section={props.section} />
}
