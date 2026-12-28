export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error' | 'unsupported'
export type UpdateStatus = {
  phase: UpdatePhase
  current: string
  version?: string
  percent?: number
  notes?: string
  message?: string
  autoDownload: boolean
}
export type UpdateAction = 'status' | 'check' | 'download' | 'install' | 'automatic'
export interface UpdateHost {
  update: (action: UpdateAction, enabled?: boolean) => Promise<UpdateStatus>
}
// Android plugin VivianUpdates.update({action,enabled?}) → UpdateStatus.
// Electron window.vivianUpdates implements UpdateHost. Never accept a URL from a renderer.
