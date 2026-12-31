import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { legacy, sse } from './events.mjs'
import { distribution, emit, monitor, ms, now } from './metrics.mjs'

async function openBatch(io, n, expected) {
  const start = now()
  const all = await Promise.allSettled(Array.from({ length: n }, async () => {
    const stream = await sse(io, io.users[1])
    if (stream.last !== expected) io.problem('initial seq mismatch')
    return stream
  }))
  const streams = all.filter(result => result.status === 'fulfilled').map(result => result.value)
  const firstMs = streams.map(s => ms(s.frames[0].at - start))
  return { streams, firstMs, failed: n - streams.length }
}

async function pull(io, account, after, messages, target) {
  const page = await io.api('sync?compact=1&after=' + after, account)
  const synced = now()
  const rows = await io.api(io.path + '?after=' + (messages[0].seq - 1), account)
  const visible = now()
  const ok = !page.more && page.cursor >= target && page.changes.some(c => c.kind === 'conversation' && c.key === io.room.id)
    && rows.length === messages.length && rows.every((row, i) => row.id === messages[i].id && row.text === messages[i].text)
  if (!ok) io.problem('message reconciliation')
  return { synced, visible, ok, rows: rows.length }
}

export async function scale(io, hold) {
  const streams = []
  try {
    for (const count of [1, 20, 100, 500, 1000]) {
      const added = await openBatch(io, count - streams.length, io.cursor(io.users[1]))
      streams.push(...added.streams)
      const idle = monitor()
      await wait(hold * 1000)
      const resting = idle()
      const measure = monitor()
      const observations = []
      for (let i = 0; i < 3; i++) {
        await wait(i * 83)
        const cursor = io.cursor(io.users[1])
        const start = now()
        const message = await io.send()
        const ack = now()
        const target = cursor + 1
        const hints = streams.map(s => s.until(target))
        // One normal consumer does a full pull at each level. The reconnect burst below pulls on every socket.
        const first = await hints[0]
        const view = first && await pull(io, io.users[1], cursor, [message], target)
        const hintMs = (await Promise.all(hints)).map(frame => frame ? ms(frame.at - start) : null)
        observations.push({ ackMs: ms(ack - start), hintMs, syncAfterHintMs: view && ms(view.synced - first.at),
          visibleMs: view && ms(view.visible - start), verified: view?.ok ?? false })
      }
      const hints = observations.flatMap(o => o.hintMs)
      const received = hints.filter(Number.isFinite).length
      const live = streams.filter(s => !s.closedAt).length
      const missing = count * observations.length - received
      if (missing || added.failed || live !== count) io.problem('incomplete SSE level')
      emit('sse-' + count, { live, failed: added.failed, firstMs: distribution(added.firstMs), received, missing,
        hintMs: distribution(hints), visibleMs: distribution(observations.map(o => o.visibleMs)) },
      { firstMs: added.firstMs, resting, resources: measure(), observations })
    }
  } finally {
    for (const s of streams) s.close()
  }
  await wait(250)
  const cursor = io.cursor(io.users[1])
  const gap = []
  for (let i = 0; i < 3; i++) gap.push(await io.send())
  const measure = monitor()
  const start = now()
  const target = cursor + gap.length
  const firstMs = Array(1000).fill(null)
  const visibleMs = Array(1000).fill(null)
  const syncAfterHintMs = Array(1000).fill(null)
  await Promise.allSettled(Array.from({ length: 1000 }, async (_, i) => {
    const s = await sse(io, io.users[1])
    try {
      const first = s.frames[0]
      firstMs[i] = ms(first.at - start)
      if (first.seq !== target) io.problem('reconnect seq mismatch')
      const view = await pull(io, s.account, cursor, gap, target)
      syncAfterHintMs[i] = ms(view.synced - first.at)
      if (view.ok) visibleMs[i] = ms(view.visible - start)
    } finally { s.close() }
  }))
  const failed = firstMs.filter(x => x === null).length
  const verified = visibleMs.filter(Number.isFinite).length
  if (verified !== 1000) io.problem('reconnect incomplete')
  emit('reconnect', { attempted: 1000, failed, verified, gap: gap.length, firstMs: distribution(firstMs),
    syncAfterHintMs: distribution(syncAfterHintMs), visibleMs: distribution(visibleMs) },
  { firstMs, syncAfterHintMs, visibleMs, resources: measure() })
}

