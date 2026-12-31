// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, ViewProps } from '../contracts/index.ts'
import { capability, devicePath } from '../light-apps/watches/contract.ts'
import { DeviceProvider } from './index.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const storageKey = 'server:instance:alice'

function mount(api: Api) {
  const view: ViewProps = {
    api, user: { id: 'alice', email: 'alice@example.test', role: 'user', name: 'Alice' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    community: false, revision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  const screen = (signal: number) => createElement(DeviceProvider, { storageKey, view, signal, supportsLocalOnly: true, children: null })
  const page = render(screen(0))
  return (signal: number) => page.rerender(screen(signal))
}

test('前台宿主在设备登记后声明查价能力，响应唤醒，后台停领，回前台接续', async () => {
  localStorage.setItem('vb-device:' + storageKey, 'on')
  const deviceId = crypto.randomUUID()
  const job = { deviceId, id: crypto.randomUUID(), token: crypto.randomUUID(), runId: crypto.randomUUID(), version: 1 }
  const claims: unknown[] = []
  const results: unknown[] = []
  let hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  const fetch = vi.fn(async () => Response.json({ price: 359, currency: 'CNY' }))
  vi.stubGlobal('fetch', fetch)
  const api: Api = async <T>(path: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body))
    if (path === '/api/devices/register') return { ...request, id: deviceId, online: true } as T
    if (path === devicePath + '/claim') {
      claims.push(request)
      return { job: claims.length === 2 ? job : null } as T
    }
    if (path === devicePath + '/begin') return {
      source: { url: 'https://rates.example.com/room/1', field: 'price', currency: 'CNY' }, remainingMs: 60000,
    } as T
    if (path === devicePath + '/result') results.push(request)
    return { job: null } as T
  }
  const wake = mount(api)
  await waitFor(() => expect(claims).toEqual([{ deviceId, capability }]))
  wake(1)
  await waitFor(() => expect(results).toEqual([{ ...job, result: { price: 359 } }]))
  hidden = true
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  wake(2)
  expect(claims).toHaveLength(2)
  hidden = false
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await waitFor(() => expect(claims).toHaveLength(3))
  expect(fetch).toHaveBeenCalledOnce()
})

const key = 'vb-device:' + storageKey
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function changeMode(mode: string) {
  act(() => {
    localStorage.setItem(key, mode)
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: mode, storageArea: localStorage }))
  })
}

function lockOwner(onBegin?: () => void) {
  vi.useFakeTimers()
  localStorage.setItem(key, 'on')
  const lock = vi.fn(async (_name, _options, acquired) => acquired())
  vi.stubGlobal('navigator', { locks: { request: lock } })
  const fetch = vi.fn(async () => Response.json({ price: 359, currency: 'CNY' }))
  vi.stubGlobal('fetch', fetch)
  const deviceId = crypto.randomUUID()
  const paths: string[] = []
  const registrations: unknown[] = []
  const api: Api = async <T>(path: string, init?: RequestInit) => {
    paths.push(path)
    if (path === '/api/devices/register') {
      const registration = JSON.parse(String(init?.body))
      registrations.push(registration)
      return { ...registration, id: deviceId, online: true } as T
    }
    if (path === devicePath + '/claim') return { job: {
      id: crypto.randomUUID(), deviceId, token: crypto.randomUUID(), runId: crypto.randomUUID(), version: 1,
    } } as T
    if (path === devicePath + '/begin') {
      onBegin?.()
      return { source: { url: 'https://rates.example.com/room/1', field: 'price', currency: 'CNY' }, remainingMs: 60000 } as T
    }
    return { job: null } as T
  }
  return { wake: mount(api), lock, fetch, deviceId, paths, registrations }
}

test('另一窗口关闭本机执行后，持锁窗口撤销查价授权，唤醒和轮询都停止领取', async () => {
  const { wake, lock, fetch, deviceId, paths, registrations } = lockOwner()
  await advance(1)
  expect(lock).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
  paths.length = 0
  fetch.mockClear()
  changeMode('off')
  wake(1)
  await advance(25000)
  expect({ claims: paths.filter(path => path.endsWith('/claim')), requests: fetch.mock.calls.length })
    .toEqual({ claims: [], requests: 0 })
  expect(paths).toContain(devicePath + '/disable')
  expect(paths).toContain('/api/devices/' + deviceId + '/offline')
  changeMode('local')
  await advance(1)
  expect(registrations.at(-1)).toMatchObject({ localOnly: true })
  expect(fetch).toHaveBeenCalledOnce()
})

test('查价开始回包早于跨窗口设置事件时，按当前开关拦截外发和下一次领取', async () => {
  const { wake, paths, fetch } = lockOwner(() => localStorage.setItem(key, 'off'))
  await advance(1)
  expect(paths.at(-1)).toBe(devicePath + '/begin')
  wake(1)
  await advance(1)
  expect(paths.filter(path => path.endsWith('/claim'))).toHaveLength(2)
  expect(fetch).not.toHaveBeenCalled()
})
