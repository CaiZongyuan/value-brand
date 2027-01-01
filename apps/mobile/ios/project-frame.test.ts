// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, test, vi } from 'vitest'

const app = join(import.meta.dirname, 'App')
const source = readFileSync(join(app, 'FiolyProjectFrame.swift'), 'utf8')

function swiftString(name: string) {
  const literal = source.split('let ' + name + ' = """')[1]?.split('"""')[0]
  if (!literal) throw new Error('Missing ' + name)
  return literal
}

test('FiolyProjectFrame loads a separate view in an isolated WKContentWorld and resolves only when ready', () => {
  expect(readFileSync(join(app, 'App.swift'), 'utf8')).toContain('registerPluginInstance(FiolyProjectFrame())')
  expect(source).toContain('let jsName = "FiolyProjectFrame"')
  for (const method of ['open', 'layout', 'send', 'close', 'forceStop']) {
    expect(source).toContain('CAPPluginMethod(name: "' + method + '", returnType: CAPPluginReturnPromise)')
    expect(source).toContain('@objc func ' + method + '(_ call: CAPPluginCall)')
  }
  expect(source).toContain('WKContentWorld.world(name: "fioly-host-bridge")')
  expect(source).toContain('WKScriptMessageHandlerWithReply')
  expect(source).toContain('addScriptMessageHandler(self, contentWorld: Self.bridgeWorld, name: Self.port)')
  expect(source).toContain('removeScriptMessageHandler(forName: Self.port, contentWorld: Self.bridgeWorld)')
  expect(source).toContain('message.world === Self.bridgeWorld')
  expect(source).toContain('config.websiteDataStore = .nonPersistent()')
  expect(source).toContain('config.userContentController = WKUserContentController()')
  expect(source).toContain('host.addSubview(child)')
  expect(source).toContain('host.scrollView.zoomScale')
  expect(source).toContain('view.isHidden = rect.isEmpty')
  expect(source).toContain('rect.isEmpty ? host.bounds')
  expect(source).toMatch(/didFinish navigation:[\s\S]*in: Self\.bridgeWorld[\s\S]*opening\.resolve\(\)/)
  expect(source).not.toMatch(/callAsyncJavaScript\([\s\S]{0,200}in:\s*\.page/)
  expect(source).not.toMatch(/addScriptMessageHandler\([^)]*\.page/)
})

test('S8: local entry allows outer sandbox iframe srcdoc while enforcing sandbox CSP and cached offline rules', () => {
  expect(source).toContain('Bundle.main.url(forResource: "fioly-sandbox", withExtension: "html", subdirectory: "public")')
  expect(source).toContain('!allowedEntry, action.targetFrame?.isMainFrame == true')
  expect(source).toContain('!servedEntry, task.request.url == Self.entry')
  expect(source).toContain('decisionHandler(.cancel)')
  expect(source).not.toMatch(/loadFileURL|loadHTMLString|URLSession|UIApplication\.shared\.open|WebViewAssetHandler/)
  for (const directive of [
    'sandbox allow-scripts',
    "default-src 'none'",
    "connect-src 'none'",
    "frame-src 'self' fioly-sandbox://local",
    "base-uri 'none'",
    "form-action 'none'",
    "worker-src 'none'",
  ]) {
    expect(source).toContain(directive)
  }
  expect(source).toContain('prepareSandboxHTML')
  expect(source).not.toMatch(/allow-same-origin|allow-popups|allow-top-navigation/)

  // WKContentRuleList compiled and cached once per process instead of recompiling on every open().
  expect(source).toContain('cachedOfflineRules')
  expect(source).toContain('lookUpContentRuleList(forIdentifier: offlineRuleIdentifier)')
  expect(source).toContain('Self.loadOfflineRules')
  expect(source).toMatch(/guard let rules else[\s\S]*userContentController\.add\(rules\)[\s\S]*view\.load\(/)

  const rules: { trigger: { 'url-filter': string }; action: { type: string } }[] = JSON.parse(swiftString('offlineRules'))
  const blocked = (url: string) =>
    rules.filter(rule => new RegExp(rule.trigger['url-filter'], 'i').test(url)).at(-1)?.action.type === 'block'
  const entry = 'fioly-sandbox://local/fioly-sandbox.html'
  expect(blocked(entry)).toBe(false)
  expect(blocked('about:srcdoc')).toBe(false)
  expect(blocked('data:image/png;base64,AA==')).toBe(false)
  for (const url of [
    entry + '?redirect',
    'fioly-sandbox://local/other.html',
    'app://localhost/index.html',
    'file:///private/data',
    'https://example.org/',
    'http://localhost/',
    'wss://example.org',
    'tel:0123',
  ]) {
    expect(blocked(url), url).toBe(true)
  }
})

test('Apple 4.7.2/4.7.3: document-start guard denies file activation and device APIs while allowing ordinary controls', () => {
  expect(source).toContain('injectionTime: .atDocumentStart')
  expect(source).toContain('runOpenPanelWith parameters: WKOpenPanelParameters')
  expect(source.match(/decisionHandler\(\.deny\)/g)).toHaveLength(2)
  expect(source).toContain('javaScriptCanOpenWindowsAutomatically = false')
  const linux = readFileSync(join(app, 'LinuxPlugin.swift'), 'utf8')
  expect(linux).toContain('call.reject("iSH unavailable", "UNAVAILABLE")')
  const frame = document.createElement('iframe')
  document.body.append(frame)
  try {
    const scope = frame.contentWindow as Window & typeof globalThis
    const picker = vi.fn()
    scope.HTMLInputElement.prototype.showPicker = picker
    Object.defineProperty(scope, 'RTCPeerConnection', { value: vi.fn(), configurable: true })
    runInNewContext(swiftString('restrictions'), {
      window: scope,
      Navigator: scope.Navigator,
      HTMLInputElement: scope.HTMLInputElement,
    })
    expect(scope.RTCPeerConnection).toBeUndefined()
    expect(scope.navigator.geolocation).toBeUndefined()
    const input = scope.document.createElement('input')
    scope.document.body.append(input)
    const click = () => input.dispatchEvent(new scope.MouseEvent('click', { bubbles: true, cancelable: true }))
    input.type = 'file'
    expect(click()).toBe(false)
    Object.defineProperty(input, 'type', { value: 'text', configurable: true })
    expect(click()).toBe(false)
    input.showPicker()
    expect(picker).not.toHaveBeenCalled()
    Reflect.deleteProperty(input, 'type')
    input.type = 'date'
    expect(click()).toBe(true)
    input.showPicker()
    expect(picker).toHaveBeenCalledOnce()
  } finally {
    frame.remove()
  }
})

test('uses monotonic UInt64 generation counter, 2 MiB message cap, and emits renderProcessGone on Jetsam kill', () => {
  expect(source).not.toContain('usedIDs')
  expect(source).toContain('generationCounter: UInt64 = 0')
  expect(source).toContain('plugin?.generationCounter == frameGeneration')
  expect(source).toContain('call.getString("id") == preview.id')
  expect(source).toContain('plugin?.active === self')
  expect(source).toContain('sessionGeneration == SessionStore.current?.generation')
  expect(source).toContain('message.webView === view')
  expect(source).toContain('message.frameInfo.isMainFrame')
  expect(source).toContain('let port = "fiolyPort"')
  expect(source).toContain('message.body as? String')
  expect(source).toContain('messageLimit = 2 * 1024 * 1024')
  expect(source.match(/json\.utf8\.count <= /g)).toHaveLength(2)
  expect(source).toContain('notifyListeners("message", data: ["id": id, "json": json])')
  expect(source).toContain('window.__fiolyHostBridge.dispatch(jsonString)')
  expect(source).toContain('arguments: ["jsonString": json]')
  expect(source).toContain('UIScene.didDisconnectNotification')
  expect(source).toContain('host.observe(\\.isLoading')
  expect(source).toMatch(/webViewWebContentProcessDidTerminate[\s\S]*notifyListeners\("renderProcessGone"/)
  expect(source).toContain('view?.removeFromSuperview()')
  expect(source).toContain('opening?.reject(reason)')
  expect(source).toContain('for call in sending { call.reject(reason) }')
})
