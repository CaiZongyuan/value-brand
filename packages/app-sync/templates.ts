import {
  computeContentDigest,
  CURRENT_SDK_VERSION,
  parseAppManifest,
  type AppManifest,
} from '../app-sdk/index.ts'
import { REACT_RUNTIME_VERSION } from '../app-runtime/index.ts'
import type { Project } from '../light-apps/projects/contract.ts'

// ============================================================================
// Hero App A: L1 Pure HTML/CSS/JS Offline Monthly Accounting App (Zero-Build)
// ============================================================================

const ACCOUNTING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Monthly Accounting</title>
  <style>
    :root {
      color-scheme: light dark;
      --paper: #fafbfd;
      --cloud: #f2f4f8;
      --petal: rgba(255, 255, 255, 0.78);
      --ink: #1b2130;
      --ink-2: #586074;
      --ink-3: #9198a9;
      --hair: rgba(27, 33, 48, 0.08);
      --sky-600: #3f7be0;
      --sky-500: #5b95f2;
      --sky-100: #e6f0fe;
      --leaf: #4fae86;
      --pollen: #f2b53a;
      --rose: #e66a78;
      --a1: #a7c8ee;
      --a2: #cadff3;
      --a3: #e9f0f5;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --paper: #161c32;
        --cloud: #1f2744;
        --petal: rgba(36, 42, 75, 0.82);
        --ink: #f3f5fc;
        --ink-2: #b9c2d8;
        --ink-3: #838ea8;
        --hair: rgba(243, 245, 252, 0.12);
        --sky-100: rgba(91, 149, 242, 0.2);
        --a1: #121834;
        --a2: #1d2550;
        --a3: #2c3464;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: linear-gradient(180deg, var(--a1) 0%, var(--a2) 12%, var(--a3) 24%, var(--paper) 42%);
      color: var(--ink);
      font: 400 15px/1.5 system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      min-height: 100vh;
    }
    main { max-width: 780px; margin: 0 auto; padding: 20px; }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 26px; font-weight: 500; letter-spacing: -0.01em; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
      background: var(--petal); border: 1px solid var(--hair); font-size: 12.5px; font-weight: 500; color: var(--ink-2);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--leaf); }
    .card {
      background: var(--petal); border: 1px solid var(--hair); border-radius: 22px;
      padding: 18px; margin-bottom: 16px; box-shadow: 0 8px 20px -10px rgba(52, 74, 128, 0.16);
    }
    .stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 12px; }
    .stat { background: var(--cloud); border-radius: 16px; padding: 12px 14px; }
    .stat label { display: block; font-size: 12px; font-weight: 500; color: var(--ink-2); margin-bottom: 4px; }
    .stat output { display: block; font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .income { color: var(--leaf); }
    .expense { color: var(--rose); }
    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    input, select, button { font: inherit; color: inherit; border-radius: 14px; }
    input, select {
      border: 1px solid var(--hair); background: var(--cloud); padding: 10px 12px; min-height: 44px;
    }
    button {
      border: 1px solid var(--hair); background: var(--petal); padding: 0 16px; min-height: 44px;
      cursor: pointer; font-weight: 500;
    }
    button.primary {
      background: linear-gradient(180deg, #eaf2ff, #d9e7fd); color: #2a5fc2; border-color: rgba(63, 123, 224, 0.25);
    }
    button.danger { background: #fce9ec; color: #b93e4e; border-color: transparent; }
    form.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    form.grid .full { grid-column: 1 / -1; display: flex; gap: 8px; align-items: center; }
    .bars { display: grid; gap: 8px; margin-top: 10px; }
    .bar-row { display: grid; grid-template-columns: 96px 1fr 84px; align-items: center; gap: 10px; font-size: 13.5px; }
    .track { height: 10px; background: var(--cloud); border-radius: 999px; overflow: hidden; }
    .fill { height: 100%; background: var(--sky-500); border-radius: 999px; }
    ul { list-style: none; margin: 0; padding: 0; }
    li {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 12px 4px; border-top: 1px solid var(--hair);
    }
    li:first-child { border-top: none; }
    .meta { font-size: 12.5px; color: var(--ink-2); }
    .amount { font-weight: 600; font-variant-numeric: tabular-nums; margin-right: 8px; }
    #status { font-size: 13px; color: var(--ink-2); margin: 6px 0 0; }
    @media (max-width: 560px) {
      .stats, form.grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
<main>
  <header class="topbar">
    <div>
      <h1>Monthly Accounting</h1>
      <p id="status">Offline-first local ledger</p>
    </div>
    <div class="controls">
      <span class="badge"><span class="dot"></span>Local-First</span>
      <input id="month-picker" type="month" aria-label="Select month">
      <button id="export-csv" type="button">Export CSV</button>
    </div>
  </header>

  <section class="card" aria-label="Monthly Summary">
    <strong id="month-label">Current Month</strong>
    <div class="stats">
      <div class="stat"><label>Expenses</label><output id="stat-expense" class="expense">0.00</output></div>
      <div class="stat"><label>Income</label><output id="stat-income" class="income">0.00</output></div>
      <div class="stat"><label>Net Balance</label><output id="stat-net">0.00</output></div>
    </div>
    <div id="category-bars" class="bars"></div>
  </section>

  <section class="card" aria-label="Add Transaction">
    <form id="tx-form" class="grid">
      <input id="tx-note" name="note" placeholder="Description (e.g. Groceries)" required maxlength="80">
      <input id="tx-amount" name="amount" type="number" step="0.01" min="0.01" placeholder="Amount" required>
      <select id="tx-type" name="type">
        <option value="expense">Expense</option>
        <option value="income">Income</option>
      </select>
      <select id="tx-category" name="category">
        <option value="food">Food</option>
        <option value="housing">Housing</option>
        <option value="transport">Transport</option>
        <option value="shopping">Shopping</option>
        <option value="health">Health</option>
        <option value="income">Salary / Income</option>
        <option value="other">Other</option>
      </select>
      <div class="full">
        <input id="tx-date" name="date" type="date" required>
        <button id="tx-submit" class="primary" type="submit">Add Entry</button>
      </div>
    </form>
  </section>

  <section class="card" aria-label="Transactions">
    <div class="topbar" style="margin-bottom:8px">
      <strong>Transactions</strong>
      <select id="category-filter" aria-label="Filter by category">
        <option value="all">All categories</option>
        <option value="food">Food</option>
        <option value="housing">Housing</option>
        <option value="transport">Transport</option>
        <option value="shopping">Shopping</option>
        <option value="health">Health</option>
        <option value="income">Salary / Income</option>
        <option value="other">Other</option>
      </select>
    </div>
    <ul id="tx-list"></ul>
  </section>
</main>
<script>
  const CATEGORIES = ['food', 'housing', 'transport', 'shopping', 'health', 'income', 'other']
  const $ = function (sel) { return document.querySelector(sel) }
  const todayStr = function () {
    const d = new Date()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return d.getFullYear() + '-' + m + '-' + day
  }
  const formatMoney = function (cents) {
    return (cents / 100).toFixed(2)
  }

  let selectedMonth = todayStr().slice(0, 7)
  let selectedCategory = 'all'
  let records = []

  $('#month-picker').value = selectedMonth
  $('#tx-date').value = todayStr()

  async function loadAll() {
    const items = []
    let cursor = undefined
    while (true) {
      const page = await window.app.db.list('transactions', cursor ? { limit: 200, cursor: cursor } : { limit: 200 })
      for (let i = 0; i < page.items.length; i++) items.push(page.items[i])
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    records = items
    render()
  }

  function render() {
    $('#month-label').textContent = 'Summary · ' + selectedMonth
    const monthly = records.filter(function (rec) {
      const body = rec.body || {}
      return (body.month || String(body.date || '').slice(0, 7)) === selectedMonth
    })

    let expenseCents = 0
    let incomeCents = 0
    const byCat = {}
    for (let i = 0; i < monthly.length; i++) {
      const b = monthly[i].body || {}
      const cents = Number(b.amountCents) || 0
      if (b.type === 'income') incomeCents += cents
      else {
        expenseCents += cents
        const cat = b.category || 'other'
        byCat[cat] = (byCat[cat] || 0) + cents
      }
    }
    $('#stat-expense').textContent = formatMoney(expenseCents)
    $('#stat-income').textContent = formatMoney(incomeCents)
    $('#stat-net').textContent = formatMoney(incomeCents - expenseCents)

    const bars = $('#category-bars')
    bars.innerHTML = ''
    const maxCat = Math.max(1, expenseCents)
    for (let i = 0; i < CATEGORIES.length; i++) {
      const cat = CATEGORIES[i]
      const val = byCat[cat] || 0
      if (!val) continue
      const row = document.createElement('div')
      row.className = 'bar-row'
      const pct = Math.round((val / maxCat) * 100)
      row.innerHTML = '<span>' + cat + '</span><div class="track"><div class="fill" style="width:' + pct + '%"></div></div><strong>' + formatMoney(val) + '</strong>'
      bars.appendChild(row)
    }

    const filtered = monthly.filter(function (rec) {
      return selectedCategory === 'all' || (rec.body && rec.body.category === selectedCategory)
    }).sort(function (a, b) {
      const da = String((a.body && a.body.date) || '')
      const db = String((b.body && b.body.date) || '')
      return db.localeCompare(da) || b.updatedAt - a.updatedAt
    })

    const list = $('#tx-list')
    list.innerHTML = ''
    if (!filtered.length) {
      const empty = document.createElement('li')
      empty.className = 'meta'
      empty.textContent = 'No entries for this month yet.'
      list.appendChild(empty)
      return
    }
    for (let i = 0; i < filtered.length; i++) {
      const rec = filtered[i]
      const b = rec.body || {}
      const li = document.createElement('li')
      const left = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = String(b.note || 'Untitled')
      const meta = document.createElement('div')
      meta.className = 'meta'
      meta.textContent = String(b.date || '') + ' · ' + String(b.category || 'other')
      left.appendChild(title)
      left.appendChild(meta)

      const right = document.createElement('div')
      const amt = document.createElement('span')
      amt.className = 'amount ' + (b.type === 'income' ? 'income' : 'expense')
      amt.textContent = (b.type === 'income' ? '+' : '-') + formatMoney(Number(b.amountCents) || 0)
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'danger'
      del.textContent = 'Delete'
      del.onclick = async function () {
        await window.app.db.delete('transactions', rec.id)
        await loadAll()
      }
      right.appendChild(amt)
      right.appendChild(del)
      li.appendChild(left)
      li.appendChild(right)
      list.appendChild(li)
    }
  }

  $('#month-picker').onchange = function (e) {
    selectedMonth = e.target.value || selectedMonth
    render()
  }
  $('#category-filter').onchange = function (e) {
    selectedCategory = e.target.value || 'all'
    render()
  }
  $('#tx-form').onsubmit = async function (e) {
    e.preventDefault()
    const note = $('#tx-note').value.trim()
    const amountNum = Number($('#tx-amount').value)
    const date = $('#tx-date').value || todayStr()
    const type = $('#tx-type').value === 'income' ? 'income' : 'expense'
    const category = $('#tx-category').value || 'other'
    if (!note || !Number.isFinite(amountNum) || amountNum <= 0) return
    const id = 'tx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)
    await window.app.db.insert('transactions', id, {
      note: note,
      amountCents: Math.round(amountNum * 100),
      type: type,
      category: category,
      date: date,
      month: date.slice(0, 7),
    })
    $('#tx-note').value = ''
    $('#tx-amount').value = ''
    selectedMonth = date.slice(0, 7)
    $('#month-picker').value = selectedMonth
    $('#status').textContent = 'Saved locally at ' + new Date().toLocaleTimeString()
    await loadAll()
  }
  $('#export-csv').onclick = async function () {
    const lines = ['id,date,month,type,category,amount,note']
    for (let i = 0; i < records.length; i++) {
      const r = records[i]
      const b = r.body || {}
      lines.push([r.id, b.date || '', b.month || '', b.type || 'expense', b.category || 'other', formatMoney(Number(b.amountCents) || 0), JSON.stringify(b.note || '')].join(','))
    }
    const path = 'exports/accounting-' + selectedMonth + '.csv'
    await window.app.files.write(path, lines.join('\\n'))
    $('#status').textContent = 'Exported ' + path
  }

  if (window.app && window.app.db) {
    window.app.db.subscribe('transactions', function () { void loadAll() })
    void loadAll()
  }
</script>
</body>
</html>`

export function createAccountingAppProject(options: { title?: string } = {}): Project {
  const title = options.title ?? 'Monthly Accounting'
  const html = ACCOUNTING_HTML.replaceAll('<title>Monthly Accounting</title>', `<title>${title}</title>`).replace(
    '<h1>Monthly Accounting</h1>',
    `<h1>${title}</h1>`,
  )
  return {
    format: 1,
    kind: 'web',
    title,
    entry: 'index.html',
    files: {
      'index.html': html,
    },
    dependencies: {},
    functions: {},
    tests: [
      { action: 'fill', selector: '#tx-note', value: 'Morning coffee' },
      { action: 'fill', selector: '#tx-amount', value: '18.50' },
      { action: 'click', selector: '#tx-submit' },
      { action: 'expectText', selector: '#stat-expense', value: '18.50' },
    ],
  }
}

export async function createAccountingAppManifest(
  compiledHtml: string,
  overrides: Partial<AppManifest> = {},
): Promise<AppManifest> {
  const contentDigest = await computeContentDigest(compiledHtml)
  return parseAppManifest({
    appId: 'app_monthly_accounting',
    releaseId: 'rel_monthly_accounting_v1',
    version: 1,
    sdkVersion: CURRENT_SDK_VERSION,
    contentDigest,
    title: 'Monthly Accounting',
    kind: 'web',
    entry: 'index.html',
    permissions: ['storage', 'files'],
    dataSchema: {
      transactions: {
        description: 'Monthly income and expense ledger records',
        fields: {
          note: { type: 'string', required: true },
          amountCents: { type: 'number', required: true },
          type: { type: 'string', required: true },
          category: { type: 'string', required: true },
          date: { type: 'string', required: true },
          month: { type: 'string', required: true },
        },
        indexes: ['month', 'category', 'date'],
        allowNonObjectBody: false,
      },
      budgets: {
        description: 'Optional monthly category budgets',
        fields: {
          month: { type: 'string', required: true },
          category: { type: 'string', required: true },
          limitCents: { type: 'number', required: true },
        },
        indexes: ['month'],
      },
    },
    mergeableFields: {
      transactions: ['note', 'amountCents', 'type', 'category', 'date', 'month'],
      budgets: ['limitCents'],
    },
    metadata: {
      name: 'Monthly Accounting',
      description: 'Offline-first personal monthly accounting ledger with zero build overhead',
      category: 'finance',
      ageRating: '4+',
    },
    ...overrides,
  })
}

// ============================================================================
// Hero App B: L2 React/TSX Coach + Member Pilates Training & Booking App
// ============================================================================

const PILATES_TYPES_TS = `export type PilatesPlan = {
  subjectId: string
  title: string
  focus: string
  durationMin: number
  notes: string
  coachId: string
  status: 'active' | 'completed' | 'paused'
}

export type PilatesCheckin = {
  subjectId: string
  planId: string
  date: string
  durationMin: number
  notes: string
  rpe: number
  completed: boolean
}

export type PilatesSlot = {
  slotId: string
  date: string
  startTime: string
  title: string
  coachId: string
  status: 'open' | 'booked'
}

export type BookSlotResult = {
  bookingId: string
  slotId: string
  subjectId: string
  uniqueKey: string
  status: 'confirmed'
}
`

const PILATES_STYLE_CSS = `:root {
  color-scheme: light dark;
  --paper: #fafbfd;
  --cloud: #f2f4f8;
  --petal: rgba(255, 255, 255, 0.78);
  --ink: #1b2130;
  --ink-2: #586074;
  --hair: rgba(27, 33, 48, 0.08);
  --sky-600: #3f7be0;
  --sky-100: #e6f0fe;
  --leaf: #4fae86;
  --pollen: #f2b53a;
  --rose: #e66a78;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 400 15px/1.5 system-ui, sans-serif; }
main { max-width: 820px; margin: 0 auto; padding: 20px; }
.card {
  background: var(--petal); border: 1px solid var(--hair); border-radius: 22px;
  padding: 18px; margin-bottom: 16px;
}
.row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
button, input, select { font: inherit; color: inherit; border-radius: 14px; min-height: 44px; }
input, select { border: 1px solid var(--hair); background: var(--cloud); padding: 8px 12px; }
button { border: 1px solid var(--hair); background: var(--petal); padding: 0 16px; cursor: pointer; }
button.primary { background: linear-gradient(180deg, #eaf2ff, #d9e7fd); color: #2a5fc2; font-weight: 500; }
.pill { display: inline-block; padding: 4px 10px; border-radius: 999px; background: var(--sky-100); color: var(--sky-600); font-size: 12px; }
.alert { padding: 10px 14px; border-radius: 14px; background: #fce9ec; color: #b93e4e; margin: 10px 0; }
`

const PILATES_APP_TSX = `import React, { useEffect, useState } from 'react'
import type { BookSlotResult, PilatesCheckin, PilatesPlan, PilatesSlot } from './types.ts'

type RecordEnvelope<T> = {
  id: string
  collection: string
  body: T
  version: number
  createdAt: number
  updatedAt: number
}

declare global {
  interface Window {
    app: {
      info: { appId: string; releaseId: string; spaceId?: string }
      db: {
        list<T>(collection: string): Promise<{ items: Array<RecordEnvelope<T>> }>
        insert<T>(collection: string, id: string, body: T): Promise<RecordEnvelope<T>>
        update<T>(collection: string, id: string, patch: Partial<T>): Promise<RecordEnvelope<T>>
        subscribe(collection: string, listener: () => void): () => void
      }
      action: {
        invoke<T>(name: string, input: unknown): Promise<T>
      }
    }
  }
}

export function PilatesStudioApp({ title }: { title: string }) {
  const [plans, setPlans] = useState<Array<RecordEnvelope<PilatesPlan>>>([])
  const [checkins, setCheckins] = useState<Array<RecordEnvelope<PilatesCheckin>>>([])
  const [slots, setSlots] = useState<Array<RecordEnvelope<PilatesSlot>>>([])
  const [statusMessage, setStatusMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const [checkinNotes, setCheckinNotes] = useState('')
  const [checkinDuration, setCheckinDuration] = useState('45')

  async function refresh() {
    const [p, c, s] = await Promise.all([
      window.app.db.list<PilatesPlan>('plans'),
      window.app.db.list<PilatesCheckin>('checkins'),
      window.app.db.list<PilatesSlot>('slots'),
    ])
    setPlans(p.items)
    setCheckins(c.items)
    setSlots(s.items)
  }

  useEffect(() => {
    void refresh()
    const unsubs = [
      window.app.db.subscribe('plans', () => { void refresh() }),
      window.app.db.subscribe('checkins', () => { void refresh() }),
      window.app.db.subscribe('slots', () => { void refresh() }),
    ]
    return () => { for (const fn of unsubs) fn() }
  }, [])

  async function logCheckin(plan: RecordEnvelope<PilatesPlan>) {
    setErrorMessage('')
    const id = 'chk_' + Date.now()
    await window.app.db.insert<PilatesCheckin>('checkins', id, {
      subjectId: plan.body.subjectId,
      planId: plan.id,
      date: new Date().toISOString().slice(0, 10),
      durationMin: Math.max(5, Number(checkinDuration) || 45),
      notes: checkinNotes.trim() || 'Completed session',
      rpe: 7,
      completed: true,
    })
    setCheckinNotes('')
    setStatusMessage('Logged check-in for ' + plan.body.title)
    await refresh()
  }

  async function bookSlot(slot: RecordEnvelope<PilatesSlot>) {
    setErrorMessage('')
    try {
      const booking = await window.app.action.invoke<BookSlotResult>('book_slot', {
        slotId: slot.body.slotId,
        note: 'Booked via Pilates Studio app',
      })
      setStatusMessage('Confirmed slot ' + booking.slotId + ' (' + booking.bookingId + ')')
      await refresh()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Unable to book slot')
    }
  }

  return (
    <main>
      <header className="row" style={{ marginBottom: 16 }}>
        <h1>{title}</h1>
        <span className="pill">Shared Training Space</span>
      </header>
      {statusMessage && <p id="status">{statusMessage}</p>}
      {errorMessage && <p id="error" className="alert" role="alert">{errorMessage}</p>}

      <section className="card">
        <h2>Training Plans</h2>
        {plans.length === 0 ? (
          <p>No training plans assigned yet.</p>
        ) : (
          plans.map(plan => (
            <div key={plan.id} className="row" style={{ padding: '10px 0' }}>
              <div>
                <strong>{plan.body.title}</strong>
                <div>{plan.body.focus} · {plan.body.durationMin} min · {plan.body.notes}</div>
              </div>
              <button className="primary" onClick={() => { void logCheckin(plan) }}>
                Log Check-in
              </button>
            </div>
          ))
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <input
            id="checkin-notes"
            placeholder="Session notes"
            value={checkinNotes}
            onChange={e => setCheckinNotes(e.target.value)}
          />
          <input
            id="checkin-duration"
            type="number"
            min={5}
            max={180}
            value={checkinDuration}
            onChange={e => setCheckinDuration(e.target.value)}
          />
        </div>
      </section>

      <section className="card">
        <h2>Studio Booking Slots</h2>
        {slots.map(slot => (
          <div key={slot.id} className="row" style={{ padding: '8px 0' }}>
            <div>
              <strong>{slot.body.title}</strong>
              <div>{slot.body.date} {slot.body.startTime} · {slot.body.status}</div>
            </div>
            <button
              className="primary"
              disabled={slot.body.status === 'booked'}
              onClick={() => { void bookSlot(slot) }}
            >
              {slot.body.status === 'booked' ? 'Booked' : 'Book Slot'}
            </button>
          </div>
        ))}
      </section>

      <section className="card">
        <h2>Recent Check-ins ({checkins.length})</h2>
        {checkins.map(chk => (
          <div key={chk.id} style={{ padding: '6px 0' }}>
            <strong>{chk.body.date}</strong> · {chk.body.durationMin} min — {chk.body.notes}
          </div>
        ))}
      </section>
    </main>
  )
}
`

export function createPilatesTrainingAppProject(options: { title?: string } = {}): Project {
  const title = options.title ?? 'Pilates Coach & Member Studio'
  return {
    format: 1,
    kind: 'react',
    title,
    entry: 'src/main.tsx',
    files: {
      'src/main.tsx': `import React from 'react'
import { createRoot } from 'react-dom/client'
import { PilatesStudioApp } from './App.tsx'
import './style.css'

createRoot(document.getElementById('root')!).render(<PilatesStudioApp title=${JSON.stringify(title)} />)
`,
      'src/App.tsx': PILATES_APP_TSX,
      'src/types.ts': PILATES_TYPES_TS,
      'src/style.css': PILATES_STYLE_CSS,
    },
    dependencies: {},
    functions: {},
    tests: [
      { action: 'expectText', selector: 'h1', value: title },
    ],
  }
}

export async function createPilatesAppManifest(
  compiledHtml: string,
  overrides: Partial<AppManifest> = {},
): Promise<AppManifest> {
  const contentDigest = await computeContentDigest(compiledHtml)
  return parseAppManifest({
    appId: 'app_pilates_studio',
    releaseId: 'rel_pilates_studio_v1',
    version: 1,
    sdkVersion: CURRENT_SDK_VERSION,
    reactRuntimeVersion: REACT_RUNTIME_VERSION,
    contentDigest,
    title: 'Pilates Coach & Member Studio',
    kind: 'react',
    entry: 'src/main.tsx',
    permissions: ['storage', 'files', 'actions'],
    actions: {
      book_slot: {
        description: 'Atomically reserve a studio slot enforced by unique_key constraint',
        timeoutMs: 5000,
      },
    },
    dataSchema: {
      plans: {
        description: 'Subject-scoped Pilates training plans authored by coach',
        fields: {
          subjectId: { type: 'string', required: true },
          title: { type: 'string', required: true },
          focus: { type: 'string' },
          durationMin: { type: 'number', required: true },
          notes: { type: 'string' },
          coachId: { type: 'string', required: true },
          status: { type: 'string', required: true },
        },
        indexes: ['subjectId', 'status'],
        allowNonObjectBody: false,
      },
      checkins: {
        description: 'Subject-scoped trainee session check-ins',
        fields: {
          subjectId: { type: 'string', required: true },
          planId: { type: 'string', required: true },
          date: { type: 'string', required: true },
          durationMin: { type: 'number', required: true },
          notes: { type: 'string' },
          rpe: { type: 'number' },
          completed: { type: 'boolean', required: true },
        },
        indexes: ['subjectId', 'planId', 'date'],
        allowNonObjectBody: false,
      },
      slots: {
        description: 'Available studio booking time slots',
        fields: {
          slotId: { type: 'string', required: true },
          date: { type: 'string', required: true },
          startTime: { type: 'string', required: true },
          title: { type: 'string', required: true },
          coachId: { type: 'string', required: true },
          status: { type: 'string', required: true },
        },
        indexes: ['slotId', 'status'],
        allowNonObjectBody: false,
      },
      bookings: {
        description: 'Slot booking confirmations guarded by uniqueKey slot:<slotId>',
        fields: {
          slotId: { type: 'string', required: true },
          subjectId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          note: { type: 'string' },
        },
        indexes: ['slotId', 'subjectId'],
        allowNonObjectBody: false,
      },
    },
    mergeableFields: {
      plans: ['title', 'focus', 'durationMin', 'notes', 'status'],
      checkins: ['durationMin', 'notes', 'rpe', 'completed'],
    },
    metadata: {
      name: 'Pilates Coach & Member Studio',
      description: 'Multi-member coach and trainee training plans, check-ins, and slot booking',
      category: 'fitness',
      ageRating: '4+',
    },
    ...overrides,
  })
}
