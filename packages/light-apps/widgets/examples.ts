import { t } from '../../ui/i18n'
import type { WidgetSource } from './types'

function example(title: string, body: string): WidgetSource {
  return { title, html: '<title>' + title + '</title>\n' + body.trim() }
}

function splitBill() {
  return example(t('旅行分账', 'Split a bill'), `
<main data-tone="blue">
  <header data-ui="hero">
    <div data-ui="row">
      <h2>${t('每人分摊', 'Per person')}</h2>
      <span data-ui="badge" data-bind="party"></span>
    </div>
    <output data-ui="metric" data-bind="amount" aria-label="${t('每人分摊', 'Per person')}"></output>
    <p data-ui="muted" data-bind="breakdown"></p>
    <div data-ui="grid">
      <label>${t('合计金额', 'Total amount')}<input type="number" name="total" min="0" step="0.01"></label>
      <label>${t('同行人数', 'People')}<input type="number" name="people" min="1" step="1"></label>
    </div>
  </header>
  <div data-ui="grid">
    <section data-ui="card" data-tone="green">
      <label>${t('我已垫付', 'Paid by me')}<input name="paid" type="number" min="0" step="0.01"></label>
      <div data-ui="actions">
        <button data-ui="secondary" data-action="cover">${t('我付了全部', 'I paid in full')}</button>
        <button data-ui="secondary" data-action="clear">${t('未垫付', 'Paid nothing')}</button>
      </div>
      <output data-bind="balance"></output>
    </section>
    <div data-ui="card" data-chart="bar" data-bind="comparison" aria-label="${t('增加同伴后的人均费用', 'Cost per person by group size')}"></div>
  </div>
</main>
<script>
function update(state, event) {
  state.people ??= '2'
  state.total ??= '360'
  state.paid ??= '0'
  if (event.type === 'action') {
    if (event.name === 'cover') state.paid = state.total
    if (event.name === 'clear') state.paid = '0'
  }
  function cents(value) {
    const amount = Number(value)
    const rounded = Math.round(amount * 100)
    return String(value).trim() && Number.isSafeInteger(rounded) && rounded / 100 === amount ? rounded : -1
  }
  const total = cents(state.total)
  const people = Number(state.people)
  const valid = Number.isSafeInteger(people) && people >= 1
  function party(count) {
    return count + (count === 1 ? '${t(' 人', ' person')}' : '${t(' 人', ' people')}')
  }
  state.party = valid ? party(people) : '—'
  if (total < 0 || !valid) {
    state.amount = '—'
    state.breakdown = '${t('请输入非负金额（最多两位小数）和正整数人数。', 'Enter a nonnegative amount with up to two decimals and a whole group size of at least one.')}'
    state.balance = ''
    state.comparison = []
    return
  }
  state.amount = (Number(state.total) / Number(state.people)).toFixed(2)
  const share = Math.floor(total / people)
  const extra = total % people
  state.breakdown = extra
    ? extra + ' × ' + ((share + 1) / 100).toFixed(2) + '  +  ' + (people - extra) + ' × ' + (share / 100).toFixed(2)
    : '${t('合计 ', 'Total ')}' + (total / 100).toFixed(2) + '  ÷  ' + people
  state.comparison = [people, people + 1, people + 2].map(count => ({
    label: party(count),
    value: Number((total / 100 / count).toFixed(2))
  }))
  const paid = cents(state.paid)
  const difference = paid - cents(state.amount)
  if (paid < 0 || paid > total) state.balance = '${t('垫付金额应在 0 和合计金额之间。', 'Enter a payment between zero and the total.')}'
  else if (difference === 0) state.balance = '${t('我的份额已结清', 'My share is settled')}'
  else state.balance = (difference > 0 ? '${t('我应收回 ', 'I get back ')}' : '${t('我还需付 ', 'I owe ')}') + (Math.abs(difference) / 100).toFixed(2)
}
</script>`)
}

function weeklyGoals() {
  function habit(field: string, tone: string, label: string, progress: string, action: string) {
    return `<section data-ui="card" data-tone="${tone}">
      <div data-ui="row">
        <label for="${field}">${label}</label>
        <span data-ui="badge"><output data-bind="${field}"></output> / 7</span>
      </div>
      <progress data-bind="${field}" max="7" aria-label="${progress}"></progress>
      <input name="${field}" type="range" min="0" max="7">
      <button data-ui="primary" data-action="checkin" value="${field}">${action}</button>
    </section>`
  }
  return example(t('每周目标', 'Weekly goals'), `
<header data-ui="hero" data-tone="green">
  <div data-ui="grid">
    <div>
      <h2>${t('目标完成度', 'Overall progress')}</h2>
      <output data-ui="metric" data-bind="percent" aria-label="${t('目标完成度', 'Overall progress')}"></output>
      <p data-ui="muted" data-bind="summary"></p>
    </div>
    <div data-chart="donut" data-bind="week" aria-label="${t('本周打卡', 'Weekly check-ins')}"></div>
  </div>
</header>
<div data-ui="grid">
  ${habit('books', 'green', t('阅读天数', 'Reading days'), t('阅读进度', 'Reading progress'), t('阅读打卡', 'Log reading'))}
  ${habit('exercise', 'blue', t('运动天数', 'Exercise days'), t('运动进度', 'Exercise progress'), t('运动打卡', 'Log exercise'))}
</div>
<script>
function update(state, event) {
  function days(value) {
    return String(Math.max(0, Math.min(7, Math.round(Number(value) || 0))))
  }
  state.books = days(state.books ?? '4')
  state.exercise = days(state.exercise ?? '2')
  if (event.type === 'action' && event.name === 'checkin' && ['books', 'exercise'].includes(event.value)) {
    state[event.value] = days(Number(state[event.value]) + 1)
  }
  const books = Number(state.books)
  const exercise = Number(state.exercise)
  const done = books + exercise
  state.percent = Math.round(done / 14 * 100) + '%'
  state.summary = done === 14 ? '${t('本周两项目标都达成了！', 'Both goals reached!')}' : '${t('已完成 ', 'Completed ')}' + done + ' / 14'
  state.week = [
    { label: '${t('阅读', 'Reading')}', value: books },
    { label: '${t('运动', 'Exercise')}', value: exercise },
    { label: '${t('待完成', 'Remaining')}', value: 14 - done }
  ]
}
</script>`)
}

