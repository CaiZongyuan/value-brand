'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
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
import type {
  BusinessDescribe,
  BusinessEmployee,
  BusinessMember,
  BusinessService,
} from '../../packages/contracts/business'
import {
  MAX_INDEXED_FIELDS_PER_OBJECT,
  type BusinessDefinitionDoc,
  type BusinessRuleRecord,
  type DefinitionPatchOp,
  type DefinitionPlanData,
  type DynamicFieldType,
  type DynamicRecordQueryResult,
  type DynamicRecordView,
  type ObjectDef,
  type PureTemplateExport,
  type RelationOnDelete,
  type RuleEventKind,
  type RuleFilterOp,
  type SubjectScope,
  type TemplateUpgradePlanData,
} from '../../packages/contracts/business-definition'
import type { BusinessClient } from '../../packages/client-runtime/business'
import {
  PilatesProgressApp,
  createMemoryPilatesStore,
  type PilatesProgressRecord,
} from '../../packages/light-apps/pilates-progress'
import { FiolyDataTable, stableRowLabel, type FiolyColumn } from '../../packages/ui/DataTable'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import {
  Check,
  ChevronDown,
  Download,
  Plus,
  RefreshCcw,
  RefreshCw,
  Sparkles,
  Workflow,
  X,
} from '../../packages/ui/icons'
import { errorMessage } from './ui'

export type BusinessStudioTabsProps = {
  client: BusinessClient
  members: readonly BusinessMember[]
  employees: readonly BusinessEmployee[]
  services: readonly BusinessService[]
  describe: BusinessDescribe | null
  onNeedsApproval: (approvalId: string) => void
  onRefreshWorkspace: () => void
  onToast: (message: string) => void
}

type StudioSubTab = 'schema' | 'records' | 'rules' | 'template'

type RollbackPlanData = {
  definitionId: string
  baseRevision: number
  targetRevision: number
  nextRevision: number
  planDigest: string
  rollbackable: boolean
  restoredObjects: string[]
  restoredFields: string[]
  recordsToRestore: number
}

const FIELD_TYPES: readonly DynamicFieldType[] = [
  'string',
  'text',
  'boolean',
  'integer',
  'decimal',
  'date',
  'datetime',
  'enum',
  'relation',
  'fileRef',
]

const SUBJECT_SCOPES: readonly SubjectScope[] = ['none', 'member', 'employee', 'team']
const RELATION_ON_DELETE: readonly RelationOnDelete[] = ['restrict', 'nullify', 'cascade_archive']
const RULE_EVENT_KINDS: readonly RuleEventKind[] = [
  'record.created',
  'record.updated',
  'record.archived',
  'record.upserted',
]
const RULE_FILTER_OPS: readonly RuleFilterOp[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is_null',
  'is_due',
  'changed_to',
]
const RULE_ACTION_COMMANDS = [
  'task.create',
  'record.create',
  'record.update',
  'member.update',
  'appointment.book',
  'member.batch_assign',
  'record.archive',
] as const

