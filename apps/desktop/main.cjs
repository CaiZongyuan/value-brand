const { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, net, Notification, protocol, safeStorage, session, shell } = require('electron')
const { existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { installDeviceBridge, clearDeviceSession } = require('./device.cjs')
const { installAppHostBridge } = require('./app-store.cjs')
const { installCscapBridge } = require('./cscap-approval.cjs')
const { installSpeechBridge } = require('./neutts-local.cjs')
const { installUpdates } = require('./update.cjs')
const { desktopIcons } = require('./icons.cjs')

const entry = 'app://localhost/index.html'
const projectFrame = 'app://localhost/fioly-sandbox.html'
const allowLoopback = !app.isPackaged || app.commandLine.hasSwitch('local-server')
const web = app.isPackaged ? path.join(__dirname, 'web')
  : path.resolve(process.env.VALUE_BRAND_WEB_DIST || path.join(__dirname, '../web/dist'))
const product = app.isPackaged ? require('./package.json').product : require(path.join(web, 'product.json'))
const icons = product.iconSet && desktopIcons(app.isPackaged ? path.join(process.resourcesPath, 'icons')
  : path.resolve(__dirname, '../../products', product.iconSet, 'desktop'))
const hasSpeech = existsSync(path.join(web, 'speech-runtime/browser.mjs'))
const notices = new Map()
const TITLEBAR_COLOR = '#01000000' // #00000000 does not render transparently on Linux
const WINDOWS_TITLEBAR_HEIGHT = 44
const LINUX_TITLEBAR_HEIGHT = 52
const TITLEBAR_LIGHT_SYMBOL = '#1b2130'
const TITLEBAR_DARK_SYMBOL = '#f2f3fa'
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
let mainWindow
let currentIcon

function initialBackgroundColor(dark) {
  return dark ? '#121834' : '#f9fbfd'
}

function titleBarOverlayOptions(dark) {
  return {
    color: TITLEBAR_COLOR,
    height: process.platform === 'win32' ? WINDOWS_TITLEBAR_HEIGHT : LINUX_TITLEBAR_HEIGHT,
    symbolColor: dark ? TITLEBAR_DARK_SYMBOL : TITLEBAR_LIGHT_SYMBOL,
  }
}

function windowChromeOptions(dark) {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 18 },
    }
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlayOptions(dark),
  }
}

const suffix = app.isPackaged ? '' : ' Development'
app.setName(product.name + suffix)
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const profile = (product.desktopDataName ?? product.name) + suffix
  app.setPath('userData', path.join(app.getPath('appData'), profile))
}
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? product.desktopId : process.execPath)
protocol.registerSchemesAsPrivileged([{
  scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}])

async function loadAsset(request) {
  const url = new URL(request.url)
  if (url.host !== 'localhost' || request.method !== 'GET') return new Response(null, { status: 403 })
  let name
  try {
    name = decodeURIComponent(url.pathname.slice(1))
  } catch {
    return new Response(null, { status: 400 })
  }
  const parts = name.split('/')
  if (parts.some(part => !part || part.startsWith('.') || /[\\:\0]/.test(part))) {
    return new Response(null, { status: 403 })
  }
  const response = await net.fetch(pathToFileURL(path.join(web, ...parts)).href)
  const dev = allowLoopback ? ' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*' : ''
  const headers = new Headers(response.headers)
  headers.set('Content-Security-Policy', request.url === projectFrame ? "sandbox allow-scripts; frame-ancestors 'self'" : [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", hasSpeech ? "worker-src 'self' blob:" : "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:", "media-src 'self' blob:",
    "connect-src 'self' blob: https: wss:" + dev, "object-src 'none'", 'frame-src ' + projectFrame, "base-uri 'none'", "form-action 'none'",
  ].join('; '))
  return new Response(response.body, { status: response.status, headers })
}

function createWindow() {
  const dark = nativeTheme.shouldUseDarkColors
  const icon = product.webIcon || product.icon
  currentIcon = icon ? path.join(web, icon) : undefined
  if (icons) currentIcon = dark ? icons.dark : icons.light
  mainWindow = new BrowserWindow({
    width: 1220, height: 820, minWidth: 640, minHeight: 500,
    title: product.name, backgroundColor: initialBackgroundColor(dark), autoHideMenuBar: true,
    ...windowChromeOptions(dark),
    icon: currentIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webSecurity: true,
      devTools: !app.isPackaged,
    },
  })
  if (icons) app.dock?.setIcon(currentIcon)
  const contents = mainWindow.webContents
  contents.setWindowOpenHandler(({ url }) => {
    const link = URL.parse(url)
    if (link?.protocol === 'https:' && !link.username && !link.password) {
      void shell.openExternal(link.href).catch(() => {})
    }
    return { action: 'deny' }
  })
  contents.on('will-frame-navigate', event => {
    const parent = event.frame?.parent
    if (!event.isMainFrame && parent === contents.mainFrame && event.url === projectFrame) return
    if (!event.isMainFrame && parent?.url === projectFrame && event.url === 'about:srcdoc') return
    event.preventDefault()
  })
  contents.on('will-attach-webview', event => event.preventDefault())
  mainWindow.on('closed', () => {
    clearDeviceSession()
    clearNotifications()
    mainWindow = null
  })
  mainWindow.loadURL(entry).catch(() => {
    console.error('无法载入应用，请先运行 pnpm build')
    app.exit(1)
  })
}

function clearNotifications() {
  for (const notice of notices.values()) notice.close()
  notices.clear()
}

