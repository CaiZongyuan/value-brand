'use client'

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@ui-sdk/react/button'
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ui-sdk/react/collapsible'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import type {
  ApprovalChallengeResponse,
  ConfirmApprovalResponse,
} from '../../packages/contracts/business'
import {
  loadStoredApprovalKey,
  type BusinessClient,
  type StoredApprovalKey,
} from '../../packages/client-runtime/business'
import { HttpError } from '../../packages/client-runtime'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import { Check, ChevronRight, Clock3, X } from '../../packages/ui/icons'
import { errorMessage } from './ui'

export type DiffRow = {
  kind: 'added' | 'removed' | 'changed'
  path: string
  before?: unknown
  after?: unknown
}

export type ApprovalNameLookups = {
  employees?: ReadonlyMap<string, string>
  members?: ReadonlyMap<string, string>
  services?: ReadonlyMap<string, string>
}

export type HumanSummaryRow = {
  id: string
  primary: string
  secondary?: string
  badge?: string
  badgeTone?: 'sky' | 'leaf' | 'pollen' | 'rose'
  kind?: 'added' | 'removed' | 'changed' | 'info'
}

export type HumanSummarySection = {
  id: string
  title: string
  badge?: string
  items: HumanSummaryRow[]
}

export type HumanReadableSummary = {
  sections: HumanSummarySection[]
  notes: string[]
}

