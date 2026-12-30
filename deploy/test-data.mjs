// Executed inside the temporary production container by test.sh.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Centrifuge } from 'centrifuge'

const origin = process.argv[2] || process.env.BETTER_AUTH_URL
const headers = new Headers({ origin })
async function api(path, data) {
  const requestHeaders = new Headers(headers)
  if (data && !(data instanceof FormData)) {
    requestHeaders.set('content-type', 'application/json')
    data = JSON.stringify(data)
  }
  const response = await fetch('http://127.0.0.1:4310/api/' + path, {
    headers: requestHeaders, method: data ? 'POST' : 'GET', body: data,
  })
  assert.equal(response.status, 200, path)
  assert.equal(response.headers.get('access-control-allow-origin'), origin)
  return path.startsWith('files/') ? response.text() : response.json()
}

const info = await api('server-info')
assert.equal(info.development, false)
const login = await api('login', { email: 'owner@example.test', password: readFileSync(0, 'utf8').trim() })
assert.equal(login.user.role, 'admin')
headers.set('authorization', 'Bearer ' + login.token)
const { token } = await api('realtime/token')
const client = new Centrifuge('ws://realtime:8000/connection/websocket', {
  token,
  websocket: class extends WebSocket {
    constructor(url, protocols) {
      super(url, { protocols, headers: { origin } })
    }
  },
})
client.connect()
try {
  await client.ready(8000)
} finally {
  client.disconnect()
}

const checkpoint = '/data/agent/rehearsal.sqlite'
if (process.argv[1] === 'seed') {
  const db = new DatabaseSync('/data/app.sqlite', { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) AS total FROM auth_user').get().total, 1)
  const form = new FormData()
  form.append('file', new File(['deployment proof'], 'proof.txt'))
  const file = await api('files', form)
  const room = await api('conversations', { kind: 'main' })
  await api('conversations/' + room.id + '/messages', {
    text: 'Backup test', clientMessageId: 'backup-test', attachments: [file],
  })
  const start = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
  await api('personal', {
    action: 'plan', requestId: 'test-plan',
    plan: { mode: 'reminder', text: 'Check backup', repeat: 'once', start, zone: 'UTC' },
  })
  new DatabaseSync(checkpoint).exec('CREATE TABLE checkpoint(id INTEGER)')
  writeFileSync('/data/attachment', JSON.stringify({ instance: info.id, owner: login.user.id, room: room.id, file: file.id }))
} else {
  const saved = JSON.parse(readFileSync('/data/attachment', 'utf8'))
  assert.equal(info.id, saved.instance)
  assert.equal(login.user.id, saved.owner)
  assert.equal(await api('files/' + saved.file), 'deployment proof')
  const messages = await api('conversations/' + saved.room + '/messages')
  assert.ok(messages.some(message => message.text === 'Backup test' && message.attachments[0].id === saved.file))
  assert.ok((await api('personal')).plans.some(plan => plan.text === 'Check backup'))
  new DatabaseSync(checkpoint, { readOnly: true }).prepare('SELECT * FROM checkpoint').all()
}
