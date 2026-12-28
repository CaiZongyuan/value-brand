import { useState, useEffect, type FormEvent } from 'react'
import { Input } from '@ui-sdk/react/input'
import { Button } from './Button'
import { ArrowRight, Eye, EyeOff, Server, ChevronDown, Check } from 'lucide-react'
import { createClient, serverUrl, type ServerInfo, type Session } from '../../packages/client-runtime'
import { jsonPost, type User } from '../../packages/contracts'
import { Bloom, errorMessage } from './ui'

export function Login({
  initial,
  onLogin,
}: {
  initial: string
  onLogin: (session: Session, server: ServerInfo) => Promise<void>
}) {
  const [server, setServer] = useState(initial)
  const [info, setInfo] = useState<ServerInfo>()
  const [expanded, expand] = useState(!initial)
  const [visible, reveal] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, retry] = useState(0)
  const [checking, check] = useState(true)
  useEffect(() => {
    const abort = new AbortController()
    check(true)
    setInfo(undefined)
    setError('')
    if(!server.trim()){
      check(false)
      return
    }
    const timer = setTimeout(async () => {
      try {
        const data = await createClient(serverUrl(server)).api<ServerInfo>('/api/server-info', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6500)]),
        })
        if (data.version !== 1 || !data.id) throw new Error('此服务与当前版本不兼容')
        if (!abort.signal.aborted) setInfo(data)
      } catch (e) {
        if (!abort.signal.aborted) setError(errorMessage(e))
      } finally {
        if (!abort.signal.aborted) check(false)
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [server, attempt])
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy || checking) return
    if (!info) {
      retry((n) => n + 1)
      return
    }
    setBusy(true)
    setError('')
    try {
      const target = serverUrl(server)
      const { token, user } = await createClient(target).api<{ token: string; user: User }>(
        '/api/login',
        jsonPost({ email: email.trim(), password }),
      )
      await onLogin({ server: target, serverId: info.id, token, user }, info)
    } catch (ex) {
      setError(errorMessage(ex))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="vb-login">
      <div className="vb-login-main">
        <div className="vb-brand">
          <Bloom />
          Vivian
        </div>
        <form onSubmit={submit}>
          <h1>欢迎回来</h1>
          <p>登录，继续与你的个人助手对话。</p>
          <label>
            邮箱
            <Input
              autoFocus={false}
              autoComplete="username"
              placeholder="name@example.com"
              type="email"
              name="email"
              required={!!info}
              value={email}
              onValueChange={setEmail}
            />
          </label>
          <label>
            密码
            <span className="vb-password">
              <Input
                aria-label="密码"
                name="password"
                value={password}
                onValueChange={setPassword}
                type={visible ? 'text' : 'password'}
                autoComplete="current-password"
                required={!!info}
                placeholder="输入密码"
              />
              <button
                type="button"
                className="vb-icon"
                onClick={() => reveal(!visible)}
                aria-label={visible ? '隐藏密码' : '显示密码'}
              >
                {visible ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </span>
          </label>
          {error && (
            <p className="vb-error" role="alert">
              {error}
            </p>
          )}
          <Button type="submit" className="vb-primary w-full" disabled={busy || checking}>
            {busy ? '正在登录…' : checking ? '正在连接…' : !info ? '重新连接' : '登录'}
            <ArrowRight size={17} />
          </Button>
          {info?.development && (
            <div className="vb-fill">
              <small>开发账号</small>
              {['user1', 'user2', 'admin'].map((id, i) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setEmail(id + '@example.test')
                    setPassword('123qwe')
                  }}
                >
                  {['用户一', '用户二', '管理员'][i]}
                </button>
              ))}
            </div>
          )}
        </form>
        <div className="vb-server">
          <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <Server size={15} />
            <span>{server || '选择服务器'}</span>
            {info && <Check size={14} />}
            <ChevronDown size={14} />
          </button>
          {expanded && (
            <Input
              aria-label="服务地址"
              value={server}
              onValueChange={(v) => {
                setInfo(undefined)
                setPassword('')
                setServer(v)
              }}
              placeholder="https://…"
            />
          )}
        </div>
      </div>
      <div className="vb-login-photo" />
    </main>
  )
}
