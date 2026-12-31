import { t } from '../../ui/i18n'
import type { AppFrame, BuildResult, FrameOptions, PackageLock, Project, ProjectCall, ProjectData, ProjectRecord } from './contract'
import { createProjectData } from './data'
import { loadPackages, type PackageSource } from './npm'
import { compileProject } from './compiler'
import { runLocalFunction } from './functions'
import { mountFrame } from './frame'
import { parseProject } from './validate'
import { failureText, NeedsApproval } from './developer'

export type Review = {
  title: string
  detail: string
  content: string
  source?: string
}
export type Approve = (request: Review, signal: AbortSignal) => Promise<void>
export type CheckedProject = { project: Project; build: BuildResult; overview: string }
export const builtIns = new Set(['agent', 'calendar', 'device', 'web', 'mcp'])

export function entrySource(project: Project) {
  return project.files[project.entry]
}

export function projectFunction(project: Project, name: string) {
  if (Object.hasOwn(project.functions, name)) {
    const file = project.functions[name]
    if (Object.hasOwn(project.files, file)) return project.files[file]
  }
  throw new Error(t('工程没有声明这个函数。', 'This function is not in the project manifest.'))
}

export async function buildProject(project: Project, lock: PackageLock | undefined, approve: Approve, signal: AbortSignal): Promise<BuildResult> {
  parseProject(project)
  signal.throwIfAborted()
  if (project.kind === 'plugin') return { html: '', lock: {} }
  const entries = Object.entries(project.dependencies)
  if (entries.some(([name]) => name === 'react' || name === 'react-dom')) {
    throw new Error(t('React 和 ReactDOM 已内置，请从依赖清单中移除。', 'React and ReactDOM are built in. Remove them from dependencies.'))
  }
  const installed: PackageLock = {}
  for (const [name, version] of entries) {
    if (lock && Object.hasOwn(lock, name) && lock[name].version === version) installed[name] = lock[name]
  }
  const needsInstall = entries.some(([name]) => !Object.hasOwn(installed, name))
  let packages: Record<string, PackageSource> = {}
  if (entries.length) {
    const confirm = async () => {
      await approve({
        title: t('安装工程依赖？', 'Install dependencies?'),
        detail: t('向 registry.npmjs.org 查询并下载下列版本。包代码在应用沙箱内运行。',
          'Request these versions from registry.npmjs.org. The packages run inside the app sandbox.'),
        content: entries.map(([name, version]) => name + '@' + version).join('\n'),
      }, signal)
      signal.throwIfAborted()
      const packages = await loadPackages(project.dependencies, { signal, allowDownload: true, lock: needsInstall ? undefined : installed })
      for (const [name, pin] of Object.entries(installed)) {
        if (packages[name]?.integrity !== pin.integrity) throw new Error(t('依赖与锁定版本不符。', 'Dependency integrity changed.'))
      }
      return packages
    }
    if (needsInstall) packages = await confirm()
    else {
      try { packages = await loadPackages(project.dependencies, { signal, allowDownload: false, lock: installed }) }
      catch {
        signal.throwIfAborted()
        packages = await confirm()
      }
    }
  }
  const built = await compileProject(project, { signal, packages })
  for (const [name, { version, integrity }] of Object.entries(packages)) built.lock[name] = { version, integrity }
  return built
}

export function isolatedCalls(project: Project, signal: AbortSignal, onWrite?: (data: ProjectData) => void) {
  const data = createProjectData('preview', 'preview', true, onWrite)
  const states = new Map<string, Record<string, unknown>>()
  return async (call: ProjectCall) => {
    signal.throwIfAborted()
    const [name, input] = call.args
    if (call.op === 'plugin') return t('预览模拟结果', 'Simulated preview result')
    if (call.op !== 'server') return data(call)
    if (typeof name !== 'string') throw new Error('Invalid function name')
    const output = await runLocalFunction(projectFunction(project, name), input ?? null, states.get(name) ?? {}, signal)
    states.set(name, output.db)
    return output.result
  }
}

export function projectTheme(): FrameOptions['theme'] {
  const { scene, theme } = document.documentElement.dataset
  return scene ? (scene === 'night' ? 'dark' : 'light') : (theme === 'dark' ? 'dark' : 'light')
}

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

export function denied() {
  return new NeedsApproval(t('已取消授权。', 'Permission declined.'))
}
