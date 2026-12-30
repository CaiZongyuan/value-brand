import { useEffect, useRef, useState } from 'react'
import { Meter, MeterValue } from '@ui-sdk/react/meter'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { jsonPost, type ViewProps } from '../../packages/contracts'
import { levels, membershipPath, type MemberLevel, type Membership, type Plan } from '../../packages/contracts/membership'
import { Button, Modal } from '../../packages/ui/controls'
import { Check, Clock3, Sparkles } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { errorMessage } from './ui'
import './membership.css'

function label(level: MemberLevel) {
  if (level === 'free') return t('免费版', 'Free')
  return level === 'vip' ? 'VIP' : 'VIP Pro'
}

function usd(micros: number) {
  return (micros / 1000000).toLocaleString(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
}

function dailyLimit(plan: Plan, free: Plan) {
  if (plan.dailyBudgetMicros !== null) return usd(plan.dailyBudgetMicros)
  if (plan.dailyTokens === 0) return t('已暂停', 'Paused')
  if (plan.level === 'free') return t('每日基础额度', 'Standard daily allowance')
  if (!plan.dailyTokens || !free.dailyTokens) return t('每日刷新', 'Resets daily')
  const factor = (plan.dailyTokens / free.dailyTokens).toLocaleString(getLocale(), { maximumFractionDigits: 2 })
  return t('免费版的 ' + factor + ' 倍', factor + '× Free')
}

function price(plan: Plan) {
  if (plan.level === 'free') return t('免费', 'Free')
  if (plan.priceMicros === null) return t('联系管理员', 'By request')
  return usd(plan.priceMicros) + t(' / 30 天', ' / 30 days')
}

function date(at: number) {
  return new Date(at).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' })
}

function Current({ value }: { value: Membership }) {
  const { level, usage, plans, expiresAt, managed } = value
  const plan = plans.find(row => row.level === level)!
  const limit = plan.dailyBudgetMicros ?? plan.dailyTokens ?? 0
  const used = plan.dailyBudgetMicros === null ? usage.usedTokens : usage.usedMicros
  const held = plan.dailyBudgetMicros === null ? usage.reservedTokens : usage.reservedMicros
  const left = limit ? Math.max(0, Math.ceil((limit - used - held) * 100 / limit)) : 0
  return <div className="vip-current">
    {managed && <Meter className="vip-ring" value={left} aria-label={t('今日剩余', 'Left today')} getValueLabel={() => left + '%'}>
      <MeterValue>{() => left + '%'}</MeterValue>
    </Meter>}
    <div>
      <strong>{label(level)}{managed && t(' · 今日剩余', ' · Left today')}</strong>
      <small>{managed ? t('每天 00:00 重置（北京时间）', 'Resets at midnight (UTC+8)') : t('额度由管理员单独设置', 'Individually managed allowance')}</small>
      {held > 0 && managed && <small>{t('已扣除进行中的预留额度', 'Includes holds for pending requests')}</small>}
    </div>
    {expiresAt && <time dateTime={new Date(expiresAt).toISOString()}>{date(expiresAt) + t(' 到期', ' expiry')}</time>}
  </div>
}

type Props = { view: ViewProps }
export default function MembershipPage({ view }: Props) {
  const { api, user, agentRevision } = view
  const [value, setValue] = useState<Membership>()
  const [choice, select] = useState<MemberLevel>()
  const [error, setError] = useState('')
  const [retry, reload] = useState(0)
  const [confirm, setConfirm] = useState<'request' | 'cancel'>()
  const [busy, setBusy] = useState(false)
  const write = useRef<AbortController>(null)
  const operation = useRef<{ key: string; id: string }>(null)
  useEffect(() => () => write.current?.abort(), [api])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const result = await api<Membership>(membershipPath, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
        if (signal.aborted || result.user.id !== user.id || write.current) return
        setValue(previous => previous && previous.version > result.version ? previous : result)
        setError('')
      } catch (reason) {
        if (!signal.aborted) setError(errorMessage(reason))
      }
    }
    void load()
    return () => controller.abort()
  }, [api, user.id, agentRevision, retry])
  useEffect(() => {
    if (!value) return
    const until = Math.min(value.usage.resetsAt, value.expiresAt ?? Infinity)
    const timer = window.setTimeout(() => reload(count => count + 1), Math.max(1000, until - Date.now() + 100))
    return () => clearTimeout(timer)
  }, [value])

  const warning = error && <div className="vb-error" role="alert">{error} <Button variant="ghost" onClick={() => {
    setConfirm(undefined)
    reload(value => value + 1)
  }}>{t('刷新', 'Refresh')}</Button></div>
  if (!value || value.user.id !== user.id) return <div className="vip-page">{warning || t('正在加载…', 'Loading…')}</div>
  const { level, pending, plans, models } = value
  const selected = pending?.level ?? choice ?? (level === 'free' ? 'vip' : 'pro')
  const plan = plans.find(item => item.level === selected)!
  const available = models.filter(item => plan.allowedModels.includes(item.id))
  const current = plans.find(item => item.level === level)!
  const free = plans.find(item => item.level === 'free')!
  const extra = levels.indexOf(selected) > levels.indexOf(level) ? available.filter(item => !current.allowedModels.includes(item.id)) : []
  const canApply = selected !== 'free' && levels.indexOf(selected) >= levels.indexOf(level) &&
    plan.dailyTokens !== 0 && plan.dailyBudgetMicros !== 0
  const action = selected === level ? t('申请续期 ', 'Renew ') : t('申请升级至 ', 'Request ')
  const submit = pending ? t('撤销申请', 'Withdraw request') : action + label(selected)
  async function send() {
    if (!value || !confirm || write.current) return
    const data = confirm === 'request' ? { level: selected, version: value.version, policyVersion: value.policyVersion }
      : { requestId: pending?.id, version: value.version }
    const key = JSON.stringify(data)
    if (operation.current?.key !== key) operation.current = { key, id: crypto.randomUUID() }
    const controller = new AbortController()
    write.current = controller
    setBusy(true)
    setError('')
    try {
      const next = await api<Membership>(membershipPath + '/' + confirm, {
        ...jsonPost({ ...data, operationId: operation.current.id }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      })
      if (controller.signal.aborted || next.user.id !== user.id) return
      setValue(next)
      operation.current = null
      setConfirm(undefined)
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorMessage(reason))
    } finally {
      write.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return <div className="vip-page">
    <Current value={value} />
    <h1>{pending ? t('等待管理员确认', 'Awaiting approval') : t('选择你的方案', 'Pick your plan')}</h1>
    <RadioGroup<MemberLevel> aria-label={t('会员等级', 'Membership tier')} className="vb-segments vip-levels" value={selected}
      onValueChange={value => { if (value && !pending) select(value) }}>
      {levels.map(id => <Radio key={id} value={id} disabled={!!pending && selected !== id}>{label(id)}</Radio>)}
    </RadioGroup>
    <article className="vip-pass" data-tier={selected}>
      <span>{label(selected)}</span>
      <h2>{price(plan)}</h2>
      <p>{plan.level !== 'free' && t('每日额度 · ', 'Daily allowance · ')}{dailyLimit(plan, free)}</p>
      <p>{t('可用模型', 'Included models')} · {available.length}</p>
    </article>
    {pending && <p className="vip-await" role="status"><Clock3 size={16} />{date(pending.requestedAt)} · {t('申请已提交', 'Request sent')}</p>}
    <section className="vip-models">
      <h2>{extra.length ? t('升级后新增的模型', 'Models you unlock') : t('可用模型', 'Included models')}</h2>
      {available.length === 0 && <p>{t('当前没有可用模型', 'No models currently available')}</p>}
      <ul>{(extra.length ? extra : available).map(model => <li key={model.id}><Check size={16} />{model.label}</li>)}</ul>
      {extra.length > 0 && extra.length < available.length && <details>
        <summary>{t('查看全部模型', 'View all models')}</summary>
        <ul>{available.map(model => <li key={model.id}><Check size={16} />{model.label}</li>)}</ul>
      </details>}
    </section>
    {!confirm && warning}
    {(pending || canApply) && <footer><Button variant={pending ? 'outline' : 'primary'} disabled={busy || (!pending && !available.length)}
      onClick={() => setConfirm(pending ? 'cancel' : 'request')}>{!pending && <Sparkles size={18} />}{submit}</Button></footer>}
    {confirm && <Modal title={submit} onClose={() => { if (!busy) setConfirm(undefined) }}>
      <div className="vip-confirm">
        <p>{confirm === 'cancel' ? t('撤销后可以重新选择方案。', 'You can choose another plan after withdrawing.')
          : label(selected) + ' · ' + price(plan) + t('。由管理员确认并开通，提交申请不会自动扣费。', '. An administrator will confirm activation. No automatic charge.')}</p>
        {warning}
        <Button variant="primary" onClick={send} disabled={busy || !!error} data-agent-confirm={submit}>
          {confirm === 'cancel' ? t('确认撤销', 'Confirm withdrawal') : t('提交申请', 'Submit request')}
        </Button>
      </div>
    </Modal>}
  </div>
}
