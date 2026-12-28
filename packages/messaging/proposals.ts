import { z } from 'zod'
import type { Participant } from '../contracts/index.ts'
import { UserError, type AgentContext, type Run, type ToolSpec } from '../contracts/server.ts'
import type { createRooms } from './rooms.ts'
import type { Store } from './store.ts'

const search = z.strictObject({ query: z.string().trim().max(200).optional() })
const offset = z.int().nonnegative().optional().describe('下一页使用上次的 nextOffset / Continue at nextOffset')
const groupQuery = search.extend({ view: z.enum(['count', 'list', 'unread']).optional(), offset })
const memberQuery = z.strictObject({
  groupId: z.string().min(1).max(256), kind: z.enum(['human', 'agent']).optional(), offset,
})
const proposal = z.strictObject({
  title: z.string().trim().min(1).max(200),
  memberIds: z.array(z.string().min(1).max(256)).min(1).max(256),
  excludedIds: z.array(z.string().min(1).max(256)).max(256).optional()
    .describe('用户提及但明确要求排除的联系人 ID'),
  firstMessage: z.string().trim().min(1).max(100000),
})
const lifetime = 7 * 86_400_000

export type GroupProposalCard = {
  id: string
  title: string
  members: (Participant & { sameName?: boolean })[]
  omitted?: string[]
  firstMessage: string
  expiresAt: number
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired'
  groupId: string | null
}
type Row = Omit<GroupProposalCard, 'members'> & { members: string }

