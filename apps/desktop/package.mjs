import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import electron from 'electron'
import manifest from '../../package.json' with { type: 'json' }
import { product, verifyWebBuild } from '../../products/config.ts'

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
for (const file of ['main.cjs', 'preload.cjs', 'device.cjs', 'device-preload.cjs', 'device-files.cjs', 'update.cjs']) {
  cpSync(path.join(import.meta.dirname, file), path.join(app, file))
}
cpSync(path.join(import.meta.dirname, 'out/device-worker.cjs'), path.join(app, 'device-worker.cjs'))
cpSync(web, path.join(app, 'web'), { recursive: true })
console.log(target)
