import { randomUUID } from 'node:crypto'
import type { User } from '../contracts/index.ts'
import { UserError, type Run } from '../contracts/server.ts'
import type { Command } from './input.ts'
import { Scheduler } from './scheduler.ts'
import { conflict, newEntry, reference, revision, Store } from './store.ts'
import type { Card, Memory, Proposal, Ref, Skill, SkillInput, Source } from './types.ts'

const secret = /密码|密钥|验证码|动态码|口令|凭据|令牌|私钥|助记词|授权码|访问码|校验码|安全码|password|passcode|(?:api|access|private)[ _-]?key|bearer\s|token|secret|\botp\b|\bpin\b|sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/i
const sensitive = /健康|医|病|过敏|症|药|孕|手术|血|诊|心理|抑郁|焦虑|失眠|残疾|身高|体重|家庭|家人|亲属|父|母|爸|妈|哥|姐|弟|妹|先生|太太|伴侣|婚|丈夫|妻|老公|老婆|孩子|子女|儿子|女儿|宝宝|资产|财产|收入|工资|存款|房产|投资|负债|贷款|银行|账户|银行卡|身份证|护照|电话|手机号|地址|住址|住在|宗教|性取向|\d{7,}|health|allerg|family|salary|bank|medical|diagnos|pregnan|asset/i
const temporary = /这次|本次|这回|今天|明天|后天|今晚|明晚|这周|周[一二三四五六日天]|本周|下周|这个月|本月|暂时|临时|现在想|这两天|最近|[一二三四五六七八九十\d]+张票/
const stable = /^(?:我(?:一直|平时|通常|一般|比较|更|很|最|特别|向来|总是|都)?(?:喜欢|偏爱|偏好|不喜欢|讨厌|习惯|爱好|倾向于)|以后(?:都|请|帮我|优先)|我的偏好是)/
const explicit = /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:记住|记下|记得|请记住|长期记住|永久记住|把(?:我的)?偏好改为|以后改为|永久改为)[，,：:\s]*/
const forget = /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:忘记|忘掉|删除记忆|不要再记住|别再记)[，,：:\s]*/
const correction = /^(?:以后|永久|从现在起|今后|更正|纠正|改为|改成|把(?:我的)?偏好改)/

function topic(text: string) {
  if (/展览|看展|美术馆|画展/.test(text)) return '展览'
  if (/人少|安静|清静|热闹|拥挤/.test(text)) return '环境'
  if (/上午|下午|傍晚|晚上|早上|早场|晚场/.test(text)) return '时间'
  if (/口味|吃|饮食|辣|素食/.test(text)) return '饮食'
  return '个人偏好'
}

export function chatSource(run: Run, automatic = false): Source {
  return { roomId: run.conversationId, messageId: run.source.id, at: run.source.createdAt, via: automatic ? 'automatic' : 'chat' }
}

export class PersonalData {
  readonly scheduler: Scheduler
  constructor(readonly store: Store) { this.scheduler = new Scheduler(store) }

  propose(owner: string, source: Source, proposal: Proposal) {
    const expires = proposal.kind === 'calendar' ? Date.parse(proposal.event.start) : Date.now() + 7 * 86_400_000
    if (expires <= Date.now()) throw new UserError('请选择将来的时间')
    const card: Card = { ...newEntry(source), ...proposal, state: 'pending', expires }
    this.store.put(owner, 'card', card)
    return card
  }

  private clearSuggestions(owner: string, memory: Memory) {
    if (memory.source.messageId) this.store.once(owner, 'withdraw:' + memory.source.messageId, null, () => null)
    for (const card of this.store.list(owner, 'card')) {
      if (card.kind === 'memory' && (card.previous?.id === memory.id || card.text === memory.text)) {
        this.store.remove(owner, 'card', card.id)
      }
    }
  }

