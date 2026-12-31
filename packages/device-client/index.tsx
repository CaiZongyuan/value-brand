import { createContext, lazy, Suspense, useContext, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import type { DeviceAdapters } from '../device-ui'
import type { ServerInfo } from '../client-runtime'
import type { LinuxTool } from '../contracts/mobile-linux'
import type { ViewProps } from '../contracts'
import type {
  DeviceInfo,
  DevicePlatform,
  DeviceRegistration,
  DeviceRunner,
  ExecutionTarget,
} from '../contracts/device'
import { platform } from '../../apps/mobile/bridge'
import { Button, IconButton, Input, Modal } from '../ui/controls'
import { t } from '../ui/i18n'
import { Check, ChevronDown, ChevronRight, LoaderCircle, Monitor, RefreshCw, Server, Smartphone } from '../ui/icons'
import { createDeviceHost, type HostState, type HostStatus } from './host'
import { disconnectMcp, mcpConnection, subscribeMcp } from './external'
import { createWatchClient, desktopSource } from './watch'
import './device.css'

const Approval = lazy(async () => ({ default: (await import('../device-ui')).DeviceApproval }))
const AppointmentApproval = lazy(() => import('../../modules/community/AppointmentApproval'))
const LinuxSettings = lazy(async () => ({ default: (await import('./LinuxSettings')).LinuxSettings }))
const DataSettings = lazy(async () => ({ default: (await import('../device-ui')).DeviceDataSettings }))

const desktop = () => import('../../apps/desktop/device-client')
const phone = () => import('../../apps/mobile/device-tools')
const mobile = platform === 'android' || platform === 'ios'
const adapters: DeviceAdapters =
  platform === 'desktop'
    ? {
        chooseFolder: async () => (await desktop()).chooseFolder(),
        forgetFolder: async () => (await desktop()).forgetFolder(),
        listFolder: async () => (await desktop()).listFolder(),
        readFile: async (path) => (await desktop()).readFile(path),
      }
    : mobile
      ? {
          readBusy: async (date) => (await phone()).readBusy(date),
          readToday: async () => (await phone()).readToday(),
        }
      : {}

const runner: DeviceRunner = async (...args) => {
  const run =
    platform === 'desktop'
      ? (await desktop()).runDesktop
      : (await import('../device-runtime/browser')).runBrowser
  args[3].throwIfAborted()
  return run(...args)
}

function registration(name: string, capabilities: ServerInfo['capabilities'], linux: LinuxTool[], mcp: boolean): DeviceRegistration {
  const tools: DeviceRegistration['tools'] = ['device_time', 'device_notes']
  if (mobile) tools.push('calendar_busy', 'health_today')
  if (platform === 'desktop') tools.push('folder_list', 'folder_read')
  if (capabilities?.deviceTools) {
    tools.push('web_search', 'read_webpage', 'create_document', 'create_image', ...linux)
    if (mcp) tools.push('mcp_list', 'mcp_query')
    if (globalThis.Worker) tools.push('codemode')
  }
  if (capabilities?.communityAppointments) tools.push('community_appointment')
  return { platform, name, tools }
}

function platformName(value: DevicePlatform) {
  return { desktop: t('桌面端', 'Desktop'), android: 'Android', ios: 'iOS', web: t('浏览器', 'Browser') }[
    value
  ]
}
function statusLabel(status: HostStatus) {
  return {
    online: t('在线，等待任务', 'Ready for tasks'),
    connecting: t('正在连接…', 'Connecting…'),
    waiting: t('等待你的确认', 'Waiting for approval'),
    running: t('本机正在执行', 'Running on this device'),
    offline: t('暂时离线，等待重连', 'Offline · Reconnecting…'),
    'other-tab': t('另一标签页正在接收任务', 'Another tab is receiving tasks'),
  }[status]
}

type Choice = { target: ExecutionTarget; label: string }
type Context = {
  view: ViewProps
  storageKey: string
  state: HostState
  enabled: boolean
  supportsLocalOnly: boolean
  acceptRemote: boolean
  name: string
  update: (enabled: boolean, name: string, acceptRemote?: boolean) => void
  choices: Map<string, Choice | null>
  choose: (room: string, choice?: Choice) => void
  wake: () => void
  updateLinux?: (tools: LinuxTool[]) => void
}
const DeviceContext = createContext<Context | null>(null)

function deviceMode(key: string, supportsLocalOnly: boolean) {
  const saved = localStorage.getItem(key)
  // Older instances accept only explicit registration, which also enables delegation.
  if (saved === 'on') return 'on'
  if (!supportsLocalOnly || saved === 'off') return 'off'
  if (saved !== null) return 'local'
  const available = platform === 'desktop' || (navigator.locks && globalThis.indexedDB && globalThis.Worker && crypto.subtle)
  return available ? 'local' : 'off'
}

export function DeviceProvider({
  view,
  storageKey,
  signal,
  supportsLocalOnly,
  capabilities,
  children,
}: {
  view: ViewProps
  storageKey: string
  signal: number
  supportsLocalOnly: boolean
  capabilities?: ServerInfo['capabilities']
  children: ReactNode
}) {
  const key = 'vb-device:' + storageKey
  const [mode, setMode] = useState(() => deviceMode(key, supportsLocalOnly))
  const enabled = mode !== 'off'
  const acceptRemote = mode === 'on'
  const [name, setName] = useState(() => localStorage.getItem(key + ':name') || platformName(platform))
  const [state, change] = useState<HostState>({ status: 'offline' })
  // Missing means the client default. A null entry explicitly selects the server.
  const [choices, setChoices] = useState(new Map<string, Choice | null>())
  const host = useRef<ReturnType<typeof createDeviceHost> | undefined>(undefined)
  const watches = useRef<ReturnType<typeof createWatchClient> | undefined>(undefined)
  const supportsLinux = mobile && !!capabilities?.deviceTools
  const connection = useSyncExternalStore(subscribeMcp, () => mcpConnection(storageKey), () => undefined)
  useEffect(() => () => disconnectMcp(storageKey), [storageKey])
  const [linux, updateLinux] = useState<LinuxTool[]>([])
  const { api, toast } = view
  useEffect(() => {
    if (!supportsLinux) return
    let active = true
    void import('./LinuxClient').then(module => module.linuxCapabilities(storageKey)).then(tools => {
      if (active && tools.length) updateLinux(tools)
    }).catch(() => {})
    return () => { active = false }
  }, [supportsLinux, storageKey])
  useEffect(() => {
    if (!enabled) {
      change({ status: 'offline' })
      return
    }
    // A response can beat the storage event from the window that changed permission.
    const isCurrent = () => deviceMode(key, supportsLocalOnly) === mode
    const client = createWatchClient(api, storageKey, platform === 'desktop' ? desktopSource(desktop) : undefined)
    watches.current = client
    const instance = createDeviceHost({
      api,
      identity: storageKey,
      isCurrent,
      registration: { ...registration(name, capabilities, linux, !!connection), ...(!acceptRemote && { localOnly: true }) },
      runner,
      change(state) {
        change(state)
        if (state.device && ['online', 'running', 'waiting'].includes(state.status)) void client.poll(state.device.id, isCurrent)
        else client.pause()
      },
      failed: (error) =>
        toast(error instanceof Error ? error.message : t('设备执行失败', 'Device execution failed')),
    })
    host.current = instance
    return () => {
      host.current = undefined
      watches.current = undefined
      client.pause()
      instance.close()
    }
  }, [api, toast, mode, name, storageKey, supportsLocalOnly, capabilities, linux, connection])
  useEffect(() => {
    if (signal) host.current?.wake()
  }, [signal])
  function applyMode(next: typeof mode) {
    if (enabled && next === 'off') {
      host.current?.close()
      if (state.device) watches.current?.disable(state.device.id)
      setChoices(
        (current) =>
          new Map([...current].filter(([, choice]) => !choice || choice.target.deviceId !== state.device?.id)),
      )
      if (platform === 'desktop') void adapters.forgetFolder?.().catch(() => {})
    }
    setMode(next)
  }
  const syncMode = useEffectEvent(() => applyMode(deviceMode(key, supportsLocalOnly)))
  useEffect(() => {
    function sync(event: StorageEvent) {
      if ((event.key === key || event.key === null) && (!event.storageArea || event.storageArea === localStorage)) syncMode()
    }
    window.addEventListener('storage', sync)
    window.addEventListener('pageshow', syncMode)
    syncMode()
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('pageshow', syncMode)
    }
  }, [key, supportsLocalOnly])
  function update(next: boolean, value: string, remote = !supportsLocalOnly || acceptRemote) {
    const clean = value.trim() || platformName(platform)
    const selected = next ? remote ? 'on' : 'local' : 'off'
    localStorage.setItem(key, selected)
    localStorage.setItem(key + ':name', clean)
    applyMode(selected)
    setName(clean)
  }
  function choose(room: string, choice?: Choice) {
    setChoices((previous) => {
      const next = new Map(previous)
      next.set(room, choice ?? null)
      return next
    })
  }
  const approval = state.approval
  return (
    <DeviceContext.Provider
      value={{
        view,
        storageKey,
        state,
        enabled,
        supportsLocalOnly,
        updateLinux: supportsLinux ? updateLinux : undefined,
        acceptRemote,
        name,
        update,
        choices,
        choose,
        wake: () => host.current?.wake(),
      }}
    >
      {children}
      {approval && (
        <Suspense
          fallback={
            <div role="status" className="vb-toast">
              {t('正在打开确认…', 'Opening approval…')}
            </div>
          }
        >
          {approval.call.name === 'community_appointment' && capabilities?.communityAppointments
            ? <AppointmentApproval {...approval} view={view} key={approval.job.runId + ':' + approval.call.id} />
            : <Approval
              {...approval}
              key={approval.job.runId + ':' + approval.call.id}
              platform={platform}
              storageKey={storageKey}
              adapters={adapters}
            />}
        </Suspense>
      )}
    </DeviceContext.Provider>
  )
}

