import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { isQueued, streamingStatus, useConversationDisplay } from '../../packages/agent-ui'
import { toolLabel } from '../../packages/agent-ui/tools'
import type { Connection } from '../../packages/client-runtime'
import { Companion, CompanionSettings, useCompanion, type Activity } from '../../packages/companion'
import type { Conversation, Message, ViewProps } from '../../packages/contracts'
import type { Attention } from '../../packages/personal/types'
import { usePersonal } from '../../packages/personal/view'
import { Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, IconButton } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Bell, ChevronDown, PencilLine, X } from '../../packages/ui/icons'
import { Bloom } from './ui'
import { Garden, type GardenControls } from './Garden'
import './assistant.css'

const Overview = lazy(() => import('../../packages/personal/AssistantOverview'))

export type AssistantSlot = {
  header: HTMLElement
  rooms: Conversation[]
  revision: number
  connection: Connection
  connectionLabel: string
  garden?: GardenControls
}

type Props = {
  slot: AssistantSlot
  view: ViewProps
  room: Conversation
  loaded?: boolean
  working?: Message
  latest?: Message
  typing: boolean
  welcome: boolean
  nativeOpen: boolean
  garden?: GardenControls
  open: boolean
  onOpenChange: (open: boolean) => void
  controlling: boolean
  stop: () => void
}

function presence({ slot, working, latest, typing, room, view }: Props, attention: Attention | undefined,
  showTools: boolean, completed: boolean): { state: Activity; text: string } {
  if (slot.connection === 'offline') return { state: 'error', text: t('等待重连', 'Reconnecting') }
  if (working) {
    const tool = working.toolSteps?.find(step => step.status === 'running')
    if (isQueued(working)) return { state: 'waiting', text: streamingStatus(working) }
    if (tool && showTools) return { state: 'working', text: toolLabel(tool.name) }
    if (tool) return { state: 'working', text: t('正在处理…', 'Working…') }
    return { state: working.text ? 'speaking' : 'thinking', text: streamingStatus(working) }
  }
  if (attention?.device === 'writing') return { state: 'working', text: t('等待手机回执', 'Waiting for phone receipt') }
  if (attention?.device === 'waiting') return { state: 'waiting', text: t('等待手机写入日历', 'Add to calendar on your phone') }
  if (attention?.device === 'unknown') return { state: 'waiting', text: t('需要核对手机日历', 'Check your phone calendar') }
  if (attention?.decisions) {
    const n = attention.decisions.toLocaleString(getLocale())
    return { state: 'waiting', text: t(n + (attention.decisions === 1 ? ' 项等你确认' : ' 项待处理'), n + ' awaiting review') }
  }
  if (latest?.status === 'failed') return { state: 'error', text: t('回复未完成', 'Reply incomplete') }
  if (attention?.issues) return { state: 'error', text: t('有任务需要处理', 'A task needs attention') }
  if (completed) return { state: 'done', text: t('已回复', 'Reply ready') }
  if (attention?.running) return { state: 'working', text: t('正在跟进任务', 'Working on a task') }
  if (attention?.deadlines) return { state: 'waiting', text: t('有目标即将到期', 'A goal is due soon') }
  return { state: typing ? 'listening' : 'idle', text: room.kind === 'topic' ? view.profile.assistant : t('个人助手', 'Personal assistant') }
}