export function formatPriceCents(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`
}

export function statusTone(status: string): 'leaf' | 'sky' | 'pollen' | 'rose' | undefined {
  if (status === 'active' || status === 'completed' || status === 'executed' || status === 'consumed') return 'leaf'
  if (status === 'scheduled' || status === 'in_progress' || status === 'open') return 'sky'
  if (status === 'paused' || status === 'pending' || status === 'needs_confirmation') return 'pollen'
  if (
    status === 'cancelled' ||
    status === 'expired' ||
    status === 'archived' ||
    status === 'no_show' ||
    status === 'failed' ||
    status === 'rejected'
  ) {
    return 'rose'
  }
  return undefined
}

export function humanizeStatus(status: string): string {
  switch (status) {
    case 'active':
      return t('正常', 'Active')
    case 'inactive':
      return t('停用', 'Inactive')
    case 'paused':
      return t('已暂停', 'Paused')
    case 'archived':
      return t('已归档', 'Archived')
    case 'scheduled':
      return t('已预约', 'Scheduled')
    case 'completed':
      return t('已完成', 'Completed')
    case 'cancelled':
      return t('已取消', 'Cancelled')
    case 'no_show':
      return t('未到店', 'No-show')
    case 'open':
      return t('待处理', 'Open')
    case 'in_progress':
      return t('进行中', 'In Progress')
    case 'pending':
      return t('待审批', 'Pending')
    case 'consumed':
      return t('已批准', 'Approved')
    case 'executed':
      return t('已执行', 'Executed')
    case 'needs_confirmation':
      return t('待确认', 'Needs Confirmation')
    case 'expired':
      return t('已过期', 'Expired')
    case 'failed':
      return t('执行失败', 'Failed')
    case 'rejected':
      return t('已拒绝', 'Rejected')
    default:
      return status
  }
}

export function humanizeRisk(riskTier: string, context: 'table' | 'sheet' = 'table'): string {
  if (context === 'sheet') {
    if (riskTier === 'R2') return t('需人工确认', 'Human Approval Required')
    if (riskTier === 'R3') return t('敏感高危操作', 'High-Risk Operation')
  }
  switch (riskTier) {
    case 'R0':
      return t('只读', 'Read-only')
    case 'R1':
      return t('常规', 'Standard')
    case 'R2':
      return t('需确认', 'Needs Approval')
    case 'R3':
      return t('高危', 'High Risk')
    case 'R2_PROPOSE':
      return t('仅可提议变更', 'Propose Only')
    default:
      return riskTier
  }
}

export function humanizePriority(priority: string): string {
  switch (priority) {
    case 'low':
      return t('低', 'Low')
    case 'normal':
      return t('普通', 'Normal')
    case 'high':
      return t('高', 'High')
    case 'urgent':
      return t('紧急', 'Urgent')
    default:
      return priority
  }
}

export function humanizeRole(role: string): string {
  switch (role.trim().toLowerCase()) {
    case 'owner':
      return t('店主', 'Owner')
    case 'manager':
      return t('店长', 'Manager')
    case 'consultant':
    case 'advisor':
      return t('顾问', 'Consultant')
    case 'coach':
      return t('教练', 'Coach')
    case 'stylist':
      return t('造型师', 'Stylist')
    case 'mentor':
      return t('导师', 'Mentor')
    case 'ops':
      return t('运营', 'Operations')
    case 'staff':
      return t('员工', 'Staff')
    case 'admin':
      return t('管理员', 'Administrator')
    default:
      return role
  }
}

export function humanizeTier(tier: string): string {
  switch (tier.trim().toLowerCase()) {
    case 'black':
    case 'black vip':
      return t('黑卡', 'Black')
    case 'vip':
      return 'VIP'
    case 'gold':
      return t('金卡', 'Gold')
    case 'silver':
      return t('银卡', 'Silver')
    case 'standard':
      return t('标准', 'Standard')
    default:
      return tier
  }
}

export function humanizePrincipal(principal: string): string {
  switch (principal) {
    case 'human_interactive':
      return t('人工操作', 'Human')
    case 'agent_delegated':
      return t('授权工具', 'Delegated Tool')
    case 'pi_server_run':
      return t('AI 助手', 'AI Assistant')
    default:
      return principal
  }
}

export function humanizeOrigin(origin: string): string {
  switch (origin) {
    case 'template':
      return t('模板内置', 'Template')
    case 'custom':
      return t('自定义', 'Custom')
    default:
      return origin
  }
}

export function humanizeTemplate(templateId: string): string {
  switch (templateId.trim().toLowerCase()) {
    case 'vivian_club':
      return t('Vivian 俱乐部', 'Vivian Club')
    case 'blank':
      return t('空白空间', 'Blank Workspace')
    default:
      return templateId
  }
}

export function humanizeCommand(commandId: string): string {
  if (commandId.endsWith('.cancel_approval')) {
    const base = commandId.slice(0, -'.cancel_approval'.length)
    return `${humanizeCommand(base)} · ${t('取消确认', 'Cancelled')}`
  }
  switch (commandId) {
    case 'business.describe':
      return t('查看业务概览', 'View Business Overview')
    case 'template.install':
      return t('安装业务模板', 'Install Business Template')
    case 'template.upgrade_plan':
      return t('预览模板升级', 'Preview Template Upgrade')
    case 'template.upgrade_apply':
      return t('应用模板升级', 'Apply Template Upgrade')
    case 'template.export':
      return t('导出业务模板', 'Export Business Template')
    case 'member.search':
      return t('查询会员', 'Search Members')
    case 'member.create':
      return t('新增会员', 'Create Member')
    case 'member.update':
      return t('更新会员资料', 'Update Member')
    case 'member.archive':
      return t('归档会员档案', 'Archive Member')
    case 'member.batch_assign':
      return t('批量分配会员负责人', 'Batch Assign Members')
    case 'member.import_csv':
      return t('批量导入会员名单', 'Import Members via CSV')
    case 'employee.search':
      return t('查询员工', 'Search Staff')
    case 'employee.create':
      return t('新增员工', 'Create Staff Member')
    case 'employee.update':
      return t('更新员工资料', 'Update Staff Member')
    case 'employee.archive':
      return t('归档员工档案', 'Archive Staff Member')
    case 'service.list':
      return t('查看服务目录', 'List Services')
    case 'service.create':
      return t('新增服务项目', 'Create Service')
    case 'appointment.list':
      return t('查看预约排班', 'List Appointments')
    case 'appointment.book':
      return t('新建预约', 'Book Appointment')
    case 'appointment.cancel':
      return t('取消服务预约', 'Cancel Appointment')
    case 'task.list':
      return t('查看任务列表', 'List Tasks')
    case 'task.create':
      return t('新建任务', 'Create Task')
    case 'task.complete':
      return t('完成任务', 'Complete Task')
    case 'audit.list':
      return t('查看操作记录', 'View Audit Log')
    case 'definition.get':
      return t('查看模型定义', 'View Schema Definition')
    case 'definition.plan':
      return t('预览字段与模型变更', 'Preview Schema Change')
    case 'definition.apply':
      return t('发布字段与模型变更', 'Apply Schema Change')
    case 'definition.rollback_plan':
      return t('预览模型回滚', 'Preview Schema Rollback')
    case 'definition.rollback':
      return t('回滚模型版本', 'Rollback Schema Version')
    case 'definition.hard_purge':
      return t('永久清理已归档模型', 'Purge Archived Schema')
    case 'record.create':
      return t('新增业务记录', 'Create Record')
    case 'record.update':
      return t('更新业务记录', 'Update Record')
    case 'record.get':
      return t('查看业务记录', 'View Record')
    case 'record.query':
      return t('查询业务记录', 'Query Records')
    case 'record.archive':
      return t('归档业务记录', 'Archive Record')
    case 'rule.list':
      return t('查看自动化规则', 'List Automation Rules')
    case 'rule.create':
      return t('新建自动化规则', 'Create Automation Rule')
    case 'rule.enable':
      return t('启用自动化规则', 'Enable Automation Rule')
    case 'rule.disable':
      return t('停用自动化规则', 'Disable Automation Rule')
    case 'rule.runs':
      return t('查看规则运行记录', 'View Rule Runs')
    case 'scenario.load':
      return t('加载演示场景', 'Load Demo Scenario')
    case 'scenario.reset':
      return t('重置演示数据', 'Reset Demo Data')
    case 'approvals.key.register':
      return t('注册安全审批密钥', 'Register Approval Key')
    case 'auth.agent_token.create':
      return t('签发外部访问令牌', 'Create Access Token')
    case 'auth.agent_token.revoke':
      return t('撤销外部访问令牌', 'Revoke Access Token')
    default:
      return commandId
  }
}

export function humanizeFieldKey(key: string): string {
  switch (key) {
    case 'name':
      return t('姓名', 'Name')
    case 'nameEn':
      return t('英文名称', 'English Name')
    case 'tier':
      return t('等级', 'Tier')
    case 'status':
      return t('状态', 'Status')
    case 'ownerEmployeeId':
      return t('负责人', 'Owner')
    case 'coachEmployeeId':
      return t('授课教练 / 顾问', 'Coach / Consultant')
    case 'assigneeEmployeeId':
      return t('指派人', 'Assignee')
    case 'memberId':
      return t('会员', 'Member')
    case 'employeeId':
      return t('员工', 'Staff')
    case 'serviceId':
      return t('服务项目', 'Service')
    case 'appointmentId':
      return t('预约', 'Appointment')
    case 'startAt':
      return t('开始时间', 'Start Time')
    case 'endAt':
      return t('结束时间', 'End Time')
    case 'dueAt':
      return t('截止时间', 'Due Time')
    case 'priceCents':
      return t('价格', 'Price')
    case 'unitMinutes':
      return t('时长', 'Duration')
    case 'defaultCapacity':
      return t('席位容量', 'Capacity')
    case 'seatsBooked':
    case 'seats':
      return t('预约席位', 'Seats')
    case 'reason':
    case 'cancelReason':
      return t('原因', 'Reason')
    case 'enabled':
      return t('启用状态', 'Enabled')
    case 'servicesToCreate':
      return t('新增服务', 'New Services')
    case 'teamsToCreate':
      return t('新增团队', 'New Teams')
    case 'existingServiceIds':
      return t('保留的已有服务', 'Existing Services Kept')
    case 'existingTeamIds':
      return t('保留的已有团队', 'Existing Teams Kept')
    case 'templateId':
    case 'template':
      return t('业务模板', 'Template')
    case 'templateVersion':
      return t('模板版本', 'Template Version')
    case 'services':
    case 'servicesAdded':
      return t('服务数量', 'Services')
    case 'importedMembers':
      return t('导入会员', 'Imported Members')
    case 'createCount':
    case 'willCreateCount':
      return t('新增会员', 'New Members')
    case 'updateCount':
    case 'willUpdateCount':
      return t('更新会员', 'Updated Members')
    case 'skippedCount':
      return t('跳过重复或异常', 'Skipped Rows')
    case 'totalCsvRows':
    case 'totalRows':
      return t('名单总行数', 'Total Rows')
    case 'definitionRevision':
    case 'currentDefinitionRevision':
    case 'nextDefinitionRevision':
      return t('模型版本', 'Schema Version')
    case 'fakeMembersSeeded':
      return t('生成虚假会员数', 'Seeded Fake Members')
    case 'phone':
      return t('手机号', 'Phone')
    case 'email':
      return t('邮箱', 'Email')
    case 'role':
      return t('岗位角色', 'Role')
    case 'priority':
      return t('优先级', 'Priority')
    case 'notes':
      return t('备注', 'Notes')
    case 'description':
      return t('说明', 'Description')
    case 'title':
      return t('标题', 'Title')
    case 'accountId':
      return t('登录账号', 'Login Account')
    case 'expiresOn':
      return t('有效期至', 'Expires On')
    case 'dryRunMatchedCount':
      return t('历史预演命中数', 'Dry-run Matches')
    case 'dryRunTotalScanned':
      return t('预演扫描记录数', 'Records Scanned')
    case 'objectId':
      return t('业务对象', 'Business Object')
    case 'fieldId':
      return t('字段', 'Field')
    case 'archived':
      return t('归档状态', 'Archived')
    case 'purged':
      return t('清理状态', 'Purged')
    case 'pausedReason':
      return t('停用原因', 'Pause Reason')
    case 'ops':
      return t('变更步骤', 'Operations')
    default:
      return key
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function formatReadableTimestamp(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  const ms = value < 1e12 ? value * 1000 : value
  try {
    return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
  } catch {
    return new Date(ms).toLocaleString()
  }
}

function humanizeReasonCode(reason: string): string {
  switch (reason) {
    case 'cancelled_by_admin':
      return t('管理员取消', 'Cancelled by administrator')
    case 'cancelled_by_human':
      return t('人工取消', 'Cancelled by operator')
    case 'disabled_by_user':
      return t('手动停用', 'Disabled by user')
    default:
      return reason
  }
}

function resolveEmployee(id: unknown, lookups?: ApprovalNameLookups): string {
  if (id === null || id === undefined || id === '') return t('未分配', 'Unassigned')
  const key = String(id)
  return lookups?.employees?.get(key) ?? key
}

function resolveMember(id: unknown, lookups?: ApprovalNameLookups): string {
  if (id === null || id === undefined || id === '') return '—'
  const key = String(id)
  return lookups?.members?.get(key) ?? key
}

function resolveService(id: unknown, lookups?: ApprovalNameLookups): string {
  if (id === null || id === undefined || id === '') return '—'
  const key = String(id)
  return lookups?.services?.get(key) ?? key
}

function humanizeFieldValue(
  key: string,
  value: unknown,
  lookups?: ApprovalNameLookups,
): string {
  if (value === null || value === undefined || value === '') {
    if (key === 'ownerEmployeeId' || key === 'assigneeEmployeeId') return t('未分配', 'Unassigned')
    return t('无', 'None')
  }
  if (typeof value === 'boolean') {
    if (key === 'enabled') return value ? t('已启用', 'Enabled') : t('已停用', 'Disabled')
    if (key === 'archived') return value ? t('已归档', 'Archived') : t('未归档', 'Active')
    return value ? t('是', 'Yes') : t('否', 'No')
  }
  if (typeof value === 'number') {
    if (key === 'priceCents') return formatPriceCents(value)
    if (key === 'unitMinutes') return t(`${value} 分钟`, `${value} min`)
    if (key === 'defaultCapacity' || key === 'seatsBooked' || key === 'seats') {
      return t(`${value} 席位`, `${value} seat(s)`)
    }
    if (key === 'startAt' || key === 'endAt' || key === 'dueAt') return formatReadableTimestamp(value)
    if (key === 'definitionRevision' || key === 'currentDefinitionRevision' || key === 'nextDefinitionRevision') {
      return `v${value}`
    }
    return String(value)
  }
  if (typeof value === 'string') {
    if (key === 'status') return humanizeStatus(value)
    if (key === 'tier') return humanizeTier(value)
    if (key === 'role') return humanizeRole(value)
    if (key === 'priority') return humanizePriority(value)
    if (key === 'templateId' || key === 'template') return humanizeTemplate(value)
    if (key === 'ownerEmployeeId' || key === 'coachEmployeeId' || key === 'assigneeEmployeeId') {
      return resolveEmployee(value, lookups)
    }
    if (key === 'memberId') return resolveMember(value, lookups)
    if (key === 'serviceId') return resolveService(value, lookups)
    if (key === 'reason' || key === 'cancelReason' || key === 'pausedReason') {
      return humanizeReasonCode(value)
    }
    if (value === 'mixed') return t('原多位负责人', 'Multiple previous owners')
    return value
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return t('0 项', '0 items')
    const names = value
      .map((item) => {
        if (typeof item === 'string') return item
        const rec = asRecord(item)
        if (!rec) return null
        if (typeof rec.name === 'string' && rec.name) return rec.name
        if (typeof rec.title === 'string' && rec.title) return rec.title
        return null
      })
      .filter((item): item is string => Boolean(item))
    if (names.length > 0) {
      const preview = names.slice(0, 3).join('、')
      return names.length > 3
        ? t(`共 ${value.length} 项（${preview} 等）`, `${value.length} items (${preview}, …)`)
        : t(`共 ${value.length} 项（${preview}）`, `${value.length} items (${preview})`)
    }
    return t(`共 ${value.length} 项`, `${value.length} items`)
  }
  const obj = asRecord(value)
  if (obj) {
    if (typeof obj.name === 'string' && obj.name) return obj.name
    if (typeof obj.title === 'string' && obj.title) return obj.title
    const keys = Object.keys(obj)
    return keys.length === 0 ? t('无', 'None') : t(`包含 ${keys.length} 项属性`, `${keys.length} fields`)
  }
  return String(value)
}

function formatRawJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function extractDiffRows(challenge: ApprovalChallengeResponse): DiffRow[] {
  const rows: DiffRow[] = []
  const preview = asRecord(challenge.preview) ?? {}

  const rawDiff = preview.diff
  if (Array.isArray(rawDiff)) {
    for (const item of rawDiff) {
      const entry = asRecord(item)
      if (!entry) continue
      const path = String(entry.field ?? entry.path ?? entry.target ?? entry.key ?? 'item')
      if ('before' in entry || 'after' in entry) {
        const before = entry.before
        const after = entry.after
        const kind: DiffRow['kind'] =
          before === undefined || before === null
            ? 'added'
            : after === undefined || after === null
              ? 'removed'
              : 'changed'
        rows.push({ kind, path, before, after })
      } else {
        rows.push({ kind: 'changed', path, after: entry })
      }
    }
    if (rows.length > 0) return rows
  }

  const diffObj = asRecord(rawDiff)
  const beforeObj = asRecord(preview.before) ?? asRecord(diffObj?.before)
  const afterObj = asRecord(preview.after) ?? asRecord(diffObj?.after)

  if (beforeObj || afterObj) {
    const keys = new Set([...Object.keys(beforeObj ?? {}), ...Object.keys(afterObj ?? {})])
    for (const key of keys) {
      const b = beforeObj?.[key]
      const a = afterObj?.[key]
      if (JSON.stringify(b) === JSON.stringify(a)) continue
      if (b === undefined) rows.push({ kind: 'added', path: key, after: a })
      else if (a === undefined) rows.push({ kind: 'removed', path: key, before: b })
      else rows.push({ kind: 'changed', path: key, before: b, after: a })
    }
    if (rows.length > 0) return rows
  }

  if (diffObj) {
    for (const [key, val] of Object.entries(diffObj)) {
      if (key === 'before' || key === 'after') continue
      const pair = asRecord(val)
      if (pair && ('before' in pair || 'after' in pair)) {
        const kind: DiffRow['kind'] =
          pair.before === undefined || pair.before === null
            ? 'added'
            : pair.after === undefined || pair.after === null
              ? 'removed'
              : 'changed'
        rows.push({ kind, path: key, before: pair.before, after: pair.after })
      } else {
        rows.push({ kind: 'changed', path: key, after: val })
      }
    }
    if (rows.length > 0) return rows
  }

  const planObj = asRecord(challenge.canonicalPlan)
  if (planObj) {
    for (const [key, val] of Object.entries(planObj)) {
      if (key === 'commandId') continue
      rows.push({ kind: 'added', path: key, after: val })
    }
  }
  return rows
}

const SKIPPED_SUMMARY_KEYS = new Set([
  'commandId',
  'revision',
  'expectedRevision',
  'createdAt',
  'updatedAt',
  'createdBy',
  'custom',
  'sampleMatchedRecordIds',
  'definitionId',
  'planDigest',
  'hasOwnerUpdate',
])

function summarizeSchemaOp(op: Record<string, unknown>, idx: number): HumanSummaryRow {
  const kind = String(op.op ?? op.type ?? op.action ?? '')
  const fieldObj = asRecord(op.field)
  const objectObj = asRecord(op.object)
  const fieldLabel =
    asRecord(fieldObj?.label)?.zhCN ??
    asRecord(fieldObj?.label)?.en ??
    fieldObj?.id ??
    op.fieldId ??
    ''
  const objectLabel =
    asRecord(objectObj?.label)?.zhCN ??
    asRecord(objectObj?.label)?.en ??
    objectObj?.id ??
    op.objectId ??
    ''

  if (kind === 'add_field' || kind === 'addField') {
    return {
      id: `op-${idx}`,
      primary: t(`新增字段「${String(fieldLabel || '未命名')}」`, `Add field "${String(fieldLabel || 'unnamed')}"`),
      secondary: objectLabel ? t(`所属对象：${String(objectLabel)}`, `Object: ${String(objectLabel)}`) : undefined,
      badge: fieldObj?.type ? String(fieldObj.type) : undefined,
      badgeTone: 'leaf',
      kind: 'added',
    }
  }
  if (kind === 'add_object' || kind === 'addObject') {
    return {
      id: `op-${idx}`,
      primary: t(`新增业务对象「${String(objectLabel || '未命名')}」`, `Add object "${String(objectLabel || 'unnamed')}"`),
      badge: t('新增', 'Add'),
      badgeTone: 'leaf',
      kind: 'added',
    }
  }
  if (kind.includes('archive')) {
    return {
      id: `op-${idx}`,
      primary: t(
        `归档「${String(fieldLabel || objectLabel || '定义项')}」`,
        `Archive "${String(fieldLabel || objectLabel || 'item')}"`,
      ),
      badge: t('归档', 'Archive'),
      badgeTone: 'pollen',
      kind: 'removed',
    }
  }
  if (kind.includes('type')) {
    return {
      id: `op-${idx}`,
      primary: t(`调整字段「${String(fieldLabel || '字段')}」类型`, `Change type of "${String(fieldLabel || 'field')}"`),
      secondary:
        op.toType !== undefined
          ? t(`目标类型：${String(op.toType)}`, `Target type: ${String(op.toType)}`)
          : undefined,
      badge: t('变更', 'Update'),
      badgeTone: 'sky',
      kind: 'changed',
    }
  }
  return {
    id: `op-${idx}`,
    primary: t(`模型结构变更 #${idx + 1}`, `Schema operation #${idx + 1}`),
    secondary: String(objectLabel || fieldLabel || kind || ''),
    kind: 'changed',
  }
}

