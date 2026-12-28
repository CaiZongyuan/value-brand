import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import electron from 'electron'

const web = path.resolve(process.env.VALUE_BRAND_WEB_DIST || path.join(import.meta.dirname, '../web/dist'))
if (!existsSync(path.join(web, 'index.html'))) throw new Error('Run pnpm build before packaging Electron')
if (process.platform === 'darwin') throw new Error('This portable package targets Windows and Linux')

const out = path.join(import.meta.dirname, 'out', 'Vivian')
const app = path.join(out, 'resources', 'app')
const target = path.join(out, process.platform === 'win32' ? 'Vivian.exe' : 'Vivian')
rmSync(out, { recursive: true, force: true })
cpSync(path.dirname(electron), out, { recursive: true })
renameSync(path.join(out, path.basename(electron)), target)
rmSync(path.join(out, 'resources', 'default_app.asar'), { force: true })
mkdirSync(app, { recursive: true })
writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'Vivian', version: '0.1.0', main: 'main.cjs' }))
for (const file of ['main.cjs', 'preload.cjs']) cpSync(path.join(import.meta.dirname, file), path.join(app, file))
cpSync(web, path.join(app, 'web'), { recursive: true })
console.log(target)
