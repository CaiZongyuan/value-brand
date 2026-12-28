import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { User } from '../../packages/contracts/index.ts'
import { UserError, type Services } from '../../packages/contracts/server.ts'
import { assistantFields, personalizedFields, platformAssistant } from '../../packages/personal/store.ts'
import { membership, requireChange, write } from './database.ts'
import type { AssistantOverview, AssistantTemplate } from './model.ts'

const groupName = z.string().trim().min(1).max(40).regex(/^[^\r\n]+$/)
export const templateSchema = z.strictObject({
  scope: z.enum(['default', 'group', 'user']), target: z.string().trim().max(160),
  assistant: z.string().trim().max(60), tone: z.string().trim().max(200), instructions: z.string().trim().max(3000),
  groups: z.array(groupName).max(20).default([]), version: z.int().nonnegative(),
}).refine(({ scope, target, groups }) => {
  if (scope === 'user') return target.length > 0 && new Set(groups).size === groups.length
  return !groups.length && (scope === 'default' ? !target : groupName.safeParse(target).success)
})

export function saveTemplate(services: Services, template: AssistantTemplate) {
  const { db, notify } = services
  const { scope, target, assistant, tone, instructions, groups, version } = template
  const users = services.users()
  if (scope === 'user' && !users.some(user => user.id === target)) throw new UserError('请选择有效的账号。')
  write(db, () => {
    const values = [assistant, tone, instructions, JSON.stringify(groups), scope, target]
    const result = version === 0
      ? db.prepare(`INSERT OR IGNORE INTO community_assistants
          (assistant,tone,instructions,groups,scope,target,version) VALUES (?,?,?,?,?,?,1)`).run(...values)
      : db.prepare(`UPDATE community_assistants SET assistant=?,tone=?,instructions=?,groups=?,version=version+1
          WHERE scope=? AND target=? AND version=?`).run(...values, version)
    requireChange(result.changes)
    for (const user of users) {
      if (scope !== 'user' || user.id === target || user.role === 'admin') notify(user.id, 'community', 'assistants')
    }
  })
}

export function assistantTemplates(db: DatabaseSync) {
  const find = db.prepare('SELECT * FROM community_assistants WHERE scope=? AND target=?')
  function read(scope: AssistantTemplate['scope'], target: string): AssistantTemplate {
    const row = find.get(scope, target) as (Omit<AssistantTemplate, 'groups'> & { groups: string }) | undefined
    return row ? { ...row, groups: JSON.parse(row.groups) } : {
      scope, target, assistant: '', tone: '', instructions: '', groups: [], version: 0,
    }
  }

  function resolve(template: AssistantTemplate, primaryGroup?: string) {
    const layers = [template]
    if (primaryGroup) {
      for (const name of new Set([...template.groups, primaryGroup])) layers.push(read('group', name))
    }
    if (template.scope !== 'default') layers.push(read('default', ''))
    const effective = { ...platformAssistant }
    const sources = { assistant: '平台默认', tone: '平台默认', instructions: '平台默认' }
    for (const key of assistantFields) {
      const match = layers.find(layer => layer[key])
      if (!match) continue
      effective[key] = match[key]
      sources[key] = match.scope === 'user' ? '个人配置' : match.scope === 'group' ? '分组 · ' + match.target : '社群默认'
    }
    return { effective, sources }
  }

  function defaults(user: User) {
    return resolve(read('user', user.id), membership(db, user.id).groupName).effective
  }

  function overview(users: User[]): AssistantOverview[] {
    const names = new Set(db.prepare("SELECT target FROM community_assistants WHERE scope='group'").all()
      .map(row => String(row.target)))
    const people = users.map((user): AssistantOverview => {
      const template = read('user', user.id)
      const primaryGroup = membership(db, user.id).groupName
      names.add(primaryGroup)
      for (const name of template.groups) names.add(name)
      const resolved = resolve(template, primaryGroup)
      const effective: AssistantOverview['effective'] = resolved.effective
      for (const key of personalizedFields(db, user.id)) {
        resolved.sources[key] = '个人偏好'
        delete effective[key]
      }
      return { label: user.name, template, primaryGroup, sources: resolved.sources, effective }
    })
    const base = read('default', '')
    const groups = [...names].map(label => {
      const template = read('group', label)
      return { label, template, ...resolve(template) }
    })
    return [{ label: '社群默认', template: base, ...resolve(base) }, ...groups, ...people]
  }
  return { defaults, overview }
}