export async function slowReader(io) {
  const [slow, live] = await Promise.all([sse(io, io.users[1]), sse(io, io.users[1])])
  const measure = monitor()
  try {
    const cursor = slow.last
    slow.pause()
    const start = now()
    const gap = []
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 10; j++) gap.push(await io.send())
      await wait(275)
    }
    const target = cursor + gap.length
    const fast = await live.until(target)
    const beforeResume = slow.last
    const resumed = now()
    slow.resume()
    const latest = await slow.until(target)
    const view = await pull(io, slow.account, cursor, gap, target)
    if (!fast || !latest || beforeResume !== cursor) io.problem('slow reader recovery')
    const stale = await io.request('sync?after=9007199254740991', slow.account, undefined, { expected: [409] })
    const snapshot = await io.api('sync?compact=1&after=0', slow.account)
    const restored = await io.api(io.path + '?limit=1', slow.account)
    if (snapshot.cursor !== target || restored[0]?.id !== gap.at(-1).id) io.problem('cursor reset')
    emit('slow-reader', { pausedMs: ms(resumed - start), writes: gap.length, liveFrames: live.frames.length - 1,
      slowFrames: slow.frames.length - 1, pausedAdvance: beforeResume - cursor, received: view.rows, verified: view.ok,
      resumeHintMs: latest && ms(latest.at - resumed), resumeVisibleMs: ms(view.visible - resumed), staleCursor: stale.status },
    { resources: measure() })
  } finally {
    live.close()
    slow.close()
  }
}

async function family(io) {
  const [owner, editor] = io.users
  const rooms = 'light-apps/spaces'
  const items = Array.from({ length: 20 }, (_, i) => ({ id: 'i' + i, text: 'Item ' + i, checked: false }))
  const space = await io.api(rooms, owner, { requestId: randomUUID(), kind: 'list', title: 'Family', state: { items } })
  const route = rooms + '/' + space.id
  await io.api(route + '/invites', owner, { requestId: randomUUID(), recipientId: editor.user.id, role: 'editor' })
  const [invite] = await io.api(rooms + '/invites', editor)
  await io.api(rooms + '/invites/' + invite.id + '/accept', editor, {})
  const grants = [space.itemGrant, (await io.api(route, editor)).itemGrant]
  let version = space.version
  let lastEdit
  async function pair(index) {
    const changes = [{ op: 'check', itemId: 'i0', checked: index % 2 === 0 },
      { op: 'rename', itemId: 'i1', text: 'Tickets ' + index }]
    const commands = changes.map((change, i) => ({ requestId: randomUUID(), version, change, itemGrant: grants[i] }))
    const edit = (i, command) => io.request(route + '/items', io.users[i], command, { expected: [200, 409] })
    const first = await Promise.all(commands.map((cmd, i) => edit(i, cmd)))
    const conflict = first.findIndex(result => result.status === 409)
    io.check(conflict >= 0 && first[1 - conflict].status === 200, 'expected one version conflict')
    const current = await io.api(route, io.users[conflict])
    commands[conflict].version = current.version
    const retry = await edit(conflict, commands[conflict])
    version += 2
    io.check(retry.status === 200 && retry.data.version === version, 'family merge failed')
    lastEdit = commands[1]
    const valid = detail => detail.version === version && detail.state.items.length === 20
      && detail.state.items[0].checked === changes[0].checked && detail.state.items[1].text === changes[1].text
    return { writes: 2, statuses: [...first, retry].map(r => r.status), httpMs: [...first, retry].map(r => r.duration),
      async verify(account, after) {
        const page = await io.api('sync?compact=1&after=' + after, account)
        const synced = now()
        const result = await io.api(route, account)
        const ok = page.cursor === after + 2 && page.changes.some(c => c.kind === 'lightSpace' && c.key === space.id) && valid(result)
        if (!ok) io.problem('family reconciliation')
        return { synced, visible: now(), ok }
      } }
  }
  async function revoke() {
    const replay = await io.api(route + '/items', editor, lastEdit)
    io.check(replay.version === version, 'replay created an extra version')
    const removal = await io.request(route + '/members/' + editor.user.id, owner, undefined, { method: 'DELETE', expected: [204] })
    const read = await io.request(route, editor, undefined, { expected: [404] })
    const write = await io.request(route + '/items', editor, lastEdit, { expected: [404] })
    emit('member-removal', { version, replayVersion: replay.version, remove: removal.status, read: read.status, write: write.status })
  }
  return { pair, revoke }
}

