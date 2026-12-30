import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { NsisUpdater } from 'electron-updater'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { UpdateStatus } from '../contracts/updates'
import vivian from '../../products/vivian.json'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../../apps/desktop/update.cjs', import.meta.url), 'utf8')
const sha512 = Buffer.alloc(64).toString('base64')
const file = (url: string) => ({ url, sha512 })
const installer = (version: string) => file('Vivian-Windows-x64-v' + version + '.exe')
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const updatePublicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
function entry(tag: string, name: string) {
  return { tag_name: tag, prerelease: tag.includes('-beta'), assets: [{ name }, { name: name + '.sig' }] }
}
const flush = () => vi.advanceTimersByTimeAsync(0)
type Invoke = (event: object, action: unknown, enabled?: unknown) => UpdateStatus

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function desktop({
  current = '1.0.0', platform = 'win32', arch = 'x64', env = {}, packaged = true,
  metadata = true, automatic = false, missingModule = false, publisher = 'Vivian', baseCachePath = 'cache',
  product = { repository: vivian.repository, assetPrefix: vivian.assetPrefix } as {
    repository: string; assetPrefix: string; updatePublicKey?: string; authenticode?: boolean
  },
} = {}) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged, getPath: () => 'data', getVersion: () => current,
  })
  const native = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn() })
  const preferences = new Map([[path.join('data', 'auto-download'), String(automatic)]])
  const fs = {
    existsSync: (name: string) => metadata && name === path.join('resources', 'app-update.yml'),
    readFileSync: (name: string) => preferences.get(name),
    writeFileSync: (name: string, data: string) => preferences.set(name, data),
    renameSync: vi.fn((from: string, to: string) => preferences.set(to, preferences.get(from)!)),
  }
  let invoke!: Invoke
  const ipcMain = { handle(channel: string, handler: Invoke) {
    expect(channel).toBe('host:update')
    invoke = handler
  } }
  const request = vi.fn()
  function release(version: string, files: { url: string; sha512?: string }[] = [installer(version)], tag = 'v' + version) {
    const channel = version.includes('-beta') ? 'beta' : 'latest'
    const suffix = platform === 'darwin' ? '-mac' : platform === 'linux' ? '-linux' : ''
    const metadata = JSON.stringify({ version, files, releaseNotes: '<p>Fixes &amp; improvements</p>' })
    request.mockImplementation(async ({ path }) => {
      if (path.startsWith('/repos/')) return JSON.stringify([entry(tag, channel + suffix + '.yml')])
      if (path.endsWith('.sig')) return sign(null, Buffer.from(metadata), privateKey).toString('base64')
      return metadata
    })
  }
  release('1.1.0')
  // Run the installed GitHub provider, channel selection, metadata parser and version comparison offline.
  const updater = new NsisUpdater(null, {
    isPackaged: true, version: current, whenReady: async () => {}, name: 'Vivian', userDataPath: 'data',
    appUpdateConfigPath: 'app-update.yml', baseCachePath, quit: vi.fn(), relaunch: vi.fn(), onQuit: vi.fn(),
  })
  const webRequest = { onBeforeRequest: vi.fn() }
  Object.defineProperty(updater, 'netSession', { value: { webRequest } })
  Object.assign(updater, {
    logger: null,
    _testOnlyOptions: { platform },
    stagingUserIdPromise: { value: 'test-user' },
    httpExecutor: { request },
    configOnDisk: { value: { publisherName: publisher || undefined, updaterCacheDirName: 'updates' } },
  })
  vi.spyOn(updater, 'downloadUpdate').mockResolvedValue([])
  vi.spyOn(updater, 'quitAndInstall').mockImplementation(() => {})
  const load = vi.fn(() => {
    if (missingModule) throw Object.assign(new Error('missing'), { code: 'MODULE_NOT_FOUND' })
    return { autoUpdater: updater }
  })
  const module = { exports: { installUpdates: vi.fn() } }
  runInNewContext(source, {
    module, URL, setTimeout, clearTimeout, process: { platform, arch, env, resourcesPath: 'resources' },
    require(name: string) {
      if (name === 'electron') return { app, ipcMain, autoUpdater: native }
      if (name === 'node:fs') return fs
      if (name === 'electron-updater') return load()
      if (name === './release-feed.cjs') return require('../../apps/desktop/release-feed.cjs')
      return require(name)
    },
  })
  const main = {}
  const notify = vi.fn()
  module.exports.installUpdates((event: object) => event === main, product, notify)
  function update(action: unknown = 'status', enabled?: unknown) {
    return invoke(main, action, enabled)
  }
  return { app, native, fs, preferences, update, invoke, updater, webRequest, request, release, load, notify }
}

