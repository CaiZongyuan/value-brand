import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { Arch, Platform, build } from 'electron-builder'
import checksums from 'electron/checksums.json' with { type: 'json' }
import manifest from '../../package.json' with { type: 'json' }
import { iconPath, iconSetPath, product, verifyWebBuild } from '../../products/config.ts'
import { desktopIcons } from '../../apps/desktop/icons.cjs'
import { desktopTargets, output, yaml } from './artifacts.mjs'
import { verifyPngBuffer, verifyWindowsExecutableIcon, verifyWindowsIcoBuffer } from './icon-check.mjs'
import { releaseContext, repository, requireSigning } from './version.mjs'
import { desktopPublicKey } from './desktop-key.mjs'

const apps = join(import.meta.dirname, '../../apps')
const required = [
  'main.cjs', 'preload.cjs', 'icons.cjs',
  'app-store.cjs', 'cscap-approval.cjs', 'neutts-local.cjs', 'native-builder.cjs',
  'device.cjs', 'device-preload.cjs', 'device-files.cjs',
  'update.cjs', 'release-feed.cjs', 'out/device-worker.cjs',
]
const icons = iconSetPath ? desktopIcons(join(iconSetPath, 'desktop')) : undefined
const updaterVersion = manifest.devDependencies['electron-updater']
const context = releaseContext()
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
const authenticode = !context.test && windows && !!(process.env.WIN_CSC_LINK || process.env.WIN_CSC_KEY_PASSWORD)
const installed = context.test ? {
  ...product, name: product.name + ' TEST', desktopId: product.desktopId + '.test', repository: '',
  desktopDataName: (product.desktopDataName ?? product.name) + ' TEST',
} : mac ? product : { ...product, updatePublicKey: desktopPublicKey(), authenticode }
const executableName = context.prefix.toLowerCase()

function stage(dir, desktop) {
  verifyWebBuild(join(apps, 'web/dist'))
  mkdirSync(dir, { recursive: true })
  const helpers = readdirSync(desktop).filter(name => /^device.+\.cjs$/.test(name) && !required.includes(name))
  for (const file of [...required, ...helpers]) cpSync(join(desktop, file), join(dir, file))
  cpSync(join(apps, 'web/dist'), join(dir, 'web'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: executableName, version: context.version, main: 'main.cjs', product: installed,
    description: installed.name + ' desktop client', author: product.name,
    dependencies: { 'electron-updater': updaterVersion },
  }))
}

function verifyApp(resources, dir) {
  const builder = createRequire(import.meta.resolve('electron-builder'))
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')
  asar.extractAll(join(resources, 'app.asar'), dir)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.version, context.version)
  assert.deepEqual(pkg.product, installed)
  verifyWebBuild(join(dir, 'web'))
  assert.deepEqual(pkg.dependencies, { 'electron-updater': updaterVersion })
  for (const file of [...required, 'web/index.html']) assert(existsSync(join(dir, file)), file)
  for (const file of Object.values(icons ?? {})) {
    assert.deepEqual(readFileSync(join(resources, 'icons', basename(file))), readFileSync(file))
  }
  // A missing dependency must not silently fall back to the workspace node_modules.
  execFileSync(process.execPath, ['--no-global-search-paths', '-e', `
    const assert = require('node:assert/strict')
    assert.equal(require('./node_modules/electron-updater/package.json').version, process.argv[1])
    assert(require('./node_modules/electron-updater').AppUpdater)
    assert(require('./release-feed.cjs').ReleaseFeed)
    assert(require('./app-store.cjs').installAppHostBridge)
    assert(require('./cscap-approval.cjs').installCscapBridge)
    assert(require('./neutts-local.cjs').installSpeechBridge)
    assert(require('./device.cjs').installDeviceBridge)
    assert(require('./update.cjs').installUpdates)
    assert(require('./icons.cjs').desktopIcons)
    for (const file of Object.keys(require.cache)) assert(file.startsWith(process.cwd() + require('node:path').sep), file)
  `, updaterVersion], { cwd: dir, stdio: 'inherit' })
  const config = yaml.load(readFileSync(join(resources, 'app-update.yml'), 'utf8'))
  assert.equal(config.provider, 'github')
  assert.equal(config.owner + '/' + config.repo, repository)
  assert.equal(config.channel, context.channel)
  if (authenticode) assert(config.publisherName?.length, 'Missing Windows publisher')
}

