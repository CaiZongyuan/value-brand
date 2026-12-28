import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createApplication } from '../apps/server/application.ts'
import type { Message, User } from '../packages/contracts/index.ts'

const instances: Awaited<ReturnType<typeof createApplication>>[] = []
const paths: string[] = []
async function launch(modules: string) {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('MODULES', modules)
  vi.stubEnv('MODEL_PROVIDER', 'development')
  vi.stubEnv('MODEL_ID', '')
  vi.stubEnv('CENTRIFUGO_API_KEY', '')
  vi.stubEnv('BETTER_AUTH_SECRET', '')
  const folder = mkdtempSync(join(tmpdir(), 'vivian-test-'))
  paths.push(folder)
  const instance = await createApplication(folder)
  instances.push(instance)
  return instance.app
}
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close()
  for (const folder of paths.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  vi.unstubAllEnvs()
})
async function signIn(app: Awaited<ReturnType<typeof launch>>, name: string) {
  const response = await app.request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: name + '@example.test', password: '123qwe' }),
  })
  expect(response.status).toBe(200)
  const { user, token } = (await response.json()) as { user: User; token: string }
  const headers = { Authorization: 'Bearer ' + token, 'X-Expected-User': user.id }
  const send = (path: string, body?: object) =>
    app.request(
      '/api/' + path,
      body
        ? {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        : { headers },
    )
  return { user, send, headers }
}

test('each server owns its credentials and its optional business module', async () => {
  const blank = await launch('empty')
  const community = await launch('community')
  const a = await signIn(blank, 'user1')
  const b = await signIn(community, 'user1')
  expect(a.user.id).not.toBe(b.user.id)
  expect((await a.send('community')).status).toBe(404)
  expect((await b.send('community')).status).toBe(200)
  expect((await blank.request('/api/me', { headers: b.headers })).status).toBe(401)
  expect(
    (await community.request('/api/me', { headers: { ...b.headers, 'X-Expected-User': a.user.id } })).status,
  ).toBe(401)
  expect((await a.send('conversations', { kind: 'main' })).status).toBe(200)
  expect(await (await a.send('participants')).text()).not.toContain('agent:events')
})

test('repeated submission runs one Pi turn, administrator sees only confirmed handoff', async () => {
  const app = await launch('community')
  const owner = await signIn(app, 'user1')
  const advisor = await signIn(app, 'admin')
  const { id } = (await (await owner.send('conversations', { kind: 'main' })).json()) as { id: string }
  const path = 'conversations/' + id + '/messages'
  const draft = { text: '请记住我偏爱下午场', clientMessageId: 'first' }
  const sent = await Promise.all([owner.send(path, draft), owner.send(path, draft)])
  expect(sent.map((r) => r.status)).toEqual([200, 200])
  await vi.waitFor(
    async () => {
      const rows = (await (await owner.send(path)).json()) as Message[]
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({ status: 'sent', sender: { kind: 'agent' } })
    },
    { timeout: 8000 },
  )
  const body = {
    id: crypto.randomUUID(),
    summary: '请安排三人导览',
    confirmed: true,
    advisorId: advisor.user.id,
    quotes: [],
    attachments: [],
  }
  expect((await owner.send('community/requests', body)).status).toBe(200)
  expect((await owner.send('community/requests', body)).status).toBe(200)
  expect((await advisor.send(path)).status).toBe(403)
  const dashboard = (await (await advisor.send('community/admin')).json()) as { tickets: { summary: string }[] }
  expect(dashboard.tickets).toHaveLength(1)
  expect(dashboard.tickets[0].summary).toBe(body.summary)
  expect(JSON.stringify(dashboard)).not.toContain('偏爱下午场')
})
