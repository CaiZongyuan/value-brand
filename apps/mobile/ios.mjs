import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const web = resolve(process.env.VALUE_BRAND_WEB_DIST || join(import.meta.dirname, '../web/dist'))
const app = join(import.meta.dirname, 'ios/App')
const target = join(app, 'public')
if (!existsSync(join(web, 'index.html'))) throw new Error('Run pnpm build before syncing iOS')
if (!existsSync(join(import.meta.dirname, '../../node_modules/@capacitor/ios/Package.swift'))) {
  throw new Error('Install the locked Capacitor iOS package before syncing iOS')
}

// Apply the native network policy before Vite loads any modules, including for manually entered origins.
const policy = [
  "default-src 'self'", existsSync(join(web, 'speech-runtime/browser.mjs'))
    ? "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:" : "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:", "connect-src 'self' blob: https: wss:",
  "object-src 'none'", "frame-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ')
const html = readFileSync(join(web, 'index.html'), 'utf8')
if (!html.includes('<head>')) throw new Error('Missing Web app head')
const meta = '<meta http-equiv="Content-Security-Policy" content="' + policy + '">'
const staging = mkdtempSync(join(app, '.sync-'))
const next = join(staging, 'next')
const previous = join(staging, 'previous')
try {
  const products = join(import.meta.dirname, '../../products')
  const appIcon = join(app, 'Assets.xcassets/AppIcon.appiconset')
  cpSync(join(products, 'fioly.png'), join(appIcon, 'fioly.png'))
  for (const appearance of ['dark', 'tinted']) {
    cpSync(join(products, 'fioly', appearance + '.png'), join(appIcon, 'fioly-' + appearance + '.png'))
  }
  cpSync(web, next, { recursive: true, dereference: true })
  writeFileSync(join(next, 'index.html'), html.replace('<head>', '<head>\n    ' + meta))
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
