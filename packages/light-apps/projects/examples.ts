import { getLocale, t } from '../../ui/i18n'
import type { Project, ProjectKind } from './contract'

const gardenStyle = `
:root {
  color-scheme: light dark;
  --paper: #fffcf4; --ink: #253f34; --muted: #586a5b; --line: #dedfd1;
  --leaf: #306346; --on-leaf: white; --wash: #e9f1de; --edge: #798972;
  --sky: #c7e4ed; --sun: #fff9cd; --field: #99b568; --haze: #fffce9;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #15251f; --ink: #f4f3df; --muted: #b7cab8; --line: #374d42;
    --leaf: #b2db9c; --on-leaf: #123622; --wash: #24402f; --edge: #97b393;
    --sky: #354963; --sun: #ffe5b3; --field: #39573b; --haze: #182c26;
  }
}
* { box-sizing: border-box }
body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.45 system-ui, sans-serif }
main { max-width: 760px; margin: auto; padding: clamp(10px, 3vw, 24px) }
button, input { font: inherit; color: inherit; min-width: 0; border-radius: 14px }
button { border: none; background: none; cursor: pointer; min-height: 44px; padding: 0 10px; touch-action: manipulation }
button:disabled { opacity: .38; cursor: default }
button:focus-visible, input:focus-visible { outline: 3px solid var(--leaf); outline-offset: 2px }
@media (hover: hover) { button:enabled:hover { background-color: var(--wash) } }
header {
  overflow: hidden; position: relative; isolation: isolate; border-radius: 28px;
  padding: clamp(20px, 6vw, 40px); min-height: 196px;
  background: radial-gradient(circle at 78% 26%, #fffbe3 0 4%, var(--sun) 5%, transparent 24%),
    linear-gradient(165deg, var(--sky) 15%, var(--haze) 48%, var(--field) 86%);
}
canvas, header::after { position: absolute; inset: 0; height: 100%; width: 100%; z-index: -1 }
header::after { content: ''; background: linear-gradient(100deg, var(--haze) 10%, transparent 73%) }
h1 { margin: 0 0 16px; font: 600 clamp(25px, 6vw, 36px)/1.2 Georgia, serif; letter-spacing: -.03em }
header p { margin: 0; font-size: 14px; font-weight: 600 }
header output { font: 44px/1.25 Georgia, serif; font-variant-numeric: tabular-nums }
progress { display: block; width: min(40%, 156px); height: 6px; margin-top: 8px; accent-color: var(--leaf) }
.bar { display: flex; align-items: center; gap: 4px; margin: 12px 0 6px; flex-wrap: wrap }
.bar strong { font-size: clamp(14px, 4vw, 17px); margin-inline-end: auto; padding-left: 6px }
.arrow { font: 26px Georgia; min-width: 40px }
#today, #edit { color: var(--leaf); font-size: 14px; font-weight: 650 }
#days { display: grid; grid-template-columns: repeat(7, 1fr); gap: clamp(2px, 1vw, 8px) }
#days button { padding: 8px 0; font-size: 12px; background: var(--wash) }
#days b { display: block; font-size: 18px; margin: 2px 0 6px }
#days [aria-current] b { text-decoration: underline; text-underline-offset: 3px }
#days button[aria-pressed=true], button.primary:enabled { background: var(--leaf); color: var(--on-leaf) }
i { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: currentColor; margin: 0 2px; opacity: .25 }
i.filled { opacity: 1 }
#habits button {
  display: grid; grid-template-columns: auto 1fr auto auto; align-items: center;
  width: 100%; gap: clamp(10px, 3vw, 22px); text-align: left; padding: 14px 10px;
}
#habits button + button { border-top: 1px solid var(--line) }
#habits b { font-weight: 550; overflow-wrap: anywhere }
#habits small { color: var(--muted); font-variant-numeric: tabular-nums }
.flower { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 50%; font-size: 25px }
#walk .flower { background: #ffe2b9; color: #9b4a15 }
#read .flower { background: #e5dff9; color: #654393 }
#stretch .flower { background: #fce0df; color: #9d4246 }
.tick { border-radius: 50%; border: 1.5px solid var(--edge); width: 30px; height: 30px; display: grid; place-items: center }
[aria-pressed=true] .tick { background: var(--leaf); border-color: var(--leaf); color: var(--on-leaf) }
[aria-pressed=true] .tick::after { content: '✓'; font-weight: bold }
@media (prefers-reduced-motion: no-preference) {
  .flower, button, .tick { transition: transform .35s ease, background-color .25s ease }
  [aria-pressed=true] .flower { transform: rotate(24deg) scale(1.12) }
}
label { display: block; margin-bottom: 12px; font-size: 14px }
input { display: block; width: 100%; margin-top: 4px; padding: 10px; border: 1px solid var(--edge); background: var(--paper); font-size: 16px }
.primary { padding-inline: 24px }
#error { color: var(--ink); font-weight: 600 }
`.trim()

