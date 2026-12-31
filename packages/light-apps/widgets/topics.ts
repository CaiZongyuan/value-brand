import { useEffect, useState } from 'react'
import * as z from 'zod/mini'
import { t } from '../../ui/i18n'
import { newId, stateSchema, WidgetConflict } from './store'
import { widgetLimits, type Widget, type WidgetState } from './types'

const line = z.string().check(z.maxLength(widgetLimits.request))
const count = z.int().check(z.nonnegative(), z.lte(8_640_000_000_000_000))
const source = z.string().check(z.maxLength(widgetLimits.html))
const step = z.enum(['generate', 'check', 'repair', 'publish', 'ask'])
const turn = z.object({
  request: line,
  answer: z.optional(line),
  at: count,
  steps: z.array(step),
  status: z.enum(['working', 'ready', 'failed', 'stopped', 'published']),
  characters: z.optional(count),
  repairCharacters: z.optional(count),
  reason: z.optional(line),
  tested: z.optional(count),
  features: z.optional(z.array(z.string().check(z.maxLength(widgetLimits.title))).check(z.maxLength(16))),
  edits: z.optional(count),
  version: z.optional(count),
  error: z.optional(line),
  elapsed: z.optional(count),
})
const topicSchema = z.object({
  id: z.string(), title: line, version: count, updatedAt: count,
  prompt: line, html: source, sourceDraft: z.optional(source),
  origin: z.optional(z.string()), trial: z.optional(stateSchema),
  turns: z.array(turn).check(z.maxLength(32)),
  preview: z.optional(z.object({ title: line, request: line, tested: count })),
})
export type Turn = z.infer<typeof turn>
export type Step = z.infer<typeof step>
export type Topic = z.infer<typeof topicSchema>
export type TopicLink = Pick<Topic, 'id' | 'title' | 'version' | 'updatedAt'> & { working: boolean }

const changes = new EventTarget()
const running = new Map<string, DevelopmentSession>()
const prefix = 'fioly.widget-topic:'
const keyFor = (scope: string, id: string) => prefix + JSON.stringify([scope, id])
const oldKey = (scope: string, id: string | null) => 'fioly.widget-draft:' + JSON.stringify([scope, id])

function parse(raw: string | null) {
  if (!raw) return
  try {
    const saved = topicSchema.safeParse(JSON.parse(raw))
    if (saved.success) return saved.data
  } catch { /* Ignore an incomplete record, keeping the other topics accessible. */ }
}

function emptyDraft({ version, turns, html, prompt, sourceDraft }: Topic) {
  return !version && !turns.length && !html && !prompt.trim() && !sourceDraft
}

function links(scope: string) {
  const result: TopicLink[] = []
  const start = prefix + JSON.stringify([scope]).slice(0, -1) + ','
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(start)) continue
      const saved = parse(localStorage.getItem(key))
      if (!saved || emptyDraft(saved) || keyFor(scope, saved.id) !== key) continue
      const { id, title, version, updatedAt } = saved
      result.push({ id, title, version, updatedAt, working: running.has(key) })
    }
  } catch { /* The open editor reports storage errors. */ }
  return result.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function useDevelopmentTopics(scope: string) {
  const [topics, setTopics] = useState(() => links(scope))
  useEffect(() => {
    const update = () => setTopics(links(scope))
    const sync = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith(prefix)) update()
    }
    update()
    changes.addEventListener(scope, update)
    window.addEventListener('storage', sync)
    return () => {
      changes.removeEventListener(scope, update)
      window.removeEventListener('storage', sync)
    }
  }, [scope])
  return topics
}

export function stopDevelopment(scope: string) {
  for (const session of running.values()) if (session.scope === scope) session.stop()
}

export function forgetTopic(scope: string, id: string) {
  const key = keyFor(scope, id)
  running.get(key)?.stop()
  localStorage.removeItem(key)
  localStorage.removeItem(oldKey(scope, id))
  changes.dispatchEvent(new Event(scope))
}

