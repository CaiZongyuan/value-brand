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
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('前台宿主在设备登记后声明查价能力，响应唤醒，后台停领，回前台接续', async () => {
  const storageKey = 'server:instance:alice'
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
  const view: ViewProps = {
    api, user: { id: 'alice', email: 'alice@example.test', role: 'user', name: 'Alice' },
    profile: { assistant: 'Vivian', nickname: '', tone: '', instructions: '', autoMemory: false },
    community: false, revision: 0, refresh: vi.fn(), toast: vi.fn(), openRoom: vi.fn(), writeCalendar: vi.fn(),
  }
  const screen = (signal: number) => createElement(DeviceProvider, { storageKey, view, signal, supportsLocalOnly: true, children: null })
  const page = render(screen(0))
  await waitFor(() => expect(claims).toEqual([{ deviceId, capability }]))
  page.rerender(screen(1))
  await waitFor(() => expect(results).toEqual([{ ...job, result: { price: 359 } }]))
  hidden = true
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  page.rerender(screen(2))
  expect(claims).toHaveLength(2)
  hidden = false
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await waitFor(() => expect(claims).toHaveLength(3))
  expect(fetch).toHaveBeenCalledOnce()
})
