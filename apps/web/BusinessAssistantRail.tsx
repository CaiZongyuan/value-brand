'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import Mic from 'kubai-icons-react/line/icons/mic'
import { Button } from '@ui-sdk/react/button'
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ui-sdk/react/collapsible'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@ui-sdk/react/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import { Separator } from '@ui-sdk/react/separator'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Textarea } from '@ui-sdk/react/textarea'
import type { ChartReportKind } from '../../packages/artifacts-adapter'
import type {
  ApprovalIntentView,
  AssistantMention,
  AssistantMessageRecord,
  AssistantProposal,
  AssistantRuntimeMode,
  AssistantSessionSummary,
  AssistantToolTrace,
  BusinessAppointment,
  BusinessCommandId,
  BusinessCommandPreviewResponse,
  BusinessEmployee,
  BusinessMember,
  BusinessService,
  BusinessTask,
  ScenarioPackDescriptor,
} from '../../packages/contracts/business'
import type { BusinessClient } from '../../packages/client-runtime/business'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import {
  ArrowRight,
  ArrowUp,
  AtSign,
  Bell,
  BookOpen,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  FileText,
  Headphones,
  LoaderCircle,
  Petals,
  Search,
  Sparkles,
  Square,
  SquarePen,
  UsersRound,
  X,
} from '../../packages/ui/icons'
import { listen } from './localTranscription'
import { isStopPhrase } from './VoiceChat'
import {
  applyVoiceDisambiguation,
  disambiguateVoiceIntent,
  speakPrivacySummaryLocally,
  stopPrivacySpeechLocally,
  type VoiceDisambiguationEntity,
  type VoiceDisambiguationResult,
} from './voice-disambiguation'
import { errorMessage } from './ui'
import './business-assistant.css'

const RAIL_WIDTH_STORAGE_KEY = 'vb.business.assistantRailWidth.v1'
const DEFAULT_RAIL_WIDTH = 396
const MIN_RAIL_WIDTH = 320
const MAX_RAIL_WIDTH = 680

export type AssistantAnalyticsHandoff = {
  sql: string
  chartKind?: ChartReportKind
  title?: string
}

export type AssistantCitationHandoff = {
  docId?: string
  relPath?: string
  heading?: string
  lineStart?: number
  lineEnd?: number
}

export type BusinessAssistantRailProps = {
  client: BusinessClient
  activeSection: string
  selectedEntity?: { kind: 'member' | 'employee'; id: string; name: string } | null
  members: readonly BusinessMember[]
  employees: readonly BusinessEmployee[]
  services: readonly BusinessService[]
  appointments: readonly BusinessAppointment[]
  tasks: readonly BusinessTask[]
  approvals: readonly ApprovalIntentView[]
  activeScenario?: ScenarioPackDescriptor | null
  approvalModalOpen?: boolean
  onCollapse: () => void
  onRefreshWorkspace: () => void
  onOpenApproval: (approvalId: string) => void
  onOpenAnalytics: (handoff: AssistantAnalyticsHandoff) => void
  onOpenCitation: (handoff: AssistantCitationHandoff) => void
  onNavigateSection: (section: string, highlightSelector?: string) => void
  onToast: (message: string) => void
}

type CoalescedToolEntry =
  | { kind: 'single'; key: string; tool: AssistantToolTrace }
  | { kind: 'group'; key: string; name: string; label: string; tools: readonly AssistantToolTrace[] }

type LiveTurnMessage = AssistantMessageRecord & {
  streaming?: boolean
  startedAtMs?: number
  durationMs?: number
}

function clampRailWidth(width: number): number {
  const maxByViewport =
    typeof window !== 'undefined' && window.innerWidth > 0
      ? Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, Math.floor(window.innerWidth * 0.56)))
      : MAX_RAIL_WIDTH
  return Math.max(MIN_RAIL_WIDTH, Math.min(maxByViewport, Math.round(width)))
}

function readStoredRailWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_RAIL_WIDTH
  try {
    const raw = window.localStorage.getItem(RAIL_WIDTH_STORAGE_KEY)
    const parsed = raw === null ? Number.NaN : Number(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_RAIL_WIDTH) {
      return clampRailWidth(parsed)
    }
  } catch {
    return DEFAULT_RAIL_WIDTH
  }
  return DEFAULT_RAIL_WIDTH
}

function useRightRailWidth() {
  const [width, setWidthState] = useState<number>(readStoredRailWidth)

  const setWidth = useCallback((next: number | ((current: number) => number)) => {
    setWidthState((current) => {
      const resolved = clampRailWidth(typeof next === 'function' ? next(current) : next)
      try {
        window.localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(resolved))
      } catch {
        // Ignore storage quota or private-mode failures.
      }
      return resolved
    })
  }, [])

  return { width, minWidth: MIN_RAIL_WIDTH, maxWidth: MAX_RAIL_WIDTH, setWidth }
}

export function coalesceReadOnlyTools(tools: readonly AssistantToolTrace[]): readonly CoalescedToolEntry[] {
  const out: CoalescedToolEntry[] = []
  let i = 0
  while (i < tools.length) {
    const current = tools[i]!
    if (!current.readOnly) {
      out.push({ kind: 'single', key: current.callId, tool: current })
      i += 1
      continue
    }
    let j = i + 1
    while (j < tools.length && tools[j]!.readOnly && tools[j]!.name === current.name) {
      j += 1
    }
    if (j - i >= 2) {
      out.push({
        kind: 'group',
        key: `group:${current.callId}`,
        name: current.name,
        label: current.label,
        tools: tools.slice(i, j),
      })
    } else {
      out.push({ kind: 'single', key: current.callId, tool: current })
    }
    i = j
  }
  return out
}

function riskTone(tier: string | undefined): 'sky' | 'leaf' | 'pollen' | 'rose' | undefined {
  if (tier === 'R3') return 'rose'
  if (tier === 'R2') return 'pollen'
  if (tier === 'R1') return 'leaf'
  if (tier === 'R0') return 'sky'
  return undefined
}

function formatRelativeTime(ts: number, zh: boolean): string {
  const ms = ts < 1e12 ? ts * 1000 : ts
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000))
  if (diffMin < 1) return zh ? '刚刚' : 'just now'
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return zh ? `${diffDay} 天前` : `${diffDay}d ago`
}

function formatCitationChipText(proposal: AssistantProposal): string {
  const loc =
    proposal.lineStart !== undefined
      ? proposal.lineEnd !== undefined && proposal.lineEnd !== proposal.lineStart
        ? `L${proposal.lineStart}-L${proposal.lineEnd}`
        : `L${proposal.lineStart}`
      : ''
  return [`《${proposal.title}》`, proposal.relPath, loc].filter(Boolean).join(' · ')
}

