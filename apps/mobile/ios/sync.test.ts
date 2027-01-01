import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { selectProduct, webIdentity } from '../../../products/config.ts'

const root = resolve(import.meta.dirname, '../../..')
const fioly = { ...selectProduct('vivian'), version: webIdentity.version }
const blank = { ...selectProduct('blank'), version: webIdentity.version }
const project = 'apps/mobile/ios/Vivian.xcodeproj/project.pbxproj'

function fixture(dir: string) {
  for (const file of [
    'package.json', 'apps/mobile/ios.mjs', 'apps/mobile/native-preview.mjs', project, 'apps/mobile/ios/App/Info.plist',
  ]) {
    cpSync(join(root, file), join(dir, file))
  }
  for (const name of ['products', 'node_modules']) symlinkSync(join(root, name), join(dir, name), 'junction')
  const app = join(dir, 'apps/mobile/ios/App')
  const web = join(dir, 'apps/web/dist')
  const output = join(app, 'public')
  const icon = join(app, 'Assets.xcassets/AppIcon.appiconset/fioly.png')
  mkdirSync(web, { recursive: true })
  mkdirSync(output)
  writeFileSync(join(output, 'index.html'), 'previous Fioly')
  writeFileSync(join(web, 'index.html'), '<head></head>new build')
  writeFileSync(join(dir, 'apps/web/index.html'), '<head></head>preview')
  function run(product: string, ...args: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env, VALUE_BRAND_PRODUCT: product, VALUE_BRAND_WEB_DIST: web }
    delete env.VALUE_BRAND_SPEECH_RUNTIME
    return spawnSync(process.execPath, args, {
      cwd: dir, encoding: 'utf8', env,
    })
  }
  return { web, output, icon, run }
}

test.each([
  ['blank Web build', 'vivian', blank, /product or version mismatch/i],
  ['blank product and Web build', 'blank', blank, /com\.valuebrand\.app.*vivian/i],
  ['stale version', 'vivian', { ...fioly, version: 'stale' }, /product or version mismatch/i],
  ['mixed repository', 'vivian', { ...fioly, repository: 'other/repo' }, /product or version mismatch/i],
] as const)('iOS rejects %s before replacing the installed resources', (_, product, identity, error) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ios-'))
  const { web, output, icon, run } = fixture(dir.path)
  writeFileSync(join(web, 'product.json'), JSON.stringify(identity))
  const result = run(product, 'apps/mobile/ios.mjs')
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(error)
  expect(readFileSync(join(output, 'index.html'), 'utf8')).toBe('previous Fioly')
  expect(existsSync(icon)).toBe(false)
})

test.each(['PRODUCT_BUNDLE_IDENTIFIER', 'MARKETING_VERSION'])('a mismatched iOS %s blocks even current Fioly assets', setting => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ios-'))
  const { web, output, icon, run } = fixture(dir.path)
  writeFileSync(join(web, 'product.json'), JSON.stringify(fioly))
  const file = join(dir.path, project)
  const settings = readFileSync(file, 'utf8')
  writeFileSync(file, settings.replace(new RegExp(setting + ' = [^;]+;'), setting + ' = mismatch;'))
  const result = run('vivian', 'apps/mobile/ios.mjs')
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/iOS.*mismatch/i)
  expect(readFileSync(join(output, 'index.html'), 'utf8')).toBe('previous Fioly')
  expect(existsSync(icon)).toBe(false)
})

test('native:ios rejects blank before Vite can empty a previous Fioly preview', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ios-'))
  const { run, output } = fixture(dir.path)
  const preview = join(dir.path, '.artifacts/native/ios/web')
  mkdirSync(preview, { recursive: true })
  writeFileSync(join(preview, 'product.json'), JSON.stringify(fioly))
  const result = run('blank', 'apps/mobile/native-preview.mjs', 'ios')
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/com\.valuebrand\.app.*vivian/i)
  expect(JSON.parse(readFileSync(join(preview, 'product.json'), 'utf8'))).toEqual(fioly)
  expect(readFileSync(join(output, 'index.html'), 'utf8')).toBe('previous Fioly')
})

test('native:ios syncs the current Fioly preview with CSP even when the normal Web output is stale', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ios-'))
  const { web, output, icon, run } = fixture(dir.path)
  writeFileSync(join(web, 'product.json'), JSON.stringify(blank))
  const source = join(dir.path, 'apps/web')
  mkdirSync(join(source, 'public'))
  writeFileSync(join(source, 'public/product.json'), JSON.stringify(fioly))
  const result = run('vivian', 'apps/mobile/native-preview.mjs', 'ios')
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(readFileSync(join(output, 'product.json'), 'utf8'))).toEqual(fioly)
  const html = readFileSync(join(output, 'index.html'), 'utf8')
  expect(html).toMatch(/Content-Security-Policy.*<\/head>preview/)
  expect(html).toContain("media-src 'self' blob:")
  expect(readFileSync(icon)).toEqual(readFileSync(join(root, 'products/fioly.png')))
})