export function hasTopic(scope: string, id: string) {
  return !!localStorage.getItem(keyFor(scope, id))
}

export function recentRequests(topic: Topic) {
  return topic.turns.filter(turn => turn.steps.includes('generate') && (turn.status === 'ready' || turn.status === 'published'))
    .slice(-3).map(turn => turn.request)
}

export function previewReady(topic: Topic) {
  return !!topic.preview && topic.sourceDraft === undefined &&
    topic.turns.findLast(turn => !turn.steps.includes('ask'))?.status === 'ready'
}

function previousTurns(app?: Widget): Turn[] {
  return app?.versions.map(entry => ({
    at: entry.createdAt, request: entry.request, version: entry.version, status: 'published', steps: ['publish'],
  })) ?? []
}

export function openDevelopment(scope: string, app?: Widget, id = app?.id ?? newId(), prompt = '') {
  const key = keyFor(scope, id)
  const active = running.get(key)
  if (active) return active
  const current = app?.versions.at(-1)
  const version = current?.version ?? 0
  let raw = null
  let legacy: { html?: string; prompt?: string; version?: number } | null = null
  const previous = oldKey(scope, app?.id ?? null)
  try {
    raw = localStorage.getItem(key)
    if (!raw && !prompt) legacy = JSON.parse(localStorage.getItem(previous) || 'null')
  } catch { /* Editing still works when local storage is unavailable. */ }
  const record = parse(raw)
  const saved = record?.id === id ? record : undefined
  const aligned = saved?.version === version
  const turns = saved?.turns ?? previousTurns(app)
  const last = turns.at(-1)
  if (last?.status === 'working') last.status = 'stopped'
  if (saved && !aligned) {
    for (const entry of previousTurns(app)) if (entry.version && entry.version > saved.version) turns.push(entry)
  }
  const migrate = legacy?.version === version && typeof legacy.html === 'string' && typeof legacy.prompt === 'string' &&
    legacy.html.length <= widgetLimits.html && legacy.prompt.length <= widgetLimits.request
  const topic: Topic = {
    id, version, title: saved?.title || current?.title || '', updatedAt: saved?.updatedAt ?? Date.now(),
    prompt: prompt || saved?.prompt || (last?.status === 'stopped' && last.tested === undefined ? last.request : '') || (migrate ? legacy?.prompt : '') || '',
    html: (aligned && saved.html) || (migrate && legacy?.html) || current?.html || '',
    origin: saved?.origin, trial: aligned && !version ? saved.trial : undefined,
    preview: aligned ? saved.preview : undefined, sourceDraft: aligned ? saved.sourceDraft : undefined, turns: turns.slice(-32),
  }
  return new DevelopmentSession(scope, topic, raw, current?.html, migrate ? previous : undefined)
}

// Only a running request outlives its view. A reopened topic attaches to that same request.
export class DevelopmentSession {
  private listeners = new Set<() => void>()
  private task?: AbortController
  private snapshot: { topic: Topic; unsaved: boolean }
  private readonly key: string
  constructor(readonly scope: string, topic: Topic, private lastSave: string | null,
    private published?: string, private legacyKey?: string) {
    this.key = keyFor(scope, topic.id)
    this.snapshot = { topic, unsaved: false }
  }
  read = () => this.snapshot
  subscribe = (callback: () => void) => {
    this.listeners.add(callback)
    return () => { this.listeners.delete(callback) }
  }
  get topic() { return this.snapshot.topic }

  checkCurrent() {
    if (this.snapshot.unsaved || localStorage.getItem(this.key) !== this.lastSave) throw new WidgetConflict()
  }

  saveTrial = async (state: WidgetState) => {
    this.checkCurrent()
    this.save({ trial: stateSchema.parse(state) }, false)
    this.checkCurrent()
  }

