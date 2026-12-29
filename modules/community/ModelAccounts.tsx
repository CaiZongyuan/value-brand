import { useRef, useState } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter'
import type { AccountPolicy, AccountReport, ModelAccount } from '../../packages/contracts/agent.ts'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import { Button, Input } from '../../packages/ui/controls'
import { getLocale, t } from '../../packages/ui/i18n'
import { RefreshCw } from '../../packages/ui/icons'
import { CheckOption, Loading, Modal, uid, usePage } from './controls.tsx'
import { errorMessage, number } from './labels.tsx'
import { NewApiSettings } from './NewApiSettings.tsx'
import './community.css'

const path = '/api/admin/model-accounts'

function kindLabel(account: ModelAccount) {
  if (account.kind === 'community') return t('社群公共', 'Community')
  if (account.kind === 'operations') return t('运营', 'Operations')
  return account.role === 'admin' ? t('个人 · 管理员', 'Personal · Admin') : t('个人', 'Personal')
}

function tokenLimit(limit: number | null) {
  return limit === null ? t('不限', 'Unlimited') : number(limit)
}

function balance(quota: number | null) {
  return t('网关余额', 'Gateway balance') + ' · ' + (quota === null ? t('待核对', 'Unverified') : number(quota) + ' Quota')
}

function modelList(ids: string[]) {
  return ids.join(t('、', ', ')) || t('未授权模型', 'No models allowed')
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
  const [delta, setDelta] = useState('')
  const [policy, setPolicy] = useState<AccountPolicy>()
  const [failure, setFailure] = useState<Error>()
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const gateway = report.mode === 'new-api'
  const current = report.accounts.find(item => item.id === account.id)
  const allowedModels = report.models.filter(model => selected.includes(model.id)).map(model => model.id)
  const monthlyTokens = limit === '' ? null : Number(limit)
  const quotaDelta = gateway ? Number(delta) : 0
  const invalidLimit = limit !== '' && (!/^\d+$/.test(limit) || !Number.isSafeInteger(monthlyTokens))
  const invalidDelta = gateway && delta !== '' && (!/^[+-]?\d+$/.test(delta) || !Number.isSafeInteger(quotaDelta))
  const missingModels = enabled && !allowedModels.length
  const changed = enabled !== account.enabled || account.monthlyTokens !== monthlyTokens || quotaDelta !== 0 ||
    allowedModels.length !== account.allowedModels.length || allowedModels.some(id => !account.allowedModels.includes(id))
  const invalid = !changed || invalidLimit || invalidDelta || missingModels
  const status = failure && 'status' in failure ? Number(failure.status) : 0
  const stale = current?.version !== account.version || status === 409 || (policy && (
    policy.allowedModels.some(id => !allowedModels.includes(id)) || (policy.quotaDelta && !gateway)))
  const description = account.name + ' · ' + kindLabel(account) + ' · ' + account.id
  const monthlyLabel = t('每月 Token 限额', 'Monthly token limit')
  const deltaLabel = t('调整网关额度（Quota）', 'Quota adjustment')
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
    const confirmDetails = [confirm, description, access(policy.enabled), modelList(policy.allowedModels), monthlyLabel, tokenLimit(policy.monthlyTokens)]
    if (amount) confirmDetails.push(deltaLabel, number(amount))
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
        <div><dt>{modelLabel}</dt><dd>{modelList(account.allowedModels)} → {modelList(policy.allowedModels)}</dd></div>
        <div><dt>{monthlyLabel}</dt><dd>{tokenLimit(account.monthlyTokens)} → {tokenLimit(policy.monthlyTokens)}</dd></div>
        {amount !== undefined && <div><dt>{balance(current?.remainingQuota ?? null)}</dt>
          <dd className="cm-warning">{deltaLabel} · {amount > 0 ? '+' : ''}{number(amount)}</dd></div>}
      </dl>
    </Modal>
  }

  return <Modal title={t('配置模型账户', 'Model account settings')} description={description} close={close}
    onSubmit={event => {
      event.preventDefault()
      if (!invalid) setPolicy({ operationId: uid(), enabled, allowedModels, monthlyTokens, version: account.version,
        ...(quotaDelta ? { quotaDelta } : {}) })
    }} actions={<>
      <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
      <Button type="submit" variant="primary" disabled={invalid}>{t('核对变更', 'Review changes')}</Button>
    </>}>
    <CheckOption text={t('启用模型访问', 'Enable model access')} checked={enabled} set={setEnabled} />
    <fieldset className="cm-options">
      <legend>{modelLabel}</legend>
      {report.models.length > 6 && <Input type="search" aria-label={t('筛选模型', 'Filter models')}
        placeholder={t('搜索模型名称或 ID…', 'Search by name or ID…')} value={query} onValueChange={setQuery} />}
      <div className="cm-allowed-models">
      {!matching.length && <p role="status">{t('没有匹配的模型', 'No matching models')}</p>}
      {matching.map(model => <CheckOption key={model.id} text={model.label === model.id ? model.label : model.label + ' · ' + model.id}
        checked={selected.includes(model.id)} set={checked => setSelected(checked ? [...selected, model.id] : selected.filter(id => id !== model.id))} />)}
      </div>
      {missingModels && <p className="cm-warning">{t('启用访问时请至少选择一个模型。', 'Select at least one model to enable access.')}</p>}
    </fieldset>
    <Field className="cm-field" invalid={invalidLimit || undefined}>
      <FieldLabel>{monthlyLabel}</FieldLabel>
      <Input inputMode="numeric" value={limit} onValueChange={setLimit} />
      <FieldDescription className="cm-meta">{t('留空表示不限。设为 0 将阻止新的模型调用。', 'Leave blank for unlimited. Set to 0 to block new calls.')}</FieldDescription>
      {invalidLimit && <FieldError match>{t('请输入非负整数。', 'Enter a non-negative whole number.')}</FieldError>}
    </Field>
    {gateway && <Field className="cm-field" invalid={invalidDelta || undefined}>
      <FieldLabel>{deltaLabel}</FieldLabel>
      <Input value={delta} onValueChange={setDelta} />
      <FieldDescription className="cm-meta">{balance(current?.remainingQuota ?? null)} · {t('正数增加，负数扣减，留空保持当前额度。',
        'Positive adds credit, negative deducts it. Leave blank to keep the current quota.')}</FieldDescription>
      {invalidDelta && <FieldError match>{t('请输入正负整数。', 'Enter a whole number.')}</FieldError>}
    </Field>}
  </Modal>
}

