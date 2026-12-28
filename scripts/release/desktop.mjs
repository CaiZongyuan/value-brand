import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { Arch, Platform, build } from 'electron-builder'
import manifest from '../../package.json' with { type: 'json' }
import { desktopTargets, output, yaml } from './artifacts.mjs'
import { releaseContext, repository, requireSigning } from './version.mjs'

const apps = join(import.meta.dirname, '../../apps')
const required = ['main.cjs', 'preload.cjs', 'device.cjs', 'device-preload.cjs', 'device-files.cjs', 'update.cjs', 'out/device-worker.cjs']
const updaterVersion = manifest.devDependencies['electron-updater']

function stage(dir, desktop, version) {
  mkdirSync(dir, { recursive: true })
  const helpers = readdirSync(desktop).filter(name => /^device.+\.cjs$/.test(name) && !required.includes(name))
  for (const file of [...required, ...helpers]) cpSync(join(desktop, file), join(dir, file))
  cpSync(join(apps, 'web/dist'), join(dir, 'web'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'vivian', version, main: 'main.cjs', description: 'Vivian desktop client', author: 'Value Brand',
    dependencies: { 'electron-updater': updaterVersion },
  }))
}

function verifyApp(resources, dir, context) {
  const builder = createRequire(import.meta.resolve('electron-builder'))
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')
  asar.extractAll(join(resources, 'app.asar'), dir)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.version, context.version)
  assert.deepEqual(pkg.dependencies, { 'electron-updater': updaterVersion })
  for (const file of [...required, 'web/index.html']) assert(existsSync(join(dir, file)), file)
  // A missing dependency must not silently fall back to the workspace node_modules.
  execFileSync(process.execPath, ['--no-global-search-paths', '-e', `
    const assert = require('node:assert/strict')
    assert.equal(require('./node_modules/electron-updater/package.json').version, process.argv[1])
    assert(require('./node_modules/electron-updater').AppUpdater)
    for (const file of Object.keys(require.cache)) assert(file.startsWith(process.cwd() + require('node:path').sep), file)
  `, updaterVersion], { cwd: dir, stdio: 'inherit' })
  const config = yaml.load(readFileSync(join(resources, 'app-update.yml'), 'utf8'))
  assert.equal(config.provider, 'github')
  assert.equal(config.owner + '/' + config.repo, repository)
  assert.equal(config.channel, context.channel)
  if (!context.test && process.platform === 'win32') assert(config.publisherName?.length, 'Missing Windows publisher')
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
  } else {
    assert.equal(header.readUInt16LE(18), 62, 'Expected x64 ELF')
  }
}

async function buildDesktop(arch) {
  const context = releaseContext()
  const key = process.platform + '-' + arch
  const target = desktopTargets(context)[key]
  if (!target) throw new Error('Unsupported release target ' + key)
  const windows = process.platform === 'win32'
  const mac = process.platform === 'darwin'
  if (context.test) {
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    delete process.env.CSC_LINK
    delete process.env.WIN_CSC_LINK
  } else if (windows) {
    requireSigning(['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD'])
  } else if (mac) {
    requireSigning(['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'])
  }

  const work = join(output, key)
  const projectDir = join(work, 'stage')
  const dist = join(work, 'dist')
  rmSync(work, { recursive: true, force: true })
  stage(projectDir, join(apps, 'desktop'), context.version)
  const product = context.test ? 'Vivian TEST' : 'Vivian'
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
      appId: context.test ? 'com.valuebrand.desktop.test' : 'com.valuebrand.desktop',
      productName: product,
      electronVersion: manifest.devDependencies.electron,
      artifactName: target.base + '.${ext}',
      directories: { output: dist },
      npmRebuild: false,
      allowMissingDependencies: false,
      publish: { provider: 'github', owner, repo, channel: context.channel },
      forceCodeSigning: !context.test && (windows || mac),
      mac: context.test ? { identity: '-', hardenedRuntime: false, notarize: false } : { type: 'distribution', notarize: true },
      linux: { category: 'Utility', executableName: 'vivian' },
      afterPack: async ({ appOutDir, packager }) => {
        unpacked = appOutDir
        resources = packager.getResourcesDir(appOutDir)
      },
    },
  })
  verifyApp(resources, join(work, 'check'), context)
  const binary = mac ? product + '.app' : windows ? product + '.exe' : 'vivian'
  await verifyBinary(join(unpacked, binary), arch, context.test)
  const part = join(output, 'parts', 'client-' + key)
  rmSync(part, { recursive: true, force: true })
  mkdirSync(part, { recursive: true })
  for (const name of [...target.assets, target.metadata]) cpSync(join(dist, name), join(part, name))
}

await buildDesktop(process.argv[2] || process.arch)
