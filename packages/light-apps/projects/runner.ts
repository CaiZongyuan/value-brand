import { t } from '../../ui/i18n'
import type { AppFrame, PackageLock, Project, ProjectRecord } from './contract'
import { runLocalFunction } from './functions'
import { mountFrame } from './frame'
import { parseProject } from './validate'
import { failureText } from './developer'
import type { Approve, CheckedProject } from './review'
import { buildProject, entrySource, isolatedCalls, projectTheme } from './runtime'

export { denied, type Approve, type CheckedProject, type Review } from './review'
export { builtIns, buildProject, entrySource, isolatedCalls, projectFunction, projectTheme } from './runtime'

export function matchingLock(record: ProjectRecord, project: Project) {
  return record.versions.findLast(version => Object.entries(project.dependencies).every(([name, value]) =>
    Object.hasOwn(version.lock, name) && version.lock[name].version === value))?.lock
}

export async function checkProject(project: Project, previous: PackageLock | undefined, signal: AbortSignal, approve: Approve,
  step: (text: string) => void): Promise<CheckedProject> {
  step(t('校验工程与依赖', 'Checking project and dependencies'))
  const validated = parseProject(project)
  if (validated.kind === 'plugin') {
    if (Object.keys(validated.dependencies).length || Object.keys(validated.functions).length || validated.tests.length) {
      throw new Error(t('本地插件使用独立的 JS 入口，请移除网页依赖、函数绑定和页面测试。', 'A local plugin needs a standalone JS entry without web dependencies, function bindings or DOM tests.'))
    }
    step(t('在独立虚拟机中试运行插件', 'Testing plugin in isolation'))
    const result = await runLocalFunction(entrySource(validated), {}, {}, signal)
    step(t('插件执行完成', 'Plugin ran successfully'))
    return { project: validated, build: { html: '', lock: {} }, overview: JSON.stringify(result.result).slice(0, 400) }
  }
  step(validated.kind === 'react' ? t('编译 TSX 和本地模块', 'Compiling TSX and modules') : t('打包网页资源', 'Bundling web assets'))
  const build = await buildProject(validated, previous, approve, signal)
  signal.throwIfAborted()
  const test = new AbortController()
  const lifetime = AbortSignal.any([signal, test.signal, AbortSignal.timeout(25000)])
  const holder = document.createElement('div')
  holder.className = 'project-probe'
  holder.inert = true
  document.body.append(holder)
  let frame: AppFrame | undefined
  let error: string | undefined
  let overview = ''
  try {
    step(t('启动隔离页面', 'Starting sandbox'))
    frame = await mountFrame(holder, { html: build.html, theme: projectTheme(), preview: true, signal: lifetime,
      onCall: isolatedCalls(validated, lifetime), onError: issue => { error ??= issue } })
    overview = await frame.inspect()
    if (error) throw new Error(error)
    step(t('读取预览页面', 'Inspected preview'))
    for (const action of validated.tests) {
      lifetime.throwIfAborted()
      const label = action.action === 'click' ? t('点击', 'Click') : action.action === 'fill' ? t('填写', 'Fill') : t('检查文字', 'Check text')
      step(label + ' · ' + action.selector.slice(0, 100))
      await frame.act(action)
      if (error) throw new Error(error)
    }
    await frame.inspect()
    lifetime.throwIfAborted()
    if (error) throw new Error(error)
    step(t('预览检查通过', 'Preview checks passed'))
    return { project: validated, build, overview: overview.slice(0, 1500) }
  } catch (reason) {
    signal.throwIfAborted()
    const snapshot = frame && !lifetime.aborted ? await frame.inspect().catch(() => overview) : overview
    throw new Error((error || failureText(reason)).slice(0, 300) + (snapshot ? '\n' + snapshot.slice(0, 300) : ''))
  } finally {
    test.abort()
    frame?.destroy()
    holder.remove()
  }
}