function Accounts({ view }: { view: ViewProps }) {
  const { data, error, retry } = usePage<AccountReport>(view, path)
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<ModelAccount>()
  if (!data) return error ? <Loading error={error} retry={retry} /> : <p role="status">{t('正在读取模型账户…', 'Loading model accounts…')}</p>
  const query = search.trim().toLocaleLowerCase(getLocale())
  const rows = data.accounts.filter(account => [account.id, account.name, kindLabel(account)].some(value => value.toLocaleLowerCase(getLocale()).includes(query)))
  const mode = { 'new-api': 'New API', mock: t('模拟', 'Mock'), direct: t('直连', 'Direct') }[data.mode]
  const title = t('模型账户', 'Model accounts')
  const filter = t('搜索账户名称、编号或类型', 'Search by account, ID or type')
  return <>
    <div className="cm-between">
      {view.community ? <h2>{title}</h2> : <h1>{title}</h1>}
      <Button onClick={retry}><RefreshCw size={16} aria-hidden="true" />{t('刷新账户', 'Refresh accounts')}</Button>
    </div>
    {data.mode === 'new-api' && <NewApiSettings view={view} />}
    <p className="cm-meta">{mode} · {data.period} · {t('本月已用 Token / 每月限额', 'Monthly tokens used / limit')}</p>
    {data.mode === 'new-api' && <p className="cm-meta">{t('Quota 是 New API 按模型计价的加权额度，余额以网关为准。',
      'Quota is weighted by model pricing. Balances come from New API.')}</p>}
    {error && <Loading error={error} retry={retry} />}
    <Input className="cm-account-search" type="search" aria-label={filter} placeholder={filter} value={search} onValueChange={setSearch} />
    {!rows.length && <p className="cm-meta" role="status">{query ? t('没有匹配的账户。', 'No matching accounts.') : t('暂无模型账户。', 'No model accounts yet.')}</p>}
    {rows.map(account => {
      const label = account.name + ' · ' + account.id
      const limit = account.monthlyTokens
      const exhausted = limit !== null && account.usedTokens >= limit
      return <article className="cm-line cm-account" key={account.id}>
        <div>
          <div className="cm-row"><h3>{account.name}</h3><span className={account.enabled ? 'cm-accent' : 'cm-warning'}>{access(account.enabled)}</span></div>
          <p className="cm-meta">{kindLabel(account)} · {account.id}</p>
          {account.allowedModels.length > 3 ? (
            <details><summary>{number(account.allowedModels.length)} {t('个授权模型', 'allowed models')}</summary>
              <p>{modelList(account.allowedModels)}</p>
            </details>
          ) : <p>{modelList(account.allowedModels)}</p>}
        </div>
        <div>
          <p className={exhausted ? 'cm-warning' : undefined}>{number(account.usedTokens)} / {tokenLimit(limit)} Token</p>
          {limit !== null && limit > 0 && <Meter value={account.usedTokens} max={limit} className="cm-budget" aria-label={t('月用量占比 · ', 'Monthly usage · ') + label}>
            <MeterTrack className="cm-bar"><MeterIndicator /></MeterTrack>
          </Meter>}
          {exhausted && <p className="cm-warning">{t('已达月限额', 'Monthly limit reached')}</p>}
          {data.mode === 'new-api' && <p className="cm-meta">{balance(account.remainingQuota)}</p>}
        </div>
        <Button aria-label={t('配置账户 · ', 'Configure account · ') + label} onClick={() => setEditing(account)}>{t('配置', 'Configure')}</Button>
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