const gardenArt = `
function paintGarden(completed) {
  const canvas = document.querySelector('canvas')
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const scale = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = width * scale
  canvas.height = height * scale
  ctx.scale(scale, scale)

  // A fixed seed keeps each flower in place when another one opens.
  let seed = 36
  function random() {
    seed = seed * 16807 % 2147483647
    return seed / 2147483647
  }
  function oval(x, y, rx, ry, angle, color) {
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.ellipse(x, y, rx, ry, angle, 0, Math.PI * 2)
    ctx.fill()
  }
  const petals = ['#fffdf3', '#ffb8ad', '#ffd277', '#dfd4ff']
  function flower(x, y, radius, color, open) {
    ctx.strokeStyle = '#527242'
    ctx.lineWidth = Math.max(1, radius / 8)
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.quadraticCurveTo(x + radius * 1.7, y + 34, x - radius, height + 12)
    ctx.stroke()
    oval(x + radius, y + 26, radius, radius / 3, -.7, '#729853')
    if (!open) {
      oval(x, y, 3, 6, -.36, '#b6cb77')
      return
    }
    for (let petal = 0; petal < 9; petal++) {
      const angle = petal * Math.PI * 2 / 9
      oval(x + Math.cos(angle) * radius * .6, y + Math.sin(angle) * radius * .49,
        radius * .6, radius * .25, angle, color)
    }
    oval(x, y, radius * .31, radius * .26, 0, '#e99423')
    oval(x - radius * .08, y - radius * .06, radius * .18, radius * .12, 0, '#ffe891')
  }

  ctx.filter = 'blur(4px)'
  for (let index = 0; index < 100; index++) {
    const x = width * random()
    const y = height * (.96 - .52 * x / width + random() * .55)
    const radius = 5 + random() * 14
    oval(x, y, radius, radius, 0, ['#58864b88', '#afbf6988', '#fff3be99'][index % 3])
  }
  ctx.filter = 'none'
  for (let index = 0; index < 140; index++) {
    const x = width * random()
    const y = height * (1.05 - .36 * x / width + random() * .32)
    oval(x, y, 2, 9 + random() * 25, random() - .5, index % 2 ? '#647f3c77' : '#cfdd7f88')
    oval(x, y - 20, 2, 2, 0, petals[index % 4])
  }
  flower(width * .91, height * .43, 16, petals[1], true)
  flower(width * .69, height * .51, 22, petals[0], true)
  flower(width * .8, height * .65, 13, petals[2], true)
  for (let index = 0; index < 21; index++) {
    const x = width * (.48 + (index * 13 % 21) / 40)
    flower(x, height * (.69 + random() * .3), 6 + random() * 6, petals[index % 4], index < completed)
  }
}
`.trim()

