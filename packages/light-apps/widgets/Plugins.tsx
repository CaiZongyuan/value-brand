"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { connectMcp, disconnectMcp, externalTarget, mcpConnection, runExternal } from '../../device-client/external.ts'
import { ExternalError, publicUrl } from '../../device-client/external-network.ts'
import { useDirectoryBack } from '../../directory/Confirm.tsx'
import { Button, Input, Modal } from '../../ui/controls.tsx'
import { getLocale, t, useLocale } from '../../ui/i18n.ts'
import { CalendarDays, Clock3, Globe, Sparkles, Workflow } from '../../ui/icons.tsx'
import { externalInput } from './plugin-input.ts'
import { permission, rememberMcp, savedMcp, setPermission, settingKey, useMcp, usePermission } from './plugin-settings.ts'
import { type PluginCall, type WidgetHost, widgetLimits } from './types.ts'
import './plugins.css'

type Props = { host: WidgetHost; onClose: () => void }
type ApprovalProps = Props & { appId: string; appTitle: string; call: PluginCall; onResult: (value: string) => void }

function plugins() {
  return [
    { name: 'agent', label: t('询问助手', 'Ask the assistant'), Icon: Sparkles, result: t('模型回复', 'Model reply') },
    { name: 'device', label: t('设备时间', 'Device clock'), Icon: Clock3, result: t('本机日期、时间和时区', 'Local date, time and time zone') },
    { name: 'calendar', label: t('日历忙闲', 'Calendar availability'), Icon: CalendarDays, result: t('指定日期的忙碌时段', 'Busy intervals for this date') },
    { name: 'web', label: t('读取网页', 'Read a web page'), Icon: Globe, result: t('公开网页正文', 'Public page text') },
    { name: 'mcp', label: t('MCP 查询', 'MCP query'), Icon: Workflow, result: t('只读查询结果', 'Read-only result') },
  ]
}

function unavailable(host: WidgetHost, name: string) {
  if (name === 'calendar' && !host.calendar) return t('请在已登录的手机上使用。', 'Use a signed-in phone.')
  if (name === 'agent' && !host.model) return t('请先连接模型。', 'Connect a model first.')
}

