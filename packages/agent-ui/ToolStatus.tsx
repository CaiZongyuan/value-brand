import { useEffect, useState } from 'react'
import type { Api } from '../contracts'
import { useDeviceTools } from '../device-client'
import { Button, Modal } from '../ui/controls'
import { t } from '../ui/i18n'

type ToolStatus = {
  execution?: 'device'
  searchProviders: string[]
  mcpTools: string[]
  mcpStatus:
    | 'disabled'
    | 'invalid'
    | 'ready'
    | 'empty'
    | 'blocked'
    | 'unauthorized'
    | 'timeout'
    | 'unavailable'
}

export default function ToolConnections({ api, close }: { api: Api; close: () => void }) {
  const device = useDeviceTools()
  const [result, setResult] = useState<ToolStatus | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    api<ToolStatus>('/api/tools/status', { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
      .then((data) => {
        if (!signal.aborted) setResult(data)
      })
      .catch(() => {
        if (!signal.aborted) setResult(null)
      })
    return () => controller.abort()
  }, [api, attempt])
  const states = {
    disabled: t('此服务器尚未配置 MCP。', 'MCP is not configured on this server.'),
    invalid: t('检查服务地址和只读工具名单。', 'Check the endpoint and allowed tools.'),
    ready: result?.mcpTools.join(', '),
    empty: t('未发现获准的只读工具。', 'No approved read-only tools found.'),
    blocked: t('服务地址不符合访问策略。', 'The server address is blocked by policy.'),
    unauthorized: t('请管理员检查服务凭据。', 'Ask your administrator to check the credentials.'),
    timeout: t('连接超时，请重试。', 'Connection timed out. Try again.'),
    unavailable: t('服务暂不可用，请重试。', 'Service unavailable. Try again.'),
  }
  const local = result?.execution === 'device'
  const search = local ? (device.search ? 'Bing → DuckDuckGo' : '') : result?.searchProviders.join(' → ')
  return (
    <Modal title={t('工具连接', 'Tool connections')} onClose={close}>
      <div className="vb-agent-panel">
        {result === undefined && <p role="status">{t('正在检查工具…', 'Checking tools…')}</p>}
        {result === null && <p role="alert">{t('无法读取工具状态。', 'Couldn’t load tool status.')}</p>}
        {result && (
          <>
            <section>
              <h3>{t('搜索来源顺序', 'Search order')}</h3>
              <p>{search || t('已关闭', 'Disabled')}</p>
            </section>
            <section>
              <h3>{t('MCP 只读工具', 'Read-only MCP tools')}</h3>
              <p>{local ? device.mcp?.join(', ') || t('在「应用」的本机插件中连接只读服务。',
                'Connect a read-only service in Apps → Plugins on this device.') : states[result.mcpStatus]}</p>
            </section>
          </>
        )}
        <Button
          disabled={result === undefined}
          onClick={() => {
            setResult(undefined)
            retry((n) => n + 1)
          }}
        >
          {t('重新检查', 'Check again')}
        </Button>
      </div>
    </Modal>
  )
}