function gardenPage(title: string) {
  const habits = [
    { id: 'walk', icon: '✿', name: t('晨间散步', 'Morning walk') },
    { id: 'read', icon: '✽', name: t('睡前阅读', 'Bedtime reading') },
    { id: 'stretch', icon: '❀', name: t('舒展身体', 'Stretch') },
  ]
  return `<!doctype html>
<html lang="${getLocale()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
${gardenStyle}
  </style>
</head>
<body>
<main>
  <header>
    <canvas aria-hidden="true"></canvas>
    <h1>${title}</h1>
    <p>${t('一周签到', 'Weekly check-ins')}</p>
    <output id="weekly" aria-label="${t('周签到次数', 'Weekly total')}">0</output> / 21
    <progress max="21" value="0" aria-label="${t('本周进度', 'Week progress')}"></progress>
  </header>
  <p id="error" role="alert"></p>
  <button hidden id="retry">${t('重试', 'Retry')}</button>
  <section hidden id="calendar">
    <div class="bar">
      <strong id="range"></strong>
      <button id="today">${t('今天', 'Today')}</button>
      <button id="prev" class="arrow" aria-label="${t('上一周', 'Previous week')}">‹</button>
      <button id="next" class="arrow" aria-label="${t('下一周', 'Next week')}">›</button>
    </div>
    <div id="days"></div>
    <div class="bar">
      <strong id="selected" aria-live="polite"></strong>
      <button id="edit">${t('编辑习惯', 'Edit habits')}</button>
    </div>
    <div id="habits">${habits.map(habit => `
      <button id="${habit.id}">
        <span class="flower" aria-hidden="true">${habit.icon}</span>
        <b>${habit.name}</b><small></small><span class="tick" aria-hidden="true"></span>
      </button>`).join('')}
    </div>
    <form hidden>${habits.map((habit, index) => `
      <label>${t('习惯', 'Habit')} ${index + 1}<input name="${habit.id}" required maxlength="32"></label>`).join('')}
      <button class="primary" id="save">${t('保存', 'Save')}</button>
      <button type="button" id="cancel">${t('取消', 'Cancel')}</button>
    </form>
  </section>
</main>
<script>
${gardenArt}

const find = selector => document.querySelector(selector)
const habits = Array.from(document.querySelectorAll('#habits button'))
const form = find('form')
const locale = document.documentElement.lang
const dateLabel = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short' })
const dayButtons = Array.from({ length: 7 }, () => {
  const button = document.createElement('button')
  find('#days').append(button)
  return button
})

function shift(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12)
}
function key(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-')
}
let selected = shift(new Date(), 0)
let state
let pending = Promise.resolve()
const checked = date => state.days?.[key(date)] ?? []

function render() {
  const today = shift(new Date(), 0)
  const monday = shift(selected, -(selected.getDay() + 6) % 7)
  const week = dayButtons.map((button, index) => {
    const date = shift(monday, index)
    const count = checked(date).length
    button.textContent = weekday.format(date)
    const number = document.createElement('b')
    number.textContent = date.getDate()
    button.append(number)
    for (let dot = 0; dot < habits.length; dot++) {
      const mark = document.createElement('i')
      mark.classList.toggle('filled', dot < count)
      button.append(mark)
    }
    button.setAttribute('aria-label', dateLabel.format(date) + ' · ' + count + ' / 3')
    button.setAttribute('aria-pressed', key(date) === key(selected))
    if (key(date) === key(today)) button.setAttribute('aria-current', 'date')
    else button.removeAttribute('aria-current')
    button.disabled = date > today
    button.onclick = () => select(date)
    return date
  })
  find('#range').textContent = dateLabel.format(monday) + ' – ' + dateLabel.format(week[6])
  find('#next').disabled = week[6] >= today
  find('#selected').textContent = (key(selected) === key(today) ? '${t('今天', 'Today')}' : dateLabel.format(selected))
    + ' · ' + checked(selected).length + ' / 3'
  const total = week.reduce((sum, day) => sum + checked(day).length, 0)
  find('#weekly').textContent = String(total)
  find('progress').value = total
  habits.forEach(button => {
    const count = week.filter(day => checked(day).includes(button.id)).length
    if (state.names?.[button.id]) button.querySelector('b').textContent = state.names[button.id]
    button.querySelector('small').textContent = count + ' / 7'
    button.setAttribute('aria-pressed', checked(selected).includes(button.id))
  })
  paintGarden(total)
}
function select(date) {
  const today = shift(new Date(), 0)
  selected = date > today ? today : date
  render()
}
find('#prev').onclick = () => select(shift(selected, -7))
find('#next').onclick = () => select(shift(selected, 7))
find('#today').onclick = () => select(new Date())

function save(change) {
  find('#error').textContent = ''
  pending = pending.then(async () => {
    const next = change(state)
    try {
      await window.fioly.state.set(next)
    } catch {
      find('#error').textContent = '${t('保存失败，请重试。', 'Could not save. Try again.')}'
      return false
    }
    state = next
    render()
    return true
  })
  return pending
}
habits.forEach(button => {
  button.onclick = () => {
    const day = key(selected)
    save(current => {
      const days = { ...current.days }
      const ids = days[day] ?? []
      const next = ids.includes(button.id) ? ids.filter(id => id !== button.id) : [...ids, button.id]
      if (next.length) days[day] = next
      else delete days[day]
      return { ...current, days }
    })
  }
})
function edit(open) {
  find('#edit').hidden = open
  find('#habits').hidden = open
  form.hidden = !open
  if (open) {
    for (const button of habits) form.elements[button.id].value = button.querySelector('b').textContent
    form.elements[0].focus()
  } else find('#edit').focus()
}
find('#edit').onclick = () => edit(true)
find('#cancel').onclick = () => edit(false)
form.onsubmit = async event => {
  event.preventDefault()
  const names = {}
  for (const button of habits) {
    const field = form.elements[button.id]
    names[button.id] = field.value.trim()
    if (!names[button.id]) {
      field.value = ''
      field.reportValidity()
      return
    }
  }
  for (const control of form.elements) control.disabled = true
  const saved = await save(current => ({ ...current, names }))
  for (const control of form.elements) control.disabled = false
  if (saved) edit(false)
}
async function start() {
  find('#retry').hidden = true
  find('#error').textContent = ''
  try {
    state = await window.fioly.state.get()
  } catch {
    find('#error').textContent = '${t('无法读取签到记录。', 'Could not load check-ins.')}'
    find('#retry').hidden = false
    return
  }
  render()
  find('#calendar').hidden = false
}
find('#retry').onclick = start
if (window.ResizeObserver) {
  new ResizeObserver(() => paintGarden(find('progress').value)).observe(find('canvas'))
}
start()
</script>
</body>
</html>`
}

