// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { projectLimits, type FrameOptions, type ProjectCall } from './contract'
import { mountFrame } from './frame'

const mobile = vi.hoisted(() => ({
  platform: 'web', available: true,
  open: vi.fn<() => Promise<void>>(), layout: vi.fn(), send: vi.fn(), close: vi.fn(),
  addListener: vi.fn(), remove: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mobile.platform, isPluginAvailable: () => mobile.available },
  registerPlugin: (name: string) => name === 'FiolyProjectFrame' && mobile,
}))
const sandbox = readFileSync('apps/web/public/fioly-sandbox.html', 'utf8')
const channels: MessageChannel[] = []
const container = document.createElement('div')
let controller: AbortController
let options: FrameOptions
beforeEach(() => {
  controller = new AbortController()
  options = {
    html: '<p>Hello</p>', theme: 'dark', preview: true, signal: controller.signal,
    onCall: vi.fn().mockResolvedValue({}), onError: vi.fn(),
  }
  mobile.platform = 'web'
  mobile.available = true
  document.body.append(container)
  vi.stubGlobal('MessageChannel', class extends MessageChannel {
    constructor() {
      super()
      channels.push(this)
    }
  })
})
afterEach(() => {
  controller.abort()
  for (const channel of channels.splice(0)) {
    channel.port1.close()
    channel.port2.close()
  }
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

// jsdom needs the iframe documents and transferred ports delivered explicitly. Both scripts run unmodified.
function deliver(target: Window, source: Window) {
  target.postMessage = (data: unknown, _origin: unknown, ports?: Transferable[]) => {
    target.dispatchEvent(new MessageEvent('message', { source, data, ports: ports as MessagePort[] }))
  }
}
function write(target: Window, html: string) {
  Object.assign(target, { MessageChannel, TextEncoder })
  target.document.open()
  target.document.write(html)
  target.document.close()
}
async function loadPage() {
  const iframe = container.querySelector('iframe')!
  expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
  expect(iframe.src).toMatch(/\/fioly-sandbox\.html#nonce=[0-9a-f]{32}$/i)
  const hash = new URL(iframe.src).hash
  const relay = iframe.contentWindow!
  relay.location.hash = hash
  deliver(relay, relay.parent)
  write(relay, sandbox)
  iframe.dispatchEvent(new Event('load'))
  expect(relay.document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'))
    .toContain("default-src 'none'")
  await vi.waitFor(() => expect(relay.document.querySelector('iframe')).toBeTruthy(), { interval: 5 })
  return loadApp(relay)
}
function loadApp(relay: Window) {
  const app = relay.document.querySelector('iframe')!
  expect(app.getAttribute('sandbox')).toBe('allow-scripts')
  const page = app.contentWindow!
  deliver(relay, page)
  write(page, app.srcdoc)
  page.dispatchEvent(new Event('load'))
  return page
}

function dedicatedView(bridges: object) {
  const view = document.createElement('iframe')
  document.body.append(view)
  const relay = view.contentWindow! as Window & { fiolyReceive?: (json: string) => void }
  Object.defineProperty(relay, 'parent', { value: relay })
  Object.assign(relay, bridges)
  write(relay, sandbox)
  return relay
}

test.each(['android', 'ios'])('exposes the %s message channel only inside a dedicated WebView', async platform => {
  const postMessage = vi.fn()
  const fiolyPort = { postMessage }
  const bridges = platform === 'ios' ? { webkit: { messageHandlers: { fiolyPort } } } : { fiolyPort }
  expect(dedicatedView({ ...bridges, Capacitor: {} }).fiolyReceive).toBeUndefined()
  const relay = dedicatedView(bridges)
  relay.fiolyReceive!(JSON.stringify({ type: 'init', html: '<p>Offline</p>', theme: 'light', preview: false }))
  loadApp(relay)
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'result', id: 0 })))
  relay.fiolyReceive!(JSON.stringify({ type: 'inspect', id: 1 }))
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'result', id: 1, value: 'Offline' })))
})

