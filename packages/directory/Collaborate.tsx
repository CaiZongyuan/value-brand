"use client"

import { Button } from '@ui-sdk/react/button'
import {
  Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger,
} from '@ui-sdk/react/dialog'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { Textarea } from '@ui-sdk/react/textarea'
import { Workflow } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Conversation, Participant, ViewProps } from '../contracts/index.ts'
import { errorMessage, identity, usePost } from './shared.tsx'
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
  const [active, setActive] = useState<ActiveTask[]>([])
  const request = useRef<{ key: string; id: string } | null>(null)
  const { post, busy, error, clearError } = usePost(view)
  const { api, revision, toast } = view
  const path = '/api/conversations/' + encodeURIComponent(room.id) + '/collaborations'
  const directory = { ...view, people: room.members, onClose: () => setOpen(false) }
  const names = open ? agents.map(person => ({ id: person.id, label: identity(person, directory) })) : []
  const choices = names.map(({ id, label }) => {
    const duplicate = names.some(item => item.id !== id && item.label === label)
    return { id, label: duplicate ? label + ' · ' + id : label }
  })
  const lead = choices.find(item => item.id === first)
  const reviewer = choices.find(item => item.id === second)
  const confirmation = lead && reviewer && first !== second && text.trim()
    ? `向「${room.title}」发送任务「${text.trim()}」，由${lead.label}处理、${reviewer.label}汇总`
    : undefined

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    api<ActiveTask[]>(path, { signal }).then(tasks => {
      if (!signal.aborted) setActive(tasks)
    }).catch(reason => {
      if (!signal.aborted) toast(errorMessage(reason))
    })
    return () => controller.abort()
  }, [api, open, path, revision, toast])

  function submit() {
    if (!confirmation || busy) return
    const task = { text: text.trim(), agentIds: [first, second] }
    const key = JSON.stringify(task)
    if (request.current?.key !== key) {
      request.current = { key, id: crypto.getRandomValues(new Uint32Array(4)).join('-') }
    }
    return post(path, { ...task, clientRequestId: request.current.id }, directory.onClose)
  }

  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      if (busy) return details.cancel()
      if (next) {
        setActive([])
        setFirst(null)
        setSecond(null)
        setText('')
        clearError()
        request.current = null
      }
      setOpen(next)
    }}>
      <DialogTrigger className="vb-action dir-collaborate"><Workflow aria-hidden="true" />协作</DialogTrigger>
      <DialogBackdrop className="dir-shade" />
      <DialogContent className="dir-confirm dir-form dir-task">
        <div>
          <DialogTitle>助手协作</DialogTitle>
          <DialogDescription className="dir-note">两位助手各回复一次，任务和结果将发到「{room.title}」。</DialogDescription>
        </div>
        {active.map(task => (
          <div key={task.rootId} className="dir-task-active">
            <span>{task.text}</span>
            <Button className="dir-btn dir-danger" disabled={busy} aria-label={'停止协作「' + task.text + '」'}
              data-agent-confirm={'停止协作「' + task.text + '」'}
              onClick={() => post('/api/runs/' + encodeURIComponent(task.rootId) + '/stop', {}, directory.onClose)}>
              停止协作
            </Button>
          </div>
        ))}
        <AgentField label="先处理" choices={choices} value={first} disabled={busy} onChange={id => {
          setFirst(id)
          if (id === second) setSecond(null)
        }} />
        <AgentField label="接续汇总" choices={choices.filter(item => item.id !== first)}
          value={second} disabled={busy} onChange={setSecond} />
        <Field name="task">
          <FieldLabel>协作任务</FieldLabel>
          <Textarea required rows={3} maxLength={100000} value={text} disabled={busy} onValueChange={setText}
            placeholder="例如，查找周六的展览，汇总三人出行方案" />
        </Field>
        {error && <p className="dir-error" role="alert">{error}</p>}
        <div className="dir-actions">
          <DialogClose className="dir-btn" disabled={busy}>取消</DialogClose>
          <Button className="dir-btn dir-primary" disabled={!confirmation || busy} onClick={submit}
            data-agent-confirm={confirmation}>
            确认协作
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
