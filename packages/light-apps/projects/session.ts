import { t } from '../../ui/i18n'
import { newId } from '../widgets/store'
import { answerAppQuestion, asksAboutApp } from '../app-chat'
import type { WidgetModel } from '../widgets/types'
import { projectLimits, type PackageLock, type Project, type ProjectData, type ProjectKind, type ProjectRecord, type ProjectTurn, type ProjectVersion } from './contract'
import { parseData } from './data'
import { developProject, failureText } from './developer'
import type { Approve, CheckedProject } from './review'
import { accessTrial, getProject, ProjectConflict, saveProject } from './store'

const entries = { web: 'index.html', react: 'src/main.tsx', plugin: 'plugin.js' }
const starters = {
  web: '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>',
  react: 'import React from "react"\nimport { createRoot } from "react-dom/client"\ncreateRoot(document.getElementById("root")!).render(<main />)',
  plugin: 'function handle(input, db) {\n  return input\n}',
}

export function emptyProject(kind: ProjectKind, prompt: string): ProjectRecord {
  const entry = entries[kind]
  const title = prompt.trim().slice(0, 40) || t('新应用', 'New app')
  return {
    id: newId(), revision: 0, updatedAt: Date.now(), prompt, versions: [], turns: [],
    draft: { format: 1, kind, title, entry, files: { [entry]: starters[kind] }, dependencies: {}, functions: {}, tests: [] },
  }
}

export function isStarter(project: Project) {
  return project.files[project.entry] === starters[project.kind] && Object.keys(project.files).length === 1 &&
    !Object.keys(project.dependencies).length && !Object.keys(project.functions).length && !project.tests.length
}

type State = {
  record: ProjectRecord
  checked?: CheckedProject
  working: boolean
  error?: string
  saving?: boolean
  storageError?: string
}
const active = new Map<string, ProjectSession>()
const getKey = (scope: string, id: string) => JSON.stringify([scope, id])

export function openSession(scope: string, record: ProjectRecord) {
  return active.get(getKey(scope, record.id)) ?? new ProjectSession(scope, record)
}

export function developing(scope: string, id: string) {
  return active.has(getKey(scope, id))
}

export function stopProjectJobs(scope: string) {
  for (const job of active.values()) if (job.scope === scope) job.stop()
}

export class ProjectSession {
  private snapshot: State
  private readonly listeners = new Set<() => void>()
  private readonly key: string
  private task?: AbortController
  private pending = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private dirty = false
  private previousLock?: PackageLock
  private trial: { revision?: number; pending?: ProjectData } = {}
  private storedTrial = this.trial

  constructor(readonly scope: string, record: ProjectRecord) {
    const interrupted = record.turns.at(-1)?.status === 'running'
    if (interrupted) {
      const last = record.turns.at(-1)!
      record = { ...record, prompt: record.prompt || last.request, turns: [...record.turns.slice(0, -1), { ...last, status: 'stopped' }] }
    }
    this.snapshot = { record, working: false }
    this.key = getKey(scope, record.id)
    this.dirty = interrupted || (!record.revision && !!record.prompt)
  }

  read = () => this.snapshot
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private set(patch: Partial<State>) {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }
  private update(patch: Partial<ProjectRecord>, persist = true) {
    if (patch.draft && JSON.stringify(patch.draft) !== JSON.stringify(this.snapshot.record.draft)) this.trial = {}
    this.set({ record: { ...this.snapshot.record, ...patch } })
    if (persist) {
      this.dirty = true
      clearTimeout(this.timer)
      this.timer = setTimeout(() => void this.flush(), 300)
    }
  }
  flush() {
    clearTimeout(this.timer)
    this.pending = this.pending.then(async () => {
      if (this.dirty) {
        this.dirty = false
        try {
          // A source replacement also removes the previous trial. Check for edits from another preview first.
          const trial = this.trial
          const replacing = trial !== this.storedTrial
          const saved = await saveProject(this.scope, this.snapshot.record, undefined, replacing ? this.storedTrial.revision : undefined)
          this.storedTrial = trial
          this.set({ record: { ...this.snapshot.record, revision: saved.revision, updatedAt: saved.updatedAt }, storageError: undefined })
        } catch (error) {
          this.dirty = true
          this.set({ storageError: failureText(error) })
          return
        }
      }
      const trial = this.trial
      const value = trial.pending
      if (!value || this.dirty) return
      try {
        const saved = await accessTrial(this.scope, this.snapshot.record, { revision: trial.revision ?? 0, value })
        trial.revision = saved.revision
        if (trial.pending === value) trial.pending = undefined
        if (this.snapshot.storageError) this.set({ storageError: undefined })
      } catch (error) {
        this.set({ storageError: failureText(error) })
      }
    })
    return this.pending
  }
  saveTrial = (data: ProjectData): void => {
    const { record, saving } = this.snapshot
    if (saving || record.versions.length) return
    try { this.trial.pending = parseData(data) }
    catch { throw new Error(t('试用数据无效或过大。', 'Invalid or oversized preview data.')) }
    if (!record.revision) this.dirty = true
    void this.flush()
  }
  async restoreTrial(): Promise<ProjectData | undefined> {
    if (this.snapshot.record.versions.length) return
    const trial = this.trial
    await this.flush()
    const { record, storageError } = this.snapshot
    if (storageError) throw new Error(storageError)
    if (!record.revision || trial !== this.trial || record.versions.length) return
    const saved = await accessTrial(this.scope, record)
    if (trial !== this.trial || trial.pending || this.snapshot.saving) return
    trial.revision = saved.revision
    return saved.value
  }
  edit(project: Project, lock?: PackageLock) {
    if (this.task || this.snapshot.saving) return
    this.previousLock = lock ?? this.snapshot.checked?.build.lock ?? this.previousLock
    this.set({ checked: undefined, error: undefined })
    this.update({ draft: project })
  }
  write(prompt: string) {
    if (this.task || this.snapshot.saving) return
    this.update({ prompt })
  }
  private progress(next: Partial<ProjectTurn>) {
    const turns = this.snapshot.record.turns
    this.update({ turns: [...turns.slice(0, -1), { ...turns.at(-1)!, ...next }] }, false)
  }
  stop() { this.task?.abort() }

