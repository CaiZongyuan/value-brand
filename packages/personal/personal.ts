import { randomUUID } from 'node:crypto'
import type { Message, User } from '../contracts/index.ts'
import { UserError } from '../contracts/server.ts'
import type { Command } from './input.ts'
import { Scheduler } from './scheduler.ts'
import { conflict, newEntry, reference, revision, Store } from './store.ts'
import { receiptTimeout, type Card, type Memory, type PendingCard, type Proposal, type Ref, type Skill, type SkillInput, type Source } from './types.ts'

const secret = /密码|密钥|验证码|动态码|口令|凭据|令牌|私钥|助记词|授权码|访问码|校验码|安全码|password|passcode|(?:api|access|private)[ _-]?key|bearer\s|token|secret|\botp\b|\bpin\b|sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/i
const sensitive = /健康|医|病|过敏|症|药|孕|手术|血|诊|心理|抑郁|焦虑|失眠|残疾|身高|体重|家庭|家人|亲属|父|母|爸|妈|哥|姐|弟|妹|先生|太太|伴侣|婚|丈夫|妻|老公|老婆|孩子|子女|儿子|女儿|宝宝|资产|财产|收入|工资|年薪|月薪|薪资|存款|存折|余额|房产|投资|负债|贷款|银行|账户|身份证|护照|电话|手机号|地址|住址|住在|宗教|性取向|\d{7,}|health|allerg|family|salary|income|bank|medical|diagnos|pregnan|asset/i
const temporary = /这次|本次|这回|今天|明天|后天|今晚|明晚|这周|周[一二三四五六日天]|本周|下周|这个月|本月|暂时|临时|现在想|这两天|最近|[一二三四五六七八九十\d]+张票/
const stable = /^(?:我(?:一直|平时|通常|一般|比较|更|很|最|特别|向来|总是|都)?(?:喜欢|偏爱|偏好|不喜欢|讨厌|习惯|爱好|倾向于)|以后(?:都|请|帮我|优先)|我的偏好是)/
const explicit = /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:记住|记下|记得|请记住|长期记住|永久记住)[，,：:\s]*/
export const withdrawalRequest = /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:忘记|忘掉|删除记忆|不要再记住|别再记)[，,：:\s]*/
const change = /^(?:请|麻烦)?你?(?:帮我)?(?:以后|永久|长期|今后)?(?:[把将](?:我的)?(?:长期)?偏好)?(?:永久)?(?:更正为?|纠正为?|(?:修?改|调整)[为成])[，,：:\s]*/
const correction = /^(?:以后|永久|从现在起|今后)/

function preferencePhrase(text: string) {
  const value = text.replace(correction, '').replace(stable, '').replace(/^(?:我的?|喜欢|偏爱|偏好|都?优先)/, '').trim()
  return value.length >= 2 ? value : text
}

function topic(text: string) {
  if (/展览|看展|美术馆|画展/.test(text)) return '展览'
  if (/人少|安静|清静|热闹|拥挤/.test(text)) return '环境'
  if (/上午|下午|傍晚|晚上|早上|早场|晚场/.test(text)) return '时间'
  if (/口味|吃|饮食|辣|素食/.test(text)) return '饮食'
  return '个人偏好'
}

type SourceMessage = Pick<Message, 'id' | 'text' | 'createdAt' | 'conversationId'>

export function chatSource(message: SourceMessage, automatic = false): Source {
  return { roomId: message.conversationId, messageId: message.id, at: message.createdAt, via: automatic ? 'automatic' : 'chat' }
}

export class PersonalData {
  readonly scheduler: Scheduler
  private reviewedThrough = 0
  constructor(readonly store: Store) { this.scheduler = new Scheduler(store, () => this.review()) }

  private review() {
    if (!this.store.hasChat()) return
    const limit = 32
    const batch = this.store.unreviewed(this.reviewedThrough, limit)
    const users = batch.length ? this.store.services.users() : []
    for (const message of batch) {
      const user = users.find(u => u.id === message.owner)
      if (user && this.store.privateRoom(user.id, chatSource(message))) {
        this.extract(user, message, true)
      } else {
        this.store.once(message.owner, 'memory:' + message.id, null, () => null)
      }
    }
    // In-flight conversations can finish out of order. Keep the oldest unfinished slot in the next scan.
    const through = this.store.reviewThrough()
    this.reviewedThrough = batch.length < limit ? through : Math.min(through, batch.at(-1)!.position)
  }