test('loads the full document and waits for async state, changes native DOM and settles writes before returning', async () => {
  let state = { title: 'Kyoto' }
  options.onCall = vi.fn(async ({ op, args }: ProjectCall) => {
    await new Promise(resolve => setTimeout(resolve, 30))
    if (op === 'state.set') state = args[0] as typeof state
    return state
  })
  options.html = '<!doctype html><html lang="en"><head><style>.gone{display:none}</style>' +
    '<script>const initial = fioly.state.get()</script></head><body>' +
    '<input aria-label="Destination"><button>Save</button><output></output>' +
    '<div class="gone">redacted</div><input type="password" value="credential"><svg><circle/></svg><canvas></canvas>' +
    '<script>const field = document.querySelector("input"), result = document.querySelector("output");' +
    'initial.then(state => result.textContent = state.title + " " + fioly.theme + " " + fioly.preview);' +
    'field.addEventListener("input", () => result.textContent = field.value);' +
    'document.querySelector("button").onclick = async () => {' +
    'await fioly.state.set({title:field.value}); result.textContent = "Saved " + field.value }</script></body></html>'
  const first = mountFrame(container, options)
  const page = await loadPage()
  const frame = await first
  expect(page.document.querySelector('svg circle')).toBeTruthy()
  expect(page.document.querySelector('canvas')).toBeTruthy()
  expect(await frame.inspect()).toBe('Destination Save Kyoto dark true')
  await frame.act({ action: 'fill', selector: 'input', value: 'Taipei' })
  await frame.act({ action: 'expectText', selector: 'output', value: 'Taipei' })
  await frame.act({ action: 'click', selector: 'button' })
  expect(state.title).toBe('Taipei')
  await frame.act({ action: 'expectText', selector: 'output', value: 'Saved Taipei' })
  frame.destroy()
  frame.destroy()
  await expect(frame.inspect()).rejects.toMatchObject({ name: 'AbortError' })
  expect(container.childElementCount).toBe(0)
  const second = mountFrame(container, options)
  await loadPage()
  expect(await (await second).inspect()).toContain('Taipei dark true')
  expect(options.onError).not.toHaveBeenCalled()
})

test('maps storage, plugin and server arguments and propagates host errors to the caller', async () => {
  options.html = '<output></output><script>(async () => {' +
    'const {db,files,plugin,server} = window.fioly;' +
    'await db.put("t","k",1); await db.get("t","k"); const rows = await db.list("t"); await db.delete("t","k");' +
    'await files.write("f","text"); await files.read("f"); await files.remove("f"); await files.list();' +
    'await plugin("test", {ok:true}); try { await server("call", 1) } catch (e) {' +
    'document.querySelector("output").textContent = rows[0].key + rows[0].value + e.message }' +
    '})()</script>'
  options.onCall = vi.fn(async ({ op }: ProjectCall) => {
    if (op === 'server') throw new Error('denied')
    if (op === 'db.list') return [{ key: 'a', value: 2 }]
  })
  const result = mountFrame(container, options)
  await loadPage()
  expect(await (await result).inspect()).toBe('a2denied')
  expect(vi.mocked(options.onCall).mock.calls.map(([call]) => call)).toEqual([
    { op: 'db.put', args: ['t', 'k', 1] }, { op: 'db.get', args: ['t', 'k'] },
    { op: 'db.list', args: ['t'] }, { op: 'db.delete', args: ['t', 'k'] },
    { op: 'files.write', args: ['f', 'text'] }, { op: 'files.read', args: ['f'] },
    { op: 'files.remove', args: ['f'] }, { op: 'files.list', args: [] },
    { op: 'plugin', args: ['test', { ok: true }] }, { op: 'server', args: ['call', 1] },
  ])
})

test('caps snapshots, rejects invalid and disabled targets, and fails incorrect text expectations', async () => {
  options.html = '<button disabled>Wait</button><textarea></textarea><div>' + 'x'.repeat(16000) + '</div>'
  const result = mountFrame(container, options)
  await loadPage()
  const frame = await result
  expect(await frame.inspect()).toHaveLength(8192)
  await expect(frame.act({ action: 'click', selector: 'button' })).rejects.toThrow('不可用')
  await expect(frame.act({ action: 'fill', selector: 'div', value: 'oops' })).rejects.toThrow('填写')
  await expect(frame.act({ action: 'click', selector: '[' })).rejects.toThrow()
  await expect(frame.act({ action: 'expectText', selector: 'button', value: 'wrong' })).rejects.toThrow('预期文本')
  const active = frame.act({ action: 'click', selector: '#missing' })
  controller.abort()
  await expect(active).rejects.toMatchObject({ name: 'AbortError' })
  expect(container.childElementCount).toBe(0)
})

test('rejects script exceptions before ready and closes the failed instance', async () => {
  options.html = '<script>throw new Error("boot failure")</script>'
  const rejected = expect(mountFrame(container, options)).rejects.toThrow('boot failure')
  await loadPage()
  await rejected
  expect(options.onError).toHaveBeenCalledWith(expect.stringContaining('boot failure'))
  expect(container.childElementCount).toBe(0)
})

test('bounds HTML by UTF-8 bytes and releases failed handshakes and pre-aborted mounts', async () => {
  await expect(mountFrame(container, { ...options, html: '字'.repeat(projectLimits.bundleBytes / 2) })).rejects.toThrow('限制')
  vi.useFakeTimers()
  const pending = mountFrame(container, options)
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'result', id: 0 }) }))
  vi.advanceTimersByTime(10000)
  await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
  controller.abort()
  await expect(mountFrame(container, options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(container.childElementCount).toBe(0)
})

