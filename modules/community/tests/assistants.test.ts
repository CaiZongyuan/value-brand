import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Hono } from 'hono'
import { jsonPost } from '../../../packages/contracts/index.ts'
import type { AppEnv, Run } from '../../../packages/contracts/server.ts'
import { createAgent } from '../../../packages/agent/index.ts'
import { contextFor } from '../../../packages/agent/context.ts'
import { createCommunity } from '../index.ts'
import type { AssistantOverview, AssistantTemplate, ModelUsage } from '../model.ts'
import { fixture } from './fixture.ts'

let env: ReturnType<typeof fixture>
beforeEach(() => { env = fixture() })
afterEach(() => {
  env.db.close()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
const path = '/admin/assistants'
const template: AssistantTemplate = {
  scope: 'default', target: '', version: 0, assistant: '小雅', tone: '简短', instructions: '附上日期', groups: [],
}
async function save(values: Partial<AssistantTemplate> = {}) {
  const response = await env.request('lin', path, { ...template, ...values })
  expect(response.status).toBe(200)
}
const overview = async (): Promise<AssistantOverview[]> => (await env.request('lin', path)).json()
const usage = async (): Promise<ModelUsage[]> => (await env.request('lin', '/admin/usage')).json()
const dashboard = async () => (await env.app.request('/api/personal')).json()
const command = (body: object) => env.app.request('/api/personal', jsonPost({ requestId: crypto.randomUUID(), ...body }))
function run(id: string): Run {
  return {
    id, conversationId: 'room', requester: env.getUser('an'), scope: 'private', history: [], audienceVersion: 1,
    agent: { kind: 'agent', id: 'agent:an', name: 'Vivian', ownerId: 'an' },
    source: { id: 'msg-' + id, conversationId: 'room', seq: 1, version: 1, mentions: [], createdAt: 1,
      text: '私人消息', status: 'sent', sender: { kind: 'human', id: 'an', name: '安然' } },
  }
}

test('逐字段继承、按顺序选择分组并保留原权益范围，清空配置恢复继承', async () => {
  await save()
  await save({ scope: 'group', target: '雅集会员', assistant: '', tone: '亲切', instructions: '' })
  await save({ scope: 'group', target: '书友', assistant: '', tone: '严谨', instructions: '' })
  const user = { scope: 'user', target: 'an', assistant: '安安', tone: '', instructions: '' } as const
  await save({ ...user, groups: ['书友', '雅集会员'] })
  expect((await dashboard()).profile).toMatchObject({ assistant: '安安', tone: '严谨', instructions: '附上日期' })
  expect((await overview()).find(item => item.label === '安然')?.sources).toEqual({
    assistant: '个人配置', tone: '分组 · 书友', instructions: '社群默认',
  })
  await save({ ...user, groups: ['雅集会员', '书友'], version: 1, assistant: '' })
  await env.request('lin', '/admin/members/an', { groupName: '访客', advisorId: 'lin', version: 0 })
  expect((await dashboard()).profile).toMatchObject({ assistant: '小雅', tone: '亲切' })
  expect(await (await env.request('an')).text()).not.toContain('开幕前的私人预览')
  await save({ ...user, groups: [], version: 2, assistant: '' })
  expect((await dashboard()).profile.tone).toBe('简短')
  expect(env.services.personal.profile(env.getUser('xia')).tone).toBe('亲切')
  await save({ assistant: '  ', tone: '', instructions: '', version: 1 })
  expect((await dashboard()).profile).toMatchObject({ assistant: 'Fio', tone: '温和、简洁', instructions: '' })
})

test('只保存本人修改的字段，模板更新防止陈旧表单覆盖，管理员和群聊不得读取偏好或记忆', async () => {
  await save()
  const { profile, notifications, version } = await dashboard()
  const settings = { action: 'settings', version, profile: { ...profile, instructions: '私人叮嘱', autoMemory: false }, notifications }
  expect((await command(settings)).status).toBe(200)
  expect((await command({ action: 'memory', text: '我喜欢小剧场' })).status).toBe(200)
  const draft = await dashboard()
  await save({ version: 1, assistant: '阿梅', tone: '多用短句' })
  expect((await command({ ...settings, version: draft.version })).status).toBe(409)
  const current = await dashboard()
  expect(current.profile).toMatchObject({ assistant: '阿梅', tone: '多用短句', instructions: '私人叮嘱', autoMemory: false })
  expect(current.memories).toEqual(draft.memories)
  const admin = await overview()
  expect(admin.find(item => item.label === '安然')?.sources.instructions).toBe('个人偏好')
  expect(JSON.stringify(admin)).not.toMatch(/私人叮嘱|小剧场|example.test/)
  const input = run('private')
  const personal = contextFor(env.services, input).instructions
  expect(personal).toContain('你是阿梅')
  expect(personal).toContain('多用短句')
  expect(personal).toContain('私人叮嘱')
  expect(personal).toContain('小剧场')
  expect(personal).not.toContain('语气温和简洁')
  expect(contextFor(env.services, { ...input, scope: 'group' }).instructions).not.toMatch(/多用短句|私人叮嘱|小剧场/)
  env.module.close()
  expect((await dashboard()).profile).toMatchObject({ assistant: 'Fio', instructions: '私人叮嘱' })
  env.services.communityModule = createCommunity(new Hono<AppEnv>(), env.services)
  expect((await dashboard()).profile).toEqual(current.profile)
})

test('旧默认名跟随 Fioly 升级，明确选择的 Vivian 继续生效', async () => {
  const { profile, notifications } = await dashboard()
  const legacy = { profile: { ...profile, assistant: 'Vivian' }, notifications, version: 2 }
  const persist = env.db.prepare("INSERT OR REPLACE INTO personal_entries VALUES ('an','settings','an',?)")
  persist.run(JSON.stringify(legacy))
  expect((await dashboard()).profile.assistant).toBe('Fio')
  persist.run(JSON.stringify({ ...legacy, customized: ['assistant'] }))
  expect((await dashboard()).profile.assistant).toBe('Vivian')
})

test('旧设置保留非默认字段，个人定制与模板暂时相同也不会丢失', async () => {
  const original = await dashboard()
  const originalProfile = { assistant: 'Fio', nickname: '安然', tone: '温和、简洁', instructions: '', autoMemory: true }
  expect(contextFor(env.services, run('original')).instructions).toContain(JSON.stringify(originalProfile))
  const legacy = { profile: { ...original.profile, assistant: '小雅' }, notifications: original.notifications, version: 2 }
  env.db.prepare("INSERT INTO personal_entries VALUES ('an','settings','an',?)").run(JSON.stringify(legacy))
  await save()
  const profile = { ...(await dashboard()).profile, nickname: '安女士' }
  expect((await env.app.request('/api/profile', jsonPost(profile))).status).toBe(200)
  await save({ version: 1, assistant: '依依', tone: '轻快' })
  expect((await dashboard()).profile).toMatchObject({ assistant: '小雅', nickname: '安女士', tone: '轻快' })
  expect(env.services.personal.profile(env.getUser('xia')).assistant).toBe('依依')
})

test('管理接口重新核权，校验目标、范围和并发版本，空白实例不装配', async () => {
  expect((await env.request('an', path, template)).status).toBe(403)
  for (const input of [{ scope: 'user', target: 'unknown' }, { groups: ['多余'] }, { target: '错误' },
    { scope: 'group', target: '' }, { scope: 'user', target: 'an', groups: ['A', 'A'] },
    { assistant: 'a'.repeat(61) }, { autoMemory: false }]) {
    expect((await env.request('lin', path, { ...template, ...input })).status).toBe(400)
  }
  await save()
  expect((await env.request('lin', path, template)).status).toBe(409)
  env.getUser('lin').role = 'user'
  expect((await env.request('lin', path)).status).toBe(403)
  expect((await env.request('lin', '/admin/usage')).status).toBe(403)
  const blank = fixture(false)
  expect((await blank.request('lin', path)).status).toBe(404)
  expect((await blank.request('lin', '/admin/usage')).status).toBe(404)
  expect(blank.services.personal.profile(blank.getUser('an')).assistant).toBe('Fio')
  blank.db.close()
})

function response(delta: object, finish_reason: string, input: number, output: number) {
  const event = { id: 'completion', choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } }
  return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
}

test('从 Pi 读取多轮与失败用量，重放去重，汇总排除原文、错误和未定价费用', async () => {
  vi.stubEnv('MODEL_PROVIDER', 'openai')
  vi.stubEnv('MODEL_BASE_URL', 'http://127.0.0.1:9999/v1')
  vi.stubEnv('MODEL_ID', 'test-local')
  vi.stubEnv('MODEL_API_KEY', '')
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ tool_calls: [{ index: 0, type: 'function', id: 'c1',
      function: { name: 'community_events', arguments: '{}' } }] }, 'tool_calls', 5, 2))
    .mockResolvedValueOnce(response({ content: '私人回答' }, 'stop', 12, 3))
    .mockResolvedValueOnce(response({ content: '截断的回答' }, 'length', 10, 4))
    .mockResolvedValueOnce(new Response('私人错误详情', { status: 401 }))
    .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')))
    }))
  vi.stubGlobal('fetch', request)
  const dir = mkdtempDisposableSync(join(import.meta.dirname, '.agent-'))
  env.services.dir = dir.path
  const agent = createAgent(env.services)
  const ask = (id: string) => agent.respond(run(id), () => {}, new AbortController().signal)
  try {
    expect(await ask('success')).toBe('私人回答')
    expect(await ask('success')).toBe('私人回答')
    await expect(ask('length')).rejects.toMatchObject({ status: 422 })
    await expect(ask('failure')).rejects.toMatchObject({ status: 502 })
    const cancel = new AbortController()
    const pending = agent.respond(run('stop'), () => {}, cancel.signal)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5))
    cancel.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(await usage()).toEqual([{
      model: 'openai/test-local', succeeded: 1, failed: 2, stopped: 1,
      metered: 2, inputTokens: 27, outputTokens: 9, totalTokens: 36, cost: null,
    }])
    expect(JSON.stringify(env.db.prepare('SELECT * FROM community_usage').all())).not.toMatch(/私人|回答|room|example.test/)
    expect((await env.request('an', '/admin/usage')).status).toBe(403)
    env.db.exec('UPDATE community_usage SET finishedAt=0')
    expect(await usage()).toEqual([])
  } finally {
    await agent.close()
    dir.remove()
  }
})
