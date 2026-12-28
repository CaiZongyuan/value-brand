"use client"

import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { useEffect, useState } from 'react'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import {
  Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger, Textarea,
} from '../ui/controls.tsx'
import { t } from '../ui/i18n.ts'
import { Workflow } from '../ui/icons.tsx'
import { useDirectoryBack } from './Confirm.tsx'
import { ActionError, LoadNotice, identity, usePost, useRequestId, useResource } from './shared.tsx'
import './directory.css'
import './collaborate.css'

type Props = { view: ViewProps; room: Conversation }
type ActiveTask = { rootId: string; text: string }
type Choice = { id: string; label: string }

export function Collaborate({ view, room }: Props) {
  const agents = room.members.filter(person => person.kind === 'agent' && person.id !== 'agent:ops' &&
    (view.community || person.id !== 'agent:events'))
  if (room.kind !== 'group' || agents.length < 2) return null
  return <TaskDialog key={view.user.id + '/' + room.id} view={view} room={room} agents={agents} />
}

function AgentField({ label, choices, value, disabled, onChange }: {
  label: string
  choices: Choice[]
  value: string | null
  disabled: boolean
  onChange: (id: string | null) => void
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <RadioGroup value={value} disabled={disabled} onValueChange={onChange}>
        {choices.map(item => (
          <label key={item.id}>
            <Radio value={item.id}><RadioIndicator /></Radio>{item.label}
          </label>
        ))}
      </RadioGroup>
    </Field>
  )
}

