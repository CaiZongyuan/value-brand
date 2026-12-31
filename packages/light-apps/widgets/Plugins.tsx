"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { type Api, jsonPost } from '../../contracts/index.ts'
import { useDirectoryBack } from '../../directory/Confirm.tsx'
import { Button, Modal } from '../../ui/controls.tsx'
import { getLocale, t, useLocale } from '../../ui/i18n.ts'
import { CalendarDays, Clock3, Globe, RefreshCw, Sparkles, Workflow } from '../../ui/icons.tsx'
import { mcpInput, pluginBase, webInput } from './plugin-input.ts'
import { permission, setPermission, settingKey, usePermission } from './plugin-settings.ts'
import { type PluginCall, type WidgetHost, widgetLimits } from './types.ts'
import './plugins.css'

type Props = { host: WidgetHost; onClose: () => void }
type ApprovalProps = Props & { appId: string; appTitle: string; call: PluginCall; onResult: (value: string) => void }
type ToolStatus = { mcpStatus: string; mcpTools: string[]; searchProviders: string[] }
type Connection = { origin: string; connection: string }

function plugins() {
  return [
    { name: 'agent', label: t('询问助手', 'Ask the assistant'), Icon: Sparkles, result: t('模型回复', 'Model reply') },
    { name: 'device', label: t('设备时间', 'Device clock'), Icon: Clock3, result: t('本机日期、时间和时区', 'Local date, time and time zone') },
    { name: 'calendar', label: t('日历忙闲', 'Calendar availability'), Icon: CalendarDays, result: t('指定日期的忙碌时段', 'Busy intervals for this date') },
    { name: 'web', label: t('读取网页', 'Read a web page'), Icon: Globe, result: t('公开网页正文', 'Public page text') },
    { name: 'mcp', label: t('MCP 查询', 'MCP query'), Icon: Workflow, result: t('只读查询结果', 'Read-only result') },
  ]
}

function remote(host: WidgetHost) {
  if (host.scope && host.plugins && host.server) return host.api
}

function unavailable(host: WidgetHost, name: string) {
  if (name === 'calendar' && !host.calendar) return t('请在已登录的手机上使用。', 'Use a signed-in phone.')
  if (name === 'agent' && !host.model) return t('请先连接模型。', 'Connect a model first.')
  if ((name === 'web' || name === 'mcp') && !remote(host)) {
    return t('需要连接支持插件的实例。', 'Requires a connected instance with plugin support.')
  }
}

function mcpDescription(status: ToolStatus | null | undefined) {
  if (status === undefined) return t('正在检查连接…', 'Checking connection…')
  if (!status) return t('无法读取连接状态。', 'Could not check the connection.')
  switch (status.mcpStatus) {
    case 'ready': return t('只读工具', 'Read-only tools') + ' · ' + status.mcpTools.join(', ')
    case 'disabled': return t('此实例未配置 MCP。', 'MCP is not configured on this instance.')
    case 'empty': return t('没有可用的只读工具。', 'No read-only tools available.')
    case 'invalid': return t('MCP 配置无效。', 'Invalid MCP configuration.')
    case 'blocked': return t('服务地址受限。', 'Service blocked by policy.')
    case 'unauthorized': return t('MCP 认证失败。', 'MCP authentication failed.')
    case 'timeout': return t('连接超时。', 'Connection timed out.')
    default: return t('暂时无法连接。', 'Connection unavailable.')
  }
}

function PluginSetting({ host, plugin, status }: {
  host: WidgetHost; plugin: ReturnType<typeof plugins>[number]; status?: ToolStatus | null
}) {
  const { name, Icon, label } = plugin
  const key = settingKey(host, name)
  const enabled = !!usePermission(key)
  const [failed, setFailed] = useState(false)
  const descriptions: Record<string, string> = {
    agent: host.modelLabel || t('当前模型', 'Current model'),
    device: t('在本机读取日期、时间和时区', 'Read date, time and time zone on this device'),
    calendar: t('读取所选日期的忙碌时段', 'Read busy intervals for the selected day'),
    web: t('仅通过实例读取公网 HTTPS 正文', 'Read public HTTPS text via the instance'),
    mcp: mcpDescription(status),
  }
  return <label className="widget-plugin-row">
    <span className="widget-plugin-icon" aria-hidden="true"><Icon /></span>
    <span>
      <strong>{label}</strong>
      <small>{unavailable(host, name) ?? descriptions[name]}</small>
      {failed && <small role="alert" className="vb-error">{t('设置保存失败，当前窗口已停用。', 'Could not save. Disabled in this window.')}</small>}
    </span>
    <Switch aria-label={label} checked={enabled} disabled={!host.scope}
      data-agent-confirm={enabled ? undefined : t('允许应用请求使用', 'Let apps request ') + label}
      onCheckedChange={value => setFailed(!setPermission(key, value))}><SwitchThumb /></Switch>
  </label>
}

