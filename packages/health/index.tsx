import { useEffect, useRef, useState } from 'react'
import { Checkbox, CheckboxGroup, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import {
  healthPlatform, healthStatus, readHealthToday, requestHealthAccess, type HealthSummary,
} from '../../apps/mobile/health'
import { clientProduct } from '../../products/client'
import { Button } from '../ui/controls'
import { t, useLocale } from '../ui/i18n'
import { Check, HandHeart } from '../ui/icons'
import './health.css'

type HealthProps = { onShare: (text: string) => void }
type Access = 'checking' | 'unavailable' | 'prompt' | 'denied' | 'granted' | 'error'
type Reading = { data: HealthSummary; at: Date }

function unavailable() {
  if (healthPlatform === 'android') return t(
    '此设备无法使用 Health Connect。请检查系统支持情况，并安装或更新 Health Connect。',
    'Health Connect is unavailable on this device. Check device support and install or update Health Connect.',
  )
  if (healthPlatform === 'ios') return t('此设备无法使用 Apple 健康。', 'Apple Health is unavailable on this device.')
  return t('此设备不支持读取健康数据。请在支持 Health Connect 或 Apple 健康的手机上打开 ' + clientProduct.name + '。',
    'This device cannot read health data. Open ' + clientProduct.name + ' on a phone with Health Connect or Apple Health.')
}

export function HealthPanel({ onShare }: HealthProps) {
  useLocale()
  const [access, setAccess] = useState<Access>('checking')
  const [reading, setReading] = useState<Reading>()
  const generation = useRef(0)
  const source = healthPlatform === 'ios' ? t('Apple 健康', 'Apple Health') : 'Health Connect'

  async function checkAccess() {
    setAccess('checking')
    try {
      const { available, granted } = await healthStatus()
      setAccess(!available ? 'unavailable' : granted ? 'granted' : 'prompt')
    } catch {
      setAccess('error')
    }
  }

  useEffect(() => {
    void checkAccess()
    function clearWhenHidden() {
      if (document.hidden) {
        generation.current++
        setReading(undefined)
      }
    }
    document.addEventListener('visibilitychange', clearWhenHidden)
    return () => {
      generation.current++
      document.removeEventListener('visibilitychange', clearWhenHidden)
    }
  }, [])

  async function request() {
    try {
      const { granted } = await requestHealthAccess()
      setAccess(granted ? 'granted' : 'denied')
    } catch {
      setAccess('error')
    }
  }

  async function read() {
    if (document.hidden) return
    const id = ++generation.current
    setReading(undefined)
    try {
      const data = await readHealthToday()
      if (id === generation.current && !document.hidden) setReading({ data, at: new Date() })
    } catch (error) {
      if (id !== generation.current) return
      setAccess((error as { code?: string })?.code === 'PERMISSION_DENIED' ? 'denied' : 'error')
    }
  }

  const granted = access === 'granted'
  const action = granted ? t('读取今日摘要', 'Read today’s summary') : t('选择授权项目', 'Choose permissions')
  return <section className="health-panel">
    <h3><HandHeart aria-hidden="true" />{t('今日健康摘要', 'Today’s health')}</h3>
    {access === 'checking' && <p role="status">{t('正在检查设备支持情况…', 'Checking device support…')}</p>}
    {access === 'unavailable' && <p>{unavailable()}</p>}
    {access === 'error' && <>
      <p role="alert">{t('暂时无法访问健康数据，请检查系统权限。', 'Cannot access health data right now. Check your system permissions.')}</p>
      <Button onClick={checkAccess}>{t('重新检查', 'Check again')}</Button>
    </>}
    {(granted || access === 'prompt' || access === 'denied') && <>
      <p>{t(
        '点按读取时，' + clientProduct.name + ' 从 ' + source + ' 获取你授权的今日步数、距离和睡眠时长，从本机零点算起。摘要仅在本机显示，勾选并确认后才会加入私聊草稿。',
        'When you tap Read, ' + clientProduct.name + ' gets the steps, distance and sleep you allow from ' + source + ' since local midnight. Your summary stays on this device until you select and confirm items for a private draft.',
      )}</p>
      {access === 'denied' && healthPlatform === 'ios' && <p role="status">{t(
        '今天暂无可见记录。你可以在「健康」中查看数据与 ' + clientProduct.name + ' 的读取权限。',
        'No visible records today. Check your data and ' + clientProduct.name + '’s permissions in Apple Health.',
      )}</p>}
      {access === 'denied' && healthPlatform !== 'ios' && <p role="status">{t(
        '未获得读取权限。你可以在 ' + source + ' 的权限设置中允许 ' + clientProduct.name + ' 读取所选项目。',
        'Access was denied. You can allow ' + clientProduct.name + ' to read selected items in ' + source + ' settings.',
      )}</p>}
      <Button variant={reading ? 'outline' : 'primary'} onClick={granted ? read : request}
        data-agent-confirm={action} pendingAnnouncement={t('正在访问健康服务', 'Accessing health services')}>
        {reading ? t('重新读取', 'Refresh summary') : action}
      </Button>
      {reading && <PrivatePreview {...reading} onShare={onShare} />}
    </>}
  </section>
}

function PrivatePreview({ data, at, onShare }: Reading & HealthProps) {
  const locale = useLocale()
  const [selected, setSelected] = useState<string[]>([])
  const number = (value: number) => value.toLocaleString(locale)
  const fields = [
    { key: 'steps', name: t('步数', 'Steps'), format: number },
    { key: 'distanceMeters', name: t('距离', 'Distance'), format: (v: number) => number(v) + t(' 米', ' m') },
    { key: 'sleepMinutes', name: t('睡眠', 'Sleep'), format: (v: number) => number(v) + t(' 分钟', ' min') },
  ] as const
  const items = fields.flatMap(({ key, name, format }) => {
    const value = data[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return []
    return [{ key, name, display: format(value) }]
  })
  if (!items.length) return <p role="status">{t(
    '今天暂无可读记录。请检查健康应用中的数据和读取权限。',
    'No records available today. Check your health app for data and read permissions.',
  )}</p>

  const timestamp = at.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const lines = items.filter(item => selected.includes(item.key)).map(item => item.name + ' ' + item.display)
  const preview = [t('我的健康摘要', 'My health summary') + ' · ' + timestamp, ...lines].join('\n')
  const label = t('选择要加入私聊草稿的项目', 'Choose items for your private chat draft')
  return <>
    <div>
      <p>{label}</p>
      <CheckboxGroup aria-label={label} value={selected} onValueChange={setSelected}>
        {items.map(({ key, name, display }) => <label className="health-row" key={key}>
          <Checkbox value={key} aria-label={name}>
            <CheckboxIndicator><Check aria-hidden="true" size={16} /></CheckboxIndicator>
          </Checkbox>
          {name}
          <strong data-agent-hidden="">{display}</strong>
        </label>)}
      </CheckboxGroup>
      {items.length < fields.length && <p className="vb-muted">{t(
        '其余项目未授权、暂无数据或设备不支持。',
        'Other items lack permission, have no data or are unsupported.',
      )}</p>}
    </div>
    {lines.length > 0 && <>
      <div className="health-preview" data-agent-hidden="" aria-live="polite">
        <h4>{t('私聊草稿预览', 'Private draft preview')}</h4>
        <p>{preview}</p>
      </div>
      <p>{t('确认后加入个人助手的私聊草稿，由你决定何时发送。',
        'Confirm to add this to your private assistant draft. You decide when to send it.')}</p>
      <div className="health-actions">
        <Button onClick={() => setSelected([])}>{t('取消', 'Cancel')}</Button>
        <Button variant="primary" data-agent-confirm={t('将所选健康数据加入私聊草稿', 'Add selected health data to the private draft')}
          onClick={() => {
            if (document.hidden) return
            setSelected([])
            onShare(preview)
          }}>{t('确认加入草稿', 'Add to draft')}</Button>
      </div>
    </>}
  </>
}
