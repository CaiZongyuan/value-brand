import { EventEmitter } from 'node:events'
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { DeviceHooks, DeviceJob, DeviceOutcome } from '../../packages/contracts/device.ts'
import { chooseFolder, deviceFetch, forgetFolder, listFolder, readFile, runDesktop } from './device-client.ts'

const require = createRequire(import.meta.url)
const { installDeviceBridge, clearDeviceSession } = require('./device.cjs')
const { exposeDeviceBridge } = require('./device-preload.cjs')
const deviceFiles = require('./device-files.cjs')
const job: DeviceJob = {
  runId: 'run', roomId: 'room', deviceId: 'host', lease: 'credential', prompt: 'hello', tools: [], allowHandoff: false,
}

afterEach(() => {
  deviceFiles.revokeAllLeases()
  clearDeviceSession()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function bridge() {
  const channels = new Map<string, (...args: unknown[]) => unknown>()
  const ipcRenderer = new EventEmitter()
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { send: (name: string, ...args: unknown[]) => ipcRenderer.emit(name, {}, ...args) },
  })
  const invoke = async (channel: string, ...args: unknown[]) => channels.get(channel)!({ sender }, ...args)
  const win = Object.assign(new EventEmitter(), { isVisible: () => true, isMinimized: () => false })
  const powerMonitor = new EventEmitter()
  const showOpenDialog = vi.fn()
  const trusted = vi.fn(() => true)
  const child = Object.assign(new EventEmitter(), {
    pid: 1, postMessage: vi.fn(), kill: vi.fn(() => child.emit('exit')),
  })
  const fork = vi.fn(() => child)
  installDeviceBridge(trusted, {
    app: new EventEmitter(), BrowserWindow: { fromWebContents: () => win }, ipcMain: { handle: channels.set.bind(channels) },
    utilityProcess: { fork }, session: { defaultSession: { registerPreloadScript: vi.fn() } },
    powerMonitor, dialog: { showOpenDialog },
  }, (text: string) => text.includes('instance-credential'))
  vi.stubGlobal('window', new EventTarget())
  exposeDeviceBridge({
    contextBridge: { exposeInMainWorld: (name: string, host: unknown) => Object.assign(window, { [name]: host }) },
    ipcRenderer: Object.assign(ipcRenderer, { invoke }),
  })
  return { trusted, child, fork, sender, win, powerMonitor, showOpenDialog, ipcRenderer }
}

function launch() {
  vi.useFakeTimers()
  const fs: typeof import('node:fs') = require('node:fs')
  const exists = fs.existsSync
  vi.spyOn(fs, 'existsSync').mockImplementation(file => String(file).endsWith('device-worker.cjs') || exists(file))
  const host = bridge()
  const controller = new AbortController()
  const hooks = { step: vi.fn<DeviceHooks['step']>(), local: vi.fn<DeviceHooks['local']>() }
  const result = runDesktop(job, 'account-private-key', hooks, controller.signal)
  host.child.emit('spawn')
  return { ...host, controller, hooks, result }
}

it('allows only the trusted foreground frame and rejects the active instance credential', async () => {
  const { trusted, powerMonitor } = bridge()
  const signal = new AbortController().signal
  const url = 'https://prices.example.org/'
  trusted.mockReturnValueOnce(false)
  await expect(deviceFetch({ method: 'GET', url }, signal)).rejects.toThrow('未授权')
  powerMonitor.emit('lock-screen')
  await expect(deviceFetch({ method: 'GET', url }, signal)).rejects.toThrow('前台')
  powerMonitor.emit('unlock-screen')
  await expect(deviceFetch({ method: 'GET', url: url + '?q=instance%2Dcredential' }, signal)).rejects.toThrow('凭据')
  await expect(deviceFetch({
    method: 'POST', url, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    headers: { Authorization: 'Bearer instance-credential' },
  }, signal)).rejects.toThrow('凭据')
})

