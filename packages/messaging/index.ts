import type { Context } from 'hono'
import { z } from 'zod'
import type { ContextChange } from '../contracts/agent.ts'
import type { Participant, User } from '../contracts/index.ts'
import { UserError, type App, type AppEnv, type Chat, type Services } from '../contracts/server.ts'
import { requireOnlineDevice, type DeviceGrant } from '../devices/registry.ts'
import { mountCommunityDeviceAdmin } from '../devices/community.ts'
import { createProposals } from './proposals.ts'
import { createRooms } from './rooms.ts'
import { createRuns } from './runs.ts'
import { fingerprint, Store } from './store.ts'

const id = z.string().min(1).max(256).refine(value => !!value.trim() && !value.includes('\0'))
const memberIds = z.array(id).max(256).transform(ids => [...new Set(ids)])
const command = z.object({ clientRequestId: id.optional() })
const decision = z.strictObject({ proposalId: id, action: z.enum(['confirm', 'cancel']) })
const contextChange: z.ZodType<ContextChange> = z.strictObject({
  version: z.int().nonnegative(), historyLimit: z.literal([0, 6, 12, 24, 48]),
  memoryEnabled: z.boolean(), boundary: z.enum(['keep', 'restart', 'restore']),
})
const invite = command.extend({ memberIds, delegateId: id.optional() })
const leave = z.object({ audienceVersion: z.int().positive().optional() })
const remove = leave.extend({ participantId: id })
const collaboration = z.strictObject({
  clientRequestId: id,
  agentIds: z.tuple([id, id]),
  text: z.string().trim().min(1).max(100000),
})
const create = invite.partial().extend({
  kind: z.enum(['main', 'topic', 'direct', 'group', 'ops']),
  peerId: id.optional(), title: z.string().trim().max(200).optional(), firstMessage: z.string().max(100000).optional(),
})
const draft = z.object({
  text: z.string().max(100000), clientMessageId: id, mentions: memberIds.default([]), replyTo: id.optional(),
  voiceCall: z.literal(true).optional(),
  attachments: z.array(z.object({ id, name: z.string(), mime: z.string(), size: z.number().int().nonnegative() }))
    .max(64).default([]),
  execution: z.strictObject({ deviceId: id, allowHandoff: z.boolean() }).optional(),
})
const page = z.object({
  before: z.coerce.number().int().positive().optional(), after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().max(500).optional(), q: z.string().max(500).optional(),
})

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    const field = result.error.issues[0].path.join('.')
    throw new UserError(field ? '请求参数有误，请检查 ' + field : '请提交有效的请求参数')
  }
  return result.data
}

async function body<T>(request: Request, schema: z.ZodType<T>) {
  const raw = await request.text()
  let input: unknown
  try {
    input = raw ? JSON.parse(raw) : {}
  } catch {
    throw new UserError('请提交有效的 JSON')
  }
  return parse(schema, input)
}