const ledgerStyle = `
:root {
  color-scheme: light dark;
  --paper: #f9f7f1; --surface: #fffefa; --ink: #163e49; --muted: #576c71;
  --edge: #778889; --line: #dedfd6; --tint: #dbede8; --accent: #15655c; --contrast: white;
  --food: #bf552e; --rail: #287791; --stay: #8370aa; --other: #8c7623;
  --sky: #ffedd3; --peak: #d4b596; --ridge: #82a39b; --coast: #437980; --sea: #a1c9c4;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #102329; --surface: #1b333b; --ink: #ffefd6; --muted: #b3c8ca;
    --edge: #839ea2; --line: #35515a; --tint: #244d49; --accent: #a3e0cd; --contrast: #133c34;
    --food: #ff9b75; --rail: #84cdec; --stay: #c9abff; --other: #ffd87c;
    --sky: #233445; --peak: #8b6880; --ridge: #435d71; --coast: #254557; --sea: #476576;
  }
}
* { box-sizing: border-box }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.45 system-ui, sans-serif }
main { max-width: 840px; margin: auto; padding: clamp(14px, 4vw, 32px); font-variant-numeric: tabular-nums }
button, input, select { font: inherit; color: inherit; min-width: 0; border-radius: 12px }
button { min-height: 44px; padding: 0 10px; background: none; border: none; cursor: pointer; touch-action: manipulation }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px }
@media (hover: hover) { button:enabled:hover { background: var(--tint) } }
button.primary:enabled { background: var(--accent); color: var(--contrast); font-weight: 600; padding-inline: 18px }
button:disabled { opacity: .5; cursor: wait }
.row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px }
h1 { font: 600 clamp(24px, 5vw, 32px) Georgia, serif; letter-spacing: -.03em; margin: 0 }
h2 { margin: 0; font-size: 16px; font-weight: 650 }
p { margin: 0; color: var(--muted) }
.postcard {
  position: relative; isolation: isolate; overflow: hidden; margin: 18px 0; padding: clamp(18px, 5vw, 32px);
  border-radius: 22px; background: radial-gradient(circle at 78% 32%, #ffb371 0 25px, #ffbd8055 26px, transparent 76px), var(--sky);
}
.postcard i, .postcard::after { position: absolute; inset: 0; z-index: -1 }
.peak { background: var(--peak); clip-path: polygon(12% 83%, 40% 53%, 50% 58%, 67% 28%, 81% 56%, 94% 41%, 100% 48%, 100% 100%, 0 100%) }
.ridge { background: var(--ridge); clip-path: polygon(0 88%, 42% 67%, 61% 49%, 79% 70%, 100% 35%, 100% 100%, 0 100%) }
.coast { background: var(--coast); clip-path: polygon(23% 100%, 44% 63%, 54% 67%, 63% 79%, 89% 55%, 100% 60%, 100% 100%) }
.postcard .sea { top: 75%; background: repeating-linear-gradient(176deg, transparent 0 5px, #fff3 6px, transparent 7px), var(--sea) }
.postcard::after { content: ''; background: linear-gradient(100deg, var(--sky) 21%, transparent 77%) }
.postcard strong { display: block; font: 500 clamp(32px, 7vw, 48px)/1.35 Georgia, serif; letter-spacing: -.035em; overflow-wrap: anywhere }
.postcard small { font-weight: 600 }
.overview { display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr) minmax(185px, .75fr); align-items: center }
.trend, .categories { min-width: 0 }
.trend .row { font-size: 13px; color: var(--muted) }
.trend h2 { color: var(--ink) }
.bars { display: grid; grid-template-columns: repeat(7, 1fr); margin-top: 12px; background: linear-gradient(to bottom, var(--line) 1px, transparent 1px) 0 0 / 100% 36px }
.bars button { padding: 0; border-radius: 8px; font-size: 12px; color: var(--muted) }
.bars span { height: 76px; display: flex; align-items: end; justify-content: center; margin-bottom: 4px }
.bars i { width: 55%; max-width: 28px; min-height: 2px; border-radius: 6px 6px 2px 2px; background: var(--accent) }
.bars button[aria-pressed=true] { color: var(--ink); font-weight: bold; background: var(--tint) }
@media (prefers-reduced-motion: no-preference) { .bars i { transition: height .25s ease } }
.categories { display: grid; gap: 3px }
.categories button { font-size: 14px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 10px; text-align: left }
.categories span { margin-left: auto; font-weight: 600; overflow-wrap: anywhere }
.categories [aria-pressed=true] { background: var(--tint); box-shadow: inset 0 0 0 1.5px var(--accent) }
[data-kind=food] { --dot: var(--food) }
[data-kind=rail] { --dot: var(--rail) }
[data-kind=stay] { --dot: var(--stay) }
[data-kind=other] { --dot: var(--other) }
[data-kind]::before { content: ''; width: 10px; height: 10px; border-radius: 50%; background: var(--dot); flex: none }
.list-title { margin: 18px 0 6px; min-height: 44px }
.list-title button { color: var(--accent); font-size: 14px }
ul { margin: 0; list-style: none; padding: 0 10px; background: var(--surface); border-radius: 18px }
li + li { border-top: 1px solid var(--line) }
li button { display: flex; align-items: center; gap: 12px; text-align: left; width: 100%; padding: 13px 6px }
li span { flex: 1; overflow-wrap: anywhere }
li small { display: block; color: var(--muted); margin-top: 4px }
li strong { max-width: 45%; overflow-wrap: anywhere }
li button::after { content: '›'; color: var(--muted); font-size: 21px }
fieldset { border: 0; padding: 0; margin: 0; min-width: 0 }
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin: 16px 0 22px }
input, select { display: block; width: 100%; height: 46px; padding: 8px; margin-top: 4px; border: 1px solid var(--edge); background: var(--surface); font-size: 16px }
.delete { margin-inline-start: auto; text-decoration: underline }
[role=alert] { margin-block: 16px; color: var(--ink); font-weight: 650 }
@media (max-width: 520px) {
  .overview { grid-template-columns: 1fr }
  .categories { grid-template-columns: repeat(2, minmax(0, 1fr)) }
  .categories button { padding: 6px; gap: 5px; font-size: 13px }
  .fields { grid-template-columns: 1fr }
  li button { gap: 8px }
}
`.trim()

