import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

const ios = import.meta.dirname
const app = join(ios, 'App')
const cli = createRequire(import.meta.resolve('@capacitor/cli/package.json'))
const plist = cli('plist')
const project = cli('xcode').project(join(ios, 'Vivian.xcodeproj/project.pbxproj'))
project.parseSync()
const objects = project.hash.project.objects
const { uuid, firstTarget } = project.getFirstTarget()

function fileName(ref: string | { value: string }) {
  const id = typeof ref === 'string' ? ref : ref.value
  const file = objects.PBXBuildFile[id].fileRef
  return objects.PBXFileReference[file]?.path ?? objects.PBXVariantGroup[file].name
}

test('the iOS target compiles every Swift source, links the locked package and bundles the Web app', () => {
  const sources = project.pbxSourcesBuildPhaseObj(uuid).files.map(fileName)
  expect(sources.sort()).toEqual(readdirSync(app).filter(name => name.endsWith('.swift')).sort())
  const resources = project.pbxResourcesBuildPhaseObj(uuid).files.map(fileName)
  expect(resources).toEqual(expect.arrayContaining(['public', 'capacitor.config.json', 'InfoPlist.strings', 'Assets.xcassets']))
  const [framework] = project.pbxFrameworksBuildPhaseObj(uuid).files
  const dependency = objects.PBXBuildFile[framework].productRef
  expect(firstTarget.packageProductDependencies).toContain(dependency)
  const product = objects.XCSwiftPackageProductDependency[dependency]
  expect(product.productName).toBe('Capacitor')
  const path = JSON.parse(objects.XCLocalSwiftPackageReference[product.package].relativePath)
  expect(existsSync(join(ios, path, 'Package.swift'))).toBe(true)
})

