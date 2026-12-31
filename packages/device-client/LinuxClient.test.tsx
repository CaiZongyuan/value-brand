// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { linuxToolDefinitions, linuxToolsFor, type LinuxStatus } from '../contracts/mobile-linux'
import { linuxCapabilities, runLinux } from './LinuxClient'
import { LinuxSettings } from './LinuxSettings'

const native = vi.hoisted(() => ({
  status: vi.fn(), enable: vi.fn(), disable: vi.fn(), run: vi.fn(), cancel: vi.fn(), available: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, isPluginAvailable: native.available },
  registerPlugin: (name: string) => name === 'FiolyLinux' ? native : undefined,
}))

const storageKey = JSON.stringify(['https://example.test', 'instance', 'alice'])
const off: LinuxStatus = {
  packaged: true, enabled: false, reason: 'disabled', requiredBytes: 16 * 1048576,
  availableBytes: 32 * 1048576, shell: false, python: false, install: false,
}
const ready: LinuxStatus = { ...off, enabled: true, shell: true, python: true, reason: 'ready' }
const shell = { id: 'call', name: 'linux_shell', args: { operation: 'sort', input: 'b\na\n' } }
let approved = false
const agent = createAgent({ allow: step => !step.confirm || approved })
beforeEach(() => {
  approved = false
  vi.resetAllMocks()
  native.available.mockReturnValue(true)
  native.status.mockResolvedValue(ready)
  native.cancel.mockResolvedValue(undefined)
  Element.prototype.checkVisibility = () => true
  Element.prototype.scrollIntoView = () => {}
})
afterEach(cleanup)

test('requires package support, activation, free space and individual positive probes', async () => {
  expect(linuxToolsFor({ ...ready, python: false })).toEqual(['linux_shell'])
  expect(linuxToolsFor({ ...ready, shell: false })).toEqual(['linux_python'])
  for (const state of [
    { ...ready, packaged: false }, { ...ready, enabled: false }, { ...ready, availableBytes: 1 },
    { ...ready, reason: 'distribution' as const }, { ...ready, reason: 'probe_failed' as const },
  ]) expect(linuxToolsFor(state)).toEqual([])
  native.available.mockReturnValue(false)
  expect(await linuxCapabilities(storageKey)).toEqual([])
  expect(native.status).not.toHaveBeenCalled()
})

test('passes only approved text operations and never replays a completed receipt', async () => {
  const { signal } = new AbortController()
  for (const call of [
    { ...shell, completed: true }, { ...shell, name: 'linux_install' },
    { ...shell, args: { ...shell.args, path: '/private' } },
    { ...shell, args: { ...shell.args, input: '茶'.repeat(6000) } },
    { ...shell, args: { ...shell.args, operation: 'sort; ls' } },
    { ...shell, name: 'linux_python', args: { operation: 'sum', input: 'import os' } },
  ]) expect((await runLinux(storageKey, call, signal)).error).toBe(true)
  expect(native.run).not.toHaveBeenCalled()
  expect(z.toJSONSchema(linuxToolDefinitions.linux_shell[1], { target: 'draft-7' })).toMatchObject({ additionalProperties: false })
  native.run.mockResolvedValueOnce({ text: 'a\nb\n' })
  expect(await runLinux(storageKey, shell, signal)).toEqual({ text: 'a\nb\n' })
  expect(native.run).toHaveBeenCalledWith({
    server: 'https://example.test', serverId: 'instance', userId: 'alice', requestId: expect.any(String),
    tool: 'linux_shell', ...shell.args,
  })
  native.run.mockRejectedValueOnce({ code: 'DENIED' })
  expect((await runLinux(storageKey, shell, signal)).error).toBe(true)
  native.status.mockResolvedValue(off)
  expect((await runLinux(storageKey, shell, signal)).error).toBe(true)
  expect(native.run).toHaveBeenCalledTimes(2)
})

test('lease cancellation stops the exact request and discards a late result', async () => {
  const controller = new AbortController()
  let finish!: (value: { text: string }) => void
  native.run.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const pending = runLinux(storageKey, shell, controller.signal)
  await waitFor(() => expect(native.run).toHaveBeenCalledOnce())
  controller.abort()
  expect(native.cancel).toHaveBeenCalledWith(expect.objectContaining({ requestId: native.run.mock.calls[0][0].requestId }))
  finish({ text: 'stale' })
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
})

test('space and scope appear before enabling, and an agent needs approval to change it', async () => {
  native.status.mockResolvedValue(off)
  native.enable.mockResolvedValue(ready)
  const changed = vi.fn()
  render(<LinuxSettings storageKey={storageKey} onChange={changed} />)
  await screen.findByRole('button', { name: '启用 Linux' })
  screen.getByText(/16 MiB/)
  screen.getByText(/逐次确认/)
  const press = (ref: string) => agent.act({ steps: [{ ref, action: 'press' }] })
  expect((await press('启用 Linux')).ok).toBe(false)
  expect(native.enable).not.toHaveBeenCalled()
  approved = true
  await act(async () => { expect((await press('启用 Linux')).ok).toBe(true) })
  await waitFor(() => expect(changed).toHaveBeenCalledWith(['linux_shell', 'linux_python']))
  fireEvent.click(screen.getByRole('button', { name: '停止任务' }))
  expect(native.cancel).toHaveBeenCalledWith({ server: 'https://example.test', serverId: 'instance', userId: 'alice' })
  approved = false
  expect((await press('停用并释放空间')).ok).toBe(false)
  expect(native.disable).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '停用并释放空间' }))
  await waitFor(() => expect(changed).toHaveBeenLastCalledWith([]))
  expect(native.disable).toHaveBeenCalledOnce()
})

test('low space offers a retry and no activation until the check passes', async () => {
  native.status.mockResolvedValueOnce({ ...off, reason: 'low_storage', availableBytes: 0 }).mockResolvedValue(off)
  render(<LinuxSettings storageKey={storageKey} onChange={vi.fn()} />)
  const retry = await screen.findByRole('button', { name: '重新检查' })
  expect(screen.queryByRole('button', { name: '启用 Linux' })).toBeNull()
  fireEvent.click(retry)
  await screen.findByRole('button', { name: '启用 Linux' })
})
