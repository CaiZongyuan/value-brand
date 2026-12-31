import { useEffect, useState } from 'react'
import { ticketScope, type CommunityDevicesPage, type Pairing } from '../../packages/contracts/community-device.ts'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { Button } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { Plus, RefreshCw } from '../../packages/ui/icons'
import { Choice, Loading, Modal, SaveForm, TextField, usePage } from './controls.tsx'
import { dateLabel, errorMessage, number } from './labels.tsx'

const path = '/api/community/admin/devices'
type Device = CommunityDevicesPage['devices'][number]

function status(device: Device) {
  if (device.state === 'active') return device.online ? t('在线', 'Online') : t('离线', 'Offline')
  return {
    pairing: t('等待配对', 'Awaiting pairing'), paused: t('已暂停', 'Paused'),
    revoked: t('已撤销', 'Revoked'), expired: t('已过期', 'Expired'),
  }[device.state]
}

function Pair({ view, data, close }: { view: ViewProps; data: CommunityDevicesPage; close: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pairing, setPairing] = useState<Pairing>()
  const device = data.devices.find(item => item.deviceId === pairing?.deviceId)
  useEffect(() => {
    if (!pairing) return
    const timer = setTimeout(close, Math.max(0, pairing.pairUntil - Date.now()))
    return () => clearTimeout(timer)
  }, [pairing, close])
  if (pairing) return <Modal title={t('连接社群电脑', 'Connect the computer')} close={close}
    actions={<Button variant="primary" onClick={close}>{t('完成', 'Done')}</Button>}>
    {device && device.state !== 'pairing' ? <p role="status">{device.name} · {status(device)}</p> : <>
      <p>{t('在这台电脑的社群设备客户端输入一次性配对码。', 'Enter this one-time code on the community computer.')}</p>
      <div className="cm-share" data-agent-hidden><code>{pairing.code}</code></div>
      <p className="cm-meta">{t('有效至 ', 'Valid until ')}{dateLabel(pairing.pairUntil)}</p>
      <code>pnpm exec tsx scripts/community-device.ts pair</code>
      <p>{t('配对后在电脑上启动值守。管理员退出后电脑可继续查票。',
        'Start the worker after pairing. It can check tickets after the admin signs out.')}</p>
      <code>pnpm exec tsx scripts/community-device.ts run</code>
    </>}
  </Modal>
  const label = t('授权并生成配对码', 'Authorize and generate code')
  return <Modal title={t('登记社群电脑', 'Register a community computer')} close={close} busy={busy}
    description={t('活动助手只可读取所选活动的余票，授权在开场时结束。票务密钥在社群电脑上配置。',
      'The events assistant can only check seats for the selected event until it starts. Set the ticketing key on the computer.')}
    actions={<>
      <Button variant="ghost" disabled={busy} onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" type="submit" disabled={busy} data-agent-confirm={label}>{label}</Button>
    </>} onSubmit={async event => {
      event.preventDefault()
      if (busy) return
      setBusy(true)
      setError('')
      const form = new FormData(event.currentTarget)
      try {
        const input = { ...ticketScope, ...Object.fromEntries(form) }
        setPairing(await view.api<Pairing>(path, jsonPost(input)))
        view.refresh()
      } catch (reason) {
        setError(errorMessage(reason))
      } finally {
        setBusy(false)
      }
    }}>
    <TextField name="name" label={t('电脑名称', 'Computer name')} max={64} />
    <Choice name="eventId" label={t('授权活动', 'Authorized event')}
      options={data.events.map(item => [item.id, item.title + ' · ' + dateLabel(item.start)])} />
    <TextField name="account" label={t('票务账号别名', 'Ticketing account alias')} max={64} placeholder="box-office"
      validate={value => value && !/^[\w.-]+$/.test(value) ? t('请使用英文字母、数字、点、下划线或短横线。',
        'Use letters, digits, periods, underscores or hyphens.') : ''} />
    {error && <p role="alert">{error}</p>}
  </Modal>
}

