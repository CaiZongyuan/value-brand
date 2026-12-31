import { ledgerRequest, splitRequest } from '../guidance.ts'

// Used by the development server's simulated provider only.
export function inlineExample(request: string, previous = '') {
  const edit = previous.includes('data-bind="ledgerTotal"')
  if (previous ? !edit : !ledgerRequest(request)) return
  const split = splitRequest(request) || previous.includes('data-bind="share"')
  const english = edit ? previous.includes('<title>Travel ledger') : !/\p{Script=Han}/u.test(request)
  const label = (zh: string, en: string) => english ? en : zh
  const people = split ? `
<section data-ui="card">
  <label>${label('分账人数', 'People')}<input type="number" name="people" min="1" step="1"></label>
  <p>${label('每人分摊', 'Each pays')} <output data-bind="share"></output></p>
</section>` : ''
  return `<title>${label('旅行记账本', 'Travel ledger')}</title>
<header data-ui="hero" data-tone="green">
  <h2>${label('旅行合计', 'Trip total')}</h2>
  <output data-bind="ledgerTotal" data-ui="metric"></output>
</header>${people}
<div data-ui="grid">
  <label>${label('金额', 'Amount')}<input name="amount" type="number" min="0.01" step="0.01"></label>
  <label>${label('分类', 'Category')}<input name="category" maxlength="48"></label>
</div>
<button data-ui="primary" data-action="add">${label('记一笔', 'Add expense')}</button>
<p data-bind="notice"></p>
<div data-chart="bar" data-bind="byCategory" aria-label="${label('分类支出', 'By category')}"></div>
<p data-bind="details"></p>
<script>
function update(state, event) {
  state.entries ??= []
  state.amount ??= ''
  state.category ??= ''
  state.notice = ''
  if (event.type === 'action' && event.name === 'add') {
    const amount = Number(state.amount)
    const cents = Math.round(amount * 100)
    if (amount > 0 && Number.isSafeInteger(cents) && cents / 100 === amount) {
      const category = state.category.trim().slice(0, 48) || '${label('其他', 'Other')}'
      state.entries.push({ amount, category })
      state.amount = ''
      state.category = ''
    } else state.notice = '${label('请填写最多两位小数的正数金额', 'Enter a positive amount with up to two decimals')}'
  }
  const totals = new Map()
  let total = 0
  for (const { category, amount } of state.entries) {
    const cents = Math.round(amount * 100)
    totals.set(category, (totals.get(category) || 0) + cents)
    total += cents
  }
  const money = cents => (cents / 100).toFixed(2)
  state.ledgerTotal = money(total)
  state.byCategory = Array.from(totals, ([label, cents]) => ({ label, value: cents / 100 })).slice(0, 32)
  state.details = state.entries.map(entry => entry.category + ' ' + entry.amount.toFixed(2)).join(' · ')
  ${split ? `state.people ??= '2'
  const count = Number(state.people)
  if (Number.isSafeInteger(count) && count > 0) {
    const base = Math.floor(total / count)
    const extra = total % count
    state.share = extra ? extra + ' × ' + money(base + 1) + ' + ' + (count - extra) + ' × ' + money(base) : money(base)
  } else state.share = '${label('请填写正整数人数', 'Enter a positive whole number')}'` : ''}
}
</script>`
}