export function createProposals(store: Store, rooms: ReturnType<typeof createRooms>, valid: (run: Run) => boolean) {
  const { db, services } = store

  function authorize(roomId: string, userId: string) {
    const { room, members } = store.access(roomId, userId)
    if (room.ownerId !== userId || (room.kind !== 'main' && room.kind !== 'topic') || members.length !== 2 ||
        !members.some(member => member.participantId === 'agent:' + userId && member.kind === 'agent')) {
      throw new UserError('请在本人的私人助手对话中处理群聊事务', 403)
    }
    return room
  }

  function contacts(owner: string) {
    const people: Participant[] = services.users().filter(user => user.id !== owner)
      .map(({ id, name }) => ({ id, name, kind: 'human' }))
    if (services.community) people.push(store.available('agent:events'))
    return people
  }

  function read(roomId: string, userId: string, proposalId?: string): GroupProposalCard | null {
    const room = authorize(roomId, userId)
    const row = db.prepare(`SELECT id,title,members,firstMessage,expiresAt,status,groupId
      FROM chat_group_proposals WHERE roomId=? AND ownerId=? AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1`)
      .get(roomId, userId, proposalId ?? null, proposalId ?? null) as Row | undefined
    if (!row) return null
    if (row.status === 'pending' && row.expiresAt <= Date.now()) {
      db.prepare("UPDATE chat_group_proposals SET status='expired' WHERE id=?").run(row.id)
      row.status = 'expired'
      store.notifyRoom(roomId)
    }
    if (!proposalId && row.status !== 'pending') {
      const latest = db.prepare('SELECT 1 FROM chat_messages WHERE runId=? AND seq=?').get(row.id, room.lastSeq)
      if (!latest) return null
    }
    const members: GroupProposalCard['members'] = JSON.parse(row.members)
    const source = db.prepare('SELECT m.text FROM chat_runs r JOIN chat_messages m ON m.id=r.sourceId WHERE r.id=? AND r.roomId=?').get(row.id,roomId)
    const omitted = source ? unselected(String(source.text), contacts(userId), members.map(m => m.id)) : []
    return { ...row, members, ...(omitted.length ? {omitted: omitted.map(person=>person.name)} : {}) }
  }

  function unselected(text:string, people:Participant[], selected:string[]) {
    return people.filter(person => person.name.length > 1 && text.includes(person.name) && !selected.includes(person.id))
  }

  function prepare(run: Run, data: z.output<typeof proposal>) {
    const roomId = run.conversationId
    const owner = run.requester.id
    const people = contacts(owner)
    const missing = unselected(run.source.text, people, [...data.memberIds, ...data.excludedIds ?? []])
    if (missing.length) {
      return '还没有生成卡片。请核对提到的这些联系人：' + JSON.stringify(missing) +
        '。将需要邀请的完整名单一次性放入 memberIds，用户明确排除的放入 excludedIds，不确定时先追问。'
    }
    const available = new Map(people.map(person => [person.id, person]))
    const members = [...new Set(data.memberIds)].map(id => {
      const person = available.get(id)
      if (!person) throw new UserError('请从可邀请的联系人中选择成员', 403)
      const sameName = people.some(other => other.id !== id && other.name === person.name)
      return sameName ? { ...person, sameName } : person
    })
    const existing = read(roomId, owner, run.id)
    if (existing) {
      if (existing.status !== 'pending' || existing.title !== data.title || existing.firstMessage !== data.firstMessage ||
          JSON.stringify(existing.members) !== JSON.stringify(members)) {
        throw new UserError('本次请求已生成建群卡片，请让本人重新发起修改。', 409)
      }
    } else {
      db.prepare(`UPDATE chat_group_proposals SET status='cancelled' WHERE roomId=? AND status='pending'`).run(roomId)
      db.prepare(`INSERT INTO chat_group_proposals (id,roomId,ownerId,title,members,firstMessage,expiresAt,status)
        VALUES (?,?,?,?,?,?,?,'pending')`)
        .run(run.id, roomId, owner, data.title, JSON.stringify(members), data.firstMessage, Date.now() + lifetime)
      store.notifyRoom(roomId)
    }
    return '已生成建群卡片，拟邀请名单：' + members.map(m=>m.name).join('、') + '。等待本人点击确认。尚未创建群聊或发送邀请和消息。'
  }

  function context(run: Run): AgentContext {
    const owner = run.requester.id
    const permitted = () => run.scope === 'private' && run.agent.kind === 'agent' && run.agent.id === 'agent:' + owner &&
      (run.agent.ownerId === undefined || run.agent.ownerId === owner) && run.source.sender.kind === 'human' &&
      run.source.sender.id === owner && run.source.conversationId === run.conversationId && valid(run)
    if (!permitted()) return { instructions: '', tools: [] }
    function tool<T>(name: string, description: string, schema: z.ZodType<T>, execute: (data: T) => string): ToolSpec {
      return {
        name, description, parameters: z.toJSONSchema(schema),
        async execute(input, signal) {
          signal.throwIfAborted()
          if (!permitted()) throw new UserError('私人对话授权已失效', 403)
          authorize(run.conversationId, owner)
          const parsed = schema.safeParse(input)
          if (!parsed.success) throw new UserError('请检查群聊工具参数。')
          return execute(parsed.data)
        },
      }
    }
    return {
      instructions: [
        '问「我有几个群」或 How many groups am I in? 必须调用 list_my_groups({"view":"count"})，直接回答 total。',
        '查群名或未读用 list_my_groups，查待处理邀请用 list_my_invitations。按群名查成员时先取得唯一群 ID，再用 list_group_members。同名先追问。',
        'For group questions use list_my_groups (view=count for totals, unread for unread groups). Resolve the group before list_group_members. Ask if ambiguous. Use list_my_invitations for pending invites.',
        '仅在本人要求建群时，先用 list_contacts({}) 取得完整名单。活动助手和你的身份不同，用户提及的真人与助手都要核对。同名或不明确时先追问。' +
          '用 propose_group 准备一张卡片，替换本话题上次待确认的方案。首条消息只写本人愿意向群内分享的内容。' +
          '你和本人会自动加入。请本人核对卡片并点击确认建群，口头同意不能代替点击。',
      ].join('\n'),
      tools: [
        tool('list_my_groups', '本人当前群聊。count 仅计数，默认 list 按群名 query 筛选，unread 列有未读的群。Count or list my joined groups, unread messages and member counts. total covers all matching groups.',
          groupQuery, input => JSON.stringify(rooms.myGroups(owner, input))),
        tool('list_group_members', '按 list_my_groups 的群 ID 查当前成员。List group members by groupId, kind=agent for assistants only or human for people.',
          memberQuery, input => JSON.stringify(rooms.groupMembers(owner, input))),
        tool('list_my_invitations', '查询待本人处理的入群邀请。List pending group invitations for me and my assistant.',
          z.strictObject({ offset }), ({ offset }) => JSON.stringify(rooms.pendingInvitations(owner, offset))),
        tool('list_contacts', '列出可邀请的真人和已启用的活动助手，可用 query 按姓名筛选。', search, ({ query }) => {
          return JSON.stringify(contacts(owner).filter(person => !query || person.name.includes(query)))
        }),
        tool('propose_group', '拟定群名 title、邀请名单 memberIds（使用联系人 ID）和首条消息 firstMessage，交本人确认。',
          proposal, input => store.write(() => prepare(run, input))),
      ],
    }
  }

  function decide(roomId: string, userId: string, id: string, action: 'confirm' | 'cancel') {
    const card = read(roomId, userId, id)
    if (!card) throw new UserError('建群卡片不存在', 404)
    const status = action === 'confirm' ? 'confirmed' : 'cancelled'
    if (card.status === status || card.status === 'expired') return card
    if (card.status !== 'pending') throw new UserError('建群卡片已处理，请查看最新状态', 409)
    if (action === 'confirm') {
      const available = new Map(contacts(userId).map(person => [person.id, person]))
      if (card.members.some(person => available.get(person.id)?.name !== person.name)) {
        throw new UserError('邀请对象已变更，请重新核对名单并发起建群。', 409)
      }
      card.groupId = rooms.create(userId, {
        kind: 'group', title: card.title, firstMessage: card.firstMessage, memberIds: card.members.map(person => person.id),
        delegateId: 'agent:' + userId, clientRequestId: 'proposal:' + id,
      })
    }
    db.prepare('UPDATE chat_group_proposals SET status=?,groupId=? WHERE id=?').run(status, card.groupId, id)
    store.notifyRoom(roomId)
    return { ...card, status }
  }

  return { context, read, decide }
}