  async reopenPreview(approve: Approve, signal: AbortSignal) {
    const { record, checked } = this.snapshot
    if (this.task || checked || isStarter(record.draft) || record.turns.at(-1)?.status !== 'ready') return
    const { checkProject, matchingLock } = await import('./runner')
    signal.throwIfAborted()
    const result = await checkProject(record.draft, matchingLock(record, record.draft), signal, approve, () => {})
    if (!signal.aborted && !this.task && this.snapshot.record.draft === record.draft) {
      this.set({ checked: { ...result, project: record.draft } })
    }
  }

  async run(approve: Approve, options: { model?: WidgetModel; ask?: WidgetModel; note?: string } = {}) {
    if (this.task || this.snapshot.saving) return
    const { record, checked } = this.snapshot
    const { model } = options
    const request = model ? record.prompt.trim() : options.note ?? t('运行检查', 'Run checks')
    if (!request) return
    const question = model && !isStarter(record.draft) && asksAboutApp(request) && options.ask
    const task = new AbortController()
    const { signal } = task
    this.task = task
    active.set(this.key, this)
    const turn: ProjectTurn = { startedAt: Date.now(), steps: question ? ['ask'] : [], status: 'running', request }
    this.set({ working: true, error: undefined })
    this.update({ prompt: model ? '' : record.prompt, turns: [...record.turns.slice(1 - projectLimits.turns), turn] })
    const step = (text: string) => {
      if (signal.aborted) return
      const last = this.snapshot.record.turns.at(-1)!
      this.progress({ steps: [...last.steps, text.slice(0, 240)].slice(-40) })
    }
    try {
      await this.flush()
      signal.throwIfAborted()
      if (this.snapshot.storageError) throw new Error(this.snapshot.storageError)
      if (question) {
        const { title, files } = record.draft
        const answer = await answerAppQuestion(question, request, title, Object.values(files).join('\n'), signal, record.id)
        this.progress({ status: 'ready', answer })
        return
      }
      const verify = async (project: Project) => {
        const { checkProject, matchingLock } = await import('./runner')
        signal.throwIfAborted()
        return checkProject(project, checked?.build.lock ?? this.previousLock ?? matchingLock(record, project), signal, approve, step)
      }
      const { result, summary } = model ? await developProject({
        model: (prompt, signal, progress) => model(prompt, signal, progress, record.id),
        kind: record.draft.kind, goal: request, previous: isStarter(record.draft) ? undefined : record.draft,
        history: record.turns.filter(item => item.status === 'ready' && item.characters).map(item => item.request).slice(-3),
        signal, step, progress: characters => this.progress({ characters }), verify,
      }) : { result: await verify(record.draft), summary: undefined }
      signal.throwIfAborted()
      this.set({ checked: result })
      this.update({ draft: result.project, prompt: model ? '' : record.prompt })
      this.progress({ status: 'ready', summary })
    } catch (error) {
      if (model) this.update({ prompt: record.prompt }, false)
      if (signal.aborted) this.progress({ status: 'stopped' })
      else this.progress({ status: 'failed', error: failureText(error) })
    } finally {
      this.dirty = true
      await this.flush()
      active.delete(this.key)
      this.task = undefined
      this.set({ working: false })
    }
  }

  async publish(trial?: ProjectData) {
    if (this.task || this.snapshot.saving || !this.snapshot.checked) return
    this.set({ saving: true, error: undefined })
    try {
      await this.flush()
      const { record, checked, storageError } = this.snapshot
      if (storageError || !checked || checked.project !== record.draft || record.turns.at(-1)?.status !== 'ready') return
      if (JSON.stringify(record.versions.at(-1)?.project) === JSON.stringify(record.draft)) {
        if ((await getProject(this.scope, record.id))?.revision !== record.revision) throw new ProjectConflict()
        return record
      }
      let contentDigest = checked.build.contentDigest
      if (!contentDigest && checked.build.html && globalThis.crypto?.subtle) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(checked.build.html))
        contentDigest = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
      }
      const version: ProjectVersion = {
        project: record.draft,
        number: (record.versions.at(-1)?.number ?? 0) + 1,
        createdAt: Math.max(Date.now(), record.versions.at(-1)?.createdAt ?? 0),
        lock: checked.build.lock,
        ...(checked.build.html ? { compiledHtml: checked.build.html } : {}),
        ...(contentDigest ? { contentDigest } : {}),
        ...(checked.build.sdkVersion !== undefined ? { sdkVersion: checked.build.sdkVersion } : {}),
        ...(checked.build.reactRuntimeVersion ? { reactRuntimeVersion: checked.build.reactRuntimeVersion } : {}),
      }
      const turns = record.turns.slice()
      const last = turns.findLastIndex(item => item.status === 'ready' && !item.answer && !item.version)
      if (last >= 0) turns[last] = { ...turns[last], version: version.number }
      const saved = await saveProject(this.scope, { ...record, turns, versions: [...record.versions, version].slice(-projectLimits.versions) },
        record.versions.length ? undefined : trial, this.trial.revision)
      this.trial = {}
      this.storedTrial = this.trial
      this.set({ record: saved, checked: { ...checked, project: saved.draft } })
      return saved
    } catch (error) { this.set({ error: failureText(error) }) }
    finally { this.set({ saving: false }) }
  }
}
