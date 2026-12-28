import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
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
  expect(resources).toEqual(expect.arrayContaining(['public', 'capacitor.config.json', 'InfoPlist.strings']))
  const [framework] = project.pbxFrameworksBuildPhaseObj(uuid).files
  const dependency = objects.PBXBuildFile[framework].productRef
  expect(firstTarget.packageProductDependencies).toContain(dependency)
  const product = objects.XCSwiftPackageProductDependency[dependency]
  expect(product.productName).toBe('Capacitor')
  const path = JSON.parse(objects.XCLocalSwiftPackageReference[product.package].relativePath)
  expect(existsSync(join(ios, path, 'Package.swift'))).toBe(true)
})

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

test('both configurations enable read-only HealthKit and require secure transport', () => {
  const configs = objects.XCConfigurationList[firstTarget.buildConfigurationList].buildConfigurations
  expect(configs).toHaveLength(2)
  for (const id of configs) {
    const settings = objects.XCBuildConfiguration[id].buildSettings
    const info = plist.parse(readFileSync(join(ios, settings.INFOPLIST_FILE), 'utf8'))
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
