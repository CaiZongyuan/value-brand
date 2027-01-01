'use client'

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createAgent } from '@ui-sdk/react/agent'
import { Button } from '@ui-sdk/react/button'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '@ui-sdk/react/drawer'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Textarea } from '@ui-sdk/react/textarea'
import type { ViewProps } from '../../packages/contracts'
import type {
  AgentTokenMaxRiskTier,
  AgentTokenRecord,
  ApprovalIntentView,
  ApprovalKeyRecord,
  BusinessAppointment,
  BusinessAuditLogEntry,
  BusinessCommandId,
  BusinessDescribe,
  BusinessEmployee,
  BusinessMember,
  BusinessService,
  BusinessTask,
  BusinessTaskPriority,
  BusinessTemplateId,
  ScenarioCatalogResponse,
} from '../../packages/contracts/business'
import {
  createBusinessClient,
  loadStoredApprovalKey,
  type StoredApprovalKey,
} from '../../packages/client-runtime/business'
import { FiolyDataTable, stableRowLabel, type FiolyColumn } from '../../packages/ui/DataTable'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import {
  Bell,
  BookOpen,
  CalendarDays,
  CalendarPlus,
  Check,
  ChevronDown,
  Clock3,
  FileText,
  LayoutDashboard,
  ListChecks,
  PencilLine,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  UserRound,
  UserRoundPlus,
  UsersRound,
  Workflow,
  X,
} from '../../packages/ui/icons'
import type { InjectedAnalyticsQuery } from './AnalyticsStudio'
import { BusinessApprovalSheet } from './BusinessApprovalSheet'
import { BusinessAssistantRail } from './BusinessAssistantRail'
import { BusinessCsvImport } from './BusinessCsvImport'
import { BusinessScenarioDialog } from './BusinessScenarioDialog'
import type { KnowledgeFocusTarget } from './KnowledgeCenter'
import { errorMessage } from './ui'
import './business-console.css'

const LazyConnectedAnalyticsStudio = lazy(async () => ({
  default: (await import('./BusinessExtensions')).ConnectedAnalyticsStudio,
}))

const LazyConnectedKnowledgeCenter = lazy(async () => ({
  default: (await import('./BusinessExtensions')).ConnectedKnowledgeCenter,
}))

const LazyBusinessStudioTabs = lazy(async () => ({
  default: (await import('./BusinessStudioTabs')).BusinessStudioTabs,
}))

type SectionId =
  | 'overview'
  | 'employees'
  | 'members'
  | 'services'
  | 'tasks'
  | 'studio'
  | 'analytics'
  | 'knowledge'
  | 'approvals'
  | 'audit'
  | 'settings'

type DetailTarget =
  | { kind: 'member'; entity: BusinessMember }
  | { kind: 'employee'; entity: BusinessEmployee }

// Enforce beta.26 safety invariant: never allow createAgent to auto-bypass data-agent-confirm.
export function createGuardedBusinessAgent(options?: Parameters<typeof createAgent>[0]) {
  const customAllow = options?.allow
  return createAgent({
    ...options,
    allow: (step, ctx) => {
      if (step.confirm) return false
      return customAllow ? customAllow(step, ctx) : true
    },
  })
}

function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '—'
  const ms = ts < 1e12 ? ts * 1000 : ts
  try {
    return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
  } catch {
    return new Date(ms).toISOString()
  }
}

