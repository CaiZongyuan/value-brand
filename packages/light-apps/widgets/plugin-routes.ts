import type { Context } from 'hono'
import type { App, AppEnv, Services } from '../../contracts/server.ts'

export const pluginBase = '/api/light-apps/plugins'

export function mountWidgetPlugins(app: App, _services: Pick<Services, 'db'>): void {
  function retired(c: Context<AppEnv>) {
    c.header('Cache-Control', 'no-store')
    if (c.req.header('X-Expected-User') !== c.get('user').id) return c.json({ error: '请重新登录' }, 401)
    return c.json({ error: '实例已停用外部插件。请更新客户端，在「应用 → 本机插件」使用网页或重新连接 MCP。' }, 410)
  }
  app.get(pluginBase + '/mcp', retired)
  app.post(pluginBase + '/approve', retired)
  app.post(pluginBase + '/run', retired)
}
