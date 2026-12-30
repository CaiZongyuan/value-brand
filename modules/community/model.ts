import type { Attachment, Profile, User } from '../../packages/contracts/index.ts'
import type { AssistantField } from '../../packages/personal/store.ts'

export type Person = Pick<User, 'id' | 'name'>
export type Member = Person & { groupName: string; advisor: Person | null; version: number }
export type AssistantTemplate = Pick<Profile, AssistantField> & {
  scope: 'default' | 'group' | 'user'
  target: string
  groups: string[]
  version: number
}
export type AssistantOverview = {
  label: string
  template: AssistantTemplate
  primaryGroup?: string
  sources: Record<AssistantField, string>
  effective: Partial<Pick<Profile, AssistantField>>
}
export type ModelUsage = {
  model: string
  succeeded: number
  failed: number
  stopped: number
  metered: number
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  cost: number | null
}
export type ReportWindow = { days: number; from: number; until: number; timeZone: typeof timeZone }
export type UsageTrends = ReportWindow & {
  models: ModelUsage[]
  periods: { start: number; end: number; runs: number; metered: number; tokens: number | null; cost: number | null; priced: number }[]
}
export type RequestSummary = ReportWindow & {
  total: number
  counts: Record<Ticket['status'], number>
  oldestPending: number | null
  replied: number
  meanReplyMs: number | null
}
export type Entry = {
  id: string
  kind: 'benefit' | 'guide'
  title: string
  body: string
  audience: 'public' | 'group' | 'internal'
  groupName: string
  version: number
}
export type Activity = {
  id: string
  title: string
  category: string
  start: number
  location: string
  description: string
  capacity: number
  remaining: number
  seats: number
  version: number
}
export type EventInfo = Pick<Activity, 'id' | 'title' | 'start' | 'location'>
export type EventVisit = EventInfo & { seats: number; checkedIn: boolean; attendees: number }
export type EventBooking = { userId: string; name: string; seats: number; version: number; attendees: number }
export type EventTotals = EventInfo & {
  registrations: number
  checkedIn: number | null
  checkedAccounts: number
  verifiedPeople: number
}
export type EventDeskData = EventTotals & { bookings: EventBooking[]; link: string; started: boolean }
export type EventResult = {
  id: string
  question: string
  endedAt: number
  voters: number
  options: { label: string; votes: number }[]
}
export type EventReport = EventTotals & {
  timeZone: string
  generatedAt: number
  polls: EventResult[]
  voters: number | null
  revision: string
  plan: string | null
}
export type Share = { summary: string; quotes: string[]; attachments: Attachment[] }
export type Ticket = Share & {
  id: string
  member: Person
  advisor: Person
  createdAt: number
  roomId: string
  status: '待接手' | '跟进中' | '已办结'
  version: number
  draft?: string
  pendingReply?: string
}
export type Attendance = {
  category: string
  events: number
  registrations: number
  checkedIn: number | null
  rate: number | null
  quality: '完整' | '不适用' | '数据不完整'
}
export type Evidence = {
  id: string
  title: string
  date: string
  category: string
  registrations: number
  checkedIn: number | null
  version: number
}
export type Report = {
  month: string
  timeZone: string
  period: string
  definition: string
  source: string
  eventCount: number
  registrations: number
  knownCheckIns: number
  missingEvents: number
  lowest: string[]
  categories: Attendance[]
  records: Evidence[]
}
export type ServicesPage = {
  member: Member
  events: Activity[]
  visits: EventInfo[]
  tickets: Ticket[]
  entries: Entry[]
}
export type Workspace = {
  members: Member[]
  advisors: Person[]
  tickets: Ticket[]
  entries: Entry[]
  report: Report
  events: Activity[]
}

export const timeZone = 'Asia/Shanghai'
export const dateLabel = (time: number) => new Date(time).toLocaleString('zh-CN', {
  month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone,
})
export const percentage = (rate: number) => new Intl.NumberFormat('zh-CN', {
  style: 'percent', maximumFractionDigits: 2,
}).format(rate)
