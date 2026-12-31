"use client"

import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { NumberInput, NumberInputControl, NumberInputGroup } from '@ui-sdk/react/number-input'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { jsonPost, type Api } from '../../contracts/index.ts'
import { useDirectoryBack } from '../../directory/Confirm.tsx'
import { focusOnMount, useRequestId } from '../../directory/shared.tsx'
import { instant, localAt } from '../../personal/time.ts'
import { Button, IconButton, Input } from '../../ui/controls.tsx'
import { getLocale, t, useLocale } from '../../ui/i18n.ts'
import { ArrowLeft, Bell, Plus, RefreshCw } from '../../ui/icons.tsx'
import { configuration, lifetime, minute, path, type Check, type Command, type Configuration, type Watch } from './contract.ts'
import './view.css'

type Props = { api: Api; server: string; revision: number; onClose: () => void }

function time(at: number, zone: string) {
  return new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' })
}

function explain(error: unknown) {
  const status = error instanceof Error && 'status' in error ? error.status : 0
  switch (status) {
    case 400: return t('请检查查价条件和截止时间。', 'Check the price conditions and deadline.')
    case 403: return t('请核对公开来源、私人主对话和主动提醒权限。', 'Check the public source, private chat and proactive reminder permissions.')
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
    case 'network': return t('无法连接报价来源', 'Could not reach the source')
    case 'timeout': return t('查价超时', 'Check timed out')
    case 'blocked': return t('来源不允许公开访问', 'Public access blocked')
    case 'size': return t('报价响应过大', 'Quote response too large')
  }
}

function status(watch: Watch) {
  switch (watch.state) {
    case 'paused': return t('已暂停', 'Paused')
    case 'cancelled': return t('已取消', 'Cancelled')
    case 'expired': return t('已到期', 'Expired')
    case 'matched': return t('已提醒', 'Notified')
    case 'active': return watch.hit ? t('到价待提醒', 'Alert pending') : t('监测中', 'Watching')
  }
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
    if (!review || saving) return
    setSaving(true)
    setFailure('')
    try {
      await api(path, jsonPost({ ...review, requestId: requestId(review), authorize: 'private-main' }))
      done()
    } catch (error) {
      setSaving(false)
      setFailure(explain(error))
    }
  }

  const error = failure && <p className="vb-error" role="alert" tabIndex={-1} ref={focusOnMount}>{failure}</p>
  if (review) {
    const notice = t('授权 ' + server + ' 定期访问此来源，首次到价时在我的私人主对话提醒一次。',
      'Allow ' + server + ' to check this source and alert me once in my private main chat when the target is reached.')
    return <>
      <Header title={t('核对查价授权', 'Review price watch')} back={back} disabled={saving} />
      <section className="watch-sheet">
        <p>{notice}</p>
        <Conditions value={review} />
        <p className="watch-note">{t('实例将收到以上条件和提醒语言，立即开始检查。关机后仍会继续，提醒遵循免打扰设置。',
          'The server receives these settings and your alert language. Checks start immediately and continue while your phone is off. Quiet hours apply.')}</p>
        {error}
        <Button variant="primary" disabled={saving} data-agent-confirm={[
          notice, review.url, review.field || 'Offer', '≤ ' + review.currency + ' ' + review.target,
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

function WatchCard({ watch, busy, confirming, confirm, change }: {
  watch: Watch
  busy: boolean
  confirming: boolean
  confirm: (open: boolean) => void
  change: (action: Command['action']) => Promise<void>
}) {
  const { zone, state, reason, history, hit, next, currency } = watch
  const active = state === 'active'
  const host = new URL(watch.url).hostname
  const name = host + ' · ' + currency + ' ' + watch.target + ' · ' + watch.id.slice(0, 6)
  const toggle = active ? t('暂停', 'Pause') : t('恢复', 'Resume')
  const check = t('立即检查', 'Check now')
  const cancel = t('取消查价', 'Cancel watch')
  const detail = t('查看条件和记录', 'Settings and history')
  return <article className="watch-sheet">
    <div className="watch-row">
      <h2>{host}</h2><span>{status(watch)}</span>
    </div>
    <div>
      <p>{t('目标 ≤ ', 'Target ≤ ')}{currency} {watch.target}</p>
      {history[0] && <p>{result(history[0], currency)} · {time(history[0].at, zone)}</p>}
      {next !== null && next < watch.deadline && <p className="watch-note">
        {hit ? t('预计提醒 ', 'Alert due ') : t('下次检查 ', 'Next check ')}{time(next, zone)} · {zone}
      </p>}
      {reason === 'permission' && <p className="vb-error">{t('请检查私人主对话和主动提醒权限后恢复。', 'Check your private chat and proactive reminders before resuming.')}</p>}
      {reason === 'delivery' && <p className="vb-error">{t('提醒发送失败。报价已保存，恢复时仅重试提醒。', 'Alert failed. The quote is saved. Resuming retries only the alert.')}</p>}
      {reason === 'limit' && <p className="watch-note">{t('查价频率已达上限，等待下一次检查。', 'Rate limit reached. Waiting for the next check.')}</p>}
    </div>
    <Collapsible>
      <CollapsibleTrigger data-ui-button="ghost" aria-label={detail + ' ' + name}>
        {detail} · {watch.checks}{t(' 次', ' checks')}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <Conditions value={watch} />
        {!!history.length && <ul aria-label={t('最近检查', 'Recent checks')}>
          {history.map(item => <li key={item.at}>{time(item.at, zone)} · {result(item, currency)}</li>)}
        </ul>}
      </CollapsiblePanel>
    </Collapsible>
    {(active || state === 'paused') && <div className="watch-row">
      {active && !hit && <Button disabled={busy} aria-label={check + ' ' + name} data-agent-confirm={check + ' ' + watch.url}
        onClick={() => change('check')}>{check}</Button>}
      <Button disabled={busy} aria-label={toggle + ' ' + name} data-agent-confirm={toggle + ' ' + watch.url}
        onClick={() => change(active ? 'pause' : 'resume')}>{toggle}</Button>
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

  async function change(watch: Watch, action: Command['action']) {
    if (busy) return
    setBusy(true)
    setFailure('')
    const version = watch.version
    try {
      const saved = await api<Watch>(path + '/' + watch.id, jsonPost({ action, version, requestId: requestId([watch.id, version, action]) }))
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
    <Header title={t('后台查价', 'Price watches')} back={onClose} />
    <div className="watch-row">
      <Button variant="primary" disabled={busy} onClick={() => {
        setFailure('')
        setCreating(true)
      }}>
        <Plus size={17} aria-hidden="true" />{t('新建查价', 'New price watch')}
      </Button>
      <IconButton aria-label={t('刷新任务', 'Refresh watches')} onClick={refresh}><RefreshCw /></IconButton>
    </div>
    <p className="watch-note">{t('在 ', 'Runs on ')}{server}{t(' 上执行，首次到价时在私人主对话提醒一次。', '. Get one alert in your private main chat when the target is reached.')}</p>
    {failure && <p className="vb-error" role="alert" tabIndex={-1} ref={focusOnMount}>{failure}</p>}
    {!failure && !watches && <p role="status">{t('正在加载…', 'Loading…')}</p>}
    {watches?.length === 0 && <div className="watch-empty">
      <Bell size={28} aria-hidden="true" />
      <p>{t('暂无查价任务', 'No price watches yet')}</p>
    </div>}
    {watches?.map(watch => <WatchCard key={watch.id} watch={watch} busy={busy} confirming={cancel === watch.id}
      confirm={open => setCancel(open ? watch.id : undefined)} change={action => change(watch, action)} />)}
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