function LiveElapsedTimer({
  running,
  startedAtMs,
  durationMs,
  zh,
}: {
  running: boolean
  startedAtMs?: number
  durationMs?: number
  zh: boolean
}) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!running || typeof window === 'undefined') return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [running])

  if (running && startedAtMs) {
    const sec = Math.max(0, Math.floor((now - startedAtMs) / 1000))
    return <span className="ba-elapsed">{zh ? `${sec} 秒` : `${sec}s`}</span>
  }
  if (typeof durationMs === 'number' && durationMs > 0) {
    const text = durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}${zh ? ' 秒' : 's'}`
    return <span className="ba-elapsed">{text}</span>
  }
  return null
}

function AssistantWaitingLine({
  label,
  startedAtMs,
  zh,
}: {
  label: string
  startedAtMs?: number
  zh: boolean
}) {
  return (
    <div className="ba-waiting-line" role="status" data-testid="ba-waiting-line">
      <span className="ba-waiting-dots" aria-hidden="true">
        <span className="ba-waiting-dot" />
        <span className="ba-waiting-dot" />
        <span className="ba-waiting-dot" />
      </span>
      <span>{label}</span>
      <LiveElapsedTimer running startedAtMs={startedAtMs} zh={zh} />
    </div>
  )
}

function ToolDetailBlock({ tool, indexLabel, zh }: { tool: AssistantToolTrace; indexLabel?: string; zh: boolean }) {
  const formattedArgs = useMemo(() => {
    try {
      return JSON.stringify(tool.arguments ?? {}, null, 2)
    } catch {
      return '{}'
    }
  }, [tool.arguments])

  return (
    <div className="ba-tool-detail">
      {indexLabel && <div style={{ fontWeight: 500, color: 'var(--bc-ink-2)' }}>{indexLabel}</div>}
      <div>
        <div style={{ color: 'var(--bc-ink-3)', marginBottom: '3px' }}>{zh ? '参数' : 'Arguments'}</div>
        <pre className="ba-tool-pre"><code>{formattedArgs}</code></pre>
      </div>
      {(tool.summary || tool.outputPreview) && (
        <div>
          <div style={{ color: 'var(--bc-ink-3)', marginBottom: '3px' }}>{zh ? '结果摘要' : 'Output Preview'}</div>
          <pre className="ba-tool-pre"><code>{tool.outputPreview || tool.summary}</code></pre>
        </div>
      )}
    </div>
  )
}

function WorkProcessBlock({
  thinking,
  toolCalls,
  streaming,
  startedAtMs,
  durationMs,
  zh,
}: {
  thinking?: string | null
  toolCalls: readonly AssistantToolTrace[]
  streaming: boolean
  startedAtMs?: number
  durationMs?: number
  zh: boolean
}) {
  const [open, setOpen] = useState(streaming && toolCalls.length > 0)
  const userToggledRef = useRef(false)
  const prevStreamingRef = useRef(streaming)
  const prevToolCountRef = useRef(toolCalls.length)

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current
    const prevCount = prevToolCountRef.current
    prevStreamingRef.current = streaming
    prevToolCountRef.current = toolCalls.length

    if (streaming && !userToggledRef.current && toolCalls.length > prevCount) {
      setOpen(true)
      return
    }
    if (wasStreaming && !streaming && !userToggledRef.current) {
      setOpen(false)
    }
  }, [streaming, toolCalls.length])

  const coalesced = useMemo(() => coalesceReadOnlyTools(toolCalls), [toolCalls])
  const hasThinking = Boolean(thinking && thinking.trim().length > 0)
  const hasTools = toolCalls.length > 0
  if (!hasThinking && !hasTools) return null

  const runningTool = toolCalls.find((item) => item.status === 'running')
  const errorCount = toolCalls.filter((item) => item.status === 'error').length
  const summaryLabel = streaming
    ? runningTool
      ? (zh ? `正在${runningTool.label}…` : `Running ${runningTool.label}…`)
      : hasTools
        ? (zh ? `正在执行 ${toolCalls.length} 项步骤…` : `Working on ${toolCalls.length} steps…`)
        : (zh ? '正在思考业务上下文…' : 'Thinking…')
    : hasTools
      ? (zh ? `已执行 ${toolCalls.length} 项工具步骤` : `Completed ${toolCalls.length} tool step(s)`)
      : (zh ? '查看思考摘要' : 'View thought summary')

  return (
    <Collapsible
      className="ba-work-process"
      data-testid="ba-work-process"
      open={open}
      onOpenChange={(next) => {
        userToggledRef.current = true
        setOpen(next)
      }}
    >
      <CollapsibleTrigger className="ba-work-trigger" aria-label={summaryLabel}>
        <span className="ba-work-trigger-left">
          {streaming ? (
            <LoaderCircle size={14} className="ba-spin" aria-hidden="true" />
          ) : (
            <Sparkles size={14} aria-hidden="true" />
          )}
          <span className="ba-work-trigger-label">{summaryLabel}</span>
        </span>
        <span className="ba-work-trigger-right">
          {errorCount > 0 && (
            <span className="bc-pill" data-tone="rose">
              {zh ? `${errorCount} 失败` : `${errorCount} failed`}
            </span>
          )}
          <LiveElapsedTimer running={streaming} startedAtMs={startedAtMs} durationMs={durationMs} zh={zh} />
          <ChevronRight size={14} className="ba-chevron" aria-hidden="true" />
        </span>
      </CollapsibleTrigger>

      <CollapsiblePanel>
        <div className="ba-work-body ba-scroll">
          {hasThinking && <div className="ba-thinking-box ba-scroll">{thinking}</div>}

          {coalesced.map((entry) => {
            if (entry.kind === 'group') {
              const anyRunning = entry.tools.some((item) => item.status === 'running')
              const anyError = entry.tools.some((item) => item.status === 'error')
              const statusText = anyRunning
                ? (zh ? '执行中' : 'Running')
                : anyError
                  ? (zh ? '失败' : 'Failed')
                  : (zh ? '完成' : 'Done')
              const firstRisk = entry.tools[0]!.riskTier

              return (
                <Collapsible key={entry.key} className="ba-tool-row">
                  <CollapsibleTrigger
                    className="ba-tool-trigger"
                    aria-label={`${entry.label} ×${entry.tools.length}`}
                  >
                    <span className="ba-work-trigger-left">
                      {anyRunning ? (
                        <LoaderCircle size={13} className="ba-spin" aria-hidden="true" />
                      ) : (
                        <Check size={13} aria-hidden="true" />
                      )}
                      <span className="ba-work-trigger-label">{entry.label}</span>
                      <span className="bc-pill" data-tone="sky" data-testid="ba-tool-group-count">
                        ×{entry.tools.length}
                      </span>
                    </span>
                    <span className="ba-work-trigger-right">
                      <span className="bc-pill" data-tone={riskTone(firstRisk)}>{firstRisk}</span>
                      <span className="bc-pill" data-tone={anyError ? 'rose' : anyRunning ? 'sky' : 'leaf'}>
                        {statusText}
                      </span>
                      <ChevronRight size={13} className="ba-chevron" aria-hidden="true" />
                    </span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    {entry.tools.map((item, idx) => (
                      <ToolDetailBlock
                        key={item.callId}
                        tool={item}
                        indexLabel={`#${idx + 1} · ${item.summary || item.name}`}
                        zh={zh}
                      />
                    ))}
                  </CollapsiblePanel>
                </Collapsible>
              )
            }

            const { tool } = entry
            const statusText =
              tool.status === 'running'
                ? (zh ? '执行中' : 'Running')
                : tool.status === 'error'
                  ? (zh ? '失败' : 'Failed')
                  : (zh ? '完成' : 'Done')

            return (
              <Collapsible key={entry.key} className="ba-tool-row">
                <CollapsibleTrigger className="ba-tool-trigger" aria-label={`${tool.label} (${tool.name})`}>
                  <span className="ba-work-trigger-left">
                    {tool.status === 'running' ? (
                      <LoaderCircle size={13} className="ba-spin" aria-hidden="true" />
                    ) : (
                      <Check size={13} aria-hidden="true" />
                    )}
                    <span className="ba-work-trigger-label">{tool.label}</span>
                  </span>
                  <span className="ba-work-trigger-right">
                    <span className="bc-pill" data-tone={riskTone(tool.riskTier)}>{tool.riskTier}</span>
                    <span className="bc-pill" data-tone={tool.status === 'error' ? 'rose' : tool.status === 'running' ? 'sky' : 'leaf'}>
                      {statusText}
                    </span>
                    <ChevronRight size={13} className="ba-chevron" aria-hidden="true" />
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <ToolDetailBlock tool={tool} zh={zh} />
                </CollapsiblePanel>
              </Collapsible>
            )
          })}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}

