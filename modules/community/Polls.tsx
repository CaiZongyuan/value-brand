"use client"

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from '@ui-sdk/react/meter'
import { jsonPost, type Conversation, type ViewProps } from '../../packages/contracts/index.ts'
import type { Poll, PollDraft, PollSpec } from '../../packages/contracts/polls.ts'
import { Button, Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, IconButton } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Check, ListChecks, Monitor, X } from '../../packages/ui/icons'
import { Choice, Loading, Modal, Quantity, SaveForm, TextField, uid, usePage } from './controls.tsx'
import { dateLabel, errorMessage, number, percentage } from './labels.tsx'
import type { Workspace } from './model.ts'
import './community.css'
import './polls.css'

type PollView = ViewProps & { pollRevision?: number }
type Summary = Pick<Poll, 'question' | 'options' | 'counts' | 'closesAt' | 'closed'>
type Vote = { choice: number; version: number; clientRequestId: string }

function votes(count: number) {
  return number(count) + t(' 票', count === 1 ? ' vote' : ' votes')
}

function duration(minutes: number) {
  return t('发布后 ' + number(minutes) + ' 分钟截止', 'Closes ' + number(minutes) + ' min after publication')
}

function deadline(time: number) {
  return new Date(time).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'medium' })
}

function PollStatus({ counts, closesAt, closed }: Pick<Summary, 'counts' | 'closesAt' | 'closed'>) {
  return <p className="cm-poll-status" aria-live="polite">
    <strong>{votes(counts.reduce((sum, count) => sum + count, 0))}</strong>
    {closed ? t('已结束', 'Closed') : <time dateTime={new Date(closesAt).toISOString()}>
      {t('截止于 ', 'Closes ') + deadline(closesAt)}
    </time>}
  </p>
}

function Results({ options, counts }: Pick<Summary, 'options' | 'counts'>) {
  const total = counts.reduce((sum, count) => sum + count, 0)
  return <div className="cm-poll-results">
    {options.map((option, index) => <Meter key={option} className="cm-poll-meter" value={counts[index]} max={total || 1}
      format={count => votes(count) + ' · ' + percentage(total ? count / total : 0)}>
      <MeterLabel>{option}</MeterLabel><MeterValue />
      <MeterTrack className="cm-bar"><MeterIndicator /></MeterTrack>
    </Meter>)}
  </div>
}

function Screen({ question, options, counts, closed, closesAt, preview, stale, close }: Summary & {
  preview?: boolean; stale?: boolean; close: () => void
}) {
  return <Dialog defaultOpen presentation="dialog" onOpenChange={open => { if (!open) close() }}>
    <DialogBackdrop className="cm-poll-cover" />
    <DialogContent className="cm-poll-screen" initialFocus="content" container={document.body}>
      <div className="cm-between">
        <span>{preview ? t('大屏预览', 'Display preview') : t('投票结果', 'Poll results')}</span>
        <DialogClose render={<IconButton aria-label={t('退出大屏', 'Exit display')} />}><X aria-hidden="true" /></DialogClose>
      </div>
      <div className="cm-poll-board">
        <DialogTitle>{question}</DialogTitle>
        <PollStatus counts={counts} closed={closed} closesAt={closesAt} />
        {stale && <p role="status">{t('票数待更新', 'Results may be out of date')}</p>}
        <Results options={options} counts={counts} />
      </div>
    </DialogContent>
  </Dialog>
}

