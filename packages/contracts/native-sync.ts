import type { SyncPage } from './index.ts'

export type SyncOwner = { server: string; serverId: string; userId: string }
type Handle = SyncOwner & { generation: string }

// The caller acknowledges an entire batch after consuming all its pages. Missing cursors start at zero.
export interface NativeSyncPlugin {
  openSync(owner: SyncOwner): Promise<{ generation: string; cursor: number }>
  syncPage(options: Handle & { after: number }): Promise<
    { status: 200; page: SyncPage } | { status: 401 | 403 | 409 | 503 }
  >
  commitSync(options: Handle & { expected: number; cursor: number }): Promise<{ committed: boolean }>
}
