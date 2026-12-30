import { useState } from 'react'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { levels, type MemberLevel, type MembershipAdmin, type MembershipPolicy, type Plan } from '../../packages/contracts/membership'
import { Button, Input } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { Check } from '../../packages/ui/icons'

type Models = MembershipAdmin['models']
type Draft = {
  level: MemberLevel
  unit: 'tokens' | 'usd'
  tokens: string
  usd: string
  price: string
  allowedModels: string[]
}

export function levelName(level: MemberLevel) {
  if (level === 'free') return t('免费', 'Free')
  return level === 'vip' ? 'VIP' : 'Pro'
}

export function policyScope(enabled: boolean) {
  return enabled ? t('套餐将覆盖所有普通会员，包括既有账号。', 'Plans apply to all members, including existing accounts.')
    : t('套餐仅适用于新注册和管理员已设定等级的会员。', 'Plans apply only to new members and members assigned a tier by an admin.')
}

function money(micros: number) {
  return (micros / 1_000_000).toLocaleString(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
}

export function planSummary(plan: Plan) {
  const daily = plan.dailyTokens === null ? money(plan.dailyBudgetMicros!) : plan.dailyTokens.toLocaleString(getLocale()) + ' Token'
  const parts = [levelName(plan.level), t('每天 ', 'Daily ') + daily]
  if (plan.level !== 'free') parts.push(plan.priceMicros === null ? t('价格未填', 'No price')
    : money(plan.priceMicros) + t(' / 30 天', ' / 30 days'))
  return [...parts, plan.allowedModels.join(t('、', ', '))].join(' · ')
}

function decimal(micros: number | null) {
  if (micros === null) return ''
  const digits = String(micros).padStart(7, '0')
  return (digits.slice(0, -6) + '.' + digits.slice(-6)).replace(/\.?0+$/, '')
}

function parseAmount(value: string, unit: Draft['unit']) {
  if (unit === 'tokens') return /^\d+$/.test(value) ? Number(value) : NaN
  if (!/^(?:\d+|\d*\.\d{1,6})$/.test(value)) return NaN
  const [whole, fraction = ''] = value.split('.')
  return Number(whole + fraction.padEnd(6, '0'))
}

function draft(plan: Plan): Draft {
  return {
    level: plan.level, unit: plan.dailyBudgetMicros === null ? 'tokens' : 'usd',
    tokens: plan.dailyTokens?.toString() ?? '', usd: decimal(plan.dailyBudgetMicros),
    price: decimal(plan.priceMicros), allowedModels: plan.allowedModels,
  }
}

function toPlan(item: Draft, models: Models): Plan {
  const amount = parseAmount(item[item.unit], item.unit)
  const selected = new Set(item.allowedModels)
  return {
    level: item.level,
    allowedModels: models.filter(model => selected.has(model.id) && (item.unit === 'tokens' || model.priced)).map(model => model.id),
    dailyTokens: item.unit === 'tokens' ? amount : null,
    dailyBudgetMicros: item.unit === 'usd' ? amount : null,
    priceMicros: item.level === 'free' ? 0 : item.price === '' ? null : parseAmount(item.price, 'usd'),
  }
}

function Amount({ level, value, setValue, unit, price }: {
  level: MemberLevel; value: string; setValue: (value: string) => void; unit: Draft['unit']; price?: boolean
}) {
  const invalid = !(price && value === '') && !Number.isSafeInteger(parseAmount(value, unit))
  const label = price ? t('30 天价格 (USD)', '30-day price (USD)') : t('每日额度', 'Daily limit')
  return <Field className="ma-field" invalid={invalid || undefined}>
    <FieldLabel>{label}</FieldLabel>
    <Input aria-label={levelName(level) + ' ' + label} inputMode={unit === 'tokens' ? 'numeric' : 'decimal'}
      value={value} onValueChange={setValue}
      placeholder={price ? t('可选', 'Optional') : unit === 'tokens' ? 'Token' : 'USD'} required={!price} />
    {invalid && <FieldError match>{unit === 'tokens' ? t('请输入非负整数。', 'Enter a non-negative whole number.')
      : t('请输入非负金额，最多六位小数。', 'Enter a non-negative amount with up to six decimal places.')}</FieldError>}
  </Field>
}

export function MembershipAdminPlans({ report, apply }: { report: MembershipAdmin; apply: (policy: MembershipPolicy) => void }) {
  const { policy, models } = report
  const [enabled, setEnabled] = useState(policy.enabled)
  const [items, setItems] = useState(() => policy.plans.map(draft).sort((a, b) => levels.indexOf(a.level) - levels.indexOf(b.level)))
  const [query, setQuery] = useState('')
  if (!levels.every(level => items.some(item => item.level === level))) {
    return <p role="alert" className="vb-error">{t('套餐数据不完整，请刷新会员信息。', 'Plan data is incomplete. Refresh memberships.')}</p>
  }
  const gateway = report.mode === 'new-api'
  const eligible = gateway ? models.filter(model => model.priced) : models
  const plans = items.map(item => toPlan(item, eligible))
  const missing = plans.filter(plan => !plan.allowedModels.length).map(plan => levelName(plan.level))
  const invalid = missing.length > 0 || plans.some(plan => !Number.isSafeInteger(plan.dailyTokens ?? plan.dailyBudgetMicros) ||
    (plan.priceMicros !== null && !Number.isSafeInteger(plan.priceMicros)))
  const needle = models.length > 6 ? query.trim().toLowerCase() : ''
  const visible = models.filter(model => (model.label + ' ' + model.id).toLowerCase().includes(needle))
  const hasUnpriced = models.some(model => !model.priced)
  function edit(level: MemberLevel, values: Partial<Draft>) {
    setItems(current => current.map(item => item.level === level ? { ...item, ...values } : item))
  }
  return <div className="ma-plans">
    <div className="ma-cards">
      {items.map(item => <section key={item.level} className="ma-card" data-level={item.level}>
        <div className="ma-card-top">
          <h2>{levelName(item.level)}</h2>
          <RadioGroup<Draft['unit']> className="vb-segments" value={item.unit}
            aria-label={levelName(item.level) + t(' 额度单位', ' limit unit')}
            onValueChange={unit => { if (unit) edit(item.level, { unit }) }}>
            <Radio value="tokens">Token</Radio><Radio value="usd">USD</Radio>
          </RadioGroup>
        </div>
        <div className="ma-amounts">
          <Amount level={item.level} unit={item.unit} value={item[item.unit]}
            setValue={value => edit(item.level, { [item.unit]: value })} />
          {item.level !== 'free' && <Amount level={item.level} unit="usd" price value={item.price}
            setValue={price => edit(item.level, { price })} />}
        </div>
      </section>)}
    </div>
    <p className="vb-muted">{t('每日额度设为 0 将暂停新调用。', 'Set the daily limit to 0 to pause new calls.')}
      {hasUnpriced && (gateway ? t(' 请在模型账户同步 New API 价格后再勾选未计价模型。', ' Sync New API prices to include unpriced models.')
        : t(' 金额模式只使用已计价模型。', ' USD limits only include priced models.'))}</p>
    <div className="ma-models">
      {models.length > 6 && <Input type="search" value={query} onValueChange={setQuery}
        aria-label={t('筛选模型', 'Filter models')} placeholder={t('搜索模型名称或 ID', 'Search by model or ID')} />}
      <div className="ma-scroller">
        <table aria-label={t('各档可用模型', 'Models by plan')}>
          <thead><tr>
            <th scope="col">{t('可用模型', 'Models')}</th>
            {levels.map(level => <th scope="col" key={level}>{levelName(level)}</th>)}
          </tr></thead>
          <tbody>
            {visible.map(model => <tr key={model.id}>
              <th scope="row">{model.label}
                {model.id !== model.label && <p>{model.id}</p>}
                {!model.priced && <p>{t('未计价', 'Unpriced')}</p>}
              </th>
              {items.map(item => {
                const disabled = (gateway || item.unit === 'usd') && !model.priced
                const name = model.id === model.label ? model.id : model.label + ' · ' + model.id
                return <td key={item.level}>
                  <label>
                    <Checkbox aria-label={levelName(item.level) + ' · ' + name} disabled={disabled}
                      checked={!disabled && item.allowedModels.includes(model.id)}
                      onCheckedChange={checked => edit(item.level, { allowedModels: checked
                        ? [...item.allowedModels, model.id] : item.allowedModels.filter(id => id !== model.id) })}>
                      <CheckboxIndicator><Check size={16} /></CheckboxIndicator>
                    </Checkbox>
                  </label>
                </td>
              })}
            </tr>)}
          </tbody>
        </table>
        {!visible.length && <p className="ma-empty" role="status">{!models.length
          ? t('请先在模型账户中配置模型，再刷新会员信息。', 'Configure models in Model accounts, then refresh memberships.')
          : t('没有匹配的模型', 'No matching models.')}</p>}
      </div>
      {!!models.length && !!missing.length && <p role="alert" className="vb-error">
        {t('请至少勾选一个可用模型', 'Choose at least one available model')} · {missing.join(t('、', ', '))}
      </p>}
    </div>
    <div className="ma-apply">
      <div>
        <label className="ma-option">
          <Checkbox checked={enabled} onCheckedChange={checked => setEnabled(checked === true)}>
            <CheckboxIndicator><Check size={16} /></CheckboxIndicator>
          </Checkbox>
          {t('同步覆盖所有既有普通会员', 'Include all existing members')}
        </label>
        <p className="vb-muted">{policyScope(enabled)}</p>
      </div>
      <Button variant="primary" disabled={invalid} onClick={() => apply({ version: policy.version, enabled, plans })}>
        {t('应用全部套餐', 'Apply all plans')}
      </Button>
    </div>
  </div>
}
