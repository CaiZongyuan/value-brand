import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import electron from 'electron'
import manifest from '../../package.json' with { type: 'json' }
import { iconSetPath, product, verifyWebBuild } from '../../products/config.ts'
import { desktopIcons } from './icons.cjs'

const web = path.resolve(process.env.VALUE_BRAND_WEB_DIST || path.join(import.meta.dirname, '../web/dist'))
if (!existsSync(path.join(web, 'index.html'))) throw new Error('Run pnpm build before packaging Electron')
verifyWebBuild(web)
if (process.platform === 'darwin') throw new Error('This portable package targets Windows and Linux')
await import('./build-runtime.mjs')

const out = path.join(import.meta.dirname, 'out', product.assetPrefix)
const app = path.join(out, 'resources', 'app')
const target = path.join(out, product.name + (process.platform === 'win32' ? '.exe' : ''))
rmSync(out, { recursive: true, force: true })
cpSync(path.dirname(electron), out, { recursive: true })
renameSync(path.join(out, path.basename(electron)), target)
rmSync(path.join(out, 'resources', 'default_app.asar'), { force: true })
mkdirSync(app, { recursive: true })
writeFileSync(path.join(app, 'package.json'), JSON.stringify({
  name: product.assetPrefix.toLowerCase(), version: manifest.version, main: 'main.cjs', product,
}))
for (const file of [
  'main.cjs', 'preload.cjs', 'icons.cjs', 'app-store.cjs', 'cscap-approval.cjs', 'neutts-local.cjs',
  'native-builder.cjs', 'device.cjs', 'device-preload.cjs', 'device-files.cjs', 'device-fetch.cjs',
  'device-mcp.cjs', 'update.cjs', 'release-feed.cjs',
]) {
  cpSync(path.join(import.meta.dirname, file), path.join(app, file))
}
cpSync(path.join(import.meta.dirname, 'out/device-worker.cjs'), path.join(app, 'device-worker.cjs'))
cpSync(web, path.join(app, 'web'), { recursive: true })
if (iconSetPath) {
  const icons = desktopIcons(path.join(iconSetPath, 'desktop'))
  for (const file of Object.values(icons)) cpSync(file, path.join(out, 'resources', 'icons', path.basename(file)))
  if (process.platform === 'win32') setPortableIcon(icons.light)
}
console.log(target)

function setPortableIcon(icon) {
  const builder = createRequire(import.meta.resolve('electron-builder'))
  const { Data, NtExecutable, NtExecutableResource, Resource } = createRequire(builder.resolve('app-builder-lib'))('resedit')
  const exe = NtExecutable.from(readFileSync(target), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const images = Data.IconFile.from(readFileSync(icon)).icons.map(item => item.data)
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, images)
  }
  resources.outputResource(exe)
  writeFileSync(target, Buffer.from(exe.generate()))
}
