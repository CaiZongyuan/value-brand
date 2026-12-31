// Debug only. VALUE_BRAND_ANDROID_LINUX points at the read-only OpenMinis checkout.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const revision = '91901db77349579890c2449d607a19e93caf5274'
const proot = '67c0c4bc861fe1286b4d7f300bae7dc5f5da690d'
const alpine = 'https://dl-cdn.alpinelinux.org/alpine/v3.21/'
const cache = resolve(import.meta.dirname, '../.artifacts/linux')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function checked(bytes, expected, name) {
  if (digest(bytes) !== expected) throw new Error('Unexpected SHA-256 for ' + name)
  return bytes
}

async function archive(name, url, expected) {
  const path = join(cache, name)
  if (existsSync(path)) checked(readFileSync(path), expected, name)
  else {
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) })
    if (!response.ok) throw new Error(url + ' returned ' + response.status)
    writeFileSync(path, checked(Buffer.from(await response.arrayBuffer()), expected, name))
  }
  return path
}

function buildProot(src, talloc, output) {
  const host = { win32: 'windows', linux: 'linux', darwin: 'darwin' }[process.platform]
  const ndk = process.env.ANDROID_NDK || process.env.ANDROID_NDK_HOME
  if (!ndk || !host) throw new Error('Set ANDROID_NDK to the installed Android NDK')
  const clang = join(ndk, 'toolchains/llvm/prebuilt', host + '-x86_64', 'bin/clang')
  const makefile = readFileSync(join(src, 'GNUmakefile'), 'utf8')
  const objects = makefile.split('define define_from_arch.h')[0].match(/[a-z0-9_/-]+\.o\b/g)
  const sources = objects.map(object => object.slice(0, -2) + '.c')
  // The upstream build embeds a fallback loader. Android uses only the two pinned, APK-extracted loaders.
  writeFileSync(join(src, 'build.h'), '#define HAVE_PROCESS_VM\n#define HAVE_SECCOMP_FILTER\n')
  const events = join(src, 'tracee/event.c')
  const original = readFileSync(events, 'utf8')
  if (!original.includes('PTRACE_O_TRACEEXIT);')) throw new Error('Unknown PRoot ptrace options')
  writeFileSync(events, original.replace('PTRACE_O_TRACEEXIT);', 'PTRACE_O_TRACEEXIT | PTRACE_O_EXITKILL);'))
  execFileSync(clang, [
    '--target=aarch64-linux-android26', '-O2', '-fPIE', '-pie', '-D_FILE_OFFSET_BITS=64', '-D_GNU_SOURCE',
    '-DARG_MAX=131072', '-DPROOT_UNBUNDLE_LOADER="/disabled"', '-I.', '-I', talloc,
    '-Wl,-z,noexecstack,-z,max-page-size=16384,--no-undefined', '-s', ...sources,
    join(talloc, 'talloc.c'), join(import.meta.dirname, 'mobile-linux-limits.c'), '-o', output,
  ], { cwd: src, stdio: 'inherit' })
}

export async function stageLinux(input, project) {
  const reference = resolve(input)
  const git = (...args) => execFileSync('git', args, { cwd: reference })
  if (git('rev-parse', 'HEAD').toString().trim() !== revision) throw new Error('Expected OpenMinis ' + revision)
  mkdirSync(cache, { recursive: true })
  const source = await archive('proot.tgz', 'https://codeload.github.com/OpenMinis/proot/tar.gz/' + proot,
    'a9ee393a0634c043cd68b07017a0c9ccab2e9a103b1ba945b2107c8d9332953d')
  const root = await archive('alpine.tgz', alpine + 'releases/aarch64/alpine-minirootfs-3.21.3-aarch64.tar.gz',
    'ead8a4b37867bd19e7417dd078748e2312c0aea364403d96758d63ea8ff261ea')
  const python = await archive('python3.apk', alpine + 'main/aarch64/python3-3.12.16-r0.apk',
    '778f9105e454ebc60c3078a3ae59acfdd263615a6948090cb75b06ea088a7add')
  const build = join(project, 'app/build')
  mkdirSync(build, { recursive: true })
  const temp = mkdtempSync(join(build, 'linux-'))
  const output = join(temp, 'stage')
  const libs = join(output, 'libs/arm64-v8a')
  const assets = join(output, 'assets/mobile-linux')
  try {
    mkdirSync(libs, { recursive: true })
    const loaders = {
      'libproot-loader.so': '44ef39c1e1a18c09f6e4c4b5d6f8bba82d30596598bd155ec162d05c5122ff04',
      'libproot-loader32.so': '25f6bd90bc5a3d3088026289a0d3eaf3e502bd2b00e5cb74fadd9791132efa34',
    }
    for (const [name, hash] of Object.entries(loaders)) {
      const bytes = git('show', revision + ':src/android/app/src/main/jniLibs/arm64-v8a/' + name)
      writeFileSync(join(libs, name), checked(bytes, hash, name))
    }
    const talloc = join(temp, 'talloc')
    mkdirSync(talloc)
    for (const file of ['replace.h', 'talloc.c', 'talloc.h']) {
      writeFileSync(join(talloc, file), git('show', revision + ':deps/talloc/' + file))
    }
    execFileSync('tar', ['-xzf', source, '-C', temp, 'proot-' + proot + '/src'])
    buildProot(join(temp, 'proot-' + proot, 'src'), talloc, join(libs, 'libproot.so'))

    // Package only regular files needed by the fixed offline commands. No archive is unpacked on the phone.
    const files = []
    function include(archive, member, path = member) {
      const bytes = execFileSync('tar', ['-xzOf', archive, member], { maxBuffer: 16 * 1024 * 1024 })
      if (!bytes.length) throw new Error('Missing guest file ' + member)
      const target = join(assets, 'root', path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      files.push({ path, bytes: bytes.length, sha256: digest(bytes) })
    }
    include(root, './bin/busybox', 'bin/busybox')
    include(root, './etc/alpine-release', 'etc/alpine-release')
    include(root, './lib/ld-musl-aarch64.so.1', 'lib/ld-musl-aarch64.so.1')
    include(python, 'usr/bin/python3.12')
    include(python, 'usr/lib/libpython3.12.so.1.0')
    for (const module of ['os', 'codecs', 'encodings/__init__', 'encodings/aliases', 'encodings/ascii', 'encodings/utf_8']) {
      include(python, 'usr/lib/python3.12/' + module + '.py')
    }
    writeFileSync(join(assets, 'manifest.json'), JSON.stringify({ revision, files }))
    writeFileSync(join(assets, 'THIRD_PARTY_LICENSES.md'), git('show', revision + ':THIRD_PARTY_LICENSES.md'))
    const target = join(build, 'mobileLinux')
    rmSync(target, { recursive: true, force: true })
    renameSync(output, target)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
