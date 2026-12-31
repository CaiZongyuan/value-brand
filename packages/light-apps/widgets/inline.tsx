import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { LocalAppIntent } from '../../client-runtime/draft'
import { Button } from '../../ui/controls'
import { t } from '../../ui/i18n'
import { appIntent, expenseCommand } from '../guidance'
import { appSummary } from '../app-chat'
import { useApprovals } from '../projects/approvals'
import { projectId, projectKey } from '../projects/library'
import { appKind } from '../projects/protocol'
import { emptyProject, openSession } from '../projects/session'
import { deleteProject, getProject, saveProject } from '../projects/store'
import { appRequest } from './client'
import { build, message } from './inline-development'
import { getWidget, newId } from './store'
import { forgetTopic, hasTopic, openDevelopment } from './topics'
import { widgetLimits, type WidgetHost } from './types'
import './inline.css'

const InlineApp = lazy(async () => ({ default: (await import('./InlineApp')).InlineApp }))
const InlineProject = lazy(async () => ({ default: (await import('../projects/InlineProject')).InlineProject }))
const prefix = 'fioly.inline:'
type Source = { id: string; version?: number; localApp?: boolean }
export type InlineLink = LocalAppIntent & { status?: 'ask' | 'declined' | 'entered' | 'manual' }

function keyFor(scope: string, room: string, source: Source) {
  return prefix + JSON.stringify([scope, room, source.id, source.version ?? 1])
}

function readLink(key: string): InlineLink | undefined {
  try {
    const raw = localStorage.getItem(key)
    const link = raw && JSON.parse(raw)
    if (typeof link?.id === 'string' && link.id && ['create', 'revise', 'use', 'ask'].includes(link.kind)) return link
  } catch { /* A remote message can outlive its local attachment. */ }
}

export async function discardInlineApps(scope: string, room?: string) {
  const start = prefix + JSON.stringify(room === undefined ? [scope] : [scope, room]).slice(0, -1) + ','
  const keys = Object.keys(localStorage).filter(key => key.startsWith(start))
  for (const key of keys) {
    const link = readLink(key)
    if (link?.kind === 'create') {
      const id = projectId(link.id)
      if (id) {
        const record = await getProject(scope, id)
        if (record && !record.versions.length) {
          const session = openSession(scope, record)
          session.stop()
          await session.flush()
          const latest = await getProject(scope, id)
          if (latest && !latest.versions.length) await deleteProject(scope, latest)
        }
      } else if (!(await getWidget(scope, link.id))) forgetTopic(scope, link.id)
    }
    localStorage.removeItem(key)
  }
}

export function appAction(text: string, current?: string): { editor?: string; intent?: LocalAppIntent } {
  const prompt = text.trim()
  if (prompt.startsWith('/')) return { editor: appRequest(prompt) }
  const kind = appIntent(prompt, !!current)
  if (!kind) return {}
  if (prompt.length > widgetLimits.request) return { editor: prompt }
  if (kind !== 'create') return current ? { intent: { id: current, kind } } : {}
  const id = newId()
  return { intent: { id: appKind(prompt) ? projectKey(id) : id, kind }, editor: prompt }
}

type PastReply = { request: string; answer?: string; summary?: string }

// Read only the turns for the local apps referenced by this chat. One live preview is enough.
function usePastReplies(scope: string | undefined, links: Map<string, InlineLink>, active?: string) {
  const [result, setResult] = useState<{ scope: string; replies: Map<string, PastReply[]> }>()
  const ids = new Set<string>()
  for (const [source, link] of links) {
    if (source !== active && link.kind !== 'use' && !link.status) ids.add(link.id)
  }
  const key = JSON.stringify([...ids])
  useEffect(() => {
    if (!scope || !ids.size) return
    let ignore = false
    const replies = new Map<string, PastReply[]>()
    void Promise.allSettled([...ids].map(async id => {
      const project = projectId(id)
      if (project) replies.set(id, (await getProject(scope, project))?.turns ?? [])
      else if (hasTopic(scope, id)) replies.set(id, openDevelopment(scope, undefined, id).topic.turns)
    })).then(() => { if (!ignore) setResult({ scope, replies }) })
    return () => { ignore = true }
  }, [scope, key, active])
  if (result && result.scope === scope) return result.replies
}

