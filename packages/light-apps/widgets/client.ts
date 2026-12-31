import { jsonPost, type Api } from '../../contracts/index.ts'
import type { ServerInfo, Session } from '../../client-runtime'
import { personalReply, type PersonalSession } from '../../client-runtime/personal'
import { t } from '../../ui/i18n'
import type { WidgetHost, WidgetModel } from './types'

export function instanceHost(scope: string, session: Session, info: ServerInfo, api: Api, mobile = false): WidgetHost {
  const model = (purpose: 'develop' | 'ask'): WidgetModel => async (prompt, signal) => {
    const result = await api<{ text: string }>('/api/light-apps/model', {
      ...jsonPost({ prompt, purpose }), signal, cache: 'no-store',
    })
    if (!result.text?.trim()) throw new Error(t('模型没有返回内容。', 'The model returned no content.'))
    return result.text
  }
  return {
    scope, server: session.server, instance: info.id, userId: session.user.id, api,
    ...(mobile && { calendar: readCalendar(session) }),
    collaborative: !!info.capabilities?.lightSpaces,
    plugins: !!info.capabilities?.widgetPlugins,
    watches: !!info.capabilities?.lightWatches,
    ...(info.capabilities?.widgetModel && { develop: model('develop'), model: model('ask'), modelLabel: session.server }),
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

export function personalHost(scope: string, session?: PersonalSession): WidgetHost {
  if (!session) return { scope }
  const { config, secret } = session
  const model: WidgetModel = async (prompt, signal) => {
    if (secret.length >= 8 && prompt.includes(secret)) throw new Error(t('请先移除密钥。', 'Remove the API key first.'))
    const result = await personalReply(config, secret, [{ id: 'widget', prompt }], signal, () => {}, 'widget')
    if ('issue' in result) throw new Error(t('自选模型调用失败，请核对配置或稍后重试。', 'Check your provider settings and try again.'))
    return result.answer
  }
  return { scope, modelLabel: new URL(config.baseUrl).host, develop: model, model }
}

export function appRequest(text: string): string | undefined {
  const prompt = text.trim()
  if (/^\/app(?:\s|$)/i.test(prompt)) return prompt.slice(4).trim()
  const intent = /(?:做|创[建作]|设计|生成|制作|写|搭建|开发|开发出)(?:一个|个|一份|出)?[^。？\n]{0,45}(?:轻应用|小应用|小工具|小程序|计算器|交互图表|交互表单)|\b(?:build|create|make|design)\b.{0,60}\b(?:an? )?(?:app|widget|calculator|interactive (?:chart|form))\b/i
  if (intent.test(prompt) && !/(不要|不用|不想|不必|如何|怎样|怎么|how (?:can|do|to)|do not|don't)/i.test(prompt)) return prompt
}
