import { useEffect, useState, type FormEvent } from 'react'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '@ui-sdk/react/password-input'
import type { RegistrationPolicy } from '../../packages/contracts/registration'
import { createClient, HttpError, type ServerInfo } from '../../packages/client-runtime'
import { jsonPost } from '../../packages/contracts'
import { Button, Input } from '../../packages/ui/controls'
import { Eye, EyeOff, LoaderCircle } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { errorMessage } from './ui'

type Props = {
  server: string
  direct: boolean
  info: ServerInfo
  signIn: (server: string, info: ServerInfo, email: string, password: string) => Promise<void>
  join: () => void
  back: () => void
}

function registrationError(error: unknown) {
  if (error instanceof HttpError) {
    switch (error.status) {
      case 400: return t('请核对服务地址、姓名、邮箱和密码。', 'Check the server, name, email and password.')
      case 403: return t('当前仅限凭邀请码注册，请使用入驻邀请。', 'This server now requires an invitation. Join with an invitation instead.')
      case 409: return t('注册资料已变更，请返回登录或重新注册。', 'Your details changed. Sign in or start again.')
      case 422: return t('此邮箱已注册，请返回登录或换一个邮箱。', 'Email already registered. Sign in or use another email.')
      case 429: return t('注册过于频繁，请稍后再试。', 'Too many registration attempts. Try again later.')
    }
  }
  return errorMessage(error)
}

export function LoginRegistration({ server, direct, info, signIn, join, back }: Props) {
  const [policy, setPolicy] = useState<RegistrationPolicy>()
  const [attempt, retry] = useState(0)
  const [requestId] = useState(() => crypto.randomUUID())
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const abort = new AbortController()
    setError('')
    createClient(server).api<RegistrationPolicy>('/api/registration', {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6500)]),
    }).then(result => {
      if (abort.signal.aborted) return
      if (result.instanceId !== info.id) throw new Error(t('服务实例已变更，请返回登录并重新连接。', 'Server changed. Go back and reconnect.'))
      if (result.mode !== 'open') return join()
      setPolicy(result)
    }).catch(e => {
      if (abort.signal.aborted) return
      if (e instanceof HttpError && e.status === 404) return join()
      setError(e instanceof Error && e.name === 'TimeoutError'
        ? t('连接超时，请检查服务地址', 'Connection timed out. Check the server address.')
        : errorMessage(e))
    })
    return () => abort.abort()
  }, [attempt, server, info.id, join])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !policy) return
    const values = new FormData(event.currentTarget)
    const name = String(values.get('name')).trim()
    const email = String(values.get('email')).trim()
    const password = String(values.get('password'))
    if (!name || password.length < policy.minPasswordLength || password.length > policy.maxPasswordLength) {
      setError(t('请检查姓名和密码长度。', 'Check your name and password length.'))
      return
    }
    setBusy(true)
    setError('')
    let created = false
    try {
      await createClient(server).api('/api/register', jsonPost({ instanceId: info.id, requestId, name, email, password }))
      created = true
      await signIn(server, info, email, password)
    } catch (e) {
      setError(created
        ? t('账号已创建，请返回登录。', 'Account created. Go back to sign in. ') + errorMessage(e)
        : registrationError(e))
    } finally {
      setBusy(false)
    }
  }

  const action = t('创建账号并登录', 'Create account and sign in')
  return (
    <form method="post" onSubmit={submit} aria-busy={busy || (!policy && !error)}>
      <h1>{t('注册账号', 'Sign up')}</h1>
      <p className="wrap-anywhere">
        {typeof info.name === 'string' && <strong><bdi>{info.name}</bdi> · </strong>}
        <bdi>{server}</bdi>
        {direct && <span className="block">{t('请核对 IP 后再注册。', 'Verify the IP before signing up.')}</span>}
      </p>
      {policy && (
        <div className="vb-login-fields">
          <Field name="name">
            <FieldLabel>{t('姓名', 'Name')}</FieldLabel>
            <Input autoFocus required maxLength={80} autoComplete="name" disabled={busy} />
          </Field>
          <Field name="email">
            <FieldLabel>{t('邮箱', 'Email')}</FieldLabel>
            <Input required type="email" autoComplete="username" maxLength={254} disabled={busy} spellCheck={false} />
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
        </div>
      )}
      {error && <div className="vb-error mt-3" role="alert">{error}</div>}
      {policy ? (
        <Button type="submit" className="vb-login-submit" variant="primary" disabled={busy}
          data-agent-confirm={action + ' · ' + server}>
          {busy && <LoaderCircle className="vb-spin" />}{action}
        </Button>
      ) : error ? (
        <Button className="vb-login-submit" variant="primary" onClick={() => retry(n => n + 1)}>
          {t('重试', 'Retry')}
        </Button>
      ) : <div role="status">{t('正在读取注册方式…', 'Checking registration options…')}</div>}
      <div className="vb-registration-actions">
        <Button disabled={busy} onClick={join}>{t('使用入驻邀请', 'Join with an invitation')}</Button>
        <Button variant="ghost" disabled={busy} onClick={back}>{t('返回登录', 'Back to sign in')}</Button>
      </div>
    </form>
  )
}
