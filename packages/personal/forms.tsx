import { useEffect, useRef, useState } from 'react'
import { AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from '@ui-sdk/react/alert-dialog'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Textarea } from '@ui-sdk/react/textarea'
import { ChevronDown, X } from 'lucide-react'
import type { Command } from './input.ts'
import { localAt } from './time.ts'
import { frequencies, modes, type Card, type Dashboard, type Goal, type Memory, type Plan, type PlanInput, type Ref, type Settings, type Skill } from './types.ts'

type WithoutId<T> = T extends unknown ? Omit<T, 'requestId'> : never
export type Action = WithoutId<Command>
export type Send = (cmd: Action, success?: string, requestId?: string) => Promise<Ref | undefined>
export type Editor = { type: 'memory'; item?: Memory } | { type: 'skill'; item?: Skill }
  | { type: 'plan'; item?: Exclude<Plan, Goal> } | { type: 'goal'; item?: Goal } | { type: 'calendar'; item?: Card }
export const refOf = ({ id, version }: Ref) => ({ id, version })
export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
export const stamp = (at: number | string, zone?: string) => new Date(at).toLocaleString('zh-CN', {
  timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function Confirm({ label, description, submit, title }: {
  label: string; title: string; description: string; submit: () => Promise<unknown>
}) {
  return <AlertDialog>
    <AlertDialogTrigger className="personal-danger" aria-label={title}>{label}</AlertDialogTrigger>
    <AlertDialogBackdrop className="personal-shade" />
    <AlertDialogContent className="personal-ui personal-dialog">
      <AlertDialogTitle>{title}？</AlertDialogTitle>
      <AlertDialogDescription>{description}</AlertDialogDescription>
      <div className="personal-row">
        <AlertDialogClose>返回</AlertDialogClose>
        <AlertDialogClose className="personal-primary" value="confirm" data-agent-confirm={description} action={submit}>
          确认{label}
        </AlertDialogClose>
      </div>
    </AlertDialogContent>
  </AlertDialog>
}

export function Line({ label, name, value, type = 'text', placeholder, optional, length, change }: {
  label: string; name: string; value?: string; type?: 'text' | 'datetime-local' | 'time' | 'area';
  placeholder?: string; optional?: boolean; length?: number; change?: (v: string) => void
}) {
  const props = {
    name, required: !optional, placeholder, maxLength: length,
    ...(change ? { value: value ?? '', onValueChange: change } : { defaultValue: value ?? '' }),
  }
  return <Field>
    <FieldLabel>{label}</FieldLabel>
    {type === 'area' ? <Textarea rows={3} {...props} /> : <Input type={type} {...props} />}
  </Field>
}

function Choice({ label, options, value, change }: {
  label: string; options: Record<string, string>; value: string; change: (next: string) => void
}) {
  const items = Object.entries(options).map(([value, label]) => ({ value, label }))
  return <Field>
    <FieldLabel>{label}</FieldLabel>
    <Select items={items} value={value} onValueChange={next => next && change(next)}>
      <SelectTrigger><SelectValue /><ChevronDown size={16} /></SelectTrigger>
      <SelectContent className="personal-options">
        {items.map(it => <SelectItem key={it.value} value={it.value}>{it.label}</SelectItem>)}
      </SelectContent>
    </Select>
  </Field>
}

function Toggle({ label, value, change }: { label: string; value: boolean; change: (v: boolean) => void }) {
  return <Field className="personal-toggle">
    <FieldLabel>{label}</FieldLabel>
    <Switch checked={value} onCheckedChange={change}><SwitchThumb /></Switch>
  </Field>
}

export function ProfileForm({ data, send }: { data: Settings; send: Send }) {
  const [draft, setDraft] = useState<Settings>()
  const [saving, setSaving] = useState(false)
  const { profile, notifications, version } = draft ?? data
  const field = (key: keyof typeof profile) => (value: string | boolean) =>
    setDraft({ profile: { ...profile, [key]: value }, notifications, version })
  const pref = (key: keyof typeof notifications) => (value: string | boolean) =>
    setDraft({ profile, notifications: { ...notifications, [key]: value }, version })
  return <form className="personal-form" onSubmit={async e => {
    e.preventDefault()
    if (saving || !draft) return
    setSaving(true)
    if (await send({ action: 'settings', ...draft }, '偏好已保存')) setDraft(undefined)
    setSaving(false)
  }}>
    <div className="personal-pair">
      <Line label="助手名称" name="assistant" value={profile.assistant} length={60} change={field('assistant')} />
      <Line label="怎么称呼我" name="nickname" value={profile.nickname} length={60} change={field('nickname')} />
    </div>
    <Line label="沟通风格" name="tone" value={profile.tone} length={200} change={field('tone')} />
    <Line label="给助手的叮嘱" name="instructions" type="area" optional length={3000} value={profile.instructions}
      placeholder="例如，推荐活动时先列出时间和地点" change={field('instructions')} />
    <Toggle label="自动记住长期偏好" value={profile.autoMemory} change={field('autoMemory')} />
    <p>只从你的私人对话中提取。涉及健康、家庭和资产时，先征得你的同意。</p>
    <h3>通知</h3>
    <Toggle label="主动发送任务结果" value={notifications.proactive} change={pref('proactive')} />
    <p>关闭后可在任务记录中查看结果。指定时刻的提醒照常送达。</p>
    <Toggle label="免打扰时段" value={notifications.quiet} change={pref('quiet')} />
    {notifications.quiet && <>
      <div className="personal-pair">
        <Line name="from" label="开始免打扰" type="time" value={notifications.from} change={pref('from')} />
        <Line name="until" label="恢复通知" type="time" value={notifications.until} change={pref('until')} />
      </div>
      <Line name="zone" label="通知时区" value={notifications.zone} change={pref('zone')} />
    </>}
    {draft && version !== data.version && <p>另一台设备已修改偏好，请重新载入后再编辑。</p>}
    <div className="personal-row">
      <Button className="personal-primary" type="submit" disabled={!draft || saving || version !== data.version}>保存偏好</Button>
      {draft && <Button onClick={() => setDraft(undefined)}>重新载入</Button>}
    </div>
  </form>
}

function Fields({ edit, data, mode, setMode, repeat, setRepeat, skill, setSkill, memory, setMemory }: {
  edit: Editor; data: Dashboard; mode: PlanInput['mode']; setMode: (mode: PlanInput['mode']) => void
  repeat: PlanInput['repeat']; setRepeat: (rep: PlanInput['repeat']) => void; skill: string; setSkill: (v: string) => void
  memory: string; setMemory: (v: string) => void
}) {
  if (edit.type === 'memory') return <>
    <Line label="想让助手记住什么" name="text" value={edit.item?.text} type="area" length={600} placeholder="例如，我喜欢人少的展览" />
    <p>仅用于你的私人对话。请勿填写密码或验证码。</p>
  </>
  if (edit.type === 'skill') return <>
    <Line label="技能名称" name="name" value={edit.item?.name} length={60} placeholder="展览筛选" />
    <Line label="做法与要求" name="instructions" value={edit.item?.instructions} type="area" length={3000}
      placeholder="按交通时间和人流量筛选展览，列出前三项和来源" />
    <p>助手可按此做法整理、分析资料。修改后关联任务会暂停，等你重新确认。</p>
  </>
  const zone = deviceZone()
  const now = Date.now()
  if (edit.type === 'calendar') {
    const event = edit.item?.kind === 'calendar' && edit.item.event
    return <>
      <Line label="日程标题" name="title" value={event ? event.title : ''} length={200} />
      <div className="personal-pair">
        <Line label="开始时间" name="start" type="datetime-local" value={localAt(event ? Date.parse(event.start) : now + 3600000, zone)} />
        <Line label="结束时间" name="end" type="datetime-local" value={localAt(event ? Date.parse(event.end) : now + 7200000, zone)} />
      </div>
      <Line label="地点（选填）" name="location" value={event ? event.location : ''} optional length={300} />
      <p>时间按本机时区 {zone} 显示。请在确认后使用 Android 手机写入 Vivian 本机日历。</p>
    </>
  }
  const plan = edit.item
  const goal = edit.type === 'goal'
  const { once, ...recurring } = frequencies
  const completed = goal && edit.item?.steps.filter(step => step.completedAt !== undefined)
  return <>
    {goal && <>
      <Line name="text" label="目标名称" value={plan?.text} length={200} placeholder="安排京都旅行" />
      {completed && completed.length > 0 && <p>保留已完成的步骤 · {completed.map(step => step.text).join('、')}</p>}
      <Line name="steps" label={plan ? '剩余步骤（每行一步）' : '目标步骤（每行一步，至少两步）'} type="area"
        value={edit.item?.steps.filter(step => step.completedAt === undefined).map(step => step.text).join('\n')}
        placeholder={'确认日期和预算\n比较京都站附近的住宿\n排好每天的路线'} />
    </>}
    <div className="personal-pair">
      {!goal && <Choice label="任务类型" options={modes} value={mode} change={value => {
        setMode(value as PlanInput['mode'])
        if (value === 'watch' && repeat === 'once') setRepeat('daily')
      }} />}
      <Choice label={goal ? '跟进频率' : '执行频率'} options={goal || mode === 'watch' ? recurring : frequencies} value={repeat} change={v => setRepeat(v as PlanInput['repeat'])} />
    </div>
    {!goal && <Line name="text" label={mode === 'reminder' ? '提醒内容' : '要助手做什么'} value={plan?.text} type="area" length={2000}
      placeholder={mode === 'reminder' ? '给顾问回电话' : '查看本周的展览和余票，列出来源'} />}
    {mode === 'watch' && <Line name="condition" label="首次满足时通知我" value={plan?.condition} length={600} placeholder="至少还有三张余票" />}
    <div className="personal-pair">
      <Line name="start" label={goal ? '下次跟进' : '首次执行'} type="datetime-local"
        value={goal && plan?.next ? localAt(plan.next, plan.zone) : plan?.start ?? localAt(now + 3600000, zone)} />
      <Line name="end" label={mode === 'watch' ? '截止时间' : '截止时间（选填）'} type="datetime-local" value={plan?.end} optional={mode !== 'watch'} />
    </div>
    <Line name="zone" label="执行时区" value={plan?.zone ?? zone} />
    {(goal || mode !== 'reminder') && <>
      <Choice label="使用技能" options={{ none: '不指定', ...Object.fromEntries(data.skills.filter(s => s.enabled).map(s => [s.id, s.name])) }} value={skill} change={setSkill} />
      <Choice label="依赖记忆" options={{ none: '不指定', ...Object.fromEntries(data.memories.map(m => [m.id, m.text])) }} value={memory} change={setMemory} />
    </>}
    <p>结果送到{plan?.source.messageId ? '原私人话题' : '助手主对话'}。{plan && (goal ? '确认修改后将停止当前跟进。' : '保存后将停止当前执行。')}</p>
  </>
}

export const editorNames = { memory: '记忆', skill: '技能', plan: '任务', goal: '分步目标', calendar: '日历' }
export function EditorForm({ edit, data, send, close }: { edit: Editor; data: Dashboard; send: Send; close: () => void }) {
  const plan = edit.type === 'plan' || edit.type === 'goal' ? edit.item : undefined
  const preview = edit.type === 'goal' && edit.item
  const [mode, setMode] = useState<PlanInput['mode']>(edit.type === 'plan' && edit.item ? edit.item.mode : 'reminder')
  const [repeat, setRepeat] = useState<PlanInput['repeat']>(plan?.repeat ?? (edit.type === 'goal' ? 'daily' : 'once'))
  const [skill, setSkill] = useState(data.skills.find(s => s.enabled && s.id === plan?.skillId)?.id ?? 'none')
  const [memory, setMemory] = useState(data.memories.find(m => m.id === plan?.memoryId)?.id ?? 'none')
  const [saving, setSaving] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'nearest' })
  }, [edit])
  function build(f: FormData): Action {
    const get = (key: string) => String(f.get(key) ?? '').trim()
    const previous = edit.item && refOf(edit.item)
    const text = get('text')
    const linked = edit.type === 'goal' || mode !== 'reminder'
    const schedule = {
      text, start: get('start'), zone: get('zone'), end: get('end') || undefined,
      skillId: linked && skill !== 'none' ? skill : undefined,
      memoryId: linked && memory !== 'none' ? memory : undefined,
    }
    switch (edit.type) {
      case 'memory': return { action: 'memory', text, previous }
      case 'skill': return { action: 'skill', previous, skill: { name: get('name'), instructions: get('instructions') } }
      case 'calendar': return { action: 'calendar', previous, event: {
        title: get('title'), start: new Date(get('start')).toISOString(), end: new Date(get('end')).toISOString(), location: get('location') || undefined,
      } }
      case 'goal': return { action: 'goal', previous, goal: {
        ...schedule, repeat: repeat === 'once' ? 'daily' : repeat, steps: get('steps').split('\n').map(step => step.trim()).filter(Boolean),
      } }
      case 'plan': return { action: 'plan', previous, plan: {
        ...schedule, mode, repeat, condition: mode === 'watch' ? get('condition') : undefined,
      } }
    }
  }
  const label = (edit.item ? '修改' : '新建') + editorNames[edit.type]
  return <form className="personal-form personal-editor" onSubmit={async e => {
    e.preventDefault()
    if (saving) return
    const cmd = build(new FormData(e.currentTarget))
    setSaving(true)
    const outcome = await send(cmd, preview ? '请核对剩余计划并确认' : edit.type === 'calendar' ? '请核对日程并确认' : '已提交')
    setSaving(false)
    if (outcome) close()
  }}>
    <div className="personal-row personal-between">
      <h3 tabIndex={-1} ref={heading}>{label}</h3>
      <Button aria-label={'关闭' + label} onClick={close}><X size={18} /></Button>
    </div>
    <Fields {...{ edit, data, mode, setMode, repeat, setRepeat, skill, setSkill, memory, setMemory }} />
    <div className="personal-row">
      <Button className="personal-primary" type="submit" disabled={saving} data-agent-confirm={preview ? undefined : label}>
        {preview ? '预览修改' : edit.type === 'calendar' ? '生成日历确认卡' : '保存' + editorNames[edit.type]}
      </Button>
      <Button onClick={close}>取消</Button>
    </div>
  </form>
}
