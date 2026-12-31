import { lazy, Suspense, useEffect, useState } from 'react'
import { Button } from '../../ui/controls'
import { ChevronRight, FileText, Globe, LayoutDashboard, Workflow } from '../../ui/icons'
import { t } from '../../ui/i18n'
import type { WidgetHost } from '../widgets/types'
import type { ProjectKind, ProjectRecord } from './contract'
import { listProjects, subscribeProjects } from './store'
import './library.css'

const SyncShelf = lazy(async () => ({ default: (await import('./ProjectSync')).SyncShelf }))

export const projectKey = (id: string) => 'project:' + id
export const projectId = (key: string) => key.startsWith('project:') ? key.slice(8) : undefined
export function kindName(kind: ProjectKind) {
  if (kind === 'plugin') return t('自定义插件', 'Custom plugin')
  if (kind === 'react') return t('React 工程', 'React project')
  return t('网页应用', 'Web app')
}

function summary(record: ProjectRecord) {
  const current = record.versions.at(-1)
  const project = current?.project ?? record.draft
  return { id: record.id, title: project.title, kind: project.kind, version: current?.number,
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
        if (current === tick) setResult({ owner: scope, records: [], error: t('无法读取本机工程。', 'Could not read local projects.') })
      })
    }
    const unsubscribe = subscribeProjects(scope, refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => { tick++; unsubscribe(); window.removeEventListener('focus', refresh) }
  }, [scope])
  return result?.owner === scope ? result : { records: [], error: undefined }
}

export function ProjectShelf({ records, onCreate, open, host }: {
  host?: WidgetHost & { projectSync?: boolean }
  records: Summary[]
  onCreate: (kind: ProjectKind) => void
  open: (id: string, edit: boolean) => void
}) {
  const options = [
    { kind: 'web', Icon: Globe, detail: t('HTML、CSS 和 JavaScript', 'HTML, CSS and JavaScript') },
    { kind: 'react', Icon: LayoutDashboard, detail: t('多文件 TSX 和 npm 依赖', 'Multi-file TSX and npm') },
    { kind: 'plugin', Icon: Workflow, detail: t('供其他应用调用的本机工具', 'Local tools for your apps') },
  ] as const
  return <>
    <h2>{t('新建工程', 'New project')}</h2>
    <div className="project-choices">
      {options.map(({kind, Icon, detail}) => <Button key={kind} variant="plain" aria-label={kindName(kind)} onClick={() => onCreate(kind)}>
        <Icon /><strong>{kindName(kind)}</strong><small>{detail}</small>
      </Button>)}
    </div>
    {host?.projectSync && <Suspense><SyncShelf key={host.scope} host={host} ids={records.map(item => item.id)} open={open} /></Suspense>}
    {!!records.length && <h2>{t('我的工程', 'My projects')}</h2>}
    {records.map(record => {
      const { title, version } = record
      return <div className="project-list-row" key={record.id}>
        <Button variant="plain" className="local-row" onClick={() => open(record.id, !version)}
          aria-label={(version ? t('打开应用 ', 'Open app ') : t('继续开发 ', 'Edit draft ')) + title}>
          <FileText /><span><strong>{title}</strong><small>{kindName(record.kind)} · {version ? 'v' + version : t('本机草稿', 'Local draft')}</small></span>
          <ChevronRight />
        </Button>
        {version && <Button variant="ghost" aria-label={t('编辑工程 ', 'Edit project ') + title}
          onClick={() => open(record.id, true)}>{t('编辑', 'Edit')}</Button>}
      </div>
    })}
  </>
}
