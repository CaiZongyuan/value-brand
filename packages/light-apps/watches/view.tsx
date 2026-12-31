"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { NumberInput, NumberInputControl, NumberInputGroup } from '@ui-sdk/react/number-input'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { jsonPost, type Api } from '../../contracts/index.ts'
import { useDirectoryBack } from '../../directory/Confirm.tsx'
import { focusOnMount, useRequestId } from '../../directory/shared.tsx'
import { instant, localAt } from '../../personal/time.ts'
import { Button, IconButton, Input } from '../../ui/controls.tsx'
import { getLocale, t, useLocale } from '../../ui/i18n.ts'
import { ArrowLeft, Bell, Check as CheckIcon, Monitor, Plus, RefreshCw, Smartphone } from '../../ui/icons.tsx'
import {
  configuration, devicePath, lifetime, minute, path,
  type Check, type Command, type Configuration, type Watch, type WatchDevice,
} from './contract.ts'
import './view.css'

type Props = { api: Api; server: string; revision: number; onClose: () => void }

function time(at: number, zone: string) {
  return new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' })
}

function explain(error: unknown) {
  const status = error instanceof Error && 'status' in error ? error.status : 0
  switch (status) {
    case 400: return t('请检查查价条件和截止时间。', 'Check the price conditions and deadline.')
    case 403: return t('请核对设备授权、公开来源和私人主对话提醒权限。', 'Check device access, the public source and private chat permissions.')
    case 409: return t('任务已变更，请刷新后核对。', 'This watch changed. Refresh to check its status.')
    case 413: return t('查价额度已满。可取消闲置任务，或等历史记录到期后再试。', 'The watch quota is full. Cancel an unused watch or wait for older records to expire.')
    case 429: return t('操作频繁，请稍等一分钟再试。', 'Too many requests. Try again in a minute.')
    default: return t('操作未完成，请检查连接后重试。', 'Couldn’t complete the request. Check your connection and retry.')
  }
}

function result(check: Check, currency: string) {
  if ('price' in check) return currency + ' ' + check.price
  switch (check.error) {
    case 'quote': return t('未找到符合字段、币种的明确报价', 'No unambiguous quote for this field and currency')
    case 'http': return t('来源返回 HTTP ', 'Source returned HTTP ') + check.status
    case 'network': return t('无法连接报价来源。请检查网络和跨域权限，或改用授权电脑。', 'Could not reach the source. Check the network and CORS settings, or use an authorized desktop.')
    case 'timeout': return t('查价超时', 'Check timed out')
    case 'blocked': return t('来源不允许公开访问', 'Public access blocked')
    case 'size': return t('报价响应过大', 'Quote response too large')
  }
}

function status(watch: Watch) {
  if (watch.reason === 'device') return t('待选择设备', 'Choose a device')
  if (watch.progress === 'waiting') return t('等待设备', 'Waiting for device')
  if (watch.progress === 'checking') return t('检查中', 'Checking')
  switch (watch.state) {
    case 'paused': return t('已暂停', 'Paused')
    case 'cancelled': return t('已取消', 'Cancelled')
    case 'expired': return t('已到期', 'Expired')
    case 'matched': return t('已提醒', 'Notified')
    case 'active': return watch.hit ? t('到价待提醒', 'Alert pending') : t('监测中', 'Watching')
  }
}

function selection({ id, grant }: WatchDevice) {
  return { deviceId: id, grant }
}

