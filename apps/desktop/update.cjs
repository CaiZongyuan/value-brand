const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const path = require('node:path')

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta(?:\.(0|[1-9]\d*))?)?$/
const checkInterval = 6 * 60 * 60 * 1000

function supported(app, current) {
  if (!app.isPackaged || !versionPattern.test(current) || !process.resourcesPath ||
      !existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return false
  const { platform, arch, env } = process
  if (platform === 'darwin') return !process.mas && (arch === 'x64' || arch === 'arm64')
  if (arch !== 'x64') return false
  if (platform === 'linux') return path.isAbsolute(env.APPIMAGE || '')
  return platform === 'win32' && !process.windowsStore && !env.PORTABLE_EXECUTABLE_DIR && !env.PORTABLE_EXECUTABLE_FILE
}

function allowedSource(raw, repository) {
  const url = URL.parse(raw)
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) return false
  if (url.hostname === 'api.github.com') return url.pathname === '/repos/' + repository + '/releases'
  if (url.hostname === 'github.com') {
    const base = '/' + repository + '/releases'
    return url.pathname.startsWith(base + '/download/')
  }
  return url.hostname === 'release-assets.githubusercontent.com' || url.hostname === 'objects.githubusercontent.com'
}

function validRelease(info, beta, arch, prefix) {
  const { files, tag, version } = info
  if (typeof version !== 'string' || !versionPattern.test(version) || tag !== 'v' + version ||
      (!beta && version.includes('-')) || !Array.isArray(files) || info.packages) return false
  const target = {
    win32: prefix + '-Windows-x64-' + tag + '.exe',
    linux: prefix + '-Linux-x64-' + tag + '.AppImage',
    darwin: prefix + '-macOS-' + arch + '-' + tag + '.zip',
  }[process.platform]
  const allowed = process.platform === 'darwin'
    ? ['x64', 'arm64'].flatMap(cpu => ['zip', 'dmg'].map(ext => prefix + '-macOS-' + cpu + '-' + tag + '.' + ext))
    : [target]
  return files.some(file => file?.url === target) && files.every(file =>
    allowed.includes(file?.url) && typeof file.sha512 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(file.sha512))
}

function releaseNotes(notes) {
  if (Array.isArray(notes)) notes = notes.map(item => item?.note).join('\n')
  if (typeof notes !== 'string') return
  return notes.slice(0, 8192).replace(/<br\s*\/?>|<\/(?:p|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim()
}

function failure(error, fallback) {
  const code = error?.code
  if (fallback === 'network' && (code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
      error?.message?.includes('No published versions on GitHub') ||
      /ERR_UPDATER_(LATEST_VERSION_NOT_FOUND|INVALID_RELEASE_FEED)/.test(code) && /\b404\b/.test(error.message))) {
    return { phase: 'current', message: 'no-release' }
  }
  const invalid = ['ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_VERSION',
    'ERR_UPDATER_INVALID_UPDATE_INFO', 'ERR_UPDATER_NO_CHECKSUM', 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'].includes(code)
  return { phase: 'error', message: invalid ? 'verification' : fallback }
}

// With autoInstallOnAppQuit off, Squirrel still has to stage the ZIP from MacUpdater's local feed.
function prepareMacInstall(native) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 45_000)
    function cleanup() {
      clearTimeout(timer)
      native.off('error', fail)
      native.off('update-not-available', fail)
      native.off('update-downloaded', ready)
    }
    function fail(error) {
      cleanup()
      reject(error)
    }
    function ready() {
      cleanup()
      resolve()
    }
    native.once('error', fail)
    native.once('update-not-available', fail)
    native.once('update-downloaded', ready)
    try {
      native.checkForUpdates()
    } catch (error) {
      fail(error)
    }
  })
}

