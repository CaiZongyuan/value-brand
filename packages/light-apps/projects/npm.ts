import { projectLimits, type PackageLock } from './contract.ts'
import satisfies from 'semver/functions/satisfies.js'
import { version as reactVersion } from 'react'
import { readLimited, unpackPackage } from './npm-archive.ts'
import { readArchive, saveArchive, type Archive } from './npm-cache.ts'

export type PackageSource = { entry: string; files: Record<string, string>; version: string; integrity: string }

type Options = { signal: AbortSignal; allowDownload: boolean; lock?: PackageLock }
type PackageId = { name: string; version: string; integrity?: string }

const registry = 'https://registry.npmjs.org/'
const archiveLimit = 2 * 1024 * 1024
const hostPackages = new Set(['react', 'react-dom'])
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const installHooks = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']

function validIntegrity(value: unknown): value is string {
  return typeof value === 'string'
    && /^(sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)$/.test(value)
}

function packageIds(dependencies: Record<string, string>, lock?: PackageLock) {
  const entries = Object.entries(dependencies)
  if (entries.length > projectLimits.dependencies) throw new Error('npm 依赖数量超过限制。')
  const ids: PackageId[] = []
  for (const [name, version] of entries) {
    if (hostPackages.has(name)) continue
    if (name.length > 214 || !packageName.test(name)) throw new Error('请填写有效的 npm 包名。')
    const match = typeof version === 'string' && version.length <= 128 && exactVersion.exec(version)
    if (!match || match[4]?.split('.').some(tag => /^0\d+$/.test(tag))) {
      throw new Error(name + ' 需要精确版本号，例如 1.2.3。')
    }
    const pin = lock && Object.hasOwn(lock, name) ? lock[name] : undefined
    if (lock && (pin?.version !== version || !validIntegrity(pin.integrity))) {
      throw new Error(name + ' 缺少匹配的锁定版本或完整性校验值。')
    }
    ids.push({ name, version, integrity: pin?.integrity })
  }
  return ids
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('包信息格式无效。')
  return value as Record<string, unknown>
}

function parseManifest(text: string) {
  let manifest: Record<string, unknown>
  try {
    manifest = object(JSON.parse(text))
  } catch (cause) {
    throw new Error('缺少有效的 npm 包信息或 package.json。', { cause })
  }
  const scripts = object(manifest.scripts ?? {})
  if (manifest.hasInstallScript || manifest.gypfile || installHooks.some(hook => Object.hasOwn(scripts, hook))) {
    throw new Error('不支持安装脚本或原生模块。')
  }
  return manifest
}

function checkManifest(manifest: Record<string, unknown>, id: PackageId, declared: Map<string, string>) {
  if (manifest.name !== id.name || manifest.version !== id.version) throw new Error('包名或版本与声明不符。')
  for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(object(manifest[key] ?? {}))) {
      const version = hostPackages.has(name) ? reactVersion : declared.get(name)
      if (!version) throw new Error('请显式声明子依赖 ' + name + ' 的精确版本。')
      if (typeof spec !== 'string' || spec.length > 512 || !satisfies(version, spec)) {
        throw new Error('子依赖 ' + name + ' 的来源或版本与声明不符。')
      }
    }
  }
}

function exportTarget(value: unknown, depth = 0): string | undefined {
  if (depth > 12) throw new Error('入口条件嵌套过深。')
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return
  const conditions = Array.isArray(value) ? value : exportConditions(object(value))
  for (const condition of conditions) {
    const path = exportTarget(condition, depth + 1)
    if (path) return path
  }
}

function exportConditions(targets: Record<string, unknown>) {
  if (Object.hasOwn(targets, '.')) return [targets['.']]
  return [targets.browser, targets.import, targets.module, targets.default, targets.require]
}