test.each([
  { packaged: false }, { metadata: false }, { env: { PORTABLE_EXECUTABLE_DIR: 'portable' } },
  { platform: 'linux' }, { platform: 'linux', arch: 'arm64' }, { platform: 'freebsd' },
  { product: { repository: '', assetPrefix: 'Blank' } },
])('unsupported packages keep the version visible without loading the updater: %j', options => {
  const { update, load } = desktop(options)
  expect(update('check')).toMatchObject({ phase: 'unsupported', current: '1.0.0' })
  expect(vi.getTimerCount()).toBe(0)
  expect(load).not.toHaveBeenCalled()
})

test('scheduled checks notify the UI and only follow the built product source and filenames', async () => {
  const product = { repository: 'Example/Maple', assetPrefix: 'Maple' }
  const { release, update, webRequest, request, notify } = desktop({ product })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(update()).toMatchObject({ phase: 'error', message: 'verification' })
  expect(request.mock.calls.map(([options]) => options.path)).toEqual([
    '/repos/Example/Maple/releases?per_page=100', '/Example/Maple/releases/download/v1.1.0/latest.yml',
  ])
  const [[filter]] = webRequest.onBeforeRequest.mock.calls
  const done = vi.fn()
  filter({ url: 'https://api.github.com/repos/CaiZongyuan/value-brand/releases' }, done)
  expect(done).toHaveBeenLastCalledWith({ cancel: true })
  filter({ url: 'https://api.github.com/repos/Example/Maple/releases?per_page=100' }, done)
  expect(done).toHaveBeenLastCalledWith({ cancel: false })
  release('1.1.0', [file('Maple-Windows-x64-v1.1.0.exe')])
  await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
  expect(notify).toHaveBeenCalledTimes(2)
  expect(update()).toMatchObject({ phase: 'available', version: '1.1.0' })
})

test('missing runtime dependency and untrusted or malformed host requests are isolated', () => {
  const { update, invoke, load } = desktop({ missingModule: true })
  expect(update().phase).toBe('idle')
  expect(() => invoke({}, 'check')).toThrow(/未授权/)
  expect(() => update('automatic', 'true')).toThrow(/无效/)
  expect(() => update('download', 'https://example.org')).toThrow(/无效/)
  expect(() => update({ action: 'install' })).toThrow(/无效/)
  expect(load).not.toHaveBeenCalled()
  expect(update('check').phase).toBe('unsupported')
  expect(vi.getTimerCount()).toBe(0)
})

