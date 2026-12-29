import { useEffect, useState, type FormEvent } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '@ui-sdk/react/password-input'
import { createClient, HttpError, serverUrl, type ServerInfo } from '../../packages/client-runtime'
import { jsonPost } from '../../packages/contracts'
import { Button, Input } from '../../packages/ui/controls'
import { Eye, EyeOff } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { errorMessage } from './ui'

type Props = {
  server: string
  info?: ServerInfo
  checking: boolean
  connectionError: string
  changeServer: (address: string) => void
  reconnect: () => void
  signIn: (server: string, info: ServerInfo, email: string, password: string) => Promise<void>
  back: () => void
}
type Policy = { minPasswordLength: number; maxPasswordLength: number }

function readLink(url: URL) {
  const params = new URLSearchParams(url.hash.slice(1))
  return { code: params.get('join') ?? '', instance: params.get('instance') }
}

function invitationError(error: unknown) {
  if (error instanceof HttpError) {
    switch (error.status) {
      case 400: return t('请检查邀请码和账号资料', 'Check your invitation code and account details.')
      case 409: return t('邀请已被领取。已创建账号？请返回登录。', 'Invitation already used. If you joined, sign in.')
      case 410: return t('邀请无效、已过期或已撤销，请核对实例或索取新邀请', 'Invalid, expired or revoked invitation. Check the server or ask for a new invitation.')
      case 422: return t('此邮箱已注册，请返回登录或换一个邮箱', 'Email already registered. Sign in or use another email.')
    }
  }
  return errorMessage(error)
}

export function JoinMember({ server, info, checking, connectionError, changeServer, reconnect, signIn, back }: Props) {
  const [invite, setInvite] = useState(() => readLink(new URL(location.href)))
  const [policy, setPolicy] = useState<Policy>()
  const [requestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (location.hash.startsWith('#join=')) history.replaceState(history.state, '', location.pathname + location.search)
  }, [])

  function editCode(value: string) {
    setError('')
    if (!URL.canParse(value)) {
      setInvite({ code: value, instance: null })
      return
    }
    const url = new URL(value)
    const link = readLink(url)
    url.hash = ''
    try {
      const origin = serverUrl(url.href)
      if (!link.instance || !link.code) throw new Error(t('请检查邀请链接', 'Check the invitation link.'))
      if (origin !== server) changeServer(origin)
      setInvite(link)
    } catch (e) {
      setInvite({ code: '', instance: null })
      setError(errorMessage(e))
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || checking) return
    if (!info) return reconnect()
    if (invite.instance && invite.instance !== info.id) {
      setError(t('邀请与当前实例不符，请核对服务地址', 'This link is for a different server. Check the address.'))
      return
    }
    setBusy(true)
    setError('')
    const target = serverUrl(server)
    const { api } = createClient(target)
    const input = { instanceId: info.id, code: invite.code.trim() }
    let created = false
    try {
      if (!policy) {
        setPolicy(await api<Policy>('/api/member-invitations/verify', jsonPost(input)))
        return
      }
      const values = new FormData(event.currentTarget)
      const name = String(values.get('name')).trim()
      const email = String(values.get('email')).trim()
      const password = String(values.get('password'))
      await api('/api/member-invitations/claim', jsonPost({ ...input, requestId, name, email, password }))
      created = true
      await signIn(target, info, email, password)
    } catch (e) {
      setError(created
        ? t('账号已创建，请返回登录。', 'Account created. Go back to sign in. ') + errorMessage(e)
        : invitationError(e))
    } finally {
      setBusy(false)
    }
  }

  const action = policy ? t('创建账号并登录', 'Create account and sign in') : t('确认实例并继续', 'Confirm server and continue')
  return (
    <form method="post" onSubmit={submit} aria-busy={busy}>
      <h1>{policy ? t('创建账号', 'Create account') : t('受邀加入', 'Join by invitation')}</h1>
      <p className="wrap-anywhere">
        {info ? <><strong>{info.name}</strong> · <bdi>{serverUrl(server)}</bdi></> : t('请核对邀请中的服务地址。', 'Check the server address in your invitation.')}
      </p>
      <div className="vb-login-fields" key={policy ? 'account' : 'invitation'}>
        {policy ? (
          <>
            <Field name="name">
              <FieldLabel>{t('姓名', 'Name')}</FieldLabel>
              <Input autoFocus required maxLength={80} autoComplete="name" disabled={busy} />
            </Field>
            <Field name="email">
              <FieldLabel>{t('邮箱', 'Email')}</FieldLabel>
              <Input required type="email" autoComplete="username" maxLength={254} disabled={busy} />
            </Field>
            <Field name="password">
              <FieldLabel>{t('新密码', 'New password')}</FieldLabel>
              <PasswordInput className="vb-password" autoComplete="new-password" required disabled={busy}
                visible={visible} onVisibleChange={setVisible}>
                <PasswordInputControl className="vb-field" minLength={policy.minPasswordLength} maxLength={policy.maxPasswordLength}
                  placeholder={t('至少 ' + policy.minPasswordLength + ' 位', 'At least ' + policy.minPasswordLength + ' characters')} />
                <PasswordInputToggle data-ui-icon="" data-ui-button="ghost"
                  aria-label={visible ? t('隐藏密码', 'Hide password') : t('显示密码', 'Show password')}>
                  {visible ? <EyeOff /> : <Eye />}
                </PasswordInputToggle>
              </PasswordInput>
            </Field>
          </>
        ) : (
          <>
            <Field>
              <FieldLabel>{t('服务地址', 'Server address')}</FieldLabel>
              <Input inputMode="url" value={server} disabled={busy} autoComplete="off" spellCheck={false}
                placeholder="https://example.com" onValueChange={value => {
                  setError('')
                  setInvite({ code: '', instance: null })
                  changeServer(value)
                }} />
            </Field>
            <Field>
              <FieldLabel>{t('入驻邀请码', 'Invitation code')}</FieldLabel>
              <Input data-agent-secret="" value={invite.code} disabled={busy} autoComplete="off" spellCheck={false}
                autoCapitalize="none" required={!!info} onValueChange={editCode}
                placeholder={t('粘贴链接或输入邀请码', 'Paste a link or enter a code')} />
            </Field>
          </>
        )}
        {(error || connectionError) && <div className="vb-error" role="alert">{error || connectionError}</div>}
      </div>
      <Button type="submit" className="vb-login-submit" variant="primary" disabled={busy || checking || !server.trim()}
        data-agent-confirm={info ? action + ' · ' + server : undefined}>
        {checking ? t('正在连接…', 'Connecting…') : info ? action : t('重新连接', 'Reconnect')}
      </Button>
      <Button variant="ghost" className="w-full mt-2" disabled={busy} onClick={back}>
        {t('返回登录', 'Back to sign in')}
      </Button>
    </form>
  )
}