function entryPath(manifest: Record<string, unknown>, files: Record<string, string>) {
  const browser = manifest.browser
  const path = exportTarget(manifest.exports) ?? (typeof browser === 'string' ? browser : undefined)
    ?? manifest.module ?? manifest.main ?? 'index'
  if (typeof path !== 'string') throw new Error('包入口格式无效。')
  const relative = path.replace(/^\.\//, '')
  const mapped = browser && typeof browser === 'object' ? object(browser)['./' + relative] : undefined
  if (mapped === false) throw new Error('该包禁用了浏览器入口。')
  const entry = typeof mapped === 'string' ? mapped.replace(/^\.\//, '') : relative
  if (Object.hasOwn(files, entry)) return entry
  for (const base of [entry, entry + '/index']) {
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.css']) {
      if (Object.hasOwn(files, base + ext)) return base + ext
    }
  }
  throw new Error('找不到可用的浏览器入口。')
}

async function download(url: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  let response: Response
  try {
    response = await fetch(url, {
      signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
    })
  } catch (cause) {
    throw new Error('无法从 npm 官方仓库直接下载，请检查网络后重试。', { cause })
  }
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel()
    throw new Error('npm 官方仓库下载失败（HTTP ' + response.status + '）。')
  }
  return readLimited(response.body, limit, signal)
}

async function verified(archive: Archive, expected?: string) {
  if (expected && archive.integrity !== expected) return false
  if (!validIntegrity(archive.integrity) || !(archive.bytes instanceof Uint8Array) || archive.bytes.length > archiveLimit) return false
  const [algorithm, expectedHash] = archive.integrity.split('-')
  const hash = await crypto.subtle.digest(algorithm.replace('sha', 'SHA-'), archive.bytes)
  return expectedHash === btoa(String.fromCharCode(...new Uint8Array(hash)))
}

async function fetchArchive(id: PackageId, declared: Map<string, string>, signal: AbortSignal): Promise<Archive> {
  const { name, version } = id
  const metadata = await download(registry + name.replace('/', '%2F') + '/' + version, 256 * 1024, signal)
  const manifest = parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(metadata))
  checkManifest(manifest, id, declared)
  const { tarball, integrity } = object(manifest.dist)
  const url = registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
  if (tarball !== url) throw new Error('仅支持 npm 官方仓库的标准压缩包地址。')
  if (!validIntegrity(integrity) || (id.integrity && id.integrity !== integrity)) {
    throw new Error('缺少有效的完整性校验值或与锁定值不符。')
  }
  const archive = { integrity, bytes: await download(url, archiveLimit, signal) }
  if (!await verified(archive)) throw new Error('压缩包完整性校验失败。')
  return archive
}

export async function loadPackages(
  dependencies: Record<string, string>, { signal, allowDownload, lock }: Options,
): Promise<Record<string, PackageSource>> {
  signal.throwIfAborted()
  const ids = packageIds(dependencies, lock)
  const declared = new Map(ids.map(({ name, version }) => [name, version]))
  const sources: Record<string, PackageSource> = Object.create(null)
  const budget = { entries: 4096, bytes: 24 * 1024 * 1024 }
  for (const id of ids) {
    const { name, version } = id
    try {
      const cached = await readArchive(name, version, id.integrity, signal)
      const hit = cached && await verified(cached, id.integrity)
      if (!hit && allowDownload !== true) throw new Error('缺少已验证的本机缓存，请先确认下载。')
      const archive = hit ? cached : await fetchArchive(id, declared, signal)
      signal.throwIfAborted()
      const files = await unpackPackage(archive.bytes, budget, signal)
      const manifest = parseManifest(files['package.json'])
      for (const path of Object.keys(files)) {
        if (path.endsWith('/package.json')) parseManifest(files[path])
      }
      checkManifest(manifest, id, declared)
      const entry = entryPath(manifest, files)
      if (!hit) await saveArchive(name, version, archive, signal)
      signal.throwIfAborted()
      sources[name] = { entry, files, version, integrity: archive.integrity }
    } catch (cause) {
      signal.throwIfAborted()
      const message = cause instanceof Error ? cause.message : '加载失败。'
      throw new Error(name + '@' + version + '：' + message, { cause })
    }
  }
  return sources
}