  propose(owner: string, source: Source, proposal: Proposal) {
    let expires = proposal.kind === 'calendar' ? Date.parse(proposal.event.start) : Date.now() + 7 * 86_400_000
    if (proposal.kind === 'plan') {
      const { skillId, memoryId } = proposal.plan
      if (skillId && !this.store.get(owner, 'skill', skillId)) {
        throw new UserError('请使用已有的个人技能 ID。查询活动等内置工具时请省略 skillId 并重新提交。')
      }
      if (memoryId && !this.store.get(owner, 'memory', memoryId)) {
        throw new UserError('找不到关联的个人记忆。无需指定记忆时请省略 memoryId 并重新提交。')
      }
      const plan = this.scheduler.prepare(owner, proposal.plan, source)
      if (plan.deadline) expires = Math.min(expires, plan.deadline)
      if (plan.repeat === 'once' && plan.next) expires = Math.min(expires, plan.next + 60_000)
    }
    if (proposal.kind === 'goal') {
      const plan = this.scheduler.prepare(owner, proposal.goal, source, proposal.previous)
      if (source.via === 'settings') source = { ...source, roomId: plan.source.roomId }
      proposal = {
        ...proposal, skillVersion: plan.skillVersion,
        memoryVersion: plan.memoryId ? this.store.require(owner, 'memory', plan.memoryId).version : undefined,
      }
      if (plan.deadline) expires = Math.min(expires, plan.deadline)
    }
    if (expires <= Date.now()) throw new UserError('请选择将来的时间')
    const card: Card = { ...newEntry(source), ...proposal, state: 'pending', expires }
    this.store.put(owner, 'card', card)
    return card
  }

  preview(owner: string, card: Card): PendingCard {
    if (card.kind !== 'goal' || card.state !== 'pending') return card
    if (!this.store.privateRoom(owner, card.source)) return { ...card, state: 'cancelled' }
    const { goal, previous } = card
    const current = previous && this.store.get(owner, 'plan', previous.id)
    const skill = goal.skillId ? this.store.get(owner, 'skill', goal.skillId) : undefined
    const memory = goal.memoryId ? this.store.get(owner, 'memory', goal.memoryId) : undefined
    if (skill?.version !== card.skillVersion || memory?.version !== card.memoryVersion) return { ...card, state: 'cancelled' }
    if (previous && (current?.mode !== 'goal' || (current.inputVersion ?? current.version) > previous.version
      || ['completed', 'cancelled', 'expired'].includes(current.status) || !this.store.privateRoom(owner, current.source))) {
      return { ...card, state: 'cancelled' }
    }
    return { ...card, currentGoal: current?.mode === 'goal' ? current : undefined, skillName: skill?.name, memoryText: memory?.text }
  }

  private clearSuggestions(owner: string, through: Source, phrase: string, memory?: Memory) {
    this.store.withdraw(owner, memory?.source ?? through, phrase, through)
    for (const card of this.store.list(owner, 'card')) {
      if (card.kind !== 'memory') continue
      const linked = memory && (card.previous?.id === memory.id || card.text === memory.text)
      if (!linked && (!card.text.includes(phrase) || this.store.later(card.source, through))) continue
      if (card.source.messageId !== through.messageId) this.store.withdraw(owner, card.source)
      this.store.remove(owner, 'card', card.id)
    }
  }

  private forget(owner: string, memory: Memory, source: Source, phrase = preferencePhrase(memory.text)) {
    this.scheduler.invalidate(owner, 'memoryId', memory.id, '关联记忆已删除，请补充任务条件')
    this.clearSuggestions(owner, source, phrase, memory)
    this.store.remove(owner, 'memory', memory.id)
    return memory
  }

  private remember(owner: string, source: Source, text: string, previous?: Ref, confirmed = false) {
    if (secret.test(text)) throw new UserError('请移除密码、验证码和访问凭据')
    const old = previous && this.store.require(owner, 'memory', previous.id, previous.version)
    const duplicate = this.store.list(owner, 'memory').find(m => m.text === text && m.id !== previous?.id)
    if (duplicate && !previous) return duplicate
    if (!confirmed && (sensitive.test(text) || (old && sensitive.test(old.text)))) {
      return this.propose(owner, source, { kind: 'memory', text, previous })
    }
    if (old) {
      this.clearSuggestions(owner, source, preferencePhrase(old.text), old)
      this.scheduler.invalidate(owner, 'memoryId', old.id, '关联记忆已更正，请确认后恢复')
    }
    const memory: Memory = { ...(old ? revision(old) : newEntry(source)), source, text, topic: topic(text) }
    this.store.put(owner, 'memory', memory)
    return memory
  }

