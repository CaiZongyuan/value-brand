import { t } from '../../ui/i18n'
import type { WidgetSource } from './types'

export function widgetExamples(mobile = false): WidgetSource[] {
  const split = t('旅行分账', 'Split a bill')
  const chart = t('每周目标', 'Weekly goals')
  const notes = t('灵感手记', 'Idea log')
  const tools = t('随身工具箱', 'Pocket tools')
  const calendar = mobile ? `<label>${t('日期', 'Date')}<input type="date" name="day"></label>
<button data-plugin="calendar" data-input="day">${t('查看忙碌时段', 'Show busy intervals')}</button>` : ''
  return [
    { title: split, html: `<title>${split}</title>
<label>${t('合计金额', 'Total amount')}<input type="number" name="total"></label>
<label>${t('同行人数', 'People')}<input type="number" name="people" min="1"></label>
<p>${t('每人分摊', 'Per person')}</p><output data-bind="amount"></output>
<script>
function update(state) {
  state.people ??= '2'
  state.total ??= '360'
  state.amount = Number(state.people) > 0 ? (Number(state.total) / Number(state.people)).toFixed(2) : '—'
}
</script>` },
    { title: chart, html: `<title>${chart}</title>
<label>${t('阅读天数', 'Reading days')}<input name="books" type="range" min="0" max="7"></label>
<progress data-bind="books" max="7"></progress><output data-bind="books"></output>
<label>${t('运动天数', 'Exercise days')}<input name="exercise" type="range" min="0" max="7"></label>
<progress data-bind="exercise" max="7"></progress><output data-bind="exercise"></output>
<p>${t('目标完成度', 'Overall progress')}</p><output data-bind="percent"></output>
<script>
function update(state) {
  state.books ??= '4'
  state.exercise ??= '2'
  state.percent = Math.round((Number(state.books) + Number(state.exercise)) / 14 * 100) + '%'
}
</script>` },
    { title: notes, html: `<title>${notes}</title>
<label>${t('今天的灵感', 'New idea')}<textarea name="idea"></textarea></label>
<button data-action="save">${t('记下灵感', 'Add idea')}</button>
<output data-bind="notes"></output>
<script>
function update(state, event) {
  if (event.name === 'save' && state.idea?.trim()) {
    state.notes = [state.idea.trim(), state.notes].filter(Boolean).join('\\n')
    state.idea = ''
  }
}
</script>` },
    { title: tools, html: `<title>${tools}</title>
<button data-plugin="device">${t('查看本机时间', 'Local time')}</button>
${calendar}
<label>${t('提问或网址', 'Question or URL')}<textarea name="question"></textarea></label>
<button data-plugin="agent" data-input="question">${t('问助手', 'Ask assistant')}</button>
<button data-plugin="web" data-input="question">${t('读取网页', 'Read page')}</button>
<output data-bind="response"></output>
<script>
function update(state,event) {
  if (event.type === 'plugin') state.response = event.value
}
</script>` },
  ]
}
