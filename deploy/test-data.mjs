// Executed inside the temporary production container by test.sh.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'

const [, action, modules, mode, origin = process.env.BETTER_AUTH_URL] = process.argv
const base = 'http://127.0.0.1:4310/api/'
const headers = new Headers({ origin })
async function api(path, data) {
  const requestHeaders = new Headers(headers)
  if (data && !(data instanceof FormData)) {
    requestHeaders.set('content-type', 'application/json')
    data = JSON.stringify(data)
  }
  const response = await fetch(base + path, {
    headers: requestHeaders, method: data ? 'POST' : 'GET', body: data,
  })
  assert.equal(response.status, 200, path)
  assert.equal(response.headers.get('access-control-allow-origin'), origin)
  return path.startsWith('files/') ? response.text() : response.json()
}

const info = await api('server-info')
assert.equal(info.development, false)
assert.equal(info.community, modules === 'community')
const login = await api('login', { email: 'owner@example.test', password: readFileSync(0, 'utf8').trim() })
assert.equal(login.user.role, 'admin')
const saved = action === 'seed' ? null : JSON.parse(readFileSync('/data/attachment', 'utf8'))
headers.set('authorization', 'Bearer ' + (saved?.token ?? login.token))
headers.set('x-expected-user', login.user.id)
assert.equal((await api('me')).id, login.user.id)

async function* events() {
  const response = await fetch(base + 'realtime/events', { headers, signal: AbortSignal.timeout(15000) })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), origin)
  assert.equal(response.headers.get('content-type').split(';')[0], 'text/event-stream')
  const stream = Readable.fromWeb(response.body)
  try {
    for await (const line of createInterface({ input: stream })) {
      if (!line.startsWith('data:')) continue
      const event = JSON.parse(line.slice(5))
      assert.deepEqual(Object.keys(event), ['seq'])
      assert.ok(Number.isSafeInteger(event.seq) && event.seq >= 0)
      yield event.seq
    }
    assert.fail('Unexpected end of SSE stream')
  } finally {
    stream.destroy()
  }
}

let client
if (mode === 'centrifugo') {
  const { Centrifuge } = await import('centrifuge')
  const { token } = await api('realtime/token')
  client = new Centrifuge('ws://realtime:8000/connection/websocket', {
    token,
    websocket: class extends WebSocket {
      constructor(url, protocols) {
        super(url, { protocols, headers: { origin } })
      }
    },
  })
  client.connect()
  await client.ready(8000)
} else {
  assert.equal(info.capabilities.realtimeSse, true)
  assert.deepEqual(Object.keys(process.env).filter(key => key.startsWith('CENTRIFUGO_')), [])
  assert.equal((await fetch(base + 'realtime/token', { headers })).status, 503)
}

const checkpoint = '/data/agent/rehearsal.sqlite'
const stream = info.capabilities?.realtimeSse && events()
const cursor = stream ? (await stream.next()).value : 0
if (!saved) {
  const db = new DatabaseSync('/data/app.sqlite', { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) AS total FROM auth_user').get().total, 1)
  const form = new FormData()
  form.append('file', new File(['deployment proof'], 'proof.txt'))
  const file = await api('files', form)
  const publication = client && once(client, 'publication', { signal: AbortSignal.timeout(10000) })
  const room = await api('conversations', { kind: 'main' })
  await api('conversations/' + room.id + '/messages', {
    text: 'Backup test', clientMessageId: 'backup-test', attachments: [file],
  })
  const start = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
  await api('personal', {
    action: 'plan', requestId: 'test-plan',
    plan: { mode: 'reminder', text: 'Check backup', repeat: 'once', start, zone: 'UTC' },
  })
  if (stream) assert.ok((await stream.next()).value > cursor)
  if (publication) assert.equal((await publication)[0].channel, 'personal:#' + login.user.id)
  assert.ok((await api('sync?after=' + cursor)).cursor > cursor)
  new DatabaseSync(checkpoint).exec('CREATE TABLE checkpoint(id INTEGER)')
  writeFileSync('/data/attachment', JSON.stringify({
    instance: info.id, owner: login.user.id, token: login.token, room: room.id, file: file.id, cursor,
  }), { mode: 0o600 })
} else {
  assert.equal(info.id, saved.instance)
  assert.equal(login.user.id, saved.owner)
  if (stream) assert.ok(cursor > saved.cursor)
  assert.ok((await api('sync?after=' + saved.cursor)).cursor > saved.cursor)
  assert.equal(await api('files/' + saved.file), 'deployment proof')
  const messages = await api('conversations/' + saved.room + '/messages')
  assert.equal(messages.filter(message => message.text === 'Backup test' && message.attachments[0].id === saved.file).length, 1)
  assert.ok((await api('personal')).plans.some(plan => plan.text === 'Check backup'))
  new DatabaseSync(checkpoint, { readOnly: true }).prepare('SELECT * FROM checkpoint').all()
}
if (stream) await stream.return()
client?.disconnect()