  extract(user: User, message: SourceMessage, completed: boolean, memoryEnabled = true) {
    const raw = message.text.trim()
    const owner = user.id
    const remove = withdrawalRequest.test(raw)
    const editing = change.test(raw)
    const correcting = editing || correction.test(raw)
    const deliberate = explicit.test(raw) || (editing && /以后|永久|长期|今后|偏好/.test(raw))
    const automatic = !deliberate && !correcting && !remove
    if (automatic && !completed && memoryEnabled) return
    const source = chatSource(message, automatic)
    const outcome = this.store.once(owner, 'memory:' + message.id, null, () => {
      if (!remove && (!memoryEnabled || this.store.memoryPaused(owner, message.id))) {
        // A paused sensitive request has no confirmation card to keep it out of future history.
        if (secret.test(raw) || (sensitive.test(raw) && (deliberate || correcting || stable.test(raw)))) {
          this.store.withdraw(owner, source)
        }
        return null
      }
      if (!raw || raw.length > 600 || secret.test(raw) || /[\r\n？?]|https?:|^>|[“”「」]/.test(raw)) return null
      if (automatic && !this.store.settings(user).profile.autoMemory) return null
      const memories = this.store.list(owner, 'memory')
      if (remove) {
        const phrase = raw.replace(withdrawalRequest, '').replace(/[。！!]|这条记忆|这个偏好|的偏好|关于/g, '').trim()
        if (phrase.length < 2) return null
        const matches = memories.filter(m => m.text.includes(phrase) || phrase.includes(m.text))
        if (matches.length > 1) return null
        const requested = preferencePhrase(phrase)
        const match = matches[0]
        if (match && !this.store.later(match.source, source)) {
          this.store.withdraw(owner, source)
          const saved = preferencePhrase(match.text)
          return this.forget(owner, match, source, saved.includes(requested) ? requested : saved)
        }
        // An earlier topic can still be running or waiting for background review.
        this.clearSuggestions(owner, source, requested)
        return null
      }
      const text = raw.replace(explicit, '').replace(change, '').split(/[，,。；;！!]/)[0].trim()
      if (text.length < 2 || temporary.test(text)) return null
      if (!deliberate && !stable.test(text) && !/偏好|喜欢|优先|习惯/.test(text)) return null
      if (automatic && !stable.test(text)) return null
      if (this.store.withdrawn(owner, source, preferencePhrase(text))) {
        this.store.withdraw(owner, source)
        return null
      }
      const duplicate = memories.find(m => m.text === text)
      if (duplicate) {
        // A later explicit opt-in supersedes an older forget that is still queued.
        if (automatic || !this.store.later(source, duplicate.source)) return null
        const reaffirmed = { ...revision(duplicate), source }
        this.store.put(owner, 'memory', reaffirmed)
        return reaffirmed
      }
      const subject = topic(text)
      const related = memories.filter(m => subject !== '个人偏好' && m.topic === subject)
      const candidates = !related.length && editing && raw.includes('偏好') ? memories : related
      const old = candidates.length === 1 ? candidates[0] : undefined
      if (old && this.store.later(old.source, source)) return null
      if (old && !correcting) return this.propose(owner, source, { kind: 'memory', text, previous: reference(old) })
      return this.remember(owner, source, text, old && reference(old))
    })
    return memoryEnabled || remove ? outcome : null
  }

  private skill(owner: string, source: Source, input: SkillInput, old?: Skill) {
    if (old) this.scheduler.invalidate(owner, 'skillId', old.id, '技能内容已更新，请检查后恢复')
    const skill = { ...(old ? revision(old) : newEntry(source)), ...input, enabled: old?.enabled ?? true }
    this.store.put(owner, 'skill', skill)
    return skill
  }

