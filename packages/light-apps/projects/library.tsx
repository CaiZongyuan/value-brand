import { lazy, Suspense, useEffect, useState } from 'react'
import { t } from '../../ui/i18n'
import type { Widget, WidgetHost } from '../widgets/types'
import type { ProjectRecord } from './contract'
import { listProjects, subscribeProjects } from './store'

const SyncShelf = lazy(async () => ({ default: (await import('./ProjectSync')).SyncShelf }))

export const projectKey = (id: string) => 'project:' + id
export const projectId = (key: string) => key.startsWith('project:') ? key.slice(8) : undefined

function summary(record: ProjectRecord) {
  const current = record.versions.at(-1)
  const project = current?.project ?? record.draft
  return { id: record.id, title: project.title, version: current?.number,
    draftTitle: record.draft.title, updatedAt: record.updatedAt, working: record.turns.at(-1)?.status === 'running' }
}
type Summary = ReturnType<typeof summary>

export function useProjects(scope: string) {
  const [result, setResult] = useState<{ owner: string; records: Summary[]; error?: string }>()
  useEffect(() => {
    let tick = 0
    const refresh = () => {
      const current = ++tick
      void listProjects(scope).then(records => {
        if (current === tick) setResult({ owner: scope, records: records.map(summary) })
      }, () => {
        if (current === tick) setResult({ owner: scope, records: [], error: t('无法读取本机应用。', 'Could not read local apps.') })
      })
    }
    const unsubscribe = subscribeProjects(scope, refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => { tick++; unsubscribe(); window.removeEventListener('focus', refresh) }
  }, [scope])
  return result?.owner === scope ? result : { records: [], error: undefined }
}

export function ProjectShelf({ host, records, open, widgets, openWidget }: {
  host: WidgetHost
  records: Summary[]
  open: (id: string, edit: boolean) => void
  widgets?: Widget[]
  openWidget?: (widget: Widget) => void
}) {
  if (!host.projectSync) return null
  return <Suspense><SyncShelf key={host.scope} host={host} ids={records.map(item => item.id)} open={open}
    widgets={widgets} openWidget={openWidget} /></Suspense>
}