const PILATES_PROGRESS_OBJECT_PRESET: ObjectDef = {
  universalId: 'vivian.object.pilates_progress',
  id: 'pilates_progress',
  label: { zhCN: '普拉提成长档案', en: 'Pilates Progress' },
  storage: 'dataspace_collection',
  subjectScope: 'member',
  origin: 'custom',
  status: 'active',
  fields: [
    {
      universalId: 'vivian.field.pilates_progress.sessionDate',
      id: 'sessionDate',
      label: { zhCN: '训练日期', en: 'Session Date' },
      type: 'date',
      required: true,
      indexed: true,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.postureScore',
      id: 'postureScore',
      label: { zhCN: '体态评分', en: 'Posture Score' },
      type: 'integer',
      required: true,
      indexed: true,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.coreEnduranceSec',
      id: 'coreEnduranceSec',
      label: { zhCN: '核心耐力(秒)', en: 'Core Endurance (sec)' },
      type: 'integer',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.flexibilityScore',
      id: 'flexibilityScore',
      label: { zhCN: '柔韧评分', en: 'Flexibility Score' },
      type: 'integer',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.focusArea',
      id: 'focusArea',
      label: { zhCN: '重点部位', en: 'Focus Area' },
      type: 'enum',
      required: true,
      indexed: true,
      options: ['core', 'spine', 'pelvic', 'postpartum', 'rehab'],
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.coachNotes',
      id: 'coachNotes',
      label: { zhCN: '教练评估', en: 'Coach Notes' },
      type: 'text',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.memberFeedback',
      id: 'memberFeedback',
      label: { zhCN: '会员自评', en: 'Member Feedback' },
      type: 'text',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.nextGoal',
      id: 'nextGoal',
      label: { zhCN: '下阶段目标', en: 'Next Goal' },
      type: 'string',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
    {
      universalId: 'vivian.field.pilates_progress.photoFileRef',
      id: 'photoFileRef',
      label: { zhCN: '体态进度照', en: 'Progress Photo' },
      type: 'fileRef',
      required: false,
      indexed: false,
      origin: 'custom',
      status: 'active',
    },
  ],
}

const DEFAULT_INCOMING_TEMPLATE_JSON = JSON.stringify(
  {
    templateId: 'vivian_club',
    templateVersion: '1.1.0',
    title: 'Vivian Club 会员俱乐部 v1.1',
    roles: ['owner', 'manager', 'consultant', 'coach', 'stylist', 'mentor', 'ops'],
    memberTiers: ['silver', 'gold', 'vip', 'black'],
    objects: [
      {
        universalId: 'vivian.object.member_intake',
        id: 'member_intake',
        label: { zhCN: '会员建档与健康评估', en: 'Member Intake & Assessment' },
        storage: 'dataspace_collection',
        subjectScope: 'member',
        origin: 'template',
        status: 'active',
        fields: [
          {
            universalId: 'vivian.field.member_intake.goal',
            id: 'goal',
            label: { zhCN: '核心目标', en: 'Primary Goal' },
            type: 'string',
            required: false,
            indexed: true,
            origin: 'template',
            status: 'active',
          },
          {
            universalId: 'vivian.field.member_intake.allergies',
            id: 'allergies',
            label: { zhCN: '过敏与注意事项', en: 'Allergies & Notes' },
            type: 'text',
            required: false,
            indexed: false,
            origin: 'template',
            status: 'active',
          },
          {
            universalId: 'vivian.field.member_intake.preferredTime',
            id: 'preferredTime',
            label: { zhCN: '偏好上课时段', en: 'Preferred Time' },
            type: 'enum',
            required: false,
            indexed: true,
            options: ['morning', 'afternoon', 'evening'],
            origin: 'template',
            status: 'active',
          },
        ],
      },
      { ...PILATES_PROGRESS_OBJECT_PRESET, origin: 'template' },
    ],
    views: [],
  },
  null,
  2,
)

function normalizeDefinitionDoc(raw: unknown): BusinessDefinitionDoc {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    templateId: typeof obj.templateId === 'string' ? obj.templateId : undefined,
    templateVersion: typeof obj.templateVersion === 'string' ? obj.templateVersion : undefined,
    title: typeof obj.title === 'string' ? obj.title : '',
    roles: Array.isArray(obj.roles) ? obj.roles.map(String) : [],
    memberTiers: Array.isArray(obj.memberTiers) ? obj.memberTiers.map(String) : [],
    serviceIds: Array.isArray(obj.serviceIds) ? obj.serviceIds.map(String) : [],
    teamIds: Array.isArray(obj.teamIds) ? obj.teamIds.map(String) : [],
    spaceId: typeof obj.spaceId === 'string' && obj.spaceId ? obj.spaceId : 'business_workspace',
    objects: Array.isArray(obj.objects) ? (obj.objects as ObjectDef[]) : [],
    views: Array.isArray(obj.views) ? (obj.views as BusinessDefinitionDoc['views']) : [],
  }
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

function parseRuleLiteral(raw: string, op: RuleFilterOp): unknown {
  const trimmed = raw.trim()
  if (op === 'is_null') return trimmed !== 'false'
  if (op === 'in') {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return Number(trimmed)
  return trimmed
}

export function BusinessStudioTabs({
  client,
  members,
  describe,
  onNeedsApproval,
  onRefreshWorkspace,
  onToast,
}: BusinessStudioTabsProps) {
  useLocale()
  const zh = getLocale() !== 'en'

  const [subTab, setSubTab] = useState<StudioSubTab>('schema')
  const [definitionRevision, setDefinitionRevision] = useState<number>(describe?.definitionRevision ?? 0)
  const [definition, setDefinition] = useState<BusinessDefinitionDoc>(() =>
    normalizeDefinitionDoc(describe?.definition),
  )
  const [studioLoading, setStudioLoading] = useState(false)
  const [studioError, setStudioError] = useState('')

  const [activePlan, setActivePlan] = useState<{
    plan: DefinitionPlanData
    ops: DefinitionPatchOp[]
    summary: string
  } | null>(null)
  const [planBusy, setPlanBusy] = useState(false)

  const [addFieldOpen, setAddFieldOpen] = useState(false)
  const [afObjectId, setAfObjectId] = useState('')
  const [afFieldId, setAfFieldId] = useState('')
  const [afLabelZh, setAfLabelZh] = useState('')
  const [afLabelEn, setAfLabelEn] = useState('')
  const [afType, setAfType] = useState<DynamicFieldType>('string')
  const [afRequired, setAfRequired] = useState(false)
  const [afIndexed, setAfIndexed] = useState(false)
  const [afOptions, setAfOptions] = useState('')
  const [afTargetObject, setAfTargetObject] = useState('business_members')
  const [afOnDelete, setAfOnDelete] = useState<RelationOnDelete>('restrict')
  const [afError, setAfError] = useState('')

  const [addObjectOpen, setAddObjectOpen] = useState(false)
  const [aoId, setAoId] = useState('')
  const [aoLabelZh, setAoLabelZh] = useState('')
  const [aoLabelEn, setAoLabelEn] = useState('')
  const [aoScope, setAoScope] = useState<SubjectScope>('member')
  const [aoUsePilatesPreset, setAoUsePilatesPreset] = useState(false)
  const [aoError, setAoError] = useState('')

  const [rollbackTargetRev, setRollbackTargetRev] = useState<string>('1')
  const [rollbackPlan, setRollbackPlan] = useState<RollbackPlanData | null>(null)
  const [rollbackBusy, setRollbackBusy] = useState(false)

  const [selectedObjectId, setSelectedObjectId] = useState<string>('member_intake')
  const [recordsResult, setRecordsResult] = useState<DynamicRecordQueryResult | null>(null)
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [createRecordOpen, setCreateRecordOpen] = useState(false)
  const [crSubjectId, setCrSubjectId] = useState<string>('')
  const [crValues, setCrValues] = useState<Record<string, string>>({})
  const [crJsonFallback, setCrJsonFallback] = useState('{}')
  const [crError, setCrError] = useState('')
  const [crBusy, setCrBusy] = useState(false)

  const [rules, setRules] = useState<BusinessRuleRecord[]>([])
  const [rulesLoading, setRulesLoading] = useState(false)
  const [ruleModalOpen, setRuleModalOpen] = useState(false)
  const [rName, setRName] = useState('')
  const [rObjectId, setRObjectId] = useState('member_intake')
  const [rEventKind, setREventKind] = useState<RuleEventKind>('record.updated')
  const [rWatchFields, setRWatchFields] = useState('goal')
  const [rFilterField, setRFilterField] = useState('goal')
  const [rFilterOp, setRFilterOp] = useState<RuleFilterOp>('eq')
  const [rFilterValue, setRFilterValue] = useState('postpartum')
  const [rActionCmd, setRActionCmd] = useState<string>('task.create')
  const [rActionTemplate, setRActionTemplate] = useState(
    '{\n  "title": "跟进会员健康建档变更",\n  "priority": "high"\n}',
  )
  const [rMaxPerHour, setRMaxPerHour] = useState('60')
  const [rError, setRError] = useState('')
  const [rBusy, setRBusy] = useState(false)

  const [incomingTemplateJson, setIncomingTemplateJson] = useState(DEFAULT_INCOMING_TEMPLATE_JSON)
  const [upgradePlan, setUpgradePlan] = useState<TemplateUpgradePlanData | null>(null)
  const [upgradeBusy, setUpgradeBusy] = useState(false)
  const [exportedTemplate, setExportedTemplate] = useState<PureTemplateExport | null>(null)
  const [exportBusy, setExportBusy] = useState(false)

  const memberNameById = useMemo(
    () => new Map(members.map((m) => [m.memberId, m.name])),
    [members],
  )

  const pilatesFallbackStore = useMemo(() => {
    const firstMemberId = members[0]?.memberId
    const seeded: PilatesProgressRecord[] = firstMemberId
      ? [
          {
            recordId: 'pil_preview_001',
            subjectId: firstMemberId,
            sessionDate: '2027-01-01',
            postureScore: 84,
            coreEnduranceSec: 85,
            flexibilityScore: 79,
            focusArea: 'core',
            coachNotes: '核心激活良好，下节加强骨盆中立位控制',
            memberFeedback: '',
            nextGoal: '平板支撑突破 100 秒',
            photoFileRef: null,
            revision: 1,
            updatedAt: Date.now(),
          },
        ]
      : []
    return createMemoryPilatesStore(seeded)
  }, [members])

  const loadDefinitionAndRules = useCallback(async () => {
    setStudioLoading(true)
    setStudioError('')
    try {
      const [defRes, rulesRes] = await Promise.all([
        client.commandExecute('definition.get', { input: {} }).catch(() => null),
        client.commandExecute('rule.list', { input: {} }).catch(() => null),
      ])

      if (defRes?.data && typeof defRes.data === 'object') {
        const d = defRes.data as { definitionRevision?: number; definition?: unknown }
        if (typeof d.definitionRevision === 'number') {
          setDefinitionRevision(d.definitionRevision)
          if (d.definitionRevision >= 2) {
            setRollbackTargetRev(String(d.definitionRevision - 1))
          }
        }
        if (d.definition) {
          setDefinition(normalizeDefinitionDoc(d.definition))
        }
      } else if (describe) {
        setDefinitionRevision(describe.definitionRevision)
        setDefinition(normalizeDefinitionDoc(describe.definition))
      }

      if (rulesRes?.data && typeof rulesRes.data === 'object') {
        const r = rulesRes.data as { rules?: BusinessRuleRecord[] }
        setRules(Array.isArray(r.rules) ? r.rules : [])
      }
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setStudioLoading(false)
    }
  }, [client, describe])

  useEffect(() => {
    void loadDefinitionAndRules()
  }, [loadDefinitionAndRules, describe?.definitionRevision])

  const activeObjects = useMemo(
    () => definition.objects.filter((obj) => obj.status === 'active'),
    [definition.objects],
  )

  const hasLivePilatesObject = useMemo(
    () => activeObjects.some((obj) => obj.id === 'pilates_progress'),
    [activeObjects],
  )

  const recordObjectOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const obj of activeObjects) {
      map.set(obj.id, `${obj.label.zhCN || obj.id} (${obj.id})`)
    }
    if (!map.has('member_intake')) {
      map.set('member_intake', t('会员建档问卷 (member_intake)', 'Member Intake (member_intake)'))
    }
    if (!map.has('pilates_progress')) {
      map.set('pilates_progress', t('普拉提成长档案 (pilates_progress)', 'Pilates Progress (pilates_progress)'))
    }
    return Array.from(map.entries()).map(([value, label]) => ({ value, label }))
  }, [activeObjects])

  const loadRecords = useCallback(
    async (objectId: string) => {
      if (!objectId) return
      setRecordsLoading(true)
      try {
        const res = await client.commandExecute('record.query', {
          input: { objectId, limit: 100 },
        })
        if (res.data && typeof res.data === 'object') {
          setRecordsResult(res.data as DynamicRecordQueryResult)
        } else {
          setRecordsResult({
            objectId,
            spaceId: definition.spaceId,
            records: [],
            total: 0,
            queryPlan: { usedFieldIndex: false, usedLinkIndex: false, subjectScoped: false },
          })
        }
      } catch {
        setRecordsResult({
          objectId,
          spaceId: definition.spaceId,
          records: [],
          total: 0,
          queryPlan: { usedFieldIndex: false, usedLinkIndex: false, subjectScoped: false },
        })
      } finally {
        setRecordsLoading(false)
      }
    },
    [client, definition.spaceId],
  )

  useEffect(() => {
    if (subTab === 'records') {
      void loadRecords(selectedObjectId)
    }
  }, [loadRecords, selectedObjectId, subTab])

  async function runDefinitionPlan(ops: DefinitionPatchOp[], summary: string) {
    setPlanBusy(true)
    setStudioError('')
    try {
      const res = await client.commandExecute('definition.plan', {
        input: {
          expectedBaseRevision: definitionRevision,
          summary,
          ops,
        },
      })
      const plan = res.data as DefinitionPlanData
      setActivePlan({ plan, ops, summary })
      onToast(
        t(
          `定义变更计划已生成（r${plan.baseRevision} → r${plan.nextRevision}），请核对扫描统计后提交 CSCAP 审批。`,
          `Schema plan ready (r${plan.baseRevision} -> r${plan.nextRevision}).`,
        ),
      )
      return plan
    } catch (reason) {
      const msg = errorMessage(reason)
      setStudioError(msg)
      throw reason
    } finally {
      setPlanBusy(false)
    }
  }

  async function handleSubmitAddFieldPlan() {
    const objectId = afObjectId.trim()
    const fieldId = afFieldId.trim()
    if (!objectId) {
      setAfError(t('请选择目标业务对象。', 'Select a target object.'))
      return
    }
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(fieldId)) {
      setAfError(t('字段标识需以字母开头，仅含字母、数字或下划线。', 'Invalid field identifier.'))
      return
    }
    const parsedOptions =
      afType === 'enum'
        ? afOptions
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined
    if (afType === 'enum' && (!parsedOptions || parsedOptions.length === 0)) {
      setAfError(t('枚举字段请至少填写一个选项（逗号分隔）。', 'Provide at least one enum option.'))
      return
    }

    setAfError('')
    const op: DefinitionPatchOp = {
      op: 'add_field',
      objectId,
      field: {
        universalId: `custom.field.${objectId}.${fieldId}`,
        id: fieldId,
        label: { zhCN: afLabelZh.trim() || fieldId, en: afLabelEn.trim() || fieldId },
        type: afType,
        required: afRequired,
        indexed: afIndexed,
        ...(parsedOptions ? { options: parsedOptions } : {}),
        ...(afType === 'relation'
          ? { targetObject: afTargetObject.trim() || 'business_members', onDelete: afOnDelete }
          : {}),
        origin: 'custom',
        status: 'active',
      },
    }
    try {
      await runDefinitionPlan([op], `新增字段 ${objectId}.${fieldId}`)
      setAddFieldOpen(false)
      setAfFieldId('')
      setAfLabelZh('')
      setAfLabelEn('')
      setAfOptions('')
    } catch (reason) {
      setAfError(errorMessage(reason))
    }
  }

  async function handleSubmitAddObjectPlan() {
    let objectDef: ObjectDef
    if (aoUsePilatesPreset) {
      objectDef = PILATES_PROGRESS_OBJECT_PRESET
    } else {
      const id = aoId.trim()
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(id)) {
        setAoError(t('对象标识需以字母开头，仅含字母、数字或下划线。', 'Invalid object identifier.'))
        return
      }
      objectDef = {
        universalId: `custom.object.${id}`,
        id,
        label: { zhCN: aoLabelZh.trim() || id, en: aoLabelEn.trim() || id },
        storage: 'dataspace_collection',
        subjectScope: aoScope,
        origin: 'custom',
        status: 'active',
        fields: [
          {
            universalId: `custom.field.${id}.title`,
            id: 'title',
            label: { zhCN: '标题', en: 'Title' },
            type: 'string',
            required: true,
            indexed: true,
            origin: 'custom',
            status: 'active',
          },
        ],
      }
    }
    setAoError('')
    try {
      await runDefinitionPlan(
        [{ op: 'add_object', object: objectDef }],
        `新增动态对象 ${objectDef.id}`,
      )
      setAddObjectOpen(false)
      setAoId('')
      setAoLabelZh('')
      setAoLabelEn('')
      setAoUsePilatesPreset(false)
    } catch (reason) {
      setAoError(errorMessage(reason))
    }
  }

  async function handleApplyPlannedDefinition() {
    if (!activePlan) return
    setPlanBusy(true)
    setStudioError('')
    try {
      const res = await client.commandExecute('definition.apply', {
        input: {
          expectedBaseRevision: activePlan.plan.baseRevision,
          planDigest: activePlan.plan.planDigest,
          summary: activePlan.summary,
          ops: activePlan.ops,
        },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t('业务定义变更已应用。', 'Definition changes applied.'))
        setActivePlan(null)
        await loadDefinitionAndRules()
        onRefreshWorkspace()
      }
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setPlanBusy(false)
    }
  }

  async function handlePreviewRollback() {
    const targetRev = Number(rollbackTargetRev)
    if (!Number.isFinite(targetRev) || targetRev < 1) return
    setRollbackBusy(true)
    setStudioError('')
    try {
      const res = await client.commandExecute('definition.rollback_plan', {
        input: { targetRevision: targetRev },
      })
      setRollbackPlan(res.data as RollbackPlanData)
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setRollbackBusy(false)
    }
  }

  async function handleExecuteRollback() {
    const targetRev = rollbackPlan?.targetRevision ?? Number(rollbackTargetRev)
    if (!Number.isFinite(targetRev) || targetRev < 1) return
    setRollbackBusy(true)
    setStudioError('')
    try {
      const res = await client.commandExecute('definition.rollback', {
        input: { targetRevision: targetRev },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t(`已回滚至版本 r${targetRev}。`, `Rolled back to r${targetRev}.`))
        setRollbackPlan(null)
        await loadDefinitionAndRules()
        onRefreshWorkspace()
      }
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setRollbackBusy(false)
    }
  }

  const selectedObjectDef = useMemo(
    () => activeObjects.find((obj) => obj.id === selectedObjectId) ?? null,
    [activeObjects, selectedObjectId],
  )

  async function handleSubmitCreateRecord() {
    setCrBusy(true)
    setCrError('')
    try {
      let body: Record<string, unknown> = {}
      if (selectedObjectDef && selectedObjectDef.fields.length > 0) {
        for (const field of selectedObjectDef.fields.filter((f) => f.status === 'active')) {
          const raw = crValues[field.id]
          if (raw === undefined || raw === '') continue
          if (field.type === 'integer') body[field.id] = Number.parseInt(raw, 10)
          else if (field.type === 'decimal') body[field.id] = Number(raw)
          else if (field.type === 'boolean') body[field.id] = raw === 'true'
          else body[field.id] = raw
        }
      } else {
        body = JSON.parse(crJsonFallback || '{}') as Record<string, unknown>
      }

      const res = await client.commandExecute('record.create', {
        input: {
          objectId: selectedObjectId,
          ...(crSubjectId && crSubjectId !== '__none' ? { subjectId: crSubjectId } : {}),
          body,
        },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t('动态记录已创建。', 'Dynamic record created.'))
        setCreateRecordOpen(false)
        setCrValues({})
        await loadRecords(selectedObjectId)
      }
    } catch (reason) {
      setCrError(errorMessage(reason))
    } finally {
      setCrBusy(false)
    }
  }

  async function handleArchiveRecord(rec: DynamicRecordView) {
    try {
      const res = await client.commandExecute('record.archive', {
        input: { objectId: rec.objectId, recordId: rec.recordId },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t(`已归档记录 ${rec.recordId}。`, `Archived ${rec.recordId}.`))
        await loadRecords(selectedObjectId)
      }
    } catch (reason) {
      onToast(errorMessage(reason))
    }
  }

  async function handleCreateRule() {
    const name = rName.trim()
    if (!name) {
      setRError(t('请填写规则名称。', 'Enter a rule name.'))
      return
    }
    let parsedTemplate: Record<string, unknown>
    try {
      parsedTemplate = JSON.parse(rActionTemplate || '{}') as Record<string, unknown>
    } catch {
      setRError(t('动作参数模板必须是合法 JSON 对象。', 'Action template must be valid JSON.'))
      return
    }
    const maxPerHour = Number(rMaxPerHour)
    if (!Number.isFinite(maxPerHour) || maxPerHour < 1) {
      setRError(t('每小时上限需为正整数。', 'maxPerHour must be a positive integer.'))
      return
    }

    setRBusy(true)
    setRError('')
    try {
      const watchFields = rWatchFields
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
      await client.commandExecute('rule.create', {
        input: {
          objectId: rObjectId,
          name,
          eventKind: rEventKind,
          watchFields,
          filterAst: {
            kind: 'predicate',
            field: rFilterField.trim() || 'goal',
            op: rFilterOp,
            value: parseRuleLiteral(rFilterValue, rFilterOp),
          },
          actionCommandId: rActionCmd,
          actionTemplate: parsedTemplate,
          maxPerHour,
        },
      })
      setRuleModalOpen(false)
      setRName('')
      onToast(t('规则已创建（默认禁用，请点击「启用规则」经 CSCAP 审批生效）。', 'Rule created (disabled by default).'))
      setRulesLoading(true)
      const listRes = await client.commandExecute('rule.list', { input: {} })
      const data = listRes.data as { rules?: BusinessRuleRecord[] } | undefined
      setRules(Array.isArray(data?.rules) ? data.rules : [])
    } catch (reason) {
      setRError(errorMessage(reason))
    } finally {
      setRBusy(false)
      setRulesLoading(false)
    }
  }

  async function handleEnableRule(rule: BusinessRuleRecord) {
    setStudioError('')
    try {
      const res = await client.commandExecute('rule.enable', {
        input: { ruleId: rule.ruleId },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t(`规则「${rule.name}」已启用。`, `Rule "${rule.name}" enabled.`))
        await loadDefinitionAndRules()
      }
    } catch (reason) {
      setStudioError(errorMessage(reason))
    }
  }

  async function handleDisableRule(rule: BusinessRuleRecord) {
    setStudioError('')
    try {
      await client.commandExecute('rule.disable', {
        input: { ruleId: rule.ruleId, reason: 'disabled_by_admin' },
      })
      onToast(t(`规则「${rule.name}」已停用。`, `Rule "${rule.name}" disabled.`))
      await loadDefinitionAndRules()
    } catch (reason) {
      setStudioError(errorMessage(reason))
    }
  }

  async function handlePreviewTemplateUpgrade() {
    setUpgradeBusy(true)
    setStudioError('')
    try {
      const incomingTemplate = JSON.parse(incomingTemplateJson) as Record<string, unknown>
      const res = await client.commandExecute('template.upgrade_plan', {
        input: { incomingTemplate },
      })
      setUpgradePlan(res.data as TemplateUpgradePlanData)
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setUpgradeBusy(false)
    }
  }

  async function handleApplyTemplateUpgrade() {
    setUpgradeBusy(true)
    setStudioError('')
    try {
      const incomingTemplate = JSON.parse(incomingTemplateJson) as Record<string, unknown>
      const res = await client.commandExecute('template.upgrade_apply', {
        input: { incomingTemplate },
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onNeedsApproval(res.approvalId)
      } else {
        onToast(t('模板三方升级已应用。', 'Template 3-way upgrade applied.'))
        await loadDefinitionAndRules()
        onRefreshWorkspace()
      }
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setUpgradeBusy(false)
    }
  }

  async function handleExportPureTemplate() {
    setExportBusy(true)
    setStudioError('')
    try {
      const res = await client.commandExecute('template.export', { input: {} })
      setExportedTemplate(res.data as PureTemplateExport)
      onToast(t('已生成不含业务数据与隐私密钥的纯净模板 JSON。', 'Pure template JSON generated.'))
    } catch (reason) {
      setStudioError(errorMessage(reason))
    } finally {
      setExportBusy(false)
    }
  }

  function handleDownloadTemplateJson() {
    if (!exportedTemplate) return
    const blob = new Blob([JSON.stringify(exportedTemplate, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${exportedTemplate.templateId || 'template'}-${exportedTemplate.templateVersion || 'v1'}.json`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  const recordColumns: FiolyColumn<DynamicRecordView>[] = useMemo(
    () => [
      {
        id: 'recordId',
        label: t('记录编号与主体', 'Record & Subject'),
        sortable: true,
        sortValue: (row) => row.updatedAt,
        render: (row) => {
          const subjectLabel = row.subjectId
            ? `${row.subjectId} (${memberNameById.get(row.subjectId) ?? t('外部主体', 'Subject')})`
            : t('无绑定主体', 'Unscoped')
          return (
            <div className="fioly-dt-cell-stack">
              <span className="fioly-dt-cell-primary">{stableRowLabel(row.recordId, row.objectId)}</span>
              <span className="fioly-dt-cell-sub">{subjectLabel}</span>
            </div>
          )
        },
      },
      {
        id: 'body',
        label: t('字段摘要', 'Body Preview'),
        render: (row) => {
          const entries = Object.entries(row.body ?? {})
            .filter(([k]) => !k.startsWith('_'))
            .slice(0, 3)
            .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
          return (
            <span className="fioly-dt-cell-sub" style={{ color: 'var(--bc-ink-2)' }}>
              {entries.length > 0 ? entries.join(' · ') : '—'}
            </span>
          )
        },
      },
      {
        id: 'revision',
        label: t('版本', 'Rev'),
        width: '80px',
        render: (row) => <span className="bc-pill">r{row.revision}</span>,
      },
      {
        id: 'updatedAt',
        label: t('更新时间', 'Updated'),
        width: '150px',
        render: (row) => <span>{formatDateTime(row.updatedAt)}</span>,
      },
      {
        id: 'actions',
        label: t('操作', 'Action'),
        width: '110px',
        render: (row) => (
          <Button
            type="button"
            className="bc-btn-danger"
            style={{ minHeight: '30px', padding: '0 10px', fontSize: '12px' }}
            aria-label={`${t('归档动态记录', 'Archive record')} ${row.recordId}`}
            data-agent-confirm={t(`归档动态记录 ${row.recordId}`, `Archive record ${row.recordId}`)}
            onClick={() => void handleArchiveRecord(row)}
          >
            {t('归档', 'Archive')}
          </Button>
        ),
      },
    ],
    [memberNameById],
  )

  const revisionOptions = useMemo(() => {
    const out: { value: string; label: string }[] = []
    for (let r = definitionRevision - 1; r >= 1; r--) {
      out.push({ value: String(r), label: `r${r}` })
    }
    return out
  }, [definitionRevision])

  const upgradeCounts = useMemo(() => {
    if (!upgradePlan) return null
    const decisions = upgradePlan.decisions ?? []
    return {
      fastForward: decisions.filter(
        (d) => d.action === 'fast_forward_add' || d.action === 'fast_forward_update',
      ).length,
      preservedCustom: decisions.filter(
        (d) => d.action === 'preserved_custom' || d.action === 'preserved_enterprise',
      ).length,
      detached: upgradePlan.detachedToCustom?.length ?? 0,
      conflicts: upgradePlan.conflicts?.length ?? 0,
    }
  }, [upgradePlan])

  return (
    <div style={{ display: 'grid', gap: '18px' }} data-testid="business-studio-tabs">
      {studioError && (
        <div className="bc-alert" role="alert">
          {studioError}
        </div>
      )}

      <Tabs
        value={subTab}
        onValueChange={(value) => {
          if (value === 'schema' || value === 'records' || value === 'rules' || value === 'template') {
            setSubTab(value)
          }
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '16px' }}>
          <TabsList
            className="ba-mode-list"
            aria-label={t('定制与规则工作台导航', 'Schema and rules studio tabs')}
            style={{ gridTemplateColumns: 'repeat(4, minmax(0, auto))', width: 'auto' }}
          >
            <TabsTab value="schema" className="ba-mode-tab">
              {t('对象与字段定义', 'Schema & Plan')}
            </TabsTab>
            <TabsTab value="records" className="ba-mode-tab">
              {t('动态记录与普拉提', 'Records & Pilates')}
            </TabsTab>
            <TabsTab value="rules" className="ba-mode-tab">
              {t('声明式自动化规则', 'Automation Rules')}
            </TabsTab>
            <TabsTab value="template" className="ba-mode-tab">
              {t('模板演进与纯净导出', 'Template & Export')}
            </TabsTab>
          </TabsList>

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span className="bc-pill" data-tone="sky">
              {t(`定义版本 r${definitionRevision}`, `Definition r${definitionRevision}`)}
            </span>
            <Button
              type="button"
              className="bc-btn-petal"
              aria-label={t('刷新工作台元数据', 'Refresh studio metadata')}
              onClick={() => void loadDefinitionAndRules()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {t('刷新定义', 'Refresh')}
            </Button>
          </div>
        </div>

        <TabsPanel value="schema">
          <div style={{ display: 'grid', gap: '16px' }}>
            <div className="bc-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <div style={{ display: 'grid', gap: '4px' }}>
                <span className="bc-nav-kicker">
                  {definition.templateId
                    ? `${definition.templateId}@${definition.templateVersion ?? '1.0.0'} · spaceId: ${definition.spaceId}`
                    : `spaceId: ${definition.spaceId}`}
                </span>
                <h3 style={{ margin: 0 }}>
                  {t(`已定义业务对象 (${definition.objects.length})`, `Defined Business Objects (${definition.objects.length})`)}
                </h3>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  className="bc-btn-petal"
                  onClick={() => {
                    setAoError('')
                    setAoUsePilatesPreset(false)
                    setAddObjectOpen(true)
                  }}
                >
                  <Plus size={15} aria-hidden="true" />
                  {t('新增对象', 'New Object')}
                </Button>
                <Button
                  type="button"
                  className="bc-btn-primary"
                  disabled={activeObjects.length === 0}
                  onClick={() => {
                    setAfObjectId(activeObjects[0]?.id ?? '')
                    setAfError('')
                    setAddFieldOpen(true)
                  }}
                >
                  <Plus size={15} aria-hidden="true" />
                  {t('新增字段', 'New Field')}
                </Button>
              </div>
            </div>

            {studioLoading ? (
              <p role="status" className="vb-muted">{t('正在加载业务定义…', 'Loading schema definition…')}</p>
            ) : definition.objects.length === 0 ? (
              <div className="bc-card">
                <p role="status" className="vb-muted" style={{ margin: 0 }}>
                  {t('尚未定义任何 L2 动态对象，可先安装 Vivian 俱乐部模板或点击「新增对象」。', 'No dynamic objects defined yet.')}
                </p>
              </div>
            ) : (
              <div style={{ display: 'grid', gap: '12px' }}>
                {definition.objects.map((obj) => {
                  const indexedCount = obj.fields.filter((f) => f.status === 'active' && f.indexed).length
                  return (
                    <div key={obj.universalId} className="bc-card" style={{ display: 'grid', gap: '12px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '10px' }}>
                        <div style={{ display: 'grid', gap: '6px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: '16px', fontWeight: 500 }}>
                              {obj.label.zhCN || obj.id} ({obj.id})
                            </strong>
                            <span className="bc-pill" data-tone={obj.status === 'active' ? 'leaf' : 'rose'}>
                              {obj.status}
                            </span>
                            <span className="bc-pill" data-tone="sky">{obj.origin}</span>
                            <span className="bc-pill">{obj.storage}</span>
                            <span className="bc-pill">scope: {obj.subjectScope}</span>
                            <span className="bc-pill" data-tone={indexedCount >= MAX_INDEXED_FIELDS_PER_OBJECT ? 'pollen' : 'leaf'}>
                              {t(`索引字段 ${indexedCount}/${MAX_INDEXED_FIELDS_PER_OBJECT}`, `Indexed ${indexedCount}/${MAX_INDEXED_FIELDS_PER_OBJECT}`)}
                            </span>
                          </div>
                          <span className="fioly-dt-cell-sub">universalId: {obj.universalId}</span>
                        </div>

                        {obj.status === 'active' && (
                          <Button
                            type="button"
                            className="bc-btn-petal"
                            style={{ minHeight: '34px', padding: '0 12px', fontSize: '12.5px' }}
                            aria-label={`${t('为对象新增字段', 'Add field to object')} ${obj.id}`}
                            onClick={() => {
                              setAfObjectId(obj.id)
                              setAfError('')
                              setAddFieldOpen(true)
                            }}
                          >
                            <Plus size={14} aria-hidden="true" />
                            {t('添加字段', 'Add Field')}
                          </Button>
                        )}
                      </div>

                      {obj.fields.length > 0 && (
                        <div style={{ display: 'grid', gap: '6px' }}>
                          {obj.fields.map((field) => (
                            <div
                              key={field.universalId}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                flexWrap: 'wrap',
                                gap: '8px',
                                padding: '9px 12px',
                                borderRadius: '14px',
                                background: 'var(--bc-cloud)',
                                fontSize: '13px',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <strong style={{ fontWeight: 500 }}>{field.label.zhCN || field.id}</strong>
                                <code style={{ fontSize: '12px', color: 'var(--bc-ink-2)' }}>{field.id}</code>
                                <span className="bc-pill" data-tone="sky">{field.type}</span>
                                {field.required && <span className="bc-pill" data-tone="pollen">{t('必填', 'required')}</span>}
                                {field.indexed && <span className="bc-pill" data-tone="leaf">{t('已索引', 'indexed')}</span>}
                                <span className="bc-pill">{field.origin}</span>
                                <span className="bc-pill" data-tone={field.status === 'active' ? 'leaf' : 'rose'}>
                                  {field.status}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span className="fioly-dt-cell-sub">{field.universalId}</span>
                                {field.status === 'active' && (
                                  <Button
                                    type="button"
                                    className="bc-btn-ghost"
                                    style={{ minHeight: '28px', padding: '0 8px', fontSize: '12px' }}
                                    aria-label={`${t('预演归档字段', 'Plan archive field')} ${obj.id}.${field.id}`}
                                    onClick={() =>
                                      void runDefinitionPlan(
                                        [{ op: 'archive_field', objectId: obj.id, fieldId: field.id }],
                                        `归档字段 ${obj.id}.${field.id}`,
                                      )
                                    }
                                  >
                                    {t('预演归档', 'Plan Archive')}
                                  </Button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {activePlan && (
              <div
                className="bc-card"
                data-testid="studio-definition-plan"
                role="region"
                aria-label={t('定义变更预演计划预览', 'Definition dry-run plan preview')}
                style={{ display: 'grid', gap: '12px' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                  <div>
                    <span className="bc-nav-kicker">definition.plan · Dry-Run Preview</span>
                    <h3 style={{ margin: '4px 0 0' }}>{activePlan.summary}</h3>
                  </div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="bc-pill" data-tone="sky">
                      r{activePlan.plan.baseRevision} → r{activePlan.plan.nextRevision}
                    </span>
                    <span className="bc-pill" data-tone={activePlan.plan.rollbackable ? 'leaf' : 'rose'}>
                      {activePlan.plan.rollbackable ? t('可无损回滚', 'Rollbackable') : t('不可回滚', 'Non-rollbackable')}
                    </span>
                    <span className="bc-pill">
                      digest: {activePlan.plan.planDigest.slice(0, 14)}…
                    </span>
                  </div>
                </div>

                {activePlan.plan.typeScans.length > 0 ? (
                  <div style={{ display: 'grid', gap: '8px' }}>
                    <div className="bc-nav-kicker">{t('字段类型转换扫描结果', 'Type Conversion Scan')}</div>
                    {activePlan.plan.typeScans.map((scan) => (
                      <div key={`${scan.objectId}.${scan.fieldId}`} className="bc-csv-row" style={{ display: 'grid', gap: '6px' }}>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <strong>{scan.objectId}.{scan.fieldId}</strong>
                          <span>{scan.fromType} → {scan.toType}</span>
                          <span className="bc-pill" data-tone="leaf">lossless: {scan.lossless}</span>
                          <span className="bc-pill" data-tone="pollen">lossy: {scan.lossy}</span>
                          <span className="bc-pill" data-tone="rose">parse_error: {scan.parse_error}</span>
                          <span className="bc-pill">null: {scan.null}</span>
                        </div>
                        {scan.sampleFailingRecordIds.length > 0 && (
                          <div className="fioly-dt-cell-sub">
                            {t('失败样例 ID：', 'Sample failing IDs: ')}
                            {scan.sampleFailingRecordIds.join(', ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="bc-crypto-meta">
                    <span>lossless: 0</span>
                    <span>lossy: 0</span>
                    <span>parse_error: 0</span>
                    <span>null: 0</span>
                    <span>
                      {t(`影响项：${activePlan.plan.affectedCount}`, `Affected: ${activePlan.plan.affectedCount}`)}
                    </span>
                  </div>
                )}

                {activePlan.plan.warnings.length > 0 && (
                  <div className="bc-csv-list">
                    {activePlan.plan.warnings.map((w, idx) => (
                      <div key={`${idx}:${w}`} className="bc-csv-row" data-tone="pollen">{w}</div>
                    ))}
                  </div>
                )}

                <div className="bc-approval-footer">
                  <Button type="button" className="bc-btn-ghost" onClick={() => setActivePlan(null)}>
                    {t('丢弃预演计划', 'Discard Plan')}
                  </Button>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    disabled={planBusy}
                    data-agent-confirm={t('提交业务定义变更至 CSCAP 审批', 'Submit schema changes for CSCAP approval')}
                    onClick={() => void handleApplyPlannedDefinition()}
                  >
                    <Sparkles size={15} aria-hidden="true" />
                    {planBusy ? t('正在提交审批…', 'Submitting…') : t('提交 CSCAP 审批生效', 'Submit for CSCAP Approval')}
                  </Button>
                </div>
              </div>
            )}

            <div className="bc-card" style={{ display: 'grid', gap: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h3 style={{ margin: 0 }}>{t('修订版本时间线与无损回滚', 'Revision Timeline & Lossless Rollback')}</h3>
                  <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--bc-ink-2)' }}>
                    {t('支持先预演 definition.rollback_plan，再经 CSCAP 审批恢复定义与 _raw_history 数据。', 'Preview rollback plan then execute via CSCAP confirmation.')}
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {Array.from({ length: Math.max(1, definitionRevision) }, (_, idx) => idx + 1).map((rev) => (
                    <span key={rev} className="bc-pill" data-tone={rev === definitionRevision ? 'sky' : undefined}>
                      r{rev}
                    </span>
                  ))}
                </div>
              </div>

              {definitionRevision >= 2 ? (
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: '10px', flexWrap: 'wrap' }}>
                  <Field className="bc-field" style={{ width: '160px' }}>
                    <FieldLabel>{t('回滚目标版本', 'Rollback target revision')}</FieldLabel>
                    <Select
                      items={revisionOptions}
                      value={rollbackTargetRev}
                      onValueChange={(value) => {
                        if (value) setRollbackTargetRev(value)
                      }}
                    >
                      <SelectTrigger className="bc-select-trigger">
                        <SelectValue />
                        <ChevronDown size={14} aria-hidden="true" />
                      </SelectTrigger>
                      <SelectContent className="bc-select-content">
                        {revisionOptions.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value} label={opt.label} className="bc-select-item">
                            {opt.label}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Button
                    type="button"
                    className="bc-btn-petal"
                    disabled={rollbackBusy}
                    onClick={() => void handlePreviewRollback()}
                  >
                    <RefreshCcw size={14} aria-hidden="true" />
                    {t('预览回滚', 'Preview Rollback')}
                  </Button>
                  <Button
                    type="button"
                    className="bc-btn-danger"
                    disabled={rollbackBusy}
                    data-agent-confirm={t(`发起回滚至 r${rollbackTargetRev} 的 CSCAP 审批`, `Request CSCAP rollback to r${rollbackTargetRev}`)}
                    onClick={() => void handleExecuteRollback()}
                  >
                    {t('执行回滚 (CSCAP)', 'Execute Rollback (CSCAP)')}
                  </Button>
                </div>
              ) : (
                <p className="vb-muted" style={{ margin: 0, fontSize: '13px' }}>
                  {t('当前版本为 r0/r1，应用新变更产生 r2+ 后即可预览并执行无损回滚。', 'Rollback becomes available once definition reaches r2+.')}
                </p>
              )}

              {rollbackPlan && (
                <div className="bc-csv-row" data-testid="studio-rollback-plan" style={{ display: 'grid', gap: '6px' }}>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <strong>{t(`回滚预演：r${rollbackPlan.baseRevision} → r${rollbackPlan.targetRevision}`, `Rollback preview: r${rollbackPlan.baseRevision} -> r${rollbackPlan.targetRevision}`)}</strong>
                    <span className="bc-pill" data-tone="leaf">
                      {t(`待恢复历史记录 ${rollbackPlan.recordsToRestore} 条`, `${rollbackPlan.recordsToRestore} records to restore`)}
                    </span>
                    <span className="bc-pill">digest: {rollbackPlan.planDigest.slice(0, 12)}…</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </TabsPanel>

        <TabsPanel value="records">
          <div style={{ display: 'grid', gap: '18px' }}>
            <div className="bc-card" style={{ display: 'grid', gap: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '12px' }}>
                <Field className="bc-field" style={{ minWidth: '240px', flex: '1 1 260px' }}>
                  <FieldLabel>{t('选择动态业务对象', 'Select dynamic object')}</FieldLabel>
                  <Select
                    items={recordObjectOptions}
                    value={selectedObjectId}
                    onValueChange={(val) => {
                      if (val) setSelectedObjectId(val)
                    }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {recordObjectOptions.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value} label={opt.label} className="bc-select-item">
                          {opt.label}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <Button
                    type="button"
                    className="bc-btn-petal"
                    aria-label={t('刷新动态记录列表', 'Refresh dynamic records')}
                    onClick={() => void loadRecords(selectedObjectId)}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    {t('查询记录', 'Query Records')}
                  </Button>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    onClick={() => {
                      setCrSubjectId(members[0]?.memberId ?? '__none')
                      setCrValues({})
                      setCrError('')
                      setCreateRecordOpen(true)
                    }}
                  >
                    <Plus size={15} aria-hidden="true" />
                    {t('录入动态记录', 'Create Dynamic Record')}
                  </Button>
                </div>
              </div>

              {recordsResult && (
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <span className="bc-pill" data-tone="sky">
                    {t(`共 ${recordsResult.total} 条记录`, `${recordsResult.total} total`)}
                  </span>
                  <span className="bc-pill">
                    {recordsResult.queryPlan.usedFieldIndex
                      ? t(`索引命中：${recordsResult.queryPlan.indexedField ?? 'index'}`, 'Field index used')
                      : t('顺序扫描', 'Collection scan')}
                  </span>
                </div>
              )}

              {recordsLoading ? (
                <p role="status" className="vb-muted">{t('正在查询动态记录…', 'Querying dynamic records…')}</p>
              ) : (
                <FiolyDataTable
                  label={t('动态记录列表', 'Dynamic records table')}
                  rows={recordsResult?.records ?? []}
                  columns={recordColumns}
                  multiple={false}
                  getRowId={(row) => row.recordId}
                  getRowLabel={(row) => row.subjectId ?? row.recordId}
                  getSearchText={(row) => `${row.recordId} ${row.subjectId ?? ''} ${JSON.stringify(row.body)}`}
                />
              )}
            </div>

            <div style={{ display: 'grid', gap: '10px' }}>
              {!hasLivePilatesObject && (
                <div className="bc-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                  <span style={{ fontSize: '13px', color: 'var(--bc-ink-2)' }}>
                    {t(
                      '当前工作区尚未创建 pilates_progress 动态对象，下方普拉提轻应用已自动挂载本地演示存储；可一键生成变更计划启用云端 DataSpace 同步。',
                      'pilates_progress is not yet in workspace schema; previewing with local store. Plan adding it for live DataSpace sync.',
                    )}
                  </span>
                  <Button
                    type="button"
                    className="bc-btn-petal"
                    onClick={() => {
                      setSubTab('schema')
                      void runDefinitionPlan(
                        [{ op: 'add_object', object: PILATES_PROGRESS_OBJECT_PRESET }],
                        '一键初始化 pilates_progress 普拉提成长档案对象',
                      )
                    }}
                  >
                    <Workflow size={14} aria-hidden="true" />
                    {t('一键预演添加 pilates_progress 对象', 'Plan Add pilates_progress')}
                  </Button>
                </div>
              )}

              <PilatesProgressApp
                members={members}
                client={hasLivePilatesObject ? client : undefined}
                store={hasLivePilatesObject ? undefined : pilatesFallbackStore}
                objectId="pilates_progress"
                onToast={onToast}
              />
            </div>
          </div>
        </TabsPanel>

        <TabsPanel value="rules">
          <div style={{ display: 'grid', gap: '14px' }}>
            <div className="bc-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <div>
                <h3 style={{ margin: 0 }}>{t(`声明式自动化规则 (${rules.length})`, `Declarative Automation Rules (${rules.length})`)}</h3>
                <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--bc-ink-2)' }}>
                  {t('支持边沿触发、因果深度上限 3 与循环熔断；新建规则默认禁用，启用须经 CSCAP 审批。', 'Edge-triggered, cycle-proof rules created disabled by default and enabled via CSCAP.')}
                </p>
              </div>
              <Button
                type="button"
                className="bc-btn-primary"
                onClick={() => {
                  setRObjectId(activeObjects[0]?.id ?? 'member_intake')
                  setRError('')
                  setRuleModalOpen(true)
                }}
              >
                <Plus size={15} aria-hidden="true" />
                {t('新建规则', 'New Rule')}
              </Button>
            </div>

            {rulesLoading ? (
              <p role="status" className="vb-muted">{t('正在加载自动化规则…', 'Loading automation rules…')}</p>
            ) : rules.length === 0 ? (
              <div className="bc-card">
                <p role="status" className="vb-muted" style={{ margin: 0 }}>
                  {t('暂无自动化规则，点击「新建规则」创建第一条边沿触发规则。', 'No automation rules yet.')}
                </p>
              </div>
            ) : (
              <div style={{ display: 'grid', gap: '10px' }}>
                {rules.map((rule) => (
                  <div
                    key={rule.ruleId}
                    className="bc-card"
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}
                  >
                    <div style={{ display: 'grid', gap: '6px' }}>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '15px', fontWeight: 500 }}>{rule.name}</strong>
                        <span className="bc-pill" data-tone={rule.enabled ? 'leaf' : 'pollen'}>
                          {rule.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}
                        </span>
                        <span className="bc-pill" data-tone="sky">{rule.objectId} · {rule.eventKind}</span>
                        <span className="bc-pill">→ {rule.actionCommandId}</span>
                        <span className="bc-pill">{rule.maxPerHour}/h</span>
                        <span className="bc-pill">r{rule.revision}</span>
                      </div>
                      <div className="fioly-dt-cell-sub">
                        {rule.ruleId} · watchFields: {rule.watchFields.length > 0 ? rule.watchFields.join(', ') : '*'}
                        {rule.pausedReason ? ` · paused: ${rule.pausedReason}` : ''}
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '8px' }}>
                      {rule.enabled ? (
                        <Button
                          type="button"
                          className="bc-btn-petal"
                          aria-label={`${t('停用规则', 'Disable rule')} ${rule.name}`}
                          onClick={() => void handleDisableRule(rule)}
                        >
                          {t('停用规则', 'Disable Rule')}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          className="bc-btn-primary"
                          aria-label={`${t('启用规则 (CSCAP)', 'Enable rule (CSCAP)')} ${rule.name}`}
                          data-agent-confirm={t(`启用自动化规则 ${rule.name}（需 CSCAP 审批）`, `Enable rule ${rule.name} via CSCAP`)}
                          onClick={() => void handleEnableRule(rule)}
                        >
                          {t('启用规则 (CSCAP)', 'Enable Rule (CSCAP)')}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </TabsPanel>

        <TabsPanel value="template">
          <div style={{ display: 'grid', gap: '16px' }}>
            <div className="bc-card" style={{ display: 'grid', gap: '12px' }}>
              <div>
                <h3 style={{ margin: 0 }}>{t('模板三方合并演进（3-Way Template Upgrade）', '3-Way Template Upgrade')}</h3>
                <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--bc-ink-2)' }}>
                  {t('按 universalId 自动快进官方新增、保留企业自建字段，含数据的移除字段自动转为 custom（detach_to_custom）。', 'Fast-forwards template updates by universalId while preserving enterprise customizations and detaching populated removed fields.')}
                </p>
              </div>

              <Field className="bc-field">
                <FieldLabel>{t('目标新版本模板定义（incomingTemplate JSON）', 'Incoming template snapshot JSON')}</FieldLabel>
                <Textarea rows={7} value={incomingTemplateJson} onValueChange={setIncomingTemplateJson} />
              </Field>

              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  className="bc-btn-primary"
                  disabled={upgradeBusy}
                  onClick={() => void handlePreviewTemplateUpgrade()}
                >
                  {upgradeBusy ? t('正在计算 3-Way 合并…', 'Computing 3-way plan…') : t('预览模板 3-Way 升级', 'Preview 3-Way Upgrade')}
                </Button>
                {upgradePlan && (
                  <Button
                    type="button"
                    className="bc-btn-petal"
                    disabled={upgradeBusy}
                    data-agent-confirm={t('应用模板三方升级至当前工作区（CSCAP）', 'Apply template 3-way upgrade via CSCAP')}
                    onClick={() => void handleApplyTemplateUpgrade()}
                  >
                    {t('应用模板升级 (CSCAP)', 'Apply Upgrade (CSCAP)')}
                  </Button>
                )}
              </div>

              {upgradePlan && upgradeCounts && (
                <div data-testid="studio-upgrade-plan" style={{ display: 'grid', gap: '10px' }}>
                  <div className="bc-kpi-grid">
                    <div className="bc-kpi-card">
                      <span className="bc-kpi-label">{t('快进更新 (Fast-Forward)', 'Fast-Forward')}</span>
                      <span className="bc-kpi-value">{upgradeCounts.fastForward}</span>
                    </div>
                    <div className="bc-kpi-card">
                      <span className="bc-kpi-label">{t('保留企业自定义', 'Preserved Custom')}</span>
                      <span className="bc-kpi-value">{upgradeCounts.preservedCustom}</span>
                    </div>
                    <div className="bc-kpi-card">
                      <span className="bc-kpi-label">{t('转为自定义 (detach_to_custom)', 'Detached to Custom')}</span>
                      <span className="bc-kpi-value">{upgradeCounts.detached}</span>
                    </div>
                    <div className="bc-kpi-card">
                      <span className="bc-kpi-label">{t('三方冲突 (Conflicts)', 'Conflicts')}</span>
                      <span className="bc-kpi-value">{upgradeCounts.conflicts}</span>
                    </div>
                  </div>

                  {upgradePlan.decisions.length > 0 && (
                    <div className="bc-csv-list">
                      {upgradePlan.decisions.map((dec, idx) => (
                        <div
                          key={`${dec.universalId}:${idx}`}
                          className="bc-csv-row"
                          data-tone={
                            dec.action === 'detach_to_custom' || dec.action.startsWith('conflict')
                              ? 'pollen'
                              : undefined
                          }
                        >
                          <span className="bc-pill" data-tone="sky" style={{ marginInlineEnd: '8px' }}>
                            {dec.action}
                          </span>
                          <strong>{dec.objectId}{dec.fieldId ? `.${dec.fieldId}` : ''}</strong> — {dec.detail}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="bc-card" style={{ display: 'grid', gap: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h3 style={{ margin: 0 }}>{t('纯净模板导出（Pure Template Export）', 'Pure Template Export')}</h3>
                  <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--bc-ink-2)' }}>
                    {t('自动剔除所有会员、员工、预约、个人视图与密钥信息，仅导出可复用结构与规则模板。', 'Sanitizes all members, PII, personal views, and secrets before exporting reusable schema.')}
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <Button
                    type="button"
                    className="bc-btn-primary"
                    disabled={exportBusy}
                    onClick={() => void handleExportPureTemplate()}
                  >
                    {exportBusy ? t('正在脱敏导出…', 'Exporting…') : t('导出纯净模板 JSON', 'Export Pure Template JSON')}
                  </Button>
                  {exportedTemplate && (
                    <Button type="button" className="bc-btn-petal" onClick={handleDownloadTemplateJson}>
                      <Download size={14} aria-hidden="true" />
                      {t('下载 .json 文件', 'Download .json')}
                    </Button>
                  )}
                </div>
              </div>

              {exportedTemplate && (
                <div data-testid="studio-export-preview" style={{ display: 'grid', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="bc-pill" data-tone="leaf">
                      {t('已校验：零会员 / 零 PII / 零密钥 (containsBusinessData: false)', 'Verified: Zero PII / Zero Business Data')}
                    </span>
                    <span className="bc-pill" data-tone="sky">{exportedTemplate.schemaFormat}</span>
                    <span className="bc-pill">
                      {t(`${exportedTemplate.objects.length} 对象 · ${exportedTemplate.services.length} 服务 · ${exportedTemplate.rules.length} 规则`, `${exportedTemplate.objects.length} objects · ${exportedTemplate.services.length} services · ${exportedTemplate.rules.length} rules`)}
                    </span>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: '12px',
                      borderRadius: '14px',
                      background: 'var(--bc-cloud)',
                      fontSize: '12px',
                      maxHeight: '240px',
                      overflow: 'auto',
                    }}
                  >
                    {JSON.stringify(exportedTemplate, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </TabsPanel>
      </Tabs>

      {addFieldOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !planBusy) setAddFieldOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>{t('新增动态字段（先预演 Plan）', 'Add Dynamic Field (Dry-Run Plan)')}</DialogTitle>
                <DialogDescription>
                  {t('将先调用 definition.plan 扫描数据兼容性，再经 CSCAP 审批应用。', 'Runs definition.plan before CSCAP approval.')}
                </DialogDescription>
              </div>
              <DialogClose className="vb-icon" aria-label={t('关闭新增字段弹窗', 'Close add field dialog')}>
                <X size={18} />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitAddFieldPlan()
              }}
            >
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('所属业务对象', 'Field parent object')}</FieldLabel>
                  <Select
                    items={activeObjects.map((o) => ({ value: o.id, label: `${o.label.zhCN || o.id} (${o.id})` }))}
                    value={afObjectId || null}
                    onValueChange={(v) => { if (v) setAfObjectId(v) }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {activeObjects.map((o) => {
                        const label = `${o.label.zhCN || o.id} (${o.id})`
                        return (
                          <SelectItem key={o.id} value={o.id} label={label} className="bc-select-item">
                            {label}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        )
                      })}
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('字段标识 (fieldId)', 'Field identifier')}</FieldLabel>
                  <Input value={afFieldId} onValueChange={setAfFieldId} required placeholder="waist_cm" />
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('字段中文名称', 'Field Chinese label')}</FieldLabel>
                  <Input value={afLabelZh} onValueChange={setAfLabelZh} placeholder={t('例如：腰围 (cm)', 'e.g., Waist (cm)')} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('字段类型', 'Field data type')}</FieldLabel>
                  <Select
                    items={FIELD_TYPES.map((ft) => ({ value: ft, label: ft }))}
                    value={afType}
                    onValueChange={(v) => { if (v) setAfType(v as DynamicFieldType) }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {FIELD_TYPES.map((ft) => (
                        <SelectItem key={ft} value={ft} label={ft} className="bc-select-item">
                          {ft}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              {afType === 'enum' && (
                <Field className="bc-field">
                  <FieldLabel>{t('枚举选项（逗号分隔）', 'Enum options (comma-separated)')}</FieldLabel>
                  <Input value={afOptions} onValueChange={setAfOptions} placeholder="low, medium, high" />
                </Field>
              )}

              {afType === 'relation' && (
                <div className="bc-form-grid">
                  <Field className="bc-field">
                    <FieldLabel>{t('关联目标对象', 'Relation target object')}</FieldLabel>
                    <Input value={afTargetObject} onValueChange={setAfTargetObject} placeholder="business_members" />
                  </Field>
                  <Field className="bc-field">
                    <FieldLabel>{t('删除关联策略 (onDelete)', 'Relation onDelete policy')}</FieldLabel>
                    <Select
                      items={RELATION_ON_DELETE.map((od) => ({ value: od, label: od }))}
                      value={afOnDelete}
                      onValueChange={(v) => { if (v) setAfOnDelete(v as RelationOnDelete) }}
                    >
                      <SelectTrigger className="bc-select-trigger">
                        <SelectValue />
                        <ChevronDown size={14} aria-hidden="true" />
                      </SelectTrigger>
                      <SelectContent className="bc-select-content">
                        {RELATION_ON_DELETE.map((od) => (
                          <SelectItem key={od} value={od} label={od} className="bc-select-item">
                            {od}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
              )}

              <div className="bc-form-grid">
                <Field className="bc-switch-row">
                  <FieldLabel>{t('必填字段 (required)', 'Required field')}</FieldLabel>
                  <Switch checked={afRequired} onCheckedChange={setAfRequired}>
                    <SwitchThumb />
                  </Switch>
                </Field>
                <Field className="bc-switch-row">
                  <FieldLabel>{t('建立二级索引 (indexed)', 'Indexed field')}</FieldLabel>
                  <Switch checked={afIndexed} onCheckedChange={setAfIndexed}>
                    <SwitchThumb />
                  </Switch>
                </Field>
              </div>

              {afError && <div className="bc-alert" role="alert">{afError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setAddFieldOpen(false)}>
                  {t('取消新增字段', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={planBusy}>
                  {planBusy ? t('正在预演…', 'Planning…') : t('运行 definition.plan 预演', 'Run definition.plan')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {addObjectOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !planBusy) setAddObjectOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>{t('新增动态业务对象', 'Add Dynamic Business Object')}</DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭新增对象弹窗', 'Close add object dialog')}>
                <X size={18} />
              </DialogClose>
            </div>
            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitAddObjectPlan()
              }}
            >
              <Field className="bc-switch-row">
                <div>
                  <FieldLabel>{t('一键使用普拉提成长档案 (pilates_progress) 预设', 'Use PilatesProgress preset schema')}</FieldLabel>
                  <FieldDescription>{t('含体态/核心/柔韧评分、训练部位、教练评估、会员自评与体态照片 FileRef。', 'Preloads all PilatesProgress fields with subjectScope = member.')}</FieldDescription>
                </div>
                <Switch checked={aoUsePilatesPreset} onCheckedChange={setAoUsePilatesPreset}>
                  <SwitchThumb />
                </Switch>
              </Field>

              {!aoUsePilatesPreset && (
                <>
                  <div className="bc-form-grid">
                    <Field className="bc-field">
                      <FieldLabel>{t('对象标识 (objectId)', 'Object identifier')}</FieldLabel>
                      <Input value={aoId} onValueChange={setAoId} required placeholder="body_check" />
                    </Field>
                    <Field className="bc-field">
                      <FieldLabel>{t('主体隔离作用域', 'Subject isolation scope')}</FieldLabel>
                      <Select
                        items={SUBJECT_SCOPES.map((sc) => ({ value: sc, label: sc }))}
                        value={aoScope}
                        onValueChange={(v) => { if (v) setAoScope(v as SubjectScope) }}
                      >
                        <SelectTrigger className="bc-select-trigger">
                          <SelectValue />
                          <ChevronDown size={14} aria-hidden="true" />
                        </SelectTrigger>
                        <SelectContent className="bc-select-content">
                          {SUBJECT_SCOPES.map((sc) => (
                            <SelectItem key={sc} value={sc} label={sc} className="bc-select-item">
                              {sc}
                              <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                  <div className="bc-form-grid">
                    <Field className="bc-field">
                      <FieldLabel>{t('对象中文名', 'Object Chinese label')}</FieldLabel>
                      <Input value={aoLabelZh} onValueChange={setAoLabelZh} placeholder={t('体测评估档案', 'Body Assessment')} />
                    </Field>
                    <Field className="bc-field">
                      <FieldLabel>{t('对象英文名', 'Object English label')}</FieldLabel>
                      <Input value={aoLabelEn} onValueChange={setAoLabelEn} placeholder="Body Assessment" />
                    </Field>
                  </div>
                </>
              )}

              {aoError && <div className="bc-alert" role="alert">{aoError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setAddObjectOpen(false)}>
                  {t('取消新增对象', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={planBusy}>
                  {planBusy ? t('正在预演…', 'Planning…') : t('生成对象变更计划', 'Plan New Object')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {createRecordOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !crBusy) setCreateRecordOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <DialogTitle>{t(`录入动态记录 · ${selectedObjectId}`, `Create Record · ${selectedObjectId}`)}</DialogTitle>
              <DialogClose className="vb-icon" aria-label={t('关闭动态记录弹窗', 'Close create record dialog')}>
                <X size={18} />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitCreateRecord()
              }}
            >
              <Field className="bc-field">
                <FieldLabel>{t('关联主体会员 (subjectId)', 'Record subject member')}</FieldLabel>
                <Select
                  items={[
                    { value: '__none', label: t('不绑定主体', 'No subject') },
                    ...members.map((m) => ({
                      value: m.memberId,
                      label: `${m.memberId} ${m.name}${m.accountId === null ? (zh ? ' (未绑账号)' : ' (Unbound)') : ''}`,
                    })),
                  ]}
                  value={crSubjectId || '__none'}
                  onValueChange={(val) => setCrSubjectId(val ?? '__none')}
                >
                  <SelectTrigger className="bc-select-trigger">
                    <SelectValue />
                    <ChevronDown size={14} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="bc-select-content">
                    <SelectItem value="__none" label={t('不绑定主体', 'No subject')} className="bc-select-item">
                      {t('不绑定主体', 'No subject')}
                      <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                    </SelectItem>
                    {members.map((m) => {
                      const label = `${m.memberId} ${m.name}${m.accountId === null ? (zh ? ' (未绑账号)' : ' (Unbound)') : ''}`
                      return (
                        <SelectItem key={m.memberId} value={m.memberId} label={label} className="bc-select-item">
                          {label}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
              </Field>

              {selectedObjectDef && selectedObjectDef.fields.filter((f) => f.status === 'active').length > 0 ? (
                selectedObjectDef.fields
                  .filter((f) => f.status === 'active')
                  .map((field) => (
                    <Field key={field.universalId} className="bc-field">
                      <FieldLabel>{`${field.label.zhCN || field.id} (${field.id})`}</FieldLabel>
                      {field.type === 'text' ? (
                        <Textarea
                          rows={2}
                          value={crValues[field.id] ?? ''}
                          onValueChange={(val) => setCrValues((prev) => ({ ...prev, [field.id]: val }))}
                        />
                      ) : (
                        <Input
                          value={crValues[field.id] ?? ''}
                          onValueChange={(val) => setCrValues((prev) => ({ ...prev, [field.id]: val }))}
                          placeholder={field.options ? field.options.join(' / ') : field.type}
                        />
                      )}
                    </Field>
                  ))
              ) : (
                <Field className="bc-field">
                  <FieldLabel>{t('记录内容 (JSON)', 'Record body JSON')}</FieldLabel>
                  <Textarea rows={4} value={crJsonFallback} onValueChange={setCrJsonFallback} />
                </Field>
              )}

              {crError && <div className="bc-alert" role="alert">{crError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setCreateRecordOpen(false)}>
                  {t('取消录入记录', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={crBusy}>
                  {crBusy ? t('保存中…', 'Saving…') : t('保存动态记录', 'Save Record')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {ruleModalOpen && (
        <Dialog open onOpenChange={(open) => { if (!open && !rBusy) setRuleModalOpen(false) }}>
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>{t('新建声明式自动化规则', 'Create Automation Rule')}</DialogTitle>
                <DialogDescription>
                  {t('新规则默认以禁用态（enabled = false）创建，需经 CSCAP 审批启用。', 'Created disabled by default; enabling requires CSCAP approval.')}
                </DialogDescription>
              </div>
              <DialogClose className="vb-icon" aria-label={t('关闭新建规则弹窗', 'Close create rule dialog')}>
                <X size={18} />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleCreateRule()
              }}
            >
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('规则名称', 'Rule name')}</FieldLabel>
                  <Input value={rName} onValueChange={setRName} required placeholder={t('产后修复自动建回访任务', 'Auto-create postpartum follow-up')} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('监听对象', 'Rule target object')}</FieldLabel>
                  <Select
                    items={recordObjectOptions}
                    value={rObjectId}
                    onValueChange={(v) => { if (v) setRObjectId(v) }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {recordObjectOptions.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value} label={opt.label} className="bc-select-item">
                          {opt.label}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('触发事件类型', 'Rule trigger event')}</FieldLabel>
                  <Select
                    items={RULE_EVENT_KINDS.map((k) => ({ value: k, label: k }))}
                    value={rEventKind}
                    onValueChange={(v) => { if (v) setREventKind(v as RuleEventKind) }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {RULE_EVENT_KINDS.map((k) => (
                        <SelectItem key={k} value={k} label={k} className="bc-select-item">
                          {k}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('监听变更字段 (watchFields)', 'Watched fields')}</FieldLabel>
                  <Input value={rWatchFields} onValueChange={setRWatchFields} placeholder="goal, allergies" />
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('过滤条件字段', 'Filter predicate field')}</FieldLabel>
                  <Input value={rFilterField} onValueChange={setRFilterField} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('过滤操作符', 'Filter operator')}</FieldLabel>
                  <Select
                    items={RULE_FILTER_OPS.map((op) => ({ value: op, label: op }))}
                    value={rFilterOp}
                    onValueChange={(v) => { if (v) setRFilterOp(v as RuleFilterOp) }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {RULE_FILTER_OPS.map((op) => (
                        <SelectItem key={op} value={op} label={op} className="bc-select-item">
                          {op}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('过滤匹配值', 'Filter predicate value')}</FieldLabel>
                  <Input value={rFilterValue} onValueChange={setRFilterValue} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('每小时触发上限 (maxPerHour)', 'Max executions per hour')}</FieldLabel>
                  <Input inputMode="numeric" value={rMaxPerHour} onValueChange={setRMaxPerHour} />
                </Field>
              </div>

              <Field className="bc-field">
                <FieldLabel>{t('执行动作命令 (白名单)', 'Allowlisted action command')}</FieldLabel>
                <Select
                  items={RULE_ACTION_COMMANDS.map((cmd) => ({ value: cmd, label: cmd }))}
                  value={rActionCmd}
                  onValueChange={(v) => { if (v) setRActionCmd(v) }}
                >
                  <SelectTrigger className="bc-select-trigger">
                    <SelectValue />
                    <ChevronDown size={14} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="bc-select-content">
                    {RULE_ACTION_COMMANDS.map((cmd) => (
                      <SelectItem key={cmd} value={cmd} label={cmd} className="bc-select-item">
                        {cmd}
                        <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field className="bc-field">
                <FieldLabel>{t('动作参数模板 (JSON)', 'Action template JSON')}</FieldLabel>
                <Textarea rows={3} value={rActionTemplate} onValueChange={setRActionTemplate} />
              </Field>

              {rError && <div className="bc-alert" role="alert">{rError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setRuleModalOpen(false)}>
                  {t('取消新建规则', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={rBusy}>
                  {rBusy ? t('创建中…', 'Creating…') : t('创建规则（默认禁用）', 'Create Rule (Disabled)')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
