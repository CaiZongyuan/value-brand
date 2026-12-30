import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Api, Message, User } from '../contracts/index.ts'
import { fixture } from '../messaging/tests/fixture.ts'
import { HttpError } from './index.ts'
import { forgetHistory, messageReader } from './messages.ts'

let f: ReturnType<typeof fixture>
beforeEach(() => { f = fixture() })
afterEach(() => {
  f.chat.close()
  f.db.close()
})

function client(user: User) {
  const paths: string[] = []
  const bytes: number[] = []
  const api: Api = async (path, init) => {
    paths.push(path)
    const response = await f.app.request(path, { ...init, headers: { 'x-user': user.id } })
    if (!response.ok) throw new HttpError('denied', response.status)
    const body = await response.text()
    bytes.push(Buffer.byteLength(body))
    return JSON.parse(body)
  }
  function open(id: string) {
    const reader = messageReader(api, '/api/conversations/' + id + '/messages')
    return async () => {
      const rows = await reader.read(new AbortController().signal)
      reader.remember(rows)
      return rows
    }
  }
  return { api, open, paths, bytes }
}

test('streaming and queued turns reload from the earliest live reply through completion', async () => {
  const { chat, alice, controls } = f
  const id = chat.main(alice)
  f.hold()
  for (let i = 0; i < 100; i++) {
    chat.post(id, { id: 'alice', name: 'alice', kind: 'human' }, 'history '.repeat(20), String(i))
  }
  chat.send(alice, id, { text: 'question', clientMessageId: 'one' })
  chat.send(alice, id, { text: 'follow up', clientMessageId: 'two' })
  const { open, paths, bytes } = client(alice)
  const load = open(id)
  const initial = await load()
  expect(initial).toHaveLength(104)
  controls[0].partial('answer')
  const partial = await load()
  expect(paths[1]).toBe('/api/conversations/' + id + '/messages?after=100')
  expect(partial).toEqual(await f.messages(id))
  expect(bytes[1]).toBeLessThan(bytes[0] / 10)
  expect(partial[101]).toMatchObject({ id: initial[101].id, text: 'answer', status: 'streaming' })
  await f.request(alice, 'runs/' + initial[103].runId + '/stop', {})
  controls[0].finish('answer complete')
  await Promise.resolve()
  const complete = await load()
  expect(complete).toEqual(await f.messages(id))
  expect(complete.slice(-3).map(row => row.status)).toEqual(['sent', 'sent', 'stopped'])
  expect(await open(id)()).toEqual(complete)
  expect(paths.at(-1)).toBe('/api/conversations/' + id + '/messages?after=102')
  expect(f.calls).toHaveLength(1)
})

test('reopening a room always checks the current membership, including leave and rejoin while away', async () => {
  const { chat, alice, bob, create, decide, request } = f
  const { id } = await create({ kind: 'group', memberIds: ['bob'] })
  await decide(bob, 'bob')
  const room = 'conversations/' + id
  const send = (text: string) => chat.send(alice, id, { text, clientMessageId: text })
  send('first')
  send('second')
  send('third')
  const phone = client(bob)
  const desktop = client(bob)
  const original: Message[] = await phone.open(id)()
  expect(original).toHaveLength(3)
  expect(await desktop.open(id)()).toEqual(original)
  expect(desktop.paths[0]).toBe('/api/' + room + '/messages')
  await request(bob, room + '/leave', {})
  await expect(desktop.open(id)()).rejects.toMatchObject({ status: 403 })
  send('during absence')
  await request(alice, room + '/invite', { memberIds: ['bob'] })
  await decide(bob, 'bob')
  const visible = send('visible')
  expect(await phone.open(id)()).toEqual([visible])
  expect(phone.paths.slice(-2)).toEqual(['/api/' + room + '/messages?after=1', '/api/' + room + '/messages'])
  send('next')
  send('last')
  expect(await phone.open(id)()).toEqual(await f.messages(id, bob))
  forgetHistory(phone.api, id)
  await phone.open(id)()
  expect(phone.paths.at(-1)).toBe('/api/' + room + '/messages')
  expect(f.calls).toHaveLength(0)
})
