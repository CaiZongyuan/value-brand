import { useEffect, useRef, useState } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import type { ChannelEdit, ChannelProvider, NewApiChannel, NewApiStatus, PriceChange, UpstreamQuery } from '../../packages/contracts/new-api.ts'
import { Button, Input, Textarea } from '../../packages/ui/controls'
import { localizeError } from '../../packages/ui/errors'
import { getLocale, t } from '../../packages/ui/i18n'
import { ArrowUpRight, ChevronDown, Plus, RefreshCw } from '../../packages/ui/icons'
import { CheckOption, Choice, Modal, uid } from './controls.tsx'
import { number } from './labels.tsx'
import './new-api.css'

const path = '/api/admin/new-api'
type Preferences = { autoSync?: boolean; defaultModel?: string }
type Change = { action: 'sync' } | { action: 'settings'; body: Preferences } | { action: 'channels'; body: ChannelEdit }
  | { action: 'price'; body: PriceChange }
type SaveFailure = 'retry' | 'invalid'

function httpsAddress(value: string) {
  if (!/^https:\/\/[^/]/i.test(value) || /[\s?#\\]/.test(value) || !URL.canParse(value)) return false
  const url = new URL(value)
  return !url.username && !url.password
}

function providerName(provider: NewApiChannel['provider']) {
  if (provider === 'openai') return t('OpenAI 兼容', 'OpenAI compatible')
  return provider === 'anthropic' ? 'Anthropic' : t('其他协议', 'Other protocol')
}

function ModelNames({ models, label }: { models: string[]; label: string }) {
  const names = models.join(t('、', ', '))
  if (models.length <= 3) return <p className="cm-meta">{names || t('暂无模型', 'No models')}</p>
  return <Collapsible>
    <CollapsibleTrigger className="cm-link" aria-label={label}>
      {number(models.length)} {t('个模型', 'models')}<ChevronDown size={16} aria-hidden="true" />
    </CollapsibleTrigger>
    <CollapsiblePanel><p className="cm-meta">{names}</p></CollapsiblePanel>
  </Collapsible>
}

function Catalog({ status, busy, save }: { status: NewApiStatus; busy: boolean; save: (change: Preferences) => void }) {
  const [model, setModel] = useState(status.defaultModel ?? '')
  const [autoSync, setAutoSync] = useState(status.autoSync)
  const update: Preferences = {}
  if (model && model !== status.defaultModel && status.models.includes(model)) update.defaultModel = model
  if (autoSync !== status.autoSync) update.autoSync = autoSync
  const seconds = status.intervalSeconds
  const period = seconds % 60 === 0
    ? t('每 ' + number(seconds / 60) + ' 分钟', 'Every ' + number(seconds / 60) + ' min')
    : t('每 ' + number(seconds) + ' 秒', 'Every ' + number(seconds) + ' s')
  const confirm = t('确认设置', 'Apply settings')
  const available = t('可用模型', 'Available models')
  return <fieldset className="cm-options cm-catalog" disabled={busy}>
    <div>
      {status.models.length ? <Choice name="defaultModel" label={t('默认模型', 'Default model')}
        value={model} options={status.models.map(id => [id, id])} change={setModel} />
        : <p>{t('暂无可用模型', 'No available models')}</p>}
      {!!status.models.length && <div className="cm-row cm-catalog-models">
        <span className="cm-meta">{available}</span><ModelNames models={status.models} label={available} />
      </div>}
    </div>
    <label className="cm-row cm-auto-sync">
      <Switch aria-label={t('自动同步', 'Auto-sync')} checked={autoSync} onCheckedChange={setAutoSync}><SwitchThumb /></Switch>
      <span>{t('自动同步', 'Auto-sync')}<small className="cm-meta">{period}</small></span>
    </label>
    {!!Object.keys(update).length && <div className="cm-actions">
      <Button variant="ghost" onClick={() => {
        setModel(status.defaultModel ?? '')
        setAutoSync(status.autoSync)
      }}>{t('撤销修改', 'Discard changes')}</Button>
      <Button variant="primary" onClick={() => save(update)} data-agent-confirm={[
        confirm, model, autoSync ? t('开启自动同步', 'Enable auto-sync') : t('暂停自动同步', 'Pause auto-sync'),
      ].join(' · ')}>{confirm}</Button>
    </div>}
  </fieldset>
}

function UpstreamModels({ api, query, selected, change }: {
  api: ViewProps['api']; query: UpstreamQuery; selected: string[]; change: (models: string[]) => void
}) {
  const [choices, setChoices] = useState<string[]>()
  const [filter, setFilter] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState(false)
  const matching = choices?.filter(id => id.toLowerCase().includes(filter.trim().toLowerCase())) ?? []
  const load = async () => {
    setPending(true)
    setFailure(false)
    try {
      const result = await api<{ models: string[] }>(path + '/upstream-models', jsonPost(query))
      setChoices(result.models)
      setFilter('')
    } catch {
      setFailure(true)
      setChoices(undefined)
    } finally {
      setPending(false)
    }
  }
  return <div className="cm-channel-models cm-picker">
    <div className="cm-row">
      <Button disabled={pending} onClick={load} data-agent-confirm={t('用此密钥读取上游模型列表', 'Fetch available models with this key')}>
        <RefreshCw size={16} aria-hidden="true" />{pending ? t('读取中…', 'Fetching…') : t('读取上游模型', 'Fetch upstream models')}
      </Button>
      <span className="cm-meta">{t('也可直接在下方填写模型 ID。', 'You can also enter model IDs below.')}</span>
    </div>
    {failure && <p role="alert">{t('读取失败，请检查地址和密钥，或手动填写模型 ID。', 'Check the URL and key or enter model IDs manually.')}</p>}
    {choices && <>
      {choices.length > 6 && <Input type="search" aria-label={t('搜索上游模型', 'Search upstream models')}
        placeholder={t('按模型 ID 搜索', 'Search by model ID')} value={filter} onValueChange={setFilter} />}
      <div className="cm-allowed-models">
        {matching.slice(0, 60).map(id => <CheckOption key={id} text={id} checked={selected.includes(id)}
          set={checked => change(checked ? [...selected, id] : selected.filter(model => model !== id))} />)}
      </div>
      {matching.length > 60 && <p className="cm-meta">{t('已显示前 60 项，搜索可缩小范围。', 'Showing the first 60. Search to narrow the list.')}</p>}
      {!matching.length && <p role="status">{t('没有匹配的模型', 'No matching models')}</p>}
    </>}
  </div>
}

function ChannelEditor({ api, channel, busy, close, save }: {
  api: ViewProps['api']; channel?: NewApiChannel; busy: boolean; close: () => void; save: (edit: ChannelEdit) => Promise<SaveFailure | undefined>
}) {
  const [name, setName] = useState(channel?.name ?? '')
  const [provider, setProvider] = useState<ChannelProvider>(channel?.provider === 'anthropic' ? 'anthropic' : 'openai')
  const [address, setAddress] = useState(channel?.baseUrl ?? '')
  const [list, setList] = useState(channel?.models.join(', ') ?? '')
  const [enabled, setEnabled] = useState(channel?.enabled ?? true)
  const [secret, setSecret] = useState('')
  const [sourceVersion, setSourceVersion] = useState(0)
  const [review, setReview] = useState<ChannelEdit>()
  const [failure, setFailure] = useState<SaveFailure>()
  const baseUrl = address.trim()
  const apiKey = secret.trim()
  const models = [...new Set(list.split(/[,，\n]/).map(id => id.trim()).filter(Boolean))]
  const keyRequired = !channel || channel.provider !== provider || channel.baseUrl !== baseUrl
  const invalidKey = !!secret && (!/^[!-~]+$/.test(apiKey) || [name, baseUrl, list].some(value => value.includes(apiKey)))
  const invalidAddress = !httpsAddress(baseUrl)
  const invalidModels = !models.length || models.some(id => /[\s?#\\]|:\/\//.test(id))
  const invalid = !name.trim() || invalidAddress || invalidModels || invalidKey || (keyRequired && !apiKey)
  const query: UpstreamQuery | undefined = apiKey ? { provider, baseUrl, apiKey } :
    channel && !keyRequired ? { id: channel.id, revision: channel.revision } : undefined
  const keyLabel = t('上游密钥', 'Upstream API key')
  const urlLabel = t('上游地址', 'Upstream URL')
  const modelLabel = t('模型列表', 'Model IDs')
  const confirm = t('确认保存渠道', 'Confirm channel')
  const access = review?.enabled ? t('启用', 'Enabled') : t('停用', 'Disabled')
  const keyAction = review?.apiKey ? t('写入新密钥', 'Set a new key') : t('保留原密钥', 'Keep the current key')

  function back() {
    if (failure === 'retry') return close()
    setFailure(undefined)
    setReview(undefined)
  }

  return <>
    <form className="cm-channel-editor" autoComplete="off" onSubmit={event => {
      event.preventDefault()
      if (invalid || busy || review) return
      setReview({ operationId: uid(), name: name.trim(), provider, baseUrl, models, enabled,
        ...(channel && { id: channel.id, revision: channel.revision }), ...(apiKey && { apiKey }) })
    }}>
      <Field className="cm-field">
        <FieldLabel>{t('渠道名称', 'Channel name')}</FieldLabel>
        <Input required value={name} onValueChange={setName} />
      </Field>
      <Choice name="provider" label={t('渠道协议', 'Protocol')} value={provider}
        options={[[ 'openai', providerName('openai') ], [ 'anthropic', 'Anthropic' ]]}
        change={value => {
          setProvider(value === 'anthropic' ? 'anthropic' : 'openai')
          setSecret('')
          setSourceVersion(value => value + 1)
        }} />
      <Field className="cm-field" invalid={(!!address && invalidAddress) || undefined}>
        <FieldLabel>{urlLabel}</FieldLabel>
        <Input required inputMode="url" autoCapitalize="none" spellCheck={false} value={address}
          placeholder={provider === 'openai' ? 'https://api.openai.com' : 'https://api.anthropic.com'}
          onValueChange={value => {
            setAddress(value)
            setSecret('')
            setSourceVersion(value => value + 1)
          }} />
        <FieldDescription className="cm-meta">{t('填写服务根地址或代理前缀。New API 会自动补上 /v1 和请求路径。',
          'Enter the service root or proxy prefix. New API adds /v1 and the request path.')}</FieldDescription>
        {address && invalidAddress && <FieldError match>{t('请使用 HTTPS 地址，去掉账号、参数和片段。',
          'Use an HTTPS URL without credentials, queries or fragments.')}</FieldError>}
      </Field>
      <Field className="cm-field" invalid={invalidKey || undefined}>
        <FieldLabel>{keyLabel}</FieldLabel>
        <PasswordInput autoComplete="off" value={secret} required={keyRequired} onValueChange={value => {
          setSecret(value)
          setSourceVersion(version => version + 1)
        }}>
          <PasswordInputControl className="vb-field" data-agent-secret="" />
        </PasswordInput>
        {invalidKey ? <FieldError match>{t('请检查密钥格式，并从其他字段中移除密钥。',
          'Check the key format and remove the key from other fields.')}</FieldError>
          : channel && <FieldDescription className="cm-meta">{keyRequired
            ? t('地址或协议已更改，请重新输入密钥。', 'Enter a new key for the changed URL or protocol.')
            : t('留空保留原密钥。', 'Leave blank to keep the current key.')}</FieldDescription>}
      </Field>
      {query && !invalidKey && !invalidAddress && <UpstreamModels key={sourceVersion} api={api} query={query}
        selected={models} change={ids => setList(ids.join(', '))} />}
      <Field className="cm-field cm-channel-models" invalid={(!!list && invalidModels) || undefined}>
        <FieldLabel>{modelLabel}</FieldLabel>
        <Textarea required rows={2} value={list} onValueChange={setList} autoCapitalize="none" spellCheck={false}
          placeholder={t('用逗号或换行分隔', 'Separate model IDs with commas or line breaks')} />
        {list && invalidModels && <FieldError match>{t('请输入有效的模型名称，用逗号或换行分隔。',
          'Enter valid model IDs separated by commas or line breaks.')}</FieldError>}
      </Field>
      <div className="cm-between cm-channel-submit">
        <CheckOption text={t('启用渠道', 'Enable channel')} checked={enabled} set={setEnabled} />
        <div className="cm-actions">
          <Button variant="ghost" onClick={close}>{t('取消', 'Cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy || invalid}>{t('核对渠道', 'Review channel')}</Button>
        </div>
      </div>
    </form>
    {review && <Modal title={t('核对渠道配置', 'Review channel settings')} busy={busy} close={back}
      description={review.name + ' · ' + providerName(review.provider) + ' · ' + access} actions={<>
        {failure && <p role="alert">{failure === 'retry'
          ? t('提交结果待核对。请核对渠道后重试同一操作。', 'The result is unknown. Check the channel before retrying the same operation.')
          : t('渠道未保存，请核对渠道配置后再试。', 'Channel not saved. Check the settings and try again.')}</p>}
        <Button variant="ghost" disabled={busy} onClick={back}>
          {failure === 'retry' ? t('返回渠道列表', 'Back to channels') : t('返回修改', 'Back to edit')}
        </Button>
        <Button variant="primary" disabled={busy} data-agent-confirm={[
          confirm, review.name, providerName(review.provider), review.baseUrl, review.models.join(', '), access, keyAction,
        ].join(' · ')} onClick={async () => setFailure(await save(review))}>
          {busy ? t('保存中…', 'Saving…') : failure === 'retry' ? t('重试同一操作', 'Retry same operation') : confirm}
        </Button>
      </>}>
      <dl className="cm-review">
        <div><dt>{urlLabel}</dt><dd>{review.baseUrl}</dd></div>
        <div><dt>{modelLabel}</dt><dd>{review.models.join(t('、', ', '))}</dd></div>
        <div><dt>{keyLabel}</dt><dd>{keyAction}</dd></div>
      </dl>
      <p className="cm-meta">{t('保存后自动同步模型目录，随后可在下方分配账户。', 'Saving syncs the catalog. Assign models to accounts below.')}</p>
    </Modal>}
  </>
}

function PriceEditor({ api, status, busy, save }: {
  api: ViewProps['api']; status: NewApiStatus; busy: boolean; save: (change: PriceChange) => Promise<unknown>
}) {
  const [model, setModel] = useState(status.models[0])
  const [previous, setPrevious] = useState<number | null>()
  const [value, setValue] = useState('')
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let live = true
    setPrevious(undefined)
    setFailed(false)
    api<{ priceUsd: number | null }>(path + '/price?model=' + encodeURIComponent(model)).then(({ priceUsd }) => {
      if (!live) return
      setPrevious(priceUsd)
      setValue(priceUsd?.toString() ?? '')
    }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [api, model, revision])
  const priceUsd = value === '' ? null : Number(value)
  const invalid = priceUsd !== null && (!/^\d+(?:\.\d{1,6})?$/.test(value) || priceUsd <= 0 || priceUsd > 1_000_000)
  const action = priceUsd === null ? t('取消按次定价', 'Remove per-request pricing') : t('保存单价', 'Save price')
  return <fieldset className="cm-options cm-stack" disabled={busy}>
    <p className="cm-meta">{t('仅在需要固定单价时设置。该模型所有渠道和账户将改为按次计费。清空可恢复原计价方式。',
      'A fixed price applies to every channel and account for this model. Clear the price to restore the previous billing method.')}</p>
    <Choice label={t('计价模型', 'Priced model')} name="priceModel" value={model} options={status.models.map(id => [id, id])} change={setModel} />
    {failed && <div className="cm-row"><p role="alert">{t('请核对定价权限。', 'Check pricing access.')}</p>
      <Button onClick={() => setRevision(v => v + 1)}>{t('重试', 'Retry')}</Button></div>}
    {previous !== undefined && <>
      <Field className="cm-field" invalid={invalid || undefined}>
        <FieldLabel>{t('单次价格（美元）', 'Price per request (USD)')}</FieldLabel>
        <Input inputMode="decimal" value={value} onValueChange={setValue} />
        {invalid && <FieldError match>{t('请输入最多六位小数的正数。', 'Enter a positive amount with up to six decimals.')}</FieldError>}
      </Field>
      <div className="cm-actions">
        <Button variant="primary" disabled={invalid || previous === priceUsd} data-agent-confirm={[action, model, value, 'USD'].join(' · ')}
          onClick={async () => {
            await save({ model, previous, priceUsd })
            setRevision(v => v + 1)
          }}>{action}</Button>
      </div>
    </>}
  </fieldset>
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0
}

export function NewApiSettings({ view }: { view: ViewProps }) {
  const { api, revision } = view
  const [status, setStatus] = useState<NewApiStatus>()
  const [editing, setEditing] = useState<NewApiChannel | 'new'>()
  const [pending, setPending] = useState<Change['action']>()
  const [issue, setIssue] = useState<'load' | 'sync' | 'settings' | 'changed' | 'saved' | 'price'>()
  const [attempt, setAttempt] = useState(0)
  const request = useRef(0)
  const saving = useRef(false)

  useEffect(() => () => { request.current++ }, [api])
  useEffect(() => {
    if (saving.current) return
    const read = ++request.current
    api<NewApiStatus>(path).then(result => {
      if (request.current !== read) return
      setStatus(result)
      setIssue(previous => previous === 'load' || (previous === 'saved' && !result.error) ? undefined : previous)
    }).catch(error => {
      if (request.current !== read) return
      const code = errorCode(error)
      if ([401, 403, 404].includes(code)) {
        setStatus(undefined)
        setEditing(undefined)
        setIssue(undefined)
      } else setIssue('load')
    })
  }, [api, revision, attempt])

  useEffect(() => {
    if (!editing || !status) return
    if (!status.canManage || (editing !== 'new' && !status.channels.some(channel =>
      channel.id === editing.id && channel.editable && channel.revision === editing.revision))) {
      setEditing(undefined)
      setIssue('changed')
    }
  }, [status, editing])

  async function submit(change: Change): Promise<SaveFailure | undefined> {
    if (saving.current) return
    saving.current = true
    const write = ++request.current
    setPending(change.action)
    setIssue(undefined)
    try {
      const result = await api<NewApiStatus>(path + '/' + change.action, jsonPost('body' in change ? change.body : {}))
      if (request.current !== write) return
      setStatus(result)
      if (change.action === 'channels') {
        setEditing(undefined)
        if (result.error) setIssue('saved')
        else view.toast(t('渠道已保存并同步，可在下方分配模型', 'Channel synced. Assign models below.'))
      }
      if (change.action === 'price') view.toast(t('已保存价格', 'Price saved'))
      view.refresh()
    } catch (error) {
      if (request.current !== write) return
      const code = errorCode(error)
      if ([401, 403, 404].includes(code)) {
        setEditing(undefined)
        setStatus(undefined)
        view.refresh()
      } else if (change.action === 'channels') {
        if (code !== 409) return !code || code >= 500 ? 'retry' : 'invalid'
        setEditing(undefined)
        setIssue('changed')
        setAttempt(value => value + 1)
      } else setIssue(change.action)
    } finally {
      saving.current = false
      setPending(undefined)
    }
  }

  const retry = issue === 'load' && <div className="cm-row cm-error">
    <p role="status">{t('无法读取 New API 设置。', 'Could not load New API settings.')}</p>
    <Button onClick={() => setAttempt(value => value + 1)}>{t('重新读取', 'Reload settings')}</Button>
  </div>
  if (!status) return retry
  const busy = !!pending
  const current = status.lastSyncAt === null ? t('尚未同步', 'Never synced') : t('上次同步 ', 'Last sync ') +
    new Date(status.lastSyncAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })

  function channelRow(channel?: NewApiChannel) {
    const open = channel ? editing !== 'new' && editing?.id === channel.id : editing === 'new'
    const editable = status?.canManage && (!channel || (channel.editable && channel.provider !== 'other'))
    const label = channel && channel.name + ' · ' + channel.id
    const summary = channel ? <div className="cm-channel-summary">
      <div className="cm-row">
        <strong>{channel.name}</strong><span className="cm-meta">{providerName(channel.provider)}</span>
        {!channel.enabled && <span className="cm-warning">{t('已停用', 'Disabled')}</span>}
      </div>
      <ModelNames models={channel.models} label={t('查看模型 · ', 'View models · ') + label} />
    </div> : <h3>{t('渠道', 'Channels')}</h3>
    if (!editable) return <div className="cm-channel cm-between" key={channel?.id ?? 'new'}>
      {summary}{channel && <span className="cm-meta">{t('只读', 'Read only')}</span>}
    </div>
    return <Collapsible key={channel?.id ?? 'new'} className="cm-channel" open={open}
      disabled={busy || (!!editing && !open)} onOpenChange={next => setEditing(next ? channel ?? 'new' : undefined)}>
      <div className="cm-between">
        {summary}
        <CollapsibleTrigger className="cm-link" aria-label={channel
          ? t('编辑渠道 · ', 'Edit channel · ') + label : t('新增渠道', 'Add channel')}>
          {channel ? <>{t('编辑', 'Edit')}<ChevronDown size={16} aria-hidden="true" /></>
            : <><Plus size={16} aria-hidden="true" />{t('新增渠道', 'Add channel')}</>}
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel>{open && <ChannelEditor api={api} channel={channel} busy={busy}
        close={() => setEditing(undefined)} save={body => submit({ action: 'channels', body })} />}</CollapsiblePanel>
    </Collapsible>
  }

  return <section className="cm-gateway" aria-label="New API" aria-busy={busy}>
    <div className="cm-between">
      <div className="cm-row">
        <h3>{t('渠道与模型', 'Channels and models')}</h3>
        {status.consoleUrl && httpsAddress(status.consoleUrl) && <Button className="cm-link" variant="plain"
          render={<a href={status.consoleUrl} target="_blank" rel="noopener noreferrer" />}>
          {t('打开控制台', 'Open console')}<ArrowUpRight size={16} aria-hidden="true" />
        </Button>}
      </div>
      <div className="cm-row">
        <span className="cm-meta">{current}</span>
        <Button disabled={busy} data-agent-confirm={t('立即同步 New API 模型目录', 'Sync the New API model catalog now')}
          onClick={() => submit({ action: 'sync' })}>
          <RefreshCw size={16} aria-hidden="true" />{pending === 'sync' ? t('同步中…', 'Syncing…') : t('立即同步', 'Sync now')}
        </Button>
      </div>
    </div>
    {retry}
    <p className="cm-meta">{!status.channels.length && status.canManage
      ? t('添加渠道，填写上游地址和密钥，即可读取模型。', 'Add a channel and enter the upstream URL and key to fetch models.')
      : t('渠道保存后自动同步。选好默认模型后，在下方为账户分配模型和预算。',
        'Channels sync when saved. Choose a default, then assign models and budgets below.')}</p>
    {issue === 'sync' && <p role="alert">{t('同步失败，请检查连接后重试。', 'Sync failed. Check the connection and retry.')}</p>}
    {issue === 'settings' && <p role="alert">{t('设置未保存，请重试。', 'Settings could not be saved. Try again.')}</p>}
    {issue === 'price' && <p role="alert">{t('价格未确认，请重新读取并核对定价权限。', 'Price unconfirmed. Reload and check pricing access.')}</p>}
    {issue === 'changed' && <p role="alert">{t('渠道或权限已变化，请核对最新配置。', 'Channel or permissions changed. Review the latest settings.')}</p>}
    {status.error && <p role="alert">{issue === 'saved' && t('渠道已保存，请重试同步。', 'Channel saved. Retry the sync. ')}{localizeError(status.error)}</p>}
    <Catalog key={JSON.stringify([status.defaultModel, status.autoSync])} status={status} busy={busy}
      save={body => submit({ action: 'settings', body })} />
    {channelRow()}
    {status.channels.map(channelRow)}
    {status.canPrice && !!status.models.length && <Collapsible className="cm-channel">
      <CollapsibleTrigger className="cm-link">{t('按次定价', 'Per-request pricing')}<ChevronDown size={16} aria-hidden="true" /></CollapsibleTrigger>
      <CollapsiblePanel><PriceEditor api={api} status={status} busy={busy} save={body => submit({ action: 'price', body })} /></CollapsiblePanel>
    </Collapsible>}
    {!status.channels.length && <p className="cm-meta">{status.canManage ? t('暂无渠道', 'No channels yet')
      : t('此实例未开放渠道管理。请配置 NEW_API_CHANNEL_TOKEN。', 'Channel management requires NEW_API_CHANNEL_TOKEN.')}</p>}
  </section>
}