export function Plugins(props: Props) {
  return <PluginSettings key={settingKey(props.host, '')} {...props} />
}

function usePluginInfo<T>(api: Api | undefined, path: string, attempt = 0) {
  const [info, setInfo] = useState<T | null>()
  useEffect(() => {
    setInfo(undefined)
    if (!api) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
    api<T>(path, { signal }).then(data => {
      if (!controller.signal.aborted) setInfo(data)
    }).catch(() => { if (!controller.signal.aborted) setInfo(null) })
    return () => controller.abort()
  }, [api, path, attempt])
  return info
}

function PluginSettings({ host, onClose }: Props) {
  useLocale()
  useDirectoryBack(true, onClose)
  const api = remote(host)
  const [attempt, retry] = useState(0)
  const status = usePluginInfo<ToolStatus>(api, '/api/tools/status', attempt)
  return <Modal title={t('本机插件', 'Plugins on this device')} onClose={onClose}>
    <div className="widget-plugin-settings">
      <p>{t('每次调用都要由你确认。停用插件会撤销正在进行的请求。',
        'You approve each request. Turning a plugin off cancels pending requests.')}</p>
      <div className="widget-plugin-list">
        {plugins().filter(plugin => plugin.name !== 'calendar' || host.calendar).map(plugin =>
          <PluginSetting key={plugin.name} plugin={plugin} host={host} status={status} />)}
      </div>
      {api && <section className="widget-plugin-connection">
        <div>
          <strong>{t('已连接实例', 'Connected instance')}</strong>
          <small dir="ltr">{host.server}</small>
          {status && <small>{t('搜索来源', 'Search providers')} · {status.searchProviders.join(', ') || t('已关闭', 'Off')}</small>}
        </div>
        <Button variant="ghost" disabled={status === undefined} onClick={() => retry(n => n + 1)}>
          <RefreshCw size={16} />{t('重新检查', 'Check again')}
        </Button>
      </section>}
    </div>
  </Modal>
}

function display(value: string) {
  return value.replace(/[\p{Cf}\p{Cc}]/gu, ch => ch === '\n' ? ch : '\\u{' + ch.codePointAt(0)!.toString(16) + '}')
}

function failure(reason: unknown) {
  const status = reason && typeof reason === 'object' && 'status' in reason && reason.status
  switch (status) {
    case 401: return t('登录已失效，请重新登录。', 'Session expired. Sign in again.')
    case 403: return t('授权或目标不可用，请核对连接后重新发起。', 'Access denied. Check the connection and make a new request.')
    case 413: return t('内容超出限制，请缩短请求。', 'Content too large. Shorten the request.')
    case 429: return t('已达调用上限，请稍后重试。', 'Request limit reached. Try again later.')
    default: return t('请求未完成，请核对参数和连接。', 'Request failed. Check the input and connection.')
  }
}

export function PluginApproval(props: ApprovalProps) {
  const { host, appId, appTitle, call } = props
  const owner = settingKey(host, appId)
  const [initialOwner] = useState(owner)
  const dismiss = useEffectEvent(props.onClose)
  useLayoutEffect(() => {
    if (owner !== initialOwner) dismiss()
  }, [owner, initialOwner])
  if (owner !== initialOwner) return null
  const key = JSON.stringify([host.plugins, host.modelLabel, !!host.model, appTitle, call.name, call.input])
  return <Review key={key} {...props} />
}

