const electron = require('electron')
const { readFileSync, mkdirSync, mkdtempSync } = require('node:fs')
const { createRequire } = require('node:module')
const { resolve, dirname } = require('node:path')
const { runInThisContext } = require('node:vm')
const { buildSync } = require('esbuild')
const assert = require('node:assert/strict')

// After pnpm build, run node packages/light-apps/projects/frame.electron.cjs.
if (typeof electron === 'string') {
  mkdirSync('.cache', { recursive: true })
  const profile = mkdtempSync(resolve('.cache/frame-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = require('node:child_process').spawnSync(electron, ['--user-data-dir=' + profile, __filename], {
    env, stdio: 'inherit', windowsHide: true, timeout: 30000,
  })
  process.exit(child.status ?? 1)
}
const { app, protocol, BrowserWindow, session, net } = electron
const main = resolve('apps/desktop/main.cjs')
const load = createRequire(main)
const client = buildSync({
  entryPoints: ['packages/light-apps/projects/frame.ts'], bundle: true, globalName: 'projectFrame', write: false,
}).outputFiles[0].text
const react = buildSync({
  stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    function Demo() {
      const [value, setValue] = React.useState('')
      const [saved, setSaved] = React.useState('')
      return <form onSubmit={event => { event.preventDefault(); setSaved(value) }}>
        <input aria-label="Field" value={value} onChange={e => setValue(e.target.value)} />
        <button>Save</button><output>{saved}</output>
      </form>
    }
    createRoot(document.querySelector('#app')).render(<Demo/>)
  ` }, bundle: true, minify: true, write: false,
}).outputFiles[0].text

async function test(mountFrame, react) {
  const container = document.createElement('div')
  container.hidden = true
  document.body.append(container)
  const options = {
    signal: new AbortController().signal, theme: 'dark', preview: true,
    onError: message => console.error(message), onCall: async () => ({ count: 3 }),
  }
  const html = `<!doctype html><body>
    <output></output>
    <form onsubmit="event.preventDefault(); this.textContent='Done'"><button>Click</button></form>
    <canvas></canvas><svg><circle/></svg><script>
      const check = access => { try { return !!access() } catch { return false } }
      async function start() {
        const state = await fioly.state.get()
        const blocked = await fetch('https://example.invalid/private').then(() => false, () => true)
        document.querySelector('output').textContent = JSON.stringify({
          origin: window.origin, desktop: !!window.valueBrand, node: !!window.require, mobile: !!window.Capacitor,
          storage: check(() => localStorage), host: check(() => top.document), peer: !!window.RTCPeerConnection,
          canvas: !!document.querySelector('canvas').getContext('2d'), svg: !!document.querySelector('circle'),
          blocked, count: state.count,
        })
      }
      start()
    </script>`
  const first = await mountFrame(container, { ...options, html })
  await first.act({ action: 'click', selector: 'button' })
  await first.act({ action: 'expectText', selector: 'form', value: 'Done' })
  const content = JSON.parse((await first.inspect()).split(' Done')[0])
  first.destroy()
  const second = await mountFrame(container, { ...options, html: '<div id="app"></div><script>' + react + '</script>' })
  await second.act({ action: 'fill', selector: 'input', value: 'Fioly' })
  await second.act({ action: 'click', selector: 'button' })
  await second.act({ action: 'expectText', selector: 'output', value: 'Fioly' })
  const text = await second.inspect()
  second.destroy()
  return { content, text, children: container.childElementCount }
}

const external = []
class TestWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } })
    this.webContents.on('console-message', event => console.log(event.message.slice(0, 240)))
    this.webContents.on('did-fail-load', (_event, code, reason, url) => console.log('load failed', code, reason, url))
    this.webContents.once('did-finish-load', async () => {
      try {
        const result = await this.webContents.executeJavaScript(client + '\n(' + test.toString() + ')(projectFrame.mountFrame,' + JSON.stringify(react) + ')')
        console.log(result, external)
        assert.deepEqual(external, [])
        assert.deepEqual(result.content, {
          origin: 'null', desktop: false, node: false, mobile: false, storage: false, host: false, peer: false,
          canvas: true, svg: true, blocked: true, count: 3,
        })
        assert.equal(result.text, 'Field Fioly Save Fioly')
        assert.equal(result.children, 0)
        app.exit(0)
      } catch (error) {
        console.error(error)
        app.exit(1)
      }
    })
  }
}
const original = protocol.handle.bind(protocol)
protocol.handle = (scheme, handler) => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    external.push(details.url)
    callback({ cancel: true })
  })
  original(scheme, async request => {
    const response = await handler(request)
    if (request.url.endsWith('/index.html')) return new Response('<!doctype html><body></body>', { headers: response.headers })
    return response
  })
}
function requireForTest(name) {
  if (name.endsWith('product.json')) return { name: 'Fioly Frame Test' }
  if (name === 'electron') return { app, protocol, BrowserWindow: TestWindow, session, net, ipcMain: require('electron').ipcMain }
  if (name === './update.cjs') return { installUpdates() {} }
  if (name === './device.cjs') return { installDeviceBridge() {}, clearDeviceSession() {} }
  return load(name)
}
setTimeout(() => app.exit(2), 20000)
runInThisContext('(function(require, __dirname) {\n' + readFileSync(main, 'utf8') + '\n})')(requireForTest, dirname(main))
