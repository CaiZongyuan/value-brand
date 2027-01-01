import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MacUpdater } from 'electron-updater'
import { findFile, parseUpdateInfo, resolveFiles } from 'electron-updater/out/providers/Provider.js'
import { apkName, assemble, checksum, desktopTargets, yaml } from './artifacts.mjs'
import { verifyPngBuffer, verifyWindowsIcoBuffer } from './icon-check.mjs'
import { releaseContext, releaseMatrix, releaseVersion, requireSigning } from './version.mjs'
import { selectProduct, validateProduct, verifyWebBuild, webIdentity } from '../../products/config.ts'

const vivian = selectProduct('vivian')
const { repository } = vivian
const fullMatrix = 'windows,linux,android,macos'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const signing = {
  DESKTOP_UPDATE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  DESKTOP_UPDATE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
}
const vivianContext = (env, version) => releaseContext(env, version, vivian)

const push = version => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v' + version, GITHUB_REPOSITORY: repository })

test('Fioly keeps its installed identity and blank derivatives must choose their own source', () => {
  assert.equal(vivian.name, 'Fioly')
  assert.equal(vivian.desktopDataName, 'Vivian')
  assert.equal(vivian.assetPrefix, 'Vivian')
  assert.equal(vivian.assistantName, 'Fio')
  assert.equal(vivian.icon, 'fioly.png')
  assert.equal(vivian.iconSet, 'fioly')
  assert.equal(vivian.desktopId, 'com.valuebrand.desktop')
  assert.equal(vivian.androidId, 'com.valuebrand.app')
  assert.equal(repository, 'CaiZongyuan/value-brand')
  const blank = selectProduct('blank')
  assert.equal(vivian.defaultServerUrl, 'https://vivian.nayoukeji.site')
  assert.equal(blank.defaultServerUrl, '')
  assert.notEqual(blank.androidId, vivian.androidId)
  assert.notEqual(blank.desktopId, vivian.desktopId)
  assert.notEqual(blank.repository, repository)
  assert.throws(() => selectProduct('../vivian'))
  assert.throws(() => releaseContext(push('1.0.0'), '1.0.0', { ...blank, repository: '' }))
  const maple = validateProduct({ ...blank, repository: 'Example/Maple', assetPrefix: 'Maple', defaultServerUrl: 'https://demo.example' })
  assert.throws(() => releaseContext(push('1.0.0'), '1.0.0', maple))
  const env = { ...push('1.0.0'), GITHUB_REPOSITORY: maple.repository }
  const context = releaseContext(env, '1.0.0', maple)
  assert.equal(apkName(context), 'Maple-Android-v1.0.0.apk')
  assert.equal(desktopTargets(context)['darwin-arm64'].base, 'Maple-macOS-arm64-v1.0.0')
  assert.equal(releaseContext({}, '1.0.0', maple).prefix, 'Maple-TEST')
  for (const invalid of [
    { iconSet: '../fioly' }, { iconSet: 'fioly' }, { desktopDataName: '..' }, { webIcon: '../icon.png' },
    { name: '..' }, { assetPrefix: '../Maple' }, { assetPrefix: 'Maple-TEST' }, { icon: '../icon.png' },
    { androidId: 'invalid' }, { desktopId: 'com.unsafe/id' }, { repository: 'https://example.org/downloads' },
    { repository: 'Example/..' }, { repository: 'Example/repo?redirect' }, { repository: 'Example/Repo\nname=bad' },
    { defaultServerUrl: 'http://example.org' }, { defaultServerUrl: 'https://key@example.org/' },
    { defaultServerUrl: 'https://example.org/private' },
  ]) assert.throws(() => validateProduct({ ...maple, ...invalid }), JSON.stringify(invalid))
})