function PollCard({ view, poll, received, reload, stale }: {
  view: PollView; poll: Poll; received: (result: Poll) => void; reload: () => void; stale: boolean
}) {
  const [screen, setScreen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<{ vote?: Vote; error: unknown }>()
  const { id, question, options, counts, closesAt, eligible, myVersion, myChoice } = poll
  const closed = poll.closed || Date.now() >= closesAt
  const host = view.user.role === 'admin' && (poll.canClose || poll.creatorId === view.user.id)
  const canVote = !closed && eligible
  const retry = failed?.vote?.version === myVersion ? failed.vote : undefined

  function cast(choice: number) {
    const vote = retry?.choice === choice ? retry : { choice, version: myVersion, clientRequestId: uid() }
    return submit(vote)
  }

  async function submit(action: Vote | 'close') {
    if (busy || closed || Date.now() >= closesAt) return
    const vote = action === 'close' ? undefined : action
    if (vote && (!eligible || vote.version !== myVersion || vote.choice === myChoice)) return
    if (!vote && !poll.canClose) return
    const path = vote ? '/api/community/polls/' + encodeURIComponent(id) + '/votes' :
      '/api/community/admin/polls/' + encodeURIComponent(id) + '/close'
    setBusy(true)
    setFailed(undefined)
    try {
      received(await view.api<Poll>(path, jsonPost(vote ?? {})))
      setClosing(false)
    } catch (error) {
      setFailed({ vote, error })
      reload()
    } finally {
      setBusy(false)
    }
  }

  return <section className="cm-scope cm-poll" aria-label={t('投票 · ', 'Poll · ') + question}>
    <h3>{question}</h3>
    <PollStatus counts={counts} closed={closed} closesAt={closesAt} />
    {canVote ? <div className="cm-poll-options">
      {options.map((option, choice) => {
        const selected = myChoice === choice
        const action = selected ? t('已选', 'Selected') : myChoice === null ? t('投给', 'Vote for') : t('改选', 'Switch to')
        const label = action + ' ' + option + ' · ' + question
        return <Button key={option} aria-label={label} aria-pressed={selected} aria-description={votes(counts[choice])}
          disabled={busy || selected} data-agent-confirm={label} onClick={() => cast(choice)}>
          {selected && <Check aria-hidden="true" size={16} />}<span>{option}</span><strong>{votes(counts[choice])}</strong>
        </Button>
      })}
    </div> : <Results options={options} counts={counts} />}
    {myChoice !== null && <p className="cm-accent">{t('我的选择 · ', 'My vote · ') + options[myChoice]}</p>}
    {!closed && !eligible && <p className="cm-meta">{poll.eventId
      ? t('请先完成活动签到。', 'Check in at the event to vote.') : t('当前账号无法投票。', 'This account cannot vote.')}</p>}
    {canVote && retry && <div className="cm-row">
      <p role="alert">{errorMessage(failed?.error)}</p>
      <Button data-agent-confirm={t('重新投给 ', 'Retry vote for ') + options[retry.choice]}
        onClick={() => submit(retry)}>{t('重试投票', 'Retry vote')}</Button>
    </div>}
    {host && <div className="cm-row">
      <Button variant="ghost" aria-label={t('打开大屏 · ', 'Open display · ') + question} onClick={() => setScreen(true)}>
        <Monitor size={16} aria-hidden="true" />{t('打开大屏', 'Open display')}
      </Button>
      {poll.canClose && !closed && <Button variant="ghost" className="cm-danger" disabled={busy}
        aria-label={t('结束投票 · ', 'End poll · ') + question} onClick={() => { setFailed(undefined); setClosing(true) }}>
        {t('结束投票', 'End poll')}
      </Button>}
    </div>}
    {host && closing && poll.canClose && !closed && <Modal title={t('提前结束投票？', 'End this poll early?')}
      close={() => setClosing(false)} busy={busy} onSubmit={event => { event.preventDefault(); void submit('close') }}
      actions={<>
        {failed && <p role="alert">{errorMessage(failed.error)}</p>}
        <Button variant="ghost" disabled={busy} onClick={() => setClosing(false)}>{t('取消', 'Cancel')}</Button>
        <Button type="submit" variant="danger" disabled={busy} data-agent-confirm={t('结束投票 · ', 'End poll · ') + question}>
          {t('确认结束', 'Confirm end')}
        </Button>
      </>}>
      <p>{question}</p><p>{t('结束后，会员无法再投票或改选。', 'Voting and changes will stop immediately.')}</p>
    </Modal>}
    {host && screen && <Screen {...{ question, options, counts, closed, closesAt, stale }} close={() => setScreen(false)} />}
  </section>
}

function usePolls({ api, revision, pollRevision }: PollView, filter: 'roomId' | 'eventId', id: string) {
  const [polls, setPolls] = useState<Poll[]>([])
  const [error, setError] = useState<Error>()
  const load = useRef(() => {})
  const writes = useRef(0)
  useEffect(() => {
    let active = true
    let loading = false
    let queued = false
    async function refresh() {
      if (!active) return
      if (loading) {
        queued = true
        return
      }
      loading = true
      // A list requested before a vote or close must not replace its receipt.
      const start = writes.current
      try {
        const rows = await api<Poll[]>('/api/community/polls?' + filter + '=' + encodeURIComponent(id))
        if (active && start === writes.current) {
          setPolls(rows.filter(row => row[filter] === id))
          setError(undefined)
        }
      } catch (reason) {
        if (!active) return
        const status = reason instanceof Error && 'status' in reason ? reason.status : undefined
        if (status === 401 || status === 403 || status === 404) setPolls([])
        const failure = reason instanceof Error ? reason : new Error()
        setError(status === 404 ? undefined : failure)
      } finally {
        loading = false
        if (queued) {
          queued = false
          void refresh()
        }
      }
    }
    load.current = refresh
    return () => { active = false }
  }, [api, filter, id])
  useEffect(() => { load.current() }, [api, filter, id, revision, pollRevision])
  useEffect(() => {
    if (!error || !('status' in error) || (error.status !== 0 && Number(error.status) < 500)) return
    const retry = () => load.current()
    const timer = setInterval(() => { if (!document.hidden) retry() }, 4000)
    window.addEventListener('online', retry)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', retry)
    }
  }, [error])

  const [now, setNow] = useState(Date.now)
  const next = polls.reduce((time, poll) => {
    if (poll.closed || poll.closesAt <= now) return time
    return Math.min(time, poll.closesAt)
  }, Infinity)
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => {
      setNow(Math.max(next, Date.now()))
      load.current()
    }, Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [next])

  function received(result: Poll) {
    writes.current++
    setPolls(rows => rows.map(row => {
      if (row.id !== result.id || row.closed || row.myVersion > result.myVersion) return row
      return result.closed || result.myVersion > row.myVersion ? result : row
    }))
    load.current()
  }
  return { polls, error, received, reload: () => load.current() }
}

