import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, test, vi } from 'vitest'
import { projectLimits } from './contract.ts'
import { loadPackages } from './npm.ts'
import type { Archive } from './npm-cache.ts'

const version = '1.2.3'
const dependencies = { demo: version }
const online = { allowDownload: true, signal: new AbortController().signal }
const offline = { ...online, allowDownload: false }
const registry = 'https://registry.npmjs.org/'
const otherHash = 'sha512-' + Buffer.alloc(64).toString('base64')

afterEach(() => vi.unstubAllGlobals())

function entry(path: string, text = '', type = '0') {
  const data = Buffer.from(text)
  const header = Buffer.alloc(512)
  header.write(path)
  header.write(data.length.toString(8).padStart(11, '0'), 124)
  header.fill(' ', 148, 156)
  header.write(type, 156)
  header.write('ustar', 257)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)])
}

function tar(manifest: Record<string, unknown> = {}, extra: Buffer[] = []) {
  return Buffer.concat([
    entry('package/package.json', JSON.stringify({ name: 'demo', version, ...manifest })),
    entry('package/index.js', 'throw Error("package code must never run")'),
    ...extra, Buffer.alloc(1024),
  ])
}

function fixture(raw = tar(), name = 'demo', release = version) {
  const bytes = new Uint8Array(gzipSync(raw))
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const tarball = registry + name + '/-/' + name.split('/').at(-1) + '-' + release + '.tgz'
  const metadata = { name, version: release, dist: { integrity, tarball } }
  return { metadata, bytes, integrity }
}

function mockRegistry(...packages: ReturnType<typeof fixture>[]) {
  const fetch = vi.fn<typeof globalThis.fetch>()
  for (const pkg of packages) {
    fetch.mockResolvedValueOnce(Response.json(pkg.metadata)).mockResolvedValueOnce(new Response(pkg.bytes))
  }
  vi.stubGlobal('fetch', fetch)
  return fetch
}

// Node has no IndexedDB. Clone the public archive at each transaction boundary.
function mockCache() {
  const rows = new Map<string, Archive>()
  const store = {
    get(key: string[] | { lower: string[] }) {
      const row = Array.isArray(key) ? rows.get(JSON.stringify(key)) : [...rows.entries()].find(([stored]) => {
        const [name, release] = JSON.parse(stored)
        return name === key.lower[0] && release === key.lower[1]
      })?.[1]
      return { result: structuredClone(row) }
    },
    put(value: Archive, key: string[]) {
      rows.set(JSON.stringify(key), structuredClone(value))
      return { result: key }
    },
  }
  const db = {
    close() {},
    createObjectStore() {},
    transaction() {
      const tx = { objectStore: () => store, oncomplete() {} }
      queueMicrotask(() => tx.oncomplete())
      return tx
    },
  }
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string[]) => ({ lower }) })
  vi.stubGlobal('indexedDB', {
    open() {
      const request = { result: db, onupgradeneeded() {}, onsuccess() {} }
      queueMicrotask(() => {
        request.onupgradeneeded()
        request.onsuccess()
      })
      return request
    },
  })
  return rows
}

test('先核对整份声明和批准，宿主 React 不发起请求', async () => {
  const fetch = mockRegistry()
  await expect(loadPackages(dependencies, offline)).rejects.toThrow(/确认下载/)
  await expect(loadPackages({ react: '19.3.1', 'react-dom': '19.3.1' }, online)).resolves.toEqual({})
  const excess = Array.from({ length: projectLimits.dependencies + 1 }, (_, i) => ['pkg' + i, version])
  await expect(loadPackages(Object.fromEntries(excess), online)).rejects.toThrow(/数量/)
  for (const name of ['../bad', '@a/..', 'https://test', 'a?token=b', 'a%2fb', 'x#y', '__proto__']) {
    await expect(loadPackages({ ...dependencies, [name]: version }, online)).rejects.toThrow(/包名/)
  }
  for (const spec of ['latest', '^1.0.0', '1.02.3', '1.2.3-01', '1.0.0/..', 'file:x', 'https://test']) {
    await expect(loadPackages({ ...dependencies, bad: spec }, online)).rejects.toThrow(/精确版本/)
  }
  await expect(loadPackages(dependencies, { ...online, lock: {} })).rejects.toThrow(/锁定/)
  expect(fetch).not.toHaveBeenCalled()
})