function PluginSetting({ host, plugin }: { host: WidgetHost; plugin: ReturnType<typeof plugins>[number] }) {
  const { name, Icon, label } = plugin
  const key = settingKey(host, name)
  const enabled = !!usePermission(key)
  const [failed, setFailed] = useState(false)
  const descriptions: Record<string, string> = {
    agent: host.modelLabel || t('当前模型', 'Current model'),
    device: t('在本机读取日期、时间和时区', 'Read date, time and time zone on this device'),
    calendar: t('读取所选日期的忙碌时段', 'Read busy intervals for the selected day'),
    web: t('本机直连公开 HTTPS 网页，搜索使用 Bing 和 DuckDuckGo', 'Public HTTPS pages and Bing or DuckDuckGo searches from this device'),
    mcp: t('本机连接助手和应用可用的只读工具', 'Connect read-only tools for the assistant and apps'),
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

function McpSettings({ host, revision }: { host: WidgetHost; revision: string }) {
  const { scope } = host
  const connected = useMcp(scope)
  const [saved] = useState(() => savedMcp(scope))
  const [endpoint, setEndpoint] = useState(saved?.endpoint ?? '')
  const [names, setNames] = useState(saved?.names ?? '')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const running = useRef<AbortController | null>(null)
  const address = publicUrl(endpoint.trim(), token.trim())
  const valid = address && !address.includes('?') && names.trim() && !(token.trim() && names.includes(token.trim()))
  useLayoutEffect(() => () => running.current?.abort(), [])

  async function connect() {
    if (running.current || !valid || revision !== permission(settingKey(host, 'mcp'))) return
    const controller = new AbortController()
    running.current = controller
    setBusy(true)
    setError('')
    setToken('')
    try {
      await connectMcp(scope, { endpoint, names: names.split(/[,，]/), token }, controller.signal)
      controller.signal.throwIfAborted()
      rememberMcp(host, revision)
    } catch (reason) {
      if (!controller.signal.aborted) setError(failure(reason))
    } finally {
      running.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <section className="widget-plugin-connection">
    <strong>{t('本机 MCP 连接', 'MCP on this device')}</strong>
    {connected ? <>
      <p dir="ltr">{connected.endpoint}</p>
      <p role="status">{t('已连接的只读工具', 'Connected read-only tools')} · {connected.tools.join(', ')}</p>
      <Button onClick={() => disconnectMcp(scope)}>{t('断开连接', 'Disconnect')}</Button>
    </> : <>
      <Field>
        <FieldLabel>{t('MCP 服务地址', 'MCP endpoint')}</FieldLabel>
        <Input dir="ltr" inputMode="url" autoCapitalize="none" spellCheck={false} autoComplete="off" maxLength={4096}
          placeholder="https://tools.example.org/mcp" disabled={busy} value={endpoint}
          onValueChange={value => { setEndpoint(value); setToken(''); setError('') }} />
        <FieldDescription>{t('仅限公网 HTTPS 地址，请去掉查询参数和凭据。',
          'Use a public HTTPS address without query parameters or credentials.')}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel>{t('允许的只读工具', 'Allowed read-only tools')}</FieldLabel>
        <Input dir="ltr" autoCapitalize="none" spellCheck={false} placeholder="prices, exhibits" disabled={busy}
          maxLength={1320} value={names} onValueChange={value => { setNames(value); setError('') }} />
        <FieldDescription>{t('最多 20 个名称，用逗号分隔。', 'Up to 20 names, separated by commas.')}</FieldDescription>
      </Field>
      <Field data-agent-hidden="">
        <FieldLabel>{t('访问令牌（可选）', 'Access token (optional)')}</FieldLabel>
        <PasswordInput disabled={busy} autoComplete="off" value={token} onValueChange={setToken}>
          <PasswordInputControl className="vb-field" maxLength={4096} data-agent-secret="" />
        </PasswordInput>
        <FieldDescription>{t('令牌仅留在本机内存，重新连接时需再次输入。',
          'The token stays in memory on this device. Enter it again when reconnecting.')}</FieldDescription>
      </Field>
      {valid && <p>{t('在此地址检查只读工具', 'Check read-only tools at')} <bdi dir="ltr">{address}</bdi></p>}
      {error && <p role="alert" className="vb-error">{error}</p>}
      {busy ? <Button onClick={() => { running.current?.abort(); setBusy(false) }}>
        {t('取消连接', 'Cancel connection')}
      </Button> : <Button variant="primary" disabled={!valid} onClick={() => { void connect() }}
        data-agent-confirm={valid ? [t('连接 MCP', 'Connect to MCP'), address, names].join(' · ') : undefined}>
        {t('连接并检查', 'Connect and check')}
      </Button>}
    </>}
  </section>
}

function PluginSettings({ host, onClose }: Props) {
  useLocale()
  useDirectoryBack(true, onClose)
  const revision = usePermission(settingKey(host, 'mcp'))
  return <Modal title={t('本机插件', 'Plugins on this device')} onClose={onClose}>
    <div className="widget-plugin-settings">
      <p>{t('每次调用都要由你确认。停用插件会撤销正在进行的请求。',
        'You approve each request. Turning a plugin off cancels pending requests.')}</p>
      <div className="widget-plugin-list">
        {plugins().filter(plugin => plugin.name !== 'calendar' || host.calendar).map(plugin =>
          <PluginSetting key={plugin.name} plugin={plugin} host={host} />)}
      </div>
      {host.scope && revision && <McpSettings key={revision} host={host} revision={revision} />}
    </div>
  </Modal>
}

function display(value: string) {
  return value.replace(/[\p{Cf}\p{Cc}]/gu, ch => ch === '\n' ? ch : '\\u{' + ch.codePointAt(0)!.toString(16) + '}')
}

function failure(reason: unknown) {
  if (reason instanceof ExternalError) return reason.message
  if (reason instanceof Error && reason.name === 'TimeoutError') return t('连接超时，请重试。', 'Connection timed out. Try again.')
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
  const [initialRevision] = useState(revision)
  const connection = useMcp(host.scope)
  const [initialConnection] = useState(connection)
  const external = externalInput(name, input)
  const destination = external && externalTarget(host.scope, external.name, external.args)
  const running = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [closed, setClosed] = useState(false)
  const title = display(appTitle || appId)
  const reading = external?.name === 'read_webpage'
  const params = external && !reading ? JSON.stringify(external.args, null, 2) : input
  const resultLabel = external?.name === 'web_search' ? t('搜索结果', 'Search results')
    : external?.name === 'mcp_list' ? t('只读工具列表', 'Read-only tools') : plugin?.result
  const via = host.server ? host.server + ' → ' : ''
  const destinations: Record<string, string> = {
    agent: (host.modelLabel === host.server ? '' : via) + (host.modelLabel || t('当前模型', 'Current model')),
    device: t('本机时钟', 'This device’s clock'),
    calendar: t('本机日历，仅返回忙碌时段', 'On-device calendar, busy times only'),
    web: reading && destination ? new URL(destination).origin : destination || '—',
    mcp: destination || '—',
  }
  const target = plugin ? display(destinations[name]) : '—'
  function checkRequest() {
    if (!plugin || !host.scope || !appId || input.length > widgetLimits.request) return t('无效的插件请求。', 'Invalid plugin request.')
    if (external && !/^[^\s\p{C}]{1,160}$/u.test(appId)) return t('无效的应用编号。', 'Invalid app ID.')
    if (!revision) return t('插件已停用。请在本机插件中开启后重新发起。', 'Plugin off. Enable it in plugin settings and request again.')
    if (initialRevision !== revision) return t('插件授权已变更，请在本机插件中核对后重新发起。',
      'Plugin access changed. Check plugin settings and request again.')
    if (name === 'agent' && !input.trim()) return t('请提供问题。', 'Enter a question.')
    if (name === 'calendar' && !/^\d{4}-\d{2}-\d{2}$/.test(input)) return t('请选择查询日期。', 'Choose a date.')
    if (name === 'web' && !destination) return t('请提供公开 HTTPS 地址或公开搜索关键词。', 'Enter a public HTTPS address or public search terms.')
    if (name === 'mcp' && (!connection || connection !== initialConnection)) {
      return t('请在本机插件中核对 MCP 连接后重新发起。', 'Check the MCP connection in plugin settings and request again.')
    }
    if (name === 'mcp' && !destination) return t('请检查获准的工具名称和公开参数。', 'Check the authorized tool and public arguments.')
    return unavailable(host, name)
  }
  const issue = checkRequest()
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
  }, [revision, name === 'mcp' ? connection : undefined])

  async function allow() {
    if (closed || running.current || issue || revision !== permission(key)) return
    if (name === 'mcp' && mcpConnection(host.scope) !== initialConnection) return
    const controller = new AbortController()
    running.current = controller
    setBusy(true)
    setError('')
    const current = () => !controller.signal.aborted && permission(key) === revision
      && (name !== 'mcp' || mcpConnection(host.scope) === initialConnection)
    let value: string
    try {
      if (name === 'device') {
        value = new Date().toLocaleString(getLocale()) + ' · ' + Intl.DateTimeFormat().resolvedOptions().timeZone
      } else if (name === 'calendar' && host.calendar) {
        value = await host.calendar(input, controller.signal)
      } else if (name === 'agent' && host.model) {
        value = host.instance ? await host.model(input, controller.signal, undefined, appId) : await host.model(input, controller.signal)
      } else if (external && destination) {
        const output = await runExternal(host.scope, external.name, external.args, controller.signal)
        if (reading || external.name === 'mcp_query') {
          const { text, truncated } = JSON.parse(output)
          value = truncated ? text + '…' : text
        } else value = output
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
          <dd><bdi>{title}</bdi> · {resultLabel ?? '—'}</dd>
        </dl>
      </div>
      {(issue || error) && <p role="alert" className="vb-error">{issue || error}</p>}
      <div className="widget-plugin-actions">
        <AlertDialogClose data-ui-button="outline">{busy ? t('取消请求', 'Cancel request') : t('拒绝', 'Deny')}</AlertDialogClose>
        <AlertDialogClose data-ui-button="primary" value="confirm" disabled={busy || !!issue}
          data-agent-confirm={issue ? undefined : [title, appId, plugin?.label, target, display(params), resultLabel].join(' · ')}>
          {busy ? t('正在处理…', 'Working…') : t('仅允许本次', 'Allow once')}
        </AlertDialogClose>
      </div>
    </AlertDialogContent>
  </AlertDialog>
}