function native() {
  mobile.platform = 'android'
  mobile.open.mockResolvedValue(undefined)
  mobile.send.mockResolvedValue(undefined)
  mobile.layout.mockResolvedValue(undefined)
  mobile.close.mockResolvedValue(undefined)
  mobile.remove.mockResolvedValue(undefined)
  mobile.addListener.mockResolvedValue({ remove: mobile.remove })
  let observe!: () => void
  const disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { observe = callback }
    observe() {}
    disconnect = disconnect
  })
  const measure = vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(4, 8, 300, 200))
  function receive(payload: unknown, id = mobile.send.mock.calls[0][0].id) {
    const [event, listener] = mobile.addListener.mock.calls[0]
    expect(event).toBe('message')
    listener({ id, json: JSON.stringify(payload) })
  }
  return { measure, receive, disconnect, resize: () => observe() }
}

test('uses a dedicated native view, follows layout and hides behind dialogs until dismissed', async () => {
  const { receive, measure, disconnect, resize } = native()
  const pending = mountFrame(container, options)
  await vi.waitFor(() => expect(mobile.send).toHaveBeenCalledOnce())
  const { id, json } = mobile.send.mock.calls[0][0]
  expect(mobile.open).toHaveBeenCalledWith({ id, x: 4, y: 8, width: 300, height: 200 })
  expect(container.querySelector('iframe')).toBeNull()
  expect(JSON.parse(json)).toEqual({ type: 'init', html: options.html, theme: options.theme, preview: true })
  receive({ type: 'result', id: 0 })
  const frame = await pending
  measure.mockReturnValue(new DOMRect(4, 9, 300, 160))
  resize()
  await vi.waitFor(() => expect(mobile.layout).toHaveBeenLastCalledWith({ id, x: 4, y: 9, width: 300, height: 160 }))
  const dialog = document.createElement('dialog')
  dialog.open = true
  document.body.append(dialog)
  await vi.waitFor(() => expect(mobile.layout).toHaveBeenLastCalledWith({ id, x: 0, y: 0, width: 0, height: 0 }))
  dialog.remove()
  await vi.waitFor(() => expect(mobile.layout).toHaveBeenLastCalledWith({ id, x: 4, y: 9, width: 300, height: 160 }))
  measure.mockReturnValue(new DOMRect(4, -10, 300, 160))
  window.dispatchEvent(new Event('scroll'))
  await vi.waitFor(() => expect(mobile.layout).toHaveBeenLastCalledWith({ id, x: 4, y: 0, width: 300, height: 150 }))
  const command = frame.inspect()
  receive({ type: 'result', id: 1, value: 'foreign' }, 'other')
  receive({ type: 'result', id: 1, value: 'test' })
  expect(await command).toBe('test')
  frame.destroy()
  expect(mobile.close).toHaveBeenCalledWith({ id })
  expect(mobile.remove).toHaveBeenCalledTimes(2)
  expect(disconnect).toHaveBeenCalledOnce()
})

test('validates native requests, ignores replayed IDs, and bounds host replies and actions', async () => {
  const { receive } = native()
  vi.mocked(options.onCall).mockResolvedValue('x'.repeat(projectLimits.dataBytes + 1024))
  container.hidden = true
  const pending = mountFrame(container, options)
  await vi.waitFor(() => expect(mobile.send).toHaveBeenCalledOnce())
  expect(mobile.open).toHaveBeenCalledWith(expect.objectContaining({ width: 0, height: 0 }))
  container.hidden = false
  receive({ type: 'result', id: 0 })
  const frame = await pending
  receive({ type: 'call', op: 'readSession', id: 1, args: [] })
  receive({ type: 'call', op: 'state.set', id: 2, args: [[]] })
  receive({ type: 'call', op: 'state.get', id: 3, args: [] })
  receive({ type: 'call', op: 'state.get', id: 3, args: [] })
  await vi.waitFor(() => expect(mobile.send).toHaveBeenCalledTimes(4))
  expect(options.onCall).toHaveBeenCalledExactlyOnceWith({ op: 'state.get', args: [] })
  for (const [{ json }] of mobile.send.mock.calls.slice(1)) expect(JSON.parse(json).error).toBeTruthy()
  vi.useFakeTimers()
  const action = frame.act({ action: 'click', selector: '#save' })
  vi.advanceTimersByTime(5000)
  await expect(action).rejects.toMatchObject({ name: 'TimeoutError' })
  receive({ type: 'call', op: 'state.get', id: 4, args: [] })
  expect(options.onCall).toHaveBeenCalledOnce()
  expect(mobile.close).toHaveBeenCalledOnce()
})

test('fails closed without the plugin and cancels native opening without sending HTML', async () => {
  native()
  mobile.platform = 'ios'
  mobile.available = false
  await expect(mountFrame(container, options)).rejects.toThrow('WebView')
  expect(container.childElementCount).toBe(0)
  mobile.available = true
  let complete!: () => void
  mobile.open.mockReturnValue(new Promise(resolve => { complete = resolve }))
  const pending = mountFrame(container, options)
  await vi.waitFor(() => expect(mobile.open).toHaveBeenCalledOnce())
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  complete()
  await vi.waitFor(() => expect(mobile.close).toHaveBeenCalledTimes(2))
  expect(mobile.remove).toHaveBeenCalledTimes(2)
  expect(mobile.send).not.toHaveBeenCalled()
})