export function buildHumanReadableSummary(
  challenge: ApprovalChallengeResponse,
  lookups?: ApprovalNameLookups,
): HumanReadableSummary {
  const sections: HumanSummarySection[] = []
  const notes: string[] = []
  const preview = asRecord(challenge.preview) ?? {}
  const diffObj = asRecord(preview.diff)
  const beforeVal = preview.before !== undefined ? preview.before : diffObj?.before
  const afterVal = preview.after !== undefined ? preview.after : diffObj?.after
  const beforeObj = asRecord(beforeVal)
  const afterObj = asRecord(afterVal)
  const planObj = asRecord(challenge.canonicalPlan)

  if (challenge.commandId === 'template.install') {
    const servicesToCreate = Array.isArray(afterObj?.servicesToCreate) ? afterObj.servicesToCreate : []
    const teamsToCreate = Array.isArray(afterObj?.teamsToCreate) ? afterObj.teamsToCreate : []

    if (servicesToCreate.length > 0) {
      sections.push({
        id: 'tpl-services',
        title: t('将新增的服务项目', 'Services to Create'),
        badge: t(`${servicesToCreate.length} 项`, `${servicesToCreate.length}`),
        items: servicesToCreate.map((raw, idx) => {
          const svc = asRecord(raw) ?? {}
          const name = String(svc.name ?? svc.serviceId ?? `#${idx + 1}`)
          const mins = typeof svc.unitMinutes === 'number' ? t(`${svc.unitMinutes} 分钟`, `${svc.unitMinutes} min`) : ''
          const price = typeof svc.priceCents === 'number' ? formatPriceCents(svc.priceCents) : ''
          const cap =
            typeof svc.defaultCapacity === 'number'
              ? t(`${svc.defaultCapacity} 席位`, `${svc.defaultCapacity} seat(s)`)
              : ''
          const meta = [mins, price, cap].filter(Boolean).join(' · ')
          return {
            id: `svc-${String(svc.serviceId ?? idx)}`,
            primary: meta ? `${name} · ${meta}` : name,
            secondary: typeof svc.description === 'string' && svc.description ? svc.description : undefined,
            kind: 'added',
          }
        }),
      })
    }

    if (teamsToCreate.length > 0) {
      sections.push({
        id: 'tpl-teams',
        title: t('将新增的团队部门', 'Teams to Create'),
        badge: t(`${teamsToCreate.length} 个`, `${teamsToCreate.length}`),
        items: teamsToCreate.map((raw, idx) => {
          const team = asRecord(raw) ?? {}
          const name = String(team.name ?? team.teamId ?? `#${idx + 1}`)
          const desc = typeof team.description === 'string' && team.description ? team.description : ''
          return {
            id: `team-${String(team.teamId ?? idx)}`,
            primary: desc ? `${name} — ${desc}` : name,
            kind: 'added',
          }
        }),
      })
    }

    const existingServices = Array.isArray(beforeObj?.existingServiceIds) ? beforeObj.existingServiceIds : []
    if (existingServices.length > 0) {
      notes.push(
        t(
          `已有 ${existingServices.length} 项同名服务将保持原样，不会覆盖您的修改。`,
          `${existingServices.length} existing service(s) will be preserved without overwriting.`,
        ),
      )
    }

    if (afterObj?.fakeMembersSeeded === 0 || servicesToCreate.length > 0 || teamsToCreate.length > 0) {
      notes.push(t('不会生成任何虚假会员数据', 'No synthetic member data will be created'))
    }

    if (sections.length > 0) return { sections, notes }
    notes.push(t('不会生成任何虚假会员数据', 'No synthetic member data will be created'))
  }

  if (challenge.commandId === 'member.batch_assign') {
    const beforeRows = Array.isArray(beforeVal) ? beforeVal : []
    const afterRows = Array.isArray(afterVal) ? afterVal : []

    if (afterRows.length > 0) {
      const beforeById = new Map<string, Record<string, unknown>>()
      for (const item of beforeRows) {
        const rec = asRecord(item)
        if (rec?.memberId) beforeById.set(String(rec.memberId), rec)
      }

      const rows: HumanSummaryRow[] = afterRows.map((raw, idx) => {
        const afterRow = asRecord(raw) ?? {}
        const memberId = String(afterRow.memberId ?? idx)
        const beforeRow = beforeById.get(memberId) ?? asRecord(beforeRows[idx])
        const memberName = String(
          afterRow.name ?? beforeRow?.name ?? resolveMember(memberId, lookups),
        )
        const oldOwner = resolveEmployee(beforeRow?.ownerEmployeeId, lookups)
        const newOwner = resolveEmployee(afterRow.ownerEmployeeId, lookups)
        const ownerChanged =
          beforeRow?.ownerEmployeeId !== afterRow.ownerEmployeeId ||
          planObj?.hasOwnerUpdate === true ||
          planObj?.ownerEmployeeId !== undefined
        const oldTier = typeof beforeRow?.tier === 'string' ? beforeRow.tier : undefined
        const newTier = typeof afterRow.tier === 'string' ? afterRow.tier : undefined
        const tierChanged = Boolean(newTier && oldTier && oldTier !== newTier)

        const detail = ownerChanged
          ? `${memberName} · ${t('原负责人：', 'From: ')}${oldOwner} → ${t('新负责人：', 'To: ')}${newOwner}`
          : memberName
        return {
          id: `batch-${memberId}`,
          primary: detail,
          badge: tierChanged
            ? `${humanizeTier(oldTier!)} → ${humanizeTier(newTier!)}`
            : newTier && !ownerChanged
              ? humanizeTier(newTier)
              : undefined,
          badgeTone: tierChanged ? 'sky' : undefined,
          kind: 'changed',
        }
      })

      sections.push({
        id: 'batch-members',
        title: t('受影响的会员名单', 'Affected Members'),
        badge: t(`${rows.length} 位`, `${rows.length}`),
        items: rows,
      })
      return { sections, notes }
    }

    const memberIds = Array.isArray(planObj?.memberIds) ? planObj.memberIds.map(String) : []
    if (memberIds.length > 0) {
      const targetOwner = resolveEmployee(planObj?.ownerEmployeeId, lookups)
      const targetTier = typeof planObj?.tier === 'string' && planObj.tier ? humanizeTier(planObj.tier) : undefined
      sections.push({
        id: 'batch-members',
        title: t('受影响的会员名单', 'Affected Members'),
        badge: t(`${memberIds.length} 位`, `${memberIds.length}`),
        items: memberIds.map((id) => ({
          id: `batch-${id}`,
          primary: `${resolveMember(id, lookups)} · ${t('新负责人：', 'New owner: ')}${targetOwner}`,
          badge: targetTier,
          badgeTone: targetTier ? 'sky' : undefined,
          kind: 'changed',
        })),
      })
      return { sections, notes }
    }
  }

  if (challenge.commandId === 'member.import_csv') {
    const createCount =
      typeof diffObj?.willCreateCount === 'number'
        ? diffObj.willCreateCount
        : typeof afterObj?.createCount === 'number'
          ? afterObj.createCount
          : Array.isArray(planObj?.rowsToCreate)
            ? planObj.rowsToCreate.length
            : typeof preview.affectedCount === 'number'
              ? preview.affectedCount
              : 0
    const updateCount =
      typeof diffObj?.willUpdateCount === 'number'
        ? diffObj.willUpdateCount
        : typeof afterObj?.updateCount === 'number'
          ? afterObj.updateCount
          : Array.isArray(planObj?.rowsToUpdate)
            ? planObj.rowsToUpdate.length
            : 0
    const skippedCount =
      typeof diffObj?.skippedCount === 'number'
        ? diffObj.skippedCount
        : typeof afterObj?.skippedCount === 'number'
          ? afterObj.skippedCount
          : 0

    const summaryRows: HumanSummaryRow[] = [
      {
        id: 'csv-create',
        primary: t(`将新增 ${createCount} 位会员`, `${createCount} new member(s) to create`),
        badge: t('新增', 'Create'),
        badgeTone: 'leaf',
        kind: 'added',
      },
    ]
    if (updateCount > 0) {
      summaryRows.push({
        id: 'csv-update',
        primary: t(`将更新 ${updateCount} 位已有会员`, `${updateCount} existing member(s) to update`),
        badge: t('更新', 'Update'),
        badgeTone: 'sky',
        kind: 'changed',
      })
    }
    if (skippedCount > 0) {
      summaryRows.push({
        id: 'csv-skip',
        primary: t(`已跳过 ${skippedCount} 行重复或格式异常记录`, `${skippedCount} duplicate or invalid row(s) skipped`),
        badge: t('跳过', 'Skipped'),
        badgeTone: 'pollen',
        kind: 'info',
      })
    }
    sections.push({
      id: 'csv-stats',
      title: t('导入清单汇总', 'Import Summary'),
      items: summaryRows,
    })

    const previewList = Array.isArray(diffObj?.validRows)
      ? diffObj.validRows
      : Array.isArray(planObj?.rowsToCreate)
        ? planObj.rowsToCreate
        : []
    if (previewList.length > 0) {
      const shown = previewList.slice(0, 8)
      const items: HumanSummaryRow[] = shown.map((raw, idx) => {
        const rec = asRecord(raw) ?? {}
        const name = String(rec.name ?? `#${idx + 1}`)
        const contact = [rec.phone, rec.email].filter((v) => typeof v === 'string' && v).join(' · ')
        const tier = typeof rec.tier === 'string' && rec.tier ? humanizeTier(rec.tier) : undefined
        return {
          id: `csv-row-${idx}`,
          primary: name,
          secondary: contact || undefined,
          badge: tier,
          badgeTone: tier ? 'sky' : undefined,
          kind: 'added',
        }
      })
      if (previewList.length > shown.length) {
        items.push({
          id: 'csv-more',
          primary: t(
            `以及其余 ${previewList.length - shown.length} 位会员`,
            `Plus ${previewList.length - shown.length} more member(s)`,
          ),
          kind: 'info',
        })
      }
      sections.push({
        id: 'csv-preview',
        title: t('待导入会员预览', 'Members Preview'),
        badge: t(`${previewList.length} 位`, `${previewList.length}`),
        items,
      })
    }
    return { sections, notes }
  }

  if (challenge.commandId === 'appointment.cancel') {
    const items: HumanSummaryRow[] = []
    if (beforeObj?.serviceId) {
      items.push({
        id: 'appt-service',
        primary: `${t('服务项目', 'Service')}：${resolveService(beforeObj.serviceId, lookups)}`,
        kind: 'info',
      })
    }
    if (beforeObj?.memberId) {
      items.push({
        id: 'appt-member',
        primary: `${t('预约会员', 'Member')}：${resolveMember(beforeObj.memberId, lookups)}`,
        kind: 'info',
      })
    }
    if (beforeObj?.coachEmployeeId) {
      items.push({
        id: 'appt-coach',
        primary: `${t('授课教练 / 顾问', 'Coach / Consultant')}：${resolveEmployee(beforeObj.coachEmployeeId, lookups)}`,
        kind: 'info',
      })
    }
    if (typeof beforeObj?.startAt === 'number') {
      items.push({
        id: 'appt-time',
        primary: `${t('原预约时间', 'Scheduled Time')}：${formatReadableTimestamp(beforeObj.startAt)}`,
        kind: 'info',
      })
    }
    items.push({
      id: 'appt-status',
      primary: `${t('预约状态', 'Status')}：${humanizeStatus(String(beforeObj?.status ?? 'scheduled'))} → ${humanizeStatus('cancelled')}`,
      badge: t('释放席位', 'Releases seats'),
      badgeTone: 'rose',
      kind: 'removed',
    })
    const reason = afterObj?.cancelReason ?? planObj?.reason
    if (typeof reason === 'string' && reason.trim()) {
      items.push({
        id: 'appt-reason',
        primary: `${t('取消原因', 'Reason')}：${humanizeReasonCode(reason.trim())}`,
        kind: 'info',
      })
    }
    sections.push({
      id: 'appt-cancel',
      title: t('将取消的预约详情', 'Appointment to Cancel'),
      items,
    })
    return { sections, notes }
  }

  if (challenge.commandId === 'member.archive' || challenge.commandId === 'employee.archive') {
    const isMember = challenge.commandId === 'member.archive'
    const targetName = String(
      afterObj?.name ??
        beforeObj?.name ??
        (isMember ? resolveMember(planObj?.memberId, lookups) : resolveEmployee(planObj?.employeeId, lookups)),
    )
    const prevStatus = humanizeStatus(String(beforeObj?.status ?? 'active'))
    const items: HumanSummaryRow[] = [
      {
        id: 'archive-target',
        primary: `${isMember ? t('会员姓名', 'Member') : t('员工姓名', 'Staff')}：${targetName}`,
        kind: 'info',
      },
      {
        id: 'archive-status',
        primary: `${t('档案状态', 'Status')}：${prevStatus} → ${humanizeStatus('archived')}`,
        badge: t('归档', 'Archive'),
        badgeTone: 'pollen',
        kind: 'removed',
      },
    ]
    const reason = planObj?.reason
    if (typeof reason === 'string' && reason.trim()) {
      items.push({
        id: 'archive-reason',
        primary: `${t('归档原因', 'Reason')}：${humanizeReasonCode(reason.trim())}`,
        kind: 'info',
      })
    }
    sections.push({
      id: 'archive-summary',
      title: isMember ? t('会员归档明细', 'Member Archive Details') : t('员工归档明细', 'Staff Archive Details'),
      items,
    })
    notes.push(
      t(
        '归档为安全软停用，历史预约与操作记录仍会完整保留。',
        'Archiving is non-destructive; historical appointments and records stay intact.',
      ),
    )
    return { sections, notes }
  }

  if (challenge.commandId === 'rule.enable') {
    const ruleName = String(afterObj?.name ?? beforeObj?.name ?? '')
    const items: HumanSummaryRow[] = []
    if (ruleName) {
      items.push({
        id: 'rule-name',
        primary: `${t('规则名称', 'Rule')}：${ruleName}`,
        kind: 'info',
      })
    }
    items.push({
      id: 'rule-status',
      primary: `${t('启用状态', 'Status')}：${t('已停用', 'Disabled')} → ${t('已启用', 'Enabled')}`,
      badge: t('生效', 'Enable'),
      badgeTone: 'leaf',
      kind: 'changed',
    })
    const matched =
      typeof afterObj?.dryRunMatchedCount === 'number'
        ? afterObj.dryRunMatchedCount
        : typeof planObj?.dryRunMatchedCount === 'number'
          ? planObj.dryRunMatchedCount
          : undefined
    if (matched !== undefined) {
      items.push({
        id: 'rule-dryrun',
        primary: t(`历史数据预演命中 ${matched} 条记录`, `Dry-run matched ${matched} historical record(s)`),
        badge: t('预演结果', 'Dry-run'),
        badgeTone: 'sky',
        kind: 'info',
      })
    }
    sections.push({
      id: 'rule-enable',
      title: t('自动化规则变更', 'Automation Rule Change'),
      items,
    })
    return { sections, notes }
  }

  if (
    challenge.commandId === 'definition.apply' ||
    challenge.commandId === 'definition.rollback' ||
    challenge.commandId === 'template.upgrade_apply'
  ) {
    const ops = Array.isArray(diffObj?.ops)
      ? diffObj.ops
      : Array.isArray(planObj?.ops)
        ? planObj.ops
        : []
    if (ops.length > 0) {
      sections.push({
        id: 'def-ops',
        title: t('模型变更内容', 'Schema Changes'),
        badge: t(`${ops.length} 项`, `${ops.length}`),
        items: ops.map((item, idx) => summarizeSchemaOp(asRecord(item) ?? {}, idx)),
      })
      notes.push(t('支持随时无损回滚至历史版本', 'Can be rolled back losslessly anytime'))
      return { sections, notes }
    }
  }

  const diffRows = extractDiffRows(challenge)
  const cleanRows: HumanSummaryRow[] = []
  for (let idx = 0; idx < diffRows.length; idx++) {
    const row = diffRows[idx]
    if (SKIPPED_SUMMARY_KEYS.has(row.path)) continue
    const label = humanizeFieldKey(row.path)
    const valueText =
      row.kind === 'changed'
        ? `${humanizeFieldValue(row.path, row.before, lookups)} → ${humanizeFieldValue(row.path, row.after, lookups)}`
        : row.kind === 'added'
          ? humanizeFieldValue(row.path, row.after, lookups)
          : humanizeFieldValue(row.path, row.before, lookups)
    cleanRows.push({
      id: `diff-${row.path}-${idx}`,
      primary: `${label}：${valueText}`,
      badge:
        row.kind === 'added'
          ? t('新增', 'Add')
          : row.kind === 'removed'
            ? t('移除', 'Remove')
            : t('变更', 'Change'),
      badgeTone: row.kind === 'added' ? 'leaf' : row.kind === 'removed' ? 'rose' : 'pollen',
      kind: row.kind,
    })
  }

  if (cleanRows.length > 0) {
    sections.push({
      id: 'generic-changes',
      title: t('变更明细', 'Change Summary'),
      items: cleanRows,
    })
  }

  return { sections, notes }
}

function formatCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export type BusinessApprovalSheetProps = {
  client: BusinessClient
  approvalId: string
  actorId: string
  scopeKey: string
  nameLookups?: ApprovalNameLookups
  onClose: () => void
  onConfirmed: (result: ConfirmApprovalResponse) => void
  onCancelled: (approvalId: string) => void
}

export function BusinessApprovalSheet({
  client,
  approvalId,
  actorId,
  scopeKey,
  nameLookups,
  onClose,
  onConfirmed,
  onCancelled,
}: BusinessApprovalSheetProps) {
  useLocale()
  const [challenge, setChallenge] = useState<ApprovalChallengeResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [storedKey, setStoredKey] = useState<StoredApprovalKey | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    setChallenge(null)
    Promise.all([
      client.getApprovalChallenge(approvalId),
      loadStoredApprovalKey(scopeKey),
    ])
      .then(([res, key]) => {
        if (!active) return
        setChallenge(res)
        setStoredKey(key)
        setNow(Date.now())
      })
      .catch((reason) => {
        if (!active) return
        setError(errorMessage(reason))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [client, approvalId, scopeKey])

  useEffect(() => {
    if (!challenge) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [challenge])

  const expiresAtMs = challenge ? (challenge.expiresAt < 1e12 ? challenge.expiresAt * 1000 : challenge.expiresAt) : 0
  const remainingMs = challenge ? Math.max(0, expiresAtMs - now) : 0
  const expired = Boolean(challenge && remainingMs === 0)

  const humanSummary = useMemo(
    () => (challenge ? buildHumanReadableSummary(challenge, nameLookups) : null),
    [challenge, nameLookups],
  )

  const previewRecord = asRecord(challenge?.preview) ?? {}
  const affectedCount =
    typeof previewRecord.affectedCount === 'number' ? previewRecord.affectedCount : undefined
  const warnings = Array.isArray(previewRecord.warnings)
    ? previewRecord.warnings.map((w) => String(w))
    : []

  const rawDiffJson = useMemo(() => {
    if (!challenge) return ''
    return formatRawJson({
      before: previewRecord.before ?? asRecord(previewRecord.diff)?.before ?? null,
      after: previewRecord.after ?? asRecord(previewRecord.diff)?.after ?? null,
      diff: previewRecord.diff ?? null,
      canonicalPlan: challenge.canonicalPlan ?? null,
    })
  }, [challenge, previewRecord])

  async function handleConfirm() {
    if (!challenge || submitting || cancelling || expired) return
    setSubmitting(true)
    setError('')
    try {
      const result = await client.confirmApproval(approvalId, {
        challenge,
        actorId,
        scopeKey,
        keyId: storedKey?.keyId,
        privateKey: storedKey?.keyPair.privateKey,
      })
      onConfirmed(result)
    } catch (reason) {
      if (reason instanceof HttpError && reason.status === 409) {
        setError(
          t(
            '数据已发生变动，请关闭此窗口并重新发起操作后再确认。',
            'Data changed since preview. Close this sheet and retry before confirming.',
          ),
        )
      } else {
        setError(errorMessage(reason))
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCancel() {
    if (submitting || cancelling) return
    setCancelling(true)
    setError('')
    try {
      await client.cancelApproval(approvalId, 'cancelled_by_human')
      onCancelled(approvalId)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setCancelling(false)
    }
  }

  // Portaled outside the console tree and marked data-agent-hidden so createAgent cannot read nonces or press confirm.
  return createPortal(
    <div className="bc-approval-portal" data-agent-hidden="">
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !submitting && !cancelling) onClose()
        }}
      >
        <DialogBackdrop className="vb-overlay" data-agent-hidden="" />
        <DialogContent
          className="bc-approval-sheet"
          initialFocus="content"
          data-agent-hidden=""
          aria-describedby="bc-approval-desc"
        >
          <div className="bc-dialog-header">
            <div>
              <DialogTitle>{t('确认执行重要变更', 'Confirm High-Impact Change')}</DialogTitle>
              <DialogDescription id="bc-approval-desc">
                {t(
                  '以下变更已由系统核对锁定，确认后将立即生效。',
                  'Verified and locked by the server. Confirm to apply.',
                )}
              </DialogDescription>
            </div>
            <DialogClose
              className="vb-icon"
              aria-label={t('关闭审批单', 'Close approval sheet')}
              data-agent-hidden=""
              disabled={submitting || cancelling}
            >
              <X size={18} />
            </DialogClose>
          </div>

          {loading && (
            <p role="status" className="vb-muted">
              {t('正在加载待确认变更详情…', 'Loading change details…')}
            </p>
          )}

          {challenge && (
            <>
              <div className="bc-approval-chips">
                <span className="bc-pill" data-tone={challenge.riskTier === 'R3' ? 'rose' : 'pollen'}>
                  {humanizeRisk(challenge.riskTier, 'sheet')}
                </span>
                <span className="bc-pill" data-tone="sky">
                  {humanizeCommand(challenge.commandId)}
                </span>
                {affectedCount !== undefined && (
                  <span className="bc-pill">
                    {t(`影响 ${affectedCount} 项`, `Affects ${affectedCount} item(s)`)}
                  </span>
                )}
                <span
                  className="bc-pill"
                  data-tone={expired ? 'rose' : 'pollen'}
                  style={{ marginInlineStart: 'auto' }}
                >
                  <Clock3 size={13} aria-hidden="true" />
                  {expired
                    ? t('已过期', 'Expired')
                    : `${t('剩余有效', 'Expires in')} ${formatCountdown(remainingMs)}`}
                </span>
              </div>

              <div className="bc-approval-summary">
                {challenge.spokenSummary ||
                  t('请核对下方变更明细后确认执行。', 'Review the changes below before confirming.')}
              </div>

              {warnings.length > 0 && (
                <div className="bc-csv-list" role="note" aria-label={t('变更注意事项', 'Change warnings')}>
                  {warnings.map((warning, idx) => (
                    <div key={`${idx}:${warning}`} className="bc-csv-row" data-tone="pollen">
                      {warning}
                    </div>
                  ))}
                </div>
              )}

              {humanSummary && humanSummary.sections.length > 0 && (
                <div className="bc-approval-sections">
                  {humanSummary.sections.map((sec) => (
                    <div key={sec.id} className="bc-approval-section">
                      <div className="bc-approval-section-head">
                        <span className="bc-approval-section-title">{sec.title}</span>
                        {sec.badge && (
                          <span className="bc-pill" data-tone="sky">
                            {sec.badge}
                          </span>
                        )}
                      </div>
                      <ul className="bc-approval-list">
                        {sec.items.map((item) => (
                          <li key={item.id} className="bc-approval-row" data-kind={item.kind ?? 'info'}>
                            <div className="bc-approval-row-copy">
                              <span className="bc-approval-row-primary">{item.primary}</span>
                              {item.secondary && (
                                <span className="bc-approval-row-sub">{item.secondary}</span>
                              )}
                            </div>
                            {item.badge && (
                              <span className="bc-pill" data-tone={item.badgeTone}>
                                {item.badge}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}

              {humanSummary && humanSummary.notes.length > 0 && (
                <div className="bc-approval-notes">
                  {humanSummary.notes.map((note, idx) => (
                    <div key={`${idx}:${note}`} className="bc-approval-note">
                      <Check size={14} aria-hidden="true" />
                      <span>{note}</span>
                    </div>
                  ))}
                </div>
              )}

              <Collapsible defaultOpen={false} className="bc-tech-collapsible" data-agent-hidden="">
                <CollapsibleTrigger className="bc-tech-trigger" data-agent-hidden="">
                  <span>{t('查看技术详情（原始变更数据）', 'View technical details (raw diff)')}</span>
                  <ChevronRight size={15} className="bc-tech-chevron" aria-hidden="true" />
                </CollapsibleTrigger>
                <CollapsiblePanel className="bc-tech-panel" data-agent-hidden="">
                  <div className="bc-crypto-meta">
                    <span>{t('命令标识', 'Command')}: {challenge.commandId}</span>
                    <span>{t('审批单号', 'Approval ID')}: {challenge.approvalId}</span>
                    <span>
                      {storedKey
                        ? t(`验证方式：本机安全密钥 (${storedKey.deviceLabel})`, `Verification: Device Key (${storedKey.deviceLabel})`)
                        : t('验证方式：网页安全确认门户', 'Verification: Web Confirmation Portal')}
                    </span>
                    <span>Plan: {challenge.planDigest.slice(0, 12)}…</span>
                    <span>State: {challenge.baseStateHash.slice(0, 12)}…</span>
                  </div>
                  <pre className="bc-tech-pre">{rawDiffJson}</pre>
                </CollapsiblePanel>
              </Collapsible>
            </>
          )}

          {error && (
            <div className="bc-alert" role="alert">
              {error}
            </div>
          )}

          <div className="bc-approval-footer">
            <Button
              type="button"
              className="bc-btn-danger"
              data-agent-hidden=""
              disabled={loading || submitting || cancelling}
              onClick={() => void handleCancel()}
            >
              {cancelling ? t('正在取消…', 'Cancelling…') : t('拒绝并取消', 'Reject & Cancel')}
            </Button>
            <Button
              type="button"
              className="bc-btn-dew air-dew"
              data-agent-hidden=""
              disabled={loading || !challenge || submitting || cancelling || expired}
              onClick={() => void handleConfirm()}
            >
              <Check size={16} aria-hidden="true" />
              {submitting ? t('正在确认执行…', 'Confirming…') : t('确认执行', 'Confirm Action')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>,
    document.body,
  )
}