type RenderMessages = (cards: ReadonlyMap<string, ReactNode>) => ReactNode

function PollList({ view, filter, id, children }: {
  view: PollView; filter: 'roomId' | 'eventId'; id: string; children?: RenderMessages
}) {
  const { polls, error, received, reload } = usePolls(view, filter, id)
  const cards = new Map(polls.map(poll => [poll.messageId,
    <PollCard key={poll.id} view={view} poll={poll} received={received} reload={reload} stale={!!error} />]))
  return <>
    {children ? children(cards) : Array.from(cards.values())}
    {error && <Button className="vb-chat-warning" variant="ghost" onClick={reload}>
      {t('重试加载投票', 'Reload polls')}
    </Button>}
  </>
}

export function EventPolls({ view, eventId }: { view: PollView; eventId: string }) {
  if (!view.community) return null
  return <PollList key={JSON.stringify([view.user.id, eventId])} view={view} filter="eventId" id={eventId} />
}

export function GroupPolls({ view, room, children }: {
  view: PollView; room: Conversation; children: RenderMessages
}) {
  const [open, setOpen] = useState(false)
  return <>
    <PollList view={view} filter="roomId" id={room.id}>{children}</PollList>
    {view.user.role === 'admin' && <div className="cm-poll-start">
      <Button variant="ghost" onClick={() => setOpen(true)}><ListChecks size={16} aria-hidden="true" />
        {t('发起投票', 'Create poll')}
      </Button>
      {open && <PollEditor view={view} room={room} close={() => setOpen(false)} />}
    </div>}
  </>
}

