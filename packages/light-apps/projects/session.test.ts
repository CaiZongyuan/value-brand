// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, ProjectCall } from './contract'
import { createProjectData } from './data'
import { applicationCalls } from './operations'
import { emptyProject, openSession, stopProjectJobs } from './session'
import { getProject, saveProject } from './store'

const scope = 'demo:alice'
const approve = vi.fn(async () => {})
const source = '<!doctype html><html><title>Demo</title><main>test</main></html>'
const check = vi.hoisted(() => vi.fn(async (project: Project) => ({project, build:{html:project.files[project.entry],lock:{}}, overview:'OK'})))
vi.mock('./runner', async original => ({ ...await original<typeof import('./runner')>(), checkProject: check }))

beforeEach(() => {
  vi.stubGlobal('indexedDB', undefined)
  vi.stubGlobal('BroadcastChannel', undefined)
})
afterEach(() => {
  stopProjectJobs(scope)
  localStorage.clear()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

test('a running development topic is reattached and publication preserves files and application data across versions', async () => {
  const record = emptyProject('web', 'Build a demo')
  const editor = openSession(scope, record)
  const model = vi.fn(async () => source)
  const job = editor.run(approve, { model })
  expect(openSession(scope,record)).toBe(editor)
  await job
  expect(editor.read().record.turns[0].status).toBe('ready')
  const first = await editor.publish()
  expect(first?.versions[0].project.files['index.html']).toBe(source)
  const data = createProjectData(scope, record.id, false)
  await data({ op:'files.write', args:['private.txt','Private notes'] })
  await data({ op:'db.put', args:['entries','private','Stored amount'] })
  editor.write('Change the label')
  const revision = vi.fn(async (_prompt:string) => source.replace('test', 'changed'))
  await editor.run(approve,{ model:revision })
  expect(revision.mock.calls[0][0]).not.toMatch(/Private notes|Stored amount/)
  const second = await editor.publish()
  expect(second?.versions.map(v=>v.number)).toEqual([1,2])
  editor.edit(first!.draft)
  await editor.run(approve)
  const third = await editor.publish()
  expect(third?.versions.at(-1)?.number).toBe(3)
  expect(third?.draft.files['index.html']).toBe(source)
  expect(await data({op:'files.read',args:['private.txt']})).toBe('Private notes')
  expect(await data({op:'db.get',args:['entries','private']})).toBe('Stored amount')
})

test('reopening a local draft restores preview without a new message, first save keeps only the interactive trial', async () => {
  const editor = openSession(scope, emptyProject('web', 'Build a demo'))
  const model = vi.fn(async () => source)
  await editor.run(approve, { model })
  const original = editor.read().record
  const restored = openSession(scope, (await getProject(scope, original.id))!)
  await restored.reopenPreview(approve, new AbortController().signal)
  expect(restored.read().checked?.build.html).toBe(source)
  expect(restored.read().record.turns).toEqual(original.turns)
  expect(model).toHaveBeenCalledOnce()
  const trial = { state: { minutes: 30 }, tables: {}, files: {} }
  restored.write('这个应用怎么用？')
  const ask = vi.fn(async (_message: string) => '先添加一个动作。')
  await restored.run(approve, { model, ask })
  expect(ask.mock.calls[0][0]).toContain('这个应用怎么用？')
  expect(ask.mock.calls[0][0]).not.toContain('minutes')
  expect(model).toHaveBeenCalledOnce()
  const saved = await restored.publish(trial)
  expect(saved?.versions).toHaveLength(1)
  expect(saved?.turns[0].version).toBe(1)
  expect(saved?.turns[1].answer).toBe('先添加一个动作。')
  expect(saved?.turns[1].version).toBeUndefined()
  const data = createProjectData(scope, original.id, false)
  expect(await data({op:'state.get', args:[]})).toEqual(trial.state)
  await data({op:'state.set', args:[{ minutes: 45 }]})
  restored.write('Change the title')
  await restored.run(approve, { model: async () => source.replace('Demo', 'Fitness') })
  expect((await restored.publish(trial))?.versions).toHaveLength(2)
  expect(await data({op:'state.get', args:[]})).toEqual({ minutes: 45 })
})

test('failed checks and cancellation cannot replace a published version or consume a second late response', async () => {
  const record = emptyProject('web','Build a demo')
  const editor = openSession(scope,record)
  await editor.run(approve,{model:async()=>source})
  await editor.publish()
  editor.write('An improvement')
  check.mockRejectedValueOnce(new Error('invalid')).mockRejectedValueOnce(new Error('invalid again'))
  await editor.run(approve,{model:async()=>source.replace('test','bad')})
  expect(editor.read().record.draft.files['index.html']).toBe(source)
  expect(editor.read().record.turns.at(-1)?.status).toBe('failed')
  let finish!: (text: string) => void
  const reply = new Promise<string>(resolve => { finish = resolve })
  const slow = vi.fn(() => reply)
  const job = editor.run(approve,{model:slow})
  await vi.waitFor(()=>expect(slow).toHaveBeenCalledOnce())
  stopProjectJobs(scope)
  finish(source.replace('test','late'))
  await job
  const restored = await getProject(scope, record.id)
  expect(restored?.versions).toHaveLength(1)
  expect(restored?.turns.at(-1)?.status).toBe('stopped')
  expect(restored?.draft.files['index.html']).toBe(source)
})

test('only the approved declared function goes to the logged-in instance and revoked versions cannot execute', async () => {
  const base = emptyProject('web','')
  const script = 'function handle(input,db){return input}'
  base.draft.functions = { count: 'server.js' }
  base.draft.files['server.js'] = script
  const version = { number: 1, createdAt: Date.now(), project: base.draft, lock: {} }
  const saved = await saveProject(scope,{...base,versions:[version]})
  const api = vi.fn().mockResolvedValue({result:42})
  const approve = vi.fn().mockRejectedValueOnce(new Error('declined')).mockResolvedValue(undefined)
  const call = applicationCalls({scope,api,serverFunctions:true,server:'https://test.invalid'},saved.id,version,
    {modal:undefined,approve,plugin:vi.fn()},new AbortController().signal)
  const request: ProjectCall = {op:'server',args:['count',42]}
  await expect(call({op:'server',args:['unknown',0]})).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  await expect(call(request)).rejects.toThrow('declined')
  expect(api).not.toHaveBeenCalled()
  await expect(call(request)).resolves.toBe(42)
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({projectId:saved.id,name:'count',input:42,source:script,requestId:expect.any(String)})
  await saveProject(scope,{...saved,versions:[version,{...version,number:2}]})
  await expect(call(request)).rejects.toThrow()
  expect(api).toHaveBeenCalledOnce()
})