function TaskDialog({ view, room, agents }: Props & { agents: Participant[] }) {
  const [open, setOpen] = useState(false)
  const [first, setFirst] = useState<string | null>(null)
  const [second, setSecond] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [stopping, setStopping] = useState('')
  const [changed, setChanged] = useState(false)
  const { requestId, resetRequest } = useRequestId()
  const { post, busy, error, clearError } = usePost(view)
  const path = '/api/conversations/' + encodeURIComponent(room.id) + '/collaborations'
  const active = useResource<ActiveTask[]>(view, open ? path : null)
  const pendingStop = active.data?.find(task => task.rootId === stopping)
  const directory = { user: view.user, people: room.members }
  const choices = agents.map(person => ({ id: person.id, label: identity(person, directory) }))
  const lead = choices.find(item => item.id === first)
  const reviewer = choices.find(item => item.id === second)
  const confirmation = lead && reviewer && first !== second && text.trim()
    ? t('向「' + room.title + '」发送任务「' + text.trim() + '」，由' + lead.label + '处理、' + reviewer.label + '汇总',
      'Send “' + text.trim() + '” to “' + room.title + '” for ' + lead.label + ' to handle and ' + reviewer.label + ' to summarize.')
    : undefined

  useEffect(() => {
    if (first && !lead) {
      setFirst(null)
      setChanged(true)
    }
    if (second && !reviewer) {
      setSecond(null)
      setChanged(true)
    }
  }, [first, second, lead?.id, reviewer?.id])

  function back() {
    if (busy) return
    clearError()
    if (stopping) setStopping('')
    else setOpen(false)
  }
  useDirectoryBack(open, back)

  function submit() {
    if (!confirmation || busy || stopping) return
    const task = { text: text.trim(), agentIds: [first, second] }
    return post(path, { ...task, clientRequestId: requestId(task) }, () => {
      resetRequest()
      setFirst(null)
      setSecond(null)
      setChanged(false)
      setText('')
      setOpen(false)
      view.toast(t('已发起协作', 'Collaboration started'))
    })
  }

  function stop() {
    if (!pendingStop || busy) return
    return post('/api/runs/' + encodeURIComponent(pendingStop.rootId) + '/stop', {}, () => {
      setStopping('')
      setOpen(false)
      view.toast(t('已停止协作', 'Collaboration stopped'))
    })
  }

  const trigger = t('协作', 'Collaborate')
  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      if (busy) return details.cancel()
      if (!next && stopping && details.reason === 'escape-key') {
        details.cancel()
        return back()
      }
      clearError()
      setStopping('')
      setOpen(next)
    }}>
      <DialogTrigger data-ui-button="ghost" className="dir-collaborate" aria-label={trigger} title={trigger}>
        <Workflow aria-hidden="true" /><span className="dir-trigger-label">{trigger}</span>
      </DialogTrigger>
      <DialogBackdrop className="vb-overlay" />
      <DialogContent className="vb-modal dir-task" initialFocus="content">
        <div className="vb-modal-title">
          <DialogTitle>{stopping ? t('停止协作？', 'Stop collaboration?') : t('助手协作', 'Assistant collaboration')}</DialogTitle>
        </div>
        <div className="vb-modal-body dir-form">
          {stopping ? (
            <>
              <DialogDescription className="dir-note">
                {pendingStop ? t('两位助手都将停止处理这项任务。', 'Both assistants will stop working on this task.')
                  : t('这项协作已结束或不可用。', 'This task has ended or is no longer available.')}
              </DialogDescription>
              {pendingStop && <p className="dir-message">{pendingStop.text}</p>}
            </>
          ) : (
            <>
              <DialogDescription className="dir-note">
                {t('两位助手各回复一次，任务和结果将发到「' + room.title + '」。',
                  'Each assistant replies once. The task and both replies will appear in “' + room.title + '”.')}
              </DialogDescription>
              <LoadNotice {...active} />
              {active.data?.map(task => (
                <div key={task.rootId} className="dir-task-active">
                  <span>{task.text}</span>
                  <Button variant="danger" disabled={busy} aria-label={t('停止协作「' + task.text + '」', 'Stop collaboration “' + task.text + '”')}
                    onClick={() => { clearError(); setStopping(task.rootId) }}>
                    {t('停止协作', 'Stop')}
                  </Button>
                </div>
              ))}
              {changed && (!lead || !reviewer) && (
                <p className="dir-note" role="status">{t('成员已变化，请重新选择助手。', 'Membership changed. Choose an assistant again.')}</p>
              )}
              <AgentField label={t('先处理', 'First assistant')} choices={choices} value={first} disabled={busy} onChange={id => {
                setFirst(id)
                if (id === second) setSecond(null)
              }} />
              <AgentField label={t('接续汇总', 'Summarizing assistant')} choices={choices.filter(item => item.id !== first)}
                value={second} disabled={busy} onChange={setSecond} />
              <Field name="task">
                <FieldLabel>{t('协作任务', 'Task')}</FieldLabel>
                <Textarea required rows={3} maxLength={100000} value={text} disabled={busy} onValueChange={setText}
                  placeholder={t('例如，查找周六的展览，汇总三人出行方案', 'Find Saturday exhibitions and plan a trip for three.')} />
              </Field>
            </>
          )}
          <ActionError error={error} />
        </div>
        <div className="dir-actions dir-footer">
          {stopping ? (
            <>
              <Button autoFocus disabled={busy} onClick={back}>
                {pendingStop ? t('继续协作', 'Keep running') : t('返回', 'Back')}
              </Button>
              {pendingStop && (
                <Button variant="danger" disabled={busy} onClick={stop}
                  data-agent-confirm={t('停止协作「' + pendingStop.text + '」', 'Stop collaboration “' + pendingStop.text + '”')}>
                  {busy ? t('停止中…', 'Stopping…') : t('确认停止', 'Confirm stop')}
                </Button>
              )}
            </>
          ) : (
            <>
              <DialogClose data-ui-button="outline" disabled={busy}>{t('取消', 'Cancel')}</DialogClose>
              <Button variant="primary" disabled={!confirmation || busy} onClick={submit} data-agent-confirm={confirmation}>
                {busy ? t('提交中…', 'Sending…') : t('确认协作', 'Start task')}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
