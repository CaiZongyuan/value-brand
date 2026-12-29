import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createApplication } from '../apps/server/application.ts'
import type { Message, User } from '../packages/contracts/index.ts'
import type { ConversationInsights, RunInsights } from '../packages/contracts/agent.ts'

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

test('an older private reply recovers only verified Pi request bodies, without re-executing it', async () => {
  const app = await launch('empty')
  const owner = await signIn(app, 'user1')
  const admin = await signIn(app, 'admin')
  const { id } = await (await owner.send('conversations', { kind: 'main' })).json() as { id: string }
  const root = 'conversations/' + id
  await owner.send(root + '/messages', { text: '周日去看展', clientMessageId: 'legacy-1' })
  const runId = await vi.waitFor(async () => {
    const messages = await (await owner.send(root + '/messages')).json() as Message[]
    expect(messages[1]).toMatchObject({ status: 'sent', runId: expect.any(String) })
    return messages[1].runId!
  }, { timeout: 8000 })
  const path = 'agent/runs/' + runId + '?content=1'
  const detail = async () => await (await owner.send(path)).json() as RunInsights
  const original = await detail()
  expect(original.rounds![0].items![0].body).toContain('list_my_groups')
  expect((await admin.send(path)).status).toBe(404)
  const db = instances[0].services.db
  db.prepare('DELETE FROM agent_round_content WHERE runId=?').run(runId)
  db.prepare('UPDATE agent_runs SET progress=json_remove(progress,?) WHERE runId=?').run('$.rounds', runId)
  const restored = await detail()
  expect(restored.rounds![0].items).toEqual(original.rounds![0].items)
  expect(restored.rounds![0].response).toEqual(original.rounds![0].response)
  expect(await (await owner.send(root + '/insights?thinking=1')).text()).not.toMatch(/周日去看展|"body"|"items"/)
  db.prepare('UPDATE agent_model_calls SET turn=? WHERE runId=?').run('mismatch', runId)
  expect((await detail()).rounds).toBeUndefined()
  expect(await (await owner.send(root + '/messages')).json()).toHaveLength(2)
})

test('run history is paginated, requester-only and bounded by the current group membership', async () => {
  const app = await launch('community')
  const owner = await signIn(app, 'admin')
  const member = await signIn(app, 'user1')
  const assistant = 'agent:' + owner.user.id
  const memberIds = [member.user.id]
  const group = await owner.send('conversations', { kind: 'group', delegateId: assistant, memberIds })
  const { id } = await group.json() as { id: string }
  const room = 'conversations/' + id
  const insights = room + '/insights'
  async function joinGroup() {
    const invites = await (await member.send('invitations')).json() as { id: string; conversationId: string }[]
    const invite = invites.find(row => row.conversationId === id)!
    expect((await member.send('invitations/' + invite.id, { accept: true })).status).toBe(200)
  }
  await joinGroup()
  for (const clientMessageId of ['first', 'second']) {
    const sent = await member.send(room + '/messages', { clientMessageId, text: '隐藏的测试输入', mentions: [assistant] })
    expect(sent.status).toBe(200)
    await vi.waitFor(async () => {
      const messages = await (await member.send(room + '/messages')).json() as Message[]
      expect(messages.at(-1)).toMatchObject({ status: 'sent', sender: { id: assistant } })
    }, { timeout: 8000 })
  }
  expect((await member.send(insights + '?limit=49')).status).toBe(400)
  const page = await (await member.send(insights + '?limit=1')).json() as ConversationInsights
  expect(page.more).toBe(true)
  expect(page.runs).toHaveLength(1)
  expect(JSON.stringify(page)).not.toMatch(/隐藏的测试输入|"items"|"systemPrompt"/)
  const latest = page.runs[0]
  const prior = await (await member.send(insights + '?before=' + latest.replySeq)).json() as ConversationInsights
  expect(prior.more).toBe(false)
  expect(prior.runs).toHaveLength(1)
  expect(prior.runs[0].replySeq).toBeLessThan(latest.replySeq)
  const detail = 'agent/runs/' + latest.runId
  expect(await (await member.send(detail + '?content=1')).text()).not.toMatch(/隐藏的测试输入|"body"|"thinkingText"/)
  expect((await member.send(detail)).status).toBe(200)
  expect((await owner.send(detail)).status).toBe(404)
  expect(await (await owner.send(insights)).json()).toEqual({ runs: [], more: false })
  expect((await member.send(room + '/leave', {})).status).toBe(200)
  expect((await member.send(insights)).status).toBe(403)
  expect((await member.send(detail)).status).toBe(404)
  expect((await owner.send(room + '/invite', { memberIds })).status).toBe(200)
  await joinGroup()
  expect(await (await member.send(insights)).json()).toEqual({ runs: [], more: false })
  expect((await member.send(detail)).status).toBe(404)
})
