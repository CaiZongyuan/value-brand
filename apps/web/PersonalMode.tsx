import { useEffect, useState, type FormEvent } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { createClient, serverUrl, type ServerInfo } from '../../packages/client-runtime'
import {
  deletePersonalData, loadPersonalConfig, loadPersonalTurns, personalEndpoint, personalHistoryKey,
  type PersonalConfig, type PersonalSession,
} from '../../packages/client-runtime/personal'
import { Button, IconButton, Input } from '../../packages/ui/controls'
import { ArrowLeft, ListChecks, RefreshCw, Settings2 } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { defaultServerUrl, platform } from '../mobile/bridge'
import { Preferences } from './Preferences'
import { PersonalChat } from './PersonalChat'
import { LocalApps } from './LocalLists'
import { personalDeveloper, personalHost } from '../../packages/light-apps/widgets/client'
import { stopDevelopment } from '../../packages/light-apps/widgets/topics'
import { discardInlineApps } from '../../packages/light-apps/widgets/inline'
import { stopProjectJobs } from '../../packages/light-apps/projects/session'
import type { ModelSetupProps } from '../../packages/light-apps/widgets/types'
import './personal.css'

type Props = { scope: string; instance: string; onExit: () => void }

function defaults(provider: PersonalConfig['provider']): PersonalConfig {
  return {
    provider,
    model: '',
    baseUrl: provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com/v1',
  }
}

export function WidgetModelSetup({ server, onConnect, onCancel }: ModelSetupProps) {
  return <Setup instance={server} onExit={onCancel} onStart={session => onConnect(personalDeveloper(session))} />
}