export function CommunityDevices({ view }: { view: ViewProps }) {
  const { data, retry, error } = usePage<CommunityDevicesPage>(view, path)
  const [pair, setPair] = useState(false)
  const [change, setChange] = useState<{ device: Device; action: 'pause' | 'resume' | 'revoke' }>()
  useEffect(() => {
    const refresh = setInterval(retry, 15_000)
    return () => clearInterval(refresh)
  }, [view.api])
  if (!data) return <Loading error={error} retry={retry} />
  const { devices, events, pending, receipts } = data
  const eventName = (id: string) => events.find(item => item.id === id)?.title ?? id
  const deviceName = (id: string) => devices.find(item => item.deviceId === id)?.name ?? id
  const actions = { pause: t('暂停', 'Pause'), resume: t('恢复', 'Resume'), revoke: t('撤销授权', 'Revoke access') }
  return <div className="cm-stack">
    <div className="cm-between">
      <Button variant="ghost" onClick={retry}><RefreshCw size={16} aria-hidden />{t('刷新设备状态', 'Refresh devices')}</Button>
      <Button variant="primary" onClick={() => setPair(true)} disabled={!events.length}>
        <Plus size={16} aria-hidden />{t('登记电脑', 'Register computer')}
      </Button>
    </div>
    {error && <Loading error={error} retry={retry} />}
    {!events.length ? <p>{t('请先在内容配置中发布活动。', 'Publish an event in Content first.')}</p>
      : !devices.length && <p className="cm-share">{t('登记常开的社群电脑，让活动助手为会员查余票。',
        'Register an always-on computer so the events assistant can check ticket availability.')}</p>}
    {devices.map(device => {
      const current = device.state === 'active' || device.state === 'paused'
      const toggle = device.state === 'active' ? 'pause' : 'resume'
      const name = devices.some(item => item.deviceId !== device.deviceId && item.name === device.name)
        ? device.name + ' · ' + device.deviceId.slice(0, 8) : device.name
      return <article className="cm-line" key={device.deviceId}>
        <div className="cm-between"><h3>{name}</h3><span className="cm-status">{status(device)}</span></div>
        <p>{t('活动助手 · 查余票', 'Events assistant · Ticket availability')} · {eventName(device.eventId)} · {device.account}</p>
        <p className="cm-meta">{t('授权截止 ', 'Expires ')}{dateLabel(device.expiresAt)}
          {device.lastSeen && t(' · 上次在线 ', ' · Last seen ') + dateLabel(device.lastSeen)}</p>
        <div className="cm-row">
          {current && <Button aria-label={actions[toggle] + ' · ' + name} onClick={() => setChange({ device, action: toggle })}>
            {actions[toggle]}</Button>}
          {(current || device.state === 'pairing') && <Button variant="ghost" aria-label={actions.revoke + ' · ' + name}
            onClick={() => setChange({ device, action: 'revoke' })}>{actions.revoke}</Button>}
        </div>
      </article>
    })}
    <h2>{t('待执行', 'Pending')} · {number(pending.length)}</h2>
    {pending.map(item => <div key={item.runId} className="cm-between">
      <span>{eventName(item.eventId)} · {item.deviceId ? deviceName(item.deviceId) : t('等待设备', 'Waiting for device')}</span>
      <span className="cm-meta">{t('截止 ', 'Due ')}{dateLabel(item.deadline)}</span>
    </div>)}
    <h2>{t('最近回执', 'Recent receipts')}</h2>
    {!receipts.length && <p className="cm-meta">{t('暂无查票回执。', 'No ticket checks yet.')}</p>}
    {receipts.map(item => <div className="cm-between" key={item.runId + ':' + item.attempt}>
      <span>{deviceName(item.deviceId)} · {'remaining' in item.result
        ? t('余票 ', 'Remaining ') + number(item.result.remaining) : t('查询失败', 'Check failed')}
        {item.late && t(' · 迟到，仅供核对', ' · Late, audit only')}</span>
      <span className="cm-meta">{dateLabel(item.receivedAt)}</span>
    </div>)}
    {pair && <Pair view={view} data={data} close={() => setPair(false)} />}
    {change && <SaveForm view={view} title={actions[change.action] + ' · ' + change.device.name}
      path={'/admin/devices/' + change.device.deviceId} value={() => ({ action: change.action, version: change.device.version })}
      label={t('确认', 'Confirm ') + actions[change.action]} success={t('设备授权已更新', 'Device access updated')}
      done={() => { setChange(undefined); retry() }} danger={change.action === 'revoke'}>
      <p>{change.action === 'revoke' ? t('再次使用这台电脑需要重新配对。', 'This computer will need a new pairing code.')
        : eventName(change.device.eventId) + ' · ' + change.device.account}</p>
    </SaveForm>}
  </div>
}