test('只请求固定的官方地址，按 exports 浏览器入口返回包内文本', async () => {
  const name = '@scope/demo'
  const release = '1.2.3-rc.1'
  const pkg = fixture(tar({
    name, version: release, module: 'index.js', peerDependencies: { react: '^19', 'react-dom': '^19' },
    exports: { '.': { default: './index.js', browser: { import: './lib/run.tsx' } } },
  }, [
    entry('package/lib/', '', '5'), entry('package/lib/run.tsx', 'export default 42'),
    entry('package/style.css', 'body {}'), entry('package/data.json', '{}'), entry('package/README.md'),
  ]), name, release)
  const fetch = mockRegistry(pkg)
  const result = await loadPackages({ [name]: release }, online)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    registry + '@scope%2Fdemo/1.2.3-rc.1', registry + '@scope/demo/-/demo-1.2.3-rc.1.tgz',
  ])
  for (const [, options] of fetch.mock.calls) {
    expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: online.signal })
  }
  expect(result[name]).toMatchObject({
    version: release, integrity: pkg.integrity, entry: 'lib/run.tsx',
    files: { 'lib/run.tsx': 'export default 42', 'style.css': 'body {}', 'data.json': '{}' },
  })
  expect(Object.keys(result[name].files)).toEqual(['package.json', 'index.js', 'lib/run.tsx', 'style.css', 'data.json'])
})

test('子依赖只从显式精确声明加载，恢复缓存时重新检查声明', async () => {
  mockCache()
  const pkg = fixture(tar({ dependencies: { child: '^1.0.0' }, main: 'lib' }, [entry('package/lib/index.cjs')]))
  const child = fixture(tar({ name: 'child', module: './src.mjs' }, [entry('package/src.mjs')]), 'child')
  const fetch = mockRegistry(pkg, pkg, child)
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/显式声明子依赖 child/)
  expect(fetch).toHaveBeenCalledTimes(2)
  const result = await loadPackages({ ...dependencies, child: version }, online)
  expect(result.demo.entry).toBe('lib/index.cjs')
  expect(result.child.entry).toBe('src.mjs')
  await expect(loadPackages(dependencies, offline)).rejects.toThrow(/显式声明子依赖 child/)
  await expect(loadPackages({ ...dependencies, child: '2.0.0' }, offline)).rejects.toThrow(/子依赖 child 的来源或版本/)
  expect(fetch).toHaveBeenCalledTimes(6)
})

test('按包名、版本、完整性从 IndexedDB 离线恢复，重新校验缓存字节', async () => {
  const rows = mockCache()
  const pkg = fixture()
  const fetch = mockRegistry(pkg)
  const lock = { demo: { version, integrity: pkg.integrity } }
  const sources = await loadPackages(dependencies, online)
  expect(rows.size).toBe(1)
  fetch.mockClear()
  await expect(loadPackages(dependencies, { ...offline, lock })).resolves.toEqual(sources)
  await expect(loadPackages(dependencies, offline)).resolves.toEqual(sources)
  await expect(loadPackages({ other: version }, offline)).rejects.toThrow(/缓存/)
  await expect(loadPackages({ demo: '2.0.0' }, offline)).rejects.toThrow(/缓存/)
  await expect(loadPackages({ demo: '2.0.0' }, { ...offline, lock })).rejects.toThrow(/锁定/)
  const different = { demo: { version, integrity: otherHash } }
  await expect(loadPackages(dependencies, { ...offline, lock: different })).rejects.toThrow(/缓存/)
  for (const archive of rows.values()) archive.bytes[0] ^= 1
  await expect(loadPackages(dependencies, { ...offline, lock })).rejects.toThrow(/缓存/)
  expect(fetch).not.toHaveBeenCalled()
  mockRegistry(pkg)
  await expect(loadPackages(dependencies, { ...online, lock })).resolves.toEqual(sources)
  await expect(loadPackages(dependencies, { ...offline, lock })).resolves.toEqual(sources)
})

test.each(['abort', 'blocked'])('缓存打开时发生 %s，迟到的连接只关闭', async reason => {
  const controller = new AbortController()
  const db = { close: vi.fn(), transaction: vi.fn() }
  const request = { result: db, onsuccess() {}, onblocked() {} }
  vi.stubGlobal('indexedDB', { open: () => request })
  const fetch = mockRegistry()
  const result = loadPackages(dependencies, { ...online, signal: controller.signal })
  if (reason === 'abort') {
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  } else {
    request.onblocked()
    await expect(result).rejects.toThrow(/缓存/)
  }
  request.onsuccess()
  expect(db.close).toHaveBeenCalledOnce()
  expect(db.transaction).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

test('拒绝更换来源、身份、摘要和损坏的包，失败不写入缓存', async () => {
  const rows = mockCache()
  const pkg = fixture()
  const fetch = mockRegistry()
  for (const tarball of ['https://other.test/pkg.tgz', pkg.metadata.dist.tarball + '?q=1', registry + 'bad/-/bad.tgz']) {
    fetch.mockResolvedValueOnce(Response.json({ ...pkg.metadata, dist: { integrity: pkg.integrity, tarball } }))
    await expect(loadPackages(dependencies, online)).rejects.toThrow(/官方仓库/)
  }
  fetch.mockResolvedValueOnce(Response.json({ ...pkg.metadata, version: '2.0.0' }))
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/版本/)
  fetch.mockResolvedValueOnce(Response.json(pkg.metadata))
  const lock = { demo: { version, integrity: otherHash } }
  await expect(loadPackages(dependencies, { ...online, lock })).rejects.toThrow(/锁定值/)
  fetch.mockResolvedValueOnce(Response.json(pkg.metadata)).mockResolvedValueOnce(new Response('not the archive'))
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/完整性校验失败/)
  expect(rows.size).toBe(0)
  expect(fetch).toHaveBeenCalledTimes(7)
})