test('checks the stable GitHub feed once, constrains redirects, reports progress and waits for install', async () => {
  const { update, updater, webRequest, load, request } = desktop()
  expect(update('install').phase).toBe('idle')
  expect(load).not.toHaveBeenCalled()
  expect(update('check').phase).toBe('checking')
  update('check')
  update('download')
  await flush()
  expect(request.mock.calls.map(([options]) => options.hostname + options.path)).toEqual([
    'api.github.com/repos/CaiZongyuan/value-brand/releases?per_page=100',
    'github.com/CaiZongyuan/value-brand/releases/download/v1.1.0/latest.yml',
  ])
  const [[filter]] = webRequest.onBeforeRequest.mock.calls
  const done = vi.fn()
  for (const url of ['https://evil.test/app', 'https://github.com/other/repo', 'http://objects.githubusercontent.com/']) {
    filter({ url }, done)
    expect(done).toHaveBeenLastCalledWith({ cancel: true })
  }
  filter({ url: 'https://release-assets.githubusercontent.com/file' }, done)
  expect(done).toHaveBeenLastCalledWith({ cancel: false })
  expect(updater).toMatchObject({ channel: 'latest', allowPrerelease: false, allowDowngrade: false,
    autoDownload: false, autoInstallOnAppQuit: false, disableWebInstaller: true })
  expect(update()).toMatchObject({ phase: 'available', version: '1.1.0', notes: 'Fixes & improvements' })
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
  let finish!: (paths: string[]) => void
  vi.mocked(updater.downloadUpdate).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  update('download')
  update('download')
  await flush()
  updater.emit('download-progress', { percent: 32.8, total: 1000, delta: 328, transferred: 328, bytesPerSecond: 328 })
  expect(update('check')).toMatchObject({ phase: 'downloading', percent: 32 })
  update('install')
  finish([])
  await flush()
  expect(update()).toMatchObject({ phase: 'ready', percent: 100 })
  expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  expect(update('install').phase).toBe('installing')
  update('install')
  expect(updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true)
  updater.emit('error', new Error('install failed'))
  expect(update()).toMatchObject({ phase: 'error', message: 'install' })
})

test.each([true, false])('the NSIS downloader checks the installer bytes with Authenticode=%s', async authenticode => {
  using cache = mkdtempDisposableSync(path.join(import.meta.dirname, 'cache-'))
  const product = { ...vivian, updatePublicKey, authenticode }
  const { update, updater, request, release } = desktop({
    automatic: true, baseCachePath: cache.path, product, publisher: authenticode ? 'Vivian' : '',
  })
  vi.mocked(updater.downloadUpdate).mockRestore()
  const bytes = Buffer.from('fixture')
  const executor = new ElectronHttpExecutor()
  const createRequest = vi.fn((_options, respond) => Object.assign(new EventEmitter(), {
    end() {
      respond(Object.assign(Readable.from([bytes]), { statusCode: 200, headers: { 'content-length': bytes.length } }))
    },
  }))
  Object.assign(updater, { httpExecutor: Object.assign(executor, { request, createRequest }) })
  const verify = vi.fn().mockResolvedValueOnce('wrong publisher').mockResolvedValue(null)
  updater.verifyUpdateCodeSignature = verify
  update('check')
  await vi.waitFor(() => expect(update().message).toBe('verification'))
  expect(verify).not.toHaveBeenCalled()
  expect(createRequest.mock.calls[0][0].path).toBe('/CaiZongyuan/value-brand/releases/download/v1.1.0/Vivian-Windows-x64-v1.1.0.exe')
  release('1.1.0', [{ ...installer('1.1.0'), sha512: createHash('sha512').update(bytes).digest('base64') }])
  if (authenticode) {
    update('check')
    await vi.waitFor(() => expect(update().message).toBe('verification'))
    expect(verify).toHaveBeenCalledWith(['Vivian'], expect.any(String))
  }
  update('check')
  await vi.waitFor(() => expect(update().phase).toBe('ready'))
  expect(verify).toHaveBeenCalledTimes(authenticode ? 2 : 0)
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
})