function DeviceChoice({ api, value, select, busy }: {
  api: Api; value?: WatchDevice; select: (device?: WatchDevice) => void; busy: boolean
}) {
  const [devices, setDevices] = useState<WatchDevice[]>()
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  const label = t('执行设备', 'Execution device')
  const platform = { desktop: t('桌面端', 'Desktop'), web: t('浏览器', 'Browser'), ios: 'iOS', android: 'Android' }
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setDevices(undefined)
    select(undefined)
    api<{ devices: WatchDevice[] }>(devicePath, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    }).then(result => {
      if (!controller.signal.aborted) setDevices(result.devices)
    }).catch(error => {
      if (!controller.signal.aborted) setError(error?.status === 404
        ? t('请升级实例以使用设备查价。', 'Update the server to use device price checks.') : explain(error))
    })
    return () => controller.abort()
  }, [api, revision, select])

  return <section className="watch-devices">
    <div className="watch-row">
      <h2>{label}</h2>
      <IconButton aria-label={t('刷新设备', 'Refresh devices')} disabled={busy} onClick={() => reload(value => value + 1)}><RefreshCw /></IconButton>
    </div>
    {error && <p className="vb-error" role="alert">{error}</p>}
    {!devices && !error && <p role="status">{t('正在加载…', 'Loading…')}</p>}
    {devices?.length === 0 && <p role="status">{t('暂无可用设备。请在目标设备开启「允许本机执行」。', 'No devices available. Enable “Run on this device” on the target device.')}</p>}
    {!!devices?.length && <RadioGroup aria-label={label} value={value?.id ?? null} disabled={busy}
      onValueChange={id => select(devices.find(item => item.id === id))}>
      {devices.map(device => <Radio key={device.id} value={device.id}>
        {device.platform === 'desktop' || device.platform === 'web' ? <Monitor aria-hidden="true" /> : <Smartphone aria-hidden="true" />}
        <span>{device.name}{device.local && t('（本机）', ' (this device)')}{' '}
          <small>{platform[device.platform]} · {device.id.slice(0, 6)} · {device.online ? t('在线', 'Online') : t('离线', 'Offline')}</small>
        </span>
        <RadioIndicator><CheckIcon aria-hidden="true" /></RadioIndicator>
      </Radio>)}
    </RadioGroup>}
    {!error && <p className="watch-note">{t('要使用另一台电脑，请在那台电脑的「我的 → 本机与隐私」开启「接收我的其他设备委派」，保持应用在前台，再刷新设备。',
      'On another computer, enable “Accept tasks from my other devices” in device settings, keep the app in the foreground and refresh devices.')}</p>}
  </section>
}

function Conditions({ value }: { value: Configuration }) {
  return <dl className="watch-terms">
    <dt>{t('报价来源', 'Source')}</dt><dd dir="ltr">{value.url}</dd>
    <dt>{t('价格字段', 'Price field')}</dt><dd>{value.field || t('单条 Offer 报价', 'Single Offer')}</dd>
    <dt>{t('到价条件', 'Alert at')}</dt><dd>≤ {value.currency} {value.target}</dd>
    <dt>{t('检查间隔', 'Interval')}</dt><dd>{value.intervalMinutes}{t(' 分钟', ' min')}</dd>
    <dt>{t('截止时间', 'Deadline')}</dt><dd>{time(value.deadline, value.zone)} · {value.zone}</dd>
    <dt>{t('提醒语言', 'Alert language')}</dt><dd>{value.locale === 'en' ? 'English' : '简体中文'}</dd>
  </dl>
}

function Header({ title, back, disabled = false }: { title: string; back: () => void; disabled?: boolean }) {
  return <header>
    <IconButton aria-label={t('返回', 'Back')} disabled={disabled} onClick={back}><ArrowLeft /></IconButton>
    <h1 key={title} tabIndex={-1} ref={focusOnMount}>{title}</h1>
  </header>
}