function ProposalReceiptList({
  proposals,
  onOpenApproval,
  onOpenAnalytics,
  onOpenCitation,
  onNavigateSection,
  zh,
}: {
  proposals: readonly AssistantProposal[]
  onOpenApproval: (approvalId: string) => void
  onOpenAnalytics: (handoff: AssistantAnalyticsHandoff) => void
  onOpenCitation: (handoff: AssistantCitationHandoff) => void
  onNavigateSection: (section: string, highlightSelector?: string) => void
  zh: boolean
}) {
  const visible = useMemo(
    () => proposals.filter((item) => item.kind !== 'refresh'),
    [proposals],
  )
  if (visible.length === 0) return null

  return (
    <div className="ba-proposals" data-testid="ba-proposal-receipts">
      {visible.map((proposal) => {
        if (proposal.kind === 'approval') {
          return (
            <div key={proposal.id} className="ba-receipt" data-kind="approval" role="status">
              <span className="ba-receipt-copy">
                {proposal.riskTier && (
                  <span className="bc-pill" data-tone={riskTone(proposal.riskTier)}>
                    {proposal.riskTier}
                  </span>
                )}
                <span className="ba-receipt-title">
                  {zh ? `待人工审批 · ${proposal.title}` : `Approval Required · ${proposal.title}`}
                </span>
              </span>
              {proposal.approvalId && (
                <Button
                  type="button"
                  className="ba-receipt-action"
                  aria-label={`${zh ? '前往审批' : 'Review approval'} ${proposal.title}`}
                  onClick={() => onOpenApproval(proposal.approvalId!)}
                >
                  {zh ? '前往审批 →' : 'Review →'}
                </Button>
              )}
            </div>
          )
        }

        if (proposal.kind === 'analytics') {
          return (
            <div key={proposal.id} className="ba-receipt" data-kind="analytics" role="status">
              <span className="ba-receipt-copy">
                <Sparkles size={13} aria-hidden="true" />
                <span className="ba-receipt-title">
                  {zh ? `分析查询就绪 · ${proposal.title}` : `Analytics Ready · ${proposal.title}`}
                </span>
              </span>
              {proposal.sql && (
                <Button
                  type="button"
                  className="ba-receipt-action"
                  aria-label={`${zh ? '在本地 DuckDB 绘图' : 'Run in local DuckDB'} ${proposal.title}`}
                  onClick={() =>
                    onOpenAnalytics({
                      sql: proposal.sql!,
                      chartKind: proposal.chartKind,
                      title: proposal.title,
                    })
                  }
                >
                  {zh ? '在本地 DuckDB 绘图 →' : 'Plot in DuckDB →'}
                </Button>
              )}
            </div>
          )
        }

        if (proposal.kind === 'citation') {
          const chipLabel = formatCitationChipText(proposal)
          return (
            <Button
              key={proposal.id}
              type="button"
              className="ba-citation-chip"
              aria-label={`${zh ? '打开知识引文' : 'Open knowledge citation'} ${chipLabel}`}
              onClick={() =>
                onOpenCitation({
                  docId: proposal.docId,
                  relPath: proposal.relPath,
                  heading: proposal.heading,
                  lineStart: proposal.lineStart,
                  lineEnd: proposal.lineEnd,
                })
              }
            >
              <FileText size={13} aria-hidden="true" />
              <span>{chipLabel}</span>
            </Button>
          )
        }

        if (proposal.kind === 'navigate' && proposal.section) {
          return (
            <div key={proposal.id} className="ba-receipt" data-kind="navigate" role="status">
              <span className="ba-receipt-copy">
                <span className="ba-receipt-title">{proposal.title}</span>
              </span>
              <Button
                type="button"
                className="ba-receipt-action"
                aria-label={`${zh ? '定位到对应页面' : 'Locate section'} ${proposal.title}`}
                onClick={() => onNavigateSection(proposal.section!, proposal.highlightSelector)}
              >
                {zh ? '定位到对应页面 →' : 'Locate →'}
              </Button>
            </div>
          )
        }

        return null
      })}
    </div>
  )
}

const DEFAULT_STARTERS = [
  {
    id: 'member-health',
    label: '盘点未绑定账号的 VIP 会员并给出跟进建议',
    labelEn: 'Audit unbound VIP members & follow-up plan',
    prompt: '请帮我盘点当前尚未绑定账号的会员，按等级优先级整理跟进清单，并建议可执行的跟进任务。',
  },
  {
    id: 'revenue-chart',
    label: '用本地 DuckDB 生成各服务预约与营收柱状图',
    labelEn: 'Plot service bookings & revenue in local DuckDB',
    prompt: '请生成一条可在本地 DuckDB 执行的 SQL 查询，统计各服务项目的有效预约数和预估营收，并配置柱状图视图。',
  },
  {
    id: 'policy-citation',
    label: '检索退卡与会籍冻结政策并附知识库引文',
    labelEn: 'Search refund & freeze policy with KB citations',
    prompt: '请检索企业知识库中关于会员退卡、停卡冻结与私教转让的制度条款，并附上精确可点击的知识库引文。',
  },
  {
    id: 'pending-approvals',
    label: '梳理当前待审批队列与高风险变更影响',
    labelEn: 'Summarize pending CSCAP approvals & impact',
    prompt: '请汇总当前所有待审批的高风险变更单，说明各自的影响范围与注意事项，方便我前往审批卡确认。',
  },
] as const