function Review({ host, appId, appTitle, call, onClose, onResult }: ApprovalProps) {
  useLocale()
  const { name, input } = call
  const plugin = plugins().find(plugin => plugin.name === name)
  const key = settingKey(host, name)
  const revision = usePermission(key)
  const api = remote(host)
  const query = name === 'mcp' ? mcpInput(input) : undefined
  const address = name === 'web' ? webInput(input) : undefined
  const info = usePluginInfo<Connection>(revision && query && appId ? api : undefined, pluginBase + '/mcp')
  const running = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [closed, setClosed] = useState(false)
  const title = display(appTitle || appId)
  const params = query ? JSON.stringify(query, null, 2) : address ?? input
  const via = host.server ? host.server + ' → ' : ''
  const destinations: Record<string, string> = {
    agent: (host.modelLabel === host.server ? '' : via) + (host.modelLabel || t('当前模型', 'Current model')),
    device: t('本机时钟', 'This device’s clock'),
    calendar: t('本机日历，仅返回忙碌时段', 'On-device calendar, busy times only'),
    web: via + (address ? new URL(address).origin : 'HTTPS'),
    mcp: via + [info?.origin || 'MCP', query?.tool].filter(Boolean).join(' · '),
  }
  const target = plugin ? display(destinations[name]) : '—'
  function checkRequest() {
    if (!plugin || !host.scope || !appId || input.length > widgetLimits.request) return t('无效的插件请求。', 'Invalid plugin request.')
    if (!revision) return t('插件已停用。请在本机插件中开启后重新发起。', 'Plugin off. Enable it in plugin settings and request again.')
    if (name === 'agent' && !input.trim()) return t('请提供问题。', 'Enter a question.')
    if (name === 'calendar' && !/^\d{4}-\d{2}-\d{2}$/.test(input)) return t('请选择查询日期。', 'Choose a date.')
    if (name === 'web' && !address) return t('请提供公开的 HTTPS 地址。', 'Enter a public HTTPS address.')
    if (name === 'mcp' && !query) return t('请提供 tool 和 arguments。', 'Provide tool and arguments as JSON.')
    if (name === 'mcp' && info !== undefined && (!info?.origin || !info.connection)) {
      return t('无法确认 MCP 连接。', 'Could not verify the MCP connection.')
    }
    return unavailable(host, name)
  }
  const issue = checkRequest()
  const waiting = name === 'mcp' && !info && !issue
  function close() {
    running.current?.abort()
    setClosed(true)
    onClose()
  }
  useDirectoryBack(!closed, close)
  useLayoutEffect(() => {
    setBusy(false)
    return () => {
      running.current?.abort()
      running.current = null
    }
  }, [revision, api])

  async function allow() {
    if (closed || running.current || issue || waiting || revision !== permission(key)) return
    const controller = new AbortController()
    running.current = controller
    setBusy(true)
    setError('')
    const current = () => !controller.signal.aborted && permission(key) === revision
    let value: string
    try {
      if (name === 'device') {
        value = new Date().toLocaleString(getLocale()) + ' · ' + Intl.DateTimeFormat().resolvedOptions().timeZone
      } else if (name === 'calendar' && host.calendar) {
        value = await host.calendar(input, controller.signal)
      } else if (name === 'agent' && host.model) {
        value = host.instance ? await host.model(input, controller.signal, undefined, appId) : await host.model(input, controller.signal)
      } else if (api && (address || query)) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
        const request = { appId, name, input: address ?? JSON.stringify(query), connection: info?.connection }
        const { ticket } = await api<{ ticket: string }>(pluginBase + '/approve', { ...jsonPost(request), signal })
        if (!current()) return
        signal.throwIfAborted()
        const response = await api<{ value: string }>(pluginBase + '/run', { ...jsonPost({ ticket, request }), signal })
        signal.throwIfAborted()
        value = response.value
      } else return
      if (typeof value !== 'string' || value.length > widgetLimits.state) throw new Error()
    } catch (reason) {
      if (current()) setError(failure(reason))
      return
    } finally {
      if (running.current === controller) {
        running.current = null
        if (!controller.signal.aborted) setBusy(false)
      }
    }
    if (current()) {
      onResult(value)
      close()
    }
  }

  if (closed) return null
  return <AlertDialog open onOpenChange={(open, details) => {
    if (open) return
    if (details.returnValue === 'confirm' && details.reason === 'close-press') {
      details.cancel()
      void allow()
    } else close()
  }}>
    <AlertDialogBackdrop />
    <AlertDialogContent className="widget-plugin-review">
      <AlertDialogTitle>{plugin?.label ?? t('插件请求', 'Plugin request')}</AlertDialogTitle>
      <div className="widget-plugin-details" tabIndex={0}>
        <AlertDialogDescription>
          {t('来自 ', 'Requested by ')}<strong dir="auto">{title}</strong>
          <small dir="ltr">{appId}</small>
        </AlertDialogDescription>
        <dl>
          <dt>{t('目标', 'Destination')}</dt>
          <dd dir="ltr">{target}</dd>
          <dt>{name === 'device' || name === 'calendar' ? t('本机参数', 'Local input') : t('发送内容', 'Sending')}</dt>
          <dd><pre dir="ltr">{display(params) || t('无', 'None')}</pre></dd>
          <dt>{t('回传给', 'Return to')}</dt>
          <dd><bdi>{title}</bdi> · {plugin?.result ?? '—'}</dd>
        </dl>
      </div>
      {waiting && <p role="status">{t('正在核对连接…', 'Checking connection…')}</p>}
      {(issue || error) && <p role="alert" className="vb-error">{issue || error}</p>}
      <div className="widget-plugin-actions">
        <AlertDialogClose data-ui-button="outline">{busy ? t('取消请求', 'Cancel request') : t('拒绝', 'Deny')}</AlertDialogClose>
        <AlertDialogClose data-ui-button="primary" value="confirm" disabled={busy || !!issue || waiting}
          data-agent-confirm={[title, appId, plugin?.label, target, display(params), plugin?.result].join(' · ')}>
          {busy ? t('正在处理…', 'Working…') : t('仅允许本次', 'Allow once')}
        </AlertDialogClose>
      </div>
    </AlertDialogContent>
  </AlertDialog>
}
