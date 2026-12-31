import { t } from '../../ui/i18n'
import { answerAppQuestion, asksAboutApp } from '../app-chat'
import { ledgerRequest, splitRequest } from '../guidance'
import { getWidget, publishWidget, WidgetConflict } from './store'
import { previewReady, recentRequests, type DevelopmentSession } from './topics'
import type { WidgetModel, WidgetState } from './types'

export function message(reason: unknown) {
  if (reason instanceof WidgetConflict) return t('应用已更新，请返回应用重新打开，核对修改。', 'The app changed. Reopen it to review your edits.')
  return reason instanceof Error ? reason.message.slice(0, 500) : t('操作未完成，请重试。', 'Please try again.')
}

function generationModel(model: WidgetModel, goal: string, history: string[], topicId: string): WidgetModel {
  const instructions = [
    'Use only the local widget protocol. Preserve all existing records on init and reload, including unfinished inputs.',
    [goal, ...history].some(ledgerRequest) && 'For expense tracking provide labeled amount (name="amount") and category (name="category", free text) inputs, and an add button (data-action="add"). Append one record to state.entries with numeric amount in major units and category. Clear inputs after each addition. Start empty. Show entries, live total and category chart. Calculate money in integer cents.',
    splitRequest(goal) && 'Add a people count and show each share of the full ledger including past entries. Account for leftover cents. Keep the existing entry form, chart, records and app title.',
  ].filter(Boolean).join(' ')
  return (prompt, signal, progress) => model(instructions + '\n' + prompt, signal, progress, topicId)
}

export async function build(session: DevelopmentSession, model: WidgetModel, goal: string, ask?: WidgetModel) {
  const history = recentRequests(session.topic)
  const html = session.topic.sourceDraft ?? session.topic.html
  const question = html && asksAboutApp(goal) && ask
  const signal = session.start(goal, question ? 'ask' : 'generate')
  try {
    if (question) {
      const answer = await answerAppQuestion(question, goal, session.topic.title, html, signal, session.topic.id)
      session.finish({ status: 'ready', answer })
      return
    }
    const [{ developWidget }, { runWidget }] = await Promise.all([import('./development'), import('./sandbox')])
    let stage: 'generate' | 'repair' = 'generate'
    const generate = generationModel(model, goal, history, session.topic.id)
    const result = await developWidget(generate, goal, html, runWidget, signal, phase => {
      if (signal.aborted) return
      if (phase !== 'check') stage = phase
      session.progress(phase)
    }, {
      history,
      onRetry: reason => { if (!signal.aborted) session.progress('repair', undefined, reason) },
      onProgress: characters => { if (!signal.aborted) session.progress(stage, characters) },
    })
    signal.throwIfAborted()
    const { source, tested, edits, features } = result
    if (source.html === html) throw new Error(t('这次没有产生修改，请指出想改的功能。', 'No changes were made. Name a feature to change.'))
    session.finish({ status: 'ready', tested, edits, features }, {
      html: source.html, title: source.title, sourceDraft: undefined, preview: { title: source.title, request: goal, tested },
    })
  } catch (reason) {
    if (!signal.aborted) session.finish({ status: 'failed', error: message(reason) }, { prompt: goal })
  }
}

export async function publishPreview(session: DevelopmentSession, signal: AbortSignal, trialState?: WidgetState) {
  const { topic, scope } = session
  const { html, preview, origin, trial, id, version } = topic
  if (!preview || !previewReady(topic) || topic.turns.at(-1)?.status === 'working') throw new WidgetConflict()
  const [{ initialize }, { runWidget }, { parseMarkup }] = await Promise.all([
    import('./development'), import('./sandbox'), import('./markup'),
  ])
  const base = version ? await getWidget(scope, id) : undefined
  if ((base?.versions.at(-1)?.version ?? 0) !== version) throw new WidgetConflict()
  const state = base?.state ?? trialState ?? trial ?? {}
  const probe = await runWidget(html, state, initialize, signal)
  parseMarkup(probe.html)
  for (const [field, records] of Object.entries(state)) {
    if (!Array.isArray(records) || !records.length || !records.some(item => item && typeof item === 'object')) continue
    const migrated = probe.state[field]
    if (!Array.isArray(migrated) || migrated.length < records.length) {
      throw new Error(t('新版无法保留已有记录，请修改后重试。', 'This version drops existing records. Revise it and try again.'))
    }
  }
  signal.throwIfAborted()
  session.checkCurrent()
  if (session.topic !== topic) throw new WidgetConflict()
  const app = await publishWidget(scope, base, { title: preview.title, html }, preview.request, state, id, origin)
  session.publishedAs(app)
  return app
}
