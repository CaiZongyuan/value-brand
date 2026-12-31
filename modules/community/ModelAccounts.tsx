import { useRef, useState } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { UsageRing, usagePercent } from '../../packages/agent-ui/UsageRing'
import type { AccountPolicy, AccountReport, ModelAccount, ModelCost } from '../../packages/contracts/agent.ts'
import type { DirectChannel, DirectSettings, ModelReceipt, PendingModelCall } from '../../packages/contracts/gateway.ts'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { Button, Input } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { ChevronDown, RefreshCw } from '../../packages/ui/icons'
import { CheckOption, Choice, Loading, Modal, TextField, uid, usePage } from './controls.tsx'
import { errorMessage, number } from './labels.tsx'
import { NewApiSettings } from './NewApiSettings.tsx'
import './community.css'

const path = '/api/admin/model-accounts'
const channelsPath = '/api/admin/model-channels'
type Report = AccountReport & { direct?: DirectSettings; pendingCalls?: PendingModelCall[] }

function kindLabel(account: ModelAccount) {
  if (account.kind === 'community') return t('社群公共', 'Community')
  if (account.kind === 'operations') return t('运营', 'Operations')
  return account.role === 'admin' ? t('个人 · 管理员', 'Personal · Admin') : t('个人', 'Personal')
}

function tokenLimit(limit: number | null) {
  return limit === null ? t('不限', 'Unlimited') : number(limit)
}