function tripModel() {
  return `export const categories = {
  food: '${t('餐饮', 'Food')}', rail: '${t('交通', 'Transit')}',
  stay: '${t('住宿', 'Stay')}', other: '${t('其他', 'Other')}'
}
export type Category = keyof typeof categories
export type Expense = {
  id: number
  note: string
  cents: number
  category: Category
  date: string
  sample?: boolean
}

export function dateKey(offset = 0) {
  const date = new Date()
  date.setDate(date.getDate() + offset)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return [date.getFullYear(), month, day].join('-')
}

export function total(items: Expense[]) {
  return items.reduce((sum, item) => sum + item.cents, 0)
}
export function money(cents: number) {
  return '¥' + (cents / 100).toFixed(2)
}

export const samples: Expense[] = [
  { id: 5, note: '${t('河畔茶屋', 'Riverside tea')}', category: 'food', cents: 4250, date: dateKey(), sample: true },
  { id: 4, note: '${t('岚山小火车', 'Scenic railway')}', category: 'rail', cents: 6800, date: dateKey(-1), sample: true },
  { id: 3, note: '${t('町屋民宿', 'Townhouse stay')}', category: 'stay', cents: 28600, date: dateKey(-2), sample: true },
  { id: 2, note: '${t('手作体验', 'Craft workshop')}', category: 'other', cents: 10500, date: dateKey(-4), sample: true },
  { id: 1, note: '${t('机场快线', 'Airport express')}', category: 'rail', cents: 14800, date: dateKey(-6), sample: true },
]`
}