  private forget(owner: string, memory: Memory) {
    this.scheduler.invalidate(owner, 'memoryId', memory.id, '关联记忆已删除，请补充任务条件')
    this.clearSuggestions(owner, memory)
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
      this.clearSuggestions(owner, old)
      this.scheduler.invalidate(owner, 'memoryId', old.id, '关联记忆已更正，请确认后恢复')
    }
    const memory: Memory = { ...(old ? revision(old) : newEntry(source)), source, text, topic: topic(text) }
    this.store.put(owner, 'memory', memory)
    return memory
  }

  extract(run: Run, automatic: boolean) {
    const raw = run.source.text.trim()
    const owner = run.requester.id
    if (!raw || raw.length > 600 || secret.test(raw) || /[\r\n？?]|https?:|^>|[“”「」]/.test(raw)) return
    const remove = forget.test(raw)
    const deliberate = explicit.test(raw) || correction.test(raw) || remove
    if (deliberate === automatic) return
    const source = chatSource(run, automatic)
    return this.store.once(owner, 'memory:' + run.source.id, null, () => {
      if (automatic && !this.store.settings(run.requester).profile.autoMemory) return null
      const memories = this.store.list(owner, 'memory')
      if (remove) {
        const phrase = raw.replace(forget, '').replace(/[。！!]|这条记忆|这个偏好|的偏好|关于/g, '').trim()
        if (phrase.length < 2) return null
        const matches = memories.filter(m => m.text.includes(phrase) || phrase.includes(m.text))
        if (matches.length === 1 && matches[0].updated <= source.at) return this.forget(owner, matches[0])
        return null
      }
      const text = raw.replace(explicit, '').replace(/^(?:更正|纠正|改为|改成)[，,：:\s]*/, '').split(/[，,。；;！!]/)[0].trim()
      if (text.length < 3 || temporary.test(text) || (!explicit.test(raw) && !stable.test(text) && !/偏好|喜欢|优先|习惯/.test(text))) return null
      if (automatic && !stable.test(text)) return null
      if (memories.some(m => m.text === text)) return null
      const subject = topic(text)
      const related = memories.filter(m => subject !== '个人偏好' && m.topic === subject)
      const old = related.length === 1 ? related[0] : undefined
      if (old && old.updated > source.at) return null
      if (old && !correction.test(raw)) return this.propose(owner, source, { kind: 'memory', text, previous: reference(old) })
      return this.remember(owner, source, text, old && reference(old))
    })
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
        updated.approvedAt = Date.now()
        updated.state = card.kind === 'calendar' ? 'waiting' : 'done'
        if (card.kind === 'memory') this.remember(owner, card.source, card.text, card.previous, true)
        if (card.kind === 'skill') this.skill(owner, card.source, card.skill)
        if (card.kind === 'plan') this.scheduler.save(owner, card.plan, card.source)
      } else updated.state = 'rejected'
      if (updated.kind === 'memory') updated.text = ''
    } else if (cmd.action === 'cancelCard') {
      if (card.state !== 'waiting') throw conflict()
      updated.state = 'cancelled'
    } else if (cmd.action === 'claim') {
      if (card.kind !== 'calendar' || card.state !== 'waiting' || !card.approvedAt || card.expires <= Date.now()) throw conflict()
      updated.state = 'writing'
      updated.device = cmd.device
    } else if (cmd.action === 'receipt') {
      if (card.state !== 'writing' || card.device !== cmd.device) throw conflict('设备回执与操作不匹配')
      updated.state = cmd.receipt ? 'done' : 'unknown'
      updated.receipt = cmd.receipt
    } else if (cmd.action === 'verify') {
      if (card.state !== 'unknown' && card.state !== 'writing') throw conflict()
      if (card.state === 'writing' && Date.now() - card.updated < 60_000) throw conflict('正在等待设备回执，请稍后核对')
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
      case 'forget': return this.forget(owner, this.store.require(owner, 'memory', cmd.target.id, cmd.target.version))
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
      case 'plan': {
        const old = cmd.previous && this.store.require(owner, 'plan', cmd.previous.id, cmd.previous.version)
        return this.scheduler.save(owner, cmd.plan, source, old)
      }
      case 'control': return this.scheduler.control(owner, this.store.require(owner, 'plan', cmd.target.id, cmd.target.version), cmd.op)
      case 'retryDelivery': return this.scheduler.retryDelivery(owner, cmd.id)
      case 'receipt': {
        const card = this.store.require(owner, 'card', cmd.target.id)
        if (card.version === cmd.target.version + 1 && card.device === cmd.device && card.receipt === cmd.receipt
          && (card.state === 'done' || card.state === 'unknown')) return card
        if (card.version !== cmd.target.version) throw conflict()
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
