import { t } from '../../ui/i18n'
import { appSummary } from '../app-chat'
import type { WidgetModel } from '../widgets/types'
import type { Project, ProjectKind } from './contract'
import { projectPrompt } from './protocol'
import { NeedsApproval } from './review'
import { parseProject } from './validate'

export function readProposal(raw: string, kind: ProjectKind, previous?: Project, onSummary?: (value: string) => void): Project {
  const text = raw.trim().replace(/^\x60{3}(?:json|html|text)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i, '$1')
  if (kind === 'web' && text.startsWith('<')) {
    if (!/<\/html>\s*$/i.test(text)) throw new Error('Incomplete HTML document')
    const title = text.match(/<title>([^<]{1,80})<\/title>/i)?.[1] ?? previous?.title ?? 'Web'
    return parseProject({ format: 1, kind, title, entry: 'index.html', files: { ...previous?.files, 'index.html': text },
      tests: [], dependencies: previous?.dependencies ?? {}, functions: previous?.functions ?? {} })
  }
  const parts = text.split(/^---[ \t]+file:[ \t]*([^\r\n]+)\r?\n/gm)
  let header: Record<string, unknown>
  try {
    header = JSON.parse(parts[0].trim())
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error()
  } catch {
    throw new Error(t('工程清单缺失或 JSON 不完整。', 'Missing or incomplete project manifest.'))
  }
  const files: Record<string,string> = Object.assign(Object.create(null), previous?.files)
  if (Array.isArray(header.remove)) for (const name of header.remove) if (typeof name === 'string') delete files[name]
  if (header.files && typeof header.files === 'object' && !Array.isArray(header.files)) Object.assign(files, header.files)
  const changed = new Set<string>()
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i].trim()
    const body = parts[i + 1].trimEnd()
    if (i === parts.length - 2 && !/(?:^|\r?\n)--- end$/.test(body)) throw new Error(t('文件输出被截断。', 'Truncated file content.'))
    if (changed.has(name)) throw new Error(t('文件名重复。', 'Duplicate file name.'))
    files[name] = body.replace(/(?:^|\r?\n)--- end$/, '')
    changed.add(name)
  }
  const project = parseProject({ format: 1, kind, title: header.title ?? previous?.title, entry: header.entry ?? previous?.entry,
    files, dependencies: header.dependencies ?? previous?.dependencies ?? {}, functions: header.functions ?? previous?.functions ?? {},
    tests: header.tests ?? previous?.tests ?? [] })
  if (previous && JSON.stringify(project) === JSON.stringify(previous)) throw new Error(t('本轮未产生修改。', 'No changes were generated.'))
  if (typeof header.summary === 'string') {
    const summary = appSummary(header.summary)
    if (summary) onSummary?.(summary)
  }
  return project
}

export { NeedsApproval }

export function failureText(reason: unknown) {
  return reason instanceof Error ? reason.message.slice(0, 600) : t('工程运行失败。', 'Project failed to run.')
}

export async function developProject<T>(options: {
  model: WidgetModel
  kind: ProjectKind
  goal: string
  previous?: Project
  history: string[]
  signal: AbortSignal
  step: (text: string) => void
  progress: (characters: number) => void
  verify: (candidate: Project) => Promise<T>
}) {
  const { model, goal, kind, history, signal, step, progress, verify } = options
  let project = options.previous
  let diagnostic: string | undefined
  let completedCharacters = 0
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    step(attempt ? t('根据检查结果修复工程', 'Repairing the project') : t('编写工程文件', 'Writing project files'))
    let generating = true
    let characters = 0
    try {
      const response = await model(projectPrompt(kind, goal, project, history, diagnostic), signal, count => {
        if (signal.aborted) return
        characters = count
        progress(completedCharacters + count)
      })
      signal.throwIfAborted()
      generating = false
      let summary: string | undefined
      const candidate = readProposal(response, kind, project, value => { summary = value })
      const names = Object.keys(candidate.files).filter(name => candidate.files[name] !== project?.files[name])
      if (names.length) step(t('写入 ', 'Wrote ') + names.slice(0, 6).join(', '))
      project = candidate
      const result = await verify(candidate)
      signal.throwIfAborted()
      return { project: candidate, result, summary }
    } catch (error) {
      signal.throwIfAborted()
      const issue = failureText(error)
      if (attempt || error instanceof NeedsApproval || (generating && !/输出上限|输出过长|输出被截断|output limit|truncated|128 KiB/i.test(issue))) throw error
      diagnostic = generating ? 'The previous response was truncated. Return shorter files.' : issue
      completedCharacters += characters
      step(t('检查未通过 · ', 'Check failed · ') + diagnostic.slice(0, 180))
    }
  }
}