function expenseForm() {
  return String.raw`import React, { useState } from 'react'
import { categories, dateKey, type Category, type Expense } from './trip.ts'

type Props = {
  item: Expense | null
  saving: boolean
  onCancel: () => void
  onSave: (expense: Expense | null) => void
}

export function ExpenseForm({ item, saving, onSave, onCancel }: Props) {
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const note = String(data.get('note')).trim()
    const amount = String(data.get('amount')).trim()
    if (!note || !/^\d{1,9}(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
      setError('${t('请填写用途和正数金额，最多九位整数、两位小数。', 'Enter a description and a positive amount with up to nine digits and two decimals.')}')
      return
    }
    setError('')
    onSave({
      id: item?.id ?? Date.now(), note,
      cents: Math.round(Number(amount) * 100),
      date: String(data.get('date')),
      category: data.get('category') as Category,
    })
  }

  return <form onSubmit={submit} onKeyDown={event => {
    if (event.key === 'Escape' && !saving) onCancel()
  }}>
    <fieldset disabled={saving}>
      <legend><b>{item ? '${t('编辑支出', 'Edit expense')}' : '${t('新增支出', 'New expense')}'}</b></legend>
      <div className="fields">
        <label>${t('用途', 'Description')}
          <input autoFocus id="note" name="note" required maxLength={60} defaultValue={item?.note} />
        </label>
        <label>${t('金额（人民币）', 'Amount (CNY)')}
          <input id="amount" name="amount" required inputMode="decimal" placeholder="0.00"
            defaultValue={item ? (item.cents / 100).toFixed(2) : ''} />
        </label>
        <label>${t('分类', 'Category')}
          <select name="category" defaultValue={item?.category ?? 'food'}>
            {Object.entries(categories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>${t('日期', 'Date')}
          <input name="date" type="date" required defaultValue={item?.date ?? dateKey()} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="row">
        <button className="primary" id="save">${t('保存', 'Save')}</button>
        <button type="button" onClick={onCancel}>${t('取消', 'Cancel')}</button>
        {item && <button type="button" className="delete" data-agent-confirm={item.note}
          onClick={() => deleting ? onSave(null) : setDeleting(true)}>
          {deleting ? '${t('确认删除', 'Confirm delete')}' : '${t('删除', 'Delete')}'}
        </button>}
      </div>
    </fieldset>
  </form>
}`
}