test('delayed checks, persisted automatic download, failures and retry share one updater', async () => {
  const { app, request, release, updater, load, update, preferences, fs } = desktop({ automatic: true })
  request.mockResolvedValueOnce('[]')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(update()).toMatchObject({ phase: 'current', message: 'no-release' })
  request.mockRejectedValueOnce(new Error('offline'))
  await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
  expect(update()).toMatchObject({ phase: 'error', message: 'network' })
  vi.mocked(updater.downloadUpdate).mockRejectedValueOnce(new Error('offline'))
  update('check')
  await flush()
  expect(update('install')).toMatchObject({ phase: 'error', message: 'download' })
  expect(update('download').phase).toBe('downloading')
  await flush()
  expect(update().phase).toBe('ready')
  update('automatic', false)
  expect(preferences.get(path.join('data', 'auto-download'))).toBe('false')
  release('1.0.0')
  update('check')
  await flush()
  expect(update()).toEqual({ phase: 'current', current: '1.0.0', autoDownload: false })
  release('1.2.0')
  update('check')
  await flush()
  expect(update('automatic', true).phase).toBe('downloading')
  await flush()
  expect(update()).toMatchObject({ phase: 'ready', autoDownload: true })
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  fs.renameSync.mockImplementationOnce(() => { throw new Error('disk full') })
  expect(() => update('automatic', false)).toThrow()
  expect(update().autoDownload).toBe(true)
  expect(load).toHaveBeenCalledTimes(1)
  app.emit('will-quit')
  expect(vi.getTimerCount()).toBe(0)
})

test('stable builds skip beta and block mismatched tags, foreign assets and missing hashes', async () => {
  const { update, updater, release } = desktop({ automatic: true })
  release('1.1.0-beta.1')
  update('check')
  await flush()
  expect(update()).toMatchObject({ phase: 'current', message: 'no-release' })
  const releases: Parameters<typeof release>[] = [
    ['1.1.0', undefined, 'v1.2.0'], ['1.1.0', [file('Vivian-Windows-arm64-v1.1.0.exe')]],
    ['1.1.0', [installer('1.1.0'), file('https://example.org/setup.exe')]],
    ['1.1.0', [{ url: installer('1.1.0').url }]],
  ]
  for (const args of releases) {
    release(...args)
    update('check')
    await flush()
    expect(update()).toMatchObject({ phase: 'error', message: 'verification' })
  }
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
})

test('NSIS requires an installed publisher for signature checks', async () => {
  const { update, updater } = desktop({ automatic: true, publisher: '' })
  update('check')
  await flush()
  expect(update()).toMatchObject({ phase: 'error', message: 'verification' })
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
})

test.each(['win32', 'linux'])('%s verifies the signed platform manifest with the installed project key', async platform => {
  const product = { ...vivian, updatePublicKey }
  const { update, request, updater } = desktop({
    platform, product, publisher: '', automatic: true, env: { APPIMAGE: path.resolve('Vivian.AppImage') },
  })
  const manifest = platform === 'win32' ? 'latest.yml' : 'latest-linux.yml'
  const target = platform === 'win32' ? installer('1.10.0') : file('Vivian-Linux-x64-v1.10.0.AppImage')
  const bytes = JSON.stringify({ version: '1.10.0', files: [target] })
  const signature = sign(null, Buffer.from(bytes), privateKey).toString('base64')
  const feed = [
    entry('server-v4.0.0', manifest), entry('v3.0.0', 'Vivian-Android-v3.0.0.apk'),
    entry('v2.1.0', platform === 'win32' ? 'latest-linux.yml' : 'latest.yml'),
    { ...entry('v2.0.0', manifest), draft: true }, entry('v1.9.0', manifest), entry('v1.10.0', manifest),
  ]
  request.mockResolvedValueOnce(JSON.stringify(feed)).mockResolvedValueOnce(bytes).mockResolvedValueOnce(signature)
  update('check')
  await flush()
  expect(request.mock.calls.slice(1).map(([options]) => options.path)).toEqual([
    '/CaiZongyuan/value-brand/releases/download/v1.10.0/' + manifest,
    '/CaiZongyuan/value-brand/releases/download/v1.10.0/' + manifest + '.sig',
  ])
  expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  expect(update()).toMatchObject({ phase: 'ready', version: '1.10.0' })
})