  discard(app: Widget) {
    this.checkCurrent()
    const current = app.versions.at(-1)!
    if (this.task || current.version !== this.topic.version) throw new WidgetConflict()
    const turns = this.topic.turns.map(turn => turn.status === 'ready' ? { ...turn, status: 'stopped' as const } : turn)
    this.save({ title: current.title, html: current.html, preview: undefined, sourceDraft: undefined, prompt: '', turns })
  }

  leave() {
    if (emptyDraft(this.topic)) {
      try {
        if (this.lastSave && localStorage.getItem(this.key) === this.lastSave) {
          localStorage.removeItem(this.key)
          this.lastSave = null
        }
      } catch { /* An empty topic has no content to recover. */ }
    }
    changes.dispatchEvent(new Event(this.scope))
  }

  save(patch: Partial<Topic>, announce = true) {
    const topic = { ...this.topic, ...patch, updatedAt: Date.now() }
    if (!topic.turns.length && !topic.version) topic.title = topic.prompt.trim().slice(0, 40)
    topic.title ||= topic.prompt.trim().slice(0, 40) || t('创建应用', 'Create app')
    let unsaved = false
    try {
      if (localStorage.getItem(this.key) !== this.lastSave) throw new Error('The topic changed in another window')
      const raw = JSON.stringify({ ...topic, html: topic.html === this.published ? '' : topic.html })
      localStorage.setItem(this.key, raw)
      this.lastSave = raw
      if (this.legacyKey) localStorage.removeItem(this.legacyKey)
      this.legacyKey = undefined
    } catch { unsaved = true }
    this.snapshot = { topic, unsaved }
    for (const notify of this.listeners) notify()
    if (announce) changes.dispatchEvent(new Event(this.scope))
  }

  start(request: string, stage: Step) {
    const task = new AbortController()
    this.task = task
    running.set(this.key, this)
    const entry: Turn = { request, at: Date.now(), status: 'working', steps: [stage] }
    this.save({ prompt: stage === 'generate' || stage === 'ask' ? '' : this.topic.prompt, turns: [...this.topic.turns.slice(-31), entry] })
    return task.signal
  }

  progress(step: Step, characters?: number, reason?: string) {
    const last = this.topic.turns.at(-1)
    if (!last || !this.task) return
    const steps = last.steps.at(-1) === step ? last.steps : [...last.steps, step]
    const next = { ...last, steps }
    if (reason) next.reason = reason
    if (characters !== undefined) {
      if (step === 'repair') next.repairCharacters = characters
      else next.characters = characters
    }
    const topic = { ...this.topic, turns: [...this.topic.turns.slice(0, -1), next] }
    this.snapshot = { ...this.snapshot, topic }
    for (const notify of this.listeners) notify()
  }

  finish(result: Partial<Turn>, patch: Partial<Topic> = {}) {
    if (!this.task) return
    this.task = undefined
    running.delete(this.key)
    const last = this.topic.turns.at(-1)!
    const entry = { ...last, elapsed: Math.max(0, Date.now() - last.at), ...result }
    this.save({ ...patch, turns: [...this.topic.turns.slice(0, -1), entry] })
  }

  stop() {
    if (!this.task) return
    this.task.abort()
    const last = this.topic.turns.at(-1)
    this.finish({ status: 'stopped' }, last && last.steps[0] !== 'check' ? { prompt: last.request } : {})
  }

  publishedAs(app: Widget) {
    const current = app.versions.at(-1)!
    this.published = current.html
    const turns = this.topic.turns.slice()
    const index = turns.findLastIndex(turn => !turn.steps.includes('ask'))
    const last = turns[index]
    if (last?.status === 'ready') {
      turns[index] = { ...last, status: 'published', version: current.version, steps: [...last.steps, 'publish'] }
    } else turns.push(previousTurns(app).at(-1)!)
    this.save({ title: current.title, html: current.html, version: current.version, preview: undefined, sourceDraft: undefined,
      prompt: '', trial: undefined, turns: turns.slice(-32) })
  }
}