export function createChat(app: App, services: Services): Chat & { visibleFrom: (roomId: string, userId: string) => number } {
  const store = new Store(services)
  const { db } = store
  const runs = createRuns(store)
  const closeDevices = runs.community && mountCommunityDeviceAdmin(app, runs.community)
  const rooms = createRooms(store, runs.audienceChanged)
  const proposals = createProposals(store, rooms, runs.valid)

  const receipt = db.prepare(`SELECT id,fingerprint,seq FROM chat_messages
    WHERE conversationId=? AND senderId=? AND clientId=?`)

  // A slow request body may outlive the login checked by the HTTP middleware.
  function checkSession(userId: string, sessionId: string | undefined) {
    if (sessionId !== undefined && !db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?')
      .get(sessionId, userId, new Date().toISOString())) throw new UserError('请重新登录', 401)
  }

  function writeAs<T>(c: Context<AppEnv>, action: (userId: string, sessionId?: string) => T) {
    return store.write(() => {
      const userId = c.get('user').id
      const sessionId = c.get('authSession')?.id
      checkSession(userId, sessionId)
      return action(userId, sessionId)
    })
  }

  function replay(roomId: string, senderId: string, clientId: string, hash: string, from: number) {
    const previous = receipt.get(roomId, senderId, clientId)
    if (!previous) return
    if (Number(previous.seq) < from) throw new UserError('消息不存在或已超出可见范围', 403)
    if (previous.fingerprint !== hash) throw new UserError('消息 ID 已用于不同内容', 409)
    return store.message(roomId, String(previous.id), from)
  }

  function send(user: User, roomId: string, data: z.output<typeof draft>, sessionId?: string, localApp = false) {
    if (!data.text.trim() && !data.attachments.length) throw new UserError('请输入消息或添加附件')
    return store.write(() => {
      checkSession(user.id, sessionId)
      const { room, members, seat, sharedFrom, user: current } = store.access(roomId, user.id)
      if (data.voiceCall && room.kind !== 'main' && room.kind !== 'topic') throw new UserError('请在私人助手对话中发起通话')
      if (localApp) {
        if ((room.kind !== 'main' && room.kind !== 'topic') || room.ownerId !== current.id || members.length !== 2 ||
          !members.some(member => member.kind === 'agent' && member.participantId === 'agent:' + current.id)) {
          throw new UserError('请在本人的主对话或话题中制作应用', 403)
        }
        if (data.execution || data.voiceCall || data.replyTo || data.mentions.length || data.attachments.length) {
          throw new UserError('本机应用指令仅支持文字')
        }
      }
      const hash = fingerprint(localApp ? { ...data, localApp } : data)
      const clientId = 'send:' + data.clientMessageId
      const existing = replay(roomId, current.id, clientId, hash, seat.startSeq)
      if (existing) return existing
      let device: DeviceGrant | undefined
      if (data.execution) {
        if ((room.kind !== 'main' && room.kind !== 'topic') || room.ownerId !== current.id) {
          throw new UserError('只能在本人的主对话或话题中选择设备', 403)
        }
        if (!services.devices) throw new UserError('设备执行暂不可用，请选择服务端', 503)
        device = requireOnlineDevice(db, current.id, data.execution.deviceId, sessionId)
      }
      const targets = new Set(data.mentions)
      if (data.replyTo) {
        const original = store.message(roomId, data.replyTo, sharedFrom)
        if (original.sender.kind === 'agent') targets.add(original.sender.id)
      }
      if (data.mentions.some(id => !members.some(member => member.participantId === id))) {
        throw new UserError('提及对象不在当前会话中', 403)
      }
      if (data.attachments.length) data.attachments = services.files.verify(current, data.attachments)
      const source = store.append(roomId, store.participant(current.id), data, { clientId, fingerprint: hash, localApp })
      if (localApp) return source
      for (const member of members) {
        if (member.kind !== 'agent') continue
        if (room.kind === 'group' && !targets.has(member.participantId)) continue
        runs.enqueue(room, source, store.available(member.participantId), { device })
      }
      return source
    })
  }

  // Trusted module deliveries never enter the human wake-up path, even when the sender is a human.
  function post(roomId: string, sender: Participant, text: string, key: string) {
    return store.write(() => {
      const room = store.room(roomId)
      const member = store.members(roomId).find(m => m.participantId === sender.id && m.kind === sender.kind)
      if (!member) throw new UserError('发言者不在当前会话中', 403)
      if (room.kind === 'ops') store.access(roomId, room.ownerId)
      const clientId = 'post:' + key
      const hash = fingerprint(text)
      return replay(roomId, sender.id, clientId, hash, member.startSeq) ??
        store.append(roomId, store.available(sender.id), { text }, { clientId, fingerprint: hash })
    })
  }

  app.get('/api/participants', c => c.json(rooms.participants()))
  app.get('/api/conversations', c => c.json(store.write(() => rooms.list(c.get('user').id))))
  app.post('/api/conversations', async c => {
    const data = await body(c.req.raw, create)
    return c.json(writeAs(c, userId => rooms.view(rooms.create(userId, data), userId)))
  })
  app.get('/api/conversations/:id/messages', c => {
    const { room, seat } = store.access(c.req.param('id'), c.get('user').id)
    const { before, after, limit, q } = parse(page, c.req.query())
    const from = Math.max(seat.startSeq, (after ?? 0) + 1)
    return c.json(store.list(room.id, from, before ?? room.lastSeq + 1, limit, q, after !== undefined))
  })
  app.post('/api/conversations/:id/messages', async c => {
    const data = await body(c.req.raw, draft)
    const modes = c.req.queries('localApp')
    if (modes && (modes.length !== 1 || modes[0] !== '1')) throw new UserError('本机应用指令无效')
    return c.json(send(c.get('user'), c.req.param('id'), data, c.get('authSession')?.id, !!modes))
  })
  app.post('/api/conversations/:id/message-receipt', async c => {
    const { clientMessageId } = await body(c.req.raw, z.strictObject({ clientMessageId: id }))
    const message = writeAs(c, userId => {
      const { room, seat } = store.access(c.req.param('id'), userId)
      if ((room.kind === 'main' || room.kind === 'topic') && room.ownerId !== userId) throw new UserError('无权访问该会话', 403)
      const previous = receipt.get(room.id, userId, 'send:' + clientMessageId)
      if (previous && Number(previous.seq) >= seat.startSeq) return store.message(room.id, String(previous.id), seat.startSeq)
    })
    return message ? c.json(message) : c.body(null, 204)
  })
  app.get('/api/conversations/:id/context', c => c.json(store.context(c.req.param('id'), c.get('user').id)))
  app.post('/api/conversations/:id/context', async c => {
    const change = await body(c.req.raw, contextChange)
    return c.json(writeAs(c, userId => store.context(c.req.param('id'), userId, change)))
  })
  app.get('/api/conversations/:id/group-proposal', c =>
    c.json(store.write(() => proposals.read(c.req.param('id'), c.get('user').id))))
  app.post('/api/conversations/:id/group-proposal', async c => {
    const { proposalId, action } = await body(c.req.raw, decision)
    return c.json(writeAs(c, userId => proposals.decide(c.req.param('id'), userId, proposalId, action)))
  })
  app.get('/api/conversations/:id/collaborations', c => {
    const { room, user, sharedFrom } = store.access(c.req.param('id'), c.get('user').id)
    return c.json(db.prepare(`SELECT c.rootId, m.text FROM chat_collaborations c
      JOIN chat_runs r ON r.id=c.summaryId JOIN chat_messages m ON m.id=r.sourceId
      WHERE r.roomId=? AND r.requesterId=? AND r.audienceVersion=? AND m.seq>=?
        AND r.status IN ('queued','running') ORDER BY m.seq`).all(room.id, user.id, room.audienceVersion, sharedFrom))
  })
  app.post('/api/conversations/:id/collaborations', async c => {
    const data = await body(c.req.raw, collaboration)
    return c.json(writeAs(c, userId => runs.collaborate(userId, c.req.param('id'), data)))
  })
  app.post('/api/conversations/:id/read', async c => {
    const { seq } = await body(c.req.raw, z.object({ seq: z.number().int().nonnegative().optional() }))
    writeAs(c, userId => {
      const { seat, user, room } = store.access(c.req.param('id'), userId)
      const until = Math.min(seq ?? room.lastSeq, room.lastSeq)
      if (until <= seat.readSeq) return
      db.prepare('UPDATE chat_members SET readSeq=? WHERE roomId=? AND participantId=? AND endSeq IS NULL')
        .run(until, room.id, user.id)
      services.notify(user.id, 'read', room.id)
    })
    return c.json({ ok: true })
  })
  app.post('/api/runs/:id/stop', c => c.json(runs.control(c.get('user').id, c.req.param('id'), 'stop')))
  app.post('/api/runs/:id/retry', async c => {
    const { clientRequestId } = await body(c.req.raw, command)
    return c.json(writeAs(c, (userId, sessionId) => runs.control(userId, c.req.param('id'), 'retry', clientRequestId, sessionId)))
  })
  app.get('/api/invitations', c => c.json(store.write(() => rooms.invitations(c.get('user').id, c.req.query('all') === '1'))))
  app.post('/api/invitations/:id', async c => {
    const { accept } = await body(c.req.raw, z.object({ accept: z.boolean() }))
    return c.json(writeAs(c, userId => rooms.decide(c.req.param('id'), userId, accept ? 'accepted' : 'declined')))
  })
  app.post('/api/invitations/:id/cancel', c =>
    c.json(store.write(() => rooms.decide(c.req.param('id'), c.get('user').id, 'cancelled'))))
  app.post('/api/invitations/:id/withdraw', c =>
    c.json(writeAs(c, userId => rooms.withdrawAssistant(c.req.param('id'), userId))))
  app.post('/api/conversations/:id/invite', async c => {
    const data = await body(c.req.raw, invite)
    return c.json(writeAs(c, userId => rooms.invite(c.req.param('id'), userId, data)))
  })
  app.post('/api/conversations/:id/leave', async c => {
    const { audienceVersion } = await body(c.req.raw, leave)
    return c.json(writeAs(c, userId => rooms.remove(c.req.param('id'), userId, userId, audienceVersion)))
  })
  app.post('/api/conversations/:id/remove', async c => {
    const { participantId, audienceVersion } = await body(c.req.raw, remove)
    return c.json(writeAs(c, userId => rooms.remove(c.req.param('id'), userId, participantId, audienceVersion)))
  })
  app.post('/api/conversations/:id/close', c =>
    c.json(store.write(() => rooms.closeGroup(c.req.param('id'), c.get('user').id))))

  return {
    groupReaders(roomId) {
      const group = db.prepare("SELECT 1 FROM chat_rooms WHERE id=? AND kind='group' AND closed=0").get(roomId)
      if (!group) return new Map()
      return new Map(store.members(roomId).filter(member => member.kind === 'human')
        .map(member => [member.participantId, member.startSeq]))
    },
    visibleFrom: (roomId, userId) => store.access(roomId, userId).seat.startSeq,
    main: user => store.write(() => rooms.create(user.id, { kind: 'main' })),
    direct: (user, peerId) => store.write(() => rooms.create(user.id, { kind: 'direct', peerId })),
    send: (user, roomId, input) => send(user, roomId, parse(draft, input)),
    context: proposals.context, recordToolStep: runs.recordToolStep,
    post, valid: runs.valid, pump: runs.pump,
    close() {
      closeDevices?.()
      runs.close()
    },
  }
}