function ledger(title: string) {
  return `import React, { useEffect, useRef, useState } from 'react'
import { ExpenseForm } from './ExpenseForm.tsx'
import { categories, dateKey, money, samples, total, type Category, type Expense } from './trip.ts'

declare global {
  interface Window {
    fioly: { db: {
      get(table: string, key: string): Promise<Expense[] | null>
      put(table: string, key: string, value: Expense[]): Promise<void>
    } }
  }
}

export function Ledger() {
  const [items, setItems] = useState<Expense[] | null>(null)
  const [category, setCategory] = useState<Category | null>(null)
  const [day, setDay] = useState('')
  const [editing, setEditing] = useState<Expense | 'new' | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const returnFocus = useRef('')

  async function load() {
    setError('')
    try {
      setItems(await window.fioly.db.get('trips', 'current') ?? samples)
    } catch {
      setError('${t('无法读取账本。', 'Could not load this ledger.')}')
    }
  }
  useEffect(() => { load() }, [])
  useEffect(() => {
    if (!editing && returnFocus.current) {
      const button = document.getElementById(returnFocus.current) ?? document.getElementById('new')
      button?.focus()
      returnFocus.current = ''
    }
  }, [editing])

  function edit(item: Expense | 'new') {
    returnFocus.current = item === 'new' ? 'new' : 'item-' + item.id
    setEditing(item)
    setError('')
  }
  async function save(next: Expense[]) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await window.fioly.db.put('trips', 'current', next)
      setItems(next)
      setEditing(null)
      setCategory(null)
      setDay('')
    } catch {
      setError('${t('保存失败，请重试。', 'Could not save. Try again.')}')
    } finally {
      setSaving(false)
    }
  }

  if (!items) return <main>{error
    ? <><p role="alert">{error}</p><button onClick={load}>${t('重试', 'Retry')}</button></>
    : '${t('正在读取账本…', 'Opening ledger…')}'}</main>

  const hasSamples = items.some(item => item.sample)
  const filtered = items.filter(item => !category || item.category === category)
  const visible = filtered.filter(item => !day || item.date === day)
    .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
  const trend = Array.from({ length: 7 }, (_, index) => {
    const date = dateKey(index - 6)
    return { date, amount: total(filtered.filter(item => item.date === date)) }
  })
  const peak = Math.max(1, ...trend.map(point => point.amount))
  const current = editing === 'new' ? null : editing

  return <main>
    <header className="row">
      <h1>${title}</h1>
      {!editing && <button className="primary" id="new" disabled={saving}
        onClick={() => edit('new')}>${t('＋ 记一笔', '+ Add expense')}</button>}
    </header>
    <section className="postcard">
      <i className="peak"/><i className="ridge"/><i className="coast"/><i className="sea"/>
      ${t('行程总支出', 'Trip total')} · CNY
      <strong id="sum" aria-live="polite">{money(total(items))}</strong>
      <small>${t('支出记录', 'Expenses')} · {items.length}{hasSamples && ' · ${t('含示例', 'Includes samples')}'}</small>
    </section>
    {error && <p role="alert">{error}</p>}
    {editing ? <ExpenseForm item={current} saving={saving}
      onCancel={() => { setEditing(null); setError('') }}
      onSave={entry => {
        const others = items.filter(item => item.id !== current?.id)
        save(entry ? [entry, ...others] : others)
      }} /> : <>
      <section className="overview">
        <div className="trend">
          <div className="row">
            <h2>${t('近七天', 'Last 7 days')}{category && ' · ' + categories[category]}</h2>
            <span>{money(trend.reduce((sum, point) => sum + point.amount, 0))}</span>
          </div>
          <div className="bars">
            {trend.map(({ date, amount }) => <button key={date} aria-pressed={date === day}
              aria-label={date + ' · ' + money(amount)} title={money(amount)}
              onClick={() => setDay(day === date ? '' : date)}>
              <span><i style={{ height: amount / peak * 100 + '%' }}/></span>
              {date.slice(5).replace('-', '/')}
            </button>)}
          </div>
        </div>
        <div className="categories">
          {(Object.keys(categories) as Category[]).map(id => <button key={id} data-kind={id}
            aria-pressed={category === id} onClick={() => setCategory(category === id ? null : id)}>
            {categories[id]} <span>{money(total(items.filter(item => item.category === id)))}</span>
          </button>)}
        </div>
      </section>
      <div className="row list-title">
        <h2 aria-live="polite">{day || '${t('支出明细', 'Expenses')}'} · {money(total(visible))}</h2>
        {hasSamples && <button disabled={saving} id="clear-samples"
          onClick={() => save(items.filter(item => !item.sample))}>${t('移除示例', 'Remove samples')}</button>}
      </div>
      {!visible.length && <p>${t('没有符合条件的支出', 'No matching expenses')}</p>}
      <ul id="records">
        {visible.map(item => <li key={item.id}>
          <button id={'item-' + item.id} data-kind={item.category} onClick={() => edit(item)} disabled={saving}
            aria-label={'${t('编辑', 'Edit')} ' + item.note + ' · ' + item.date + ' · ' + money(item.cents)}>
            <span><b>{item.note}</b>
              <small>{item.date} · {categories[item.category]}{item.sample && ' · ${t('示例', 'Sample')}'}</small>
            </span>
            <strong>{money(item.cents)}</strong>
          </button>
        </li>)}
      </ul>
    </>}
  </main>
}`
}