test('native packaging rejects stale web versions and mixed products', t => {
  const dir = mkdtempSync(join(tmpdir(), 'product-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = overrides => writeFileSync(join(dir, 'product.json'), JSON.stringify({ ...webIdentity, ...overrides }))
  write({})
  verifyWebBuild(dir)
  for (const overrides of [{ version: 'stale' }, { repository: 'other/repo' }, { name: 'mixed' },
    { defaultServerUrl: 'https://stale.example' }]) {
    write(overrides)
    assert.throws(() => verifyWebBuild(dir), /mismatch/)
  }
})

test('Android version codes increase across patch, minor and major releases', () => {
  assert.deepEqual(releaseVersion('0.6.0'), {
    version: '0.6.0', tag: 'v0.6.0', versionCode: 600999, channel: 'latest',
  })
  const versions = ['0.5.0', '0.5.1', '0.5.99', '0.6.0', '0.6.1', '0.99.99', '1.0.0']
  const codes = versions.map(version => releaseVersion(version).versionCode)
  assert(codes.every((code, i) => i === 0 || code > codes[i - 1]))
  for (const invalid of ['v1.2.3', '1.2', '1.2.03', '1.2.3-rc.1', '1.2.3-beta.01', '1.2.3+local',
    '0.0.0-beta.0', '1.2.3-beta.999', '1.2.100', '1.100.0', '211.0.0']) {
    assert.throws(() => releaseVersion(invalid), invalid)
  }
})

test('production releases accept only three numeric components and preserve Android upgrade ordering', () => {
  for (const beta of ['0.5.0-beta.1', '0.6.0-beta', '0.6.1-beta.2']) {
    assert.throws(() => vivianContext(push(beta), beta), /X.Y.Z/)
  }
  assert.equal(vivianContext(push('0.6.0'), '0.6.0').versionCode, 600999)
  assert.equal(releaseVersion('0.6.1').versionCode, 601999)
})

test('only matching trusted tag pushes select production assets', () => {
  const version = '1.2.3'
  const env = push(version)
  assert.equal(apkName(vivianContext(env, version)), 'Vivian-Android-v1.2.3.apk')
  for (const overrides of [{ GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_REF: 'refs/heads/v' + version },
    { GITHUB_REF: 'refs/tags/v1.2.2' }, { GITHUB_EVENT_NAME: 'pull_request' }]) {
    assert.throws(() => vivianContext({ ...env, ...overrides }, version))
  }
  const manual = vivianContext({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, version)
  assert.equal(apkName(manual), 'Vivian-TEST-Android-v1.2.3.apk')
  assert.equal(vivianContext({}, version).test, true)
  assert.throws(() => requireSigning(['CSC_LINK', 'APPLE_ID'], { CSC_LINK: 'secret' }), /Configure APPLE_ID/)
})

test('the default matrix is free and each explicit platform is validated', () => {
  assert.deepEqual(releaseMatrix().map(row => row.target), ['win32-x64', 'linux-x64', 'android'])
  assert.deepEqual(releaseMatrix('macos').map(row => row.arch), ['x64', 'arm64'])
  for (const bad of ['', 'android,', 'windows, windows', 'linux-x64', 'other', 'constructor']) {
    assert.throws(() => releaseMatrix(bad))
  }
})

async function matrix(t, context, selection = fullMatrix) {
  const workspace = mkdtempSync(join(tmpdir(), 'vivian-release-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const parts = join(workspace, 'parts')
  const selected = releaseMatrix(selection).map(row => row.target)
  for (const [key, target] of Object.entries(desktopTargets(context))) {
    if (!selected.includes(key)) continue
    const dir = join(parts, 'client-' + key)
    mkdirSync(dir, { recursive: true })
    for (const file of target.assets) writeFileSync(join(dir, file), file)
    const files = target.files.map(url => ({ url, size: url.length, sha512: createHash('sha512').update(url).digest('base64') }))
    const info = { version: context.version, files, path: files[0].url, sha512: files[0].sha512 }
    writeFileSync(join(dir, target.metadata), yaml.dump(info))
  }
  if (!selected.includes('android')) return workspace
  const android = join(parts, 'client-android')
  mkdirSync(android, { recursive: true })
  const apk = apkName(context)
  writeFileSync(join(android, apk), 'package')
  writeFileSync(join(android, apk + '.sha256'), await checksum(android, apk))
  return workspace
}

test('Android and desktop releases can be assembled independently with exactly the requested assets', async t => {
  const version = '0.6.1'
  const context = vivianContext(push(version), version)
  for (const selection of ['android', 'windows', 'linux', 'windows,linux,android']) {
    const workspace = await matrix(t, context, selection)
    const env = selection === 'android' ? {} : signing
    await assemble(workspace, context, selection, env)
    const dir = join(workspace, 'verified')
    const names = readdirSync(dir)
    assert.equal(names.includes(apkName(context)), selection.includes('android'))
    assert.equal(names.includes('latest.yml.sig'), selection.includes('windows'))
    assert.equal(names.includes('latest-linux.yml.sig'), selection.includes('linux'))
    assert(!names.includes('latest-mac.yml'))
    await assert.rejects(assemble(workspace, context, fullMatrix, env), /Incomplete build matrix/)
  }
})

test('desktop signing requires matching keys and rehearsals never receive a signed feed', async t => {
  const live = vivianContext(push('1.0.0'), '1.0.0')
  const workspace = await matrix(t, live, 'windows')
  await assert.rejects(assemble(workspace, live, 'windows', {}), /PRIVATE_KEY/)
  const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
  await assert.rejects(assemble(workspace, live, 'windows', { ...signing, DESKTOP_UPDATE_PRIVATE_KEY: other }), /mismatch/)
  const preview = vivianContext({}, '1.0.0')
  const rehearsal = await matrix(t, preview, 'windows')
  await assemble(rehearsal, preview, 'windows', {})
  assert(!existsSync(join(rehearsal, 'verified/latest.yml.sig')))
})

test('electron-updater resolves stable installers for both Mac architectures, Windows and Linux', async t => {
  const version = '1.2.3'
  const channel = 'latest'
  const context = vivianContext(push(version), version)
  const workspace = await matrix(t, context)
  await assemble(workspace, context, fullMatrix, signing)
  const dest = join(workspace, 'verified')
  const names = readdirSync(dest).sort()
  for (const filename of [channel + '.yml', channel + '-linux.yml']) {
    const content = readFileSync(join(dest, filename))
    const sig = Buffer.from(readFileSync(join(dest, filename + '.sig'), 'utf8'), 'base64')
    assert(verify(null, content, publicKey, sig))
    assert(!verify(null, Buffer.concat([content, Buffer.from('x')]), publicKey, sig))
  }
  assert.deepEqual(names.filter(name => name.endsWith('.yml')), [channel + '-linux.yml', channel + '-mac.yml', channel + '.yml'])
  const base = new URL('https://github.com/' + repository + '/releases/download/v' + version + '/')
  function assets(suffix) {
    const name = channel + suffix + '.yml'
    const info = parseUpdateInfo(readFileSync(join(dest, name), 'utf8'), name, new URL(name, base))
    assert.equal(info.version, version)
    return resolveFiles(info, base)
  }
  assert.equal(findFile(assets(''), 'exe').info.url, 'Vivian-Windows-x64-v' + version + '.exe')
  assert.equal(findFile(assets('-linux'), 'AppImage').info.url, 'Vivian-Linux-x64-v' + version + '.AppImage')
  for (const arch of ['x64', 'arm64']) {
    const files = MacUpdater.filterFilesForArch(assets('-mac'), arch === 'arm64')
    assert.equal(findFile(files, 'zip').info.url, 'Vivian-macOS-' + arch + '-v' + version + '.zip')
    assert.equal(findFile(files, 'dmg').info.url, 'Vivian-macOS-' + arch + '-v' + version + '.dmg')
  }
  const expected = names.filter(name => name !== 'SHA256SUMS').map(name => {
    const sha = createHash('sha256').update(readFileSync(join(dest, name))).digest('hex')
    return sha + '  ' + name + '\n'
  })
  assert.equal(readFileSync(join(dest, 'SHA256SUMS'), 'utf8'), expected.join(''))
  assert.match(readFileSync(join(dest, apkName(context) + '.sha256'), 'utf8'), /^[a-f0-9]{64}  Vivian-Android-v/)
})

test('an incomplete matrix, tampering or a wrong architecture cannot produce a verified release', async t => {
  const context = vivianContext({}, '0.6.1')
  const target = desktopTargets(context)['darwin-arm64']
  const mac = 'client-darwin-arm64/'
  for (const damage of [
    parts => rmSync(join(parts, 'client-linux-x64'), { recursive: true }),
    parts => rmSync(join(parts, mac, target.files[1])),
    parts => writeFileSync(join(parts, mac, target.files[0]), 'x'.repeat(target.files[0].length)),
    parts => writeFileSync(join(parts, 'client-android', apkName(context)), 'other'),
    parts => {
      const metadata = join(parts, mac, target.metadata)
      writeFileSync(metadata, readFileSync(metadata, 'utf8').replaceAll('arm64', 'x64'))
    },
  ]) {
    const workspace = await matrix(t, context)
    damage(join(workspace, 'parts'))
    await assert.rejects(assemble(workspace, context, fullMatrix))
    assert(!existsSync(join(workspace, 'verified')))
  }
})

test('all shipped product PNG and Windows ICO icons have valid headers and non-zero pHYs metadata', () => {
  const productsRoot = join(import.meta.dirname, '../../products')
  let checked = 0
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.png')) {
        verifyPngBuffer(readFileSync(full), full)
        checked++
      } else if (entry.name.endsWith('.ico')) {
        verifyWindowsIcoBuffer(readFileSync(full), full)
        checked++
      }
    }
  }
  walk(productsRoot)
  assert(checked >= 10, 'Expected product PNG and ICO icon assets to be checked')
})
