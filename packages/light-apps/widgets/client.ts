import { jsonPost, type Api } from '../../contracts/index.ts'
import { createClient, HttpError, type ServerInfo, type Session } from '../../client-runtime'
import { modelLines, personalReply, type PersonalSession } from '../../client-runtime/personal'
import { localizeError } from '../../ui/errors'
import { t } from '../../ui/i18n'
import { explicitProjectKind } from '../projects/protocol'
import { newId } from './store'
import { widgetLimits, type WidgetHost, type WidgetModel } from './types'

const modelPath = '/api/light-apps/model'
const ndjson = 'application/x-ndjson'

function incompleteMessage() {
  return t('模型回复中断或格式异常，请重试。', 'The model reply was interrupted or invalid. Try again.')
}

async function readModel(response: Response, signal: AbortSignal, onProgress: (characters: number) => void) {
  let characters = 0
  function complete(text: unknown) {
    if (typeof text !== 'string') throw new Error(incompleteMessage())
    if (new TextEncoder().encode(text).length > widgetLimits.html) {
      throw new HttpError(t('生成内容超过 128 KiB，请精简应用后重试。', 'The app exceeded 128 KiB. Simplify it and try again.'), 422)
    }
    const length = [...text].length
    if (length > characters) onProgress(length)
    return { text }
  }
  // Servers predating the progress stream can answer the same request with a single JSON object.
  if (!response.headers.get('content-type')?.includes(ndjson)) {
    const reply = await response.json().catch(() => null)
    signal.throwIfAborted()
    return complete(reply?.text)
  }
  try {
    for await (const line of modelLines(response, signal)) {
      const event = JSON.parse(line)
      if (typeof event?.error === 'string') throw new HttpError(localizeError(event.error), event.status || 502)
      if (typeof event?.text === 'string') return complete(event.text)
      if (!Number.isSafeInteger(event?.characters) || event.characters < characters || event.characters > widgetLimits.html) break
      if (event.characters > characters) onProgress(event.characters)
      characters = event.characters
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
  }
  signal.throwIfAborted()
  throw new Error(incompleteMessage())
}

export function instanceHost(scope: string, session: Session, info: ServerInfo, api: Api, mobile = false,
  onUpgrade?: (info: ServerInfo) => void): WidgetHost {
  const pending = new Map<string, string>()
  const model = (purpose: 'develop' | 'ask' | 'project'): WidgetModel => async (prompt, signal, onProgress, sourceId) => {
    const input = JSON.stringify([scope, session.server, session.serverId, session.user.id, sourceId, purpose, prompt])
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
    const key = 'fioly.widget-call:' + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
    signal.throwIfAborted()
    let requestId = pending.get(key)
    try { requestId ??= localStorage.getItem(key) ?? undefined } catch { /* Private storage can be disabled. */ }
    requestId ??= newId()
    pending.set(key, requestId)
    try { localStorage.setItem(key, requestId) } catch { /* Keep the in-memory association. */ }
    const path = modelPath + '?requestId=' + encodeURIComponent(requestId)
    const init: RequestInit = { ...jsonPost({ prompt, purpose }), signal, cache: 'no-store' }
    let result: { text: string }
    if (onProgress) {
      const { request } = createClient(session.server, session.token, undefined, session.user.id)
      const headers = new Headers(init.headers)
      headers.set('Accept', ndjson + ', application/json')
      const response = await request(path, { ...init, headers })
      result = await readModel(response, signal, onProgress)
    } else result = await api(path, init)
    signal.throwIfAborted()
    if (!result?.text?.trim()) throw new Error(t('模型没有返回内容。', 'The model returned no content.'))
    pending.delete(key)
    try { if (localStorage.getItem(key) === requestId) localStorage.removeItem(key) } catch { /* Storage is optional. */ }
    return result.text
  }
  async function recheckModel(signal: AbortSignal, project = false) {
    const current = await api<ServerInfo>('/api/server-info', { signal, cache: 'no-store' })
    signal.throwIfAborted()
    if (current.id !== session.serverId || current.version !== info.version) {
      throw new Error(t('实例已变更，请重新登录。', 'The server changed. Sign in again.'))
    }
    if (!(project ? current.capabilities?.appProjects : current.capabilities?.widgetModel)) {
      throw new Error(t('这台服务器仍未开通轻应用生成。请联系管理员升级，或连接自己的模型。',
        'App generation is still unavailable. Ask the administrator to update the server or connect your own model.'))
    }
    onUpgrade?.(current)
    return { develop: model(project ? 'project' : 'develop'), modelLabel: session.server, model: model('ask') }
  }
  return {
    scope, server: session.server, instance: info.id, userId: session.user.id, api,
    ...(mobile && { calendar: readCalendar(session) }),
    collaborative: !!info.capabilities?.lightSpaces,
    communityAppointments: !!info.capabilities?.communityAppointments,
    watches: !!info.capabilities?.lightWatches,
    projectSync: !!info.capabilities?.projectSync,
    ...(info.capabilities?.appProjects ? { projectDeveloper: model('project') } : { recheckModel }),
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

function personalModel(session: PersonalSession, mode: 'widget' | 'ask'): WidgetModel {
  const { config, secret } = session
  return async (prompt, signal, onProgress) => {
    if (secret.length >= 8 && prompt.includes(secret)) throw new Error(t('请先移除密钥。', 'Remove the API key first.'))
    const result = await personalReply(config, secret, [{ id: 'widget', prompt }], signal, undefined, mode, onProgress)
    signal.throwIfAborted()
    if ('issue' in result) {
      if (result.truncated) throw new Error(t('生成内容达到输出上限，请切换模型或分步修改。',
        'The app reached the output limit. Change models or split up the changes.'))
      const messages = {
        auth: t('模型认证失败，请检查密钥和权限。', 'Model authentication failed. Check the key and permissions.'),
        request: t('模型拒绝请求，请检查接口、模型名称或上下文长度。', 'Check the model URL, model ID and context length.'),
        limit: t('模型达到调用上限，请稍后重试。', 'Model rate limit reached. Try again later.'),
        network: t('无法连接自选模型，请检查网络和接口地址。', 'Cannot connect to the model. Check the network and URL.'),
        response: incompleteMessage(),
        timeout: t('自选模型响应超时，请重试。', 'The model timed out. Try again.'),
        stopped: t('已取消轻应用请求。', 'App request canceled.'),
      }
      throw new Error(messages[result.issue])
    }
    return result.answer
  }
}

export function personalDeveloper(session: PersonalSession) {
  const { config } = session
  return { modelLabel: new URL(config.baseUrl).host + ' · ' + config.model, develop: personalModel(session, 'widget'), model: personalModel(session, 'ask') }
}

export function personalHost(scope: string, session?: PersonalSession): WidgetHost {
  if (!session) return { scope }
  const developer = personalDeveloper(session)
  return { scope, ...developer, projectDeveloper: developer.develop }
}

export function appRequest(text: string): string | undefined {
  const prompt = text.trim()
  if (/^\/app(?:\s|$)/i.test(prompt)) return prompt.slice(4).trim()
  if (/^\/(?:web|react|plugin)(?:\s|$)/i.test(prompt)) return prompt
  if (/不要|不用|不想|不必|如何|怎样|怎么|为什么|为何|哪里|在哪|没法|不能|不可用|只有示例|只有.{0,4}示例|尚未提供|介绍|讲解|解释|how (?:can|do|to)|do not|don't/i.test(prompt)) return
  const create = /(?:做|创[建作]|设计|生成|制作|写|搭建|开发)(?:出)?(?:一个|个|一款|一份)?[^。？\n]{0,45}(?:轻应用|小应用|小工具|小程序|计算器|记账本|计时器|打卡器|交互图表|交互表单)/
  const namedApp = /(?:做|创建|设计|生成|制作|写|搭建|开发)(?:一个|个|一款|款)[^，。？\n]{0,28}(?:应用(?!题)|app\b)/i
  const english = /\b(?:build|create|make|design)\b.{0,60}\b(?:app|widget|calculator|interactive (?:chart|form))\b/i
  const project = /制作|做|搭建|创建|写|开发|生成|设计|\b(?:build|create|make|design)\b/i.test(prompt) && explicitProjectKind(prompt)
  if (create.test(prompt) || namedApp.test(prompt) || english.test(prompt) || project) return prompt
}
