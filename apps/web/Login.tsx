import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button, IconButton, Input } from '../../packages/ui/controls'
import { ArrowRight, Eye, EyeOff, Server, ChevronDown, Check, LoaderCircle } from '../../packages/ui/icons'
import { t } from '../../packages/ui/i18n'
import { createClient, HttpError, serverUrl, type ServerInfo, type Session } from '../../packages/client-runtime'
import { jsonPost, type User } from '../../packages/contracts'
import { Bloom, errorMessage } from './ui'
import { Preferences } from './Preferences'
import { JoinMember } from './JoinMember'
import { clientProduct } from '../../products/client'

export function Login({
  initial,
  onLogin,
  onPersonal,
}: {
  initial: string
  onLogin: (session: Session, server: ServerInfo) => Promise<void>
  onPersonal: (address: string) => void
}) {
  const [joining, setJoining] = useState(() => location.hash.startsWith('#join='))
  const [server, setServer] = useState(joining ? location.origin : initial)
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
        if (data.version !== 1 || !data.id)
          throw new Error(t('此服务与当前版本不兼容', 'Incompatible server version.'))
        if (!abort.signal.aborted) setInfo(data)
      } catch (e) {
        if (!abort.signal.aborted) {
          setError(
            e instanceof Error && e.name === 'TimeoutError'
              ? t('连接超时，请检查服务地址', 'Connection timed out. Check the server address.')
              : errorMessage(e),
          )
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
    setServer(value)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || checking) return
    if (!info) {
      expand(true)
      address.current?.focus()
      if (server.trim()) retry((n) => n + 1)
      return
    }
    setBusy(true)
    setError('')
    try {
      await signIn(serverUrl(server), info, email, password)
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
        {joining ? (
          <JoinMember
            server={server}
            info={info}
            checking={checking}
            connectionError={error}
            changeServer={changeServer}
            reconnect={() => retry(n => n + 1)}
            signIn={signIn}
            back={() => setJoining(false)}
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
            <div className="vb-server">
              <button
                type="button"
                aria-controls="server-url"
                aria-expanded={expanded}
                disabled={busy}
                title={status}
                onClick={() => expand((v) => !v)}
              >
                <Server size={16} />
                <span>{server || t('选择服务器', 'Choose server')}</span>
                {info && <Check className="vb-connected" size={16} aria-label={status} />}
                <ChevronDown size={16} />
              </button>
              <div id="server-url" hidden={!expanded}>
                <Input
                  ref={address}
                  aria-label={t('服务地址', 'Server address')}
                  autoComplete="off"
                  spellCheck={false}
                  name="server"
                  inputMode="url"
                  value={server}
                  disabled={busy}
                  onValueChange={changeServer}
                  placeholder="https://example.com"
                />
              </div>
              {error && (
                <p className="vb-error" role="alert">
                  {error}
                  {!info && t(' 实例未连接，群聊和同步暂不可用。', ' Server disconnected. Groups and sync are unavailable.')}
                </p>
              )}
            </div>
          </div>
          <Button type="submit" variant="primary" className="vb-login-submit" disabled={busy || checking}>
            {action}
            {busy || checking ? <LoaderCircle className="vb-spin" /> : <ArrowRight />}
          </Button>
          <Button className="vb-login-submit" disabled={busy} onClick={() => onPersonal(server.trim())}>
            {t('个人模式', 'Personal mode')}
          </Button>
          <Button
            variant="ghost"
            className="w-full mt-2"
            disabled={busy}
            onClick={() => {
              setPassword('')
              if (info) setError('')
              setJoining(true)
            }}
          >
            {t('使用入驻邀请', 'Join with an invitation')}
          </Button>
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
