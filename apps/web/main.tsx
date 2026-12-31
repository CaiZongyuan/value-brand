import { createRoot } from 'react-dom/client'
import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { defaultServerUrl, platform, readSession, saveSession } from '../mobile/bridge'
import { createClient, HttpError, serverUrl, type ServerInfo, type Session } from '../../packages/client-runtime'
import type { User } from '../../packages/contracts'
import { Login } from './Login'
import { PersonalMode } from './PersonalMode'
import { OfflineApps } from './LocalLists'
import { Bloom, BrandIcon } from './ui'
import { usePreferences } from './Preferences'
import { t } from '../../packages/ui/i18n'
import { UpdateProvider } from '../../packages/updates/status'
import './styles.css'

const loadWorkspace = () => import('./Workspace')
const Workspace = lazy(async () => ({ default: (await loadWorkspace()).Workspace }))
const UpdateNotice = lazy(async () => ({ default: (await import('../../packages/updates')).UpdateNotice }))

const developmentServers = new Set(['http://127.0.0.1:4310', 'http://localhost:4310', 'http://10.0.2.2:4310'])
const preset = defaultServerUrl || (platform === 'web' ? window.location.origin : '')

function isLegacyDevelopmentServer(server: string) {
  // A successful login with the current preset can still explicitly select a local server.
  return platform !== 'web' && defaultServerUrl.startsWith('https://') &&
    developmentServers.has(server) && localStorage.getItem('vb-server-preset') !== defaultServerUrl
}

function initialServer() {
  const saved = localStorage.getItem('vb-server')
  if (saved && !isLegacyDevelopmentServer(saved)) return saved
  return preset
}

async function persist(value: Session | null) {
  if (platform === 'web') {
    if (value) sessionStorage.setItem('vb-session', JSON.stringify({ ...value, token: '' }))
    else sessionStorage.removeItem('vb-session')
  } else await saveSession(value ? JSON.stringify(value) : null)
}
function App() {
  const icon = usePreferences()
  return <BrandIcon value={icon}><SessionView /></BrandIcon>
}

function SessionView() {
  const [restoring, setRestoring] = useState(true)
  const [personal, setPersonal] = useState(false)
  const [offline, setOffline] = useState<{ server: string; instance: string; owner: string }>()
  const [showLocal, setShowLocal] = useState(false)
  const [data, setData] = useState<{ session: Session; info: ServerInfo }>()
  const [origin, setOrigin] = useState(initialServer)
  useEffect(() => {
    async function restore() {
      let saved: Session | undefined
      try {
        const raw = platform === 'web' ? sessionStorage.getItem('vb-session') : await readSession()
        if (!raw) return
        const s: Session = JSON.parse(raw)
        const target = serverUrl(s.server)
        if (isLegacyDevelopmentServer(target)) return
        if (platform !== 'web' && s.user?.id && s.serverId && s.token) saved = s
        void loadWorkspace().catch(() => {})
        const signal = AbortSignal.timeout(6500)
        const info = await createClient(target).api<ServerInfo>('/api/server-info', { signal })
        if (info.id !== s.serverId || info.version !== 1) {
          saved = undefined
          await persist(null)
          return
        }
        const user = await createClient(target, s.token).api<User>('/api/me', { signal })
        if (user.id === s.user.id) setData({ session: { ...s, server: target, user }, info })
        else {
          saved = undefined
          await persist(null)
        }
      } catch (error) {
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          await persist(null).catch(() => {})
        } else if (saved && ((error instanceof HttpError && (!error.status || error.status >= 500)) ||
          (error instanceof Error && error.name === 'TimeoutError'))) {
          setOffline({ server: saved.server, instance: saved.serverId, owner: JSON.stringify([saved.server, saved.serverId, saved.user.id]) })
        }
      } finally {
        setRestoring(false)
      }
    }
    void restore()
  }, [])
  if (restoring)
    return (
      <main className="vb-loading" aria-busy="true" aria-label={t('正在恢复会话', 'Restoring session')}>
        <Bloom />
      </main>
    )
  if (showLocal && offline) return <OfflineApps owner={offline.owner} onExit={() => setShowLocal(false)} />
  if (personal) {
    const owner = data ? [data.session.server, data.info.id, data.session.user.id] : ['guest']
    const scope = 'vb.personal:' + JSON.stringify(owner)
    return (
      <PersonalMode
        key={scope}
        scope={scope}
        instance={data?.session.server ?? origin}
        onExit={() => setPersonal(false)}
      />
    )
  }
  if (data)
    return (
      <Suspense
        fallback={
          <main className="vb-loading">
            <Bloom />
          </main>
        }
      >
        <Workspace
          {...data}
          onPersonal={() => setPersonal(true)}
          signOut={() => {
            setData(undefined)
            void persist(null)
          }}
        />
      </Suspense>
    )
  return (
    <Login
      initial={origin}
      preset={preset}
      offline={offline && { server: offline.server, instance: offline.instance, open: () => setShowLocal(true) }}
      onPersonal={(address) => {
        setOrigin(address)
        setPersonal(true)
      }}
      onLogin={async (session, info) => {
        await persist(session)
        setOffline(undefined)
        localStorage.setItem('vb-server', session.server)
        if (platform !== 'web') localStorage.setItem('vb-server-preset', defaultServerUrl)
        setOrigin(session.server)
        setData({
          session: {
            ...session,
            token: platform === 'web' && session.server === location.origin ? '' : session.token,
          },
          info,
        })
      }}
    />
  )
}
class Fallback extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <main className="vb-loading">
        <p>{t('页面加载遇到问题', 'This page couldn’t load.')}</p>
        <button onClick={() => location.reload()}>{t('重新打开', 'Reload')}</button>
      </main>
    ) : (
      this.props.children
    )
  }
}
createRoot(document.getElementById('root')!).render(
  <Fallback>
    <UpdateProvider>
      <App />
      {(platform === 'desktop' || platform === 'android') && <Suspense><UpdateNotice /></Suspense>}
    </UpdateProvider>
  </Fallback>,
)