function money(micros: number | null | undefined) {
  if (micros == null) return t('不限', 'Unlimited')
  return (micros / 1_000_000).toLocaleString(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
}

function priceLabel(cost?: ModelCost) {
  if (!cost) return t('未计价', 'Unpriced')
  const fixed = cost.requestUsd != null ? money(cost.requestUsd * 1_000_000) + t(' / 次', ' / request') : ''
  if (fixed && !cost.input && !cost.output) return fixed
  const tokens = t('每百万输入 / 输出', 'Per million in / out') + ' · ' + money(cost.input * 1_000_000) + ' / ' + money(cost.output * 1_000_000)
  return fixed ? tokens + ' + ' + fixed : tokens
}

function parseMoney(value: string) {
  if (!/^[+-]?\d+(?:\.\d{1,6})?$/.test(value)) return NaN
  const [whole, fraction = ''] = value.replace(/^[+-]/, '').split('.')
  const micros = Number(whole + fraction.padEnd(6, '0'))
  return Number.isSafeInteger(micros) ? (value.startsWith('-') ? -micros : micros) : NaN
}

function balance(quota: number | null, unit?: number | null) {
  const value = quota === null ? t('待核对', 'Unverified') : unit ? money(quota * 1_000_000 / unit) : number(quota) + ' Quota'
  return t('网关余额', 'Gateway balance') + ' · ' + value
}

function modelList(ids: string[], report?: AccountReport) {
  return ids.map(id => id.startsWith('direct:') ? report?.models.find(model => model.id === id)?.label ?? id : id)
    .join(t('、', ', ')) || t('未授权模型', 'No models allowed')
}

function access(enabled: boolean) {
  return enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')
}

function EditAccount({ view, account, report, close }: {
  view: ViewProps; account: ModelAccount; report: AccountReport; close: () => void
}) {
  const [enabled, setEnabled] = useState(account.enabled)
  const [selected, setSelected] = useState(account.allowedModels)
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const matching = report.models.filter(model => (model.id + ' ' + model.label).toLowerCase().includes(needle))
  const [limit, setLimit] = useState(account.monthlyTokens?.toString() ?? '')
  const [budget, setBudget] = useState(account.monthlyBudgetMicros == null ? '' : String(account.monthlyBudgetMicros / 1_000_000))
  const [delta, setDelta] = useState('')
  const [policy, setPolicy] = useState<AccountPolicy>()
  const [failure, setFailure] = useState<Error>()
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const gateway = report.mode === 'new-api'
  const [unit] = useState(report.quotaPerUnit)
  const priced = report.models.some(model => model.cost) || account.monthlyBudgetMicros != null
  const current = report.accounts.find(item => item.id === account.id)
  const allowedModels = report.models.filter(model => selected.includes(model.id)).map(model => model.id)
  const monthlyTokens = limit === '' ? null : Number(limit)
  const monthlyBudgetMicros = budget === '' ? null : parseMoney(budget)
  const invalidBudget = monthlyBudgetMicros !== null && (!Number.isSafeInteger(monthlyBudgetMicros) || monthlyBudgetMicros < 0)
  const unpriced = report.models.filter(model => allowedModels.includes(model.id) && !model.cost)
  const missingPrice = enabled && !!monthlyBudgetMicros && unpriced.length > 0
  const adjustment = unit ? parseMoney(delta) * unit / 1_000_000 : Number(delta)
  const quotaDelta = gateway && delta ? Math.round(adjustment) : 0
  const invalidLimit = limit !== '' && (!/^\d+$/.test(limit) || !Number.isSafeInteger(monthlyTokens))
  const invalidDelta = gateway && delta !== '' && (!Number.isSafeInteger(quotaDelta) ||
    (unit ? !quotaDelta && adjustment !== 0 : !/^[+-]?\d+$/.test(delta)))
  const available = Math.max(0, (monthlyBudgetMicros ?? 0) - (account.usedMicros ?? 0))
  const shortfall = unit && (account.remainingQuota !== null || !account.version) && available > 0
    ? Math.max(0, Math.ceil(available * unit / 1_000_000) - (account.remainingQuota ?? 0)) : 0
  const missingModels = enabled && !allowedModels.length
  const changed = enabled !== account.enabled || account.monthlyTokens !== monthlyTokens || quotaDelta !== 0 ||
    (account.monthlyBudgetMicros ?? null) !== monthlyBudgetMicros || (gateway && !account.version) ||
    allowedModels.length !== account.allowedModels.length || allowedModels.some(id => !account.allowedModels.includes(id))
  const invalid = !changed || invalidLimit || invalidDelta || invalidBudget || missingModels || missingPrice
  const status = failure && 'status' in failure ? Number(failure.status) : 0
  const stale = current?.version !== account.version || status === 409 || unit !== report.quotaPerUnit || (policy && (
    policy.allowedModels.some(id => !allowedModels.includes(id)) || (policy.quotaDelta && !gateway)))
  const description = account.name + ' · ' + kindLabel(account) + ' · ' + account.id
  const monthlyLabel = t('每月 Token 限额', 'Monthly token limit')
  const budgetLabel = t('每月预算（美元）', 'Monthly budget (USD)')
  const deltaLabel = unit ? t('调整网关余额（美元）', 'Adjust balance (USD)') : t('调整网关额度（Quota）', 'Quota adjustment')
  const modelLabel = t('允许使用的模型', 'Allowed models')
  const confirm = t('确认应用配置', 'Confirm changes')

  async function apply(update: AccountPolicy) {
    if (submitting.current || stale) return
    submitting.current = true
    setSaving(true)
    setFailure(undefined)
    try {
      const saved = await view.api<ModelAccount>(path + '/' + encodeURIComponent(account.id), jsonPost(update))
      if (saved.id !== account.id || !Number.isSafeInteger(saved.version) || saved.version <= account.version) throw new Error()
      close()
      view.toast(t('模型账户已更新', 'Model account updated'))
    } catch (error) {
      setFailure(error instanceof Error ? error : new Error())
    } finally {
      view.refresh()
      submitting.current = false
      setSaving(false)
    }
  }

  if (stale && !saving) return <Modal title={t('请重新核对账户', 'Review the latest account')} description={description} close={close}>
    <p role="alert">{t('模型或账户配置已变化，请关闭窗口，核对最新配置后再操作。',
      'The models or account settings changed. Close this dialog and review the latest settings.')}</p>
    {failure && policy && <p className="cm-meta">{t('操作编号', 'Operation ID')} · {policy.operationId}</p>}
    <Button onClick={close}>{t('返回账户列表', 'Back to accounts')}</Button>
  </Modal>

  if (policy) {
    const uncertain = failure && (!status || status >= 500)
    const amount = policy.quotaDelta
    const confirmDetails = [confirm, description, access(policy.enabled), modelList(policy.allowedModels, report), monthlyLabel, tokenLimit(policy.monthlyTokens)]
    if (priced) confirmDetails.push(budgetLabel, money(policy.monthlyBudgetMicros))
    const adjustment = amount && (unit ? money(amount * 1_000_000 / unit) : number(amount))
    if (adjustment) confirmDetails.push(deltaLabel, adjustment)
    return <Modal title={t('核对模型账户', 'Review model account')} description={description} close={close}
      busy={saving} onSubmit={event => event.preventDefault()} actions={<>
        {failure && <p role="alert">{uncertain ? t('提交结果待核对，请先核实操作记录。', 'Check the operation record before retrying.') : errorMessage(failure)}
          <br />{t('操作编号', 'Operation ID')} · {policy.operationId}</p>}
        <Button key="back" autoFocus variant="ghost" disabled={saving} onClick={() => {
          if (uncertain) return close()
          setFailure(undefined)
          setPolicy(undefined)
        }}>{uncertain ? t('返回账户列表', 'Back to accounts') : t('返回修改', 'Back to edit')}</Button>
        <Button key="apply" variant="primary" disabled={saving} data-agent-confirm={confirmDetails.join(' · ')}
          onClick={() => apply(policy)}>{saving ? t('提交中…', 'Submitting…') : uncertain ? t('重试同一操作', 'Retry same operation') : confirm}</Button>
      </>}>
      <dl className="cm-review">
        <div><dt>{t('模型访问', 'Model access')}</dt><dd>{access(account.enabled)} → {access(policy.enabled)}</dd></div>
        <div><dt>{modelLabel}</dt><dd>{modelList(account.allowedModels, report)} → {modelList(policy.allowedModels, report)}</dd></div>
        {priced && <div><dt>{budgetLabel}</dt><dd>{money(account.monthlyBudgetMicros)} → {money(policy.monthlyBudgetMicros)}</dd></div>}
        {(!priced || account.monthlyTokens !== null || policy.monthlyTokens !== null) &&
          <div><dt>{monthlyLabel}</dt><dd>{tokenLimit(account.monthlyTokens)} → {tokenLimit(policy.monthlyTokens)}</dd></div>}
        {amount !== undefined && <div><dt>{balance(current?.remainingQuota ?? null, unit)}</dt>
          <dd className="cm-warning">{deltaLabel} · {amount > 0 ? '+' : ''}{adjustment}</dd></div>}
      </dl>
    </Modal>
  }

  const tokens = <Field className="cm-field" invalid={invalidLimit || undefined}>
    <FieldLabel>{monthlyLabel}</FieldLabel>
    <Input inputMode="numeric" value={limit} onValueChange={setLimit} />
    <FieldDescription className="cm-meta">{t('留空表示不限。设为 0 将阻止新的模型调用。', 'Leave blank for unlimited. Set to 0 to block new calls.')}</FieldDescription>
    {invalidLimit && <FieldError match>{t('请输入非负整数。', 'Enter a non-negative whole number.')}</FieldError>}
  </Field>

  return <Modal title={t('配置模型账户', 'Model account settings')} description={description} close={close}
    onSubmit={event => {
      event.preventDefault()
      if (!invalid) setPolicy({ operationId: uid(), enabled, allowedModels, monthlyTokens, version: account.version,
        ...(priced && { monthlyBudgetMicros }),
        ...(quotaDelta ? { quotaDelta } : {}) })
    }} actions={<>
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button type="submit" variant="primary" disabled={invalid}>{t('核对变更', 'Review changes')}</Button>
    </>}>
    <CheckOption text={t('启用模型访问', 'Enable model access')} checked={enabled} set={setEnabled} />
    {priced && <Field className="cm-field" invalid={invalidBudget || undefined}>
      <FieldLabel>{budgetLabel}</FieldLabel>
      <Input inputMode="decimal" value={budget} onValueChange={setBudget} placeholder={t('不限', 'Unlimited')} />
      <FieldDescription className="cm-meta">{t('按 UTC 自然月结算。留空不限，0 暂停新调用。', 'Resets monthly in UTC. Leave blank for unlimited, or use 0 to stop new calls.')}</FieldDescription>
      {invalidBudget && <FieldError match>{t('请输入非负金额，最多六位小数。', 'Enter a non-negative amount with up to six decimals.')}</FieldError>}
    </Field>}
    <fieldset className="cm-options">
      <legend>{modelLabel}</legend>
      {report.models.length > 6 && <Input type="search" aria-label={t('筛选模型', 'Filter models')}
        placeholder={t('搜索模型名称或 ID…', 'Search by name or ID…')} value={query} onValueChange={setQuery} />}
      {matching.length > 1 && <Button variant="plain" className="cm-link" onClick={() => setSelected([...new Set([...selected, ...matching.map(m => m.id)])])}>
        {t('全选当前列表', 'Select all shown')}</Button>}
      <div className="cm-allowed-models">
      {!matching.length && <p role="status">{t('没有匹配的模型', 'No matching models')}</p>}
      {matching.map(model => <CheckOption key={model.id} text={model.label === model.id || model.id.startsWith('direct:') ? model.label : model.label + ' · ' + model.id}
        size={priced ? priceLabel(model.cost) : undefined}
        checked={selected.includes(model.id)} set={checked => setSelected(checked ? [...selected, model.id] : selected.filter(id => id !== model.id))} />)}
      </div>
      {missingModels && <p className="cm-warning">{t('启用访问时请至少选择一个模型。', 'Select at least one model to enable access.')}</p>}
      {missingPrice && <p className="cm-warning">{t('请先设置价格或移除未计价模型', 'Price or remove these models first')} · {modelList(unpriced.map(m => m.id))}</p>}
    </fieldset>
    {gateway && <Field className="cm-field" invalid={invalidDelta || undefined}>
      <FieldLabel>{deltaLabel}</FieldLabel>
      <Input value={delta} onValueChange={setDelta} inputMode={unit ? 'decimal' : 'text'} />
      <FieldDescription className="cm-meta">{balance(current?.remainingQuota ?? null, unit)} · {t('正数增加，负数扣减，留空保持当前额度。',
        'Positive adds credit, negative deducts it. Leave blank to keep the current quota.')}</FieldDescription>
      {unit && shortfall > 0 && enabled && monthlyTokens !== 0 && <Button onClick={() => setDelta((shortfall / unit).toFixed(6))}>
        {t('一次补足本月预算', 'Top up to this month’s budget')} · +{money(shortfall * 1_000_000 / unit)}</Button>}
      {invalidDelta && <FieldError match>{unit ? t('请核对金额和最小计价单位。', 'Check the amount and minimum unit.') : t('请输入正负整数。', 'Enter a whole number.')}</FieldError>}
    </Field>}
    {priced && account.monthlyTokens === null ? <Collapsible>
      <CollapsibleTrigger className="cm-link">{t('附加限额', 'Additional limit')}<ChevronDown size={16} aria-hidden="true" /></CollapsibleTrigger>
      <CollapsiblePanel>{tokens}</CollapsiblePanel>
    </Collapsible> : tokens}
  </Modal>
}

function useAdminAction(view: ViewProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error>()
  const active = useRef(false)
  async function submit(work: () => Promise<void>) {
    if (active.current) return
    active.current = true
    setBusy(true)
    setError(undefined)
    try {
      await work()
    } catch (reason) {
      setError(reason instanceof Error ? reason : new Error())
      if (reason instanceof Error && 'status' in reason && reason.status === 409) view.refresh()
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  return { busy, submit, failure: error && <p role="alert">{errorMessage(error)}</p> }
}

function Amount({ name, label, value, tokens }: { name: string; label: string; value?: number; tokens?: boolean }) {
  return <Field className="cm-field">
    <FieldLabel>{label}</FieldLabel>
    <Input name={name} inputMode={tokens ? 'numeric' : 'decimal'} defaultValue={value?.toString()}
      pattern={tokens ? '[0-9]+' : '[0-9]+([.][0-9]{1,6})?'} />
    <FieldError match="patternMismatch">{tokens ? t('请输入非负整数', 'Enter a whole number')
      : t('金额最多六位小数', 'Use up to six decimal places')}</FieldError>
  </Field>
}

function editRow(model: DirectChannel['models'][number]) {
  return { ...model, key: uid() }
}

function ChannelEditor({ view, channel, close }: { view: ViewProps; channel: DirectChannel; close: () => void }) {
  const { id, version } = channel
  const [api, setApi] = useState(channel.api)
  const [baseUrl, setUrl] = useState(channel.baseUrl)
  const [secret, setSecret] = useState('')
  const [enabled, setEnabled] = useState(channel.enabled)
  const [rows, setRows] = useState(() => channel.models.map(editRow))
  const [found, setFound] = useState<string[]>()
  const { busy, submit, failure } = useAdminAction(view)
  const keyRequired = !version || channel.baseUrl !== baseUrl || api !== channel.api
  const apiKey = secret.trim() || undefined
  const target = { id, version, api, baseUrl, apiKey }
  function resetKey() {
    setSecret('')
    setFound(undefined)
  }
  function add(model = '') {
    setRows([...rows.filter(row => row.id.trim()), editRow({ id: model })])
  }
  function save(form: FormData) {
    const models = rows.map(row => {
      const field = (name: string) => String(form.get(row.key + name) ?? '')
      const input = field('input')
      const output = field('output')
      const fixed = field('fixed')
      const cost = input || output || fixed ? { ...row.cost, input: Number(input), output: Number(output),
        requestUsd: fixed ? Number(fixed) : undefined } : undefined
      return { id: row.id.trim(), cost }
    })
    return submit(async () => {
      await view.api(channelsPath, jsonPost({ ...target, name: form.get('name'), enabled, models }))
      close()
      view.refresh()
      view.toast(t('直连渠道已更新', 'Direct channel updated'))
    })
  }
  const title = version ? t('编辑直连渠道', 'Edit direct channel') : t('新增直连渠道', 'Add direct channel')
  const saveLabel = t('保存渠道', 'Save channel')
  return <Modal title={title} close={close} busy={busy} onSubmit={event => {
    event.preventDefault()
    void save(new FormData(event.currentTarget))
  }} actions={<>
    {failure}
    <Button variant="ghost" disabled={busy} onClick={close}>{t('取消', 'Cancel')}</Button>
    <Button type="submit" variant="primary" disabled={busy || (keyRequired && !apiKey)}
      data-agent-confirm={saveLabel + ' · ' + api + ' · ' + baseUrl}>{saveLabel}</Button>
  </>}>
    <TextField label={t('渠道名称', 'Channel name')} name="name" max={64} initial={channel.name} />
    <CheckOption text={t('启用渠道', 'Enable channel')} checked={enabled} set={setEnabled} disabled={busy} />
    <Choice label={t('渠道协议', 'Protocol')} name="api" value={api}
      options={[[ 'openai-completions', 'OpenAI Chat Completions' ], [ 'openai-responses', 'OpenAI Responses' ],
        [ 'anthropic-messages', 'Anthropic Messages' ]]}
      change={value => { setApi(value as DirectChannel['api']); resetKey() }} />
    <Field className="cm-field"><FieldLabel>{t('服务地址', 'Service URL')}</FieldLabel>
      <Input inputMode="url" required autoCapitalize="none" spellCheck={false} value={baseUrl} disabled={busy}
        placeholder="https://api.openai.com/v1" onValueChange={value => { setUrl(value); resetKey() }} />
    </Field>
    <Field className="cm-field"><FieldLabel>{t('上游密钥', 'Provider API key')}</FieldLabel>
      <PasswordInput autoComplete="off" required={keyRequired} disabled={busy} value={secret}
        onValueChange={value => { setSecret(value); setFound(undefined) }}>
        <PasswordInputControl className="vb-field" data-agent-secret="" />
      </PasswordInput>
      {!!version && <FieldDescription className="cm-meta">{keyRequired
        ? t('地址或协议已修改，请重新输入密钥。', 'Enter a new key for this URL or protocol.')
        : t('留空沿用原密钥，输入新密钥即可轮换。', 'Leave blank to keep the current key or enter a new one to rotate it.')}</FieldDescription>}
    </Field>
    <Button disabled={busy || !baseUrl || (keyRequired && !apiKey)} data-agent-confirm={t('向此地址查询模型', 'Query models at') + ' · ' + baseUrl}
      onClick={() => submit(async () => {
        const result = await view.api<{ models: string[] }>(channelsPath + '/models', jsonPost(target))
        setFound(result.models)
      })}>{t('读取上游模型', 'Fetch provider models')}</Button>
    {found && (found.length ? <Choice label={t('选择上游模型', 'Choose a provider model')} name="select" value="?"
      options={[[ '?', t('手动填写或从列表添加', 'Enter manually or select below') ], ...found.map((name): [string, string] => [name, name])]} change={name => {
        if (name === '?') return
        if (!rows.some(row => row.id === name)) add(name)
      }} /> : <p role="status">{t('未找到可用模型，请手动填写。', 'No models found. Enter a model manually.')}</p>)}
    <p className="cm-meta">{t('按美元计价。输入和输出按百万 Token 计，可另加按次价格。三项都留空表示未计价。',
      'Prices in USD per million input and output tokens, plus an optional request fee. Leave all three blank for unpriced models.')}</p>
    {rows.map((row, index) => <fieldset key={row.key} className="cm-options cm-stack">
      <legend>{t('模型', 'Model')} {index + 1}</legend>
      <Field className="cm-field"><FieldLabel>{t('上游模型 ID', 'Provider model ID')} {index + 1}</FieldLabel>
        <Input required value={row.id} onValueChange={value => setRows(rows.map(item => item === row ? { ...item, id: value } : item))} />
      </Field>
      <div className="cm-row">
        <Amount name={row.key + 'input'} label={t('输入单价', 'Input price') + ' ' + (index + 1)} value={row.cost?.input} />
        <Amount name={row.key + 'output'} label={t('输出单价', 'Output price') + ' ' + (index + 1)} value={row.cost?.output} />
        <Amount name={row.key + 'fixed'} label={t('按次价格', 'Per request') + ' ' + (index + 1)} value={row.cost?.requestUsd} />
      </div>
      {rows.length > 1 && <Button variant="ghost" onClick={() => setRows(rows.filter(item => item !== row))}>
        {t('移除模型', 'Remove model')} {index + 1}</Button>}
    </fieldset>)}
    <Button onClick={() => add()} disabled={rows.some(row => !row.id.trim())}>{t('手动添加模型', 'Add a model manually')}</Button>
  </Modal>
}

function DirectChannels({ view, settings, models }: { view: ViewProps; settings: DirectSettings; models: AccountReport['models'] }) {
  const [editing, setEditing] = useState<DirectChannel>()
  const [selected, setSelected] = useState<string>()
  const { busy, submit, failure } = useAdminAction(view)
  const model = models.find(item => item.id === (selected ?? settings.defaultModel))
  return <section className="cm-stack">
    <div className="cm-between"><h3>{t('直连渠道', 'Direct channels')}</h3>
      <Button onClick={() => setEditing({ id: uid(), name: '', version: 0, enabled: true, baseUrl: '',
        api: 'openai-completions', models: [{ id: '' }] })}>{t('新增渠道', 'Add channel')}</Button>
    </div>
    {settings.channels.map(channel => <article className="cm-line" key={channel.id}>
      <div className="cm-between"><strong>{channel.name} · {access(channel.enabled)}</strong>
        <Button aria-label={t('编辑渠道 · ', 'Edit channel · ') + channel.name} onClick={() => setEditing(channel)}>{t('编辑', 'Edit')}</Button>
      </div>
      <p className="cm-meta">{channel.api} · <bdi>{channel.baseUrl}</bdi></p>
      {channel.models.map(item => <p key={item.id}>{item.id} · {priceLabel(item.cost)}</p>)}
    </article>)}
    {!!models.length && <div className="cm-row">
      <Choice name="model" label={t('默认模型', 'Default model')} value={model?.id ?? settings.defaultModel ?? ''}
        options={models.map(item => [item.id, item.label])} change={setSelected} />
      {model && model.id !== settings.defaultModel && <Button disabled={busy}
        data-agent-confirm={t('切换默认模型 · ', 'Change default model · ') + model.label} onClick={() => submit(async () => {
          await view.api(channelsPath + '/default', jsonPost({ model: model.id, version: settings.version }))
          setSelected(undefined)
          view.refresh()
          view.toast(t('默认模型已更新', 'Default model updated'))
        })}>{t('设为默认', 'Set as default')}</Button>}
    </div>}
    {failure}
    {editing && <ChannelEditor view={view} channel={editing} close={() => setEditing(undefined)} />}
  </section>
}

function ReviewCalls({ view, calls }: { view: ViewProps; calls: PendingModelCall[] }) {
  const [selected, setSelected] = useState<string>()
  const [charged, setCharged] = useState<boolean>()
  const { busy, submit, failure } = useAdminAction(view)
  const call = calls.find(item => item.attemptId === selected)
  const close = () => { setSelected(undefined); setCharged(undefined) }
  const label = charged ? t('确认计费并结算', 'Confirm charge and settle') : t('确认未计费并释放预留', 'Confirm no charge and release hold')
  function resolve(item: PendingModelCall, data: FormData) {
    if (charged === undefined) return
    const request = { attemptId: item.attemptId, receiptId: String(data.get('receiptId')).trim() }
    const amount = String(data.get('price') ?? '')
    const receipt: ModelReceipt = charged ? { ...request, outcome: 'charged', input: Number(data.get('input')),
      output: Number(data.get('output')), cacheRead: Number(data.get('read')), cacheWrite: Number(data.get('write')),
      costMicros: amount ? parseMoney(amount) : undefined } : { ...request, outcome: 'not-charged' }
    return submit(async () => {
      await view.api('/api/admin/model-receipts', jsonPost(receipt))
      close()
      view.refresh()
      view.toast(charged && !item.hasResult ? t('已结算，模型结果缺失。', 'Settled. The model result is missing.')
        : t('费用核对完成', 'Billing review complete'))
    })
  }
  return <section>
    <h3>{t('费用待核对', 'Pending charges')}</h3>
    {calls.map(item => <article key={item.attemptId} className="cm-line">
      <div className="cm-between">
        <strong>{[item.channel, item.upstream, item.subject].filter(Boolean).join(' · ')}</strong>
        <Button aria-label={t('核对费用 · ', 'Review charge · ') + item.attemptId} onClick={() => setSelected(item.attemptId)}>
          {t('核对费用', 'Review charge')}</Button>
      </div>
      <p className="cm-meta">{new Date(item.startedAt).toLocaleString(getLocale())} · {t('预留', 'Reserved')} {number(item.reserved)} Token · {money(item.reservedMicros)}</p>
      <p className="cm-meta">{t('请求编号', 'Request ID')} · {item.attemptId}</p>
    </article>)}
    {call && <Modal title={t('核对上游回执', 'Review provider receipt')} description={[call.channel, call.upstream, call.subject].filter(Boolean).join(' · ')}
      busy={busy} close={close} onSubmit={event => {
        event.preventDefault()
        void resolve(call, new FormData(event.currentTarget))
      }} actions={<>
        {failure}
        <Button variant="ghost" disabled={busy} onClick={close}>{t('取消', 'Cancel')}</Button>
        {charged !== undefined && <Button variant="primary" type="submit" disabled={busy}
          data-agent-confirm={label + ' · ' + call.attemptId}>{label}</Button>}
      </>}>
      <p>{t('请求编号', 'Request ID')} · {call.attemptId}</p>
      <p className="cm-meta">{new Date(call.startedAt).toLocaleString(getLocale())} · {priceLabel(call.cost)}</p>
      <p>{call.hasResult ? t('已收到模型结果，请核实投递记录。', 'The model returned a result. Check its delivery record.')
        : t('模型结果缺失。确认已计费后将停止重试。', 'The result is missing. A confirmed charge stops retries.')}</p>
      <TextField label={t('上游回执或核对记录编号', 'Provider receipt or review reference')} name="receiptId" max={128} />
      <Choice name="outcome" label={t('计费结果', 'Billing outcome')} options={[
        ['charged', t('已计费', 'Charged')], ['not-charged', t('明确未计费', 'Confirmed no charge')],
      ]} change={value => setCharged(value === 'charged')} />
      {charged && <>
        <Amount name="input" label={t('输入 Token（不含缓存）', 'Input tokens excluding cache')} tokens />
        <Amount name="output" label={t('输出 Token', 'Output tokens')} tokens />
        <Amount name="read" label={t('缓存读取 Token', 'Cache read tokens')} tokens />
        <Amount name="write" label={t('缓存写入 Token', 'Cache write tokens')} tokens />
        <Amount name="price" label={t('实际费用（美元）', 'Actual cost (USD)')} />
        <p className="cm-meta">{t('费用留空时按调用时的价格结算。', 'Leave the cost blank to use the price at request time.')}</p>
      </>}
    </Modal>}
  </section>
}

function Accounts({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<Report>(view, path)
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<ModelAccount>()
  if (!data) return error ? <Loading error={error} retry={retry} /> : <p role="status">{t('正在读取模型账户…', 'Loading model accounts…')}</p>
  const query = search.trim().toLocaleLowerCase(getLocale())
  const rows = data.accounts.filter(account => [account.id, account.name, kindLabel(account)].some(value => value.toLocaleLowerCase(getLocale()).includes(query)))
  const mode = { 'new-api': 'New API', mock: t('模拟', 'Mock'), direct: t('直连', 'Direct') }[data.mode]
  const priced = data.models.some(model => model.cost) || data.accounts.some(account => account.monthlyBudgetMicros != null)
  const title = t('模型账户', 'Model accounts')
  const filter = t('搜索账户名称、编号或类型', 'Search by account, ID or type')
  return <>
    <div className="cm-between">
      {view.community ? <h2>{title}</h2> : <h1>{title}</h1>}
      <Button onClick={retry}><RefreshCw size={16} aria-hidden="true" />{t('刷新账户', 'Refresh accounts')}</Button>
    </div>
    {data.mode === 'new-api' && <NewApiSettings view={view} />}
    {data.direct && <DirectChannels view={view} settings={data.direct} models={data.models} />}
    {!!data.pendingCalls?.length && <ReviewCalls view={view} calls={data.pendingCalls} />}
    <h3>{t('分配模型与预算', 'Assign models and budgets')}</h3>
    <p className="cm-meta">{mode} · {data.period} · {priced ? t('本月费用 / 预算（美元）', 'Monthly spend / budget (USD)')
      : t('本月已用 Token / 每月限额', 'Monthly tokens used / limit')}</p>
    {data.mode === 'new-api' && <p className="cm-meta">{data.quotaPerUnit
      ? t('预算按模型价格和用量核算。网关余额单独扣减，补额为一次性操作。',
        'Budgets use model rates and usage. The gateway bills its own balance. Top-ups are one-time.')
      : t('未取得网关换算单位，当前显示原始额度。', 'Conversion unavailable. Showing gateway units.')}</p>}
    {data.mode !== 'mock' && !priced && <p className="cm-warning">{data.mode === 'direct'
      ? t('在模型目录中配置单价后可使用金额预算。', 'Set model rates in the catalog to use monetary budgets.')
      : t('同步模型价格后可设置预算。按次定价需要 NEW_API_PRICING_TOKEN。', 'Sync rates to set budgets. Per-request pricing requires NEW_API_PRICING_TOKEN.')}</p>}
    {error && <Loading error={error} retry={retry} />}
    <Input className="cm-account-search" type="search" aria-label={filter} placeholder={filter} value={search} onValueChange={setSearch} />
    {!rows.length && <p className="cm-meta" role="status">{query ? t('没有匹配的账户。', 'No matching accounts.') : t('暂无模型账户。', 'No model accounts yet.')}</p>}
    {rows.map(account => {
      const label = account.name + ' · ' + account.id
      const useMoney = account.monthlyBudgetMicros != null || (priced && account.monthlyTokens === null)
      const { monthlyTokens, monthlyBudgetMicros, usedTokens, usedMicros = 0 } = account
      const percent = usagePercent(monthlyTokens, monthlyBudgetMicros, usedTokens, usedMicros)
      const zero = monthlyBudgetMicros === 0 || monthlyTokens === 0
      const exhausted = zero || percent === 100
      const tokenBound = monthlyTokens != null && monthlyBudgetMicros != null &&
        usedTokens * monthlyBudgetMicros > usedMicros * monthlyTokens
      const unconfigured = data.mode === 'new-api' && account.version === 0 && account.remainingQuota === null
      return <article className="cm-line cm-account" key={account.id}>
        <div>
          <div className="cm-row"><h3>{account.name}</h3><span className={account.enabled && !unconfigured ? 'cm-accent' : 'cm-warning'}>
            {unconfigured ? t('待开通', 'Not provisioned') : access(account.enabled)}</span></div>
          <p className="cm-meta">{kindLabel(account)} · {account.id}</p>
          {account.allowedModels.length > 3 ? (
            <details><summary>{number(account.allowedModels.length)} {t('个授权模型', 'allowed models')}</summary>
              <p>{modelList(account.allowedModels, data)}</p>
            </details>
          ) : <p>{modelList(account.allowedModels, data)}</p>}
        </div>
        <div className="cm-budget" data-exhausted={exhausted || undefined}>
          {percent !== null && !zero && <UsageRing percent={percent} label={t('月用量占比 · ', 'Monthly usage · ') + label} />}
          <div>
            {exhausted ? <p className="cm-warning">{t('已达月限额', 'Monthly limit reached')}</p>
              : <p>{percent === null ? t('本月不限额', 'No monthly limit')
                : tokenBound ? t('附加限额已用', 'Additional limit used') : t('本月已用', 'Used this month')}</p>}
            {useMoney && <p className="cm-meta">{money(usedMicros)}{monthlyBudgetMicros != null && ' / ' + money(monthlyBudgetMicros)}</p>}
            {useMoney && !!account.reservedMicros && <p className="cm-meta">{t('预留', 'Reserved')} · {money(account.reservedMicros)}</p>}
            {useMoney && !!account.unpricedCalls && <p className="cm-meta">{number(account.unpricedCalls)} {t('次调用缺少价格', 'unpriced calls')}</p>}
            {data.mode === 'new-api' && <p className="cm-meta">{balance(account.remainingQuota, data.quotaPerUnit)}</p>}
            {(!useMoney || monthlyTokens != null) && <details className="cm-meta">
              <summary>{t('用量明细', 'Usage details')}</summary>
              {number(usedTokens)} / {tokenLimit(monthlyTokens)} Token
            </details>}
          </div>
        </div>
        <Button aria-label={t('配置账户 · ', 'Configure account · ') + label} onClick={() => setEditing(account)}>
          {unconfigured ? t('开通', 'Set up') : t('配置', 'Configure')}</Button>
      </article>
    })}
    {editing && <EditAccount view={view} account={editing} report={data} close={() => setEditing(undefined)} />}
  </>
}

export function ModelAccounts({ view }: { view: ViewProps }) {
  if (view.user.role !== 'admin') return null
  const accounts = <Accounts key={view.user.id} view={view} />
  return view.community ? accounts : <div className="cm-page cm-scope"><div className="cm-wrap">{accounts}</div></div>
}
