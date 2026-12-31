const fs = require('node:fs')
const path = require('node:path')
const { createNetwork } = require('./device-fetch.cjs')

const timeoutMs = 180_000
let current

function start(state, utilityProcess, key, job) {
  if (state.attempt) throw new Error('本机正在执行任务')
  const { runId, prompt, tools } = job
  if (typeof key !== 'string' || !key || typeof runId !== 'string' || typeof prompt !== 'string' || !Array.isArray(tools)) {
    throw new Error('设备任务格式无效')
  }
  const portable = path.join(__dirname, 'device-worker.cjs')
  const entry = fs.existsSync(portable) ? portable : path.join(__dirname, 'out', 'device-worker.cjs')
  if (!fs.existsSync(entry)) throw new Error('未安装本机执行器')
  const child = utilityProcess.fork(entry, [], {
    serviceName: 'Device worker', stdio: 'ignore',
    env: { NODE_ENV: 'production' }, execArgv: ['--max-old-space-size=256'],
  })
  const { promise, resolve } = Promise.withResolvers()
  const attempt = { key, send, cancel: () => stop('本机执行已停止') }
  state.attempt = attempt
  const watchdog = setTimeout(() => stop('本机执行超时'), timeoutMs)
  let grace

  function finish(result) {
    if (state.attempt !== attempt) return
    state.attempt = null
    clearTimeout(watchdog)
    if (result.type === 'failed') cancelAccess(state)
    resolve(result)
  }

  function stop(message) {
    if (state.attempt !== attempt) return
    finish({ type: 'failed', message })
    // Give Pi a chance to abort and close SQLite. A blocked loop cannot prevent termination.
    grace = setTimeout(() => child.kill(), 500)
    if (child.pid) send({ type: 'cancel' })
  }

  function send(command) {
    try {
      child.postMessage(command)
    } catch {
      finish({ type: 'failed', message: '本机执行器通信中断' })
      child.kill()
    }
  }

  child.once('spawn', () => {
    if (state.attempt !== attempt) return child.kill()
    send({ type: 'start', job: { runId, prompt, tools } })
  })
  child.on('message', event => {
    if (event.type === 'complete' || event.type === 'failed') {
      finish(event)
      child.kill()
    } else if (state.attempt === attempt) {
      try {
        state.sender.mainFrame.send('device:event', key, event)
      } catch {
        attempt.cancel()
      }
    }
  })
  child.once('error', () => stop('本机执行器异常'))
  child.once('exit', () => {
    clearTimeout(grace)
    finish({ type: 'failed', message: '本机执行器已退出' })
  })
  return promise
}

function cancelAccess(state) {
  state.network.clear()
  state.access.abort()
  state.access = new AbortController()
}

function interrupt() {
  if (!current) return
  if (current.attempt) current.attempt.cancel()
  else cancelAccess(current)
}

function navigate({ isMainFrame, isSameDocument }) {
  if (isMainFrame && !isSameDocument) clearDeviceSession()
}

function clearDeviceSession() {
  if (!current) return
  interrupt()
  const { sender, window } = current
  sender.off('did-start-navigation', navigate)
  sender.off('render-process-gone', clearDeviceSession)
  sender.off('destroyed', clearDeviceSession)
  window.off('hide', interrupt)
  window.off('minimize', interrupt)
  current.folder = null
  current = undefined
}

function installDeviceBridge(trusted, electron = require('electron'), containsInstanceToken) {
  const { app, BrowserWindow, ipcMain, powerMonitor, session, utilityProcess, dialog } = electron
  session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(__dirname, 'device-preload.cjs'), matches: ['app://localhost/index.html'],
  })
  app.on('before-quit', clearDeviceSession)
  let locked = false
  let suspended = false
  powerMonitor.on('lock-screen', () => {
    locked = true
    interrupt()
  })
  powerMonitor.on('unlock-screen', () => { locked = false })
  powerMonitor.on('suspend', () => {
    suspended = true
    interrupt()
  })
  powerMonitor.on('resume', () => { suspended = false })

  function handle(channel, operation) {
    ipcMain.handle('device:' + channel, (event, ...args) => {
      if (!trusted(event)) throw new Error('拒绝未授权的设备请求')
      const { sender } = event
      if (current?.sender !== sender) {
        clearDeviceSession()
        const window = BrowserWindow.fromWebContents(sender)
        if (!window) throw new Error('无法访问当前窗口')
        current = {
          sender, window, access: new AbortController(), folder: null, attempt: null,
          network: createNetwork(containsInstanceToken),
        }
        sender.on('did-start-navigation', navigate)
        sender.on('render-process-gone', clearDeviceSession)
        sender.on('destroyed', clearDeviceSession)
        window.on('hide', interrupt)
        window.on('minimize', interrupt)
      }
      const { window } = current
      if (channel !== 'forget-folder' && (locked || suspended || !window.isVisible() || window.isMinimized())) {
        throw new Error('请在前台使用设备')
      }
      return operation(current, ...args)
    })
  }

  handle('fetch', (state, key, input) => state.network.fetch(key, input))
  handle('cancel-fetch', (state, key) => state.network.cancel(key))
  handle('command', (state, key, command) => {
    if (command.type === 'start') return start(state, utilityProcess, key, command.job)
    if (!state.attempt || state.attempt.key !== key) return
    if (command.type === 'cancel') state.attempt.cancel()
    if (command.type === 'reply' || command.type === 'error') state.attempt.send(command)
  })
  handle('choose-folder', async state => {
    if (state.choosing) throw new Error('正在选择文件夹')
    const { signal } = state.access
    state.choosing = true
    try {
      const result = await dialog.showOpenDialog(state.window, { properties: ['openDirectory', 'noResolveAliases'] })
      signal.throwIfAborted()
      if (result.canceled || !result.filePaths.length) return null
      const folder = await require('./device-files.cjs').authorize(result.filePaths[0])
      signal.throwIfAborted()
      if (state.folder) interrupt()
      state.folder = folder
      return path.basename(folder.path)
    } finally {
      state.choosing = false
    }
  })
  handle('forget-folder', state => {
    state.folder = null
    interrupt()
  })
  handle('list-folder', state => require('./device-files.cjs').list(state.folder, state.access.signal))
  handle('read-file', (state, name) => require('./device-files.cjs').read(state.folder, name, state.access.signal))
}

module.exports = { installDeviceBridge, clearDeviceSession }
