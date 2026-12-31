import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'
import { product } from '../../products/config.ts'
import { verifyIosTarget } from './ios.mjs'

const [platform, ...options] = process.argv.slice(2)
if (platform !== 'android' && platform !== 'ios') throw new Error('Expected android or ios')
if (platform === 'ios') verifyIosTarget()

const mobile = import.meta.dirname
const output = resolve(mobile, '../../.artifacts/native', platform)
const web = resolve(output, 'web')
process.env.VITE_NATIVE_CHAT = '1'
await build({ root: resolve(mobile, '../web'), build: { outDir: web, emptyOutDir: true } })
const notices = process.env.VALUE_BRAND_SPEECH_NOTICES
if (process.env.VALUE_BRAND_SPEECH_RUNTIME && notices) {
  for (const name of [
    'Speech-Runtime-LICENSE.txt', 'TinyASR-LICENSE.txt', 'LICENSE-EXCEPTION.md',
    'TinyASR-README.md', 'tinyasr-source.tar.gz', 'Silero-VAD-LICENSE.txt',
  ]) {
    copyFileSync(resolve(notices, name), resolve(web, 'speech-runtime', name))
  }
}

const args = platform === 'android'
  ? [resolve(mobile, 'build.mjs'), 'debug', '-PnativePreview=true', ...options]
  : [resolve(mobile, 'ios.mjs')]
execFileSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, VALUE_BRAND_WEB_DIST: web } })

if (platform === 'android') {
  const apk = resolve(output, product.name + '-Native-Preview.apk')
  copyFileSync(resolve(mobile, 'android/app/build/outputs/apk/debug/app-debug.apk'), apk)
  console.log(apk)
}
