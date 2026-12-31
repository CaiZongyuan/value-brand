// Unsigned Debug link check only. On a Mac, prepare a separate OpenMinis checkout
// with deps/build_ish.sh --all and deps/prepare_alpine_rootfs.sh before running this.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [checkout, sdk] = process.argv.slice(2)
if (!checkout || !['iphoneos', 'iphonesimulator'].includes(sdk)) {
  throw new Error('Usage: node scripts/mobile-linux-ios.mjs <OpenMinis> <iphoneos|iphonesimulator>')
}
const root = resolve(checkout)
const ish = join(root, 'deps/ish')
const head = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
if (head(root) !== '91901db77349579890c2449d607a19e93caf5274') throw new Error('Unexpected OpenMinis revision')
if (process.platform !== 'darwin') throw new Error('iSH requires macOS and the Xcode ' + sdk + ' SDK')
if (head(ish) !== '8a61cd5d3a6e226d6a56cfd556123b8658225f69') throw new Error('Missing pinned OpenMinis/ish-arm64 submodule')
const simulator = sdk === 'iphonesimulator'
const libs = join(root, 'deps/libs', simulator ? 'iphonesimulator' : '')
const resources = join(root, 'deps/resources')
const archives = ['libish.a', 'libish_emu.a', 'libfakefs.a', 'libish_aot.a'].map(name => join(libs, name))
for (const file of archives) execFileSync('xcrun', ['lipo', file, '-verify_arch', 'arm64'])
const alpine = join(resources, 'alpine-rootfs.zip')
execFileSync('unzip', ['-tq', alpine])
const entries = execFileSync('unzip', ['-Z1', alpine], { encoding: 'utf8' }).split('\n')
if (!entries.includes('alpine-rootfs/meta.db') || !entries.includes('alpine-rootfs/data/bin/busybox')) {
  throw new Error('Incomplete iSH Alpine fakefs')
}
const vdso = join(resources, 'libvdso.so.elf')
if (statSync(vdso).size === 0) throw new Error('Missing guest VDSO')
const derived = resolve(import.meta.dirname, '../.artifacts/mobile-linux-ios', sdk)
const destination = simulator ? 'generic/platform=iOS Simulator' : 'generic/platform=iOS'
const flags = [
  '$(inherited)', '-L"' + libs + '"', '-lish', '-lish_emu', '-lfakefs', '-lsqlite3', '-lz',
  '-force_load', '"' + archives[3] + '"', '-Wl,-stack_size,0x1000000',
  '-Wl,-u,_mount_root,-u,_become_first_process,-u,_do_execve,-u,_fakefs,-export_dynamic',
]
execFileSync('xcodebuild', [
  '-project', 'Vivian.xcodeproj', '-scheme', 'Vivian', '-configuration', 'Debug', '-sdk', sdk,
  '-destination', destination, '-derivedDataPath', derived, 'ARCHS=arm64', 'CODE_SIGNING_ALLOWED=NO',
  'OTHER_LDFLAGS=' + flags.join(' '), 'OTHER_SWIFT_FLAGS=$(inherited) -D FIOLY_ISH', 'build',
], { cwd: resolve(import.meta.dirname, '../apps/mobile/ios'), stdio: 'inherit' })
const output = join(derived, 'Build/Products/Debug-' + sdk, 'Vivian.app/MobileLinux')
mkdirSync(output, { recursive: true })
copyFileSync(alpine, join(output, 'alpine-rootfs.zip'))
copyFileSync(vdso, join(output, 'libvdso.so.elf'))
copyFileSync(join(ish, 'LICENSE.IOS'), join(output, 'LICENSE.IOS'))
copyFileSync(join(root, 'THIRD_PARTY_LICENSES.md'), join(output, 'THIRD_PARTY_LICENSES.md'))
console.log('Unsigned iSH link check only. Execution disabled:', output)
