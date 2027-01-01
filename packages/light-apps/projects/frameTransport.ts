import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { t } from '../../ui/i18n'

type Client = {
  connect: (send: (json: string) => void | Promise<void>) => void
  receive: (json: unknown) => void
  fail: (reason: unknown) => void
}

type Bounds = { x: number; y: number; width: number; height: number }
type NativeFrame = {
  open: (options: Bounds & { id: string }) => Promise<void>
  layout: (options: Bounds & { id: string }) => Promise<void>
  send: (options: { id: string; json: string }) => Promise<void>
  close: (options: { id: string }) => Promise<void>
  forceStop?: (options: { id: string }) => Promise<void>
  addListener: ((name: 'message', receive: (message: { id: string; json: string }) => void) => Promise<PluginListenerHandle>) &
    ((name: 'renderProcessGone', receive: (event: { id: string; didCrash?: boolean }) => void) => Promise<PluginListenerHandle>)
}

const pluginName = 'FiolyProjectFrame'
let plugin: NativeFrame | undefined

export function attachFrame(container: HTMLElement, client: Client) {
  if (Capacitor.getPlatform() === 'web') return webFrame(container, client)
  if (!Capacitor.isPluginAvailable(pluginName)) throw new Error('此客户端缺少轻应用专用 WebView')
  plugin ??= registerPlugin<NativeFrame>(pluginName)
  return nativeFrame(container, client, plugin)
}

function createMountNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function webFrame(container: HTMLElement, client: Client) {
  const nonce = createMountNonce()
  const frame = document.createElement('iframe')
  frame.title = t('应用预览', 'App preview')
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('credentialless', '')
  frame.referrerPolicy = 'no-referrer'
  frame.allow = ['camera', 'microphone', 'geolocation', 'clipboard-read', 'clipboard-write', 'fullscreen',
    'payment', 'usb', 'serial', 'hid', 'midi', 'display-capture', 'publickey-credentials-get',
    'accelerometer', 'gyroscope', 'magnetometer', 'screen-wake-lock', 'picture-in-picture']
    .map(name => name + " 'none'").join('; ')
  if ('share' in navigator) frame.allow += "; web-share 'none'"
  frame.style.cssText = 'display:block;width:100%;height:100%;border:0'
  // S2 Hardening: Pass per-mount cryptographic nonce via URL hash (not sent in HTTP requests).
  frame.src = './fioly-sandbox.html#nonce=' + nonce
  const { port1, port2 } = new MessageChannel()
  const failed = () => client.fail(new Error('轻应用沙箱加载失败'))
  frame.onerror = port1.onmessageerror = failed
  frame.onload = () => {
    frame.onload = failed
    port1.onmessage = ({ data }) => {
      if (data !== 'fioly:connected:' + nonce) return failed()
      port1.onmessage = event => client.receive(event.data)
      client.connect(json => port1.postMessage(json))
    }
    // The opaque origin cannot be a targetOrigin. Authenticate handshake with cryptographic per-mount nonce.
    frame.contentWindow?.postMessage({ type: 'fioly:connect', nonce }, '*', [port2])
  }
  container.append(frame)
  return () => {
    frame.onload = frame.onerror = null
    port1.close()
    port2.close()
    frame.remove()
  }
}

const hidden = { x: 0, y: 0, width: 0, height: 0 }
function bounds(container: HTMLElement): Bounds {
  if (!container.isConnected || container.closest('[hidden], [inert], [aria-hidden="true"]') || document.hidden ||
      getComputedStyle(container).visibility === 'hidden') return hidden
  for (const dialog of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')) {
    if (!dialog.contains(container) && !dialog.closest('[hidden], [aria-hidden="true"]') &&
        getComputedStyle(dialog).display !== 'none') return hidden
  }
  const rect = container.getBoundingClientRect()
  let x = Math.max(0, rect.left)
  let y = Math.max(0, rect.top)
  let right = Math.min(innerWidth, rect.right)
  let bottom = Math.min(innerHeight, rect.bottom)
  for (let parent = container.parentElement; parent; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent)
    const clip = parent.getBoundingClientRect()
    if (overflowX && overflowX !== 'visible') {
      x = Math.max(x, clip.left)
      right = Math.min(right, clip.right)
    }
    if (overflowY && overflowY !== 'visible') {
      y = Math.max(y, clip.top)
      bottom = Math.min(bottom, clip.bottom)
    }
  }
  const width = right - x
  const height = bottom - y
  return width > 0 && height > 0 ? { x, y, width, height } : hidden
}

function nativeFrame(container: HTMLElement, client: Client, host: NativeFrame) {
  const id = crypto.randomUUID()
  let listener: PluginListenerHandle | undefined
  let crashListener: PluginListenerHandle | undefined
  let closed = false
  let started = false
  let previous: Bounds
  let scheduled = 0
  const layout = () => {
    scheduled = 0
    const next = bounds(container)
    if (next.x === previous.x && next.y === previous.y && next.width === previous.width && next.height === previous.height) return
    previous = next
    void host.layout({ id, ...next }).catch(client.fail)
  }
  const schedule = () => { if (!closed && !scheduled) scheduled = requestAnimationFrame(layout) }
  const resize = new ResizeObserver(schedule)
  const overlays = new MutationObserver(schedule)
  const dismiss = () => host.close({ id }).catch(() => {})
  async function open() {
    listener = await host.addListener('message', message => {
      if (!closed && started && message?.id === id) client.receive(message.json)
    })
    crashListener = await host.addListener('renderProcessGone', event => {
      if (!closed && started && event?.id === id) client.fail(new Error('轻应用渲染进程已退出'))
    })
    if (closed) {
      void crashListener.remove().catch(() => {})
      return listener.remove()
    }
    previous = bounds(container)
    started = true
    await host.open({ id, ...previous })
    if (closed) return dismiss()
    resize.observe(container)
    overlays.observe(document.body, { childList: true, subtree: true,
      attributeFilter: ['hidden', 'inert', 'role', 'open', 'aria-hidden', 'class', 'style'] })
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    document.addEventListener('visibilitychange', schedule)
    layout()
    client.connect(json => host.send({ id, json }))
  }
  void open().catch(client.fail)
  return () => {
    closed = true
    cancelAnimationFrame(scheduled)
    resize.disconnect()
    overlays.disconnect()
    window.removeEventListener('scroll', schedule, true)
    window.removeEventListener('resize', schedule)
    document.removeEventListener('visibilitychange', schedule)
    void listener?.remove().catch(() => {})
    void crashListener?.remove().catch(() => {})
    if (started) void dismiss()
  }
}
