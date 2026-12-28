import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MacUpdater } from 'electron-updater'
import { findFile, parseUpdateInfo, resolveFiles } from 'electron-updater/out/providers/Provider.js'
import { apkName, assemble, checksum, desktopTargets, yaml } from './artifacts.mjs'
import { releaseContext, releaseVersion, repository, requireSigning } from './version.mjs'

const push = version => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v' + version, GITHUB_REPOSITORY: repository })

test('Android version codes increase across beta, stable, patch, minor and major releases', () => {
  assert.equal(releaseVersion('0.3.0-beta.1').versionCode, 300001)
  const versions = ['0.3.0-beta.1', '0.3.0-beta.998', '0.3.0', '0.3.1-beta.0', '0.3.99', '0.4.0', '0.99.99', '1.0.0']
  const codes = versions.map(version => releaseVersion(version).versionCode)
  assert(codes.every((code, i) => i === 0 || code > codes[i - 1]))
  for (const invalid of ['v1.2.3', '1.2', '1.2.03', '1.2.3-rc.1', '1.2.3-beta.01', '1.2.3+local',
    '0.0.0-beta.0', '1.2.3-beta.999', '1.2.100', '1.100.0', '211.0.0']) {
    assert.throws(() => releaseVersion(invalid), invalid)
  }
})

test('only matching trusted tag pushes select production assets', () => {
  const version = '1.2.3-beta.4'
  const env = push(version)
  assert.equal(apkName(releaseContext(env, version)), 'Vivian-Android-v1.2.3-beta.4.apk')
  for (const overrides of [{ GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_REF: 'refs/heads/v' + version },
    { GITHUB_REF: 'refs/tags/v1.2.3' }, { GITHUB_EVENT_NAME: 'pull_request' }]) {
    assert.throws(() => releaseContext({ ...env, ...overrides }, version))
  }
  const manual = releaseContext({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, version)
  assert.equal(apkName(manual), 'Vivian-TEST-Android-v1.2.3-beta.4.apk')
  assert.equal(releaseContext({}, version).test, true)
  assert.throws(() => requireSigning(['CSC_LINK', 'APPLE_ID'], { CSC_LINK: 'secret' }), /Configure APPLE_ID/)
})

async function matrix(t, context) {
  const workspace = mkdtempSync(join(tmpdir(), 'vivian-release-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const parts = join(workspace, 'parts')
  for (const [key, target] of Object.entries(desktopTargets(context))) {
    const dir = join(parts, 'client-' + key)
    mkdirSync(dir, { recursive: true })
    for (const file of target.assets) writeFileSync(join(dir, file), file)
    const files = target.files.map(url => ({ url, size: url.length, sha512: createHash('sha512').update(url).digest('base64') }))
    const info = { version: context.version, files, path: files[0].url, sha512: files[0].sha512 }
    writeFileSync(join(dir, target.metadata), yaml.dump(info))
  }
  const android = join(parts, 'client-android')
  mkdirSync(android)
  const apk = apkName(context)
  writeFileSync(join(android, apk), 'package')
  writeFileSync(join(android, apk + '.sha256'), await checksum(android, apk))
  return workspace
}

for (const [version, channel] of [['1.2.3', 'latest'], ['1.2.4-beta.1', 'beta']]) {
  test('electron-updater resolves ' + channel + ' installers for both Mac architectures, Windows and Linux', async t => {
    const context = releaseContext(push(version), version)
    const workspace = await matrix(t, context)
    await assemble(workspace, context)
    const dest = join(workspace, 'verified')
    const names = readdirSync(dest).sort()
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
}

test('an incomplete matrix, tampering or a wrong architecture cannot produce a verified release', async t => {
  const context = releaseContext({}, '0.3.0-beta.1')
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
    await assert.rejects(assemble(workspace, context))
    assert(!existsSync(join(workspace, 'verified')))
  }
})