test('拒绝弱校验值和重定向响应', async () => {
  const pkg = fixture()
  pkg.metadata.dist.integrity = 'sha1-' + createHash('sha1').update(pkg.bytes).digest('base64')
  const fetch = mockRegistry()
  fetch.mockResolvedValueOnce(Response.json(pkg.metadata)).mockResolvedValueOnce(Response.redirect(registry + 'other'))
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/完整性校验值/)
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/HTTP 302/)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('发起请求前和读取响应途中取消，停止继续下载', async () => {
  const controller = new AbortController()
  const fetch = mockRegistry()
  await expect(loadPackages(dependencies, { ...online, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).not.toHaveBeenCalled()
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({ cancel }))
  fetch.mockImplementationOnce(async () => {
    setTimeout(() => controller.abort(), 0)
    return response
  })
  await expect(loadPackages(dependencies, { ...online, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
})

test.each([
  ['package/../bad.js', '0'], ['package/dir\\file.js', '0'], ['package//root.js', '0'], ['/absolute', '0'],
  ['package/node_modules/a/index.js', '0'], ['package/index.js', '0'], ['package/dir', '2'], ['package/dir', '1'],
  ['package/pax', 'x'], ['package/lib.node', '0'], ['package/foo.wasm', '0'], ['package/binding.gyp', '0'],
])('拒绝不安全的归档条目 %s (%s)', async (path, type) => {
  mockRegistry(fixture(tar({}, [entry(path, '', type)])))
  await expect(loadPackages(dependencies, online)).rejects.toThrow(/路径|链接|原生模块/)
})

test('拒绝安装脚本、包身份不符、越界入口和二进制源码', async () => {
  mockRegistry(
    fixture(tar({ scripts: { postinstall: 'exit 1' } })), fixture(tar({ name: 'other' })),
    fixture(tar({ main: '../index.js' })), fixture(tar({}, [entry('package/a.js', 'bad\0data')])),
    fixture(tar({}, [entry('package/bin/demo', '\x7fELF')])),
    fixture(tar({}, [entry('package/lib/package.json', '{"scripts":{"install":"bad"}}')])),
  )
  for (const error of [/安装脚本/, /包名/, /入口/, /二进制/, /原生模块/, /安装脚本/]) {
    await expect(loadPackages(dependencies, online)).rejects.toThrow(error)
  }
})

test('限制实际流量、解压大小、单个文件、全部条目并校验 tar 结构', async () => {
  const badHeader = tar()
  badHeader[0] ^= 1
  const pkg = fixture()
  const fetch = mockRegistry()
  fetch.mockResolvedValueOnce(new Response(new Uint8Array(256 * 1024 + 1)))
  fetch.mockResolvedValueOnce(Response.json(pkg.metadata)).mockResolvedValueOnce(new Response(new Uint8Array(2 * 1024 * 1024 + 1)))
  for (let i = 0; i < 2; i++) await expect(loadPackages(dependencies, online)).rejects.toThrow(/大小限制/)
  mockRegistry(
    fixture(Buffer.alloc(8 * 1024 * 1024 + 1)),
    fixture(tar({}, [entry('package/huge.js', 'a'.repeat(2 * 1024 * 1024 + 1))])),
    fixture(tar({}, Array.from({ length: 2048 }, (_, i) => entry('package/' + i + '.md')))),
    fixture(badHeader), fixture(tar().subarray(0, -512)),
  )
  for (const error of [/大小限制/, /单个源码/, /数量/, /头校验/, /不完整/]) {
    await expect(loadPackages(dependencies, online)).rejects.toThrow(error)
  }
})

test('跨包累计所有条目的数量', async () => {
  const docs = Array.from({ length: 1400 }, (_, i) => entry('package/' + i + '.md'))
  const names = ['one', 'two', 'three']
  mockRegistry(...names.map(name => fixture(tar({ name }, docs), name)))
  const packages = Object.fromEntries(names.map(name => [name, version]))
  await expect(loadPackages(packages, online)).rejects.toThrow(/three@1.2.3.*数量/)
})

test.runIf(process.env.TEST_NPM_REGISTRY === '1')('从官方仓库读取真实浏览器依赖', async () => {
  const sources = await loadPackages({ dayjs: '1.11.13', 'lodash-es': '4.17.21', nanoid: '5.1.5' }, online)
  expect(sources.dayjs.entry).toBe('dayjs.min.js')
  expect(sources['lodash-es'].entry).toBe('lodash.js')
  expect(sources.nanoid.entry).toBe('index.browser.js')
  for (const source of Object.values(sources)) expect(source.files[source.entry].length).toBeGreaterThan(0)
}, 30000)
