import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { Button, IconButton, Input } from '../../packages/ui/controls'
import { ArrowRight, Eye, EyeOff, Server, ChevronDown, Check, LoaderCircle } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { createClient, HttpError, serverAddress, serverUrl, type ServerInfo, type Session } from '../../packages/client-runtime'
import { jsonPost, type User } from '../../packages/contracts'
import { Bloom, errorMessage } from './ui'
import { Preferences } from './Preferences'
import { JoinMember } from './JoinMember'
import { LoginRegistration } from './LoginRegistration'
import { clientProduct } from '../../products/client'
import './registration.css'

export function Login({
  initial,
  preset,
  onLogin,
  onPersonal,
  offline,
}: {
  initial: string
  preset?: string
  onLogin: (session: Session, server: ServerInfo) => Promise<void>
  onPersonal: (address: string) => void
  offline?: { server: string; instance: string; open: () => void }
}) {
  const [view, setView] = useState<'login' | 'register' | 'invite'>(() => location.hash.startsWith('#join=') ? 'invite' : 'login')
  const [server, setServer] = useState(view === 'invite' ? location.origin : initial)
  const join = useCallback(() => setView('invite'), [])
  const [info, setInfo] = useState<ServerInfo>()
  const [expanded, expand] = useState(!initial)
  const [visible, reveal] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, retry] = useState(0)
  const [checking, check] = useState(true)
  const address = useRef<HTMLInputElement>(null)
  const target = serverAddress(server)
  useEffect(() => {
    const abort = new AbortController()
    check(Boolean(server.trim()))
    setInfo(undefined)
    setError('')
    if (!server.trim()) return
    const timer = setTimeout(async () => {
      try {
        const data = await createClient(serverUrl(server)).api<ServerInfo>('/api/server-info', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6500)]),
        })
        if (data.version !== 1 || typeof data.id !== 'string' || !data.id.trim())
          throw new Error(t('此服务与当前版本不兼容', 'Incompatible server version.'))
        if (!abort.signal.aborted) setInfo(data)
      } catch (e) {
        if (!abort.signal.aborted) {
          if (target?.direct && e instanceof HttpError && e.status === 0) {
            setError(t('直连失败，请核对 IP、端口和 HTTPS 证书。', 'Check the IP, port and HTTPS certificate.'))
          } else if (e instanceof Error && e.name === 'TimeoutError') {
            setError(t('连接超时，请检查服务地址', 'Connection timed out. Check the server address.'))
          } else setError(errorMessage(e))
          expand(true)
        }
      } finally {
        if (!abort.signal.aborted) check(false)
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [server, attempt])

  async function signIn(target: string, instance: ServerInfo, email: string, password: string) {
    const { token, user } = await createClient(target).api<{ token: string; user: User }>(
      '/api/login',
      jsonPost({ email: email.trim(), password }),
    )
    await onLogin({ server: target, serverId: instance.id, token, user }, instance)
  }

  function changeServer(value: string) {
    if (value === server) return
    setInfo(undefined)
    setPassword('')
    reveal(false)
    setServer(value)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || checking) return
    if (!info || !target) {
      expand(true)
      address.current?.focus()
      if (server.trim()) retry((n) => n + 1)
      return
    }
    setBusy(true)
    setError('')
    try {
      await signIn(target.origin, info, email, password)
    } catch (ex) {
      if (ex instanceof HttpError && ex.status === 0) {
        setInfo(undefined)
        expand(true)
      }
      setError(errorMessage(ex))
    } finally {
      setBusy(false)
    }
  }

  const status = checking
    ? t('正在连接…', 'Connecting…')
    : info
      ? t('已连接', 'Connected')
      : t('设置服务器', 'Configure server')
  const action = busy
    ? t('登录中…', 'Signing in…')
    : checking
      ? status
      : info
        ? t('登录', 'Sign in')
        : t('重新连接', 'Reconnect')
  return (
    <main className="vb-login">
      <div className="vb-login-main">
        <header>
          <div className="vb-brand" translate="no">
            <Bloom />
            {clientProduct.name}
          </div>
          <Preferences login />
        </header>
        {view === 'invite' ? (
          <JoinMember
            server={server}
            info={info}
            checking={checking}
            connectionError={error}
            changeServer={changeServer}
            reconnect={() => retry(n => n + 1)}
            signIn={signIn}
            back={() => setView('login')}
          />
        ) : view === 'register' && info && target ? (
          <LoginRegistration
            server={target.origin}
            direct={target.direct}
            info={info}
            signIn={signIn}
            join={join}
            back={() => setView('login')}
          />
        ) : (
        <form onSubmit={submit} aria-busy={busy}>
          <h1>{t('欢迎回来', 'Welcome back')}</h1>
          <p>{t('登录，继续与你的个人助手对话。', 'Sign in to continue with your personal assistant.')}</p>
          <div className="vb-login-fields">
            <div>
              <label htmlFor="email">{t('邮箱', 'Email')}</label>
              <Input
                id="email"
                autoComplete="username"
                spellCheck={false}
                placeholder="name@example.com"
                type="email"
                name="email"
                required={!!info}
                value={email}
                disabled={busy}
                onValueChange={(value) => {
                  setEmail(value)
                  if (info) setError('')
                }}
              />
            </div>
            <div>
              <label htmlFor="password">{t('密码', 'Password')}</label>
              <div className="vb-password">
                <Input
                  id="password"
                  name="password"
                  data-agent-secret=""
                  type={visible ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder={t('输入密码…', 'Enter your password…')}
                  required={!!info}
                  value={password}
                  disabled={busy}
                  onValueChange={(value) => {
                    setPassword(value)
                    if (info) setError('')
                  }}
                />
                <IconButton
                  aria-label={visible ? t('隐藏密码', 'Hide password') : t('显示密码', 'Show password')}
                  onClick={() => reveal((v) => !v)}
                >
                  {visible ? <EyeOff /> : <Eye />}
                </IconButton>
              </div>
            </div>
            <Collapsible className="vb-server" open={expanded} onOpenChange={expand} disabled={busy}>
              <CollapsibleTrigger title={status}>
                <Server size={16} />
                <span>{target?.origin || server || t('选择服务器', 'Choose server')}</span>
                {target?.direct && <b>{t('IP 直连', 'Direct IP')}</b>}
                {info && <Check className="vb-connected" size={16} aria-label={status} />}
                <ChevronDown size={16} />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <Field name="server" disabled={busy}>
                  <div className="vb-server-label">
                    <FieldLabel>{t('服务地址', 'Server address')}</FieldLabel>
                    {preset && preset !== server && (
                      <Button variant="ghost" disabled={busy} onClick={() => changeServer(preset)}>
                        {t('恢复默认地址', 'Use default address')}
                      </Button>
                    )}
                  </div>
                  <Input
                    ref={address}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    inputMode="url"
                    value={server}
                    onValueChange={changeServer}
                    placeholder="https://example.com"
                  />
                  <FieldDescription>
                    {t('可填 IP 或 IP:端口，通过 HTTPS 直连。', 'Enter an IP or IP:port to connect directly over HTTPS.')}
                  </FieldDescription>
                </Field>
              </CollapsiblePanel>
              {target?.direct && info && (
                <p className="vb-server-identity">
                  {typeof info.name === 'string' && <strong><bdi>{info.name}</bdi> · </strong>}
                  {t('请核对 IP 后再登录。', 'Verify the IP before signing in.')}
                </p>
              )}
              {error && (
                <p className="vb-error" role="alert">
                  {error}
                  {!info && t(' 实例未连接，群聊和同步暂不可用。', ' Server disconnected. Groups and sync are unavailable.')}
                </p>
              )}
            </Collapsible>
          </div>
          <Button
            type="submit"
            variant="primary"
            className="vb-login-submit"
            disabled={busy || checking}
            data-agent-confirm={info && target?.direct ? action + ' · ' + target.origin : undefined}
          >
            {action}
            {busy || checking ? <LoaderCircle className="vb-spin" /> : <ArrowRight />}
          </Button>
          <div className="vb-registration-actions">
            <Button disabled={busy} onClick={() => {
              setPassword('')
              reveal(false)
              if (info) setError('')
              setView(info?.capabilities?.membership ? 'register' : 'invite')
            }}>
              {info?.capabilities?.membership ? t('注册账号', 'Sign up') : t('使用入驻邀请', 'Join with an invitation')}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => onPersonal(target?.origin ?? server.trim())}>
              {t('个人模式', 'Personal mode')}
            </Button>
          </div>
          {offline && offline.server === target?.origin && (!info || info.id === offline.instance) && (
            <Button disabled={busy} onClick={offline.open}>{t('离线打开本机应用', 'Open on-device apps offline')}</Button>
          )}
          {info?.development && (
            <div className="vb-fill">
              <small>{t('开发账号', 'Test accounts')}</small>
              {['user1', 'user2', 'admin'].map((id, i) => (
                <Button
                  variant="ghost"
                  key={id}
                  disabled={busy}
                  onClick={() => {
                    setEmail(id + '@example.test')
                    setPassword('123qwe')
                    setError('')
                  }}
                >
                  {[t('用户一', 'User 1'), t('用户二', 'User 2'), t('管理员', 'Admin')][i]}
                </Button>
              ))}
            </div>
          )}
        </form>
        )}
      </div>
      <div className="vb-login-photo" aria-hidden="true" />
    </main>
  )
}
