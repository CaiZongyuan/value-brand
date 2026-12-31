import { serverUrl, type Session } from '../../packages/client-runtime'
import { platform, readSession, saveSession } from '../mobile/bridge'

const pendingLogout = 'vb-pending-logout'
type StoredSession = Session & { localLoginId?: string }

function loginKey(session: StoredSession) {
  // Older installs have one untagged login. Every subsequent sign-in gets a distinct ID.
  return JSON.stringify([serverUrl(session.server), session.serverId, session.user?.id, session.localLoginId])
}

async function remove(session: Session) {
  if (platform === 'web') {
    sessionStorage.removeItem('vb-session')
    return
  }
  try {
    localStorage.setItem(pendingLogout, loginKey(session))
  } catch {
    // A full WebView store must still allow the host to revoke the session.
  }
  await saveSession(null)
  localStorage.removeItem(pendingLogout)
}

export function createSessionPersistence() {
  let clearing = Promise.resolve()

  function clear(session: Session) {
    // Retry a rejected delete on the next launch, before verification or offline access.
    clearing = remove(session).catch(() => {})
    return clearing
  }

  async function read(): Promise<Session | undefined> {
    const raw = platform === 'web' ? sessionStorage.getItem('vb-session') : await readSession()
    if (!raw) return
    const session: Session = JSON.parse(raw)
    if (platform !== 'web' && localStorage.getItem(pendingLogout) === loginKey(session)) {
      await clear(session)
      return
    }
    return session
  }

  async function save(session: Session): Promise<Session> {
    await clearing
    if (platform === 'web') {
      sessionStorage.setItem('vb-session', JSON.stringify({ ...session, token: '' }))
      return { ...session, token: session.server === location.origin ? '' : session.token }
    }
    const localLoginId = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
    const entry = { ...session, localLoginId }
    await saveSession(JSON.stringify(entry))
    localStorage.removeItem(pendingLogout)
    return entry
  }

  return { read, save, clear }
}
