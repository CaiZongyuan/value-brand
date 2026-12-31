import { Capacitor, registerPlugin } from '@capacitor/core'
import { createClient, type ServerInfo, type Session } from '../../packages/client-runtime'
import type { User } from '../../packages/contracts'
import type { NativeSyncPlugin, SyncOwner } from '../../packages/contracts/native-sync'

type Verified = { status: 'verified'; info: ServerInfo; user: User }
type Result = Verified | { status: 'expired' | 'offline' | 'changed' | 'unavailable' }
export type MobileOwner = SyncOwner
export interface MobileSession extends NativeSyncPlugin {
  verify(options: MobileOwner): Promise<Result>
  openDraft(options: MobileOwner & { roomId: string }): Promise<{ generation: string; value?: string; revision: number }>
  saveDraft(options: MobileOwner & {
    generation: string; roomId: string; value: string | null; revision: number
  }): Promise<{ revision: number }>
}

let plugin: MobileSession | undefined
export function mobileSession(): MobileSession | undefined {
  if (import.meta.env?.VITE_NATIVE_CHAT !== '1' || !Capacitor.isPluginAvailable('FiolySession')) return
  return plugin ??= registerPlugin<MobileSession>('FiolySession')
}

// Older installations and unconfirmed server presets use the original HTTP path.
export async function verifySession(session: Session, server: string, signal: AbortSignal): Promise<Result> {
  const host = session.token && mobileSession()
  if (host) {
    const result = await host.verify({ server, serverId: session.serverId, userId: session.user.id })
    if (result.status === 'expired' || result.status === 'changed') return result
    signal.throwIfAborted()
    if (result.status !== 'unavailable') return result
  }
  const info = await createClient(server).api<ServerInfo>('/api/server-info', { signal })
  if (info.id !== session.serverId || info.version !== 1) return { status: 'expired' }
  const user = await createClient(server, session.token).api<User>('/api/me', { signal })
  return { status: 'verified', info, user }
}
