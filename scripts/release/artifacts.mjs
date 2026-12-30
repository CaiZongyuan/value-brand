import assert from 'node:assert/strict'
import { createHash, sign } from 'node:crypto'
import { copyFileSync, createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { releaseContext, releaseMatrix } from './version.mjs'
import { desktopSigningKey } from './desktop-key.mjs'

// Use the YAML parser shipped with this exact version of electron-updater.
const require = createRequire(import.meta.url)
export const yaml = createRequire(require.resolve('electron-updater'))('js-yaml')
export const output = join(import.meta.dirname, 'out')

export function desktopTargets({ prefix, tag, channel }) {
  function spec(platform, extensions, suffix) {
    const base = prefix + '-' + platform + '-' + tag
    const files = extensions.map(ext => base + '.' + ext)
    // AppImage embeds its block map. Windows and macOS publish separate files.
    const assets = files.flatMap(file => file.endsWith('.AppImage') ? [file] : [file, file + '.blockmap'])
    return { base, files, assets, metadata: channel + suffix + '.yml' }
  }
  return {
    'win32-x64': spec('Windows-x64', ['exe'], ''),
    'darwin-x64': spec('macOS-x64', ['zip', 'dmg'], '-mac'),
    'darwin-arm64': spec('macOS-arm64', ['zip', 'dmg'], '-mac'),
    'linux-x64': spec('Linux-x64', ['AppImage'], '-linux'),
  }
}

export const apkName = ({ prefix, tag }) => prefix + '-Android-' + tag + '.apk'

async function digest(path, algorithm, encoding) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest(encoding)
}

export async function checksum(dir, name) {
  return await digest(join(dir, name), 'sha256', 'hex') + '  ' + name + '\n'
}

function checkFiles(dir, expected) {
  assert.deepEqual(readdirSync(dir).sort(), [...expected].sort(), 'Unexpected or missing files in ' + dir)
  for (const name of expected) {
    const stat = lstatSync(join(dir, name))
    assert(stat.isFile() && stat.size > 0, 'Missing or empty ' + name)
  }
}

async function verifyDesktop(dir, target, version) {
  const { files, metadata } = target
  checkFiles(dir, [metadata, ...target.assets])
  const info = yaml.load(readFileSync(join(dir, metadata), 'utf8'))
  assert.equal(info.version, version, metadata)
  assert.equal(info.packages, undefined, metadata)
  assert.deepEqual(info.files.map(file => file.url).sort(), [...files].sort(), metadata)
  assert.equal(info.path, files[0], metadata)
  assert.equal(info.sha512, info.files.find(file => file.url === info.path).sha512, metadata)
  for (const file of info.files) {
    const path = join(dir, file.url)
    assert.equal(file.size, lstatSync(path).size, file.url)
    assert.equal(file.sha512, await digest(path, 'sha512', 'base64'), file.url)
  }
  return info
}

export async function assemble(workspace, context, selection = process.env.CLIENT_PLATFORMS, env = process.env) {
  const parts = join(workspace, 'parts')
  const dest = join(workspace, 'verified')
  rmSync(dest, { recursive: true, force: true })
  const targets = desktopTargets(context)
  const selected = releaseMatrix(selection).map(row => row.target)
  const folders = selected.map(target => 'client-' + target)
  assert.deepEqual(readdirSync(parts).sort(), folders.sort(), 'Incomplete build matrix')
  const signingKey = !context.test && selected.some(name => ['win32-x64', 'linux-x64'].includes(name))
    ? desktopSigningKey(env) : undefined
  const manifests = new Map()
  const assets = new Map()
  for (const [key, target] of Object.entries(targets)) {
    if (!selected.includes(key)) continue
    const dir = join(parts, 'client-' + key)
    const info = await verifyDesktop(dir, target, context.version)
    for (const file of target.assets) assets.set(file, join(dir, file))
    // Both Mac updaters read the same channel file and select the ZIP by architecture.
    const previous = manifests.get(target.metadata)
    if (previous) previous.files.push(...info.files)
    else manifests.set(target.metadata, info)
  }
  if (selected.includes('android')) {
    const android = join(parts, 'client-android')
    const apk = apkName(context)
    const sidecar = apk + '.sha256'
    checkFiles(android, [apk, sidecar])
    assert.equal(readFileSync(join(android, sidecar), 'utf8'), await checksum(android, apk), sidecar)
    for (const file of [apk, sidecar]) assets.set(file, join(android, file))
  }

  mkdirSync(dest)
  for (const [name, path] of assets) copyFileSync(path, join(dest, name))
  for (const [name, info] of manifests) {
    const data = Buffer.from(yaml.dump(info, { lineWidth: -1 }))
    writeFileSync(join(dest, name), data)
    if (signingKey && name !== targets['darwin-x64'].metadata) {
      writeFileSync(join(dest, name + '.sig'), sign(null, data, signingKey).toString('base64') + '\n')
    }
  }
  const sums = []
  for (const name of readdirSync(dest).sort()) sums.push(await checksum(dest, name))
  writeFileSync(join(dest, 'SHA256SUMS'), sums.join(''))
}

if (import.meta.main) await assemble(output, releaseContext())
