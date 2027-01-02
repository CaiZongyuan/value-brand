import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apkName, checksum, output } from './artifacts.mjs'
import { releaseContext, requireSigning } from './version.mjs'
import { product } from '../../products/config.ts'

const context = releaseContext()
const tools = join(process.env.ANDROID_HOME, 'build-tools/36.0.0')
const apkDir = join(import.meta.dirname, '../../apps/mobile/android/app/build/outputs/apk')
const dest = join(output, 'parts/client-android')
const name = apkName(context)
const apk = join(dest, name)

function apksigner(...args) {
  return execFileSync(join(process.env.JAVA_HOME, 'bin/java'), [
    '-jar', join(tools, 'lib/apksigner.jar'), ...args,
  ], { encoding: 'utf8' })
}

function findApk(...candidates) {
  for (const rel of candidates) {
    const file = join(apkDir, rel)
    if (existsSync(file)) return file
  }
  throw new Error(`APK not found in ${apkDir} (checked: ${candidates.join(', ')})`)
}

function sign() {
  requireSigning(['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD', 'ANDROID_CERT_SHA256'])
  const dir = mkdtempSync(join(tmpdir(), 'android-sign-'))
  try {
    const store = join(dir, 'release.jks')
    writeFileSync(store, Buffer.from(process.env.ANDROID_KEYSTORE_BASE64, 'base64'), { mode: 0o600 })
    const unsignedApk = findApk('direct/release/app-direct-release-unsigned.apk', 'release/app-release-unsigned.apk')
    apksigner('sign', '--ks', store, '--ks-key-alias', process.env.ANDROID_KEY_ALIAS,
      '--ks-pass', 'env:ANDROID_KEYSTORE_PASSWORD', '--key-pass', 'env:ANDROID_KEY_PASSWORD',
      '--v4-signing-enabled', 'false', '--out', apk, unsignedApk)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
if (context.test) copyFileSync(findApk('direct/debug/app-direct-debug.apk', 'debug/app-debug.apk'), apk)
else sign()
const certs = apksigner('verify', '--print-certs', apk)
if (!context.test) {
  const fingerprint = process.env.ANDROID_CERT_SHA256.replaceAll(':', '').toLowerCase()
  assert.match(fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(/^Signer #1 certificate SHA-256 digest: (\w+)$/m.exec(certs)?.[1], fingerprint, 'Unexpected signing certificate')
}
const badging = execFileSync(join(tools, 'aapt'), ['dump', 'badging', apk], { encoding: 'utf8' })
assert(badging.startsWith(`package: name='${product.androidId}' versionCode='${context.versionCode}' versionName='${context.version}'`), 'APK package or version mismatch')
assert(badging.includes(`application-label:'${product.name}'`), 'APK product name mismatch')
assert.equal(/^application-debuggable/m.test(badging), context.test, 'APK variant mismatch')
writeFileSync(apk + '.sha256', await checksum(dest, name))
