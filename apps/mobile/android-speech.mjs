import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stageMandarin } from '../../scripts/neutts-model.mjs'

const defaultNdkVersion = '28.2.13676358'

function compareNdkVersions(a, b) {
  const pa = a.split('.').map(part => Number.parseInt(part, 10))
  const pb = b.split('.').map(part => Number.parseInt(part, 10))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i] : 0
    const nb = Number.isFinite(pb[i]) ? pb[i] : 0
    if (na !== nb) return nb - na
  }
  return b.localeCompare(a)
}

export function resolveAndroidNdk(env = process.env) {
  if (env.ANDROID_NDK) return env.ANDROID_NDK
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT
  if (!sdk) throw new Error('Set ANDROID_NDK or ANDROID_HOME to locate an installed Android NDK')
  const preferred = join(sdk, 'ndk', defaultNdkVersion)
  if (existsSync(preferred)) return preferred
  const root = join(sdk, 'ndk')
  if (existsSync(root)) {
    const installed = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d/.test(entry.name))
      .map(entry => entry.name)
      .sort(compareNdkVersions)
    if (installed.length) return join(root, installed[0])
  }
  throw new Error('Android NDK not found under ' + root + '. Set ANDROID_NDK or install an NDK via sdkmanager.')
}

// Keep the model archive and native libraries outside the WebView's public asset tree.
export function stageSpeech(input, project) {
  const root = resolve(input)
  const archive = join(root, 'mini1.zip')
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
  if (digest !== 'f0abeee1ffeb9324516c18dec6b0e7cb81e689bb67e55e704c14335c127999b0') {
    throw new Error('Unexpected NeuTTS Mini 1 model and preset bundle')
  }
  const engine = join(root, 'engine')
  const output = join(project, 'app/build/deviceSpeech')
  const assets = join(output, 'assets/speech')
  const libs = join(output, 'libs/arm64-v8a')
  rmSync(output, { recursive: true, force: true })
  mkdirSync(assets, { recursive: true })
  mkdirSync(libs, { recursive: true })
  const jar = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/jar') : 'jar'
  execFileSync(jar, ['xf', archive], { cwd: assets, stdio: 'inherit' })
  stageMandarin(join(root, 'plain750'), assets)
  cpSync(join(engine, 'neutts-data'), join(assets, 'neutts-data'), { recursive: true })
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses']) {
    cpSync(join(engine, file), join(output, 'assets/neutts-licenses', file), { recursive: true })
  }
  copyFileSync(join(engine, 'libs/arm64-v8a/libneutts.so'), join(libs, 'libneutts.so'))
  const host = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[process.platform]
  const ndk = resolveAndroidNdk()
  const compiler = join(ndk, 'toolchains/llvm/prebuilt', host + '-x86_64', 'bin/clang++')
  execFileSync(compiler, [
    '--target=aarch64-linux-android26', '-std=c++17', '-O2', '-shared', '-fPIC', '-static-libstdc++',
    '-fvisibility=hidden', '-Wl,-z,max-page-size=16384', '-Wl,--no-undefined', '-Wl,-soname,libvivian_speech.so',
    '-I', join(engine, 'include'), join(project, 'app/src/main/cpp/speech.cpp'), '-L', libs,
    '-lneutts', '-o', join(libs, 'libvivian_speech.so'),
  ], { stdio: 'inherit' })
}
