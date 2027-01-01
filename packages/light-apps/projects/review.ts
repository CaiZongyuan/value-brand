import { t } from '../../ui/i18n'
import type { BuildResult, Project } from './contract'

export type Review = {
  title: string
  detail: string
  content: string
  source?: string
}
export type Approve = (request: Review, signal: AbortSignal) => Promise<void>
export type CheckedProject = { project: Project; build: BuildResult; overview: string }

export class NeedsApproval extends Error {}

export function denied() {
  return new NeedsApproval(t('已取消授权。', 'Permission declined.'))
}