it('cancels just the requested lookup, discards late answers and releases all slots on interruption', async () => {
  vi.useFakeTimers()
  const { sender } = bridge()
  const dns: { lookup(): Promise<import('node:dns').LookupAddress[]> } = require('node:dns/promises')
  const https: typeof import('node:https') = require('node:https')
  const request = vi.spyOn(https, 'request').mockImplementation(() => { throw new Error('Unexpected connection') })
  let reply!: () => void
  const pending = new Promise<{ address: string; family: number }[]>(resolve => {
    reply = () => resolve([{ address: '93.184.216.34', family: 4 }])
  })
  const lookup = vi.spyOn(dns, 'lookup').mockReturnValue(pending)
  const input = { url: 'https://prices.example.org/', method: 'GET' } as const
  await expect(deviceFetch(input, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(lookup).not.toHaveBeenCalled()
  const controller = new AbortController()
  const cancelled = deviceFetch(input, controller.signal)
  const fetch = () => deviceFetch(input, new AbortController().signal)
  const others = [fetch(), fetch(), fetch()]
  await expect(fetch()).rejects.toThrow('过多')
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  others.push(fetch())
  window.dispatchEvent(new Event('pagehide'))
  await Promise.all(others.map(result => expect(result).rejects.toMatchObject({ name: 'AbortError' })))
  const timeout = expect(fetch()).rejects.toThrow('超时')
  await vi.advanceTimersByTimeAsync(10_000)
  await timeout
  const navigation = fetch()
  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  await expect(navigation).rejects.toThrow()
  reply()
  await vi.advanceTimersByTimeAsync(0)
  expect(request).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps leases, storage keys and the parent environment out of the utility process and routes both RPCs', async () => {
  const { fork, child, hooks, result, ipcRenderer } = launch()
  expect(fork).toHaveBeenCalledWith(expect.any(String), [], expect.objectContaining({ env: { NODE_ENV: 'production' } }))
  expect(child.postMessage).toHaveBeenCalledWith({ type: 'start', job: { runId: 'run', prompt: 'hello', tools: [] } })
  hooks.step.mockResolvedValue({ kind: 'done' })
  hooks.local.mockResolvedValue({ text: 'approved' })
  child.emit('message', { type: 'step', id: 1, step: { kind: 'finish' } })
  child.emit('message', { type: 'local', id: 2, call: { id: 'c', name: 'device_notes', args: {} } })
  await vi.advanceTimersByTimeAsync(0)
  expect(child.postMessage).toHaveBeenCalledWith({ type: 'reply', id: 1, value: { kind: 'done' } })
  expect(child.postMessage).toHaveBeenCalledWith({ type: 'reply', id: 2, value: { text: 'approved' } })
  child.emit('message', { type: 'complete' })
  await result
  expect(ipcRenderer.listenerCount('device:event')).toBe(0)
  expect(child.kill).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('drops a pending local approval and kills a blocked process on cancellation', async () => {
  const { child, hooks, controller, result, showOpenDialog } = launch()
  let approve!: (value: DeviceOutcome) => void
  hooks.local.mockReturnValue(new Promise(resolve => { approve = resolve }))
  child.emit('message', { type: 'local', id: 7, call: { id: 'call', name: 'folder_read', args: {} } })
  showOpenDialog.mockResolvedValue({ filePaths: [realpathSync(tmpdir())] })
  const pendingChoice = chooseFolder()
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  await expect(pendingChoice).rejects.toMatchObject({ name: 'AbortError' })
  approve({ text: 'late private data' })
  await vi.advanceTimersByTimeAsync(500)
  expect(child.postMessage).toHaveBeenLastCalledWith({ type: 'cancel' })
  expect(child.postMessage).toHaveBeenCalledTimes(2)
  expect(child.kill).toHaveBeenCalledOnce()
})

it('returns the original hook error to the caller while passing a generic failure to Pi', async () => {
  const { child, hooks, result } = launch()
  const failure = new Error('sensitive gateway error')
  hooks.step.mockRejectedValue(failure)
  child.emit('message', { type: 'step', id: 1, step: { kind: 'generate', round: 0 } })
  await vi.advanceTimersByTimeAsync(0)
  expect(child.postMessage).toHaveBeenLastCalledWith({ type: 'error', id: 1, message: '设备请求失败' })
  child.emit('message', { type: 'failed', message: '本机助手执行失败' })
  await expect(result).rejects.toBe(failure)
})

const interruptions: Record<string, (run: ReturnType<typeof launch>) => unknown> = {
  timeout: () => vi.advanceTimersByTime(180_000),
  crash: run => run.child.emit('exit', 1),
  navigation: run => run.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
  'renderer gone': run => run.sender.emit('render-process-gone'),
  pagehide: () => window.dispatchEvent(new Event('pagehide')),
  lock: run => run.powerMonitor.emit('lock-screen'),
  minimize: run => run.win.emit('minimize'),
  revoke: () => forgetFolder(),
  logout: () => clearDeviceSession(),
}

it.each(Object.keys(interruptions))(
  'finishes the runner once and releases its listeners after %s', async reason => {
    const run = launch()
    const { child, ipcRenderer, result, hooks } = run
    const failed = expect(result).rejects.toThrow(/超时|已退出|已停止/)
    await interruptions[reason](run)
    await failed
    child.emit('message', { type: 'step', id: 1, step: { kind: 'finish' } })
    expect(hooks.step).not.toHaveBeenCalled()
    expect(ipcRenderer.listenerCount('device:event')).toBe(0)
    vi.advanceTimersByTime(500)
    expect(child.kill).toHaveBeenCalledTimes(reason === 'crash' ? 0 : 1)
    expect(vi.getTimerCount()).toBe(0)
  },
)

it('lists metadata-validated text paths without reading file contents and enforces full DLP, links and directory rechecks on each read', async () => {
  using tmp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'vivian-'))
  const root = join(tmp.path, 'Notes')
  mkdirSync(join(root, 'work'), { recursive: true })
  writeFileSync(join(tmp.path, 'outside.txt'), 'private')
  linkSync(join(tmp.path, 'outside.txt'), join(root, 'copy.txt'))
  symlinkSync(tmp.path, join(root, 'linked'), 'junction')
  writeFileSync(join(root, 'work', '会议.md'), '计划\r\n')
  writeFileSync(join(root, 'ok.csv'), 'a,b')
  const blocked = {
    '.env.txt': 'hidden', 'credentials.json': '{}', '密码.txt': '123', 'data.json': '{"api_key":"private"}',
    'binary.txt': Buffer.from([1, 0]), 'invalid.md': Buffer.from([255]), 'large.txt': 'x'.repeat(65537), 'script.js': 'code',
  }
  for (const [name, content] of Object.entries(blocked)) writeFileSync(join(root, name), content)
  const { showOpenDialog } = bridge()
  showOpenDialog.mockResolvedValue({ filePaths: [root] })
  expect(await chooseFolder()).toBe('Notes')

  // Prove listFolder() NEVER opens/reads any file contents (stat/name/link/size validation only!).
  const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises')
  const openSpy = vi.spyOn(fsPromises, 'open')
  expect(await listFolder()).toEqual(['binary.txt', 'data.json', 'invalid.md', 'ok.csv', 'work/会议.md'])
  expect(openSpy).not.toHaveBeenCalled()
  openSpy.mockRestore()

  expect(await readFile('work/会议.md')).toBe('计划\r\n')
  const paths = ['../outside.txt', 'work/../ok.csv', 'work\\会议.md', 'ok.csv:ads.txt', join(root, 'ok.csv'),
    'linked/outside.txt', 'copy.txt', ...Object.keys(blocked)]
  for (const name of paths) await expect(readFile(name)).rejects.toThrow('无法读取')
  writeFileSync(join(root, 'ok.csv'), '-----BEGIN PRIVATE KEY-----')
  await expect(readFile('ok.csv')).rejects.toThrow('无法读取')
  renameSync(root, join(tmp.path, 'original'))
  mkdirSync(root)
  writeFileSync(join(root, 'ok.csv'), 'swapped')
  await expect(readFile('ok.csv')).rejects.toThrow('无法读取')
})

it('enforces multi-directory TTL workspace leases, revocation, expiry rechecks, and bounded binary metadata/streams', async () => {
  using tmp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'vivian-lease-'))
  const dirA = join(tmp.path, 'Reports')
  const dirB = join(tmp.path, 'Assets')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })

  writeFileSync(join(dirA, 'summary.md'), '# Q1 Summary\nOK')
  writeFileSync(join(dirA, 'config.json'), '{"password":"leaked"}')
  const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(128 * 1024, 0x41)])
  writeFileSync(join(dirA, 'quarterly.pdf'), pdfBytes)
  writeFileSync(join(dirA, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
  writeFileSync(join(dirA, 'voice.m4a'), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))
  writeFileSync(join(dirA, 'table.parquet'), Buffer.from('PAR1dataPAR1'))
  writeFileSync(join(dirA, 'script.js'), 'console.log(1)')
  writeFileSync(join(dirB, 'photo.webp'), Buffer.from('RIFF\x00\x00\x00\x00WEBP'))

  let clock = 10_000
  const leaseA = await deviceFiles.createWorkspaceLease({
    rootDir: dirA,
    ttlMs: 5_000,
    maxBytes: 256 * 1024,
    allowBinaryMeta: true,
    now: () => clock,
  })
  const leaseB = await deviceFiles.createWorkspaceLease({
    rootDir: dirB,
    ttlMs: 10_000,
    maxBytes: 256 * 1024,
    allowBinaryMeta: true,
    now: () => clock,
  })

  // listMeta() reports both text and business binary handles with kind + sizeBytes, with ZERO fs.open calls!
  const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises')
  const openSpy = vi.spyOn(fsPromises, 'open')
  const metas = await leaseA.listMeta()
  expect(openSpy).not.toHaveBeenCalled()
  openSpy.mockRestore()

  expect(metas.map((m: { path: string; kind: string }) => [m.path, m.kind])).toEqual([
    ['chart.png', 'binary'],
    ['config.json', 'text'],
    ['quarterly.pdf', 'binary'],
    ['summary.md', 'text'],
    ['table.parquet', 'binary'],
    ['voice.m4a', 'binary'],
  ])
  expect(await leaseA.stat('quarterly.pdf')).toMatchObject({
    path: 'quarterly.pdf',
    kind: 'binary',
    mime: 'application/pdf',
    sizeBytes: pdfBytes.byteLength,
  })
  expect(await leaseA.stat('summary.md')).toMatchObject({
    path: 'summary.md',
    kind: 'text',
    mime: 'text/markdown; charset=utf-8',
  })

  // readText() enforces DLP and rejects binary handles; openStream() streams binary handles with size cap.
  expect(await leaseA.readText('summary.md')).toBe('# Q1 Summary\nOK')
  await expect(leaseA.readText('config.json')).rejects.toThrow('无法读取')
  await expect(leaseA.readText('quarterly.pdf')).rejects.toThrow('无法读取')

  const { stream, meta } = await leaseA.openStream('quarterly.pdf')
  expect(meta.sizeBytes).toBe(pdfBytes.byteLength)
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  expect(Buffer.concat(chunks)).toEqual(pdfBytes)

  // Lease A expires at clock = 15_000 -> every list/stat/read/openStream immediately fails with LEASE_EXPIRED!
  clock = 15_000
  expect(leaseA.isActive()).toBe(false)
  await expect(leaseA.list()).rejects.toMatchObject({ code: 'LEASE_EXPIRED' })
  await expect(leaseA.stat('summary.md')).rejects.toMatchObject({ code: 'LEASE_EXPIRED' })
  await expect(leaseA.readText('summary.md')).rejects.toMatchObject({ code: 'LEASE_EXPIRED' })
  await expect(leaseA.openStream('quarterly.pdf')).rejects.toMatchObject({ code: 'LEASE_EXPIRED' })

  // Lease B is still active until revoked explicitly!
  expect(leaseB.isActive()).toBe(true)
  expect(await leaseB.list()).toEqual(['photo.webp'])
  expect(deviceFiles.revokeLease(leaseB.leaseId)).toBe(true)
  expect(deviceFiles.revokeLease(leaseB.leaseId)).toBe(false)
  expect(leaseB.isActive()).toBe(false)
  await expect(leaseB.list()).rejects.toMatchObject({ code: 'LEASE_REVOKED' })
  await expect(leaseB.stat('photo.webp')).rejects.toMatchObject({ code: 'LEASE_REVOKED' })
})

