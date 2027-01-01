import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { TestApp, type TestContext } from '../../../tests/helpers/router.ts'
import type { Message, Participant, User } from '../../contracts/index.ts'
import { UserError, type AgentContext, type Personal, type Run, type Services, type ToolSpec } from '../../contracts/server.ts'
import { followUps } from '../follow-up/items.ts'
import { command, eventInput, goalProposal, parse, planInput, profileInput, skillInput } from '../input.ts'
import { chatSource, PersonalData, withdrawalRequest } from '../personal.ts'
import { Store } from '../store.ts'
import { openCard, receiptTimeout, type Attention, type Dashboard, type Proposal } from '../types.ts'

export const alice: User = { id: 'alice', name: '小雨', email: 'alice@example.test', role: 'user' }
export const admin: User = { id: 'admin', name: '管理员', email: 'admin@example.test', role: 'admin' }

export function mountTestPersonal(app: TestApp, services: Services): Personal & { valid: (run: Run) => boolean } {
  const store = new Store(services)
  const data = new PersonalData(store)
  const { scheduler } = data
  const valid = (run: Run) => scheduler.valid(run)
  const sessions = services.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='auth_session'").get()
    ? services.db.prepare('SELECT 1 FROM auth_session WHERE id=? AND userId=? AND expiresAt>?') : undefined

  function writeAs<T>(c: TestContext, action: (user: User) => T) {
    return store.transaction(() => {
      const owner = c.get('user').id
      const session = c.get('authSession')
      if (sessions && (!session || !sessions.get(session.id, owner, new Date().toISOString()))) {
        throw new UserError('请重新登录', 401)
      }
      return action(store.account(owner))
    })
  }

  function privateRun(run: Run) {
    const id = run.requester.id
    return run.scope === 'private' && run.agent.kind === 'agent' && run.agent.id === 'agent:' + id
      && (run.agent.ownerId === undefined || run.agent.ownerId === id) && run.source.sender.kind === 'human'
      && run.source.sender.id === id && run.source.conversationId === run.conversationId
      && services.users().some(user => user.id === id && user.role === run.requester.role)
      && (run.id.startsWith('plan:') ? valid(run) : services.chat.valid(run) && store.privateRoom(id, chatSource(run.source)))
  }

  function tools(run: Run): ToolSpec[] {
    const owner = run.requester.id
    function tool<T>(name: string, description: string, schema: z.ZodType<T>, execute: (params: T) => string): ToolSpec {
      return {
        name, description, parameters: z.toJSONSchema(schema),
        async execute(input, signal) {
          signal.throwIfAborted()
          if (owner !== run.requester.id || run.id.startsWith('plan:') || !privateRun(run)) throw new UserError('私人对话授权已失效', 403)
          return execute(parse(schema, input))
        },
      }
    }
    function suggest(proposal: Proposal) {
      const key = 'proposal:' + proposal.kind + ':' + run.source.id
      const payload = proposal.kind === 'calendar' ? { ...proposal.event, id: undefined } : proposal
      store.once(owner, key, payload, () => data.propose(owner, chatSource(run.source), proposal))
      return '已提交确认卡，请用户查看并决定。尚未执行。'
    }
    return [
      tool('propose_calendar', '生成手机日历确认卡。', eventInput, event => suggest({ kind: 'calendar', event: { ...event, id: randomUUID() } })),
      tool('propose_plan', '为本人提议计划。', planInput, plan => suggest({ kind: 'plan', plan })),
      tool('propose_goal', '提议分步目标。', goalProposal, ({ previous, ...goal }) => suggest({ kind: 'goal', goal, previous })),
      tool('propose_skill', '提议个人技能。', skillInput, skill => suggest({ kind: 'skill', skill })),
    ]
  }

  function context(run: Run): AgentContext {
    if (!privateRun(run)) return { instructions: '', tools: [] }
    return { instructions: '', tools: run.id.startsWith('plan:') ? [] : tools(run) }
  }

  app.get('/api/profile', c => c.json(store.settings(store.account(c.get('user').id)).profile))
  app.post('/api/profile', async c => {
    const profile = parse(profileInput, await c.req.json().catch(() => null))
    writeAs(c, user => {
      const current = store.settings(user)
      store.put(user.id, 'settings', { ...current, profile, version: current.version + 1 })
    })
    return c.json(profile)
  })
  app.get('/api/personal', c => {
    const user = store.account(c.get('user').id)
    const dashboard: Dashboard = {
      ...store.settings(user), memories: store.list(user.id, 'memory'), skills: store.list(user.id, 'skill'),
      plans: store.list(user.id, 'plan'), cards: store.list(user.id, 'card').map(card => data.preview(user.id, card)), runs: store.list(user.id, 'run'),
    }
    return c.json(dashboard)
  })
  app.get('/api/personal/attention', c => {
    const user = store.account(c.get('user').id)
    const now = Date.now()
    const groups = followUps({
      notifications: store.settings(user).notifications,
      cards: store.list(user.id, 'card').filter(openCard).map(card => data.preview(user.id, card)),
      plans: store.list(user.id, 'plan'),
      runs: store.list(user.id, 'run'),
    }, now)
    let nextChange = groups.nextChange
    const decisions = groups.decisions.filter(({ item }) => {
      if (!('kind' in item) || item.state !== 'writing' || item.updated + receiptTimeout <= now) return true
      nextChange = Math.min(nextChange, item.updated + receiptTimeout)
      return false
    })
    const first = decisions[0]?.item
    let device: Attention['device']
    if (!first && groups.decisions.length) device = 'writing'
    if (first && 'kind' in first && first.kind === 'calendar' && first.state !== 'pending') {
      device = first.state === 'waiting' ? 'waiting' : 'unknown'
    }
    return c.json({
      decisions: decisions.length, device, issues: groups.issues.length, deadlines: groups.deadlines.length,
      running: [...groups.agenda, ...groups.deadlines].filter(row => row.run).length,
      nextChange,
    } satisfies Attention)
  })
  app.get('/api/personal/pending', c => {
    const user = store.account(c.get('user').id)
    const roomId = c.req.query('roomId')
    const cards = store.list(user.id, 'card').filter(card => card.source.roomId === roomId)
      .map(card => data.preview(user.id, card)).filter(openCard)
    for (const card of cards) {
      if (card.kind === 'memory' && card.previous) card.replaces = store.get(user.id, 'memory', card.previous.id)?.text
    }
    return c.json(cards)
  })
  app.post('/api/personal', async c => {
    const cmd = parse(command, await c.req.json().catch(() => null))
    const result = writeAs(c, user => {
      const outcome = store.once(user.id, 'command:' + cmd.requestId, cmd, () => data.apply(user, cmd, services.chat.main(user)))
      if (cmd.action === 'claim' && outcome) {
        const card = store.require(user.id, 'card', outcome.id, outcome.version)
        if (card.state !== 'writing' || card.device !== cmd.device || Date.now() >= Math.min(card.expires, card.updated + receiptTimeout)
          || !store.privateRoom(user.id, card.source)) {
          throw new UserError('日历操作已失效', 409)
        }
      }
      return outcome
    })
    return c.json(result)
  })

  return {
    profile: user => store.settings(user).profile,
    context, valid,
    forget(run) {
      if (run.id.startsWith('plan:') || !withdrawalRequest.test(run.source.text.trim())) return false
      return store.transaction(() => {
        if (!privateRun(run)) return false
        const removed = data.extract(run.requester, run.source, false, run.contextPolicy?.memoryEnabled)
        return !!removed || store.withdrawn(run.requester.id, chatSource(run.source), '')
      })
    },
    observe(run) {
      if (run.id.startsWith('plan:') || !privateRun(run)) return
      data.extract(run.requester, run.source, true, run.contextPolicy?.memoryEnabled)
    },
    start: () => scheduler.start(),
    close: () => scheduler.close(),
  }
}

