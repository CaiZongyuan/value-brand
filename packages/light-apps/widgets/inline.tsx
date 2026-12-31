import { lazy, Suspense, useMemo, useState } from 'react'
import type { LocalAppIntent } from '../../client-runtime/draft'
import { Button } from '../../ui/controls'
import { t } from '../../ui/i18n'
import { inlineIntent } from '../guidance'
import { explicitProjectKind } from '../projects/protocol'
import { appRequest } from './client'
import { build, message } from './inline-development'
import { getWidget, newId } from './store'
import { forgetTopic, hasTopic, openDevelopment } from './topics'
import { widgetLimits, type WidgetHost } from './types'
import './inline.css'

const InlineApp = lazy(async () => ({ default: (await import('./InlineApp')).InlineApp }))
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
    if (typeof link?.id === 'string' && ['create', 'revise', 'use'].includes(link.kind)) return link
  } catch { /* A remote message can outlive its local attachment. */ }
}

export async function discardInlineApps(scope: string, room?: string) {
  const start = prefix + JSON.stringify(room === undefined ? [scope] : [scope, room]).slice(0, -1) + ','
  const keys = Object.keys(localStorage).filter(key => key.startsWith(start))
  for (const key of keys) {
    const link = readLink(key)
    if (link?.kind === 'create' && !(await getWidget(scope, link.id))) forgetTopic(scope, link.id)
    localStorage.removeItem(key)
  }
}

export function appAction(text: string, current?: string, mode: 'instance' | 'personal' = 'instance'): { editor?: string; intent?: LocalAppIntent } {
  const prompt = text.trim()
  const editor = appRequest(prompt)
  if (/^\/(?:app|web|react|plugin)\b/i.test(prompt) || explicitProjectKind(prompt)) return { editor }
  const kind = inlineIntent(prompt, mode === 'instance' && editor !== undefined, !!current)
  if (!kind) return { editor }
  if (prompt.length > widgetLimits.request) return { editor: prompt }
  return { intent: { id: kind === 'create' ? newId() : current!, kind }, editor: prompt }
}

export function useInlineApps(host: WidgetHost | undefined, room: string, sources?: Source[]) {
  const scope = host?.scope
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

  function update(key: string, link: InlineLink) {
    localStorage.setItem(key, JSON.stringify(link))
    refresh(value => value + 1)
  }

  async function accept(source: Source, intent: LocalAppIntent, request: string, recovered = false) {
    if (!host || !scope) return
    const key = keyFor(scope, room, source)
    setError('')
    select(undefined)
    try {
      if (readLink(key)) return
      if (intent.kind === 'create') {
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
    if (active !== source.id) return <Button className="inline-hint" onClick={() => select(source.id)}>
      {t('在这里打开应用', 'Open app here')}</Button>
    return <Suspense fallback={<p role="status">{t('正在打开…', 'Opening…')}</p>}>
      <InlineApp key={key + (link.status === 'entered' ? ':entered' : '')} host={host} request={request} link={link}
        open={() => open(link.id)} update={next => update(key, next)} />
    </Suspense>
  }
  return { current, accept, reply, error }
}