function PollEditor({ view, room, draft, groups, close }: {
  view: PollView; room?: Conversation; draft?: PollDraft; groups?: Conversation[]; close: () => void
}) {
  const [target, setTarget] = useState(room?.id)
  const [question, setQuestion] = useState(draft?.question ?? '')
  const [lines, setLines] = useState(draft?.options.join('\n') ?? '')
  const [minutes, setMinutes] = useState<number | null>(draft?.minutes ?? 10)
  const [eventId, setEventId] = useState(draft?.eventId)
  const [preview, setPreview] = useState<{ key: string; clientRequestId: string; at?: number }>()
  const [screen, setScreen] = useState(false)
  const { data, error, retry } = usePage<Pick<Workspace, 'events'>>(view, '/api/community/admin')
  const events = data?.events ?? []
  const activity = events.find(event => event.id === eventId)
  const audience = activity ? t('仅限已签到的群成员 · ', 'Checked-in group members only · ') + activity.title + ' · ' + dateLabel(activity.start)
    : t('能看见这条消息的群成员', 'Group members who can see this message')
  const choices: [string, string][] = (groups ?? []).map(group => [group.id,
    groups?.some(other => other.id !== group.id && other.title === group.title) ? group.title + ' · ' + group.id : group.title])
  const name = room?.title ?? choices.find(([id]) => id === target)?.[1]
  const options = draft?.options ?? lines.split('\n').map(line => line.trim()).filter(Boolean)
  const invalid = options.length < 2 || options.length > 10 || new Set(options).size !== options.length ||
    options.some(option => !option.trim() || option.length > 60)
  const ready = !!target && !!name && !!question.trim() && question.length <= 120 && !invalid && minutes !== null &&
    Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080 && (!eventId || !!activity)
  const spec: PollSpec = { question: question.trim(), options, minutes: minutes ?? 0, eventId }
  const body = { ...spec, roomId: target, draftId: draft?.id }
  const key = JSON.stringify(body)
  if (preview?.at !== undefined && ready && preview.key === key) {
    const { clientRequestId } = preview
    const summary = { ...spec, closed: false, closesAt: preview.at + spec.minutes * 60000, counts: options.map(() => 0) }
    return <SaveForm key="publish" view={view} title={t('预览投票', 'Poll preview')} path="/admin/polls"
      value={() => ({ ...body, clientRequestId })} done={close} cancel={() => setPreview({ key, clientRequestId })}
      label={t('确认发布', 'Confirm publication')} success={t('投票已发布到 ', 'Poll published in ') + name}>
      <div className="cm-share">
        <h3>{name}</h3><p>{audience}</p>
        <p>{duration(spec.minutes)} · {t('预计 ', 'Around ') + deadline(summary.closesAt)}</p>
        <p className="cm-meta">{t('每个账号一票，截止前可改选。', 'One vote per account. You can change your vote until the poll closes.')}</p>
      </div>
      <h3>{spec.question}</h3>
      <div className="cm-poll-options">
        {options.map(option => <div key={option}>{option}<strong>{votes(0)}</strong></div>)}
      </div>
      <Button onClick={() => setScreen(true)}><Monitor size={16} aria-hidden="true" />{t('预览大屏', 'Preview display')}</Button>
      {screen && <Screen {...summary} preview close={() => setScreen(false)} />}
    </SaveForm>
  }
  return <Modal key="edit" title={draft ? t('审阅投票草稿', 'Review poll draft') : t('群投票', 'Group poll')}
    close={close} onSubmit={event => {
      event.preventDefault()
      if (!ready) return
      setPreview({ key, at: Date.now(), clientRequestId: preview?.key === key ? preview.clientRequestId : uid() })
    }} actions={<>
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button type="submit" variant="primary" disabled={!ready}>{t('预览投票', 'Preview poll')}</Button>
    </>}>
    {draft ? <>
      <div className="cm-share"><h3>{draft.question}</h3><p>{lines}</p><p>{duration(draft.minutes)}</p></div>
      {choices.length ? <Choice name="roomId" label={t('发布到群聊', 'Publish to group')} options={choices}
        value={name ? target : undefined} change={setTarget} /> : <p>{t('请先加入群聊。', 'Join a group to publish this poll.')}</p>}
    </> : <>
      <p className="cm-meta">{t('发布到群聊 · ', 'Publish to group · ') + name}</p>
      <TextField name="question" label={t('投票题目', 'Poll question')} max={120} initial={question} change={setQuestion} />
      <TextField name="options" label={t('选项（每行一项）', 'Options (one per line)')} multiline rows={4} max={610}
        initial={lines} change={setLines} />
      <p className={lines && invalid ? 'cm-danger' : 'cm-meta'}>{t('填写 2 至 10 个不同选项，每项最多 60 个字符。',
        'Enter 2 to 10 distinct options, up to 60 characters each.')}</p>
      <Quantity label={t('投票时长（分钟）', 'Duration (minutes)')} initial={minutes} min={1} max={10080} change={setMinutes} />
      {(events.length > 0 || eventId) && <Choice name="eventId" label={t('投票资格', 'Who can vote')}
        value={eventId ? 'event:' + eventId : 'all'} change={value => setEventId(value === 'all' ? undefined : value.slice('event:'.length))} options={[
          ['all', t('能看见投票的群成员', 'Group members who can see the poll')],
          ...events.map((event): [string, string] => ['event:' + event.id, t('仅已签到 · ', 'Checked in · ') + event.title + ' · ' + dateLabel(event.start)]),
        ]} />}
    </>}
    {(!data || error) && <Loading error={error} retry={retry} />}
    {draft && activity && <p>{audience}</p>}
    {eventId && data && !activity && <p role="alert">{t('活动已不可用。', 'This event is no longer available.')}</p>}
  </Modal>
}

