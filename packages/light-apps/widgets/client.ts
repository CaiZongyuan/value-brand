import { jsonPost, type Api } from '../../contracts/index.ts'
import type { ServerInfo, Session } from '../../client-runtime'
import { personalReply, type PersonalSession } from '../../client-runtime/personal'
import { t } from '../../ui/i18n'
import type { WidgetHost, WidgetModel } from './types'

export function instanceHost(scope: string, session: Session, info: ServerInfo, api: Api, mobile = false,
  onUpgrade?: (info: ServerInfo) => void): WidgetHost {
  const model = (purpose: 'develop' | 'ask'): WidgetModel => async (prompt, signal) => {
    const result = await api<{ text: string }>('/api/light-apps/model', {
      ...jsonPost({ prompt, purpose }), signal, cache: 'no-store',
    })
    if (!result.text?.trim()) throw new Error(t('模型没有返回内容。', 'The model returned no content.'))
    return result.text
  }
  async function recheckModel(signal: AbortSignal) {
    const current = await api<ServerInfo>('/api/server-info', { signal, cache: 'no-store' })
    signal.throwIfAborted()
    if (current.id !== session.serverId || current.version !== info.version) {
      throw new Error(t('实例已变更，请重新登录。', 'The server changed. Sign in again.'))
    }
    if (!current.capabilities?.widgetModel) {
      throw new Error(t('这台服务器仍未开通轻应用生成。请联系管理员升级，或连接自己的模型。',
        'App generation is still unavailable. Ask the administrator to update the server or connect your own model.'))
    }
    onUpgrade?.(current)
    return { develop: model('develop'), modelLabel: session.server }
  }
  return {
    scope, server: session.server, instance: info.id, userId: session.user.id, api,
    ...(mobile && { calendar: readCalendar(session) }),
    collaborative: !!info.capabilities?.lightSpaces,
    plugins: !!info.capabilities?.widgetPlugins,
    watches: !!info.capabilities?.lightWatches,
    ...(info.capabilities?.widgetModel ? { develop: model('develop'), model: model('ask'), modelLabel: session.server } : { recheckModel }),
  }
}

function readCalendar(session: Session): WidgetModel {
  return async (date, signal) => {
    const { readSession } = await import('../../../apps/mobile/bridge')
    const { readBusy } = await import('../../../apps/mobile/device-tools')
    async function check() {
      const saved = JSON.parse((await readSession()) || 'null') as Session | null
      signal.throwIfAborted()
      if (!saved || saved.user.id !== session.user.id || saved.serverId !== session.serverId ||
        saved.server !== session.server || saved.token !== session.token) throw new Error('Session changed')
    }
    await check()
    const busy = await readBusy(date)
    await check()
    return JSON.stringify(busy)
  }
}

export function personalDeveloper(session: PersonalSession) {
  const { config, secret } = session
  const model: WidgetModel = async (prompt, signal) => {
    if (secret.length >= 8 && prompt.includes(secret)) throw new Error(t('请先移除密钥。', 'Remove the API key first.'))
    const result = await personalReply(config, secret, [{ id: 'widget', prompt }], signal, () => {}, 'widget')
    if ('issue' in result) throw new Error(t('自选模型调用失败，请核对配置或稍后重试。', 'Check your provider settings and try again.'))
    return result.answer
  }
  return { modelLabel: new URL(config.baseUrl).host + ' · ' + config.model, develop: model }
}

export function personalHost(scope: string, session?: PersonalSession): WidgetHost {
  if (!session) return { scope }
  const developer = personalDeveloper(session)
  return { scope, ...developer, model: developer.develop }
}

export function appRequest(text: string): string | undefined {
  const prompt = text.trim()
  if (/^\/app(?:\s|$)/i.test(prompt)) return prompt.slice(4).trim()
  if (/不要|不用|不想|不必|如何|怎样|怎么|为什么|为何|哪里|在哪|没法|不能|不可用|只有示例|只有.{0,4}示例|尚未提供|介绍|讲解|解释|how (?:can|do|to)|do not|don't/i.test(prompt)) return
  const create = /(?:做|创[建作]|设计|生成|制作|写|搭建|开发)(?:出)?(?:一个|个|一款|一份)?[^。？\n]{0,45}(?:轻应用|小应用|小工具|小程序|计算器|交互图表|交互表单)/
  const namedApp = /(?:做|创建|设计|生成|制作|写|搭建|开发)(?:一个|个|一款|款)[^，。？\n]{0,28}(?:应用(?!题)|app\b)/i
  const english = /\b(?:build|create|make|design)\b.{0,60}\b(?:app|widget|calculator|interactive (?:chart|form))\b/i
  if (create.test(prompt) || namedApp.test(prompt) || english.test(prompt)) return prompt
}
