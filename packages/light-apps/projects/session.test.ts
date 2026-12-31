// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, ProjectCall } from './contract'
import { createProjectData } from './data'
import * as functions from './functions'
import { applicationCalls } from './operations'
import { emptyProject, openSession, stopProjectJobs } from './session'
import { getProject, saveProject, exportProject } from './store'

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
  vi.restoreAllMocks()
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

test('published functions run locally with per-call consent and isolated durable state even offline', async () => {
  const base = emptyProject('web', '')
  const script = 'function handle(input,db){ return db.n = (db.n || 0) + input }'
  base.draft.functions = { count: 'counter.js', other: 'counter.js' }
  base.draft.files['counter.js'] = script
  const version = { number: 1, createdAt: Date.now(), project: base.draft, lock: {} }
  const saved = await saveProject(scope, { ...base, versions: [version] })
  const api = vi.fn()
  const approve = vi.fn().mockRejectedValueOnce(new Error('declined')).mockResolvedValue(undefined)
  const run = vi.spyOn(functions, 'runLocalFunction').mockImplementation(async (_, input, db) => {
    const n = Number(db.n ?? 0) + Number(input)
    return { result: n, db: { n } }
  })
  const review = { modal: undefined, approve, plugin: vi.fn() }
  const signal = new AbortController().signal
  const call = applicationCalls({ scope, api, serverFunctions: true, server: 'https://test.invalid' }, saved.id, version, review, signal)
  const request: ProjectCall = { op: 'server', args: ['count', 2] }
  await expect(call({ op: 'server', args: ['unknown', 0] })).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  await expect(call(request)).rejects.toThrow('declined')
  expect(run).not.toHaveBeenCalled()
  await expect(call(request)).resolves.toBe(2)
  expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ source: script, content: '2' }), signal)
  const offline = applicationCalls({ scope }, saved.id, version, review, signal)
  await expect(offline(request)).resolves.toBe(4)
  await expect(offline({ op: 'server', args: ['other', 7] })).resolves.toBe(7)
  expect(await offline({ op: 'state.get', args: [] })).toEqual({})
  expect(JSON.parse(await exportProject(scope, saved)).data.functions).toEqual({ count: { n: 4 }, other: { n: 7 } })
  run.mockImplementationOnce(async () => {
    await saveProject(scope, { ...saved, versions: [version, { ...version, number: 2 }] })
    return { db: { n: 99 }, result: 99 }
  })
  await expect(call(request)).rejects.toThrow()
  await expect(call(request)).rejects.toThrow()
  expect(run).toHaveBeenCalledTimes(4)
  const next = await getProject(scope, saved.id)
  expect(JSON.parse(await exportProject(scope, next!)).data.functions.count).toEqual({ n: 4 })
  expect(api).not.toHaveBeenCalled()
})
