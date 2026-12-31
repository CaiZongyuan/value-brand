import { expenseCommand } from '../guidance'
import { initialize, preservesRecords } from './development'
import { parseMarkup } from './markup'
import { runWidget } from './sandbox'
import { getWidget, saveWidgetState } from './store'
import { hasTopic, openDevelopment } from './topics'

function expense(text: string) {
  if (!expenseCommand.test(text.trim())) return
  const detail = text.trim().replace(expenseCommand, '').trim()
  const amounts = detail.match(/[-+]?\d[\d.,]*\d|[-+]?\d/g)
  if (amounts?.length !== 1 || !/^\d{1,10}(?:\.\d{1,2})?$/.test(amounts[0]) || !Number(amounts[0])) return
  const category = detail.replace(amounts[0], '').replace(/[¥￥$，,。:：]|人民币|元|块钱?|\bfor\b/gi, '').trim()
  if (category.length > 48) return
  return { amount: amounts[0], category }
}

// Run only the app's existing local form events and commit one checked result.
export async function recordExpense(scope: string, id: string, text: string) {
  const input = expense(text)
  if (!input) return false
  const app = await getWidget(scope, id)
  if (!app && !hasTopic(scope, id)) return false
  const session = openDevelopment(scope, app, id)
  const { topic } = session
  const html = app?.versions.at(-1)?.html ?? topic.html
  if (!html || (!app && !topic.preview)) return false
  const state = app?.state ?? topic.trial ?? {}
  let result = await runWidget(html, state, initialize)
  const entries = result.state.entries
  if (!Array.isArray(entries) || result.state.amount || result.state.category) return false
  if (state.entries && (!Array.isArray(state.entries) || entries.length !== state.entries.length ||
      !preservesRecords(state.entries, entries))) return false
  for (const [name, value] of Object.entries(input)) {
    if (!value) continue
    const { controls } = parseMarkup(result.html)
    if (!controls.some(field => field.type === 'input' && field.name === name && field.inputType !== 'select')) return false
    result = await runWidget(html, result.state, { type: 'input', name, value })
  }
  const action = parseMarkup(result.html).controls.find(field => field.type === 'action' && field.name === 'add')
  if (!action) return false
  const next = await runWidget(html, result.state, { type: 'action', name: action.name, value: action.value })
  parseMarkup(next.html)
  const updated = next.state.entries
  if (!Array.isArray(updated) || updated.length !== entries.length + 1 ||
      JSON.stringify(updated.slice(0, -1)) !== JSON.stringify(entries) || Number(updated.at(-1)?.amount) !== Number(input.amount) ||
      (input.category && updated.at(-1)?.category !== input.category)) return false
  if (app) await saveWidgetState(scope, app, next.state)
  else {
    if (topic !== session.topic || await getWidget(scope, id)) return false
    await session.saveTrial(next.state)
  }
  return true
}
