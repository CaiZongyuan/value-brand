import { useId, useState, type FormEvent } from 'react'
import { AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from '@ui-sdk/react/alert-dialog'
import { Autocomplete, AutocompleteContent, AutocompleteEmpty, AutocompleteInput, AutocompleteItem, AutocompleteLabel, AutocompleteList } from '@ui-sdk/react/autocomplete'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import { Select, SelectContent, SelectEmpty, SelectInput, SelectItem, SelectItemIndicator, SelectList, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { clientProduct } from '../../products/client'
import { Button, Dialog, DialogBackdrop, DialogContent, DialogTitle, IconButton, Input, Textarea } from '../ui/controls'
import { getLocale, t } from '../ui/i18n'
import { Check, ChevronDown, X } from '../ui/icons'
import type { Command } from './input.ts'
import { destination, deviceZone, editorNames, feedback, frequencyNames, modeNames } from './labels.tsx'
import { localAt } from './time.ts'
import type { Card, Dashboard, Goal, Memory, Plan, PlanInput, Ref, Settings, Skill } from './types.ts'

type WithoutId<T> = T extends unknown ? Omit<T, 'requestId'> : never
export type Action = WithoutId<Command>
export type Send = (cmd: Action, success?: string, options?: { requestId?: string; onError?: (message: string) => void }) => Promise<Ref | undefined>
export type Editor = { type: 'memory'; item?: Memory } | { type: 'skill'; item?: Skill }
  | { type: 'plan'; item?: Exclude<Plan, Goal> } | { type: 'goal'; item?: Goal } | { type: 'calendar'; item?: Card }
export const refOf = ({ id, version }: Ref) => ({ id, version })

export function Confirm({ label, description, submit, title }: {
  label: string; title: string; description: string; submit: () => Promise<Ref | undefined>
}) {
  const [failed, setFailed] = useState(false)
  return <AlertDialog onOpenChange={() => setFailed(false)} pendingAnnouncement={t('正在处理…', 'Working…')}>
    <AlertDialogTrigger data-ui-button="ghost" className="personal-danger" aria-label={title}>{label}</AlertDialogTrigger>
    <AlertDialogBackdrop className="personal-shade" />
    <AlertDialogContent className="personal-ui personal-confirm">
      <AlertDialogTitle>{title}{t('？', '?')}</AlertDialogTitle>
      <AlertDialogDescription>{description}</AlertDialogDescription>
      {failed && <p role="alert">{t('操作未完成，请重试。', 'Couldn’t complete the request. Try again.')}</p>}
      <div className="personal-row personal-actions">
        <AlertDialogClose data-ui-button="outline">{t('返回', 'Go back')}</AlertDialogClose>
        <AlertDialogClose data-ui-button="danger" value="confirm" data-agent-confirm={description} action={async () => {
          setFailed(false)
          if (await submit()) return
          setFailed(true)
          throw new Error('Unconfirmed')
        }}>{t('确认' + label, label)}</AlertDialogClose>
      </div>
    </AlertDialogContent>
  </AlertDialog>
}

export function Line({ label, name, value, type = 'text', placeholder, optional, length, change }: {
  label: string; name: string; value?: string; type?: 'text' | 'datetime-local' | 'time' | 'area';
  placeholder?: string; optional?: boolean; length?: number; change?: (v: string) => void
}) {
  const props = {
    name, required: !optional, placeholder, maxLength: length, lang: getLocale(),
    ...(change ? { value: value ?? '', onValueChange: change } : { defaultValue: value ?? '' }),
  }
  return <Field>
    <FieldLabel>{label}</FieldLabel>
    {type === 'area' ? <Textarea rows={3} {...props} /> : <Input type={type} {...props} />}
  </Field>
}

function Zone({ label, value, change }: { label: string; value: string; change?: (v: string) => void }) {
  const [zones] = useState(() => [...new Set(['UTC', value, ...(Intl.supportedValuesOf?.('timeZone') ?? [])])])
  return <div className="personal-zone">
    <Autocomplete name="zone" required {...(change ? { value, onValueChange: change } : { defaultValue: value })}>
      <AutocompleteLabel>{label}</AutocompleteLabel>
      <AutocompleteInput maxLength={80} placeholder="Asia/Shanghai" />
      <AutocompleteContent className="personal-options">
        <AutocompleteEmpty>{t('没有匹配的时区，请检查名称。', 'No matching time zones. Check the name.')}</AutocompleteEmpty>
        <AutocompleteList>
          {zones.map(zone => <AutocompleteItem key={zone} value={zone}>{zone}</AutocompleteItem>)}
        </AutocompleteList>
      </AutocompleteContent>
    </Autocomplete>
  </div>
}

function Segments({ label, options, value, change }: {
  label: string; options: Record<string, string>; value: string; change: (next: string) => void
}) {
  return <Field>
    <FieldLabel>{label}</FieldLabel>
    <SegmentedControl value={value} onValueChange={next => next && change(next)}>
      {Object.entries(options).map(([key, name]) => <SegmentedControlItem key={key} value={key}>{name}</SegmentedControlItem>)}
    </SegmentedControl>
  </Field>
}

function LinkChoice({ label, items, value, change }: {
  label: string; items: { value: string; label: string }[]; value: string; change: (next: string) => void
}) {
  const options = [{ value: 'none', label: t('不指定', 'None') }, ...items]
  return <Field>
    <FieldLabel>{label}</FieldLabel>
    <Select items={options} value={value} onValueChange={next => next && change(next)}>
      <SelectTrigger><SelectValue /><ChevronDown size={16} /></SelectTrigger>
      <SelectContent className="personal-options">
        {items.length > 8 && <>
          <SelectInput aria-label={t('搜索' + label, 'Search ' + label.toLowerCase())} placeholder={t('搜索…', 'Search…')} />
          <SelectEmpty>{t('没有匹配项', 'No matches')}</SelectEmpty>
        </>}
        <SelectList>
          {options.map(item => <SelectItem key={item.value} value={item.value}>
            {item.label}<SelectItemIndicator><Check size={16} /></SelectItemIndicator>
          </SelectItem>)}
        </SelectList>
      </SelectContent>
    </Select>
  </Field>
}

function Setting({ label, value, change, hint }: { label: string; value: boolean; change: (v: boolean) => void; hint: string }) {
  const hintId = useId()
  return <div className="personal-setting">
    <label>
      <Checkbox aria-describedby={hintId} checked={value} onCheckedChange={checked => change(checked === true)}>
        <CheckboxIndicator><Check size={16} /></CheckboxIndicator>
      </Checkbox>
      {label}
    </label>
    <p id={hintId}>{hint}</p>
  </div>
}

export function ProfileForm({ data, send }: { data: Settings; send: Send }) {
  const [draft, setDraft] = useState<Settings>()
  const [saved, setSaved] = useState<{ previousVersion: number; value: Settings }>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const current = saved?.previousVersion === data.version ? saved.value : data
  const { profile, notifications, version } = draft ?? current
  const conflict = version !== current.version
  const field = (key: keyof typeof profile) => (value: string | boolean) => {
    setError('')
    setDraft({ profile: { ...profile, [key]: value }, notifications, version })
  }
  const pref = (key: keyof typeof notifications) => (value: string | boolean) => {
    setError('')
    setDraft({ profile, notifications: { ...notifications, [key]: value }, version })
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (saving || !draft || conflict) return
    setSaving(true)
    setError('')
    const result = await send({ action: 'settings', ...draft }, t('偏好已保存', 'Preferences saved'), { onError: setError })
    if (result) {
      setSaved({ previousVersion: draft.version, value: { ...draft, version: result.version } })
      setDraft(undefined)
    }
    setSaving(false)
  }
  return <form className="personal-form" onSubmit={submit} aria-busy={saving}>
    <fieldset className="personal-group" disabled={saving}>
      <legend>{t('称呼与交流', 'Names and conversation')}</legend>
      <div className="personal-pair">
        <Line label={t('助手名称', 'Assistant name')} name="assistant" value={profile.assistant} length={60} change={field('assistant')} />
        <Line label={t('怎么称呼我', 'What to call me')} name="nickname" value={profile.nickname} length={60} change={field('nickname')} />
      </div>
      <Line label={t('沟通风格', 'Communication style')} name="tone" value={profile.tone} length={200} change={field('tone')} />
      <Line label={t('给助手的叮嘱', 'Instructions for your assistant')} name="instructions" type="area" optional length={3000}
        value={profile.instructions} placeholder={t('例如，推荐活动时先列出时间和地点', 'For events, list the time and location first.')} change={field('instructions')} />
    </fieldset>
    <fieldset className="personal-group" disabled={saving}>
      <legend>{t('记忆与隐私', 'Memory and privacy')}</legend>
      <Setting label={t('自动记住长期偏好', 'Remember long-term preferences automatically')} value={profile.autoMemory} change={field('autoMemory')}
        hint={t('仅从私人对话中提取。健康、家庭和资产等敏感信息需经你确认。', 'Only from private chats. Your assistant asks before saving sensitive details about health, family or finances.')} />
    </fieldset>
    <fieldset className="personal-group" disabled={saving}>
      <legend>{t('通知', 'Notifications')}</legend>
      <Setting label={t('主动发送任务结果', 'Send task results automatically')} value={notifications.proactive} change={pref('proactive')}
        hint={t('关闭后可在任务记录中查看结果。指定时刻的提醒照常送达。', 'When off, results stay in the task history. Timed reminders still arrive as scheduled.')} />
      <Setting label={t('免打扰时段', 'Quiet hours')} value={notifications.quiet} change={pref('quiet')}
        hint={t('在此期间，普通通知会推迟到免打扰结束后发送。', 'Delay regular notifications until quiet hours end.')} />
      {notifications.quiet && <>
        <div className="personal-pair">
          <Line name="from" label={t('开始免打扰', 'Start quiet hours')} type="time" value={notifications.from} change={pref('from')} />
          <Line name="until" label={t('恢复通知', 'Resume notifications')} type="time" value={notifications.until} change={pref('until')} />
        </div>
        <Zone label={t('通知时区', 'Notification time zone')} value={notifications.zone} change={pref('zone')} />
      </>}
    </fieldset>
    <div className="personal-save" data-dirty={!!draft}>
      {conflict ? <p role="alert">{t('其他设备已更新偏好。重新载入会放弃本次修改。', 'Preferences changed on another device. Reloading discards your edits.')}</p>
        : error ? <p role="alert">{feedback(error)}</p>
        : draft && <p role="status">{saving ? t('正在保存…', 'Saving…') : t('有未保存的修改', 'Unsaved changes')}</p>}
      <div className="personal-row">
        <Button variant="primary" type="submit" data-agent-confirm={t('保存个人偏好与隐私设置', 'Save preferences and privacy settings')}
          disabled={!draft || saving || conflict}>{t('保存偏好', 'Save preferences')}</Button>
        {draft && <Button disabled={saving} onClick={() => { setDraft(undefined); setError('') }}>
          {conflict ? t('重新载入', 'Reload') : t('放弃修改', 'Discard edits')}
        </Button>}
      </div>
    </div>
  </form>
}

function SkillFields({ item }: { item?: Skill }) {
  const [name, setName] = useState(item?.name ?? '')
  const [instructions, setInstructions] = useState(item?.instructions ?? '')
  const templates = [
    {
      name: t('晨间简报', 'Morning brief'),
      instructions: t(
        '先核对本地时区的今日任务、等待确认的操作、群邀请和未读群聊。按时间列出需要我决定的事，标明截止时间，最多五条。',
        'Check today’s tasks in my time zone, pending approvals, group invitations and unread groups. List up to five decisions in chronological order with their deadlines.',
      ),
    },
    {
      name: t('来源核查', 'Source check'),
      instructions: t(
        '用公开关键词搜索，优先查原始发布方。逐条列出结论、发布日期、来源链接，区分搜索摘要和已读原文。明确指出无法核实的内容。',
        'Search with public keywords and prioritize original publishers. Give each finding a date and a source URL. Distinguish snippets from pages you opened and flag unverified details.',
      ),
    },
    {
      name: t('周末安排', 'Weekend plans'),
      instructions: t(
        '先了解同行人数、可用时间、预算和出行偏好，再核对近期活动与开放时间。给出两个备选方案、交通时间、费用和来源。预约前询问我。',
        'Ask about the group, time, budget and travel preferences. Check current events and opening hours. Suggest two alternatives with travel time, cost and sources. Ask before booking.',
      ),
    },
  ]
  return <>
    <Line label={t('技能名称', 'Skill name')} name="name" value={name} change={setName} length={60} placeholder={t('展览筛选', 'Exhibition shortlist')} />
    <Line label={t('做法与要求', 'Instructions and criteria')} name="instructions" value={instructions} change={setInstructions} type="area" length={3000}
      placeholder={t('按交通时间和人流量筛选展览，列出前三项和来源', 'Rank exhibitions by travel time and crowd size. List the top three with sources.')} />
    {!item && !name && !instructions && <div className="personal-row">
      <p>{t('从模板开始', 'Start from a template')}</p>
      {templates.map(template => <Button key={template.name} onClick={() => {
        setName(template.name)
        setInstructions(template.instructions)
      }}>{template.name}</Button>)}
    </div>}
    <p>{t('此技能可用于整理和分析资料。', 'This skill can organize and analyze information.')}</p>
    {item && <p>{t('修改后关联任务会暂停，等你确认后恢复。', 'Linked tasks will pause until you review and resume them.')}</p>}
  </>
}

function Fields({ edit, data, mode, setMode, repeat, setRepeat, skill, setSkill, memory, setMemory }: {
  edit: Editor; data: Dashboard; mode: PlanInput['mode']; setMode: (mode: PlanInput['mode']) => void
  repeat: PlanInput['repeat']; setRepeat: (rep: PlanInput['repeat']) => void; skill: string; setSkill: (v: string) => void
  memory: string; setMemory: (v: string) => void
}) {
  const [now] = useState(Date.now)
  if (edit.type === 'memory') return <>
    <Line label={t('想让助手记住什么', 'What should your assistant remember?')} name="text" value={edit.item?.text} type="area" length={600}
      placeholder={t('例如，我喜欢人少的展览', 'I prefer less crowded exhibitions.')} />
    <p>{t('仅用于私人对话。请勿填写密码、验证码或访问凭据。', 'For private chats only. Leave out passwords, verification codes and access credentials.')}</p>
    {edit.item && <p>{t('更正后，依赖此记忆的任务会暂停，等你确认后恢复。', 'Tasks using this memory will pause until you review and resume them.')}</p>}
  </>
  if (edit.type === 'skill') return <SkillFields item={edit.item} />
  const zone = deviceZone()
  if (edit.type === 'calendar') {
    const event = edit.item?.kind === 'calendar' && edit.item.event
    return <>
      <Line label={t('日程标题', 'Event title')} name="title" value={event ? event.title : ''} length={200} />
      <div className="personal-pair">
        <Line label={t('开始时间', 'Starts')} name="start" type="datetime-local" value={localAt(event ? Date.parse(event.start) : now + 3600000, zone)} />
        <Line label={t('结束时间', 'Ends')} name="end" type="datetime-local" value={localAt(event ? Date.parse(event.end) : now + 7200000, zone)} />
      </div>
      <Line label={t('地点（选填）', 'Location (optional)')} name="location" value={event ? event.location : ''} optional length={300} />
      <p>{t('本机时区', 'Device time zone')} · {zone}</p>
      <p>{t('确认日程后，需在手机上写入 ' + clientProduct.name + ' 本机日历。', 'After approval, add the event to the ' + clientProduct.name + ' calendar on your phone.')}</p>
      {event && <p>{t('提交后原日程请求将取消，新日程需要重新确认。', 'Submitting cancels the original request. The updated event needs your approval again.')}</p>}
    </>
  }
  const plan = edit.item
  const goal = edit.type === 'goal'
  const frequencies = frequencyNames()
  const { once, ...recurring } = frequencies
  const completed = goal && edit.item?.steps.filter(step => step.completedAt !== undefined)
  const to = destination(plan?.source.messageId)
  return <>
    {goal ? <>
      <Line name="text" label={t('目标名称', 'Goal name')} value={plan?.text} length={200} placeholder={t('安排京都旅行', 'Plan a trip to Kyoto')} />
      {completed && completed.length > 0 && <p>{t('保留已完成的步骤', 'Completed steps to keep')} · {completed.map(step => step.text).join(t('、', ', '))}</p>}
      <Line name="steps" label={plan ? t('剩余步骤（每行一步）', 'Remaining steps (one per line)') : t('目标步骤（每行一步，至少两步）', 'Steps (at least two, one per line)')} type="area"
        value={edit.item?.steps.filter(step => step.completedAt === undefined).map(step => step.text).join('\n')}
        placeholder={t('确认日期和预算\n比较京都站附近的住宿\n排好每天的路线', 'Confirm dates and budget\nCompare hotels near Kyoto Station\nPlan each day')} />
    </> : <>
      <Segments label={t('任务类型', 'Task type')} options={modeNames()} value={mode} change={value => {
        setMode(value as PlanInput['mode'])
        if (value === 'watch' && repeat === 'once') setRepeat('daily')
      }} />
      <Line name="text" label={mode === 'reminder' ? t('提醒内容', 'Reminder text') : t('要助手做什么', 'What should your assistant do?')} value={plan?.text} type="area" length={2000}
        placeholder={mode === 'reminder' ? t('给顾问回电话', 'Call my advisor back') : t('查看本周的展览和余票，列出来源', 'Check this week’s exhibitions and ticket availability. Include sources.')} />
      {mode === 'watch' && <Line name="condition" label={t('首次满足时通知我', 'Notify me the first time this is true')} value={plan?.condition} length={600}
        placeholder={t('至少还有三张余票', 'At least three tickets are available')} />}
    </>}
    <Segments label={goal ? t('跟进频率', 'Follow-up frequency') : t('执行频率', 'Frequency')} options={goal || mode === 'watch' ? recurring : frequencies}
      value={repeat} change={v => setRepeat(v as PlanInput['repeat'])} />
    <div className="personal-pair">
      <Line name="start" label={goal ? t('下次跟进', 'Next follow-up') : t('首次执行', 'First run')} type="datetime-local"
        value={goal && plan?.next ? localAt(plan.next, plan.zone) : plan?.start ?? localAt(now + 3600000, zone)} />
      <Line name="end" label={mode === 'watch' ? t('截止时间', 'Deadline') : t('截止时间（选填）', 'Deadline (optional)')} type="datetime-local" value={plan?.end} optional={mode !== 'watch'} />
    </div>
    <Zone label={t('执行时区', 'Time zone')} value={plan?.zone ?? zone} />
    {(goal || mode !== 'reminder') && <div className="personal-pair">
      <LinkChoice label={t('使用技能', 'Skill')} items={data.skills.filter(s => s.enabled).map(s => ({ value: s.id, label: s.name }))} value={skill} change={setSkill} />
      <LinkChoice label={t('依赖记忆', 'Memory')} items={data.memories.map(m => ({ value: m.id, label: m.text }))} value={memory} change={setMemory} />
    </div>}
    <p>{t('结果送到' + to + '。', 'Results go to the ' + to + '.')}
      {plan && (goal ? t('确认修改后将停止当前跟进。', ' Approving changes stops the current follow-up.') : t('保存后将停止当前执行。', ' Saving stops the current run.'))}</p>
  </>
}

export function EditorForm({ edit, data, send, saved, close }: {
  edit: Editor; data: Dashboard; send: Send; saved: () => void; close: () => void
}) {
  const plan = edit.type === 'plan' || edit.type === 'goal' ? edit.item : undefined
  const preview = edit.type === 'goal' && edit.item
  const [mode, setMode] = useState<PlanInput['mode']>(edit.type === 'plan' && edit.item ? edit.item.mode : 'reminder')
  const [repeat, setRepeat] = useState<PlanInput['repeat']>(plan?.repeat ?? (edit.type === 'goal' ? 'daily' : 'once'))
  const [skill, setSkill] = useState(data.skills.find(s => s.enabled && s.id === plan?.skillId)?.id ?? 'none')
  const [memory, setMemory] = useState(data.memories.find(m => m.id === plan?.memoryId)?.id ?? 'none')
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(true)
  const [error, setError] = useState('')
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
  const name = editorNames()[edit.type]
  const label = edit.item ? t('修改' + name, 'Edit ' + name) : t('新建' + name, 'New ' + name)
  const submitLabel = preview ? t('预览修改', 'Preview changes') : edit.type === 'calendar'
    ? t('生成日历确认卡', 'Review event') : t('保存' + name, 'Save ' + name)
  const success = preview ? t('请核对剩余计划并确认', 'Review and approve the remaining steps') : {
    calendar: t('请核对日程并确认', 'Review and approve the event'),
    memory: t('记忆已提交，敏感信息需确认后保存', 'Memory submitted. Sensitive details require approval.'),
    goal: t('目标已保存', 'Goal saved'), skill: t('技能已保存', 'Skill saved'), plan: t('任务已保存', 'Task saved'),
  }[edit.type]
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const cmd = build(new FormData(event.currentTarget))
    setSaving(true)
    setError('')
    const outcome = await send(cmd, success, { onError: setError })
    setSaving(false)
    if (outcome) {
      saved()
      setOpen(false)
    }
  }
  return <Dialog open={open} onOpenChange={setOpen} onOpenChangeComplete={next => { if (!next) close() }}
    dismissible={!saving} closeOnOutsidePress={false}>
    <DialogBackdrop />
    <DialogContent className="personal-ui personal-editor" initialFocus="content">
      <header className="personal-row personal-between">
        <DialogTitle>{label}</DialogTitle>
        <IconButton aria-label={t('关闭编辑器', 'Close editor')} disabled={saving} onClick={() => setOpen(false)}><X /></IconButton>
      </header>
      <form onSubmit={submit} aria-busy={saving}>
        <fieldset className="personal-fields" disabled={saving}>
          <Fields {...{ edit, data, mode, setMode, repeat, setRepeat, skill, setSkill, memory, setMemory }} />
        </fieldset>
        <footer>
          {error && <p role="alert">{feedback(error)}</p>}
          <div className="personal-row personal-actions">
            <Button disabled={saving} onClick={() => setOpen(false)}>{t('取消', 'Cancel')}</Button>
            <Button variant="primary" type="submit" disabled={saving} data-agent-confirm={preview ? undefined : label}>
              {saving ? t('正在提交…', 'Submitting…') : submitLabel}
            </Button>
          </div>
        </footer>
      </form>
    </DialogContent>
  </Dialog>
}