function showNotification({ roomId, locale }) {
  if (!Notification.isSupported() || typeof roomId !== 'string' || !roomId || roomId.length > 512) return false
  notices.get(roomId)?.close()
  const notice = new Notification({
    title: product.name, icon: currentIcon,
    body: locale === 'en' ? 'You have a new message.' : '你有新的消息，点击查看',
  })
  notices.set(roomId, notice)
  notice.on('click', () => {
    if (notices.get(roomId) !== notice || !mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('host:open-room', roomId)
  })
  notice.on('close', () => {
    if (notices.get(roomId) === notice) notices.delete(roomId)
  })
  notice.show()
  return true
}

function trusted(event) {
  const frame = event.senderFrame
  return frame && mainWindow && event.sender === mainWindow.webContents
    && frame === mainWindow.webContents.mainFrame && frame.url.split('#')[0] === entry
}

function installBridge() {
  const file = path.join(app.getPath('userData'), 'session.bin')
  let queue = Promise.resolve()
  let instanceToken = ''
  function sessionToken(value) {
    try {
      const token = JSON.parse(value)?.token
      return typeof token === 'string' ? token : ''
    } catch {
      return ''
    }
  }
  installDeviceBridge(trusted, require('electron'), text => !!instanceToken && text.includes(instanceToken))
  installAppHostBridge(trusted, require('electron'))
  installCscapBridge(trusted, require('electron'), {
    getMainWindow: () => mainWindow,
    userDataDir: app.getPath('userData'),
    productName: product.name,
  })
  installSpeechBridge(trusted, require('electron'), {
    userDataDir: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
  })
  ipcMain.on('host:config', event => {
    event.returnValue = !trusted(event) || !allowLoopback ? '' : process.env.VITE_SERVER_URL || 'http://127.0.0.1:4310'
  })
  ipcMain.on('host:dark-icon', (event, dark) => {
    if (!icons || !trusted(event) || typeof dark !== 'boolean') return
    const next = dark ? icons.dark : icons.light
    if (!next || next === currentIcon) return
    if (app.dock) app.dock.setIcon(next)
    else mainWindow.setIcon(next)
    currentIcon = next
  })
  ipcMain.on('host:appearance', (event, appearance) => {
    if (!trusted(event) || !mainWindow || mainWindow.isDestroyed()) return
    if (!appearance || typeof appearance !== 'object' || typeof appearance.dark !== 'boolean') return
    if (typeof appearance.background === 'string' && HEX_COLOR.test(appearance.background.trim())) {
      mainWindow.setBackgroundColor(appearance.background.trim())
    }
    if (process.platform !== 'darwin') {
      mainWindow.setTitleBarOverlay(titleBarOverlayOptions(appearance.dark))
    }
  })
  function handle(channel, operation) {
    ipcMain.handle(channel, (event, value) => {
      if (!trusted(event)) throw new Error('拒绝未授权的宿主请求')
      const next = queue.then(() => operation(value))
      queue = next.catch(() => {})
      return next
    })
  }
  async function checkStorage() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('系统安全存储不可用')
    }
  }
  handle('host:read-session', async () => {
    if (!existsSync(file)) return null
    await checkStorage()
    const { result } = await safeStorage.decryptStringAsync(readFileSync(file))
    instanceToken = sessionToken(result)
    return result
  })
  handle('host:save-session', async value => {
    clearDeviceSession()
    clearNotifications()
    if (value === null) {
      rmSync(file, { force: true })
      instanceToken = ''
      return
    }
    if (typeof value !== 'string' || !value || value.length > 65536) throw new Error('会话格式无效')
    await checkStorage()
    const encrypted = await safeStorage.encryptStringAsync(value)
    writeFileSync(file + '.tmp', encrypted, { mode: 0o600 })
    renameSync(file + '.tmp', file)
    instanceToken = sessionToken(value)
  })
  handle('host:notify', options => existsSync(file) && showNotification(options))
}

app.whenReady().then(() => {
  // Some Windows ICO variants decode to an empty image, which makes setIcon throw.
  if (icons && process.platform === 'win32') {
    for (const theme of ['light', 'dark']) {
      let image = nativeImage.createFromPath(icons[theme])
      if (image.isEmpty()) image = nativeImage.createFromPath(path.join(web, 'icons', theme, 'icon-192.png'))
      icons[theme] = image.isEmpty() ? undefined : image
    }
  }
  protocol.handle('app', loadAsset)
  const allowed = new Set(['clipboard-sanitized-write'])
  if (allowLoopback) {
    allowed.add('local-network-access')
    allowed.add('loopback-network')
  }
  let recordingUntil = 0
  ipcMain.on('host:record-voice', event => {
    const enabled = trusted(event) && mainWindow.isFocused()
    if (enabled) recordingUntil = Date.now() + 5000
    event.returnValue = enabled
  })
  const permitted = (contents, permission, details) => {
    if (!contents || contents !== mainWindow?.webContents || !details.isMainFrame) return false
    if (permission !== 'media') return allowed.has(permission)
    return Date.now() < recordingUntil && details.requestingUrl?.split('#')[0] === entry
  }
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    permitted(contents, permission, details) && (permission !== 'media' || details.mediaType === 'audio'))
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const audio = details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'
    const grant = permitted(contents, permission, details) && (permission !== 'media' || audio)
    if (grant && permission === 'media') recordingUntil = 0
    callback(grant)
  })
  installBridge()
  installUpdates(trusted, product, () => mainWindow?.webContents.send('host:update-changed'))
  createWindow()
  app.on('activate', () => {
    if (!mainWindow) createWindow()
  })
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
