import type { ServerInfo, Session } from '../../packages/client-runtime'
import type { DraftStorage } from '../../packages/client-runtime/draft'
import { platform } from './bridge'
import { mobileSession } from './session'

export function mobileDrafts(session: Session, info: ServerInfo) {
  if (!session.token || session.serverId !== info.id || (platform !== 'android' && platform !== 'ios')) return
  const host = mobileSession()
  if (!host) return
  const owner = { server: session.server, serverId: info.id, userId: session.user.id }
  return (roomId: string, signal: AbortSignal): DraftStorage => {
    const scope = { ...owner, roomId }
    return {
      roomId, userId: owner.userId, signal, messageReceipt: !!info.capabilities?.messageReceipt,
      open: () => host.openDraft(scope),
      save: (generation, revision, value) => host.saveDraft({ ...scope, generation, revision, value }),
    }
  }
}