async function verifyBinary(binary, arch, test) {
  if (process.platform === 'darwin') {
    const executable = join(binary, 'Contents/MacOS', basename(binary, '.app'))
    const expected = arch === 'x64' ? 'x86_64' : arch
    assert.equal(execFileSync('lipo', ['-archs', executable], { encoding: 'utf8' }).trim(), expected)
    execFileSync('codesign', ['--verify', '--deep', '--strict', binary])
    if (!test) execFileSync('xcrun', ['stapler', 'validate', binary])
    return
  }
  const file = await open(binary)
  const header = Buffer.alloc(4096)
  try {
    await file.read(header)
  } finally {
    await file.close()
  }
  if (process.platform === 'win32') {
    assert.equal(header.readUInt16LE(header.readUInt32LE(0x3c) + 4), 0x8664, 'Expected x64 PE')
    if (icons?.light) verifyWindowsExecutableIcon(binary, icons.light)
  } else {
    assert.equal(header.readUInt16LE(18), 62, 'Expected x64 ELF')
  }
}

function verifyDesktopIcons() {
  for (const file of Object.values(icons ?? {})) {
    const data = readFileSync(file)
    if (file.endsWith('.ico')) verifyWindowsIcoBuffer(data, file)
    else if (file.endsWith('.png')) verifyPngBuffer(data, file)
  }
}

async function buildDesktop(arch) {
  const key = process.platform + '-' + arch
  const target = desktopTargets(context)[key]
  if (!target) throw new Error('Unsupported release target ' + key)
  if (context.test || (windows && !authenticode)) {
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    delete process.env.CSC_LINK
    delete process.env.WIN_CSC_LINK
  } else if (windows) {
    requireSigning(['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD'])
  } else if (mac) {
    requireSigning(['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'])
  }

  verifyDesktopIcons()
  const work = join(output, key)
  const projectDir = join(work, 'stage')
  const dist = join(work, 'dist')
  rmSync(work, { recursive: true, force: true })
  stage(projectDir, join(apps, 'desktop'))
  const [owner, repo] = repository.split('/')
  const platform = Platform.current()
  const formats = windows ? ['nsis'] : mac ? ['dmg', 'zip'] : ['AppImage']
  let unpacked
  let resources
  await build({
    projectDir,
    targets: platform.createTarget(formats, Arch[arch]),
    publish: 'never',
    config: {
      appId: installed.desktopId,
      productName: installed.name,
      icon: icons?.light || iconPath || undefined,
      extraResources: Object.values(icons ?? {}).map(from => ({ from, to: 'icons/' + basename(from) })),
      electronVersion: manifest.devDependencies.electron,
      electronDownload: { checksums },
      artifactName: target.base + '.${ext}',
      directories: { output: dist },
      npmRebuild: false,
      allowMissingDependencies: false,
      publish: { provider: 'github', owner, repo, channel: context.channel },
      forceCodeSigning: authenticode || (!context.test && mac),
      win: {
        icon: icons?.light || iconPath || undefined,
        // Embed product icons and executable metadata even when Authenticode signing is disabled.
        signAndEditExecutable: true,
      },
      nsis: {
        installerIcon: icons?.light || undefined,
        uninstallerIcon: icons?.light || undefined,
        installerHeaderIcon: icons?.light || undefined,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: installed.name,
      },
      mac: context.test ? { identity: '-', hardenedRuntime: false, notarize: false } : { type: 'distribution', notarize: true },
      linux: { category: 'Utility', executableName },
      afterPack: async ({ appOutDir, packager }) => {
        unpacked = appOutDir
        resources = packager.getResourcesDir(appOutDir)
      },
    },
  })
  verifyApp(resources, join(work, 'check'))
  const binary = mac ? installed.name + '.app' : windows ? installed.name + '.exe' : executableName
  await verifyBinary(join(unpacked, binary), arch, context.test)
  if (windows && icons?.light) {
    verifyWindowsExecutableIcon(join(dist, target.base + '.exe'), icons.light)
  }
  const part = join(output, 'parts', 'client-' + key)
  rmSync(part, { recursive: true, force: true })
  mkdirSync(part, { recursive: true })
  for (const name of [...target.assets, target.metadata]) cpSync(join(dist, name), join(part, name))
}

await buildDesktop(process.argv[2] || process.arch)