function ideaLog() {
  return example(t('灵感手记', 'Idea log'), `
<section data-ui="hero" data-tone="rose">
  <blockquote data-bind="prompt"></blockquote>
  <div data-ui="row">
    <label for="idea">${t('今天的灵感', 'New idea')}</label>
    <span data-ui="muted" data-bind="length"></span>
  </div>
  <textarea name="idea" rows="4" placeholder="${t('从一个细节写起…', 'Start with a detail…')}"></textarea>
  <div data-ui="actions">
    <button data-action="save" data-ui="primary">${t('记下灵感', 'Add idea')}</button>
    <button data-action="next" data-ui="secondary">${t('换个问题', 'Another prompt')}</button>
  </div>
</section>
<section data-ui="card">
  <h3>${t('灵感集', 'Your ideas')}</h3>
  <output data-bind="notes" style="font-weight:400;line-height:1.9">${t('记下的灵感会出现在这里。', 'Your saved ideas will appear here.')}</output>
</section>
<script>
function update(state, event) {
  const prompts = [
    '${t('今天有什么细节让你停下了脚步？', 'What made you pause today?')}',
    '${t('最近听到哪句话，很想写下来？', 'Which words have stayed with you lately?')}',
    '${t('如果明天多出一小时，你想试试什么？', 'What would you try with an extra hour tomorrow?')}'
  ]
  state.promptIndex ??= 0
  if (event.type === 'action' && event.name === 'next') state.promptIndex = (state.promptIndex + 1) % prompts.length
  if (event.type === 'action' && event.name === 'save' && state.idea?.trim()) {
    state.notes = [state.idea.trim(), state.notes].filter(Boolean).join('\\n')
    state.idea = ''
  }
  state.prompt = prompts[state.promptIndex]
  state.length = Array.from(state.idea || '').length + '${t(' 字', ' characters')}'
}
</script>`)
}

function pocketTools(mobile: boolean) {
  const calendar = mobile ? `<div data-ui="row">
    <label>${t('日期', 'Date')}<input type="date" name="day"></label>
    <button data-ui="secondary" data-plugin="calendar" data-input="day">${t('查看忙碌时段', 'Show busy intervals')}</button>
  </div>` : ''
  return example(t('随身工具箱', 'Pocket tools'), `
<section data-ui="card" data-tone="amber">
  <div data-ui="row">
    <h3>${t('本机工具', 'On this device')}</h3>
    <button data-ui="secondary" data-plugin="device">${t('查看本机时间', 'Local time')}</button>
  </div>
  ${calendar}
</section>
<div data-ui="grid">
  <section data-ui="hero" data-tone="violet">
    <label>${t('提问或网址', 'Question or URL')}<textarea name="question" rows="3" placeholder="${t('输入问题或 HTTPS 网址', 'Ask a question or enter an HTTPS URL')}"></textarea></label>
    <div data-ui="actions">
      <button data-ui="primary" data-plugin="agent" data-input="question">${t('问助手', 'Ask assistant')}</button>
      <button data-ui="secondary" data-plugin="web" data-input="question">${t('读取网页', 'Read page')}</button>
    </div>
  </section>
  <section data-ui="card" data-tone="violet">
    <div data-ui="row">
      <h3>${t('最近结果', 'Latest result')}</h3>
      <span data-ui="badge" data-bind="source">${t('待查询', 'Ready')}</span>
    </div>
    <output data-bind="response" style="font-weight:400">${t('选择工具后，在弹窗中确认本次请求。', 'Select a tool and confirm the request.')}</output>
  </section>
</div>
<script>
function update(state, event) {
  if (event.type !== 'plugin') return
  const names = {
    device: '${t('本机时间', 'Clock')}', calendar: '${t('忙碌时段', 'Calendar')}',
    agent: '${t('助手', 'Assistant')}', web: '${t('网页', 'Web')}'
  }
  state.source = names[event.name] || '${t('插件', 'Plugin')}'
  state.response = event.value
}
</script>`)
}

export function widgetExamples(mobile = false): WidgetSource[] {
  return [splitBill(), weeklyGoals(), ideaLog(), pocketTools(mobile)]
}
