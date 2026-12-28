import { lazy, Suspense, useEffect, useState } from 'react'
import type { Api, Message } from '../contracts'
import type { RunInsights } from '../contracts/agent'
import { Button, IconButton, Modal } from '../ui/controls'
import { ArrowLeft, ArrowRight } from '../ui/icons'
import { getLocale, t } from '../ui/i18n'
import { count } from './format'
import { isQueued } from './tools'

const RunReport = lazy(() => import('./RunReport'))

type RunMessage = Pick<Message, 'status' | 'createdAt'> & { runId: string }
type Props = { api: Api; runs: RunMessage[]; selected: string; select: (id?: string) => void }

export function conversationRuns(messages: Map<string, Message>, userId: string, group: boolean) {
  const runs = new Map<string, RunMessage>()
  let lastRun: string | undefined
  for (const message of messages.values()) {
    const { id, runId, sender, replyTo, status, createdAt } = message
    if (!runId || sender.kind !== 'agent' || isQueued(message)) continue
    // A collaboration's second reply points to the first assistant's reply.
    if (group && (!replyTo || (messages.get(replyTo)?.sender.id !== userId && !runs.has(replyTo)))) continue
    runs.set(id, { runId, status, createdAt })
    if (status !== 'streaming') lastRun = runId
  }
  return { runs, lastRun }
}

function RunRecord({ api, message }: { api: Api; message: RunMessage }) {
  const [record, setRecord] = useState<RunInsights | null>()
  const [attempt, retry] = useState(0)
  const { runId, status } = message
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data = await api<RunInsights>('/api/agent/runs/' + encodeURIComponent(runId))
        if (!active) return
        if (data.runId !== runId) return setRecord(null)
        setRecord(data)
        if (data.status === 'running') timer = setTimeout(poll, 2000)
      } catch {
        if (active) setRecord(null)
      }
    }
    function poll() {
      if (document.hidden) timer = setTimeout(poll, 2000)
      else void load()
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [api, runId, status, attempt])
  if (record === null) return (
    <div className="vb-agent-pair">
      <p role="alert" className="vb-error">{t('暂时无法查看这次调用', 'Run details unavailable')}</p>
      <Button onClick={() => { setRecord(undefined); retry(attempt + 1) }}>{t('重试', 'Retry')}</Button>
    </div>
  )
  const loading = <p role="status">{t('正在读取调用记录…', 'Loading run…')}</p>
  if (!record) return loading
  return <Suspense fallback={loading}><RunReport run={record} /></Suspense>
}

export function RunHistory({ api, runs, selected, select }: Props) {
  const index = runs.findIndex(message => message.runId === selected)
  const message = runs[index]
  if (!message) return null
  const date = new Date(message.createdAt)
  return (
    <Modal title={t('调用详情', 'Run details')} onClose={() => select()}>
      <div className="vb-agent-panel">
        <div className="vb-agent-pair vb-run-nav">
          <IconButton aria-label={t('较早一次', 'Previous run')} disabled={index === 0}
            onClick={() => select(runs[index - 1].runId)}><ArrowLeft /></IconButton>
          <time dateTime={date.toISOString()} aria-live="polite">
            {date.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })}
            {' · ' + count(index + 1) + ' / ' + count(runs.length)}
          </time>
          <IconButton aria-label={t('较新一次', 'Next run')} disabled={index === runs.length - 1}
            onClick={() => select(runs[index + 1].runId)}><ArrowRight /></IconButton>
        </div>
        <RunRecord key={selected} api={api} message={message} />
      </div>
    </Modal>
  )
}