function destination(device: Context, room: string) {
  const choice = device.choices.get(room)
  if (choice !== undefined) return choice
  if (!device.enabled || !device.state.device) return null
  return { target: { deviceId: device.state.device.id, allowHandoff: false }, label: device.name }
}

function targetLabel(device: Context | null, choice: Choice | null, room: string, retry?: ExecutionTarget | null) {
  if (retry === null) return t('服务器', 'Server')
  const route = retry ?? choice?.target
  const defaultLocal = !retry && device?.enabled && !device.choices.has(room)
  if (defaultLocal || (route && route.deviceId === device?.state.device?.id)) {
    return t('本机', 'This device')
  }
  if (retry && retry.deviceId !== choice?.target.deviceId) return t('原设备', 'Original device')
  return choice?.label ?? t('服务器', 'Server')
}

export function useDeviceTools() {
  const device = useContext(DeviceContext)
  const connection = useSyncExternalStore(subscribeMcp, () => mcpConnection(device?.storageKey ?? ''), () => undefined)
  const tools = device?.enabled && device.state.device?.online ? device.state.device.tools : []
  return {
    search: tools.includes('web_search'),
    mcp: tools.includes('mcp_query') ? connection?.tools : undefined,
  }
}

export function useDestination(room: string, retry?: ExecutionTarget | null) {
  const device = useContext(DeviceContext)
  const choice = device && destination(device, room)
  const pending = device?.enabled && !device.choices.has(room) && !choice
  return {
    target: choice?.target, pending, wake: device?.wake,
    label: targetLabel(device, choice, room, retry), approval: !!device?.state.approval, available: !!device,
  }
}