function WatchForm({ api, server, done }: Pick<Props, 'api' | 'server'> & { done: () => void }) {
  const [zone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [url, setUrl] = useState('')
  const [field, setField] = useState('price')
  const [currency, setCurrency] = useState(getLocale() === 'en' ? 'USD' : 'CNY')
  const [target, setTarget] = useState<number | null>(null)
  const [interval, setIntervalMinutes] = useState<number | null>(60)
  const [deadline, setDeadline] = useState(() => localAt(Date.now() + 7 * 1440 * minute, zone))
  const [review, setReview] = useState<Configuration>()
  const [device, select] = useState<WatchDevice>()
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const { requestId } = useRequestId()
  function back() {
    if (saving) return
    setFailure('')
    if (review) setReview(undefined)
    else done()
  }
  useDirectoryBack(true, back)

  function preview(event: FormEvent) {
    event.preventDefault()
    let end = 0
    try {
      end = instant(deadline, zone)
    } catch {
      setFailure(t('请填写有效的截止时间。', 'Enter a valid deadline.'))
      return
    }
    if (end <= Date.now() || end > Date.now() + lifetime) {
      setFailure(t('截止时间应在未来 30 天内。', 'Choose a deadline within the next 30 days.'))
      return
    }
    const parsed = configuration.safeParse({
      url: url.trim(), field: field.trim(), currency: currency.trim().toUpperCase(), target,
      intervalMinutes: interval, deadline: end, zone, locale: getLocale(),
    })
    if (!parsed.success) {
      const key = parsed.error.issues[0].path[0]
      if (key === 'url') setFailure(t('请填写公开 HTTPS 地址，移除凭据和无关参数。', 'Use a public HTTPS URL. Remove credentials and unrelated parameters.'))
      else if (key === 'field') setFailure(t('请用英文句点分隔字段，例如 room.price。', 'Separate field names with dots, for example room.price.'))
      else setFailure(t('请核对币种、价格和检查间隔。', 'Check the currency, price and interval.'))
      return
    }
    setFailure('')
    setReview(parsed.data)
  }

  async function submit() {
    if (!review || !device || saving) return
    setSaving(true)
    setFailure('')
    try {
      const input = { ...review, device: selection(device), authorize: 'private-main' }
      await api(path, jsonPost({ ...input, requestId: requestId(input) }))
      done()
    } catch (error) {
      setSaving(false)
      setFailure(explain(error))
    }
  }

  const error = failure && <p className="vb-error" role="alert" tabIndex={-1} ref={focusOnMount}>{failure}</p>
  if (review) {
    const notice = t(server + ' 保存查价条件和结果，首次到价时按免打扰设置在私人主对话提醒一次。',
      server + ' saves settings and results. You’ll get one private main chat alert, subject to quiet hours.')
    return <>
      <Header title={t('核对查价授权', 'Review price watch')} back={back} disabled={saving} />
      <section className="watch-sheet">
        <p>{notice}</p>
        <Conditions value={review} />
        <DeviceChoice api={api} value={device} select={select} busy={saving} />
        <p className="watch-note">{t('所选设备定期访问此地址，仅读取公开报价。设备离线时等待，上线后补查一次。',
          'The selected device reads the public quote at this URL. Missed checks are combined into one when it returns.')}</p>
        {error}
        <Button variant="primary" disabled={saving || !device} data-agent-confirm={[
          notice, device?.name, device?.id, review.url, review.field || 'Offer', '≤ ' + review.currency + ' ' + review.target,
          review.intervalMinutes + t(' 分钟', ' min'), time(review.deadline, review.zone), review.zone,
        ].join(' · ')}
          onClick={submit}>{t('授权并开始查价', 'Authorize and start')}</Button>
      </section>
    </>
  }
  return <>
    <Header title={t('新建查价', 'New price watch')} back={back} />
    <form className="watch-sheet" onSubmit={preview}>
      <Field name="url">
        <FieldLabel>{t('公开 JSON 地址', 'Public JSON URL')}</FieldLabel>
        <Input type="url" required autoComplete="off" autoCapitalize="off" spellCheck={false} data-agent-secret=""
          maxLength={1024} placeholder="https://example.com/rooms/42" value={url} onValueChange={setUrl} />
        <FieldDescription>{t('使用免登录的 HTTPS 接口，移除令牌、密钥和签名。', 'Use a public HTTPS endpoint. Remove tokens, keys and signatures.')}</FieldDescription>
      </Field>
      <Field name="field">
        <FieldLabel>{t('价格字段', 'Price field')}</FieldLabel>
        <Input autoCapitalize="off" spellCheck={false} maxLength={96} value={field} onValueChange={setField} />
        <FieldDescription>{t('例如 room.price。留空时仅读取单条含币种的 Offer 报价。', 'For example, room.price. Leave blank for a single Offer with a currency.')}</FieldDescription>
      </Field>
      <div className="watch-pair">
        <Field name="target">
          <FieldLabel>{t('价格不高于', 'Price at or below')}</FieldLabel>
          <NumberInput required locale={getLocale()} step={0.01} value={target} onValueChange={setTarget}>
            <NumberInputGroup><NumberInputControl className="vb-field" inputMode="decimal" /></NumberInputGroup>
          </NumberInput>
        </Field>
        <Field name="currency">
          <FieldLabel>{t('币种代码', 'Currency code')}</FieldLabel>
          <Input required maxLength={3} autoCapitalize="characters" value={currency} onValueChange={setCurrency} />
        </Field>
      </div>
      <Field name="intervalMinutes">
        <FieldLabel>{t('检查间隔（分钟）', 'Interval (minutes)')}</FieldLabel>
        <NumberInput required locale={getLocale()} value={interval} onValueChange={setIntervalMinutes}>
          <NumberInputGroup><NumberInputControl className="vb-field" inputMode="numeric" /></NumberInputGroup>
        </NumberInput>
        <FieldDescription>{t('每 15 至 1440 分钟检查一次。', 'Check every 15 to 1440 minutes.')}</FieldDescription>
      </Field>
      <Field name="deadline">
        <FieldLabel>{t('截止时间', 'Deadline')} · {zone}</FieldLabel>
        <Input type="datetime-local" required value={deadline} onValueChange={setDeadline} />
      </Field>
      {error}
      <Button variant="primary" type="submit">{t('核对条件', 'Review settings')}</Button>
    </form>
  </>
}

function WatchCard({ api, watch, busy, confirming, confirm, change }: {
  api: Api
  watch: Watch
  busy: boolean
  confirming: boolean
  confirm: (open: boolean) => void
  change: (action: Command['action'], device?: WatchDevice) => Promise<void>
}) {
  const { zone, state, reason, history, hit, next, currency, device, progress } = watch
  const [binding, setBinding] = useState(false)
  const [chosen, select] = useState<WatchDevice>()
  const active = state === 'active'
  const host = new URL(watch.url).hostname
  const name = host + ' · ' + currency + ' ' + watch.target + ' · ' + watch.id.slice(0, 6)
  const toggle = active ? t('暂停', 'Pause') : t('恢复', 'Resume')
  const check = t('立即检查', 'Check now')
  const cancel = t('取消查价', 'Cancel watch')
  const revoke = t('撤销设备授权', 'Revoke device access')
  const bind = t('授权并恢复', 'Authorize and resume')
  const detail = t('查看条件和记录', 'Settings and history')
  return <article className="watch-sheet">
    <div className="watch-row">
      <h2>{host}</h2><span>{status(watch)}</span>
    </div>
    <div>
      <p>{t('目标 ≤ ', 'Target ≤ ')}{currency} {watch.target}</p>
      {device && <p>{t('执行设备', 'Execution device')} · {device.name}</p>}
      {history[0] && <p>{t('上次检查', 'Last checked')} · {time(history[0].at, zone)} · {result(history[0], currency)}</p>}
      {watch.notifiedAt && <p>{t('提醒时间', 'Notified at')} · {time(watch.notifiedAt, zone)}</p>}
      {(progress === 'waiting' || reason === 'device') && <p className="watch-note">
        {t('截止时间', 'Deadline')} · {time(watch.deadline, zone)} · {zone}
      </p>}
      {active && !progress && next !== null && next < watch.deadline && <p className="watch-note">
        {hit ? t('预计提醒 ', 'Alert due ') : t('下次检查 ', 'Next check ')}{time(next, zone)} · {zone}
      </p>}
      {reason === 'permission' && <p className="vb-error">{t('请检查私人主对话和主动提醒权限后恢复。', 'Check your private chat and proactive reminders before resuming.')}</p>}
      {reason === 'delivery' && <p className="vb-error">{t('提醒发送失败。报价已保存，恢复时仅重试提醒。', 'Alert failed. The quote is saved. Resuming retries only the alert.')}</p>}
      {reason === 'limit' && <p className="watch-note">{t('查价频率已达上限，等待下一次检查。', 'Rate limit reached. Waiting for the next check.')}</p>}
      {reason === 'device' && <p className="watch-note">{hit
        ? t('到价记录已保存，重新授权后仅投递提醒。', 'Quote saved. Reauthorizing retries only the alert.')
        : t('计划已保留，选择设备后可恢复查价。', 'Your schedule is saved. Choose a device to resume.')}</p>}
      {!device && !reason && (active || state === 'paused') && <p className="watch-note">{t('请升级实例以使用设备查价。', 'Update the server to use device price checks.')}</p>}
    </div>
    <Collapsible>
      <CollapsibleTrigger data-ui-button="ghost" aria-label={detail + ' ' + name}>
        {detail} · {watch.checks}{t(' 次', ' checks')}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {!(reason === 'device' && binding) && <Conditions value={watch} />}
        {!!history.length && <ul aria-label={t('最近检查', 'Recent checks')}>
          {history.map(item => <li key={item.at}>{time(item.at, zone)} · {item.device && item.device + ' · '}{result(item, currency)}</li>)}
        </ul>}
      </CollapsiblePanel>
    </Collapsible>
    {reason === 'device' && binding && <>
      <Conditions value={watch} />
      <DeviceChoice api={api} value={chosen} select={select} busy={busy} />
      <Button variant="primary" disabled={busy || !chosen} aria-label={bind + ' ' + name}
        data-agent-confirm={[bind, chosen?.name, chosen?.id, watch.url, watch.field, watch.target, watch.currency,
          watch.intervalMinutes, time(watch.deadline, zone), zone].join(' · ')}
        onClick={() => change('bind', chosen)}>{bind}</Button>
    </>}
    {(active || state === 'paused') && <div className="watch-row">
      {reason === 'device' && !binding && <Button variant="primary" disabled={busy} onClick={() => setBinding(true)}>
        {t('选择执行设备', 'Select execution device')}
      </Button>}
      {active && device && !hit && !progress && <Button disabled={busy} aria-label={check + ' ' + name} data-agent-confirm={check + ' ' + watch.url}
        onClick={() => change('check')}>{check}</Button>}
      {(active || device) && <Button disabled={busy} aria-label={toggle + ' ' + name} data-agent-confirm={toggle + ' ' + watch.url}
        onClick={() => change(active ? 'pause' : 'resume')}>{toggle}</Button>}
      {device && <Button variant="ghost" disabled={busy} aria-label={revoke + ' ' + name}
        data-agent-confirm={[revoke, device.name, watch.url].join(' · ')} onClick={() => change('revoke')}>{revoke}</Button>}
      <AlertDialog open={confirming} onOpenChange={(open, details) => {
        confirm(open)
        if (!open && details.returnValue === 'confirm') void change('cancel')
      }}>
        <AlertDialogTrigger data-ui-button="ghost" disabled={busy} aria-label={cancel + ' ' + name}>{cancel}</AlertDialogTrigger>
        <AlertDialogBackdrop className="vb-overlay" />
        <AlertDialogContent className="vb-modal watch-confirm">
          <div className="vb-modal-body">
            <AlertDialogTitle>{t('取消这项查价？', 'Cancel this watch?')}</AlertDialogTitle>
            <AlertDialogDescription>{watch.url} · {t('将停止检查和提醒，保留近期记录。', 'Checks and alerts will stop. Recent results will remain available.')}</AlertDialogDescription>
            <div className="watch-row">
              <AlertDialogClose data-ui-button="outline">{t('保留任务', 'Keep watch')}</AlertDialogClose>
              <AlertDialogClose data-ui-button="danger" value="confirm" data-agent-confirm={cancel + ' ' + watch.url}>
                {t('确认取消', 'Confirm cancellation')}
              </AlertDialogClose>
            </div>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>}
  </article>
}

function Screen({ api, server, revision, onClose }: Props) {
  useLocale()
  const [watches, setWatches] = useState<Watch[]>()
  const [creating, setCreating] = useState(false)
  const [cancel, setCancel] = useState<string>()
  const [reload, setReload] = useState(0)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const { requestId, resetRequest } = useRequestId()
  const reading = useRef(0)
  useDirectoryBack(!creating, () => cancel ? setCancel(undefined) : onClose())

  useEffect(() => {
    if (creating) return
    const current = ++reading.current
    api<Watch[]>(path).then(data => {
      if (current !== reading.current) return
      setWatches(data)
      setFailure('')
    }).catch(error => {
      if (current !== reading.current) return
      if ([401, 403].includes(error?.status)) setWatches(undefined)
      setFailure(explain(error))
    })
    return () => { reading.current++ }
  }, [api, revision, reload, creating])

  function refresh() {
    setFailure('')
    setReload(value => value + 1)
  }

  async function change(watch: Watch, action: Command['action'], device?: WatchDevice) {
    if (busy) return
    setBusy(true)
    setFailure('')
    const version = watch.version
    try {
      const input = { action, version, device: device && selection(device) }
      const saved = await api<Watch>(path + '/' + watch.id, jsonPost({ ...input, requestId: requestId([watch.id, input]) }))
      resetRequest()
      reading.current++
      setWatches(previous => previous?.map(item => item.id === saved.id ? saved : item))
      refresh()
    } catch (error) {
      setFailure(explain(error))
    } finally {
      setBusy(false)
    }
  }

  if (creating) return <WatchForm api={api} server={server} done={() => setCreating(false)} />
  return <>
    <Header title={t('查价任务', 'Price watches')} back={onClose} />
    <div className="watch-row">
      <Button variant="primary" disabled={busy} onClick={() => {
        setFailure('')
        setCreating(true)
      }}>
        <Plus size={17} aria-hidden="true" />{t('新建查价', 'New price watch')}
      </Button>
      <IconButton aria-label={t('刷新任务', 'Refresh watches')} onClick={refresh}><RefreshCw /></IconButton>
    </div>
    <p className="watch-note">{t('由你指定的设备查价，首次到价时在私人主对话提醒一次。', 'Your chosen device checks prices. Get one private main chat alert when the target is reached.')}</p>
    {failure && <p className="vb-error" role="alert" tabIndex={-1} ref={focusOnMount}>{failure}</p>}
    {!failure && !watches && <p role="status">{t('正在加载…', 'Loading…')}</p>}
    {watches?.length === 0 && <div className="watch-empty">
      <Bell size={28} aria-hidden="true" />
      <p>{t('暂无查价任务', 'No price watches yet')}</p>
    </div>}
    {watches?.map(watch => <WatchCard key={watch.id} api={api} watch={watch} busy={busy} confirming={cancel === watch.id}
      confirm={open => setCancel(open ? watch.id : undefined)} change={(action, device) => change(watch, action, device)} />)}
  </>
}

export function Watches(props: Props) {
  const [client, setClient] = useState({ api: props.api, version: 0 })
  if (client.api !== props.api) {
    setClient({ api: props.api, version: client.version + 1 })
  }
  return <div className="watch-page" key={props.server}>
    <div className="watch-content"><Screen key={client.version} {...props} /></div>
  </div>
}