test('missing, modified and foreign signatures stop automatic downloads before installer access', async () => {
  const { update, updater, request } = desktop({ product: { ...vivian, updatePublicKey }, publisher: '', automatic: true })
  const item = entry('v1.1.0', 'latest.yml')
  const raw = JSON.stringify({ version: '1.1.0', files: [installer('1.1.0')] })
  const other = generateKeyPairSync('ed25519').privateKey
  for (const [body, key] of [[raw + ' ', privateKey], [raw, other], [raw, null]] as const) {
    const assets = key ? item.assets : [{ name: 'latest.yml' }]
    request.mockResolvedValueOnce(JSON.stringify([{ ...item, assets }])).mockResolvedValueOnce(body)
    if (key) request.mockResolvedValueOnce(sign(null, Buffer.from(raw), key).toString('base64'))
    update('check')
    await flush()
    expect(update()).toMatchObject({ phase: 'error', message: 'verification' })
  }
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
})

test('a valid project signature cannot replace a configured Windows publisher', async () => {
  const product = { ...vivian, updatePublicKey, authenticode: true }
  const { update, updater } = desktop({ product, publisher: '', automatic: true })
  update('check')
  await flush()
  expect(update()).toMatchObject({ phase: 'error', message: 'verification' })
  expect(updater.downloadUpdate).not.toHaveBeenCalled()
})

test('signed Windows installs migrate from legacy betas to stable releases and patches', async () => {
  const product = { ...vivian, updatePublicKey, authenticode: false }
  for (const [current, next] of [['0.4.0-beta.2', '0.5.0-beta'], ['0.5.0-beta', '0.5.0-beta.1'],
    ['0.5.0-beta.1', '0.6.0'], ['0.6.0-beta', '0.6.0'], ['0.6.0', '0.6.1']]) {
    const { update, release, request } = desktop({ product, current })
    release(next)
    update('check')
    await flush()
    expect(update().phase).toBe('available')
    const channel = next.includes('-beta') ? 'beta' : 'latest'
    expect(request.mock.calls.at(-1)?.[0].path).toContain('/v' + next + '/' + channel + '.yml.sig')
  }
})

test('AppImage beta uses beta-linux, rejects downgrades and accepts promotion to stable', async () => {
  const { update, release, request } = desktop({ platform: 'linux', current: '1.1.0-beta.2', env: { APPIMAGE: path.resolve('Vivian.AppImage') } })
  for (const version of ['1.1.0-beta.1', '1.1.0-beta.3', '1.1.0']) {
    release(version, [file('Vivian-Linux-x64-v' + version + '.AppImage')])
    update('check')
    await flush()
    expect(update().phase).toBe(version === '1.1.0-beta.1' ? 'current' : 'available')
  }
  expect(request.mock.calls[2][0].path).toContain('/v1.1.0-beta.3/beta-linux.yml')
  expect(request.mock.calls.at(-1)?.[0].path).toContain('/v1.1.0/latest-linux.yml')
})

test('macOS requires the matching ZIP and stages it only after confirmation', async () => {
  const { update, request, release, native, updater } = desktop({ platform: 'darwin', arch: 'arm64', automatic: true })
  const files = ['x64', 'arm64'].flatMap(cpu => ['dmg', 'zip'].map(ext => file('Vivian-macOS-' + cpu + '-v1.1.0.' + ext)))
  release('1.1.0', files.slice(0, -1))
  update('check')
  await flush()
  expect(update().message).toBe('verification')
  expect(request.mock.calls.at(-1)?.[0].path).toContain('/latest-mac.yml')
  release('1.1.0', files)
  update('check')
  await flush()
  expect(update().phase).toBe('ready')
  expect(native.checkForUpdates).not.toHaveBeenCalled()
  update('install')
  expect(native.checkForUpdates).toHaveBeenCalledOnce()
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
  native.emit('update-not-available')
  await flush()
  expect(update()).toMatchObject({ phase: 'error', message: 'install' })
  expect(native.listenerCount('update-downloaded')).toBe(0)
  update('check')
  await flush()
  update('install')
  native.emit('update-downloaded')
  await flush()
  expect(updater.quitAndInstall).toHaveBeenCalledOnce()
})
