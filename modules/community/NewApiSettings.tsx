import { useEffect, useRef, useState } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { jsonPost, type ViewProps } from '../../packages/contracts/index.ts'
import type { ChannelEdit, ChannelProvider, NewApiChannel, NewApiStatus } from '../../packages/contracts/new-api.ts'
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

function ChannelEditor({ channel, busy, close, save }: {
  channel?: NewApiChannel; busy: boolean; close: () => void; save: (edit: ChannelEdit) => Promise<SaveFailure | undefined>
}) {
  const [name, setName] = useState(channel?.name ?? '')
  const [provider, setProvider] = useState<ChannelProvider>(channel?.provider === 'anthropic' ? 'anthropic' : 'openai')
  const [address, setAddress] = useState(channel?.baseUrl ?? '')
  const [list, setList] = useState(channel?.models.join(', ') ?? '')
  const [enabled, setEnabled] = useState(channel?.enabled ?? true)
  const [secret, setSecret] = useState('')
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
        }} />
      <Field className="cm-field" invalid={(!!address && invalidAddress) || undefined}>
        <FieldLabel>{urlLabel}</FieldLabel>
        <Input required inputMode="url" autoCapitalize="none" spellCheck={false} value={address}
          placeholder={provider === 'openai' ? 'https://api.openai.com' : 'https://api.anthropic.com'}
          onValueChange={value => {
            setAddress(value)
            setSecret('')
          }} />
        <FieldDescription className="cm-meta">{t('填写服务根地址或代理前缀。New API 会自动补上 /v1 和请求路径。',
          'Enter the service root or proxy prefix. New API adds /v1 and the request path.')}</FieldDescription>
        {address && invalidAddress && <FieldError match>{t('请使用 HTTPS 地址，去掉账号、参数和片段。',
          'Use an HTTPS URL without credentials, queries or fragments.')}</FieldError>}
      </Field>
      <Field className="cm-field" invalid={invalidKey || undefined}>
        <FieldLabel>{keyLabel}</FieldLabel>
        <PasswordInput autoComplete="off" value={secret} required={keyRequired} onValueChange={setSecret}>
          <PasswordInputControl className="vb-field" data-agent-secret="" />
        </PasswordInput>
        {invalidKey ? <FieldError match>{t('请检查密钥格式，并从其他字段中移除密钥。',
          'Check the key format and remove the key from other fields.')}</FieldError>
          : channel && <FieldDescription className="cm-meta">{keyRequired
            ? t('地址或协议已更改，请重新输入密钥。', 'Enter a new key for the changed URL or protocol.')
            : t('留空保留原密钥。', 'Leave blank to keep the current key.')}</FieldDescription>}
      </Field>
      <Field className="cm-field cm-channel-models" invalid={(!!list && invalidModels) || undefined}>
        <FieldLabel>{modelLabel}</FieldLabel>
        <Textarea required rows={2} value={list} onValueChange={setList} autoCapitalize="none" spellCheck={false}
          placeholder={t('用逗号或换行分隔', 'Separate model IDs with commas or line breaks')} />
        {list && invalidModels && <FieldError match>{t('请输入有效的模型名称，用逗号或换行分隔。',
          'Enter valid model IDs separated by commas or line breaks.')}</FieldError>}
      </Field>
      <div className="cm-between">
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
    </Modal>}
  </>
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0
}

export function NewApiSettings({ view }: { view: ViewProps }) {
  const { api, revision } = view
  const [status, setStatus] = useState<NewApiStatus>()
  const [editing, setEditing] = useState<NewApiChannel | 'new'>()
  const [pending, setPending] = useState<Change['action']>()
  const [issue, setIssue] = useState<'load' | 'sync' | 'settings' | 'changed' | 'saved'>()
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
        else view.toast(t('渠道已保存', 'Channel saved'))
      }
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
      <CollapsiblePanel>{open && <ChannelEditor channel={channel} busy={busy}
        close={() => setEditing(undefined)} save={body => submit({ action: 'channels', body })} />}</CollapsiblePanel>
    </Collapsible>
  }

  return <section className="cm-gateway" aria-label="New API" aria-busy={busy}>
    <div className="cm-between">
      <div className="cm-row">
        <h3>New API</h3>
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
    {issue === 'sync' && <p role="alert">{t('同步失败，请检查连接后重试。', 'Sync failed. Check the connection and retry.')}</p>}
    {issue === 'settings' && <p role="alert">{t('设置未保存，请重试。', 'Settings could not be saved. Try again.')}</p>}
    {issue === 'changed' && <p role="alert">{t('渠道或权限已变化，请核对最新配置。', 'Channel or permissions changed. Review the latest settings.')}</p>}
    {status.error && <p role="alert">{issue === 'saved' && t('渠道已保存，请重试同步。', 'Channel saved. Retry the sync. ')}{localizeError(status.error)}</p>}
    <Catalog key={JSON.stringify([status.defaultModel, status.autoSync])} status={status} busy={busy}
      save={body => submit({ action: 'settings', body })} />
    {channelRow()}
    {status.channels.map(channelRow)}
    {!status.channels.length && <p className="cm-meta">{status.canManage ? t('暂无渠道', 'No channels yet')
      : t('此实例未开放渠道管理。', 'Channel management is unavailable on this server.')}</p>}
  </section>
}