export function BusinessAssistantRail({
  client,
  activeSection,
  selectedEntity = null,
  members,
  employees,
  services,
  appointments,
  tasks,
  approvals,
  activeScenario = null,
  approvalModalOpen = false,
  onCollapse,
  onRefreshWorkspace,
  onOpenApproval,
  onOpenAnalytics,
  onOpenCitation,
  onNavigateSection,
  onToast,
}: BusinessAssistantRailProps) {
  useLocale()
  const zh = getLocale() !== 'en'

  const rail = useRightRailWidth()
  const [resizing, setResizing] = useState(false)
  const [railTab, setRailTab] = useState<'insights' | 'assistant'>('assistant')

  const [sessions, setSessions] = useState<AssistantSessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [sessionTitle, setSessionTitle] = useState<string>('')
  const [runtimeMode, setRuntimeMode] = useState<AssistantRuntimeMode>('fallback')
  const [runtimeModel, setRuntimeModel] = useState<string>('local')
  const [messages, setMessages] = useState<LiveTurnMessage[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historySearch, setHistorySearch] = useState('')

  const [draft, setDraft] = useState('')
  const [mentions, setMentions] = useState<AssistantMention[]>([])
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [activeRunId, setActiveRunId] = useState<string | null>(null)
  const [streamError, setStreamError] = useState('')

  const [dictating, setDictating] = useState(false)
  const [dictationPreview, setDictationPreview] = useState('')
  const dictationAbortRef = useRef<AbortController | null>(null)
  const dictationStopFnRef = useRef<(() => void) | null>(null)

  const [privacySpeechEnabled, setPrivacySpeechEnabled] = useState(false)
  const privacySpeechRef = useRef(false)
  useEffect(() => {
    privacySpeechRef.current = privacySpeechEnabled
    if (!privacySpeechEnabled) stopPrivacySpeechLocally()
  }, [privacySpeechEnabled])

  const [pendingDisambiguation, setPendingDisambiguation] = useState<{
    result: VoiceDisambiguationResult
    baseMentions: AssistantMention[]
    selectedEntities: Record<string, VoiceDisambiguationEntity>
    selectedDates: Record<string, string>
  } | null>(null)

  const [dryRunCommand, setDryRunCommand] = useState<BusinessCommandId>('member.search')
  const [dryRunInput, setDryRunInput] = useState('{}')
  const [dryRunPreview, setDryRunPreview] = useState<BusinessCommandPreviewResponse | null>(null)
  const [dryRunError, setDryRunError] = useState('')
  const [dryRunBusy, setDryRunBusy] = useState(false)

  const streamAbortRef = useRef<AbortController | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const refreshSessions = useCallback(async () => {
    try {
      const res = await client.listAssistantSessions()
      setSessions(res.sessions ?? [])
      if (res.runtimeMode) setRuntimeMode(res.runtimeMode)
      if (res.model) setRuntimeModel(res.model)
    } catch {
      // Sessions endpoint may be unavailable in isolated unit tests; keep rail usable.
    }
  }, [client])

  useEffect(() => {
    void refreshSessions()
  }, [refreshSessions])

  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort()
      dictationAbortRef.current?.abort()
      stopPrivacySpeechLocally()
    }
  }, [])

  useEffect(() => {
    const el = transcriptRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages.length, streaming])

  const loadSession = useCallback(
    async (sessionId: string) => {
      setStreamError('')
      try {
        const detail = await client.getAssistantSession(sessionId)
        setActiveSessionId(detail.session.sessionId)
        setSessionTitle(detail.session.title)
        setRuntimeMode(detail.session.lastMode)
        setMessages(detail.messages ?? [])
        setHistoryOpen(false)
      } catch (reason) {
        setStreamError(errorMessage(reason))
      }
    },
    [client],
  )

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await client.deleteAssistantSession(sessionId)
        setSessions((prev) => prev.filter((item) => item.sessionId !== sessionId))
        if (activeSessionId === sessionId) {
          setActiveSessionId(null)
          setSessionTitle('')
          setMessages([])
        }
      } catch (reason) {
        onToast(errorMessage(reason))
      }
    },
    [activeSessionId, client, onToast],
  )

  const handleNewConversation = useCallback(() => {
    streamAbortRef.current?.abort()
    setStreaming(false)
    setActiveRunId(null)
    setActiveSessionId(null)
    setSessionTitle('')
    setMessages([])
    setStreamError('')
    setMentions([])
  }, [])

  const handleStopStream = useCallback(() => {
    const runId = activeRunId
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    setStreaming(false)
    setActiveRunId(null)
    setMessages((prev) =>
      prev.map((msg) => (msg.streaming ? { ...msg, streaming: false } : msg)),
    )
    if (runId) {
      void client.cancelAssistantRun(runId).catch(() => undefined)
    }
  }, [activeRunId, client])

  const sendPrompt = useCallback(
    async (
      textOverride?: string,
      mentionsOverride?: AssistantMention[],
      options?: { skipDisambiguation?: boolean },
    ) => {
      const content = (textOverride ?? draft).trim()
      const activeMentions = mentionsOverride ?? mentions
      if (!content || streaming) return

      if (!options?.skipDisambiguation) {
        const disambiguation = disambiguateVoiceIntent(content, { members, employees, services })
        const unresolvedEntities = disambiguation.entityDisambiguations.filter(
          (item) => !activeMentions.some((m) => m.name === item.query),
        )
        if (unresolvedEntities.length > 0 || disambiguation.dateDisambiguations.length > 0) {
          setRailTab('assistant')
          setPendingDisambiguation({
            result: {
              ...disambiguation,
              ambiguous: true,
              entityDisambiguations: unresolvedEntities,
            },
            baseMentions: activeMentions,
            selectedEntities: {},
            selectedDates: {},
          })
          return
        }
      }

      setPendingDisambiguation(null)
      setRailTab('assistant')
      setStreamError('')
      setMentionPickerOpen(false)
      if (textOverride === undefined) {
        setDraft('')
        setMentions([])
      }

      const now = Date.now()
      const userMsgId = `local-user-${now}`
      const assistantMsgId = `local-asst-${now}`

      const userTurn: LiveTurnMessage = {
        messageId: userMsgId,
        role: 'user',
        content,
        mode: runtimeMode,
        model: runtimeModel,
        toolCalls: [],
        proposals: [],
        createdAt: now,
      }
      const assistantTurn: LiveTurnMessage = {
        messageId: assistantMsgId,
        role: 'assistant',
        content: '',
        thinking: '',
        mode: runtimeMode,
        model: runtimeModel,
        toolCalls: [],
        proposals: [],
        createdAt: now,
        streaming: true,
        startedAtMs: now,
      }

      setMessages((prev) => [...prev, userTurn, assistantTurn])
      setStreaming(true)

      const controller = new AbortController()
      streamAbortRef.current = controller

      const updateAssistant = (updater: (msg: LiveTurnMessage) => LiveTurnMessage) => {
        setMessages((prev) =>
          prev.map((msg) => (msg.messageId === assistantMsgId ? updater(msg) : msg)),
        )
      }

      try {
        await client.streamAssistant(
          {
            sessionId: activeSessionId,
            message: content,
            activeSection,
            selectedEntity,
            mentions: activeMentions.length > 0 ? activeMentions : undefined,
          },
          {
            onMeta: (meta) => {
              setActiveSessionId(meta.sessionId)
              setActiveRunId(meta.runId)
              setRuntimeMode(meta.mode)
              setRuntimeModel(meta.model)
              if (meta.title) setSessionTitle(meta.title)
              updateAssistant((msg) => ({ ...msg, mode: meta.mode, model: meta.model }))
            },
            onThinking: (evt) => {
              updateAssistant((msg) => ({
                ...msg,
                thinking: `${msg.thinking ?? ''}${evt.delta}`,
              }))
            },
            onToolCall: (evt) => {
              updateAssistant((msg) => {
                const existingIdx = msg.toolCalls.findIndex((item) => item.callId === evt.callId)
                const trace: AssistantToolTrace = {
                  callId: evt.callId,
                  name: evt.name,
                  label: evt.label,
                  riskTier: evt.riskTier,
                  readOnly: evt.readOnly,
                  status: 'running',
                  arguments: evt.arguments ?? {},
                }
                if (existingIdx >= 0) {
                  const next = [...msg.toolCalls]
                  next[existingIdx] = trace
                  return { ...msg, toolCalls: next }
                }
                return { ...msg, toolCalls: [...msg.toolCalls, trace] }
              })
            },
            onToolResult: (evt) => {
              updateAssistant((msg) => ({
                ...msg,
                toolCalls: msg.toolCalls.map((item) =>
                  item.callId === evt.callId
                    ? {
                        ...item,
                        status: evt.ok ? 'done' : 'error',
                        summary: evt.summary ?? item.summary,
                        outputPreview: evt.outputPreview ?? item.outputPreview,
                      }
                    : item,
                ),
              }))
            },
            onProposal: (proposal) => {
              if (proposal.kind === 'refresh') {
                onRefreshWorkspace()
                return
              }
              updateAssistant((msg) => {
                if (msg.proposals.some((item) => item.id === proposal.id)) return msg
                return { ...msg, proposals: [...msg.proposals, proposal] }
              })
            },
            onDelta: (evt) => {
              updateAssistant((msg) => ({
                ...msg,
                content: `${msg.content}${evt.delta}`,
              }))
            },
            onDone: (done) => {
              setActiveSessionId(done.sessionId)
              setRuntimeMode(done.mode)
              setRuntimeModel(done.model)
              const elapsed = Date.now() - now
              if (done.proposals.some((item) => item.kind === 'refresh')) {
                onRefreshWorkspace()
              }
              if (privacySpeechRef.current && done.text) {
                speakPrivacySummaryLocally(done.text, zh ? 'zh-CN' : 'en-US')
              }
              updateAssistant((msg) => ({
                ...msg,
                messageId: done.messageId || msg.messageId,
                content: done.text || msg.content,
                mode: done.mode,
                model: done.model,
                toolCalls: done.toolCalls.length > 0 ? done.toolCalls : msg.toolCalls,
                proposals: done.proposals.length > 0 ? done.proposals : msg.proposals,
                streaming: false,
                durationMs: elapsed,
              }))
            },
            onError: (evt) => {
              setStreamError(evt.message)
              updateAssistant((msg) => ({ ...msg, streaming: false }))
            },
          },
          { signal: controller.signal },
        )
      } catch (reason) {
        if (!controller.signal.aborted) {
          setStreamError(errorMessage(reason))
        }
        updateAssistant((msg) => ({ ...msg, streaming: false }))
      } finally {
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null
        }
        setStreaming(false)
        setActiveRunId(null)
        void refreshSessions()
      }
    },
    [
      activeSection,
      activeSessionId,
      client,
      draft,
      employees,
      members,
      mentions,
      onRefreshWorkspace,
      refreshSessions,
      runtimeMode,
      runtimeModel,
      selectedEntity,
      services,
      streaming,
      zh,
    ],
  )

  const stopDictation = useCallback(() => {
    dictationStopFnRef.current?.()
    dictationStopFnRef.current = null
    dictationAbortRef.current?.abort()
    dictationAbortRef.current = null
    setDictating(false)
    setDictationPreview('')
  }, [])

  const toggleDictation = useCallback(async () => {
    if (dictating) {
      stopDictation()
      return
    }
    const controller = new AbortController()
    dictationAbortRef.current = controller
    setDictating(true)
    setDictationPreview('')
    const lang = zh ? 'zh-CN' : 'en-US'
    try {
      const endFn = await listen(lang, {
        signal: controller.signal,
        update(stable, provisional) {
          if (controller.signal.aborted) return
          const combined = [stable, provisional].filter(Boolean).join(zh ? '' : ' ').trim()
          if (isStopPhrase(provisional) || isStopPhrase(stable)) {
            stopDictation()
            stopPrivacySpeechLocally()
            if (streaming) handleStopStream()
            onToast(t('检测到停止口令，已立即中止语音输入。', 'Stop phrase detected; dictation aborted.'))
            return
          }
          setDictationPreview(combined)
        },
        finish(finalText) {
          if (controller.signal.aborted) return
          const cleaned = finalText.trim()
          setDictating(false)
          setDictationPreview('')
          if (!cleaned || isStopPhrase(cleaned)) return
          setDraft((prev) => (prev.trim() ? `${prev.trim()} ${cleaned}` : cleaned))
          const disambiguation = disambiguateVoiceIntent(cleaned, { members, employees, services })
          if (disambiguation.ambiguous) {
            setPendingDisambiguation({
              result: disambiguation,
              baseMentions: mentions,
              selectedEntities: {},
              selectedDates: {},
            })
          }
        },
        fail() {
          if (controller.signal.aborted) return
          setDictating(false)
          setDictationPreview('')
          onToast(t('麦克风或本机语音模型不可用，请检查权限后重试。', 'Local voice recognition unavailable.'))
        },
      })
      if (!endFn) {
        setDictating(false)
        onToast(t('当前浏览器未启用本机离线语音识别。', 'On-device speech recognition is unavailable.'))
        return
      }
      dictationStopFnRef.current = endFn
    } catch {
      setDictating(false)
      setDictationPreview('')
    }
  }, [dictating, employees, handleStopStream, members, mentions, onToast, services, stopDictation, streaming, zh])

  const disambiguationReady = useMemo(() => {
    if (!pendingDisambiguation) return false
    const entitiesOk = pendingDisambiguation.result.entityDisambiguations.every((item) =>
      Boolean(pendingDisambiguation.selectedEntities[item.query]),
    )
    const datesOk = pendingDisambiguation.result.dateDisambiguations.every((item) =>
      Boolean(pendingDisambiguation.selectedDates[item.phrase]),
    )
    return entitiesOk && datesOk
  }, [pendingDisambiguation])

  function confirmDisambiguationAndSend() {
    if (!pendingDisambiguation || !disambiguationReady) return
    const applied = applyVoiceDisambiguation(pendingDisambiguation.result.transcript, {
      entities: pendingDisambiguation.selectedEntities,
      dates: pendingDisambiguation.selectedDates,
    })
    const mergedMentions: AssistantMention[] = [...pendingDisambiguation.baseMentions]
    for (const chosen of applied.selectedEntities) {
      if (!mergedMentions.some((m) => m.kind === chosen.kind && m.id === chosen.id)) {
        mergedMentions.push({ kind: chosen.kind, id: chosen.id, name: chosen.name })
      }
    }
    setPendingDisambiguation(null)
    setDraft('')
    setMentions([])
    void sendPrompt(applied.text, mergedMentions, { skipDisambiguation: true })
  }

  const allMentionCandidates = useMemo<AssistantMention[]>(() => {
    const list: AssistantMention[] = []
    for (const m of members.slice(0, 20)) {
      list.push({ kind: 'member', id: m.memberId, name: m.name })
    }
    for (const e of employees.slice(0, 12)) {
      list.push({ kind: 'employee', id: e.employeeId, name: e.name })
    }
    for (const s of services.slice(0, 12)) {
      list.push({ kind: 'service', id: s.serviceId, name: s.name })
    }
    return list
  }, [employees, members, services])

  const trailingMentionQuery = useMemo(() => {
    const match = /(?:^|\s)@([^\s@]*)$/.exec(draft)
    return match ? (match[1] ?? '') : null
  }, [draft])

  const filteredMentions = useMemo(() => {
    const attached = new Set(mentions.map((item) => `${item.kind}:${item.id}`))
    const q = (trailingMentionQuery ?? '').trim().toLowerCase()
    return allMentionCandidates
      .filter((item) => !attached.has(`${item.kind}:${item.id}`))
      .filter((item) => !q || item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q))
      .slice(0, 10)
  }, [allMentionCandidates, mentions, trailingMentionQuery])

  const showMentionMenu = (mentionPickerOpen || trailingMentionQuery !== null) && filteredMentions.length > 0

  function handleSelectMention(entity: AssistantMention) {
    if (trailingMentionQuery !== null) {
      setDraft((prev) => prev.replace(/(^|\s)@[^\s@]*$/, '$1'))
    }
    setMentions((prev) =>
      prev.some((item) => item.kind === entity.kind && item.id === entity.id) ? prev : [...prev, entity],
    )
    setMentionPickerOpen(false)
    textareaRef.current?.focus()
  }

  async function handleRunDryPreview() {
    setDryRunBusy(true)
    setDryRunError('')
    try {
      const parsed = JSON.parse(dryRunInput || '{}') as Record<string, unknown>
      const preview = await client.commandPreview(dryRunCommand, parsed)
      setDryRunPreview(preview)
    } catch (reason) {
      setDryRunError(errorMessage(reason))
    } finally {
      setDryRunBusy(false)
    }
  }

  const pendingApprovals = useMemo(
    () => approvals.filter((item) => item.status === 'pending'),
    [approvals],
  )
  const unboundMembers = useMemo(
    () => members.filter((item) => item.accountId === null),
    [members],
  )
  const unassignedMembers = useMemo(
    () => members.filter((item) => item.ownerEmployeeId === null),
    [members],
  )
  const scheduledAppointments = useMemo(
    () => appointments.filter((item) => item.status === 'scheduled'),
    [appointments],
  )
  const openTasks = useMemo(
    () => tasks.filter((item) => item.status === 'open' || item.status === 'in_progress'),
    [tasks],
  )

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((s) => s.title.toLowerCase().includes(q))
  }, [historySearch, sessions])

  const starterPrompts = activeScenario?.starterPrompts?.length
    ? activeScenario.starterPrompts
    : DEFAULT_STARTERS

  const latestAssistant = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === 'assistant') return messages[i]
    }
    return null
  }, [messages])

  const headerStatusLabel = streaming
    ? t('运行中', 'Running')
    : streamError
      ? t('失败', 'Error')
      : latestAssistant
        ? t('已完成', 'Done')
        : null

  return (
    <aside
      className="ba-rail"
      aria-label={t('智能副驾与命令预览', 'Agent Copilot Rail')}
      data-agent-hidden=""
      data-testid="business-assistant-rail"
      style={{ width: `${rail.width}px` }}
    >
      <Separator
        orientation="vertical"
        className="ba-resizer"
        aria-label={t('调整助手侧栏宽度', 'Resize assistant sidebar')}
        aria-valuemin={rail.minWidth}
        aria-valuemax={rail.maxWidth}
        aria-valuenow={rail.width}
        data-resizing={resizing ? 'true' : undefined}
        render={(props) => <div {...props} tabIndex={0} />}
        onPointerDown={(event) => {
          setResizing(true)
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (resizing || event.buttons === 1) {
            rail.setWidth(window.innerWidth - event.clientX)
          }
        }}
        onPointerUp={(event) => {
          setResizing(false)
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture?.(event.pointerId)
          }
        }}
        onPointerCancel={() => setResizing(false)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            rail.setWidth((current) => current + 24)
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            rail.setWidth((current) => current - 24)
          }
        }}
      />

      <Tabs
        className="ba-tabs-root"
        value={railTab}
        onValueChange={(next) => {
          if (next === 'insights' || next === 'assistant') setRailTab(next)
        }}
      >
        <div className="ba-mode-bar">
          <TabsList className="ba-mode-list" aria-label={t('助手侧栏视图切换', 'Assistant rail mode')}>
            <TabsTab value="insights" className="ba-mode-tab">
              <Sparkles size={14} aria-hidden="true" />
              <span>{t('运营洞察', 'Insights')}</span>
            </TabsTab>
            <TabsTab value="assistant" className="ba-mode-tab">
              <Petals size={14} />
              <span>{t('Vivian 助手', 'Assistant')}</span>
              {streaming && <span className="ba-status-dot" data-running="true" aria-hidden="true" />}
            </TabsTab>
          </TabsList>

          <Button
            type="button"
            className="ba-icon-btn"
            aria-label={t('收起智能副驾', 'Collapse Copilot rail')}
            onClick={onCollapse}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </div>

        <TabsPanel value="insights" className="ba-panel" keepMounted>
          <div className="ba-insights-scroll ba-scroll">
            {selectedEntity && (
              <section className="ba-insight-card" data-tone="sky">
                <div className="ba-insight-head">
                  <h4 className="ba-insight-title">
                    <UsersRound size={15} aria-hidden="true" />
                    {t(`当前焦点 · ${selectedEntity.name}`, `Focus · ${selectedEntity.name}`)}
                  </h4>
                  <span className="bc-pill" data-tone="sky">{selectedEntity.id}</span>
                </div>
                <p className="ba-insight-copy">
                  {selectedEntity.kind === 'member'
                    ? t('正在查看该会员档案，可让助手一键汇总近期预约、跟进记录与续费风险。', 'Inspecting member profile. Ask assistant to summarize activity and renewal risk.')
                    : t('正在查看该员工档案，可让助手分析负责会员分布与近期授课排班负荷。', 'Inspecting staff profile. Ask assistant to audit workload and member roster.')}
                </p>
                <div className="ba-insight-actions">
                  <Button
                    type="button"
                    className="ba-analyze-btn"
                    onClick={() =>
                      void sendPrompt(
                        selectedEntity.kind === 'member'
                          ? `请针对会员 ${selectedEntity.name}（${selectedEntity.id}）汇总近期预约、待办任务与跟进建议。`
                          : `请针对员工 ${selectedEntity.name}（${selectedEntity.id}）分析其负责的会员清单与近期排班负荷。`,
                        [{ kind: selectedEntity.kind, id: selectedEntity.id, name: selectedEntity.name }],
                      )
                    }
                  >
                    {t('让助手分析 >', 'Ask assistant >')}
                  </Button>
                </div>
              </section>
            )}

            {pendingApprovals.length > 0 && (
              <section className="ba-insight-card" data-tone="pollen">
                <div className="ba-insight-head">
                  <h4 className="ba-insight-title">
                    <span className="air-pollen-dot" aria-hidden="true" />
                    <Bell size={15} aria-hidden="true" />
                    {t(`待人工审批 (${pendingApprovals.length})`, `Pending Approvals (${pendingApprovals.length})`)}
                  </h4>
                  <span className="bc-pill" data-tone="pollen">CSCAP</span>
                </div>
                <p className="ba-insight-copy">
                  {pendingApprovals[0]?.spokenSummary ||
                    t('存在待确认的高风险操作，助手仅可解说影响，审批必须由本人在隔离审批卡中确认。', 'High-risk mutations await human confirmation in the isolated approval sheet.')}
                </p>
                <div className="ba-insight-actions">
                  <Button
                    type="button"
                    className="ba-receipt-action"
                    onClick={() => onOpenApproval(pendingApprovals[0]!.approvalId)}
                  >
                    {t('前往审批 →', 'Open Approval →')}
                  </Button>
                  <Button
                    type="button"
                    className="ba-analyze-btn"
                    onClick={() =>
                      void sendPrompt('请逐条解读当前待审批队列中的高风险操作，评估影响范围并列出核对要点。')
                    }
                  >
                    {t('让助手分析 >', 'Ask assistant >')}
                  </Button>
                </div>
              </section>
            )}

            <section className="ba-insight-card">
              <div className="ba-insight-head">
                <h4 className="ba-insight-title">
                  <UsersRound size={15} aria-hidden="true" />
                  {t('会员建档与跟进健康度', 'Member Health')}
                </h4>
                <span className="bc-pill" data-tone="sky">{members.length}</span>
              </div>
              <div className="ba-insight-metrics">
                <span className="bc-pill" data-tone={unboundMembers.length > 0 ? 'pollen' : 'leaf'}>
                  {t(`未绑账号 ${unboundMembers.length}`, `Unbound ${unboundMembers.length}`)}
                </span>
                <span className="bc-pill" data-tone={unassignedMembers.length > 0 ? 'pollen' : 'leaf'}>
                  {t(`未分配负责人 ${unassignedMembers.length}`, `Unassigned ${unassignedMembers.length}`)}
                </span>
              </div>
              <p className="ba-insight-copy">
                {t(
                  '识别未绑定登录账号及未分配专属顾问的会员，并可通过本地 DuckDB 分析等级分布。',
                  'Identify unbound or unassigned members and run local DuckDB tier analysis.',
                )}
              </p>
              <div className="ba-insight-actions">
                <Button
                  type="button"
                  className="ba-analyze-btn"
                  onClick={() =>
                    void sendPrompt('请分析当前未绑定账号与未分配负责人的会员名单，给出优先分配建议并附分析 SQL。')
                  }
                >
                  {t('让助手分析 >', 'Ask assistant >')}
                </Button>
              </div>
            </section>

            <section className="ba-insight-card">
              <div className="ba-insight-head">
                <h4 className="ba-insight-title">
                  <CalendarDays size={15} aria-hidden="true" />
                  {t('预约排班与团队待办', 'Schedule & Open Tasks')}
                </h4>
                <span className="bc-pill">{t(`${scheduledAppointments.length} 预约`, `${scheduledAppointments.length} booked`)}</span>
              </div>
              <div className="ba-insight-metrics">
                <span className="bc-pill" data-tone="sky">
                  {t(`${services.length} 项服务`, `${services.length} services`)}
                </span>
                <span className="bc-pill" data-tone={openTasks.length > 0 ? 'pollen' : 'leaf'}>
                  {t(`${openTasks.length} 项待办任务`, `${openTasks.length} open tasks`)}
                </span>
              </div>
              <div className="ba-insight-actions">
                <Button
                  type="button"
                  className="ba-analyze-btn"
                  onClick={() =>
                    void sendPrompt('请盘点当前预约排班与未完成任务负载，标出需要优先跟进的课程或客户。')
                  }
                >
                  {t('让助手分析 >', 'Ask assistant >')}
                </Button>
              </div>
            </section>

            <section className="ba-insight-card">
              <div className="ba-insight-head">
                <h4 className="ba-insight-title">
                  <BookOpen size={15} aria-hidden="true" />
                  {t('知识制度与端侧报表快捷入口', 'Knowledge & Local SQL')}
                </h4>
              </div>
              <p className="ba-insight-copy">
                {t(
                  '助手支持检索 FTS5 制度引文，并可直接向本地 DuckDB-Wasm 发送只读分析查询。',
                  'Search FTS5 citations or hand off read-only SQL straight to local DuckDB-Wasm.',
                )}
              </p>
              <div className="ba-insight-actions">
                <Button
                  type="button"
                  className="ba-analyze-btn"
                  onClick={() =>
                    void sendPrompt('请检索企业知识库里的退卡与服务标准，并准备一份服务预估营收分析查询。')
                  }
                >
                  {t('让助手分析 >', 'Ask assistant >')}
                </Button>
              </div>
            </section>

            <Collapsible className="ba-dryrun-box">
              <CollapsibleTrigger className="ba-dryrun-trigger" aria-label={t('展开高级只读命令预演', 'Toggle advanced JSON command preview')}>
                <span>{t('高级命令预演 (JSON)', 'Advanced Dry-Run (JSON)')}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="ba-dryrun-body">
                  <Field className="bc-field">
                    <FieldLabel>{t('预演命令', 'Preview command')}</FieldLabel>
                    <Select
                      items={[
                        { value: 'member.search', label: 'member.search' },
                        { value: 'employee.search', label: 'employee.search' },
                        { value: 'member.batch_assign', label: 'member.batch_assign' },
                        { value: 'template.install', label: 'template.install' },
                      ]}
                      value={dryRunCommand}
                      onValueChange={(value) => {
                        if (value) setDryRunCommand(value as BusinessCommandId)
                      }}
                    >
                      <SelectTrigger className="bc-select-trigger">
                        <SelectValue />
                        <ChevronDown size={14} aria-hidden="true" />
                      </SelectTrigger>
                      <SelectContent className="bc-select-content">
                        {(['member.search', 'employee.search', 'member.batch_assign', 'template.install'] as const).map((cmd) => (
                          <SelectItem key={cmd} value={cmd} className="bc-select-item">
                            {cmd}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field className="bc-field">
                    <FieldLabel>{t('预演参数（JSON）', 'Preview input JSON')}</FieldLabel>
                    <Textarea rows={3} value={dryRunInput} onValueChange={setDryRunInput} />
                  </Field>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    disabled={dryRunBusy}
                    onClick={() => void handleRunDryPreview()}
                  >
                    {dryRunBusy ? t('正在预演…', 'Previewing…') : t('运行只读预演', 'Run Dry-Run Preview')}
                  </Button>
                  {dryRunError && <div className="bc-alert" role="alert">{dryRunError}</div>}
                  {dryRunPreview && (
                    <div className="bc-card" style={{ padding: '12px' }}>
                      <div style={{ display: 'flex', gap: '6px', marginBottom: '6px' }}>
                        <span className="bc-pill" data-tone="sky">{dryRunPreview.effectiveRiskTier}</span>
                        <span className="bc-pill">{t(`影响 ${dryRunPreview.affectedCount} 项`, `${dryRunPreview.affectedCount} affected`)}</span>
                      </div>
                      <div style={{ fontSize: '12.5px', color: 'var(--bc-ink-2)' }}>{dryRunPreview.spokenSummary}</div>
                    </div>
                  )}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </TabsPanel>

        <TabsPanel value="assistant" className="ba-panel" keepMounted>
          <header className="ba-session-header">
            <div className="ba-session-meta">
              <span className="ba-session-title" data-testid="ba-session-title">
                {sessionTitle || t('Vivian 运营助手', 'Vivian Assistant')}
              </span>
              {headerStatusLabel && (
                <span
                  className="bc-pill"
                  role="status"
                  data-tone={streaming ? 'sky' : streamError ? 'rose' : 'leaf'}
                >
                  {headerStatusLabel}
                </span>
              )}
              <span
                className="bc-pill"
                data-tone={runtimeMode === 'llm' ? 'sky' : 'pollen'}
                title={runtimeModel}
              >
                {runtimeMode === 'llm' ? 'LLM' : t('本地引擎', 'Local')}
              </span>
            </div>

            <div className="ba-session-actions">
              <Button
                type="button"
                className="ba-icon-btn"
                data-active={privacySpeechEnabled ? 'true' : undefined}
                aria-pressed={privacySpeechEnabled}
                aria-label={
                  privacySpeechEnabled
                    ? t('隐私播报已开启，点击静音', 'Privacy readout on; click to mute')
                    : t('隐私播报已静音，点击开启', 'Privacy readout muted; click to enable')
                }
                title={
                  privacySpeechEnabled
                    ? t('隐私播报（仅本机脱敏朗读）', 'Privacy TTS active (on-device redacted)')
                    : t('静音（隐私播报默认关闭）', 'Muted (privacy TTS off by default)')
                }
                onClick={() => setPrivacySpeechEnabled((prev) => !prev)}
              >
                <Headphones size={15} aria-hidden="true" />
              </Button>

              <Button
                type="button"
                className="ba-icon-btn"
                aria-label={t('新对话', 'New conversation')}
                title={t('新对话', 'New conversation')}
                onClick={handleNewConversation}
              >
                <SquarePen size={15} aria-hidden="true" />
              </Button>

              <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      className="ba-icon-btn"
                      aria-label={t('会话历史', 'Session history')}
                      title={t('会话历史', 'Session history')}
                    />
                  }
                >
                  <Clock3 size={15} aria-hidden="true" />
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  sideOffset={8}
                  className="ba-history-popover"
                  data-agent-hidden=""
                >
                  <div className="ba-history-head">
                    <PopoverTitle>{t('会话历史', 'Session History')}</PopoverTitle>
                    <span className="bc-pill">{sessions.length}</span>
                  </div>

                  <div className="ba-history-search">
                    <Search size={13} aria-hidden="true" />
                    <Input
                      aria-label={t('搜索历史会话', 'Search session history')}
                      value={historySearch}
                      onValueChange={setHistorySearch}
                      placeholder={t('筛选会话标题…', 'Filter sessions…')}
                    />
                  </div>

                  {filteredHistory.length === 0 ? (
                    <p className="vb-muted" style={{ margin: '8px 0', fontSize: '12.5px', textAlign: 'center' }}>
                      {t('暂无历史会话', 'No sessions yet.')}
                    </p>
                  ) : (
                    <ul className="ba-history-list ba-scroll">
                      {filteredHistory.map((item) => {
                        const selected = item.sessionId === activeSessionId
                        return (
                          <li key={item.sessionId} className="ba-history-row" data-selected={selected ? 'true' : undefined}>
                            <Button
                              type="button"
                              className="ba-history-select"
                              aria-label={`${t('加载会话', 'Open session')} ${item.title}`}
                              onClick={() => void loadSession(item.sessionId)}
                            >
                              <span className="ba-history-select-title">{item.title}</span>
                              <span className="ba-history-select-sub">
                                {`${item.messageCount} ${t('条', 'msgs')} · ${formatRelativeTime(item.updatedAt, zh)}`}
                              </span>
                            </Button>
                            <Button
                              type="button"
                              className="ba-icon-btn"
                              aria-label={`${t('删除会话', 'Delete session')} ${item.title}`}
                              onClick={() => void handleDeleteSession(item.sessionId)}
                            >
                              <X size={13} aria-hidden="true" />
                            </Button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </PopoverContent>
              </Popover>
            </div>
          </header>

          <div ref={transcriptRef} className="ba-transcript ba-scroll" data-testid="ba-transcript">
            {messages.length === 0 ? (
              <div className="ba-empty-state">
                <div className="ba-empty-hero">
                  <div className="ba-empty-emblem">
                    <Petals size={20} />
                  </div>
                  <div>
                    <h4>{t('Vivian 业务运营助手', 'Vivian Operations Assistant')}</h4>
                    <p>
                      {t(
                        '实时协同分析会员、排班、知识引文与本地 DuckDB 报表；高风险变更仅发起审批单，由您亲自确认。',
                        'Collaborates across members, schedules, KB citations, and local DuckDB; never confirms CSCAP approvals.',
                      )}
                    </p>
                  </div>
                </div>

                <div className="ba-starters" role="group" aria-label={t('推荐快捷问题', 'Starter prompts')}>
                  {starterPrompts.map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      className="ba-starter-chip"
                      disabled={streaming}
                      onClick={() => void sendPrompt(item.prompt)}
                    >
                      <span>{zh ? item.label : item.labelEn}</span>
                      <ArrowRight size={14} aria-hidden="true" />
                    </Button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <div key={msg.messageId} className="ba-turn" data-role="user">
                      <div className="ba-user-bubble">{msg.content}</div>
                    </div>
                  )
                }

                const isTurnStreaming = Boolean(msg.streaming)
                const waitingForProse = isTurnStreaming && !msg.content.trim()
                const activeRunningTool = msg.toolCalls.find((item) => item.status === 'running')
                const waitingLabel = activeRunningTool
                  ? (zh ? `正在${activeRunningTool.label}…` : `Running ${activeRunningTool.label}…`)
                  : msg.thinking
                    ? (zh ? '正在整理分析结论…' : 'Synthesizing answer…')
                    : (zh ? '正在连接 Vivian 助手…' : 'Connecting to Vivian…')

                return (
                  <div key={msg.messageId} className="ba-turn" data-role="assistant">
                    <WorkProcessBlock
                      thinking={msg.thinking}
                      toolCalls={msg.toolCalls}
                      streaming={isTurnStreaming}
                      startedAtMs={msg.startedAtMs}
                      durationMs={msg.durationMs}
                      zh={zh}
                    />

                    {waitingForProse && (
                      <AssistantWaitingLine
                        label={waitingLabel}
                        startedAtMs={msg.startedAtMs}
                        zh={zh}
                      />
                    )}

                    {msg.content.trim().length > 0 && (
                      <div className="ba-assistant-prose" aria-live="polite" aria-busy={isTurnStreaming}>
                        <Markdown
                          remarkPlugins={[gfm]}
                          components={{
                            img: ({ alt }) => <span>{alt}</span>,
                            a: ({ href, children }) =>
                              href?.startsWith('https://') ? (
                                <a href={href} target="_blank" rel="noreferrer">
                                  {children}
                                </a>
                              ) : (
                                <span>{children}</span>
                              ),
                          }}
                        >
                          {msg.content}
                        </Markdown>
                      </div>
                    )}

                    <ProposalReceiptList
                      proposals={msg.proposals}
                      onOpenApproval={onOpenApproval}
                      onOpenAnalytics={onOpenAnalytics}
                      onOpenCitation={onOpenCitation}
                      onNavigateSection={onNavigateSection}
                      zh={zh}
                    />
                  </div>
                )
              })
            )}

            {streamError && (
              <div className="bc-alert" role="alert">
                {streamError}
              </div>
            )}
          </div>

          <div className="ba-composer-seat">
            {pendingDisambiguation && (
              <div
                className="bc-card"
                role="region"
                aria-label={t('语音消歧确认卡', 'Voice disambiguation confirmation card')}
                data-testid="ba-disambiguation-card"
                style={{ padding: '12px 14px', display: 'grid', gap: '10px', borderRadius: '18px' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <div style={{ display: 'grid', gap: '2px' }}>
                    <strong style={{ fontSize: '13.5px', fontWeight: 500 }}>
                      {t('语音消歧确认卡', 'Voice Disambiguation')}
                    </strong>
                    <span style={{ fontSize: '12px', color: 'var(--bc-ink-2)' }}>
                      {t('检测到同音对象或模糊时段，请点选精确目标后再发送', 'Confirm exact entity or time slot before sending')}
                    </span>
                  </div>
                  <Button
                    type="button"
                    className="ba-icon-btn"
                    aria-label={t('关闭语音消歧确认卡', 'Dismiss voice disambiguation card')}
                    onClick={() => setPendingDisambiguation(null)}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </div>

                {pendingDisambiguation.result.entityDisambiguations.map((group) => (
                  <div key={group.query} style={{ display: 'grid', gap: '6px' }}>
                    <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--bc-ink-2)' }}>
                      {t(`「${group.query}」指哪一位？`, `Which match for "${group.query}"?`)}
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {group.candidates.map((cand) => {
                        const selected =
                          pendingDisambiguation.selectedEntities[group.query]?.id === cand.id &&
                          pendingDisambiguation.selectedEntities[group.query]?.kind === cand.kind
                        return (
                          <Button
                            key={`${cand.kind}:${cand.id}`}
                            type="button"
                            className={selected ? 'bc-btn-primary' : 'bc-btn-petal'}
                            style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                            aria-pressed={selected}
                            aria-label={`${t('选择候选', 'Select candidate')} ${cand.name} (${cand.id})`}
                            onClick={() =>
                              setPendingDisambiguation((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      selectedEntities: {
                                        ...prev.selectedEntities,
                                        [group.query]: cand,
                                      },
                                    }
                                  : null,
                              )
                            }
                          >
                            <span>{cand.name}</span>
                            <span className="bc-pill" data-tone={cand.matchReason === 'exact' ? 'leaf' : 'pollen'}>
                              {cand.matchReason === 'exact'
                                ? t('精确', 'Exact')
                                : cand.matchReason === 'homophone'
                                  ? t('同音', 'Homophone')
                                  : t('相近', 'Fuzzy')}
                            </span>
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                ))}

                {pendingDisambiguation.result.dateDisambiguations.map((group) => (
                  <div key={group.phrase} style={{ display: 'grid', gap: '6px' }}>
                    <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--bc-ink-2)' }}>
                      {t(`「${group.phrase}」请选择具体时段：`, `Pick exact slot for "${group.phrase}":`)}
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {group.slots.map((slot) => {
                        const selected = pendingDisambiguation.selectedDates[group.phrase] === slot
                        return (
                          <Button
                            key={slot}
                            type="button"
                            className={selected ? 'bc-btn-primary' : 'bc-btn-petal'}
                            style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                            aria-pressed={selected}
                            aria-label={`${t('选择时段', 'Select slot')} ${slot}`}
                            onClick={() =>
                              setPendingDisambiguation((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      selectedDates: {
                                        ...prev.selectedDates,
                                        [group.phrase]: slot,
                                      },
                                    }
                                  : null,
                              )
                            }
                          >
                            {slot}
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                ))}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                  <Button
                    type="button"
                    className="bc-btn-ghost"
                    style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                    onClick={() => setPendingDisambiguation(null)}
                  >
                    {t('取消发送', 'Cancel')}
                  </Button>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    style={{ minHeight: '32px', padding: '0 14px', fontSize: '12.5px' }}
                    disabled={!disambiguationReady}
                    onClick={confirmDisambiguationAndSend}
                  >
                    {t('确认消歧并发送', 'Confirm & Send')}
                  </Button>
                </div>
              </div>
            )}

            {showMentionMenu && (
              <div className="ba-mention-menu ba-scroll" data-testid="ba-mention-menu">
                <div className="ba-mention-menu-head">
                  <span>{t('引用实时业务实体 (@会员 / @员工 / @服务)', 'Mention live entity (@member / @staff / @service)')}</span>
                  <Button
                    type="button"
                    className="ba-icon-btn"
                    aria-label={t('关闭实体引用列表', 'Close mention picker')}
                    onClick={() => setMentionPickerOpen(false)}
                  >
                    <X size={13} aria-hidden="true" />
                  </Button>
                </div>
                {filteredMentions.map((entity) => (
                  <Button
                    key={`${entity.kind}:${entity.id}`}
                    type="button"
                    className="ba-mention-option"
                    aria-label={`${t('引用', 'Mention')} @${entity.name}`}
                    onClick={() => handleSelectMention(entity)}
                  >
                    <AtSign size={13} aria-hidden="true" />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {entity.name}
                    </span>
                    <span className="bc-pill" data-tone="sky">
                      {entity.kind === 'member'
                        ? t('会员', 'Member')
                        : entity.kind === 'employee'
                          ? t('员工', 'Staff')
                          : t('服务', 'Service')}
                    </span>
                  </Button>
                ))}
              </div>
            )}

            {dictating && (
              <div className="ba-dictation-banner" role="status">
                <span>
                  {dictationPreview || t('正在本地语音听写… 说「停止」可立即中断', 'Listening locally… say "stop" to abort')}
                </span>
                <Button
                  type="button"
                  className="ba-icon-btn"
                  aria-label={t('结束本地听写', 'Stop local dictation')}
                  onClick={stopDictation}
                >
                  <Square size={12} aria-hidden="true" />
                </Button>
              </div>
            )}

            <form
              className="ba-composer-card"
              onSubmit={(event) => {
                event.preventDefault()
                void sendPrompt()
              }}
            >
              {mentions.length > 0 && (
                <div className="ba-mention-chips" data-testid="ba-mention-chips">
                  {mentions.map((item) => (
                    <span key={`${item.kind}:${item.id}`} className="ba-mention-chip">
                      <span>@{item.name}</span>
                      <Button
                        type="button"
                        className="ba-mention-chip-remove"
                        aria-label={`${t('移除引用', 'Remove mention')} ${item.name}`}
                        onClick={() =>
                          setMentions((prev) =>
                            prev.filter((m) => !(m.kind === item.kind && m.id === item.id)),
                          )
                        }
                      >
                        <X size={11} aria-hidden="true" />
                      </Button>
                    </span>
                  ))}
                </div>
              )}

              <Field>
                <FieldLabel className="vb-chat-sr">{t('向 Vivian 助手提问', 'Ask Vivian assistant')}</FieldLabel>
                <Textarea
                  ref={textareaRef}
                  className="ba-composer-textarea ba-scroll"
                  rows={2}
                  value={draft}
                  onValueChange={setDraft}
                  placeholder={t(
                    '询问会员、预约、知识库或 DuckDB 分析，输入 @ 引用对象（Enter 发送）…',
                    'Ask about members, bookings, KB or SQL, type @ to mention (Enter to send)…',
                  )}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && mentionPickerOpen) {
                      event.preventDefault()
                      setMentionPickerOpen(false)
                      return
                    }
                    // Guard IME composition (including WebKit keyCode 229) before submitting on Enter.
                    if (event.key !== 'Enter' || event.shiftKey) return
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    event.preventDefault()
                    if (!streaming && draft.trim()) {
                      void sendPrompt()
                    }
                  }}
                />
              </Field>

              <div className="ba-composer-toolbar">
                <div className="ba-composer-tools">
                  <Button
                    type="button"
                    className="ba-icon-btn"
                    data-active={mentionPickerOpen ? 'true' : undefined}
                    aria-label={t('插入 @ 实体引用', 'Insert @ entity mention')}
                    aria-pressed={mentionPickerOpen}
                    onClick={() => setMentionPickerOpen((prev) => !prev)}
                  >
                    <AtSign size={15} aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    className="ba-icon-btn"
                    data-active={dictating ? 'true' : undefined}
                    aria-label={dictating ? t('停止语音输入', 'Stop voice dictation') : t('本机语音听写', 'Local voice dictation')}
                    aria-pressed={dictating}
                    onClick={() => void toggleDictation()}
                  >
                    <Mic size={15} aria-hidden="true" />
                  </Button>
                </div>

                {streaming ? (
                  <Button
                    type="button"
                    className="ba-stop-btn"
                    aria-label={t('停止生成', 'Stop generation')}
                    onClick={handleStopStream}
                  >
                    <Square size={12} aria-hidden="true" />
                    <span>{t('停止', 'Stop')}</span>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    className={approvalModalOpen ? 'ba-send-btn' : 'ba-send-btn air-dew'}
                    disabled={!draft.trim()}
                    aria-label={t('发送给 Vivian 助手', 'Send to Vivian assistant')}
                  >
                    <ArrowUp size={15} aria-hidden="true" />
                    <span>{t('发送', 'Send')}</span>
                  </Button>
                )}
              </div>
            </form>
          </div>
        </TabsPanel>
      </Tabs>
    </aside>
  )
}
