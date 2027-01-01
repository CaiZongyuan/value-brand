import { useState, type FormEvent } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl } from '@ui-sdk/react/password-input'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import {
  deletePersonalData, loadPersonalConfig, loadPersonalTurns, personalEndpoint, personalHistoryKey,
  type PersonalConfig, type PersonalSession,
} from '../../packages/client-runtime/personal'
import { Button, Input } from '../../packages/ui/controls'
import { t } from '../../packages/ui/i18n'
import { defaultServerUrl, platform } from '../mobile/bridge'
import { personalDeveloper } from '../../packages/light-apps/widgets/client'
import { discardInlineApps } from '../../packages/light-apps/widgets/inline'
import type { ModelSetupProps } from '../../packages/light-apps/widgets/types'
import './personal.css'

function defaults(provider: PersonalConfig['provider']): PersonalConfig {
  return {
    provider,
    model: '',
    baseUrl: provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com/v1',
  }
}

export function WidgetModelSetup({ server, onConnect, onCancel }: ModelSetupProps) {
  return <PersonalSetup instance={server} onExit={onCancel} onStart={session => onConnect(personalDeveloper(session))} />
}

export function PersonalSetup({ scope, instance, onExit, onStart }: {
  scope?: string; instance: string; onExit: () => void; onStart: (value: PersonalSession) => void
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