function ReviewDraft({ view, draft, close }: { view: PollView; draft: PollDraft; close: () => void }) {
  const { data, error, retry } = usePage<Conversation[]>(view, '/api/conversations')
  if (!data || error) return <Modal title={t('选择群聊', 'Choose a group')} close={close}>
    <Loading error={error} retry={retry} />
  </Modal>
  const groups = data.filter(room => room.kind === 'group' && room.members.some(member => member.id === view.user.id && member.kind === 'human'))
  return <PollEditor view={view} draft={draft} groups={groups} close={close} />
}

export function PollDrafts({ view }: { view: PollView }) {
  const [review, setReview] = useState<string>()
  const [discard, setDiscard] = useState<string>()
  const { data, error, retry } = usePage<PollDraft[]>({ ...view, revision: view.revision + (view.pollRevision ?? 0) },
    '/api/community/admin/poll-drafts')
  return <>
    {error && <Loading error={error} retry={retry} />}
    {data?.map(draft => <section key={draft.id} className="cm-scope cm-poll">
      <p className="cm-accent">{t('运营助手 · 投票草稿', 'Operations assistant · Poll draft')}</p>
      <h3>{draft.question}</h3>
      <p>{draft.options.join(t('、', ', '))}</p>
      <p className="cm-meta">{duration(draft.minutes)}</p>
      <div className="cm-row">
        <Button aria-label={t('审阅草稿 · ', 'Review draft · ') + draft.question} onClick={() => setReview(draft.id)}>
          {t('审阅草稿', 'Review draft')}
        </Button>
        <Button variant="ghost" aria-label={t('丢弃草稿 · ', 'Discard draft · ') + draft.question} onClick={() => setDiscard(draft.id)}>
          {t('丢弃草稿', 'Discard draft')}
        </Button>
      </div>
      {review === draft.id && <ReviewDraft view={view} draft={draft} close={() => setReview(undefined)} />}
      {discard === draft.id && <SaveForm view={view} path={'/admin/poll-drafts/' + encodeURIComponent(draft.id) + '/discard'}
        title={t('丢弃投票草稿？', 'Discard poll draft?')} label={t('确认丢弃', 'Confirm discard')} danger
        value={() => ({})} done={() => setDiscard(undefined)} success={t('草稿已丢弃', 'Draft discarded')}>
        <p>{draft.question}</p>
      </SaveForm>}
    </section>)}
  </>
}
