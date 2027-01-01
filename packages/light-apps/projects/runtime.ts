import { t } from '../../ui/i18n'
import type { BuildResult, FrameOptions, PackageLock, Project, ProjectCall, ProjectData } from './contract'
import { createPreviewData } from './data'
import { loadPackages, type PackageSource } from './npm'
import { compileProject } from './compiler'
import { runLocalFunction } from './functions'
import { parseProject } from './validate'
import type { Approve } from './review'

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

export async function buildProject(
  project: Project,
  lock: PackageLock | undefined,
  approve: Approve,
  signal: AbortSignal,
  options?: { externalizeReact?: boolean },
): Promise<BuildResult> {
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
  const externalizeReact = options?.externalizeReact ?? (project.kind === 'react')
  const built = await compileProject(project, { signal, packages, externalizeReact })
  for (const [name, { version, integrity }] of Object.entries(packages)) built.lock[name] = { version, integrity }
  return built
}

export function isolatedCalls(project: Project, signal: AbortSignal, onWrite?: (data: ProjectData) => void, initial?: ProjectData) {
  const data = createPreviewData(onWrite, initial)
  return async (call: ProjectCall) => {
    signal.throwIfAborted()
    const [name, input] = call.args
    if (call.op === 'plugin' || call.op === 'app.plugin.invoke') return t('预览模拟结果', 'Simulated preview result')
    if (call.op !== 'server' && call.op !== 'app.action.invoke') return data.call(call)
    if (typeof name !== 'string') throw new Error('Invalid function name')
    const output = await runLocalFunction(projectFunction(project, name), input ?? null, data.functionState(name), signal)
    signal.throwIfAborted()
    data.saveFunction(name, output.db)
    return output.result
  }
}

export function projectTheme(): FrameOptions['theme'] {
  const { scene, theme } = document.documentElement.dataset
  return scene ? (scene === 'night' ? 'dark' : 'light') : (theme === 'dark' ? 'dark' : 'light')
}
