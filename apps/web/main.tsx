import { createRoot } from 'react-dom/client'
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { defaultServerUrl, platform } from '../mobile/bridge'
import { HttpError, serverUrl, type ServerInfo, type Session } from '../../packages/client-runtime'
import { verifySession } from '../mobile/session'
import { createSessionPersistence } from './sessionPersistence'
import { Login } from './Login'
import { OfflineApps } from './LocalLists'
import { Bloom, BrandIcon } from './ui'
import { usePreferences } from './Preferences'
import { t } from '../../packages/ui/i18n'
import { UpdateProvider } from '../../packages/updates/status'
import { syncDesktopChrome } from './desktopChrome'
import './styles.css'

syncDesktopChrome()

const loadWorkspace = () => import('./Workspace')
const Workspace = lazy(async () => ({ default: (await loadWorkspace()).Workspace }))
const PersonalMode = lazy(async () => ({ default: (await import('./PersonalMode')).PersonalMode }))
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

function App() {
  const icon = usePreferences()
  return <BrandIcon value={icon}><SessionView /></BrandIcon>
}

function SessionView() {
  const [persistence] = useState(createSessionPersistence)
  const activeSession = useRef<Session | undefined>(undefined)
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
        const s = await persistence.read()
        if (!s) return
        const target = serverUrl(s.server)
        if (isLegacyDevelopmentServer(target)) return
        saved = s
        void loadWorkspace().catch(() => {})
        const signal = AbortSignal.timeout(6500)
        const result = await verifySession(s, target, signal)
        if (result.status === 'changed') return
        if (result.status === 'offline') throw new HttpError('offline', 0)
        if (result.status === 'verified' && result.info.id === s.serverId && result.info.version === 1 && result.user.id === s.user.id) {
          const session = { ...s, server: target, user: result.user }
          activeSession.current = session
          setData({ session, info: result.info })
        } else {
          await persistence.clear(s)
        }
      } catch (error) {
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          if (saved) await persistence.clear(saved)
        } else if (platform !== 'web' && saved?.user?.id && saved.serverId && saved.token &&
          ((error instanceof HttpError && (!error.status || error.status >= 500)) ||
          (error instanceof Error && error.name === 'TimeoutError'))) {
          setOffline({ server: saved.server, instance: saved.serverId, owner: JSON.stringify([saved.server, saved.serverId, saved.user.id]) })
        }
      } finally {
        setRestoring(false)
      }
    }
    void restore()
  }, [persistence])
  if (restoring)
    return (
      <main className="vb-loading" aria-busy="true" aria-label={t('正在恢复会话', 'Restoring session')}>
        <Bloom />
      </main>
    )
  if (showLocal && offline) return <OfflineApps {...offline} onExit={() => setShowLocal(false)} />
  if (personal) {
    const owner = data ? [data.session.server, data.info.id, data.session.user.id] : ['guest']
    const scope = 'vb.personal:' + JSON.stringify(owner)
    return (
      <Suspense
        fallback={
          <main className="vb-loading">
            <Bloom />
          </main>
        }
      >
        <PersonalMode
          key={scope}
          scope={scope}
          instance={data?.session.server ?? origin}
          onExit={() => setPersonal(false)}
        />
      </Suspense>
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
            if (activeSession.current !== data.session) return
            activeSession.current = undefined
            void persistence.clear(data.session)
            setData(undefined)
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
        const saved = await persistence.save(session)
        setOffline(undefined)
        localStorage.setItem('vb-server', session.server)
        if (platform !== 'web') localStorage.setItem('vb-server-preset', defaultServerUrl)
        setOrigin(session.server)
        activeSession.current = saved
        setData({ session: saved, info })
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