test('the host registers FiolyChat and exposes the native conversation contract', () => {
  const controller = readFileSync(join(app, 'App.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'FiolyChat.swift'), 'utf8')
  expect(controller).toContain('registerPluginInstance(FiolyChat())')
  expect(plugin).toContain('let jsName = "FiolyChat"')
  for (const method of ['capabilities', 'present', 'update', 'dismiss']) {
    expect(plugin).toContain('CAPPluginMethod(name: "' + method + '", returnType: CAPPluginReturnPromise)')
    expect(plugin).toContain('@objc func ' + method + '(_ call: CAPPluginCall)')
  }
  expect(plugin).toContain('call.resolve(["checklist": 1, "garden": 1, "voice": 1])')
  expect(plugin).toContain('notifyListeners("action", data:')
  expect(plugin).toContain('call.resolve(["resync":')
  expect(plugin).toContain('guard let owner = SessionStore.current?.generation')
})

test('navigation keeps the measured bar under chat with one interactive and accessible set of tabs', () => {
  const root = readFileSync(join(app, 'App.swift'), 'utf8')
  const host = readFileSync(join(app, 'HostPlugin.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'FiolyNavigation.swift'), 'utf8')
  const views = readFileSync(join(app, 'ChatViews.swift'), 'utf8')
  expect(root).toContain('registerPluginInstance(FiolyNavigation())')
  const showChat = root.slice(root.indexOf('func showChat(')).split('\n    }')[0]
  expect(showChat).not.toContain('navigation?.invalidate()')
  expect(showChat).toContain('navigation?.layoutBar()')
  expect(root).toContain('guard !keyboardVisible, let window')
  expect(plugin).toContain('bar.view.isUserInteractionEnabled = !root.chatCoversNavigation')
  expect(plugin).toContain('bar.view.accessibilityElementsHidden = root.chatCoversNavigation')
  expect(root).toContain('UIScene.willDeactivateNotification')
  expect(root).toContain('UIScene.didDisconnectNotification')
  expect(host).toContain('as? FiolyNavigation)?.closeForSessionChange()')
  expect(plugin).toContain('let jsName = "FiolyNavigation"')
  for (const method of ['show', 'dismiss']) {
    expect(plugin).toContain('CAPPluginMethod(name: "' + method + '", returnType: CAPPluginReturnPromise)')
    expect(plugin).toContain('@objc func ' + method + '(_ call: CAPPluginCall)')
  }
  expect(plugin).toContain('ChatTabBar(style: ChatStyle(frame), tabs: frame.tabs)')
  expect(views).toContain('.accessibilityLabel(tab.label)')
  expect(views).toContain('.accessibilityAddTraits(tab.selected ? .isSelected : [])')
  expect(plugin).toContain('controller.safeAreaRegions = []')
  expect(plugin).toContain('controller.sizeThatFits(in:')
  expect(plugin).toContain('root.view.safeAreaLayoutGuide.layoutFrame')
  expect(plugin).toContain('call.resolve(["height": Double(layout.height)])')
  expect(plugin).toContain('notifyListeners("navigate", data: event)')
  expect(plugin).toContain('child is WKWebView && !child.isHidden')
  expect(plugin).not.toMatch(/URLSession|UserDefaults|endEditing|FirstResponder|evaluateJavaScript|additionalSafeAreaInsets/)
})

test('the native garden uses accessible actions, the shared dock and only bundled scenery', () => {
  const controller = readFileSync(join(app, 'ChatController.swift'), 'utf8')
  const home = readFileSync(join(app, 'GardenHome.swift'), 'utf8')
  const landscape = readFileSync(join(app, 'GardenLandscape.swift'), 'utf8')
  for (const id of ['topics', 'profile', 'follow', 'newTopic', 'style', 'light', 'notice', 'continue', 'pet', 'prompt.']) {
    expect(home).toContain('"garden.' + id)
  }
  expect(home).toContain('.accessibilityLabel(prompt.label)')
  expect(home).toContain('perform(.prompt(index))')
  expect(home).toContain('.sheet(isPresented:')
  expect(home).toContain('perform(.light(')
  expect(home).toContain('.accessibilityAddTraits(chosen ? .isSelected : [])')
  expect(controller).toContain('page.action(.garden, garden: action)')
  expect(controller).toContain('page.action(.garden, garden: .wake)')
  expect(controller).toContain('UIStackView(arrangedSubviews: [composer, navigation.view])')
  expect(controller).toContain('guard self.page.frame.home == nil, let window')
  expect(controller).toContain('UIWindow.didResignKeyNotification')
  expect(controller).toContain('UIScene.willDeactivateNotification')
  expect(controller).toContain('UIAccessibility.reduceMotionStatusDidChangeNotification')
  expect(landscape).toContain('Bundle.main.resourceURL')
  expect(landscape).toContain('fioly-garden.json')
  expect(landscape).toContain('kCGImageSourceThumbnailMaxPixelSize')
  expect(landscape).toContain('paused: !motion.running')
  expect(home + landscape).not.toMatch(/URLSession|UserDefaults|AsyncImage|URL\(string:|WKWebView/)
})

test('native voice gestures, accessible playback and lifecycle use the chat bridge', () => {
  const controller = readFileSync(join(app, 'ChatController.swift'), 'utf8')
  const composer = readFileSync(join(app, 'ChatComposer.swift'), 'utf8')
  const screen = readFileSync(join(app, 'ChatVoiceViews.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'FiolyChat.swift'), 'utf8')
  expect(composer).toContain('gesture.minimumPressDuration = 0.28')
  expect(composer).toContain('selection ?? editor.selectedRange')
  expect(composer).toContain('case .cancelled, .failed:')
  expect(controller).toContain('page.voiceAction(action)')
  expect(controller).toContain('AVAudioSession.interruptionNotification')
  expect(plugin).toMatch(/controller\.interruptVoice\(\)[\s\S]+controller\.emit = nil/)
  expect(controller).toContain('controller.view.accessibilityViewIsModal = true')
  for (const control of ['chat.automatic', 'chat.narrate.', 'voice.captions', 'voice.elapsed', 'voice.preview', 'voice.cancel', 'voice.edit']) {
    expect(screen).toContain('accessibilityIdentifier("' + control + '"')
  }
  expect(screen).toContain('.accessibilityIdentifier("voice." + operation.rawValue).accessibilityLabel(label)')
  expect(screen).not.toMatch(/URLSession|AVAudioRecorder|SFSpeechRecognizer|AVSpeechSynthesizer|UserDefaults/)
  for (const locale of ['en', 'zh-Hans']) {
    const usage = readFileSync(join(app, locale + '.lproj/InfoPlist.strings'), 'utf8')
    expect(usage).toMatch(/"NSMicrophoneUsageDescription" = "[^"\n]*(实时语音|voice conversations)/)
  }
})

test('the native checklist is wired to the chat page and exposes accessible item actions', () => {
  const controller = readFileSync(join(app, 'ChatController.swift'), 'utf8')
  const bubble = readFileSync(join(app, 'ChatViews.swift'), 'utf8')
  const checklist = readFileSync(join(app, 'ChatChecklist.swift'), 'utf8')
  expect(controller).toContain('page.checklist(for: id)')
  expect(controller).toContain('page.action(.checklist, id: id, operation: operation)')
  expect(bubble).toContain('checklistAction(.use)')
  expect(bubble).toContain('ChatChecklist(list: list')
  for (const control of ['check', 'remove', 'draft', 'add', 'save', 'retry', 'reload']) {
    expect(checklist).toContain('"chat.checklist.' + control)
  }
  expect(checklist).toContain('accessibilityValue(item.checked')
  expect(checklist).toContain('field.markedTextRange')
  expect(checklist).not.toMatch(/URLSession|UserDefaults|FileManager|UIPasteboard/)
})

test('the host registers FiolySession with the verification, draft and sync APIs', () => {
  const controller = readFileSync(join(app, 'App.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'FiolySession.swift'), 'utf8')
  expect(controller).toContain('registerPluginInstance(FiolySession())')
  expect(plugin).toContain('let jsName = "FiolySession"')
  for (const method of ['verify', 'openDraft', 'saveDraft', 'openSync', 'syncPage', 'commitSync']) {
    expect(plugin).toContain('CAPPluginMethod(name: "' + method + '", returnType: CAPPluginReturnPromise)')
    expect(plugin).toContain('@objc func ' + method + '(_ call: CAPPluginCall)')
  }
  expect(plugin).toContain('isExcludedFromBackup = true')
  expect(plugin).toContain('SessionStore.withVerifiedOwner(owner, generation: generation)')
})

test('APNs is opt-in and delivers token changes and notification taps through the existing host', () => {
  const controller = readFileSync(join(app, 'App.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'FiolyPush.swift'), 'utf8')
  expect(controller).toContain('registerPluginInstance(FiolyPush.shared)')
  expect(controller).toContain('FiolyPush.shared.updateToken(deviceToken)')
  expect(controller).toContain('FiolyPush.shared.updateToken(nil)')
  expect(controller).toContain('HostPlugin.shared.receive(response)')
  expect(plugin).toContain('let jsName = "FiolyPush"')
  expect(plugin).toContain('CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise)')
  expect(plugin).toContain('notifyListeners("changed", data: [:])')
  const push = plist.parse(readFileSync(join(app, 'VivianPush.entitlements'), 'utf8'))
  expect(push['aps-environment']).toBe('$(FIOLY_APNS_ENVIRONMENT)')
  expect(push['com.apple.developer.healthkit']).toBe(true)
  const configs = objects.XCConfigurationList[firstTarget.buildConfigurationList].buildConfigurations
  for (const config of configs) {
    const { buildSettings: settings, name } = objects.XCBuildConfiguration[config]
    const rights = plist.parse(readFileSync(join(ios, settings.CODE_SIGN_ENTITLEMENTS), 'utf8'))
    expect(rights['aps-environment']).toBeUndefined()
    expect(settings.FIOLY_APNS_ENVIRONMENT).toBe(name === 'Debug' ? 'development' : 'production')
    const info = plist.parse(readFileSync(join(ios, settings.INFOPLIST_FILE), 'utf8'))
    expect(info.FiolyPushEntitlements).toBe('$(CODE_SIGN_ENTITLEMENTS)')
    expect(info.FiolyPushEnvironment).toBe('$(FIOLY_APNS_ENVIRONMENT)')
    expect(info.FiolyPushSigning).toBe('$(CODE_SIGNING_ALLOWED)')
  }
})

function runSwift(sources: string[], suite: string, args: string[] = []) {
  const temp = mkdtempSync(join(tmpdir(), 'fioly-ios-'))
  try {
    const binary = join(temp, suite)
    execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-swift-version', '5',
      ...sources.map(name => join(app, name)), join(ios, 'Tests', suite + '.swift'), '-lsqlite3', '-o', binary])
    execFileSync(binary, args)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

test.runIf(process.platform === 'darwin')('Swift replays shared chat frames and guards late edits and actions', () => {
  runSwift(['NativeChat.swift', 'NativeGarden.swift', 'NativeVoice.swift', 'ChatMarkdown.swift'], 'ChatPageTests',
    [join(ios, '../../../tests/native-chat-frames.json')])
}, 60000)

test.runIf(process.platform === 'darwin')('Swift checks instance identity, request isolation and SQLite revisions', () => {
  runSwift(['SessionVerification.swift', 'DraftDatabase.swift'], 'SessionTests')
}, 60000)

test.runIf(process.platform === 'darwin')('Swift retries failed session deletes and preserves expiry across timeouts', () => {
  runSwift(['SessionVerification.swift', 'SessionStore.swift'], 'SessionStoreTests')
}, 60000)

test.runIf(process.platform === 'darwin')('Swift checks navigation owner, revision, events and measured insets', () => {
  runSwift(['NativeChat.swift', 'NativeGarden.swift', 'NativeVoice.swift', 'NativeNavigation.swift'], 'NavigationTests')
}, 60000)

test.runIf(process.platform === 'darwin')('Swift checks optional push, token rotation and notification ownership', () => {
  runSwift(['PushState.swift'], 'PushTests')
}, 60000)

test.runIf(process.platform === 'darwin')('Swift checks AppDataStore SQLite WAL, CAS, outbox and C12 stash/wipe', () => {
  runSwift(['AppDataStore.swift'], 'AppDataStoreTests')
}, 60000)

test('the app registers a single calendar bridge for busy reads and confirmed writes', () => {
  const controller = readFileSync(join(app, 'App.swift'), 'utf8')
  const plugin = readFileSync(join(app, 'CalendarPlugin.swift'), 'utf8')
  expect(controller).toContain('registerPluginInstance(CalendarPlugin())')
  expect(plugin).toContain('let jsName = "ValueBrandCalendar"')
  for (const method of ['readBusy', 'writeCalendar']) {
    expect(plugin).toContain('CAPPluginMethod(name: "' + method + '", returnType: CAPPluginReturnPromise)')
    expect(plugin).toContain('@objc func ' + method + '(_ call: CAPPluginCall)')
  }
  for (const locale of ['en', 'zh-Hans']) {
    const usage = readFileSync(join(app, locale + '.lproj', 'InfoPlist.strings'), 'utf8')
    expect(usage).toMatch(/"NSCalendarsFullAccessUsageDescription" = "[^"]*(busy times|忙碌时段)/)
  }
})

test('iOS offers default, dark and tinted artwork from 1024px masters', () => {
  const catalog = join(app, 'Assets.xcassets/AppIcon.appiconset/Contents.json')
  const { images } = JSON.parse(readFileSync(catalog, 'utf8'))
  expect(images).toHaveLength(3)
  for (const mode of ['light', 'dark', 'tinted']) {
    const filename = mode === 'light' ? 'fioly.png' : 'fioly-' + mode + '.png'
    const entry = images.find((image: { filename: string }) => image.filename === filename)
    expect(entry).toMatchObject({ idiom: 'universal', platform: 'ios', size: '1024x1024' })
    expect(entry.appearances).toEqual(mode === 'light' ? undefined : [{ appearance: 'luminosity', value: mode }])
    const source = mode === 'light' ? 'fioly.png' : 'fioly/' + mode + '.png'
    const bytes = readFileSync(join(ios, '../../../products', source))
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1024, 1024])
    expect(bytes[25]).toBe(mode === 'tinted' ? 0 : 2)
  }
})

test('both configurations enable read-only HealthKit and require secure transport', () => {
  const configs = objects.XCConfigurationList[firstTarget.buildConfigurationList].buildConfigurations
  expect(configs).toHaveLength(2)
  for (const id of configs) {
    const settings = objects.XCBuildConfiguration[id].buildSettings
    const info = plist.parse(readFileSync(join(ios, settings.INFOPLIST_FILE), 'utf8'))
    expect(info.CFBundleDisplayName).toBe('Fioly')
    expect(settings.ASSETCATALOG_COMPILER_APPICON_NAME).toBe('AppIcon')
    const rights = plist.parse(readFileSync(join(ios, settings.CODE_SIGN_ENTITLEMENTS), 'utf8'))
    expect(rights['com.apple.developer.healthkit']).toBe(true)
    expect(info.NSHealthShareUsageDescription).toBeTruthy()
    expect(info.NSHealthUpdateUsageDescription).toBeUndefined()
    expect(info.NSCalendarsFullAccessUsageDescription).toBeTruthy()
    expect(info.NSAppTransportSecurity).toBeUndefined()
  }
  const config = JSON.parse(readFileSync(join(app, 'capacitor.config.json'), 'utf8'))
  expect(config.server).toEqual({ hostname: 'localhost', iosScheme: 'app', allowNavigation: [] })
  expect(config.loggingBehavior).toBe('none')
  expect(config.plugins.CapacitorHttp.disabled).toBe(true)
})
