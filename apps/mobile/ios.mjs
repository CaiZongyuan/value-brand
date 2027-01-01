import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { verifyWebBuild, webIdentity } from '../../products/config.ts'

const ios = join(import.meta.dirname, 'ios')
const app = join(ios, 'App')
const target = join(app, 'public')
const bundleId = 'com.valuebrand.app'

export function verifyIosTarget() {
  if ((process.env.VALUE_BRAND_PRODUCT ?? 'vivian') !== 'vivian') {
    throw new Error('The iOS target ' + bundleId + ' only supports Fioly. Rebuild with VALUE_BRAND_PRODUCT=vivian')
  }

  // Debug and Release share the same Web assets and the original Vivian installation.
  const cli = createRequire(import.meta.resolve('@capacitor/cli/package.json'))
  const project = cli('xcode').project(join(ios, 'Vivian.xcodeproj/project.pbxproj'))
  project.parseSync()
  const { XCConfigurationList, XCBuildConfiguration } = project.hash.project.objects
  const vivian = project.pbxTargetByName('Vivian')
  const configs = XCConfigurationList[vivian?.buildConfigurationList]?.buildConfigurations
  if (!configs?.length) throw new Error('Missing iOS build configurations for Vivian')
  for (const config of configs) {
    const { name, buildSettings } = XCBuildConfiguration[config.value ?? config]
    const info = cli('plist').parse(readFileSync(join(ios, buildSettings.INFOPLIST_FILE), 'utf8'))
    if (info.CFBundleDisplayName !== webIdentity.name || info.CFBundleIdentifier !== '$(PRODUCT_BUNDLE_IDENTIFIER)' ||
        info.CFBundleShortVersionString !== '$(MARKETING_VERSION)') {
      throw new Error('iOS ' + name + ' Info.plist mismatch. Expected the Fioly target identity and version')
    }
    if (buildSettings.PRODUCT_BUNDLE_IDENTIFIER !== bundleId || buildSettings.MARKETING_VERSION !== webIdentity.version) {
      throw new Error('iOS ' + name + ' identity mismatch. Expected ' + bundleId + ' version ' + webIdentity.version)
    }
  }
}

function applyNetworkPolicy(web) {
  // Apply the native network policy before Vite loads any modules, including for manually entered origins.
  const policy = [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'",
    existsSync(join(web, 'speech-runtime/browser.mjs')) ? "worker-src 'self' blob:" : "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:", "media-src 'self' blob:", "connect-src 'self' blob: https: wss:",
    "object-src 'none'", "frame-src 'none'", "base-uri 'none'", "form-action 'none'",
  ].join('; ')
  const html = readFileSync(join(web, 'index.html'), 'utf8')
  if (!html.includes('<head>')) throw new Error('Missing Web app head')
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + policy + '">'
  writeFileSync(join(web, 'index.html'), html.replace('<head>', '<head>\n    ' + meta))
}

if (import.meta.main) {
  verifyIosTarget()
  const web = resolve(process.env.VALUE_BRAND_WEB_DIST || join(import.meta.dirname, '../web/dist'))
  if (!existsSync(join(web, 'index.html'))) throw new Error('Run pnpm build before syncing iOS')
  verifyWebBuild(web)
  if (!existsSync(join(import.meta.dirname, '../../node_modules/@capacitor/ios/Package.swift'))) {
    throw new Error('Install the locked Capacitor iOS package before syncing iOS')
  }

  const staging = mkdtempSync(join(app, '.sync-'))
  const next = join(staging, 'next')
  const previous = join(staging, 'previous')
  try {
    cpSync(web, next, { recursive: true, dereference: true })
    verifyWebBuild(next)
    applyNetworkPolicy(next)
    const products = join(import.meta.dirname, '../../products')
    const appIcon = join(app, 'Assets.xcassets/AppIcon.appiconset')
    cpSync(join(products, 'fioly.png'), join(appIcon, 'fioly.png'))
    for (const appearance of ['dark', 'tinted']) {
      cpSync(join(products, 'fioly', appearance + '.png'), join(appIcon, 'fioly-' + appearance + '.png'))
    }
    if (existsSync(target)) renameSync(target, previous)
    try {
      renameSync(next, target)
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, target)
      throw error
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  console.log('Synced Web assets for apps/mobile/ios/Vivian.xcodeproj')
}