it('binds the dialog, in-flight file reads and grants to the trusted foreground session', async () => {
  using tmp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'vivian-'))
  writeFileSync(join(tmp.path, 'ok.txt'), 'private')
  const { showOpenDialog, trusted, powerMonitor } = bridge()
  trusted.mockReturnValueOnce(false)
  await expect(chooseFolder()).rejects.toThrow('拒绝')
  expect(showOpenDialog).not.toHaveBeenCalled()
  showOpenDialog.mockResolvedValue({ filePaths: [tmp.path] })
  showOpenDialog.mockResolvedValueOnce({ canceled: true })
  expect(await chooseFolder()).toBeNull()
  const pending = chooseFolder()
  clearDeviceSession()
  await expect(pending).rejects.toThrow()
  await expect(listFolder()).rejects.toThrow('无法读取')
  await chooseFolder()
  const read = readFile('ok.txt')
  await forgetFolder()
  await expect(read).rejects.toThrow('无法读取')
  await expect(listFolder()).rejects.toThrow('无法读取')
  await chooseFolder()
  powerMonitor.emit('lock-screen')
  await expect(readFile('ok.txt')).rejects.toThrow('前台')
  powerMonitor.emit('unlock-screen')
  clearDeviceSession()
  await expect(readFile('ok.txt')).rejects.toThrow('无法读取')
})