export function host(db = new DatabaseSync(':memory:')) {
  const app = new TestApp()
  const events: string[] = []
  const messages = new Map<string, Message>()
  const users = [alice, admin]
  app.use('*', async (c, next) => {
    c.set('user', c.req.header('x-user') === 'admin' ? admin : alice)
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof UserError) return c.json({ error: error.message }, error.status)
    throw error
  })
  const services: Services = {
    db, notify: (owner, kind, key) => events.push([owner, kind, key].join(':')),
    dir: '.', community: false, users: () => users, respond: async () => '来自模型的结果',
    chat: {
      groupReaders: () => new Map(),
      main: user => 'main:' + user.id, valid: () => true,
      direct: () => { throw new Error() }, send: () => { throw new Error() }, pump() {}, close() {},
      post(roomId: string, sender: Participant, text: string, key: string) {
        const message: Message = {
          id: 'sent:' + key, sender, text, conversationId: roomId, status: 'sent', mentions: [],
          seq: messages.size + 1, version: 1, createdAt: Date.now(),
        }
        if (!messages.has(key)) messages.set(key, message)
        return messages.get(key)!
      },
    },
    files: { context: () => ({ instructions: '', tools: [] }), verify: (_, files) => files, close() {} },
    personal: undefined!,
  }
  const personal = mountTestPersonal(app, services)
  services.personal = personal
  return { app, services, personal, db, events, messages, users }
}