export function ExecutionNote({
  room,
  retry,
  target,
}: {
  room: string
  retry: boolean
  target?: ExecutionTarget
}) {
  const device = useContext(DeviceContext)
  if (!device) return null
  const choice = destination(device, room)
  if (!retry && device.enabled && !device.choices.has(room)) {
    if (device.state.status === 'online') return null
    if (!device.state.job) return <div className="vb-execution-note" role="status">{statusLabel(device.state.status)}</div>
  }
  const route = retry ? target : choice?.target
  if (!route) return null
  const local = route.deviceId === device.state.device?.id
  const name = local
    ? device.name
    : choice?.target.deviceId === route.deviceId
      ? choice.label
      : t('原设备', 'Original device')
  const active = local && device.state.job?.roomId === room
  return (
    <div className="vb-execution-note" role="status">
      <Monitor size={16} />
      <span>{name}</span>
      {active
        ? statusLabel(device.state.status)
        : route.allowHandoff
          ? t('允许服务器接续', 'Handoff enabled')
          : t('仅此设备', 'Device only')}
    </div>
  )
}

function ToggleHost({ device }: { device: Context }) {
  const { enabled, name, update, state } = device
  const [confirm, setConfirm] = useState(false)
  return (
    <>
      <label className="vb-device-toggle">
        <span>
          {t('允许本机执行', 'Run on this device')}
          <small>
            {enabled
              ? statusLabel(state.status)
              : t('接收同一账号分配的私聊任务', 'Accept private tasks from your account')}
          </small>
        </span>
        <Switch
          checked={enabled}
          aria-label={t('允许本机执行', 'Run on this device')}
          onCheckedChange={(checked) => {
            if (!checked && state.job) setConfirm(true)
            else update(checked, name)
          }}
        >
          <SwitchThumb />
        </Switch>
      </label>
      {confirm && (
        <Modal title={t('停止本机执行？', 'Stop this device?')} onClose={() => setConfirm(false)}>
          <p>{t('本机正在处理的任务会停止。', 'The current device task will stop.')}</p>
          <div className="vb-actions">
            <Button onClick={() => setConfirm(false)}>{t('取消', 'Cancel')}</Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirm(false)
                update(false, name)
              }}
            >
              {t('停止并关闭', 'Stop and disable')}
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}

export function DeviceSettings() {
  const device = useContext(DeviceContext)
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  if (!device) return null
  const label = t('本机与隐私', 'Device and privacy')
  return (
    <>
      <Button
        className="vb-device-entry"
        variant="ghost"
        onClick={() => {
          setInput(device.name)
          setOpen(true)
        }}
      >
        {mobile ? <Smartphone /> : <Monitor />}
        {label}
        <span>{device.enabled ? device.name : t('未启用', 'Off')}</span>
        <ChevronRight />
      </Button>
      {open && (
        <Modal title={label} onClose={() => setOpen(false)}>
          <div className="vb-device-panel">
            <ToggleHost device={device} />
            {device.enabled && device.supportsLocalOnly && <label className="vb-device-toggle">
              <span>{t('接收我的其他设备委派', 'Accept tasks from my other devices')}</span>
              <Switch checked={device.acceptRemote} disabled={!!device.state.job}
                onCheckedChange={checked => device.update(true, device.name, checked)}><SwitchThumb /></Switch>
            </label>}
            <label>
              {t('设备名', 'Device name')}
              <Input
                name="device-name"
                autoComplete="off"
                value={input}
                onValueChange={setInput}
                maxLength={64}
                disabled={!!device.state.job}
              />
            </label>
            {input.trim() !== device.name && (
              <Button
                disabled={!input.trim() || !!device.state.job}
                onClick={() => device.update(device.enabled, input)}
              >
                {t('保存名称', 'Save name')}
              </Button>
            )}
            <p className="vb-muted">
              {t(
                '设备运行助手循环，模型仍通过服务器调用。本机备注、文件、健康与日历数据由你核对后分享。',
                'This device runs the agent loop. Model requests use your server. Review local notes, files, health and calendar data before sharing.',
              )}
            </p>
            <Suspense fallback={<LoaderCircle className="vb-spin" />}>
              <DataSettings storageKey={device.storageKey} platform={platform} adapters={adapters} />
              {device.updateLinux && <LinuxSettings storageKey={device.storageKey} onChange={device.updateLinux} />}
            </Suspense>
          </div>
        </Modal>
      )}
    </>
  )
}

function Picker({ device, room, close }: { device: Context; room: string; close: () => void }) {
  const previous = destination(device, room)
  const [selection, select] = useState<string>()
  const selected = selection ?? previous?.target.deviceId ?? ''
  const [handoff, allow] = useState(previous?.target.allowHandoff ?? false)
  const [rows, setRows] = useState<DeviceInfo[]>()
  const [refresh, reload] = useState(0)
  const [error, fail] = useState('')
  const { api } = device.view
  const self = device.state.device?.id
  const online = device.enabled && !!self && !['offline', 'connecting'].includes(device.state.status)
  useEffect(() => {
    const controller = new AbortController()
    fail('')
    api<DeviceInfo[]>('/api/devices', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then((next) => {
        if (!controller.signal.aborted) setRows(next)
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(t('设备列表暂不可用', 'Device list unavailable'))
      })
    return () => controller.abort()
  }, [api, refresh, self, online])
  const devices = rows?.filter((row) => row.id !== self) ?? []
  if (device.state.device) devices.unshift({ ...device.state.device, online })
  const selectedDevice = devices.find((row) => selected === row.id && row.online)
  const title = t('执行位置', 'Run on')
  return (
    <Modal title={title} onClose={close}>
      <div className="vb-device-panel">
        <ToggleHost device={device} />
        <div className="vb-device-list-heading">
          {t('当前对话', 'This conversation')}
          <IconButton aria-label={t('刷新设备', 'Refresh devices')} onClick={() => reload((v) => v + 1)}>
            <RefreshCw />
          </IconButton>
        </div>
        {error && (
          <p className="vb-error" role="alert">
            {error}
          </p>
        )}
        <RadioGroup
          aria-label={title}
          value={selected}
          onValueChange={(value) => select(value ?? '')}
          className="vb-device-options"
        >
          <Radio value="">
            <Server />
            <span>{t('服务器', 'Server')}</span>
            {!selected && <Check />}
          </Radio>
          {devices.map((row) => (
            <Radio key={row.id} value={row.id} disabled={!row.online}>
              {row.platform === 'android' || row.platform === 'ios' ? <Smartphone /> : <Monitor />}
              <span>
                {row.name}
                {row.id === self && t('（本机）', ' (this device)')}
                <small>
                  {platformName(row.platform)} · {row.online ? t('在线', 'Online') : t('离线', 'Offline')}
                </small>
              </span>
              {selected === row.id && <Check />}
            </Radio>
          ))}
        </RadioGroup>
        {selected && (
          <label className="vb-device-toggle">
            <span>
              {t('允许服务器接续', 'Allow server handoff')}
              <small>
                {t(
                  '离开设备后继续可用步骤。本机工具仍需在设备上确认。',
                  'Continue eligible steps when you leave. Local tools still need the device.',
                )}
              </small>
            </span>
            <Switch checked={handoff} onCheckedChange={allow}>
              <SwitchThumb />
            </Switch>
          </label>
        )}
        <Button
          variant="primary"
          disabled={!!selected && !selectedDevice}
          onClick={() => {
            device.choose(
              room,
              selectedDevice
                ? {
                    target: { deviceId: selectedDevice.id, allowHandoff: handoff },
                    label: selectedDevice.name,
                  }
                : undefined,
            )
            close()
          }}
        >
          {t('应用到后续消息', 'Apply to new messages')}
        </Button>
      </div>
    </Modal>
  )
}

export function Destination({ room, defaultOpen = false }: { room: string; defaultOpen?: boolean }) {
  const device = useContext(DeviceContext)
  const [open, setOpen] = useState(defaultOpen && !device?.state.approval)
  if (!device) return null
  const choice = destination(device, room)
  const local = device.enabled && (!device.choices.has(room) || !!choice && choice.target.deviceId === device.state.device?.id)
  const label = targetLabel(device, choice, room)
  return (
    <>
      <Button
        className="vb-destination"
        variant="ghost"
        aria-label={t('执行位置', 'Run on')}
        aria-description={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        data-ui-round=""
        data-local={local || !!choice || undefined}
        onClick={() => setOpen(true)}
      >
        {local || choice ? <Monitor size={18} /> : <Server size={18} />}
        <span>{label}</span>
        <ChevronDown size={16} trigger="none" />
      </Button>
      {open && createPortal(<Picker device={device} room={room} close={() => setOpen(false)} />, document.body)}
    </>
  )
}