  private decide(owner: string, card: Card, cmd: Extract<Command, { target: Ref }>) {
    const updated = revision(card)
    if (cmd.action === 'approve' || cmd.action === 'reject') {
      if (card.state !== 'pending' || card.expires <= Date.now()) throw conflict('请求已结束或过期')
      if (cmd.action === 'approve') {
        if (!this.store.privateRoom(owner, card.source)) throw conflict('原私人对话已失效')
        updated.approvedAt = Date.now()
        updated.state = card.kind === 'calendar' ? 'waiting' : 'done'
        if (card.kind === 'memory') this.remember(owner, card.source, card.text, card.previous, true)
        if (card.kind === 'skill') this.skill(owner, card.source, card.skill)
        if (card.kind === 'plan') this.scheduler.save(owner, card.plan, card.source)
        if (card.kind === 'goal') {
          const preview = this.preview(owner, card)
          if (preview.state !== 'pending') throw conflict('目标进度或关联资料已变更，请重新预览')
          const previous = preview.currentGoal && reference(preview.currentGoal)
          this.scheduler.save(owner, card.goal, card.source, previous)
        }
      } else updated.state = 'rejected'
      if (updated.kind === 'memory') updated.text = ''
    } else if (cmd.action === 'cancelCard') {
      if (card.state !== 'waiting') throw conflict()
      updated.state = 'cancelled'
    } else if (cmd.action === 'claim') {
      if (card.kind !== 'calendar' || card.state !== 'waiting' || !card.approvedAt || card.expires <= Date.now()) throw conflict()
      if (!this.store.privateRoom(owner, card.source)) throw conflict('原私人对话已失效')
      updated.state = 'writing'
      updated.device = cmd.device
      updated.claimVersion = updated.version
    } else if (cmd.action === 'receipt') {
      if (card.kind !== 'calendar' || card.device !== cmd.device) throw conflict('设备回执与操作不匹配')
      const originalClaim = card.claimVersion === cmd.target.version
      const replay = originalClaim || card.version === cmd.target.version + 1
      if (replay && (card.state === 'done' || card.state === 'unknown') && card.receipt === cmd.receipt) return card
      if (card.state !== 'writing' && !(card.state === 'unknown' && cmd.receipt)) throw conflict()
      if (!originalClaim && card.version !== cmd.target.version) throw conflict()
      updated.state = cmd.receipt ? 'done' : 'unknown'
      updated.receipt = cmd.receipt
    } else if (cmd.action === 'verify') {
      if (card.state !== 'unknown' && card.state !== 'writing') throw conflict()
      if (card.state === 'writing' && Date.now() - card.updated < receiptTimeout) throw conflict('正在等待设备回执，请稍后核对')
      updated.state = cmd.written ? 'done' : 'cancelled'
      updated.receipt = cmd.written ? '本人已核对手机日历' : '本人核对后取消'
    } else throw new UserError('未知操作')
    this.store.put(owner, 'card', updated)
    return updated
  }

  apply(user: User, cmd: Command, roomId: string): Ref {
    const owner = user.id
    const source: Source = { roomId, via: 'settings', at: Date.now() }
    switch (cmd.action) {
      case 'settings': {
        const current = this.store.settings(user)
        if (current.version !== cmd.version) throw conflict()
        const settings = { profile: cmd.profile, notifications: cmd.notifications, version: current.version + 1 }
        this.store.put(owner, 'settings', settings)
        for (const run of this.store.list(owner, 'run')) {
          if (run.delivery === 'pending' && !run.sends) this.store.put(owner, 'run', { ...run, retryAt: Date.now() })
        }
        return { id: owner, version: settings.version }
      }
      case 'memory': return this.remember(owner, source, cmd.text, cmd.previous)
      case 'forget': return this.forget(owner, this.store.require(owner, 'memory', cmd.target.id, cmd.target.version), source)
      case 'skill': {
        const old = cmd.previous && this.store.require(owner, 'skill', cmd.previous.id, cmd.previous.version)
        return this.skill(owner, source, cmd.skill, old)
      }
      case 'toggleSkill':
      case 'deleteSkill': {
        const skill = this.store.require(owner, 'skill', cmd.target.id, cmd.target.version)
        this.scheduler.invalidate(owner, 'skillId', skill.id, '关联技能已变更，请检查后恢复')
        if (cmd.action === 'deleteSkill') this.store.remove(owner, 'skill', skill.id)
        else this.store.put(owner, 'skill', { ...revision(skill), enabled: !skill.enabled })
        return revision(skill)
      }
      case 'plan': return this.scheduler.save(owner, cmd.plan, source, cmd.previous)
      case 'goal':
        if (cmd.previous) return this.propose(owner, source, { kind: 'goal', goal: cmd.goal, previous: cmd.previous })
        return this.scheduler.save(owner, cmd.goal, source)
      case 'goalStep': return this.scheduler.goalStep(owner, this.store.require(owner, 'plan', cmd.target.id, cmd.target.version), cmd.op, cmd.reason)
      case 'control': return this.scheduler.control(owner, this.store.require(owner, 'plan', cmd.target.id, cmd.target.version), cmd.op)
      case 'retryDelivery': return this.scheduler.retryDelivery(owner, cmd.id)
      case 'receipt': {
        const card = this.store.require(owner, 'card', cmd.target.id)
        return this.decide(owner, card, cmd)
      }
      case 'calendar': {
        const old = cmd.previous && this.store.require(owner, 'card', cmd.previous.id, cmd.previous.version)
        if (old) {
          if (old.kind !== 'calendar' || !['pending', 'waiting'].includes(old.state)) throw conflict()
          this.store.put(owner, 'card', { ...revision(old), state: 'cancelled' })
        }
        return this.propose(owner, old?.source ?? source, { kind: 'calendar', event: { ...cmd.event, id: randomUUID() } })
      }
      default: return this.decide(owner, this.store.require(owner, 'card', cmd.target.id, cmd.target.version), cmd)
    }
  }
}