function installUpdates(trusted, { repository, assetPrefix, updatePublicKey, authenticode }, notify) {
  const { app, ipcMain } = require('electron')
  const current = app.getVersion()
  const beta = current.includes('-beta')
  const preference = path.join(app.getPath('userData'), 'auto-download')
  let state = { phase: repository && supported(app, current) ? 'idle' : 'unsupported' }
  let autoDownload = false
  let updater
  let timer

  function configure() {
    const { autoUpdater } = require('electron-updater')
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.disableWebInstaller = true
    autoUpdater.allowPrerelease = beta
    autoUpdater.channel = beta ? 'beta' : 'latest'
    // Setting channel implicitly allows downgrades in electron-updater.
    autoUpdater.allowDowngrade = false
    const [owner, repo] = repository.split('/')
    const { ReleaseFeed } = require('./release-feed.cjs')
    autoUpdater.setFeedURL({ provider: 'custom', updateProvider: ReleaseFeed, owner, repo, updatePublicKey })
    autoUpdater.netSession.webRequest.onBeforeRequest(({ url }, done) => done({ cancel: !allowedSource(url, repository) }))
    autoUpdater.on('download-progress', ({ percent }) => {
      if (state.phase === 'downloading' && Number.isFinite(percent)) {
        state.percent = Math.max(0, Math.min(100, Math.floor(percent)))
      }
    })
    autoUpdater.on('error', error => {
      if (state.phase === 'installing') state = failure(error, 'install')
    })
    return autoUpdater
  }

  async function check(manual = false) {
    clearTimeout(timer)
    timer = setTimeout(check, checkInterval)
    if (['checking', 'downloading', 'installing'].includes(state.phase) || (!manual && state.phase === 'ready')) return
    state = { phase: 'checking' }
    try {
      updater ??= configure()
      const result = await updater.checkForUpdates()
      if (!result) return disable()
      if (!result.isUpdateAvailable) {
        state = { phase: 'current' }
        return
      }
      const info = result.updateInfo
      const arch = app.runningUnderARM64Translation ? 'arm64' : process.arch
      if (!validRelease(info, beta, arch, assetPrefix)) {
        state = { phase: 'error', message: 'verification' }
        return
      }
      state = { phase: 'available', version: info.version, notes: releaseNotes(info.releaseNotes) }
      if (autoDownload) void download()
    } catch (error) {
      if (error?.code === 'MODULE_NOT_FOUND') return disable()
      state = failure(error, 'network')
    } finally {
      if (!manual) notify()
    }
  }

  async function download() {
    if (state.phase !== 'available' && state.message !== 'download') return
    state = { phase: 'downloading', version: state.version, notes: state.notes }
    try {
      // Native-signed and legacy Windows installs also require the pinned publisher.
      if (process.platform === 'win32' && (authenticode || !updatePublicKey)) {
        const { publisherName } = await updater.configOnDisk.value
        if (![publisherName].flat().some(name => typeof name === 'string' && name.trim())) {
          state = { phase: 'error', message: 'verification' }
          return
        }
      }
      await updater.downloadUpdate()
      state = { ...state, phase: 'ready', percent: 100 }
    } catch (error) {
      const problem = failure(error, 'download')
      state = problem.message === 'download' ? { ...problem, version: state.version, notes: state.notes } : problem
    }
  }

  async function install() {
    if (state.phase !== 'ready') return
    state = { ...state, phase: 'installing' }
    try {
      if (process.platform === 'darwin') await prepareMacInstall(require('electron').autoUpdater)
      updater.quitAndInstall(false, true)
    } catch (error) {
      state = failure(error, 'install')
    }
  }

  function disable() {
    clearTimeout(timer)
    state = { phase: 'unsupported' }
  }

  ipcMain.handle('host:update', (event, action, enabled) => {
    if (!trusted(event)) throw new Error('拒绝未授权的宿主请求')
    if (!['status', 'check', 'download', 'install', 'automatic'].includes(action) ||
        (action === 'automatic' ? typeof enabled !== 'boolean' : enabled !== undefined)) {
      throw new Error('更新请求无效')
    }
    if (state.phase !== 'unsupported') {
      if (action === 'check') void check(true)
      if (action === 'download') void download()
      if (action === 'install') void install()
      if (action === 'automatic') {
        try {
          writeFileSync(preference + '.tmp', String(enabled), { mode: 0o600 })
          renameSync(preference + '.tmp', preference)
        } catch {
          throw new Error('无法保存自动下载设置')
        }
        autoDownload = enabled
        if (enabled) void download()
      }
    }
    return { current, autoDownload, ...state }
  })

  if (state.phase === 'unsupported') return
  try {
    autoDownload = readFileSync(preference, 'utf8') === 'true'
  } catch {
    autoDownload = false
  }
  timer = setTimeout(check, 30_000)
  app.once('will-quit', () => clearTimeout(timer))
}

module.exports = { installUpdates }