function converter() {
  return `function handle(input, db) {
  const { value = 5, from = 'km', to = 'mi' } = input ?? {}
  const distance = { m: 1, km: 1000, mi: 1609.344, ft: 0.3048 }
  const mass = { g: 1, kg: 1000, oz: 28.349523125, lb: 453.59237 }
  const units = [distance, mass].find(group =>
    Object.keys(group).includes(from) && Object.keys(group).includes(to)
  )
  if (!units) {
    return {
      error: '${t('请选择同类单位。', 'Choose units from the same group.')}',
      distance: Object.keys(distance), mass: Object.keys(mass)
    }
  }
  const result = Number.isFinite(value) ? value * (units[from] / units[to]) : NaN
  if (!Number.isFinite(result)) {
    return { error: '${t('请输入有效数字。', 'Enter a finite number.')}' }
  }
  return { value, from, to, result: Number(result.toPrecision(12)) }
}`
}

export function projectExample(kind: ProjectKind): Project {
  const base = { format: 1, kind, dependencies: {}, functions: {} } as const
  if (kind === 'plugin') {
    return {
      ...base, title: t('长度与重量换算', 'Distance and weight'), entry: 'plugin.js',
      files: { 'plugin.js': converter() }, tests: [],
    }
  }
  if (kind === 'web') {
    const title = t('习惯花园', 'Habit garden')
    const name = t('沿河散步', 'Riverside walk')
    return {
      ...base, title, entry: 'index.html', files: { 'index.html': gardenPage(title) },
      tests: [
        { action: 'expectText', selector: '#selected', value: t('今天 · 0 / 3', 'Today · 0 / 3') },
        { action: 'click', selector: '#walk' },
        { action: 'expectText', selector: '#weekly', value: '1' },
        { action: 'click', selector: '#read' },
        { action: 'expectText', selector: '#weekly', value: '2' },
        { action: 'click', selector: '#edit' },
        { action: 'fill', selector: 'input[name="walk"]', value: name },
        { action: 'click', selector: '#save' },
        { action: 'expectText', selector: '#walk b', value: name },
        { action: 'click', selector: '#walk' },
        { action: 'expectText', selector: '#weekly', value: '1' },
      ],
    }
  }
  const title = t('旅行账本', 'Travel ledger')
  const note = t('车站咖啡', 'Station coffee')
  return {
    ...base, title, entry: 'src/main.tsx',
    files: {
      'src/main.tsx': `import React from 'react'
import { createRoot } from 'react-dom/client'
import { Ledger } from './Ledger.tsx'
import './style.css'

document.documentElement.lang = '${getLocale()}'
createRoot(document.getElementById('root')!).render(<Ledger />)`,
      'src/Ledger.tsx': ledger(title),
      'src/ExpenseForm.tsx': expenseForm(),
      'src/trip.ts': tripModel(),
      'src/style.css': ledgerStyle,
    },
    tests: [
      { action: 'expectText', selector: '#sum', value: '¥649.50' },
      { action: 'click', selector: '#clear-samples' },
      { action: 'expectText', selector: '#sum', value: '¥0.00' },
      { action: 'click', selector: '#new' },
      { action: 'fill', selector: '#note', value: note },
      { action: 'fill', selector: '#amount', value: '26.50' },
      { action: 'click', selector: '#save' },
      { action: 'expectText', selector: '#records b', value: note },
      { action: 'click', selector: '#records button' },
      { action: 'fill', selector: '#amount', value: '18.75' },
      { action: 'click', selector: '#save' },
      { action: 'expectText', selector: '#sum', value: '¥18.75' },
    ],
  }
}