export function useInlineApps(host: WidgetHost | undefined, room: string, sources?: Source[]) {
  const scope = host?.scope
  const approval = useApprovals()
  const [revision, refresh] = useState(0)
  const [selected, select] = useState<string>()
  const [error, setError] = useState('')
  const links = useMemo(() => {
    const linked = new Map<string, InlineLink>()
    if (scope) for (const source of sources ?? []) {
      if (!source.localApp) continue
      const link = readLink(keyFor(scope, room, source))
      if (link) linked.set(source.id, link)
    }
    return linked
  }, [scope, room, sources, revision])
  const active = selected && links.has(selected) ? selected : Array.from(links.keys()).at(-1)
  const current = active ? links.get(active)?.id : undefined
  const previous = usePastReplies(scope, links, active)

  function update(key: string, link: InlineLink) {
    localStorage.setItem(key, JSON.stringify(link))
    refresh(value => value + 1)
  }

  function supports(intent: LocalAppIntent) {
    if (intent.kind === 'use') return !!host
    if (intent.kind === 'ask') return !!host?.model
    return projectId(intent.id) ? !!host?.projectDeveloper : !!host?.develop
  }

  async function accept(source: Source, intent: LocalAppIntent, request: string, recovered = false) {
    if (!host || !scope) return
    const key = keyFor(scope, room, source)
    setError('')
    select(undefined)
    try {
      if (readLink(key)) return
      const id = projectId(intent.id)
      if (id && intent.kind === 'create') {
        const project = await getProject(scope, id)
        if (project) {
          if (recovered) update(key, project.turns.length ? intent : { ...intent, status: 'ask' })
          return
        }
        const draft = emptyProject(appKind(request) ?? 'web', request)
        const saved = await saveProject(scope, { ...draft, id })
        if (recovered || !host.projectDeveloper) update(key, { ...intent, status: 'ask' })
        else {
          update(key, intent)
          void openSession(scope, saved).run(approval.approve, { model: host.projectDeveloper })
        }
      } else if (intent.kind === 'create') {
        if (hasTopic(scope, intent.id)) return
        const session = openDevelopment(scope, undefined, intent.id, request)
        session.save({ origin: key })
        session.checkCurrent()
        if (recovered || !host.develop) update(key, { ...intent, status: 'ask' })
        else {
          update(key, intent)
          void build(session, host.develop, request)
        }
      } else if (intent.kind === 'use') {
        if (id || !expenseCommand.test(request.trim())) return update(key, intent)
        update(key, { ...intent, status: 'manual' })
        if (recovered) return
        const { recordExpense } = await import('./inline-usage')
        if (await recordExpense(scope, intent.id, request) && readLink(key)) update(key, { ...intent, status: 'entered' })
      } else update(key, { ...intent, status: 'ask' })
    } catch (reason) { setError(message(reason)) }
  }

  function reply(source: Source, request: string, open: (id: string) => void) {
    if (!source.localApp || !host || !scope) return null
    const link = links.get(source.id)
    if (!link) return <p className="inline-hint">{t('应用和记录保存在制作它的设备上。', 'Open this app on the device where you created it.')}</p>
    const key = keyFor(scope, room, source)
    if (active !== source.id) {
      const turn = !link.status && link.kind !== 'use' ? previous?.get(link.id)?.findLast(item => item.request === request.trim()) : undefined
      const text = turn?.answer || appSummary(turn?.summary)
      return <>
        {text && <p className="vb-plain" dir="auto">{text}</p>}
        {link.status === 'entered' && <p>{t('已记入本机账本。', 'Recorded in your local ledger.')}</p>}
        {(!text || link.kind === 'create') && <Button className="inline-hint" onClick={() => select(source.id)}>
          {t('在这里打开应用', 'Open app here')}</Button>}
      </>
    }
    const id = projectId(link.id)
    const view = () => open(link.id)
    return <Suspense fallback={<p role="status">{t('正在打开…', 'Opening…')}</p>}>
      {id ? <InlineProject key={key} id={id} host={host} request={request} action={link.kind}
        pending={link.status === 'ask'} open={view}
        resolve={accepted => update(key, { ...link, status: accepted ? undefined : 'declined' })} />
        : <InlineApp key={key + (link.status === 'entered' ? ':entered' : '')} host={host} request={request} link={link}
          open={view} update={next => update(key, next)} />}
    </Suspense>
  }
  return { current, accept, reply, error, supports, modal: approval.modal }
}
