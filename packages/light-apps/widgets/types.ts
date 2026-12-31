import type { Api } from '../../contracts/index.ts'
import type { SyncLinks } from '../sync-links.ts'

export type WidgetState = Record<string, unknown>
export type WidgetEvent = { type: 'init' | 'input' | 'action' | 'plugin'; name: string; value: unknown }
export type WidgetOutput = { state: WidgetState; html: string }
export type WidgetSource = { title: string; html: string }
export type WidgetVersion = WidgetSource & { version: number; createdAt: number; request: string }
export type Widget = {
  id: string
  sync?: SyncLinks
  revision: number
  updatedAt: number
  versions: WidgetVersion[]
  state: WidgetState
}
export type WidgetModel = (prompt: string, signal: AbortSignal, onProgress?: (characters: number) => void,
  sourceId?: string) => Promise<string>
export type WidgetDeveloper = { develop: WidgetModel; modelLabel: string; model?: WidgetModel; projectDeveloper?: WidgetModel }
export type ModelSetupProps = { server: string; onConnect: (model: WidgetDeveloper) => void; onCancel: () => void }
export type WidgetHost = {
  scope: string
  assistantName?: string
  api?: Api
  server?: string
  instance?: string
  model?: WidgetModel
  develop?: WidgetModel
  projectDeveloper?: WidgetModel
  projectSync?: boolean
  widgetSync?: boolean
  recheckModel?: (signal: AbortSignal, project?: boolean) => Promise<WidgetDeveloper>
  calendar?: WidgetModel
  modelLabel?: string
  userId?: string
  watches?: boolean
  collaborative?: boolean
  communityAppointments?: boolean
}
export type PluginCall = { name: string; input: string }
export type WidgetRunner = (html: string, state: WidgetState, event: WidgetEvent, signal?: AbortSignal) => Promise<WidgetOutput>
export const widgetLimits = { title: 80, html: 128 * 1024, state: 64 * 1024, request: 4000, versions: 12 } as const