function formatPrice(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`
}

function statusTone(status: string): 'leaf' | 'sky' | 'pollen' | 'rose' | undefined {
  if (status === 'active' || status === 'completed' || status === 'executed' || status === 'consumed') return 'leaf'
  if (status === 'scheduled' || status === 'in_progress' || status === 'open') return 'sky'
  if (status === 'paused' || status === 'pending') return 'pollen'
  if (status === 'cancelled' || status === 'expired' || status === 'archived' || status === 'no_show' || status === 'failed') return 'rose'
  return undefined
}

export type BusinessConsoleProps = {
  view: ViewProps
  instanceId?: string
}

const VALID_SECTIONS: ReadonlySet<SectionId> = new Set([
  'overview',
  'employees',
  'members',
  'services',
  'tasks',
  'studio',
  'analytics',
  'knowledge',
  'approvals',
  'audit',
  'settings',
])

export function BusinessConsole({ view, instanceId = 'default' }: BusinessConsoleProps) {
  useLocale()
  const client = useMemo(() => createBusinessClient(view.api), [view.api])
  const scopeKey = useMemo(() => `${instanceId}:${view.user.id}`, [instanceId, view.user.id])

  const [section, setSection] = useState<SectionId>('overview')
  const [copilotOpen, setCopilotOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1200 : false,
  )
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  const [describe, setDescribe] = useState<BusinessDescribe | null>(null)
  const [scenarioCatalog, setScenarioCatalog] = useState<ScenarioCatalogResponse | null>(null)
  const [scenarioDialogOpen, setScenarioDialogOpen] = useState(false)
  const [injectedAnalyticsQuery, setInjectedAnalyticsQuery] = useState<InjectedAnalyticsQuery | null>(null)
  const [focusedKnowledgeDoc, setFocusedKnowledgeDoc] = useState<KnowledgeFocusTarget | null>(null)
  const [highlightedSection, setHighlightedSection] = useState<SectionId | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const consoleRootRef = useRef<HTMLDivElement | null>(null)
  const [employees, setEmployees] = useState<BusinessEmployee[]>([])
  const [members, setMembers] = useState<BusinessMember[]>([])
  const [services, setServices] = useState<BusinessService[]>([])
  const [appointments, setAppointments] = useState<BusinessAppointment[]>([])
  const [tasks, setTasks] = useState<BusinessTask[]>([])
  const [approvals, setApprovals] = useState<ApprovalIntentView[]>([])
  const [audit, setAudit] = useState<BusinessAuditLogEntry[]>([])
  const [approvalKeys, setApprovalKeys] = useState<ApprovalKeyRecord[]>([])
  const [agentTokens, setAgentTokens] = useState<AgentTokenRecord[]>([])
  const [localDeviceKey, setLocalDeviceKey] = useState<StoredApprovalKey | null>(null)

  const [activeApprovalId, setActiveApprovalId] = useState<string | null>(null)
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(null)
  const [csvOpen, setCsvOpen] = useState(false)

  const [memberModal, setMemberModal] = useState<{ mode: 'create' | 'edit'; member?: BusinessMember } | null>(null)
  const [employeeModal, setEmployeeModal] = useState<{ mode: 'create' | 'edit'; employee?: BusinessEmployee } | null>(null)
  const [serviceModalOpen, setServiceModalOpen] = useState(false)
  const [appointmentModalOpen, setAppointmentModalOpen] = useState(false)
  const [taskModalOpen, setTaskModalOpen] = useState(false)

  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([])
  const [batchOwnerId, setBatchOwnerId] = useState<string | null>(null)

  const [mName, setMName] = useState('')
  const [mPhone, setMPhone] = useState('')
  const [mEmail, setMEmail] = useState('')
  const [mTier, setMTier] = useState('standard')
  const [mOwnerId, setMOwnerId] = useState<string>('__none')
  const [mUnbound, setMUnbound] = useState(true)
  const [mAccountId, setMAccountId] = useState('')
  const [mNotes, setMNotes] = useState('')
  const [mError, setMError] = useState('')
  const [mBusy, setMBusy] = useState(false)

  const [eName, setEName] = useState('')
  const [eRole, setERole] = useState('coach')
  const [ePhone, setEPhone] = useState('')
  const [eEmail, setEEmail] = useState('')
  const [eUnbound, setEUnbound] = useState(true)
  const [eAccountId, setEAccountId] = useState('')
  const [eError, setEError] = useState('')
  const [eBusy, setEBusy] = useState(false)

  const [sName, setSName] = useState('')
  const [sNameEn, setSNameEn] = useState('')
  const [sMinutes, setSMinutes] = useState('60')
  const [sCapacity, setSCapacity] = useState('1')
  const [sPriceYuan, setSPriceYuan] = useState('299')
  const [sDesc, setSDesc] = useState('')
  const [sError, setSError] = useState('')
  const [sBusy, setSBusy] = useState(false)

  const [aServiceId, setAServiceId] = useState<string | null>(null)
  const [aMemberId, setAMemberId] = useState<string | null>(null)
  const [aCoachId, setACoachId] = useState<string | null>(null)
  const [aStart, setAStart] = useState('2027-01-02T10:00')
  const [aDurationMin, setADurationMin] = useState('60')
  const [aSeats, setASeats] = useState('1')
  const [aNotes, setANotes] = useState('')
  const [aError, setAError] = useState('')
  const [aBusy, setABusy] = useState(false)

  const [tTitle, setTTitle] = useState('')
  const [tDesc, setTDesc] = useState('')
  const [tPriority, setTPriority] = useState<BusinessTaskPriority>('normal')
  const [tAssigneeId, setTAssigneeId] = useState<string>('__none')
  const [tMemberId, setTMemberId] = useState<string>('__none')
  const [tError, setTError] = useState('')
  const [tBusy, setTBusy] = useState(false)

  const [keyLabel, setKeyLabel] = useState('')
  const [keyBusy, setKeyBusy] = useState(false)
  const [tokenLabel, setTokenLabel] = useState('')
  const [tokenMaxRisk, setTokenMaxRisk] = useState<AgentTokenMaxRiskTier>('R1')
  const [tokenBusy, setTokenBusy] = useState(false)
  const [freshToken, setFreshToken] = useState<string | null>(null)
  const [settingsError, setSettingsError] = useState('')

  const refreshAll = useCallback(() => {
    setReloadTick((n) => n + 1)
  }, [])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  const triggerHighlightPulse = useCallback((targetSection: SectionId, highlightSelector?: string) => {
    if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightedSection(targetSection)
    let matchedEl: HTMLElement | null = null
    if (highlightSelector && consoleRootRef.current) {
      try {
        matchedEl = consoleRootRef.current.querySelector<HTMLElement>(highlightSelector)
        if (matchedEl) {
          matchedEl.setAttribute('data-agent-highlight', 'true')
          matchedEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
        }
      } catch {
        matchedEl = null
      }
    }
    if (typeof window !== 'undefined') {
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedSection(null)
        matchedEl?.removeAttribute('data-agent-highlight')
        highlightTimerRef.current = null
      }, 1800)
    }
  }, [])

  const handleNavigateFromAssistant = useCallback(
    (rawSection: string, highlightSelector?: string) => {
      const target = (VALID_SECTIONS.has(rawSection as SectionId) ? rawSection : 'overview') as SectionId
      setSection(target)
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => triggerHighlightPulse(target, highlightSelector))
      } else {
        triggerHighlightPulse(target, highlightSelector)
      }
    },
    [triggerHighlightPulse],
  )

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError('')
    Promise.all([
      client.describe(),
      client.listEmployees(),
      client.listMembers(),
      client.listServices(),
      client.listAppointments(),
      client.listTasks(),
      client.listApprovals(),
      client.listAudit(),
      client.listApprovalKeys().catch(() => [] as ApprovalKeyRecord[]),
      client.listAgentTokens().catch(() => [] as AgentTokenRecord[]),
      loadStoredApprovalKey(scopeKey),
      client.listScenarios().catch(() => null),
    ])
      .then(
        ([
          desc,
          empRows,
          memRows,
          svcRows,
          apptRows,
          taskRows,
          apprRows,
          auditRows,
          keyRows,
          tokenRows,
          storedKey,
          scenariosRes,
        ]) => {
          if (!active) return
          setDescribe(desc)
          setEmployees(empRows)
          setMembers(memRows)
          setServices(svcRows)
          setAppointments(apptRows)
          setTasks(taskRows)
          setApprovals(apprRows)
          setAudit(auditRows)
          setApprovalKeys(keyRows)
          setAgentTokens(tokenRows)
          setLocalDeviceKey(storedKey)
          if (scenariosRes) setScenarioCatalog(scenariosRes)
          setDetailTarget((prev) => {
            if (!prev) return null
            if (prev.kind === 'member') {
              const updated = memRows.find((row) => row.memberId === prev.entity.memberId)
              return updated ? { kind: 'member', entity: updated } : null
            }
            const updated = empRows.find((row) => row.employeeId === prev.entity.employeeId)
            return updated ? { kind: 'employee', entity: updated } : null
          })
        },
      )
      .catch((reason) => {
        if (!active) return
        setLoadError(errorMessage(reason))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [client, scopeKey, reloadTick, view.revision])

  const employeeNameById = useMemo(
    () => new Map(employees.map((item) => [item.employeeId, item.name])),
    [employees],
  )
  const memberNameById = useMemo(
    () => new Map(members.map((item) => [item.memberId, item.name])),
    [members],
  )
  const serviceNameById = useMemo(
    () => new Map(services.map((item) => [item.serviceId, item.name])),
    [services],
  )

  const pendingApprovals = useMemo(
    () => approvals.filter((item) => item.status === 'pending'),
    [approvals],
  )
  const activeMemberCount = useMemo(
    () => members.filter((item) => item.status === 'active').length,
    [members],
  )
  const unboundMemberCount = useMemo(
    () => members.filter((item) => item.accountId === null).length,
    [members],
  )
  const openTaskCount = useMemo(
    () => tasks.filter((item) => item.status === 'open' || item.status === 'in_progress').length,
    [tasks],
  )
  const activeScenario = useMemo(
    () =>
      scenarioCatalog?.packs.find((pack) => pack.packId === scenarioCatalog.activePackId) ?? null,
    [scenarioCatalog],
  )
  const selectedEntityForAssistant = useMemo(() => {
    if (!detailTarget) return null
    return detailTarget.kind === 'member'
      ? { kind: 'member' as const, id: detailTarget.entity.memberId, name: detailTarget.entity.name }
      : { kind: 'employee' as const, id: detailTarget.entity.employeeId, name: detailTarget.entity.name }
  }, [detailTarget])
  const needsTemplateInstall = describe !== null && describe.installs.length === 0

  async function runCommand(
    commandId: BusinessCommandId,
    input: Record<string, unknown>,
    options?: { expectedRevision?: number; successText?: string },
  ) {
    const res = await client.commandExecute(commandId, {
      input,
      ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    })
    if (res.status === 'needs_confirmation' && res.approvalId) {
      setActiveApprovalId(res.approvalId)
      return res
    }
    if (options?.successText) view.toast(options.successText)
    refreshAll()
    return res
  }

  async function handleInstallTemplate(templateId: BusinessTemplateId) {
    try {
      await runCommand(
        'template.install',
        { templateId },
        { successText: t('模板已安装。', 'Template installed.') },
      )
    } catch (reason) {
      view.toast(errorMessage(reason))
    }
  }

  function openCreateMember() {
    setMName('')
    setMPhone('')
    setMEmail('')
    setMTier('standard')
    setMOwnerId('__none')
    setMUnbound(true)
    setMAccountId('')
    setMNotes('')
    setMError('')
    setMemberModal({ mode: 'create' })
  }

  function openEditMember(member: BusinessMember) {
    setMName(member.name)
    setMPhone(member.phone)
    setMEmail(member.email)
    setMTier(member.tier)
    setMOwnerId(member.ownerEmployeeId ?? '__none')
    setMUnbound(member.accountId === null)
    setMAccountId(member.accountId ?? '')
    setMNotes(member.notes)
    setMError('')
    setMemberModal({ mode: 'edit', member })
  }

  async function submitMemberForm() {
    const trimmedName = mName.trim()
    if (trimmedName.length < 1) {
      setMError(t('请填写会员姓名。', 'Enter the member name.'))
      return
    }
    if (!mUnbound && !mAccountId.trim()) {
      setMError(t('请填写关联账号 ID，或开启「暂不绑定账号」。', 'Enter an account ID or leave the member unbound.'))
      return
    }
    setMBusy(true)
    setMError('')
    try {
      const payload: Record<string, unknown> = {
        name: trimmedName,
        phone: mPhone.trim(),
        email: mEmail.trim(),
        tier: mTier.trim() || 'standard',
        ownerEmployeeId: mOwnerId === '__none' ? null : mOwnerId,
        accountId: mUnbound ? null : mAccountId.trim(),
        notes: mNotes.trim(),
      }
      if (memberModal?.mode === 'edit' && memberModal.member) {
        await runCommand(
          'member.update',
          { memberId: memberModal.member.memberId, ...payload },
          {
            expectedRevision: memberModal.member.revision,
            successText: t('会员资料已更新。', 'Member updated.'),
          },
        )
      } else {
        await runCommand('member.create', payload, {
          successText: t('已新增会员档案。', 'Member created.'),
        })
      }
      setMemberModal(null)
    } catch (reason) {
      setMError(errorMessage(reason))
    } finally {
      setMBusy(false)
    }
  }

  async function handleBatchAssign(selected: BusinessMember[], clearSelection: () => void) {
    if (!batchOwnerId) {
      view.toast(t('请先选择目标负责人。', 'Choose a target employee first.'))
      return
    }
    try {
      const res = await runCommand(
        'member.batch_assign',
        {
          memberIds: selected.map((item) => item.memberId),
          ownerEmployeeId: batchOwnerId,
        },
        { successText: t('已完成批量分配。', 'Batch assignment completed.') },
      )
      if (res.status === 'executed') clearSelection()
    } catch (reason) {
      view.toast(errorMessage(reason))
    }
  }

  function openCreateEmployee() {
    setEName('')
    setERole('coach')
    setEPhone('')
    setEEmail('')
    setEUnbound(true)
    setEAccountId('')
    setEError('')
    setEmployeeModal({ mode: 'create' })
  }

  function openEditEmployee(emp: BusinessEmployee) {
    setEName(emp.name)
    setERole(emp.role)
    setEPhone(emp.phone)
    setEEmail(emp.email)
    setEUnbound(emp.accountId === null)
    setEAccountId(emp.accountId ?? '')
    setEError('')
    setEmployeeModal({ mode: 'edit', employee: emp })
  }

  async function submitEmployeeForm() {
    const trimmedName = eName.trim()
    if (trimmedName.length < 1) {
      setEError(t('请填写员工姓名。', 'Enter the employee name.'))
      return
    }
    setEBusy(true)
    setEError('')
    try {
      const payload: Record<string, unknown> = {
        name: trimmedName,
        role: eRole.trim() || 'staff',
        phone: ePhone.trim(),
        email: eEmail.trim(),
        accountId: eUnbound ? null : eAccountId.trim() || null,
      }
      if (employeeModal?.mode === 'edit' && employeeModal.employee) {
        await runCommand(
          'employee.update',
          { employeeId: employeeModal.employee.employeeId, ...payload },
          {
            expectedRevision: employeeModal.employee.revision,
            successText: t('员工信息已更新。', 'Employee updated.'),
          },
        )
      } else {
        await runCommand('employee.create', payload, {
          successText: t('已新增员工档案。', 'Employee created.'),
        })
      }
      setEmployeeModal(null)
    } catch (reason) {
      setEError(errorMessage(reason))
    } finally {
      setEBusy(false)
    }
  }

  async function submitServiceForm() {
    const name = sName.trim()
    const unitMinutes = Number(sMinutes)
    const defaultCapacity = Number(sCapacity)
    const priceCents = Math.round(Number(sPriceYuan) * 100)
    if (!name) {
      setSError(t('请填写服务名称。', 'Enter the service name.'))
      return
    }
    if (!Number.isFinite(unitMinutes) || unitMinutes <= 0) {
      setSError(t('请输入有效的服务时长（分钟）。', 'Enter a positive duration in minutes.'))
      return
    }
    if (!Number.isFinite(defaultCapacity) || defaultCapacity <= 0) {
      setSError(t('请输入有效的席位容量。', 'Enter a positive capacity.'))
      return
    }
    if (!Number.isFinite(priceCents) || priceCents < 0) {
      setSError(t('请输入有效的价格。', 'Enter a valid non-negative price.'))
      return
    }
    setSBusy(true)
    setSError('')
    try {
      await runCommand(
        'service.create',
        {
          name,
          nameEn: sNameEn.trim() || name,
          moduleKey: 'custom',
          description: sDesc.trim(),
          unitMinutes,
          defaultCapacity,
          priceCents,
        },
        { successText: t('已新增服务项目。', 'Service created.') },
      )
      setServiceModalOpen(false)
      setSName('')
      setSNameEn('')
      setSDesc('')
    } catch (reason) {
      setSError(errorMessage(reason))
    } finally {
      setSBusy(false)
    }
  }

  async function submitAppointmentForm() {
    if (!aServiceId || !aMemberId || !aCoachId) {
      setAError(t('请选择服务、会员与教练/顾问。', 'Select a service, member, and coach.'))
      return
    }
    const startMs = Date.parse(aStart)
    const durationMin = Number(aDurationMin)
    const seatsBooked = Number(aSeats)
    if (!Number.isFinite(startMs) || !Number.isFinite(durationMin) || durationMin <= 0) {
      setAError(t('请填写有效的预约开始时间与时长。', 'Enter a valid start time and duration.'))
      return
    }
    setABusy(true)
    setAError('')
    try {
      const startAt = Math.floor(startMs / 1000)
      const endAt = startAt + Math.round(durationMin * 60)
      await runCommand(
        'appointment.book',
        {
          serviceId: aServiceId,
          memberId: aMemberId,
          coachEmployeeId: aCoachId,
          startAt,
          endAt,
          seatsBooked: Number.isFinite(seatsBooked) && seatsBooked > 0 ? seatsBooked : 1,
          notes: aNotes.trim(),
        },
        { successText: t('预约已创建。', 'Appointment booked.') },
      )
      setAppointmentModalOpen(false)
      setANotes('')
    } catch (reason) {
      setAError(errorMessage(reason))
    } finally {
      setABusy(false)
    }
  }

  async function submitTaskForm() {
    const title = tTitle.trim()
    if (!title) {
      setTError(t('请填写任务标题。', 'Enter a task title.'))
      return
    }
    setTBusy(true)
    setTError('')
    try {
      await runCommand(
        'task.create',
        {
          title,
          description: tDesc.trim(),
          priority: tPriority,
          assigneeEmployeeId: tAssigneeId === '__none' ? null : tAssigneeId,
          memberId: tMemberId === '__none' ? null : tMemberId,
        },
        { successText: t('任务已创建。', 'Task created.') },
      )
      setTaskModalOpen(false)
      setTTitle('')
      setTDesc('')
    } catch (reason) {
      setTError(errorMessage(reason))
    } finally {
      setTBusy(false)
    }
  }

  async function handleRegisterDeviceKey() {
    const label = keyLabel.trim() || t('当前浏览器设备', 'This Browser Device')
    setKeyBusy(true)
    setSettingsError('')
    try {
      const { stored } = await client.generateAndRegisterApprovalKey(label, scopeKey)
      setLocalDeviceKey(stored)
      setKeyLabel('')
      view.toast(t('P-256 设备审批密钥已注册。', 'P-256 device approval key registered.'))
      refreshAll()
    } catch (reason) {
      setSettingsError(errorMessage(reason))
    } finally {
      setKeyBusy(false)
    }
  }

  async function handleCreateAgentToken() {
    const label = tokenLabel.trim()
    if (!label) {
      setSettingsError(t('请填写委托令牌备注名称。', 'Enter a label for the agent token.'))
      return
    }
    setTokenBusy(true)
    setSettingsError('')
    try {
      const created = await client.createAgentToken({ label, maxRiskTier: tokenMaxRisk })
      setFreshToken(created.token)
      setTokenLabel('')
      view.toast(t('已签发 Agent 委托令牌。', 'Agent delegated token created.'))
      refreshAll()
    } catch (reason) {
      setSettingsError(errorMessage(reason))
    } finally {
      setTokenBusy(false)
    }
  }

  const employeeColumns: FiolyColumn<BusinessEmployee>[] = useMemo(
    () => [
      {
        id: 'name',
        label: t('员工', 'Employee'),
        sortable: true,
        sortValue: (row) => row.name,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">{stableRowLabel(row.employeeId, row.name)}</span>
            <span className="fioly-dt-cell-sub">{row.email || row.phone || t('未留联系方式', 'No contact')}</span>
          </div>
        ),
      },
      {
        id: 'role',
        label: t('角色', 'Role'),
        sortable: true,
        sortValue: (row) => row.role,
        width: '130px',
        render: (row) => <span className="bc-pill" data-tone="sky">{row.role}</span>,
      },
      {
        id: 'binding',
        label: t('账号绑定', 'Account'),
        width: '130px',
        render: (row) => (
          <span className="bc-pill" data-tone={row.accountId ? 'leaf' : 'pollen'}>
            {row.accountId ? t('已绑定', 'Bound') : t('未绑定', 'Unbound')}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('状态', 'Status'),
        sortable: true,
        sortValue: (row) => row.status,
        width: '110px',
        render: (row) => <span className="bc-pill" data-tone={statusTone(row.status)}>{row.status}</span>,
      },
    ],
    [],
  )

  const memberColumns: FiolyColumn<BusinessMember>[] = useMemo(
    () => [
      {
        id: 'name',
        label: t('会员', 'Member'),
        sortable: true,
        sortValue: (row) => row.name,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">{stableRowLabel(row.memberId, row.name)}</span>
            <span className="fioly-dt-cell-sub">{row.phone || row.email || t('未留联系方式', 'No contact')}</span>
          </div>
        ),
      },
      {
        id: 'tier',
        label: t('等级', 'Tier'),
        sortable: true,
        sortValue: (row) => row.tier,
        width: '110px',
        render: (row) => <span className="bc-pill" data-tone="sky">{row.tier}</span>,
      },
      {
        id: 'owner',
        label: t('负责人', 'Owner'),
        sortable: true,
        sortValue: (row) => (row.ownerEmployeeId ? employeeNameById.get(row.ownerEmployeeId) ?? row.ownerEmployeeId : ''),
        width: '130px',
        render: (row) => (
          <span>
            {row.ownerEmployeeId
              ? employeeNameById.get(row.ownerEmployeeId) ?? row.ownerEmployeeId
              : t('待分配', 'Unassigned')}
          </span>
        ),
      },
      {
        id: 'binding',
        label: t('账号状态', 'Account'),
        width: '120px',
        render: (row) => (
          <span className="bc-pill" data-tone={row.accountId ? 'leaf' : 'pollen'}>
            {row.accountId ? t('已绑账号', 'Bound') : t('未绑账号', 'Unbound')}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('状态', 'Status'),
        sortable: true,
        sortValue: (row) => row.status,
        width: '100px',
        render: (row) => <span className="bc-pill" data-tone={statusTone(row.status)}>{row.status}</span>,
      },
    ],
    [employeeNameById],
  )

  const appointmentColumns: FiolyColumn<BusinessAppointment>[] = useMemo(
    () => [
      {
        id: 'service',
        label: t('服务与会员', 'Service & Member'),
        sortable: true,
        sortValue: (row) => row.startAt,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">
              {stableRowLabel(row.appointmentId, serviceNameById.get(row.serviceId) ?? row.serviceId)}
            </span>
            <span className="fioly-dt-cell-sub">
              {memberNameById.get(row.memberId) ?? row.memberId} ·{' '}
              {employeeNameById.get(row.coachEmployeeId) ?? row.coachEmployeeId}
            </span>
          </div>
        ),
      },
      {
        id: 'time',
        label: t('时间', 'Time'),
        sortable: true,
        sortValue: (row) => row.startAt,
        width: '180px',
        render: (row) => <span>{formatDateTime(row.startAt)}</span>,
      },
      {
        id: 'seats',
        label: t('席位', 'Seats'),
        width: '90px',
        render: (row) => <span>{row.seatsBooked}/{row.capacity}</span>,
      },
      {
        id: 'status',
        label: t('状态与操作', 'Status'),
        width: '180px',
        render: (row) => (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="bc-pill" data-tone={statusTone(row.status)}>{row.status}</span>
            {row.status === 'scheduled' && (
              <Button
                type="button"
                className="bc-btn-danger"
                style={{ minHeight: '30px', padding: '0 10px', fontSize: '12px' }}
                aria-label={`${t('取消预约', 'Cancel appointment')} ${row.appointmentId}`}
                data-agent-confirm={t(`取消预约 ${row.appointmentId}`, `Cancel appointment ${row.appointmentId}`)}
                onClick={() => {
                  void runCommand(
                    'appointment.cancel',
                    { appointmentId: row.appointmentId, reason: 'cancelled_by_admin' },
                    { successText: t('预约已取消。', 'Appointment cancelled.') },
                  ).catch((reason) => view.toast(errorMessage(reason)))
                }}
              >
                {t('取消预约', 'Cancel')}
              </Button>
            )}
          </div>
        ),
      },
    ],
    [serviceNameById, memberNameById, employeeNameById],
  )

  const taskColumns: FiolyColumn<BusinessTask>[] = useMemo(
    () => [
      {
        id: 'title',
        label: t('任务', 'Task'),
        sortable: true,
        sortValue: (row) => row.title,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">{stableRowLabel(row.taskId, row.title)}</span>
            <span className="fioly-dt-cell-sub">{row.description || t('无详细说明', 'No description')}</span>
          </div>
        ),
      },
      {
        id: 'priority',
        label: t('优先级', 'Priority'),
        sortable: true,
        sortValue: (row) => row.priority,
        width: '100px',
        render: (row) => (
          <span className="bc-pill" data-tone={row.priority === 'urgent' ? 'rose' : row.priority === 'high' ? 'pollen' : 'sky'}>
            {row.priority}
          </span>
        ),
      },
      {
        id: 'assignee',
        label: t('指派人', 'Assignee'),
        width: '120px',
        render: (row) => (
          <span>
            {row.assigneeEmployeeId
              ? employeeNameById.get(row.assigneeEmployeeId) ?? row.assigneeEmployeeId
              : t('未指派', 'Unassigned')}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('进度', 'Status'),
        width: '160px',
        render: (row) => (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="bc-pill" data-tone={statusTone(row.status)}>{row.status}</span>
            {(row.status === 'open' || row.status === 'in_progress') && (
              <Button
                type="button"
                className="bc-btn-petal"
                style={{ minHeight: '30px', padding: '0 10px', fontSize: '12px' }}
                aria-label={`${t('完成任务', 'Complete task')} ${stableRowLabel(row.taskId, row.title)}`}
                onClick={() => {
                  void runCommand(
                    'task.complete',
                    { taskId: row.taskId },
                    { successText: t('任务已标记完成。', 'Task completed.') },
                  ).catch((reason) => view.toast(errorMessage(reason)))
                }}
              >
                <Check size={13} aria-hidden="true" />
                {t('完成', 'Done')}
              </Button>
            )}
          </div>
        ),
      },
    ],
    [employeeNameById],
  )

  const auditColumns: FiolyColumn<BusinessAuditLogEntry>[] = useMemo(
    () => [
      {
        id: 'command',
        label: t('命令与摘要', 'Command & Summary'),
        sortable: true,
        sortValue: (row) => row.createdAt,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">
              {stableRowLabel(row.auditId, `${row.commandId} · ${row.summary}`)}
            </span>
            <span className="fioly-dt-cell-sub">
              {row.targetKind}:{row.targetId} · {row.actorUserId} ({row.principalKind})
            </span>
          </div>
        ),
      },
      {
        id: 'risk',
        label: t('风险', 'Risk'),
        width: '90px',
        render: (row) => (
          <span className="bc-pill" data-tone={row.riskTier === 'R3' ? 'rose' : row.riskTier === 'R2' ? 'pollen' : 'sky'}>
            {row.riskTier}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('结果', 'Status'),
        width: '110px',
        render: (row) => <span className="bc-pill" data-tone={statusTone(row.status)}>{row.status}</span>,
      },
      {
        id: 'time',
        label: t('时间', 'Time'),
        sortable: true,
        sortValue: (row) => row.createdAt,
        width: '170px',
        render: (row) => <span>{formatDateTime(row.createdAt)}</span>,
      },
    ],
    [],
  )

  const detailAudit = useMemo(() => {
    if (!detailTarget) return []
    const targetId =
      detailTarget.kind === 'member'
        ? detailTarget.entity.memberId
        : detailTarget.entity.employeeId
    return audit.filter((entry) => entry.targetId === targetId).slice(0, 10)
  }, [detailTarget, audit])

  const navItems: { id: SectionId; label: string; Icon: typeof LayoutDashboard; badge?: number }[] = [
    { id: 'overview', label: t('概览', 'Overview'), Icon: LayoutDashboard },
    { id: 'employees', label: t('员工', 'Employees'), Icon: UserRound },
    { id: 'members', label: t('会员', 'Members'), Icon: UsersRound },
    { id: 'services', label: t('服务与预约', 'Services & Appointments'), Icon: CalendarDays },
    { id: 'tasks', label: t('任务', 'Tasks'), Icon: ListChecks },
    { id: 'studio', label: t('定制与规则', 'Schema & Rules'), Icon: Workflow },
    { id: 'analytics', label: t('分析', 'Analytics'), Icon: Sparkles },
    { id: 'knowledge', label: t('知识库', 'Knowledge'), Icon: BookOpen },
    { id: 'approvals', label: t('待审批', 'Approvals'), Icon: Bell, badge: pendingApprovals.length },
    { id: 'audit', label: t('审计日志', 'Audit History'), Icon: Clock3 },
    { id: 'settings', label: t('设置与模板', 'Settings & Template'), Icon: Settings2 },
  ]

  const sectionHeading: Record<SectionId, { title: string; subtitle: string }> = {
    overview: {
      title: t('业务控制台概览', 'Business Overview'),
      subtitle: t('所有核心业务数据实时同步，手工管理与语音助手共享同一网关。', 'Live operational overview backed by the unified Business Command Gateway.'),
    },
    employees: {
      title: t('员工档案', 'Employees'),
      subtitle: t('支持未绑定登录账号建档、角色分工与变更追溯。', 'Manage coaches and staff, including unbound employee profiles.'),
    },
    members: {
      title: t('会员管理', 'Members'),
      subtitle: t('支持未注册会员建档、批量分配负责人与 CSV 预览导入。', 'Manage members, unbound profiles, batch assignment, and CSV import.'),
    },
    services: {
      title: t('服务与预约', 'Services & Appointments'),
      subtitle: t('服务目录管理与原子防重叠、席位容量受控预约。', 'Service catalog and overlap-safe appointment booking.'),
    },
    tasks: {
      title: t('业务任务', 'Tasks'),
      subtitle: t('跟踪团队跟进事项与会员服务待办。', 'Track operational follow-ups and service tasks.'),
    },
    studio: {
      title: t('定制对象、规则与模板工作台', 'Schema, Rules & Template Studio'),
      subtitle: t(
        '零停机动态 Schema 演进（Plan / CSCAP Apply / 无损回滚）、普拉提双向成长档案、防循环规则引擎与纯净模板导出。',
        'Zero-DDL schema evolution, PilatesProgress coach/member app, declarative automation rules, and pure template export.',
      ),
    },
    analytics: {
      title: t('端侧分析与经营报告', 'Local SQL & Analytics'),
      subtitle: t('永久锁定 DuckDB-Wasm 本机执行 Arrow IPC 授权快照，支持 CSV / 静态 HTML / 可检索中文 PDF 导出。', 'Boot-locked local DuckDB-Wasm over authorized Arrow IPC snapshots with multi-format exports.'),
    },
    knowledge: {
      title: t('企业知识库', 'Enterprise Knowledge Base'),
      subtitle: t('SQLite FTS5 中英文精准引文检索、草稿隔离、原子发布与即时撤回。', 'SQLite FTS5 CJK citation search with draft isolation, atomic publish, and instant withdraw.'),
    },
    approvals: {
      title: t('CSCAP 待审批队列', 'CSCAP Approvals'),
      subtitle: t('高风险变更（R2 / R3）仅由真人在隔离审批卡中核对权威差异后放行。', 'High-risk mutations require human review of server-computed diffs.'),
    },
    audit: {
      title: t('审计日志', 'Audit History'),
      subtitle: t('全部经由网关的脱敏操作记录与主体来源追踪。', 'Sanitized audit trail across UI, CLI, MCP, and assistant runs.'),
    },
    settings: {
      title: t('设置、模板与安全密钥', 'Settings, Templates & Security'),
      subtitle: t('安装业务模板、登记 P-256 设备审批密钥与签发 Agent 委托令牌。', 'Install templates, manage P-256 approval keys, and issue delegated agent tokens.'),
    },
  }

  return (
    <div ref={consoleRootRef} className="bc-shell">
      <Tabs
        className="bc-tabs-layout"
        orientation="vertical"
        value={section}
        onValueChange={(value) => {
          if (value) setSection(value as SectionId)
        }}
      >
        <aside className="bc-nav-rail">
          <div className="bc-nav-brand">
            <span className="bc-nav-kicker">Fioly Air · Business</span>
            <h1>{t('业务控制台', 'Business Console')}</h1>
          </div>
          <TabsList className="bc-nav-list" aria-label={t('业务控制台导航', 'Business console navigation')}>
            {navItems.map(({ id, label, Icon, badge }) => (
              <TabsTab
                key={id}
                value={id}
                className="bc-nav-tab"
                data-badge={badge && badge > 0 ? String(badge) : undefined}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{label}</span>
              </TabsTab>
            ))}
          </TabsList>
          <div className="bc-nav-footer">
            <span className="bc-nav-meta">
              {describe?.installs.length
                ? t(
                    `已启用模板：${describe.installs.at(-1)?.templateId}`,
                    `Template: ${describe.installs.at(-1)?.templateId}`,
                  )
                : t('尚未安装行业模板', 'No template installed')}
            </span>
            <span className="bc-nav-meta">
              {localDeviceKey
                ? t(`P-256 密钥就绪`, 'P-256 key ready')
                : t('门户确认模式', 'Portal approval mode')}
            </span>
          </div>
        </aside>

        <section
          className="bc-workspace"
          aria-label={sectionHeading[section].title}
          data-agent-highlight={highlightedSection === section ? 'true' : undefined}
        >
          <header className="bc-header">
            <div className="bc-header-copy">
              <h2>{sectionHeading[section].title}</h2>
              <p>{sectionHeading[section].subtitle}</p>
            </div>
            <div className="bc-header-actions">
              <Button
                type="button"
                className="bc-btn-petal bc-scenario-trigger"
                aria-label={t('选择黄金场景', 'Choose golden scenario')}
                onClick={() => setScenarioDialogOpen(true)}
              >
                <Sparkles size={15} aria-hidden="true" />
                <span>
                  {activeScenario
                    ? (getLocale() === 'en' ? activeScenario.titleEn : activeScenario.title)
                    : t('黄金场景', 'Golden Scenarios')}
                </span>
              </Button>
              <Button
                type="button"
                className="bc-btn-petal"
                aria-label={t('刷新业务数据', 'Refresh business data')}
                onClick={refreshAll}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {t('刷新', 'Refresh')}
              </Button>
              <Button
                type="button"
                className="bc-btn-petal"
                aria-expanded={copilotOpen}
                aria-label={t('切换智能副驾面板', 'Toggle Copilot rail')}
                onClick={() => setCopilotOpen((prev) => !prev)}
              >
                <Sparkles size={15} aria-hidden="true" />
                {t('Vivian 助手', 'Assistant')}
              </Button>
            </div>
          </header>

          {loadError && (
            <div className="bc-alert" role="alert">
              {loadError}
            </div>
          )}

          <TabsPanel value="overview">
            <div style={{ display: 'grid', gap: '18px' }}>
              {needsTemplateInstall && (
                <div className="bc-template-banner" role="region" aria-label={t('模板初始化引导', 'Template onboarding')}>
                  <div>
                    <span className="bc-nav-kicker">{t('首次启用引导', 'First-time setup')}</span>
                    <h3 style={{ margin: '4px 0 0', fontSize: '19px', fontWeight: 500 }}>
                      {t('选择一套业务模板，立即初始化你的运营空间', 'Choose a template to initialize your workspace')}
                    </h3>
                  </div>
                  <div className="bc-template-options">
                    <div className="bc-template-option">
                      <strong>{t('Vivian 俱乐部标准模板（5 项服务）', 'Vivian Club Template (5 Services)')}</strong>
                      <p>
                        {t(
                          '一键预置普拉提私教、形体评估、私享造型等 5 项标准服务与默认权限策略，经 CSCAP 审批确认后生效。',
                          'Installs 5 curated studio services and default policies via CSCAP confirmation.',
                        )}
                      </p>
                      <div>
                        <Button
                          type="button"
                          className="bc-btn-primary"
                          onClick={() => void handleInstallTemplate('vivian_club')}
                        >
                          {t('安装 Vivian 俱乐部模板', 'Install Vivian Club')}
                        </Button>
                      </div>
                    </div>
                    <div className="bc-template-option">
                      <strong>{t('空白企业空间（Blank）', 'Blank Workspace')}</strong>
                      <p>
                        {t(
                          '仅初始化核心业务定义版本，不预置默认服务，适合完全自定义行业场景。',
                          'Initializes core business definition with zero preset services.',
                        )}
                      </p>
                      <div>
                        <Button
                          type="button"
                          className="bc-btn-petal"
                          onClick={() => void handleInstallTemplate('blank')}
                        >
                          {t('初始化空白模板', 'Install Blank Template')}
                        </Button>
                      </div>
                    </div>
                    <div className="bc-template-option">
                      <strong>{t('Vivian 黄金场景演练库', 'Vivian Golden Scenario Packs')}</strong>
                      <p>
                        {t(
                          '一键装载完整的会员、教练、课程预约、知识库引文、分析报表与待审批业务演练数据集。',
                          'Load complete demo packs with members, schedules, KB docs, analytics, and approvals.',
                        )}
                      </p>
                      <div>
                        <Button
                          type="button"
                          className="bc-btn-petal"
                          onClick={() => setScenarioDialogOpen(true)}
                        >
                          <Sparkles size={14} aria-hidden="true" />
                          {t('浏览演练场景包', 'Browse Scenario Packs')}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="bc-kpi-grid">
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('活跃会员', 'Active Members')}</span>
                  <span className="bc-kpi-value">{activeMemberCount}</span>
                  <span className="bc-kpi-sub">
                    {t(`总计 ${describe?.counts.members ?? members.length} 位会员`, `${describe?.counts.members ?? members.length} total`)}
                  </span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('未绑定账号会员', 'Unbound Members')}</span>
                  <span className="bc-kpi-value">{unboundMemberCount}</span>
                  <span className="bc-kpi-sub">{t('可随时补绑登录账号', 'Ready to bind anytime')}</span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('在职员工', 'Employees')}</span>
                  <span className="bc-kpi-value">{describe?.counts.employees ?? employees.length}</span>
                  <span className="bc-kpi-sub">{t('教练与运营团队', 'Coaches & staff')}</span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('服务项目', 'Services')}</span>
                  <span className="bc-kpi-value">{describe?.counts.services ?? services.length}</span>
                  <span className="bc-kpi-sub">
                    {t(`${describe?.counts.appointments ?? appointments.length} 条预约记录`, `${describe?.counts.appointments ?? appointments.length} appointments`)}
                  </span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('待办任务', 'Open Tasks')}</span>
                  <span className="bc-kpi-value">{openTaskCount}</span>
                  <span className="bc-kpi-sub">{t(`共 ${tasks.length} 项任务`, `${tasks.length} total`)}</span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">
                    {pendingApprovals.length > 0 && <span className="air-pollen-dot" aria-hidden="true" />}
                    {t('待确认审批', 'Pending Approvals')}
                  </span>
                  <span className="bc-kpi-value">{pendingApprovals.length}</span>
                  <span className="bc-kpi-sub">
                    {pendingApprovals.length > 0
                      ? t('需本人核对差异并确认', 'Requires human confirmation')
                      : t('暂无待审批事项', 'All clear')}
                  </span>
                </div>
              </div>

              {pendingApprovals.length > 0 && (
                <div className="bc-card">
                  <h3>{t('待处理的高风险审批', 'Pending High-Risk Approvals')}</h3>
                  <div style={{ display: 'grid', gap: '10px', marginTop: '12px' }}>
                    {pendingApprovals.map((item) => (
                      <div
                        key={item.approvalId}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          flexWrap: 'wrap',
                          padding: '12px 14px',
                          borderRadius: '16px',
                          background: 'var(--bc-cloud)',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                            <span className="bc-pill" data-tone={item.riskTier === 'R3' ? 'rose' : 'pollen'}>
                              {item.riskTier}
                            </span>
                            <strong style={{ fontWeight: 500 }}>{item.commandId}</strong>
                          </div>
                          <div style={{ fontSize: '13.5px', color: 'var(--bc-ink-2)', marginTop: '4px' }}>
                            {item.spokenSummary}
                          </div>
                        </div>
                        <Button
                          type="button"
                          className="bc-btn-primary"
                          aria-label={`${t('审核待确认单', 'Review pending approval')} ${item.approvalId}`}
                          onClick={() => setActiveApprovalId(item.approvalId)}
                        >
                          {t('核对并确认', 'Review & Confirm')}
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {loading && (
                <p role="status" className="vb-muted">
                  {t('正在同步业务空间数据…', 'Syncing business workspace…')}
                </p>
              )}
            </div>
          </TabsPanel>

          <TabsPanel value="employees">
            <FiolyDataTable
              label={t('员工列表', 'Employee directory')}
              rows={employees}
              columns={employeeColumns}
              getRowId={(row) => row.employeeId}
              getRowLabel={(row) => row.name}
              getSearchText={(row) => `${row.employeeId} ${row.name} ${row.role} ${row.phone} ${row.email}`}
              facets={[
                { value: 'all', label: t('全部', 'All'), predicate: () => true },
                { value: 'active', label: t('在职', 'Active'), predicate: (r) => r.status === 'active' },
                { value: 'unbound', label: t('未绑账号', 'Unbound'), predicate: (r) => r.accountId === null },
              ]}
              onOpenRow={(row) => setDetailTarget({ kind: 'employee', entity: row })}
              headerActions={
                <Button type="button" className="bc-btn-primary" onClick={openCreateEmployee}>
                  <UserRoundPlus size={16} aria-hidden="true" />
                  {t('新增员工', 'New Employee')}
                </Button>
              }
            />
          </TabsPanel>

          <TabsPanel value="members">
            <FiolyDataTable
              label={t('会员列表', 'Member directory')}
              rows={members}
              columns={memberColumns}
              getRowId={(row) => row.memberId}
              getRowLabel={(row) => row.name}
              getSearchText={(row) => `${row.memberId} ${row.name} ${row.phone} ${row.email} ${row.tier}`}
              selectedIds={selectedMemberIds}
              onSelectedIdsChange={setSelectedMemberIds}
              facets={[
                { value: 'all', label: t('全部', 'All'), predicate: () => true },
                { value: 'active', label: t('活跃', 'Active'), predicate: (r) => r.status === 'active' },
                { value: 'unbound', label: t('未绑账号', 'Unbound'), predicate: (r) => r.accountId === null },
                { value: 'paused', label: t('已暂停', 'Paused'), predicate: (r) => r.status === 'paused' },
              ]}
              onOpenRow={(row) => setDetailTarget({ kind: 'member', entity: row })}
              headerActions={
                <>
                  <Button type="button" className="bc-btn-petal" onClick={() => setCsvOpen(true)}>
                    <FileText size={16} aria-hidden="true" />
                    {t('导入 CSV', 'Import CSV')}
                  </Button>
                  <Button type="button" className="bc-btn-primary" onClick={openCreateMember}>
                    <Plus size={16} aria-hidden="true" />
                    {t('新增会员', 'New Member')}
                  </Button>
                </>
              }
              batchActions={(selected, clearSelection) => (
                <>
                  <Select
                    items={employees.map((emp) => ({ value: emp.employeeId, label: `${emp.employeeId} ${emp.name}` }))}
                    value={batchOwnerId}
                    onValueChange={(value) => setBatchOwnerId(value)}
                    placeholder={t('选择目标负责人', 'Select owner')}
                  >
                    <SelectLabel className="vb-chat-sr">{t('批量分配目标员工', 'Batch assign target employee')}</SelectLabel>
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {employees.map((emp) => (
                        <SelectItem
                          key={emp.employeeId}
                          value={emp.employeeId}
                          label={`${emp.employeeId} ${emp.name}`}
                          className="bc-select-item"
                        >
                          {emp.employeeId} {emp.name}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    data-agent-confirm={t('批量分配所选会员负责人（需 CSCAP 确认）', 'Batch assign selected members (requires CSCAP)')}
                    onClick={() => void handleBatchAssign(selected, clearSelection)}
                  >
                    {t('批量分配负责人', 'Batch Assign')}
                  </Button>
                </>
              )}
            />
          </TabsPanel>

          <TabsPanel value="services">
            <div style={{ display: 'grid', gap: '20px' }}>
              <div className="bc-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
                  <h3>{t('服务项目目录', 'Service Catalog')}</h3>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <Button type="button" className="bc-btn-petal" onClick={() => setServiceModalOpen(true)}>
                      <Plus size={15} aria-hidden="true" />
                      {t('新增服务', 'New Service')}
                    </Button>
                    <Button
                      type="button"
                      className="bc-btn-primary"
                      onClick={() => {
                        setAServiceId(services[0]?.serviceId ?? null)
                        setAMemberId(members[0]?.memberId ?? null)
                        setACoachId(employees[0]?.employeeId ?? null)
                        setAError('')
                        setAppointmentModalOpen(true)
                      }}
                    >
                      <CalendarPlus size={15} aria-hidden="true" />
                      {t('新建预约', 'Book Appointment')}
                    </Button>
                  </div>
                </div>
                {services.length === 0 ? (
                  <p className="vb-muted" role="status">
                    {t('暂无服务项目，可先安装模板或手动新增。', 'No services yet. Install a template or create one.')}
                  </p>
                ) : (
                  <div className="bc-services-grid">
                    {services.map((svc) => (
                      <div key={svc.serviceId} className="bc-service-card">
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                          <strong>{svc.name}</strong>
                          <span className="bc-pill" data-tone="sky">{formatPrice(svc.priceCents)}</span>
                        </div>
                        <span className="fioly-dt-cell-sub">{svc.description || svc.nameEn}</span>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
                          <span className="bc-pill">{svc.unitMinutes} min</span>
                          <span className="bc-pill">
                            {t(`容量 ${svc.defaultCapacity} 席`, `Cap ${svc.defaultCapacity}`)}
                          </span>
                          <span className="bc-pill">{svc.origin}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <FiolyDataTable
                label={t('预约列表', 'Appointment schedule')}
                rows={appointments}
                columns={appointmentColumns}
                multiple={false}
                getRowId={(row) => row.appointmentId}
                getRowLabel={(row) => serviceNameById.get(row.serviceId) ?? row.serviceId}
                getSearchText={(row) =>
                  `${row.appointmentId} ${serviceNameById.get(row.serviceId) ?? ''} ${memberNameById.get(row.memberId) ?? ''} ${row.status}`
                }
                facets={[
                  { value: 'all', label: t('全部', 'All'), predicate: () => true },
                  { value: 'scheduled', label: t('已预约', 'Scheduled'), predicate: (r) => r.status === 'scheduled' },
                  { value: 'cancelled', label: t('已取消', 'Cancelled'), predicate: (r) => r.status === 'cancelled' },
                ]}
              />
            </div>
          </TabsPanel>

          <TabsPanel value="tasks">
            <FiolyDataTable
              label={t('任务列表', 'Task list')}
              rows={tasks}
              columns={taskColumns}
              multiple={false}
              getRowId={(row) => row.taskId}
              getRowLabel={(row) => row.title}
              getSearchText={(row) => `${row.taskId} ${row.title} ${row.description} ${row.priority}`}
              facets={[
                { value: 'all', label: t('全部', 'All'), predicate: () => true },
                { value: 'open', label: t('待办', 'Open'), predicate: (r) => r.status === 'open' || r.status === 'in_progress' },
                { value: 'completed', label: t('已完成', 'Completed'), predicate: (r) => r.status === 'completed' },
              ]}
              headerActions={
                <Button
                  type="button"
                  className="bc-btn-primary"
                  onClick={() => {
                    setTTitle('')
                    setTDesc('')
                    setTPriority('normal')
                    setTAssigneeId('__none')
                    setTMemberId('__none')
                    setTError('')
                    setTaskModalOpen(true)
                  }}
                >
                  <Plus size={15} aria-hidden="true" />
                  {t('新建任务', 'New Task')}
                </Button>
              }
            />
          </TabsPanel>

          <TabsPanel value="approvals">
            <div style={{ display: 'grid', gap: '12px' }}>
              {approvals.length === 0 ? (
                <div className="bc-card">
                  <p className="vb-muted" role="status">
                    {t('暂无审批单记录。触发批量修改、模板安装或取消预约时，审批单将自动出现在此处。', 'No approvals yet.')}
                  </p>
                </div>
              ) : (
                approvals.map((item) => (
                  <div key={item.approvalId} className="bc-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'grid', gap: '6px' }}>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className="bc-pill" data-tone={item.riskTier === 'R3' ? 'rose' : 'pollen'}>{item.riskTier}</span>
                        <strong style={{ fontWeight: 500 }}>{item.commandId}</strong>
                        <span className="bc-pill" data-tone={statusTone(item.status)}>{item.status}</span>
                        <span className="bc-pill">{item.proposerPrincipal}</span>
                      </div>
                      <div style={{ fontSize: '14px', color: 'var(--bc-ink-2)' }}>{item.spokenSummary}</div>
                      <div className="fioly-dt-cell-sub">
                        {item.approvalId} · {t('有效期至 ', 'Expires ')} {formatDateTime(item.expiresAt)}
                      </div>
                    </div>
                    {item.status === 'pending' && (
                      <Button
                        type="button"
                        className="bc-btn-primary"
                        aria-label={`${t('审核审批单', 'Review approval')} ${item.approvalId}`}
                        onClick={() => setActiveApprovalId(item.approvalId)}
                      >
                        {t('打开确认单', 'Open Approval Sheet')}
                      </Button>
                    )}
                  </div>
                ))
              )}
            </div>
          </TabsPanel>

          <TabsPanel value="audit">
            <FiolyDataTable
              label={t('审计日志列表', 'Audit log table')}
              rows={audit}
              columns={auditColumns}
              multiple={false}
              getRowId={(row) => row.auditId}
              getRowLabel={(row) => `${row.commandId} ${row.summary}`}
              getSearchText={(row) => `${row.auditId} ${row.commandId} ${row.actorUserId} ${row.targetId} ${row.summary}`}
            />
          </TabsPanel>

          <TabsPanel value="settings">
            <div style={{ display: 'grid', gap: '18px' }}>
              {settingsError && (
                <div className="bc-alert" role="alert">{settingsError}</div>
              )}

              <div className="bc-card">
                <h3>{t('行业模板管理', 'Workspace Templates')}</h3>
                <p style={{ margin: '0 0 12px', fontSize: '13.5px', color: 'var(--bc-ink-2)' }}>
                  {describe?.installs.length
                    ? t(
                        `已安装 ${describe.installs.map((i) => `${i.templateId}@${i.templateVersion}`).join('、')}`,
                        `Installed: ${describe.installs.map((i) => `${i.templateId}@${i.templateVersion}`).join(', ')}`,
                      )
                    : t('尚未安装模板，可立即安装 Vivian 俱乐部模板或空白空间。', 'No template installed yet.')}
                </p>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <Button type="button" className="bc-btn-primary" onClick={() => void handleInstallTemplate('vivian_club')}>
                    {t('安装 Vivian 俱乐部模板', 'Install Vivian Club')}
                  </Button>
                  <Button type="button" className="bc-btn-petal" onClick={() => void handleInstallTemplate('blank')}>
                    {t('初始化空白模板', 'Install Blank Template')}
                  </Button>
                </div>
              </div>

              <div className="bc-card">
                <h3>{t('CSCAP 设备审批密钥（ECDSA P-256）', 'CSCAP Device Approval Keys (ECDSA P-256)')}</h3>
                <p style={{ margin: '0 0 12px', fontSize: '13.5px', color: 'var(--bc-ink-2)' }}>
                  {t(
                    '在本机生成不可导出的 WebCrypto P-256 密钥对并注册公钥，用于对高风险审批挑战报文进行密码学签名。',
                    'Generate a browser WebCrypto P-256 keypair and register its SPKI public key for CSCAP approval signing.',
                  )}
                </p>
                <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: '12px' }}>
                  <Field className="bc-field" style={{ flex: '1 1 220px' }}>
                    <FieldLabel>{t('设备密钥名称', 'Device key label')}</FieldLabel>
                    <Input
                      value={keyLabel}
                      onValueChange={setKeyLabel}
                      placeholder={t('例如：办公桌 Chrome', 'e.g., Office Chrome')}
                    />
                  </Field>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    disabled={keyBusy}
                    data-agent-confirm={t('注册本设备 P-256 审批密钥', 'Register device P-256 approval key')}
                    onClick={() => void handleRegisterDeviceKey()}
                  >
                    {keyBusy ? t('正在生成并注册…', 'Registering…') : t('生成并注册 P-256 密钥', 'Generate & Register P-256 Key')}
                  </Button>
                </div>
                {approvalKeys.length > 0 && (
                  <ul className="bc-timeline">
                    {approvalKeys.map((key) => (
                      <li key={key.keyId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div>
                          <strong style={{ fontWeight: 500 }}>{key.deviceLabel}</strong>
                          <div className="fioly-dt-cell-sub">
                            {key.keyId} · {key.fingerprintSha256.slice(0, 16)}…
                          </div>
                        </div>
                        {!key.revokedAt && (
                          <Button
                            type="button"
                            className="bc-btn-danger"
                            style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                            aria-label={`${t('吊销审批密钥', 'Revoke key')} ${key.keyId}`}
                            data-agent-confirm={t(`吊销审批密钥 ${key.deviceLabel}`, `Revoke key ${key.deviceLabel}`)}
                            onClick={() => {
                              void client.revokeApprovalKey(key.keyId, scopeKey).then(() => {
                                setLocalDeviceKey(null)
                                refreshAll()
                              }).catch((reason) => setSettingsError(errorMessage(reason)))
                            }}
                          >
                            {t('吊销', 'Revoke')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="bc-card">
                <h3>{t('Agent 委托令牌（vba_*）', 'Agent Delegated Tokens (vba_*)')}</h3>
                <p style={{ margin: '0 0 12px', fontSize: '13.5px', color: 'var(--bc-ink-2)' }}>
                  {t(
                    '仅限管理员交互界面签发，供 CLI / MCP / 外部自动化使用；绝不可用于确认 R2/R3 审批。',
                    'Issued only from human sessions for CLI/MCP automation; never permitted to confirm CSCAP approvals.',
                  )}
                </p>
                <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: '12px' }}>
                  <Field className="bc-field" style={{ flex: '1 1 200px' }}>
                    <FieldLabel>{t('委托令牌名称', 'Agent token label')}</FieldLabel>
                    <Input value={tokenLabel} onValueChange={setTokenLabel} placeholder={t('例如：本地 CLI', 'e.g., Local CLI')} />
                  </Field>
                  <Field className="bc-field" style={{ width: '180px' }}>
                    <FieldLabel>{t('最高风险级别', 'Max risk tier')}</FieldLabel>
                    <Select
                      items={[
                        { value: 'R0', label: 'R0 (Read-only)' },
                        { value: 'R1', label: 'R1 (Standard write)' },
                        { value: 'R2_PROPOSE', label: 'R2_PROPOSE (Propose only)' },
                      ]}
                      value={tokenMaxRisk}
                      onValueChange={(value) => {
                        if (value) setTokenMaxRisk(value as AgentTokenMaxRiskTier)
                      }}
                    >
                      <SelectTrigger className="bc-select-trigger">
                        <SelectValue />
                        <ChevronDown size={14} aria-hidden="true" />
                      </SelectTrigger>
                      <SelectContent className="bc-select-content">
                        {(['R0', 'R1', 'R2_PROPOSE'] as const).map((tier) => (
                          <SelectItem key={tier} value={tier} className="bc-select-item">
                            {tier}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    disabled={tokenBusy}
                    data-agent-confirm={t('签发新的 Agent 委托令牌', 'Issue a new agent delegated token')}
                    onClick={() => void handleCreateAgentToken()}
                  >
                    {tokenBusy ? t('签发中…', 'Creating…') : t('签发委托令牌', 'Create Agent Token')}
                  </Button>
                </div>

                {/* Marked data-agent-hidden so browser agents can never read freshly issued vba_* credentials. */}
                {freshToken && (
                  <div className="bc-token-secret" data-agent-hidden="">
                    <div style={{ marginBottom: '6px', fontFamily: 'var(--sans)', fontWeight: 500 }}>
                      {t('请立即妥善保存此令牌（仅展示一次）：', 'Save this token now (shown once):')}
                    </div>
                    <code>{freshToken}</code>
                  </div>
                )}

                {agentTokens.length > 0 && (
                  <ul className="bc-timeline" style={{ marginTop: '12px' }}>
                    {agentTokens.map((tok) => (
                      <li key={tok.tokenId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div>
                          <strong style={{ fontWeight: 500 }}>{tok.label}</strong>{' '}
                          <span className="bc-pill" data-tone="sky">{tok.maxRiskTier}</span>
                          <div className="fioly-dt-cell-sub">{tok.tokenPrefix}… · {tok.tokenId}</div>
                        </div>
                        {!tok.revokedAt && (
                          <Button
                            type="button"
                            className="bc-btn-danger"
                            style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                            aria-label={`${t('吊销委托令牌', 'Revoke token')} ${tok.tokenId}`}
                            data-agent-confirm={t(`吊销委托令牌 ${tok.label}`, `Revoke token ${tok.label}`)}
                            onClick={() => {
                              void client.revokeAgentToken(tok.tokenId).then(refreshAll).catch((reason) => setSettingsError(errorMessage(reason)))
                            }}
                          >
                            {t('吊销', 'Revoke')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </TabsPanel>

          <TabsPanel value="studio" className="bc-panel">
            {section === 'studio' && (
              <Suspense
                fallback={
                  <div className="bc-card" style={{ padding: '24px', color: 'var(--bc-ink-2)' }}>
                    {t('正在加载定制对象与规则工作台…', 'Loading schema & rules studio…')}
                  </div>
                }
              >
                <LazyBusinessStudioTabs
                  client={client}
                  members={members}
                  employees={employees}
                  services={services}
                  describe={describe}
                  onNeedsApproval={(approvalId) => setActiveApprovalId(approvalId)}
                  onRefreshWorkspace={refreshAll}
                  onToast={view.toast}
                />
              </Suspense>
            )}
          </TabsPanel>

          <TabsPanel value="analytics" className="bc-panel">
            {section === 'analytics' && (
              <Suspense
                fallback={
                  <div className="bc-card" style={{ padding: '24px', color: 'var(--bc-ink-2)' }}>
                    {t('正在按需加载端侧分析工作台…', 'Loading local analytics studio…')}
                  </div>
                }
              >
                <LazyConnectedAnalyticsStudio
                  api={view.api}
                  injectedQuery={injectedAnalyticsQuery}
                  onToast={view.toast}
                  onProposeFollowUp={(proposal) => {
                    void runCommand(
                      'task.create',
                      {
                        title: proposal.title,
                        description: `${proposal.rationale} (${proposal.sourceReportTitle} · ${proposal.sourceResultDigest.slice(0, 12)})`,
                        priority: 'normal',
                      },
                      { successText: t('已按分析建议通过命令网关创建跟进任务。', 'Follow-up task proposed via CommandGateway.') },
                    ).catch((reason) => view.toast(errorMessage(reason)))
                  }}
                />
              </Suspense>
            )}
          </TabsPanel>

          <TabsPanel value="knowledge" className="bc-panel">
            {section === 'knowledge' && (
              <Suspense
                fallback={
                  <div className="bc-card" style={{ padding: '24px', color: 'var(--bc-ink-2)' }}>
                    {t('正在加载企业知识库…', 'Loading enterprise knowledge base…')}
                  </div>
                }
              >
                <LazyConnectedKnowledgeCenter
                  api={view.api}
                  focusedDoc={focusedKnowledgeDoc}
                  onToast={view.toast}
                />
              </Suspense>
            )}
          </TabsPanel>
        </section>

        {copilotOpen && (
          <BusinessAssistantRail
            client={client}
            activeSection={section}
            selectedEntity={selectedEntityForAssistant}
            members={members}
            employees={employees}
            services={services}
            appointments={appointments}
            tasks={tasks}
            approvals={approvals}
            activeScenario={activeScenario}
            approvalModalOpen={Boolean(activeApprovalId)}
            onCollapse={() => setCopilotOpen(false)}
            onRefreshWorkspace={refreshAll}
            onOpenApproval={(approvalId) => setActiveApprovalId(approvalId)}
            onOpenAnalytics={(handoff) => {
              setInjectedAnalyticsQuery({
                sql: handoff.sql,
                chartKind: handoff.chartKind,
                title: handoff.title,
                nonce: Date.now(),
              })
              setSection('analytics')
            }}
            onOpenCitation={(handoff) => {
              setFocusedKnowledgeDoc({
                docId: handoff.docId,
                relPath: handoff.relPath,
                heading: handoff.heading,
                lineStart: handoff.lineStart,
                lineEnd: handoff.lineEnd,
                nonce: Date.now(),
              })
              setSection('knowledge')
            }}
            onNavigateSection={handleNavigateFromAssistant}
            onToast={view.toast}
          />
        )}
      </Tabs>

      <Drawer
        side="right"
        modal={false}
        open={detailTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDetailTarget(null)
        }}
      >
        <DrawerContent className="bc-detail-drawer" initialFocus="content">
          {detailTarget && (
            <>
              <div className="bc-detail-head">
                <div>
                  <span className="bc-nav-kicker">
                    {detailTarget.kind === 'member'
                      ? detailTarget.entity.memberId
                      : detailTarget.entity.employeeId}
                  </span>
                  <DrawerTitle>{detailTarget.entity.name}</DrawerTitle>
                  <DrawerDescription>
                    {detailTarget.entity.accountId
                      ? t(`已绑定账号：${detailTarget.entity.accountId}`, `Bound account: ${detailTarget.entity.accountId}`)
                      : t('未绑定登录账号（支持独立建档与后续无缝绑定）', 'Unbound profile (can bind a login account anytime)')}
                  </DrawerDescription>
                </div>
                <DrawerClose className="vb-icon" aria-label={t('关闭详情抽屉', 'Close detail drawer')}>
                  <X size={18} />
                </DrawerClose>
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  className="bc-btn-primary"
                  onClick={() => {
                    if (detailTarget.kind === 'member') openEditMember(detailTarget.entity)
                    else openEditEmployee(detailTarget.entity)
                  }}
                >
                  <PencilLine size={15} aria-hidden="true" />
                  {t('编辑资料', 'Edit')}
                </Button>
                <Button
                  type="button"
                  className="bc-btn-danger"
                  data-agent-confirm={t(`归档 ${detailTarget.entity.name}`, `Archive ${detailTarget.entity.name}`)}
                  onClick={() => {
                    const cmd = detailTarget.kind === 'member' ? 'member.archive' : 'employee.archive'
                    const payload =
                      detailTarget.kind === 'member'
                        ? { memberId: detailTarget.entity.memberId }
                        : { employeeId: detailTarget.entity.employeeId }
                    void runCommand(cmd, payload, {
                      expectedRevision: detailTarget.entity.revision,
                      successText: t('记录已归档。', 'Record archived.'),
                    }).catch((reason) => view.toast(errorMessage(reason)))
                  }}
                >
                  {t('归档记录', 'Archive')}
                </Button>
              </div>

              <dl className="bc-detail-dl">
                <div>
                  <dt>{t('状态', 'Status')}</dt>
                  <dd><span className="bc-pill" data-tone={statusTone(detailTarget.entity.status)}>{detailTarget.entity.status}</span></dd>
                </div>
                <div>
                  <dt>{t('手机', 'Phone')}</dt>
                  <dd>{detailTarget.entity.phone || '—'}</dd>
                </div>
                <div>
                  <dt>{t('邮箱', 'Email')}</dt>
                  <dd>{detailTarget.entity.email || '—'}</dd>
                </div>
                {detailTarget.kind === 'member' ? (
                  <>
                    <div>
                      <dt>{t('会员等级', 'Tier')}</dt>
                      <dd>{detailTarget.entity.tier}</dd>
                    </div>
                    <div>
                      <dt>{t('负责人', 'Owner')}</dt>
                      <dd>
                        {detailTarget.entity.ownerEmployeeId
                          ? employeeNameById.get(detailTarget.entity.ownerEmployeeId) ?? detailTarget.entity.ownerEmployeeId
                          : t('未分配', 'Unassigned')}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('备注', 'Notes')}</dt>
                      <dd>{detailTarget.entity.notes || '—'}</dd>
                    </div>
                  </>
                ) : (
                  <div>
                    <dt>{t('角色', 'Role')}</dt>
                    <dd>{detailTarget.entity.role}</dd>
                  </div>
                )}
                <div>
                  <dt>{t('修订版本', 'Revision')}</dt>
                  <dd>r{detailTarget.entity.revision}</dd>
                </div>
              </dl>

              <div>
                <div className="bc-nav-kicker" style={{ marginBottom: '8px' }}>
                  {t('近期变更记录', 'Recent Activity')}
                </div>
                {detailAudit.length === 0 ? (
                  <p className="vb-muted" style={{ margin: 0, fontSize: '13px' }}>
                    {t('暂无关联审计事件', 'No linked audit events yet.')}
                  </p>
                ) : (
                  <ul className="bc-timeline">
                    {detailAudit.map((entry) => (
                      <li key={entry.auditId}>
                        <div style={{ fontWeight: 500 }}>{entry.commandId}</div>
                        <div style={{ color: 'var(--air-ink-2)' }}>{entry.summary}</div>
                        <div className="fioly-dt-cell-sub">{formatDateTime(entry.createdAt)}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </DrawerContent>
      </Drawer>

      {memberModal && (
        <Dialog open onOpenChange={(open) => { if (!open && !mBusy) setMemberModal(null) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>
                {memberModal.mode === 'edit' ? t('编辑会员资料', 'Edit Member') : t('新增会员档案', 'New Member')}
              </DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭会员弹窗', 'Close member dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitMemberForm()
              }}
            >
              <Field className="bc-field" invalid={Boolean(mError && !mName.trim()) || undefined}>
                <FieldLabel>{t('会员姓名', 'Member name')}</FieldLabel>
                <Input value={mName} onValueChange={setMName} required placeholder={t('例如：林悦', 'e.g., Lin Yue')} />
              </Field>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('手机号', 'Member phone')}</FieldLabel>
                  <Input value={mPhone} onValueChange={setMPhone} placeholder="13800138000" />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('电子邮箱', 'Member email')}</FieldLabel>
                  <Input type="email" value={mEmail} onValueChange={setMEmail} placeholder="member@example.com" />
                </Field>
              </div>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('会员等级', 'Member tier')}</FieldLabel>
                  <Input value={mTier} onValueChange={setMTier} placeholder="VIP / standard" />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('专属负责人', 'Assigned employee')}</FieldLabel>
                  <Select
                    items={[
                      { value: '__none', label: t('暂不分配', 'Unassigned') },
                      ...employees.map((e) => ({ value: e.employeeId, label: `${e.employeeId} ${e.name}` })),
                    ]}
                    value={mOwnerId}
                    onValueChange={(value) => setMOwnerId(value ?? '__none')}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      <SelectItem value="__none" className="bc-select-item">
                        {t('暂不分配', 'Unassigned')}
                        <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                      </SelectItem>
                      {employees.map((emp) => (
                        <SelectItem key={emp.employeeId} value={emp.employeeId} className="bc-select-item">
                          {emp.employeeId} {emp.name}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              <Field className="bc-switch-row">
                <div>
                  <FieldLabel>{t('暂不绑定登录账号（无账号建档）', 'Unbound member (accountId = null)')}</FieldLabel>
                  <FieldDescription>
                    {t('会员无需注册即可建档、预约和记账，后续随时绑定账号。', 'Create profile without an auth account.')}
                  </FieldDescription>
                </div>
                <Switch checked={mUnbound} onCheckedChange={setMUnbound}>
                  <SwitchThumb />
                </Switch>
              </Field>
              {!mUnbound && (
                <Field className="bc-field">
                  <FieldLabel>{t('关联登录账号 ID', 'Linked account ID')}</FieldLabel>
                  <Input value={mAccountId} onValueChange={setMAccountId} placeholder="user_..." />
                </Field>
              )}
              <Field className="bc-field">
                <FieldLabel>{t('会员备注', 'Member notes')}</FieldLabel>
                <Textarea rows={2} value={mNotes} onValueChange={setMNotes} />
              </Field>
              {mError && <div className="bc-alert" role="alert">{mError}</div>}
              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setMemberModal(null)}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={mBusy}>
                  {mBusy ? t('保存中…', 'Saving…') : t('保存会员', 'Save Member')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {employeeModal && (
        <Dialog open onOpenChange={(open) => { if (!open && !eBusy) setEmployeeModal(null) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>
                {employeeModal.mode === 'edit' ? t('编辑员工资料', 'Edit Employee') : t('新增员工档案', 'New Employee')}
              </DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭员工弹窗', 'Close employee dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitEmployeeForm()
              }}
            >
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('员工姓名', 'Employee name')}</FieldLabel>
                  <Input value={eName} onValueChange={setEName} required />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('岗位角色', 'Employee role')}</FieldLabel>
                  <Input value={eRole} onValueChange={setERole} placeholder="coach / advisor / manager" />
                </Field>
              </div>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('员工手机', 'Employee phone')}</FieldLabel>
                  <Input value={ePhone} onValueChange={setEPhone} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('员工邮箱', 'Employee email')}</FieldLabel>
                  <Input type="email" value={eEmail} onValueChange={setEEmail} />
                </Field>
              </div>
              <Field className="bc-switch-row">
                <div>
                  <FieldLabel>{t('暂不绑定员工账号', 'Unbound employee (accountId = null)')}</FieldLabel>
                </div>
                <Switch checked={eUnbound} onCheckedChange={setEUnbound}>
                  <SwitchThumb />
                </Switch>
              </Field>
              {!eUnbound && (
                <Field className="bc-field">
                  <FieldLabel>{t('员工关联账号 ID', 'Employee account ID')}</FieldLabel>
                  <Input value={eAccountId} onValueChange={setEAccountId} />
                </Field>
              )}
              {eError && <div className="bc-alert" role="alert">{eError}</div>}
              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setEmployeeModal(null)}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={eBusy}>
                  {eBusy ? t('保存中…', 'Saving…') : t('保存员工', 'Save Employee')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {serviceModalOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !sBusy) setServiceModalOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>{t('新增服务项目', 'New Service')}</DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭服务弹窗', 'Close service dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitServiceForm()
              }}
            >
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('服务名称', 'Service name')}</FieldLabel>
                  <Input value={sName} onValueChange={setSName} required placeholder={t('普拉提私教课', 'Pilates 1:1')} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('英文名称', 'English name')}</FieldLabel>
                  <Input value={sNameEn} onValueChange={setSNameEn} placeholder="Pilates 1:1" />
                </Field>
              </div>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('时长（分钟）', 'Duration (minutes)')}</FieldLabel>
                  <Input inputMode="numeric" value={sMinutes} onValueChange={setSMinutes} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('默认席位容量', 'Default capacity')}</FieldLabel>
                  <Input inputMode="numeric" value={sCapacity} onValueChange={setSCapacity} />
                </Field>
              </div>
              <Field className="bc-field">
                <FieldLabel>{t('价格（元）', 'Price (CNY)')}</FieldLabel>
                <Input inputMode="decimal" value={sPriceYuan} onValueChange={setSPriceYuan} />
              </Field>
              <Field className="bc-field">
                <FieldLabel>{t('服务说明', 'Service description')}</FieldLabel>
                <Textarea rows={2} value={sDesc} onValueChange={setSDesc} />
              </Field>
              {sError && <div className="bc-alert" role="alert">{sError}</div>}
              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setServiceModalOpen(false)}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={sBusy}>
                  {sBusy ? t('创建中…', 'Creating…') : t('保存服务', 'Save Service')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {appointmentModalOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !aBusy) setAppointmentModalOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>{t('新建服务预约', 'Book Appointment')}</DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭预约弹窗', 'Close appointment dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitAppointmentForm()
              }}
            >
              <Field className="bc-field">
                <FieldLabel>{t('预约服务', 'Booking service')}</FieldLabel>
                <Select
                  items={services.map((s) => ({ value: s.serviceId, label: s.name }))}
                  value={aServiceId}
                  onValueChange={setAServiceId}
                  placeholder={t('选择服务', 'Select service')}
                >
                  <SelectTrigger className="bc-select-trigger">
                    <SelectValue />
                    <ChevronDown size={14} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="bc-select-content">
                    {services.map((s) => (
                      <SelectItem key={s.serviceId} value={s.serviceId} className="bc-select-item">
                        {s.name}
                        <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('预约会员', 'Booking member')}</FieldLabel>
                  <Select
                    items={members.map((m) => ({ value: m.memberId, label: `${m.memberId} ${m.name}` }))}
                    value={aMemberId}
                    onValueChange={setAMemberId}
                    placeholder={t('选择会员', 'Select member')}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {members.map((m) => (
                        <SelectItem key={m.memberId} value={m.memberId} className="bc-select-item">
                          {m.memberId} {m.name}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('授课教练/顾问', 'Booking coach')}</FieldLabel>
                  <Select
                    items={employees.map((e) => ({ value: e.employeeId, label: `${e.employeeId} ${e.name}` }))}
                    value={aCoachId}
                    onValueChange={setACoachId}
                    placeholder={t('选择员工', 'Select coach')}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {employees.map((e) => (
                        <SelectItem key={e.employeeId} value={e.employeeId} className="bc-select-item">
                          {e.employeeId} {e.name}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('开始时间', 'Start time')}</FieldLabel>
                  <Input type="datetime-local" value={aStart} onValueChange={setAStart} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('时长（分钟）', 'Booking duration (min)')}</FieldLabel>
                  <Input inputMode="numeric" value={aDurationMin} onValueChange={setADurationMin} />
                </Field>
              </div>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('预约席位', 'Seats booked')}</FieldLabel>
                  <Input inputMode="numeric" value={aSeats} onValueChange={setASeats} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('预约备注', 'Appointment notes')}</FieldLabel>
                  <Input value={aNotes} onValueChange={setANotes} />
                </Field>
              </div>
              {aError && <div className="bc-alert" role="alert">{aError}</div>}
              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setAppointmentModalOpen(false)}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={aBusy}>
                  {aBusy ? t('提交中…', 'Booking…') : t('确认预约', 'Confirm Booking')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {taskModalOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !tBusy) setTaskModalOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>{t('新建业务任务', 'New Task')}</DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭任务弹窗', 'Close task dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitTaskForm()
              }}
            >
              <Field className="bc-field" invalid={Boolean(tError && !tTitle.trim()) || undefined}>
                <FieldLabel>{t('任务标题', 'Task title')}</FieldLabel>
                <Input value={tTitle} onValueChange={setTTitle} required />
                {tError && <FieldError match>{tError}</FieldError>}
              </Field>
              <Field className="bc-field">
                <FieldLabel>{t('任务描述', 'Task description')}</FieldLabel>
                <Textarea rows={2} value={tDesc} onValueChange={setTDesc} />
              </Field>
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('任务优先级', 'Task priority')}</FieldLabel>
                  <Select
                    items={[
                      { value: 'low', label: 'low' },
                      { value: 'normal', label: 'normal' },
                      { value: 'high', label: 'high' },
                      { value: 'urgent', label: 'urgent' },
                    ]}
                    value={tPriority}
                    onValueChange={(value) => {
                      if (value) setTPriority(value as BusinessTaskPriority)
                    }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {(['low', 'normal', 'high', 'urgent'] as const).map((p) => (
                        <SelectItem key={p} value={p} className="bc-select-item">
                          {p}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('任务执行人', 'Task assignee')}</FieldLabel>
                  <Select
                    items={[
                      { value: '__none', label: t('未指派', 'Unassigned') },
                      ...employees.map((e) => ({ value: e.employeeId, label: `${e.employeeId} ${e.name}` })),
                    ]}
                    value={tAssigneeId}
                    onValueChange={(value) => setTAssigneeId(value ?? '__none')}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      <SelectItem value="__none" className="bc-select-item">
                        {t('未指派', 'Unassigned')}
                        <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                      </SelectItem>
                      {employees.map((e) => (
                        <SelectItem key={e.employeeId} value={e.employeeId} className="bc-select-item">
                          {e.employeeId} {e.name}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              <Field className="bc-field">
                <FieldLabel>{t('关联会员', 'Linked member')}</FieldLabel>
                <Select
                  items={[
                    { value: '__none', label: t('不关联', 'None') },
                    ...members.map((m) => ({ value: m.memberId, label: `${m.memberId} ${m.name}` })),
                  ]}
                  value={tMemberId}
                  onValueChange={(value) => setTMemberId(value ?? '__none')}
                >
                  <SelectTrigger className="bc-select-trigger">
                    <SelectValue />
                    <ChevronDown size={14} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="bc-select-content">
                    <SelectItem value="__none" className="bc-select-item">
                      {t('不关联', 'None')}
                      <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                    </SelectItem>
                    {members.map((m) => (
                      <SelectItem key={m.memberId} value={m.memberId} className="bc-select-item">
                        {m.memberId} {m.name}
                        <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setTaskModalOpen(false)}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={tBusy}>
                  {tBusy ? t('创建中…', 'Creating…') : t('创建任务', 'Create Task')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {csvOpen && (
        <BusinessCsvImport
          client={client}
          onClose={() => setCsvOpen(false)}
          onNeedsApproval={(approvalId) => setActiveApprovalId(approvalId)}
          onImported={() => {
            view.toast(t('CSV 会员导入已完成。', 'CSV member import completed.'))
            refreshAll()
          }}
        />
      )}

      <BusinessScenarioDialog
        open={scenarioDialogOpen}
        client={client}
        initialCatalog={scenarioCatalog}
        onOpenChange={setScenarioDialogOpen}
        onLoaded={(res, pack) => {
          setScenarioCatalog((prev) =>
            prev
              ? {
                  ...prev,
                  activePackId: res.packId,
                  activeLoadedAt: res.loadedAt,
                  liveCounts: res.counts,
                }
              : prev,
          )
          view.toast(
            t(
              `已载入黄金场景「${pack?.title ?? res.title}」（已保留账号与安全密钥）。`,
              `Loaded golden scenario "${pack?.titleEn ?? res.title}".`,
            ),
          )
          refreshAll()
        }}
        onReset={(res) => {
          setScenarioCatalog((prev) =>
            prev
              ? {
                  ...prev,
                  activePackId: null,
                  activeLoadedAt: res.loadedAt,
                  liveCounts: res.counts,
                }
              : prev,
          )
          view.toast(
            t(
              '已清空演示业务数据，登录账号与 P-256 安全密钥已保留。',
              'Business demo data reset; auth and keys preserved.',
            ),
          )
          refreshAll()
        }}
      />

      {activeApprovalId && (
        <BusinessApprovalSheet
          client={client}
          approvalId={activeApprovalId}
          actorId={view.user.id}
          scopeKey={scopeKey}
          onClose={() => setActiveApprovalId(null)}
          onConfirmed={() => {
            setActiveApprovalId(null)
            view.toast(t('高风险操作已由人工确认并执行。', 'Confirmed and executed.'))
            refreshAll()
          }}
          onCancelled={() => {
            setActiveApprovalId(null)
            view.toast(t('已拒绝并取消该审批单。', 'Approval rejected and cancelled.'))
            refreshAll()
          }}
        />
      )}
    </div>
  )
}