function Setup({ scope, instance, onExit, onStart }: Omit<Props, 'scope'> & {
  scope?: string; onStart: (value: PersonalSession) => void
}) {
  const [saved] = useState(() => scope ? loadPersonalConfig(scope) : undefined)
  const [config, setConfig] = useState(saved ?? defaults('openai'))
  const [secret, setSecret] = useState('')
  const [failedDelete, setFailedDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const endpoint = personalEndpoint(
    config,
    [instance, location.origin, defaultServerUrl, localStorage.getItem('vb-server') || ''],
    platform === 'android' && location.protocol === 'http:',
  )
  const token = secret.trim()
  const invalidKey = !!secret && (!/^[!-~]+$/.test(token) || endpoint?.includes(token) || config.model.includes(token))
  const valid = endpoint && config.model.trim() && token && !invalidKey

  async function enable(event: FormEvent) {
    event.preventDefault()
    if (!valid || !endpoint || busy) return
    const form = event.currentTarget
    setBusy(true)
    const selected = { provider: config.provider, baseUrl: endpoint, model: config.model.trim() }
    if (!scope) {
      onStart({ config: selected, secret: token, turns: [] })
      return
    }
    try {
      const historyKey = await personalHistoryKey(scope, selected, token)
      if (!form.isConnected) return
      const turns = loadPersonalTurns(historyKey)
      localStorage.setItem(scope, JSON.stringify(selected))
      onStart({ config: selected, secret: token, historyKey, turns })
    } catch {
      onStart({ config: selected, secret: token, turns: [] })
    }
  }

  return (
    <div className="vb-direct-setup">
      <form className="vb-settings" autoComplete="off" onSubmit={enable}>
        {scope ? <div>
          <h1>{t('个人模式', 'Personal mode')}</h1>
          <p className="vb-muted">
            {t('直接连接你选择的模型。群聊、实时通知和实例同步在此模式下暂停。',
              'Connect directly to your model. Groups, live notifications and server sync are paused here.')}
          </p>
        </div> : <h2>{t('连接自己的模型', 'Connect your own model')}</h2>}
        <fieldset>
          <legend>{t('模型供应商', 'Provider')}</legend>
          <RadioGroup<PersonalConfig['provider']>
            className="vb-segments"
            aria-label={t('模型供应商', 'Provider')}
            value={config.provider}
            onValueChange={provider => {
              if (!provider || provider === config.provider) return
              setSecret('')
              setConfig(defaults(provider))
            }}
          >
            <Radio value="openai">{t('OpenAI 兼容', 'OpenAI compatible')}</Radio>
            <Radio value="anthropic">Anthropic</Radio>
          </RadioGroup>
        </fieldset>
        <Field invalid={(!endpoint && !!config.baseUrl) || undefined}>
          <FieldLabel>{t('接口地址', 'API base URL')}</FieldLabel>
          <Input
            inputMode="url" autoCapitalize="none" spellCheck={false} required value={config.baseUrl}
            onValueChange={baseUrl => {
              setSecret('')
              setConfig({ ...config, baseUrl })
            }}
          />
          {!endpoint && (
            <FieldDescription className="vb-error">
              {t('请使用独立的 HTTPS 模型地址或本机服务地址，去掉账号、参数和片段。',
                'Use a separate HTTPS or local provider URL. Remove credentials, queries and fragments.')}
            </FieldDescription>
          )}
        </Field>
        <Field>
          <FieldLabel>{t('模型名称', 'Model ID')}</FieldLabel>
          <Input
            autoCapitalize="none" spellCheck={false} required value={config.model}
            placeholder={config.provider === 'openai' ? 'gpt-4o-mini' : 'claude-sonnet-4-5'}
            onValueChange={model => setConfig({ ...config, model })}
          />
        </Field>
        <Field invalid={invalidKey || undefined}>
          <FieldLabel>{t('API 密钥', 'API key')}</FieldLabel>
          <PasswordInput required value={secret} autoComplete="off" onValueChange={setSecret}>
            <PasswordInputControl className="vb-field" data-agent-secret="" />
          </PasswordInput>
          <FieldDescription className={invalidKey ? 'vb-error' : 'vb-muted'}>
            {invalidKey
              ? t('请检查密钥格式，确保地址和模型名称中没有密钥。', 'Check the key format and remove it from the URL or model ID.')
              : !scope ? t('密钥仅在本次应用对话期间使用，离开后清除。', 'The key is kept in memory until you leave this conversation.')
              : t('密钥仅本次使用。重新输入相同密钥，可在本机继续该模型的对话。',
                'The key stays in memory for this session. Enter it again to resume this model’s chat on this device.')}
          </FieldDescription>
        </Field>
        {endpoint && (
          <p className="vb-direct-consent">
            {scope ? t('发送时，仅将本次输入和这段个人对话的历史发往',
              'When you send, only your message and this personal chat’s history go to')
              : t('发送时，需求和当前应用的程序将发往', 'Your request and the current app code will be sent to')}{' '}
            <bdi dir="ltr">{endpoint}</bdi>
          </p>
        )}
        <Button type="submit" variant="primary" disabled={busy || !valid}
          data-agent-confirm={(scope ? t('启用个人模式，直连 ', 'Enable personal mode for ') : t('选择开发模型 ', 'Use model at ')) + endpoint}>
          {scope ? t('确认开启个人模式', 'Enable personal mode') : t('使用此模型', 'Use this model')}
        </Button>
        {!scope && <Button type="button" onClick={onExit}>{t('取消', 'Cancel')}</Button>}
        {scope && saved && (
          <AlertDialog container={document.body}>
            <AlertDialogTrigger data-ui-button="ghost">{t('删除配置', 'Delete configuration')}</AlertDialogTrigger>
            <AlertDialogBackdrop />
            <AlertDialogContent>
              <AlertDialogTitle>{t('清除个人模式数据？', 'Clear personal mode data?')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('将删除当前身份在本机的模型配置和全部个人模式对话，并返回实例。',
                  'Remove this profile’s model settings and all personal chats from this device, then return to the server.')}
              </AlertDialogDescription>
              <div className="vb-actions">
                <AlertDialogClose data-ui-button="ghost">{t('取消', 'Cancel')}</AlertDialogClose>
                <AlertDialogClose value="confirm" data-ui-button="danger"
                  data-agent-confirm={t('删除本机个人配置与记录', 'Erase local personal settings and chats')}
                  onClick={async () => {
                    try {
                      const { discardTemporaryLists } = await import('../../packages/light-apps/store')
                      await discardTemporaryLists(scope)
                      await discardInlineApps(scope)
                      deletePersonalData(scope)
                      onExit()
                    } catch {
                      setFailedDelete(true)
                    }
                  }}>
                  {t('确认清除', 'Erase data')}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        )}
        {failedDelete && (
          <p role="alert" className="vb-error">{t('无法清除，请检查本机存储后重试。', 'Check device storage and try again.')}</p>
        )}
      </form>
    </div>
  )
}

export function PersonalMode(props: Props) {
  const { instance, onExit, scope } = props
  useEffect(() => () => {
    stopDevelopment(scope)
    stopProjectJobs(scope)
  }, [scope])
  const [active, setActive] = useState<PersonalSession>()
  const [apps, showApps] = useState(false)
  const [appPrompt, setAppPrompt] = useState<string>()
  const [topic, setTopic] = useState<string>()
  const close = apps ? () => showApps(false) : onExit
  const [probe, setProbe] = useState<'checking' | 'online' | 'offline'>()
  useEffect(() => {
    function back(event: Event) {
      if (event.defaultPrevented || document.querySelector('[role="alertdialog"], [role="dialog"]')) return
      event.preventDefault()
      if (apps) showApps(false)
      else onExit()
    }
    function escape(event: KeyboardEvent) {
      if (!event.isComposing && event.key === 'Escape') back(event)
    }
    function removed(event: StorageEvent) {
      if ((event.key === scope || event.key === null) && event.newValue === null) onExit()
    }
    window.addEventListener('storage', removed)
    window.addEventListener('value-brand-back', back)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('storage', removed)
      window.removeEventListener('value-brand-back', back)
      window.removeEventListener('keydown', escape)
    }
  }, [apps, onExit, scope])

  async function reconnect() {
    setProbe('checking')
    try {
      const info = await createClient(serverUrl(instance)).api<ServerInfo>('/api/server-info', {
        signal: AbortSignal.timeout(6500),
      })
      setProbe(info.id && info.version === 1 ? 'online' : 'offline')
    } catch {
      setProbe('offline')
    }
  }
  const notice = {
    checking: t('正在检查实例连接…', 'Checking server connection…'),
    online: t('实例已可用，点击「返回实例」继续。', 'Server available. Choose “Back to server” to continue.'),
    offline: t('实例不可用，请稍后重试，或返回检查地址。', 'Server unavailable. Retry later or go back to check the address.'),
  }
  return (
    <main className="vb-direct">
      <header className="vb-topbar">
        <Button variant="ghost" onClick={close}><ArrowLeft />
          {apps ? t('个人模式', 'Personal mode') : t('返回实例', 'Back to server')}
        </Button>
        {!apps && instance && (
          <IconButton aria-label={t('重试实例连接', 'Retry server connection')} disabled={probe === 'checking'} onClick={reconnect}>
            <RefreshCw />
          </IconButton>
        )}
        <span className="vb-flex" />
        {!apps && <Button variant="ghost" className="vb-direct-apps" onClick={() => { setAppPrompt(undefined); setTopic(undefined); showApps(true) }}>
          <ListChecks />{t('应用', 'Apps')}
        </Button>}
        {!apps && active && (
          <IconButton aria-label={t('模型设置', 'Model settings')} onClick={() => setActive(undefined)}><Settings2 /></IconButton>
        )}
        <Preferences />
      </header>
      <div className="vb-direct-body" hidden={apps}>
        {probe && <p role="status" className="vb-warning">{notice[probe]}</p>}
        {active ? <PersonalChat {...active} scope={scope} hidden={apps}
          onBuild={prompt => { setAppPrompt(prompt); setTopic(undefined); showApps(true) }}
          onDevelopment={id => { setAppPrompt(undefined); setTopic(id); showApps(true) }} />
          : <Setup {...props} onStart={setActive} />}
      </div>
      {apps && <LocalApps host={personalHost(scope, active)} initialPrompt={appPrompt} initialTopic={topic} submitted={!!appPrompt}
        returnToChat={appPrompt !== undefined || topic ? () => showApps(false) : undefined} modelSetup={WidgetModelSetup} />}
    </main>
  )
}