export function AssistantHome(props: Props) {
  const { slot, view, room, working, open, onOpenChange, welcome, garden } = props
  const [wide, setWide] = useState(() => window.matchMedia('(min-width: 1080px)').matches)
  const [tab, setTab] = useState<string>()
  const [completed, setCompleted] = useState(false)
  const previous = useRef(working?.id)
  const trigger = useRef<HTMLElement | null>(null)
  const display = useConversationDisplay()
  const pet = useCompanion()
  const personal = { ...view, revision: slot.revision }
  const { result, retry, error } = usePersonal<Attention>(personal, '/api/personal/attention', true)
  const attention = error ? undefined : result
  const due = attention?.nextChange
  const badge = (attention?.decisions ?? 0) + (attention?.issues ?? 0)
  const assistant = view.profile.assistant
  const title = room.kind === 'topic' ? room.title : assistant
  const { state, text } = presence(props, attention, display?.tools !== 'hidden', completed)
  const hasFollowUps = attention && (badge || attention.deadlines || attention.running || attention.device)
  const count = badge.toLocaleString(getLocale())
  const notice = garden?.native && badge && !attention?.device
    ? t('有 ' + count + ' 项待跟进', count + (badge === 1 ? ' follow-up' : ' follow-ups')) : text

  useEffect(() => {
    const layout = window.matchMedia('(min-width: 1080px)')
    const resize = () => setWide(layout.matches)
    layout.addEventListener('change', resize)
    return () => layout.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    if (!due) return
    const timer = setTimeout(retry, Math.max(1000, due - Date.now()))
    return () => clearTimeout(timer)
  }, [due, retry])
  useEffect(() => {
    const finished = previous.current && !working && props.latest?.id === previous.current && props.latest.status === 'sent'
    previous.current = working?.id
    setCompleted(!!finished)
    if (!finished) return
    const timer = setTimeout(() => setCompleted(false), 2600)
    return () => clearTimeout(timer)
  }, [working?.id, props.latest?.id, props.latest?.status])

  function show(button: HTMLElement | null, followUps: boolean) {
    trigger.current = button
    setTab(followUps ? 'followups' : undefined)
    onOpenChange(true)
  }
  const homeLabel = t('打开' + assistant + '的助手主页', 'Open ' + assistant + '’s assistant profile')
  const followLabel = t('待跟进', 'Follow-ups')
  const reduced = display?.motion === false
  const live = !!(working || state === 'thinking' || state === 'working' || state === 'speaking')
  const header = !props.nativeOpen && createPortal(<>
    {!garden && pet?.image && <div className="vb-chat-aura-wrap" aria-hidden="true">
      <img className="vb-chat-aura" src={pet.image} alt="" />
    </div>}
    {!welcome && !garden && <div className="assistant-avatar" data-live={live || undefined}>
      {open ? <Bloom /> : <Companion state={state} size="header" fallback={<Bloom />} reduced={reduced} />}
    </div>}
    <Button variant="plain" className="assistant-identity" aria-label={homeLabel} aria-description={title + ' · ' + text} aria-haspopup="dialog"
      aria-expanded={open} title={title} onClick={event => open ? onOpenChange(false) : show(event.currentTarget, false)}>
      <span className="assistant-name"><strong>{title}</strong><ChevronDown size={15} /></span>
      <span className="assistant-status" data-state={state}>
        <i className={'vb-dot ' + slot.connection} title={slot.connectionLabel} />
        <span key={text} data-motion={!reduced || undefined}>{text}</span>
      </span>
    </Button>
    <IconButton className="assistant-bell" aria-label={followLabel} aria-haspopup="dialog"
      aria-description={badge ? t(badge + ' 项需要处理', badge + ' need attention') : undefined}
      onClick={event => show(event.currentTarget, true)}>
      <Bell />{badge > 0 && <b>{badge > 99 ? '99+' : badge.toLocaleString(getLocale())}</b>}
    </IconButton>
    <Dialog presentation="dialog" modal={!wide} closeOnOutsidePress={!wide} open={open} onOpenChange={onOpenChange}>
      {!wide && <DialogBackdrop className="assistant-shade" />}
      <DialogContent className="assistant-panel" initialFocus="content" finalFocus={() => trigger.current}
        data-reduced={reduced || undefined}>
        <Collapsible className="assistant-profile">
          <DialogClose className="vb-icon" aria-label={t('关闭助手主页', 'Close assistant profile')}><X /></DialogClose>
          <div className="assistant-portrait">
            {open && <Companion state={state} size={96} fallback={<Bloom />} reduced={reduced} />}
            <CollapsibleTrigger className="assistant-edit" aria-label={t('调整助手形象', 'Change assistant appearance')}>
              <PencilLine size={16} />
            </CollapsibleTrigger>
          </div>
          <DialogTitle>{assistant}</DialogTitle>
          <p role="status">{state === 'idle' || state === 'listening' ? t('个人助手', 'Personal assistant') : text}</p>
          <CollapsiblePanel className="assistant-picker"><CompanionSettings preview={false} reduced={reduced} /></CollapsiblePanel>
        </Collapsible>
        <Suspense fallback={<p className="assistant-empty">{t('正在加载…', 'Loading…')}</p>}>
          <Overview view={{ ...personal, openRoom: (id, messageId) => {
            onOpenChange(false)
            view.openRoom(id, messageId)
          } }} rooms={slot.rooms} working={working} showTools={display?.tools !== 'hidden'}
            stop={props.stop} controlling={props.controlling} tab={tab} select={setTab} />
        </Suspense>
      </DialogContent>
    </Dialog>
  </>, slot.header)
  return <>
    {header}
    {garden && <Garden controls={garden} view={view} room={room} header={slot.header}
      loaded={props.loaded} latest={props.latest?.status} covered={open} reduced={reduced} typing={props.typing}
      notice={hasFollowUps && slot.connection !== 'offline' && props.latest?.status !== 'failed' ? notice : undefined}
      openProfile={show} />}
  </>
}