async function interactive(io, streams, kind, submit) {
  const rounds = []
  const measure = monitor()
  for (let i = 0; i < 12; i++) {
    // Vary the send phase reproducibly instead of locking every write to the previous notification tick.
    await wait((i * 73) % 250)
    const cursors = streams.map(s => io.cursor(s.account))
    const start = now()
    const action = await submit(i)
    const ack = now()
    const views = await Promise.all(streams.map(async (s, j) => {
      // Wait for the hint covering BOTH writes if the check and rename arrived separately.
      const frame = await s.until(cursors[j] + action.writes)
      if (!frame) {
        io.problem(kind + ' missing hint')
        return null
      }
      const view = await action.verify(s.account, cursors[j])
      // ACK marks the HTTP response. It can arrive after the hint.
      // Visibility ends when the second HTTP read contains the expected content.
      return { hintMs: ms(frame.at - start), ackToHintMs: ms(frame.at - ack), syncAfterHintMs: ms(view.synced - frame.at),
        visibleMs: ms(view.visible - start), verified: view.ok }
    }))
    rounds.push({ ackMs: ms(ack - start), httpMs: action.httpMs, statuses: action.statuses, views })
  }
  const views = rounds.flatMap(r => r.views).filter(Boolean)
  const summary = { rounds: rounds.length, verified: views.filter(v => v.verified).length,
    ackMs: distribution(rounds.map(r => r.ackMs)), conflicts: rounds.flatMap(r => r.statuses).filter(x => x === 409).length }
  for (const key of ['hintMs', 'ackToHintMs', 'syncAfterHintMs', 'visibleMs']) summary[key] = distribution(views.map(v => v[key]))
  emit(kind, summary, { rounds, resources: measure() })
}

export async function fourSessions(io, accounts) {
  io.check(new Set(accounts.map(a => a.token)).size === 4, 'Expected four sessions')
  const connect = io.sse ? sse : legacy
  const streams = await Promise.all(accounts.map(a => connect(io, a)))
  try {
    await interactive(io, streams, 'direct', async i => {
      const message = await io.send(accounts[i % 2])
      return { writes: 1, statuses: [200], verify: (account, after) => pull(io, account, after, [message], after + 1) }
    })
    if (io.family) {
      const space = await family(io)
      await interactive(io, streams, 'family', space.pair)
      await space.revoke()
    }
    const revoked = streams.at(-1)
    const start = now()
    await io.api('logout', revoked.account, {})
    const denied = await io.request('me', revoked.account, undefined, { expected: [401] })
    await revoked.until(Infinity, 16500)
    const cursor = io.cursor(io.users[1])
    const message = await io.send()
    const sameUser = await streams[1].until(cursor + 1)
    const sibling = await pull(io, io.users[1], cursor, [message], cursor + 1)
    const leaked = revoked.frames.filter(frame => frame.seq > cursor).length
    if (!revoked.closedAt || leaked || !sameUser || !sibling.ok) io.problem('session revocation')
    emit('logout', { closeMs: revoked.closedAt && ms(revoked.closedAt - start), me: denied.status, leaked,
      siblingHint: !!sameUser, siblingVisible: sibling.ok, frames: streams.map(s => s.frames.length) })
  } finally {
    for (const s of streams) s.close()
  }
}
