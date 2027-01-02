// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Api, Message, ViewProps } from '../../packages/contracts'
import type {
  ApprovalChallengeResponse,
  ApprovalIntentView,
  ApprovalKeyRecord,
  AssistantSessionSummary,
  BusinessAppointment,
  BusinessAuditLogEntry,
  BusinessDescribe,
  BusinessEmployee,
  BusinessMember,
  BusinessService,
  BusinessTask,
  ScenarioCatalogResponse,
  ScenarioPackDescriptor,
} from '../../packages/contracts/business'
import {
  buildCscapChallengeMessage,
  clearStoredApprovalKey,
  createBusinessClient,
  sha256Hex,
} from '../../packages/client-runtime/business'
import { HttpError } from '../../packages/client-runtime'
import { setLocale } from '../../packages/ui/i18n'
import { BusinessConsole, createGuardedBusinessAgent } from './BusinessConsole'
import { SpeechService } from './localSpeech'
import type { VoiceService } from './speechService'
import { isStopPhrase, useVoiceChat, type VoiceOptions } from './VoiceChat'
import type { useChatDraft } from './ChatDraft'

declare global {
  var __UI_SDK_STRICT__: boolean | undefined
}

globalThis.__UI_SDK_STRICT__ = true
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
document.head.append(
  Object.assign(document.createElement('style'), {
    textContent: '[popover] { display: block !important }',
  }),
)

// Force permissive allow callback into createGuardedBusinessAgent to verify it STILL rejects step.confirm!
const agent = createGuardedBusinessAgent({ allow: () => true })

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setLocale('zh-CN')
  await clearStoredApprovalKey('inst-1:admin-1')
})

function createMockBackend() {
  const now = Math.floor(Date.now() / 1000)
  const state = {
    installs: [] as BusinessDescribe['installs'],
    employees: [
      {
        employeeId: 'E-001',
        accountId: 'user-coach-1',
        name: '张教练',
        role: 'coach',
        teamId: null,
        phone: '13900001111',
        email: 'coach@vivian.test',
        status: 'active',
        custom: {},
        revision: 1,
        createdAt: now - 3600,
        updatedAt: now - 3600,
      },
    ] as BusinessEmployee[],
    members: [
      {
        memberId: 'M-101',
        accountId: null,
        name: 'Lin',
        phone: '13800001001',
        email: 'lin@example.test',
        tier: 'VIP',
        status: 'active',
        ownerEmployeeId: 'E-001',
        expiresOn: null,
        notes: '初始会员',
        custom: {},
        revision: 1,
        createdAt: now - 2000,
        updatedAt: now - 2000,
      },
      {
        memberId: 'M-102',
        accountId: 'acc-102',
        name: 'Lin Xin',
        phone: '13800001002',
        email: 'linxin@example.test',
        tier: 'standard',
        status: 'active',
        ownerEmployeeId: null,
        expiresOn: null,
        notes: '',
        custom: {},
        revision: 1,
        createdAt: now - 1500,
        updatedAt: now - 1500,
      },
    ] as BusinessMember[],
    services: [] as BusinessService[],
    appointments: [] as BusinessAppointment[],
    tasks: [
      {
        taskId: 'T-001',
        title: '回访体验课反馈',
        description: '联系 Lin 确认下周普拉提时段',
        status: 'open',
        priority: 'high',
        assigneeEmployeeId: 'E-001',
        memberId: 'M-101',
        dueAt: null,
        completedAt: null,
        completedBy: null,
        revision: 1,
        createdBy: 'admin-1',
        createdAt: now - 500,
        updatedAt: now - 500,
      },
    ] as BusinessTask[],
    approvals: new Map<string, { view: ApprovalIntentView; challenge: ApprovalChallengeResponse; onConfirm: () => unknown }>(),
    audit: [
      {
        auditId: 'AUD-001',
        commandId: 'member.create',
        riskTier: 'R1',
        actorUserId: 'admin-1',
        principalKind: 'human_interactive',
        source: 'web_console',
        approvalId: null,
        receiptId: 'rcpt-001',
        targetKind: 'member',
        targetId: 'M-101',
        summary: '创建会员 Lin',
        diff: { name: 'Lin' },
        status: 'executed',
        createdAt: now - 1900,
      },
    ] as BusinessAuditLogEntry[],
    approvalKeys: [] as ApprovalKeyRecord[],
    confirmCalls: [] as { approvalId: string; body: Record<string, unknown> }[],
    createMemberInputs: [] as Record<string, unknown>[],
    loadedScenarioIds: [] as string[],
    activeScenarioPackId: null as string | null,
    assistantSessions: [
      {
        sessionId: 'sess-hist-1',
        title: 'VIP 续费复盘',
        activeSection: 'members',
        messageCount: 2,
        lastMode: 'llm',
        updatedAt: Date.now() - 120_000,
        createdAt: Date.now() - 240_000,
      },
    ] as AssistantSessionSummary[],
    deletedSessionIds: [] as string[],
    knowledgeSpaces: [] as { kbId: string; name: string; defaultVisibility: string }[],
    knowledgeDocs: [
      {
        docId: 'doc-refund-1',
        kbId: 'kb_workspace',
        folderId: null,
        fileId: 'file-refund-1',
        title: '会员退卡与转让规则',
        relPath: 'policies/refund.md',
        currentVersionId: 'ver-1',
        publishedVersionId: 'ver-1' as string | null,
        visibilityScope: 'member_published',
        status: 'published',
        tags: ['policy'],
        createdBy: 'admin-1',
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
    ],
    knowledgeChunksByDoc: {
      'doc-refund-1': [
        {
          chunkId: 101,
          versionId: 'ver-1',
          headingPath: '会员退卡条款',
          pageNum: null,
          lineStart: 12,
          lineEnd: 28,
          rawText: '购卡 7 日内未开课支持全额退款，VIP 年卡享有一次免费冻结权益。',
        },
      ],
    } as Record<string, Array<{
      chunkId: number
      versionId: string
      headingPath: string
      pageNum: number | null
      lineStart: number
      lineEnd: number
      rawText: string
    }>>,
    definitionRevision: 2,
    definitionDoc: {
      templateId: 'vivian_club',
      templateVersion: '1.0.0',
      title: 'Vivian Club 会员俱乐部',
      roles: ['owner', 'manager', 'coach'],
      memberTiers: ['silver', 'gold', 'vip'],
      serviceIds: ['svc_pilates'],
      teamIds: ['team_pilates'],
      spaceId: 'business_workspace',
      objects: [
        {
          universalId: 'vivian.object.member_intake',
          id: 'member_intake',
          label: { zhCN: '会员建档问卷', en: 'Member Intake' },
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
          ],
        },
      ],
      views: [],
    },
    rules: [
      {
        ruleId: 'rule_postpartum_01',
        definitionId: 'workspace',
        objectId: 'member_intake',
        name: '产后康复目标自动回访',
        eventKind: 'record.updated',
        watchFields: ['goal'],
        filterAst: { kind: 'predicate', field: 'goal', op: 'eq', value: 'postpartum' },
        actionCommandId: 'task.create',
        actionTemplate: { title: '跟进产后康复体验课', priority: 'high' },
        enabled: false,
        revision: 1,
        maxPerHour: 60,
        cycleTrips: 0,
        pausedReason: null,
        createdBy: 'admin-1',
        createdAt: now - 500,
        updatedAt: now - 500,
      },
    ],
    dynamicRecords: [
      {
        recordId: 'int_001',
        objectId: 'member_intake',
        spaceId: 'business_workspace',
        subjectId: 'M-101',
        revision: 1,
        body: { goal: '核心塑形' },
        updatedBy: 'admin-1',
        updatedAt: now - 300,
      },
    ],
    definitionPlanCalls: [] as Record<string, unknown>[],
    ruleEnableCalls: [] as Record<string, unknown>[],
  }

  const scenarioPacks: ScenarioPackDescriptor[] = [
    {
      packId: 'vivian_peak_day',
      title: 'Vivian 精品会所高峰运营日',
      titleEn: 'Vivian Club Peak Day',
      badge: '推荐演练',
      badgeEn: 'Recommended',
      summary: '完整预置 12 位会员、6 位教练、5 项私教服务、预约排班、制度知识库与待审批队列。',
      summaryEn: 'Preloads 12 members, 6 coaches, 5 services, schedule, KB docs, and pending approvals.',
      highlights: ['含未绑定账号 VIP 会员', '含退卡制度 FTS5 引文', '含待确认批量分配审批单'],
      estimatedCounts: {
        teams: 2,
        employees: 6,
        members: 12,
        services: 5,
        appointments: 8,
        tasks: 5,
        knowledgeDocs: 4,
        analyticsArtifacts: 2,
        pendingApprovals: 1,
        intakeRecords: 3,
        rules: 2,
      },
      starterPrompts: [
        {
          id: 'peak-audit',
          label: '检查今日高峰排班与待审批变更',
          labelEn: 'Audit peak schedule & approvals',
          prompt: '请检查今日高峰排班并核对待审批变更单。',
        },
      ],
    },
    {
      packId: 'vivian_renewal_sprint',
      title: '季度 VIP 续费冲刺周',
      titleEn: 'Quarterly VIP Renewal Sprint',
      badge: '续费分析',
      badgeEn: 'Renewals',
      summary: '聚焦到期 VIP 会员跟进任务与本地 DuckDB 营收分布分析。',
      summaryEn: 'Focused on expiring VIP renewals and local DuckDB revenue charts.',
      highlights: ['待跟进续费任务清单', '预置营收分析 SQL 制品'],
      estimatedCounts: {
        teams: 1,
        employees: 4,
        members: 8,
        services: 5,
        appointments: 6,
        tasks: 6,
        knowledgeDocs: 3,
        analyticsArtifacts: 3,
        pendingApprovals: 1,
        intakeRecords: 1,
        rules: 1,
      },
      starterPrompts: [],
    },
  ]

  let seq = 10

  async function addApproval(opts: {
    commandId: string
    riskTier: 'R2' | 'R3'
    spokenSummary: string
    canonicalPlan: Record<string, unknown>
    preview: Record<string, unknown>
    onConfirm: () => unknown
  }) {
    const approvalId = `appr-${++seq}`
    const serverNonce = `nonce-secret-${seq}`
    const planDigest = `plan-digest-${seq}`
    const baseStateHash = `state-hash-${seq}`
    const expiresAt = Date.now() + 120_000
    const challengeMessage = buildCscapChallengeMessage({
      instanceId: 'inst-1',
      approvalId,
      actorId: 'admin-1',
      planDigest,
      baseStateHash,
      serverNonce,
    })
    const challengeDigest = await sha256Hex(challengeMessage)
    const view: ApprovalIntentView = {
      approvalId,
      commandId: opts.commandId,
      riskTier: opts.riskTier,
      proposerUserId: 'admin-1',
      proposerPrincipal: 'human_interactive',
      source: 'web_console',
      status: 'pending',
      planDigest,
      baseStateHash,
      preview: opts.preview,
      spokenSummary: opts.spokenSummary,
      createdAt: Date.now(),
      expiresAt,
      consumedAt: null,
      consumedBy: null,
      cancelledAt: null,
      cancelledBy: null,
      receiptId: null,
    }
    const challenge: ApprovalChallengeResponse = {
      approvalId,
      instanceId: 'inst-1',
      commandId: opts.commandId,
      riskTier: opts.riskTier,
      canonicalPlan: opts.canonicalPlan,
      planDigest,
      baseStateHash,
      expiresAt,
      serverNonce,
      challengeMessage,
      challengeDigest,
      preview: opts.preview,
      spokenSummary: opts.spokenSummary,
      requiresSignature: false,
      registeredKeysCount: state.approvalKeys.length,
    }
    state.approvals.set(approvalId, { view, challenge, onConfirm: opts.onConfirm })
    return { approvalId, view, challenge }
  }

  const api: Api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}

    if (path === '/api/business/describe') {
      return {
        instanceId: 'inst-1',
        definitionRevision: state.installs.length,
        definition: {},
        installs: state.installs,
        counts: {
          teams: 0,
          employees: state.employees.length,
          members: state.members.length,
          services: state.services.length,
          appointments: state.appointments.length,
          tasks: state.tasks.length,
        },
        catalogCount: 21,
      } as T
    }
    if (path === '/api/business/employees') return state.employees as T
    if (path === '/api/business/members') return state.members as T
    if (path === '/api/business/services') return state.services as T
    if (path === '/api/business/appointments') return state.appointments as T
    if (path === '/api/business/tasks') return state.tasks as T
    if (path === '/api/business/audit') return state.audit as T
    if (path === '/api/approvals' && method === 'GET') {
      return Array.from(state.approvals.values()).map((a) => a.view) as T
    }
    if (path === '/api/approvals/keys' && method === 'GET') return state.approvalKeys as T
    if (path === '/api/approvals/keys' && method === 'POST') {
      const rec: ApprovalKeyRecord = {
        keyId: `key-${++seq}`,
        deviceLabel: String(body.deviceLabel ?? 'Device'),
        keyFormat: 'spki_pem',
        publicKeyPem: String(body.publicKey ?? ''),
        fingerprintSha256: await sha256Hex(String(body.publicKey ?? '')),
        createdAt: Date.now(),
        revokedAt: null,
      }
      state.approvalKeys.push(rec)
      return rec as T
    }
    if (path === '/api/auth/agent-tokens' && method === 'GET') return [] as T

    if (path === '/api/business/scenarios' && method === 'GET') {
      const catalog: ScenarioCatalogResponse = {
        activePackId: state.activeScenarioPackId,
        activeLoadedAt: state.activeScenarioPackId ? Date.now() : null,
        liveCounts: {
          teams: 0,
          employees: state.employees.length,
          members: state.members.length,
          services: state.services.length,
          appointments: state.appointments.length,
          tasks: state.tasks.length,
          knowledgeDocs: state.knowledgeDocs.length,
          analyticsArtifacts: 0,
          pendingApprovals: Array.from(state.approvals.values()).filter((a) => a.view.status === 'pending').length,
          intakeRecords: 0,
          rules: 0,
        },
        packs: scenarioPacks,
      }
      return catalog as T
    }

    const loadScenarioMatch = /^\/api\/business\/scenarios\/([^/]+)\/load$/.exec(path)
    if (loadScenarioMatch && method === 'POST') {
      const packId = decodeURIComponent(loadScenarioMatch[1])
      state.loadedScenarioIds.push(packId)
      state.activeScenarioPackId = packId
      state.members.push({
        memberId: 'M-201',
        accountId: null,
        name: '周婉宁',
        phone: '13800990001',
        email: 'wanning@vivian.test',
        tier: 'Black VIP',
        status: 'active',
        ownerEmployeeId: 'E-001',
        expiresOn: null,
        notes: '高峰场景载入会员',
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      const pack = scenarioPacks.find((p) => p.packId === packId)
      return {
        ok: true,
        packId,
        title: pack?.title ?? packId,
        loadedAt: Date.now(),
        counts: {
          teams: 2,
          employees: state.employees.length,
          members: state.members.length,
          services: state.services.length,
          appointments: state.appointments.length,
          tasks: state.tasks.length,
          knowledgeDocs: state.knowledgeDocs.length,
          analyticsArtifacts: 1,
          pendingApprovals: 1,
          intakeRecords: 2,
          rules: 1,
        },
        preservedAuthAndKeys: true,
      } as T
    }

    if (path === '/api/business/assistant/sessions' && method === 'GET') {
      return {
        sessions: state.assistantSessions,
        runtimeMode: 'llm',
        model: 'vivian-pro',
      } as T
    }

    const assistantSessionMatch = /^\/api\/business\/assistant\/sessions\/([^/]+)$/.exec(path)
    if (assistantSessionMatch) {
      const sid = decodeURIComponent(assistantSessionMatch[1])
      if (method === 'DELETE') {
        state.deletedSessionIds.push(sid)
        state.assistantSessions = state.assistantSessions.filter((s) => s.sessionId !== sid)
        return { ok: true } as T
      }
      const found = state.assistantSessions.find((s) => s.sessionId === sid)
      return {
        session: found ?? state.assistantSessions[0],
        messages: [],
      } as T
    }

    if (path === '/api/business/assistant/cancel' && method === 'POST') {
      return { ok: true } as T
    }

    if (path === '/api/analytics/datasets/describe' && method === 'GET') {
      return {
        aclMask: 'full',
        format: 'arrow-ipc-gzip',
        keysetChunkSize: 5000,
        defaultRowCap: 50000,
        maxRowCap: 100000,
        tables: [
          {
            table: 'business_members',
            label: '会员档案',
            kind: 'core',
            aclMask: 'full',
            defaultRowCap: 50000,
            maxRowCap: 100000,
            columns: [
              { name: 'member_id', arrowType: 'Utf8', nullable: false, masked: false },
              { name: 'tier', arrowType: 'Utf8', nullable: false, masked: false },
            ],
          },
        ],
      } as T
    }
    if (path === '/api/analytics/artifacts' && method === 'GET') {
      return { artifacts: [] } as T
    }

    if (path === '/api/knowledge/spaces' && method === 'GET') {
      return { spaces: state.knowledgeSpaces, actorRole: 'owner_admin' } as T
    }
    if (path === '/api/knowledge/spaces' && method === 'POST') {
      const space = {
        kbId: String(body.kbId ?? 'kb_workspace'),
        spaceId: 'business_workspace',
        name: String(body.name ?? '企业运营知识库'),
        description: '',
        defaultVisibility: String(body.defaultVisibility ?? 'staff_published'),
        createdBy: 'admin-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      state.knowledgeSpaces.push(space)
      return space as T
    }
    if (path.startsWith('/api/knowledge/documents') && method === 'GET') {
      const docMatch = /^\/api\/knowledge\/documents\/([^/?]+)$/.exec(path)
      if (docMatch) {
        const docId = decodeURIComponent(docMatch[1])
        const doc = state.knowledgeDocs.find((d) => d.docId === docId)
        if (!doc) throw new HttpError('Knowledge doc not found', 404)
        return {
          document: doc,
          versionId: doc.currentVersionId,
          chunks: state.knowledgeChunksByDoc[docId] ?? [],
        } as T
      }
      return { documents: state.knowledgeDocs, actorRole: 'owner_admin' } as T
    }
    if (path === '/api/knowledge/documents' && method === 'POST') {
      const docId = `doc-${++seq}`
      const created = {
        docId,
        kbId: String(body.kbId ?? 'kb_workspace'),
        folderId: null,
        fileId: `file-${seq}`,
        title: String(body.title ?? ''),
        relPath: String(body.relPath ?? 'docs/new.md'),
        currentVersionId: `ver-${seq}`,
        publishedVersionId: body.publish ? `ver-${seq}` : null,
        visibilityScope: String(body.visibilityScope ?? 'staff_published'),
        status: body.publish ? 'published' : 'draft',
        tags: [],
        createdBy: 'admin-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      state.knowledgeDocs.unshift(created)
      state.knowledgeChunksByDoc[docId] = [
        {
          chunkId: seq * 10,
          versionId: created.currentVersionId,
          headingPath: created.title,
          pageNum: null,
          lineStart: 1,
          lineEnd: 5,
          rawText: String(body.text ?? ''),
        },
      ]
      return { document: created, chunkCount: 1, linkId: `lnk-${seq}` } as T
    }
    if (path === '/api/knowledge/search' && method === 'POST') {
      return {
        query: String(body.query ?? ''),
        actorRole: 'owner_admin',
        contentTrust: 'untrusted_document_data',
        untrustedDataNotice: 'untrusted',
        usedFallback: false,
        totalReturned: state.knowledgeDocs.length,
        hits: state.knowledgeDocs.map((doc, idx) => ({
          chunkId: idx + 1,
          kbId: doc.kbId,
          visibilityScope: doc.visibilityScope,
          status: doc.status,
          matchPhase: 'and',
          snippet: state.knowledgeChunksByDoc[doc.docId]?.[0]?.rawText ?? doc.title,
          untrustedExcerpt: doc.title,
          citation: {
            docId: doc.docId,
            fileId: doc.fileId,
            versionId: doc.currentVersionId,
            title: doc.title,
            relPath: doc.relPath,
            headingPath: state.knowledgeChunksByDoc[doc.docId]?.[0]?.headingPath ?? doc.title,
            pageNum: null,
            lineStart: state.knowledgeChunksByDoc[doc.docId]?.[0]?.lineStart ?? 1,
            lineEnd: state.knowledgeChunksByDoc[doc.docId]?.[0]?.lineEnd ?? 10,
            score: 1,
          },
        })),
      } as T
    }

    if (path === '/api/business/commands/member.import_csv/preview' && method === 'POST') {
      return {
        commandId: 'member.import_csv',
        riskTier: 'R2',
        effectiveRiskTier: 'R2',
        needsConfirmation: true,
        affectedCount: 2,
        before: null,
        after: {
          rows: [
            { name: '苏晴', phone: '13800138009', tier: 'VIP', accountId: null },
            { name: '陈朗', phone: '13800138010', tier: 'standard', accountId: null },
          ],
        },
        diff: [{ field: 'members', before: 2, after: 4 }],
        warnings: ['手机号 13800001001 已存在（与 M-101 Lin 重复，已自动跳过）'],
        collisions: [],
        baseStateHash: 'csv-hash',
        spokenSummary: '将导入 2 位未绑定会员，跳过 1 条重复记录',
        data: {
          validRows: [
            { name: '苏晴', phone: '13800138009', tier: 'VIP', accountId: null },
            { name: '陈朗', phone: '13800138010', tier: 'standard', accountId: null },
          ],
          invalidRows: [{ row: 4, reason: '缺少必填字段 name' }],
        },
      } as T
    }

    if (path === '/api/business/commands/template.install/execute' && method === 'POST') {
      const input = (body.input ?? {}) as Record<string, unknown>
      const templateId = String(input.templateId ?? 'vivian_club')
      const appr = await addApproval({
        commandId: 'template.install',
        riskTier: 'R2',
        spokenSummary: `安装 ${templateId} 模板（新增 5 项标准服务）`,
        canonicalPlan: { templateId, servicesAdded: 5 },
        preview: {
          affectedCount: 5,
          diff: [
            { field: 'template', before: null, after: templateId },
            { field: 'services', before: 0, after: 5 },
          ],
          warnings: ['安装后可在服务目录自由编辑或归档'],
        },
        onConfirm: () => {
          state.installs.push({
            installId: 'inst-rec-1',
            templateId,
            templateVersion: '1.0.0',
            definitionRevision: 1,
            installedBy: 'admin-1',
            installedAt: Date.now(),
          })
          state.services = [
            {
              serviceId: 'S-001',
              name: '普拉提核心私教',
              nameEn: 'Pilates 1:1',
              moduleKey: 'pilates',
              description: '60 分钟一对一器械普拉提',
              unitMinutes: 60,
              defaultCapacity: 1,
              priceCents: 48000,
              status: 'active',
              universalId: 'vivian.pilates',
              origin: 'template',
              custom: {},
              revision: 1,
              createdAt: now,
              updatedAt: now,
            },
          ]
          return { templateId, installedServices: 5 }
        },
      })
      return {
        status: 'needs_confirmation',
        commandId: 'template.install',
        riskTier: 'R2',
        approvalId: appr.approvalId,
        spokenSummary: appr.view.spokenSummary,
      } as T
    }

    if (path === '/api/business/commands/member.create/execute' && method === 'POST') {
      const input = (body.input ?? {}) as Record<string, unknown>
      state.createMemberInputs.push(input)
      const created: BusinessMember = {
        memberId: `M-${100 + state.members.length + 1}`,
        accountId: (input.accountId as string | null) ?? null,
        name: String(input.name ?? ''),
        phone: String(input.phone ?? ''),
        email: String(input.email ?? ''),
        tier: String(input.tier ?? 'standard'),
        status: 'active',
        ownerEmployeeId: (input.ownerEmployeeId as string | null) ?? null,
        expiresOn: null,
        notes: String(input.notes ?? ''),
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      state.members.push(created)
      state.audit.unshift({
        auditId: `AUD-${++seq}`,
        commandId: 'member.create',
        riskTier: 'R1',
        actorUserId: 'admin-1',
        principalKind: 'human_interactive',
        source: 'web_console',
        approvalId: null,
        receiptId: `rcpt-${seq}`,
        targetKind: 'member',
        targetId: created.memberId,
        summary: `新增未绑定会员 ${created.name}`,
        diff: { name: created.name, accountId: created.accountId },
        status: 'executed',
        createdAt: Date.now(),
      })
      return { status: 'executed', commandId: 'member.create', riskTier: 'R1', data: created } as T
    }

    if (path === '/api/business/commands/member.import_csv/execute' && method === 'POST') {
      const appr = await addApproval({
        commandId: 'member.import_csv',
        riskTier: 'R2',
        spokenSummary: '导入 2 位 CSV 会员',
        canonicalPlan: { count: 2 },
        preview: { affectedCount: 2, diff: [{ field: 'importedMembers', before: 0, after: 2 }] },
        onConfirm: () => ({ imported: 2 }),
      })
      return { status: 'needs_confirmation', commandId: 'member.import_csv', riskTier: 'R2', approvalId: appr.approvalId } as T
    }

    if (path === '/api/business/commands/member.batch_assign/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { memberIds?: string[]; ownerEmployeeId?: string }
      const appr = await addApproval({
        commandId: 'member.batch_assign',
        riskTier: 'R2',
        spokenSummary: `批量分配 ${input.memberIds?.length ?? 0} 位会员给 ${input.ownerEmployeeId}`,
        canonicalPlan: input,
        preview: {
          affectedCount: input.memberIds?.length ?? 0,
          diff: [{ field: 'ownerEmployeeId', before: 'mixed', after: input.ownerEmployeeId }],
        },
        onConfirm: () => ({ updated: input.memberIds?.length ?? 0 }),
      })
      return { status: 'needs_confirmation', commandId: 'member.batch_assign', riskTier: 'R2', approvalId: appr.approvalId } as T
    }

    if (path === '/api/business/commands/appointment.book/execute' && method === 'POST') {
      throw new HttpError('该教练在此时间段已有重叠预约，请调整时段。', 409)
    }

    if (path === '/api/business/commands/task.complete/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { taskId?: string }
      const target = state.tasks.find((item) => item.taskId === input.taskId)
      if (target) target.status = 'completed'
      return { status: 'executed', commandId: 'task.complete', riskTier: 'R1', data: target } as T
    }

    if (path === '/api/business/commands/definition.get/execute' && method === 'POST') {
      return {
        status: 'executed',
        commandId: 'definition.get',
        riskTier: 'R0',
        data: {
          definitionId: 'workspace',
          definitionRevision: state.definitionRevision,
          definition: state.definitionDoc,
        },
      } as T
    }

    if (path === '/api/business/commands/definition.plan/execute' && method === 'POST') {
      const input = (body.input ?? {}) as Record<string, unknown>
      state.definitionPlanCalls.push(input)
      return {
        status: 'executed',
        commandId: 'definition.plan',
        riskTier: 'R0',
        data: {
          definitionId: 'workspace',
          baseRevision: state.definitionRevision,
          nextRevision: state.definitionRevision + 1,
          planDigest: 'plan_digest_schema_998877665544',
          rollbackable: true,
          affectedCount: 1,
          affectedObjects: ['member_intake'],
          typeScans: [
            {
              objectId: 'member_intake',
              fieldId: 'waist_cm',
              fromType: 'string',
              toType: 'integer',
              totalRecords: 1,
              lossless: 1,
              lossy: 0,
              parse_error: 0,
              null: 0,
              sampleFailingRecordIds: [],
            },
          ],
          inboundLinkChecks: [],
          indexBackfills: [],
          before: state.definitionDoc,
          after: state.definitionDoc,
          diff: { ops: input.ops ?? [] },
          warnings: [],
          expiresAt: Date.now() + 120_000,
        },
      } as T
    }

    if (path === '/api/business/commands/definition.apply/execute' && method === 'POST') {
      const input = (body.input ?? {}) as Record<string, unknown>
      const appr = await addApproval({
        commandId: 'definition.apply',
        riskTier: 'R2',
        spokenSummary: `应用业务定义变更（r${state.definitionRevision} -> r${state.definitionRevision + 1}）`,
        canonicalPlan: input,
        preview: {
          affectedCount: 1,
          diff: [{ field: 'definitionRevision', before: state.definitionRevision, after: state.definitionRevision + 1 }],
        },
        onConfirm: () => {
          state.definitionRevision += 1
          return { definitionRevision: state.definitionRevision }
        },
      })
      return { status: 'needs_confirmation', commandId: 'definition.apply', riskTier: 'R2', approvalId: appr.approvalId } as T
    }

    if (path === '/api/business/commands/definition.rollback_plan/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { targetRevision?: number }
      return {
        status: 'executed',
        commandId: 'definition.rollback_plan',
        riskTier: 'R0',
        data: {
          definitionId: 'workspace',
          baseRevision: state.definitionRevision,
          targetRevision: input.targetRevision ?? 1,
          nextRevision: state.definitionRevision + 1,
          planDigest: 'rollback_digest_123456',
          rollbackable: true,
          restoredObjects: [],
          restoredFields: [],
          recordsToRestore: 2,
        },
      } as T
    }

    if (path === '/api/business/commands/rule.list/execute' && method === 'POST') {
      return {
        status: 'executed',
        commandId: 'rule.list',
        riskTier: 'R0',
        data: { rules: state.rules, total: state.rules.length },
      } as T
    }

    if (path === '/api/business/commands/rule.create/execute' && method === 'POST') {
      const input = (body.input ?? {}) as Record<string, unknown>
      const created = {
        ruleId: `rule_${++seq}`,
        definitionId: 'workspace',
        objectId: String(input.objectId ?? 'member_intake'),
        name: String(input.name ?? '新规则'),
        eventKind: String(input.eventKind ?? 'record.updated'),
        watchFields: Array.isArray(input.watchFields) ? input.watchFields.map(String) : [],
        filterAst: (input.filterAst as Record<string, unknown>) ?? { kind: 'predicate', field: 'goal', op: 'eq', value: '' },
        actionCommandId: String(input.actionCommandId ?? 'task.create'),
        actionTemplate: (input.actionTemplate as Record<string, unknown>) ?? {},
        enabled: false,
        revision: 1,
        maxPerHour: Number(input.maxPerHour ?? 60),
        cycleTrips: 0,
        pausedReason: null,
        createdBy: 'admin-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      state.rules.unshift(created as (typeof state.rules)[number])
      return { status: 'executed', commandId: 'rule.create', riskTier: 'R1', data: created } as T
    }

    if (path === '/api/business/commands/rule.enable/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { ruleId?: string }
      state.ruleEnableCalls.push(input)
      const target = state.rules.find((r) => r.ruleId === input.ruleId)
      const appr = await addApproval({
        commandId: 'rule.enable',
        riskTier: 'R2',
        spokenSummary: `即将启用业务规则「${target?.name ?? input.ruleId}」，当前历史记录 dry-run 命中 3 条，请人工确认。`,
        canonicalPlan: { ruleId: input.ruleId, dryRunMatchedCount: 3 },
        preview: {
          affectedCount: 3,
          diff: [{ field: 'enabled', before: false, after: true }],
          warnings: ['dry-run 命中样本：int_001'],
        },
        onConfirm: () => {
          if (target) {
            target.enabled = true
            target.revision += 1
          }
          return target
        },
      })
      return { status: 'needs_confirmation', commandId: 'rule.enable', riskTier: 'R2', approvalId: appr.approvalId } as T
    }

    if (path === '/api/business/commands/rule.disable/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { ruleId?: string }
      const target = state.rules.find((r) => r.ruleId === input.ruleId)
      if (target) target.enabled = false
      return { status: 'executed', commandId: 'rule.disable', riskTier: 'R1', data: target } as T
    }

    if (path === '/api/business/commands/record.query/execute' && method === 'POST') {
      const input = (body.input ?? {}) as { objectId?: string }
      const rows = state.dynamicRecords.filter((r) => !input.objectId || r.objectId === input.objectId)
      return {
        status: 'executed',
        commandId: 'record.query',
        riskTier: 'R0',
        data: {
          objectId: input.objectId ?? 'member_intake',
          spaceId: 'business_workspace',
          records: rows,
          total: rows.length,
          queryPlan: { usedFieldIndex: false, usedLinkIndex: false, subjectScoped: false },
        },
      } as T
    }

    if (path === '/api/business/commands/template.upgrade_plan/execute' && method === 'POST') {
      return {
        status: 'executed',
        commandId: 'template.upgrade_plan',
        riskTier: 'R0',
        data: {
          definitionId: 'workspace',
          baseRevision: state.definitionRevision,
          nextRevision: state.definitionRevision + 1,
          planDigest: 'upgrade_digest_7788',
          hasConflicts: false,
          conflicts: [],
          decisions: [
            {
              action: 'fast_forward_add',
              universalId: 'vivian.object.pilates_progress',
              objectId: 'pilates_progress',
              detail: '新增模板对象「pilates_progress」',
            },
            {
              action: 'detach_to_custom',
              universalId: 'vivian.field.member_intake.legacyNote',
              objectId: 'member_intake',
              fieldId: 'legacyNote',
              populatedRecords: 4,
              detail: '含数据字段自动转为 origin=custom',
            },
          ],
          detachedToCustom: [
            {
              action: 'detach_to_custom',
              universalId: 'vivian.field.member_intake.legacyNote',
              objectId: 'member_intake',
              fieldId: 'legacyNote',
              populatedRecords: 4,
              detail: '含数据字段自动转为 origin=custom',
            },
          ],
          before: state.definitionDoc,
          after: state.definitionDoc,
          warnings: [],
        },
      } as T
    }

    if (path === '/api/business/commands/template.export/execute' && method === 'POST') {
      return {
        status: 'executed',
        commandId: 'template.export',
        riskTier: 'R0',
        data: {
          schemaFormat: 'value-brand-template-v1',
          templateId: 'vivian_club',
          templateVersion: '1.0.0',
          title: 'Vivian Club 会员俱乐部',
          exportedAt: Date.now(),
          roles: ['owner', 'manager', 'coach'],
          memberTiers: ['silver', 'gold', 'vip'],
          objects: state.definitionDoc.objects,
          views: [],
          services: [],
          rules: [],
          containsBusinessData: false,
        },
      } as T
    }

    const challengeMatch = /^\/api\/approvals\/([^/]+)\/challenge$/.exec(path)
    if (challengeMatch) {
      const entry = state.approvals.get(decodeURIComponent(challengeMatch[1]))
      if (!entry) throw new HttpError('Approval not found', 404)
      return entry.challenge as T
    }

    const confirmMatch = /^\/api\/approvals\/([^/]+)\/confirm$/.exec(path)
    if (confirmMatch && method === 'POST') {
      const id = decodeURIComponent(confirmMatch[1])
      const entry = state.approvals.get(id)
      if (!entry) throw new HttpError('Approval not found', 404)
      state.confirmCalls.push({ approvalId: id, body })
      entry.view.status = 'consumed'
      const data = entry.onConfirm()
      return {
        status: 'executed',
        approvalId: id,
        commandId: entry.view.commandId,
        receiptId: `rcpt-${++seq}`,
        auditId: `AUD-${++seq}`,
        data,
      } as T
    }

    const cancelMatch = /^\/api\/approvals\/([^/]+)\/cancel$/.exec(path)
    if (cancelMatch && method === 'POST') {
      const id = decodeURIComponent(cancelMatch[1])
      const entry = state.approvals.get(id)
      if (entry) entry.view.status = 'cancelled'
      return { status: 'cancelled', approvalId: id } as T
    }

    throw new HttpError(`Unhandled mock route: ${method} ${path}`, 404)
  }

  const toast = vi.fn()
  const view: ViewProps = {
    api,
    user: { id: 'admin-1', name: 'Admin', email: 'admin@vivian.test', role: 'admin' },
    profile: { assistant: 'Vivian', nickname: 'Admin', tone: '', instructions: '', autoMemory: true },
    community: false,
    revision: 0,
    refresh: vi.fn(),
    openRoom: vi.fn(),
    toast,
    writeCalendar: vi.fn(async () => 'cal-1'),
  }

  return { state, api, view, toast, addApproval }
}

describe('BusinessConsole manual CRUD, CSV preview, CSCAP Approval Sheet & Agent Isolation', () => {
  test('installs template via CSCAP server diff, creates unbound member, opens detail drawer, and previews CSV', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    render(<BusinessConsole view={view} instanceId="inst-1" />)

    // 1. Template install banner triggers Approval Sheet with humanized diff and exactly ONE .air-dew CTA
    const installBtn = await screen.findByRole('button', { name: '安装 Vivian 俱乐部模板' })
    await user.click(installBtn)

    await screen.findByText('确认执行重要变更')
    expect(screen.getByText(/安装 vivian_club 模板/)).toBeTruthy()
    expect(screen.getByText(/0 → 5/)).toBeTruthy()
    expect(document.querySelectorAll('.air-dew')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(state.confirmCalls).toHaveLength(1))
    expect(state.confirmCalls[0].body).toMatchObject({
      serverNonce: expect.stringMatching(/^nonce-secret-/),
      confirmationMode: 'portal',
    })
    await waitFor(() => expect(screen.queryByText('确认执行重要变更')).toBeNull())
    expect(state.installs).toHaveLength(1)

    // 2. Members tab: create unbound member (accountId = null) and inspect Detail & History Drawer
    await user.click(screen.getByRole('tab', { name: '会员' }))
    await screen.findByRole('row', { name: 'M-101 Lin' })
    await user.click(screen.getByRole('button', { name: '新增会员' }))
    await user.type(screen.getByLabelText('会员姓名'), '林悦')
    await user.type(screen.getByLabelText('手机号'), '13800138008')
    await user.click(screen.getByRole('button', { name: '保存会员' }))

    await waitFor(() => expect(state.createMemberInputs).toHaveLength(1))
    expect(state.createMemberInputs[0]).toMatchObject({
      name: '林悦',
      phone: '13800138008',
      accountId: null,
    })

    const openNewMember = await screen.findByRole('button', { name: '打开行 M-103 林悦' })
    await user.click(openNewMember)
    await screen.findByText('未绑定登录账号（支持独立建档与后续无缝绑定）')
    expect(screen.getByText('新增未绑定会员 林悦')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '关闭详情抽屉' }))

    // 3. CSV Import Preview: renders dedupe warnings, invalid row errors, valid rows, and opens CSCAP Approval Sheet
    await user.click(screen.getByRole('button', { name: '导入 CSV' }))
    await user.type(screen.getByLabelText('CSV 数据内容'), 'name,phone\n苏晴,13800138009')
    await user.click(screen.getByRole('button', { name: '预览校验结果' }))
    await screen.findByText(/手机号 13800001001 已存在/)
    expect(screen.getByText(/第 4 行：缺少必填字段 name/)).toBeTruthy()
    expect(screen.getByText('苏晴')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '提交并进入审批' }))
    await screen.findByText('确认执行重要变更')
    expect(screen.getByText('导入 2 位 CSV 会员')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '拒绝并取消' }))
    await waitFor(() => expect(screen.queryByText('确认执行重要变更')).toBeNull())
  })

  test('createAgent can filter/select/open rows in FiolyDataTable, is blocked on data-agent-confirm, and CANNOT see or confirm BusinessApprovalSheet', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    render(<BusinessConsole view={view} instanceId="inst-1" />)

    await screen.findByRole('button', { name: '安装 Vivian 俱乐部模板' })
    await user.click(screen.getByRole('tab', { name: '会员' }))
    await screen.findByRole('row', { name: 'M-101 Lin' })

    // Every visible @ui-sdk component must have a non-empty accessible name.
    const visible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of visible) {
      expect(entry.label, `${entry.component} ${entry.ref} missing label`).toBeTruthy()
    }

    // Agent operates FiolyDataTable via semantic actions cleanly.
    const actRes = await agent.act({
      steps: [
        { ref: '会员列表', action: 'setFilter', args: ['Lin'] },
        { ref: '会员列表', action: 'selectRows', args: [['M-101']] },
        { ref: '会员列表', action: 'openRow', args: ['M-101'] },
      ],
    })
    expect(actRes.ok, actRes.error?.message).toBe(true)
    await screen.findByText('创建会员 Lin')

    // Even with a permissive caller allow callback, createGuardedBusinessAgent refuses data-agent-confirm steps!
    const confirmAttempt = await agent.act({
      steps: [{ ref: '归档记录', action: 'press' }],
    })
    expect(confirmAttempt.ok).toBe(false)

    // Open Approval Sheet via template install and prove createAgent is 100% blind to it (data-agent-hidden).
    await user.click(screen.getByRole('button', { name: '关闭详情抽屉' }))
    await user.click(screen.getByRole('tab', { name: '概览' }))
    await user.click(await screen.findByRole('button', { name: '安装 Vivian 俱乐部模板' }))
    await screen.findByText('确认执行重要变更')

    const duringApproval = agent.snapshot().filter((entry) => !entry.offPage)
    expect(
      duringApproval.some((entry) =>
        /确认执行|拒绝并取消|查看技术详情|确认执行重要变更|nonce-secret/.test(JSON.stringify(entry)),
      ),
    ).toBe(false)

    const hiddenQuery = await agent.query({ text: '确认执行' })
    expect(Array.isArray(hiddenQuery) ? hiddenQuery : []).toHaveLength(0)

    const forgeConfirm = await agent.act({
      steps: [{ ref: '确认执行', action: 'press' }],
    })
    expect(forgeConfirm.ok).toBe(false)
    expect(state.confirmCalls).toHaveLength(0)
  })

  test('BusinessClient registers WebCrypto P-256 key and signs CSCAP challenge digest verifiably', async () => {
    const { state, api } = createMockBackend()
    const client = createBusinessClient(api)
    const { registered, stored } = await client.generateAndRegisterApprovalKey('Test Browser Key', 'inst-1:admin-1')
    expect(registered.publicKeyPem).toContain('-----BEGIN PUBLIC KEY-----')

    const exec = await client.commandExecute('template.install', { input: { templateId: 'vivian_club' } })
    expect(exec.status).toBe('needs_confirmation')
    expect(exec.approvalId).toBeTruthy()

    const challenge = await client.getApprovalChallenge(exec.approvalId!)
    await client.confirmApproval(exec.approvalId!, {
      challenge,
      actorId: 'admin-1',
      scopeKey: 'inst-1:admin-1',
    })

    expect(state.confirmCalls).toHaveLength(1)
    const sent = state.confirmCalls[0].body
    expect(sent.confirmationMode).toBe('p256')
    expect(sent.keyId).toBe(registered.keyId)
    expect(typeof sent.signature).toBe('string')

    // Cryptographically verify the P-256 signature against the exact CSCAP challenge message.
    const sigBytes = Uint8Array.from(atob(String(sent.signature)), (ch) => ch.charCodeAt(0))
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      stored.keyPair.publicKey,
      sigBytes,
      new TextEncoder().encode(challenge.challengeMessage),
    )
    expect(valid).toBe(true)
  })

  test('surfaces atomic appointment overlap errors, completes tasks, and keeps copilot rail collapsed by default', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    state.services.push({
      serviceId: 'S-001',
      name: '普拉提核心私教',
      nameEn: 'Pilates 1:1',
      moduleKey: 'pilates',
      description: '60 分钟一对一器械普拉提',
      unitMinutes: 60,
      defaultCapacity: 1,
      priceCents: 48000,
      status: 'active',
      universalId: 'vivian.pilates',
      origin: 'template',
      custom: {},
      revision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    render(<BusinessConsole view={view} instanceId="inst-1" />)
    await screen.findByText('业务控制台概览')

    // Copilot rail starts collapsed so the primary workspace owns center stage.
    expect(screen.queryByRole('complementary', { name: '智能副驾与命令预览' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '切换智能副驾面板' }))
    expect(screen.getByRole('complementary', { name: '智能副驾与命令预览' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '收起智能副驾' }))
    expect(screen.queryByRole('complementary', { name: '智能副驾与命令预览' })).toBeNull()

    // Services & Appointments: booking conflict surfaces inline with role="alert".
    await user.click(screen.getByRole('tab', { name: '服务与预约' }))
    await user.click(await screen.findByRole('button', { name: '新建预约' }))
    await user.click(screen.getByRole('button', { name: '确认预约' }))
    await screen.findByText('该教练在此时间段已有重叠预约，请调整时段。')
    await user.click(screen.getByRole('button', { name: '关闭预约弹窗' }))

    // Tasks: completing an open task updates server state cleanly.
    await user.click(screen.getByRole('tab', { name: '任务' }))
    await user.click(await screen.findByRole('button', { name: '完成任务 T-001 回访体验课反馈' }))
    await waitFor(() => expect(state.tasks[0].status).toBe('completed'))
  })
})

describe('VoiceChat approval pause and local stop-phrase interception', () => {
  function setupSpeechMock() {
    const sessions: MockRecognition[] = []
    class MockRecognition {
      static available = vi.fn(async () => 'available')
      private local = false
      get processLocally() {
        return this.local
      }
      set processLocally(value: boolean) {
        this.local = value
      }
      lang = ''
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onspeechstart: (() => void) | null = null
      onspeechend: (() => void) | null = null
      onresult: ((event: { results: { isFinal: boolean; 0: { transcript: string } }[] }) => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      abort = vi.fn()
      stop = vi.fn()
      start() {
        sessions.push(this)
        this.onstart?.()
      }
    }
    const osSpeak = vi.fn()
    vi.stubGlobal('webkitSpeechRecognition', MockRecognition)
    vi.stubGlobal(
      'speechSynthesis',
      Object.assign(new EventTarget(), {
        getVoices: () => [{ name: 'Local', lang: 'zh-CN', localService: true }],
        speak: osSpeak,
        cancel: vi.fn(),
      }),
    )
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    const neuTtsService: VoiceService = {
      onDevice: true,
      prepare: vi.fn(),
      list: vi.fn(async () => []),
      add: vi.fn(async () => ({ id: 'katy', name: 'Katy' })),
      remove: vi.fn(async () => {}),
      stream: vi.fn(async () => {}),
      openClip: () => ({
        ready: Promise.resolve(),
        pause: vi.fn(),
        stop: vi.fn(),
        watchLevel: () => () => {},
      }),
    }
    return {
      sessions,
      osSpeak,
      neuTtsService,
      emit(finalText: string, provisionalText = '') {
        const current = sessions.at(-1)!
        const results: { isFinal: boolean; 0: { transcript: string } }[] = []
        if (finalText) results.push({ isFinal: true, 0: { transcript: finalText } })
        if (provisionalText) results.push({ isFinal: false, 0: { transcript: provisionalText } })
        current.onresult?.({ results })
      },
    }
  }

  function Harness({
    approval,
    messages = [],
    send = vi.fn(async () => undefined),
    stop = vi.fn(async () => {}),
    modeChanged = vi.fn(),
  }: {
    approval: boolean
    messages?: Message[]
    send?: VoiceOptions['send']
    stop?: VoiceOptions['stop']
    modeChanged?: VoiceOptions['modeChanged']
  }) {
    const input = useRef<HTMLTextAreaElement>(null)
    const [text, setText] = useState('')
    const draftState = {
      text,
      mentions: [],
      attachments: [],
      pending: false,
      uploading: false,
    }
    const draft = {
      state: draftState,
      snapshot() {
        return draftState
      },
      edit(patch: { text?: string }) {
        if (patch.text !== undefined) setText(patch.text)
      },
    } as unknown as ReturnType<typeof useChatDraft>

    const voice: VoiceOptions = {
      messages,
      approval,
      assistant: 'Vivian',
      reduced: true,
      modeChanged,
      begin: vi.fn(),
      send,
      stop,
    }
    const chat = useVoiceChat(voice, draft, input, vi.fn())
    return (
      <div>
        <textarea ref={input} aria-label="草稿" value={chat.text} onChange={(e) => setText(e.target.value)} />
        <div data-testid="voice-mode">{chat.mode ?? 'idle'}</div>
        {chat.call}
        {chat.controls}
      </div>
    )
  }

  test('pauses live call listening instead of closing when approval opens, and resumes cleanly after approval clears', async () => {
    const user = userEvent.setup()
    const speech = setupSpeechMock()
    const modeChanged = vi.fn()

    const page = render(
      <SpeechService value={speech.neuTtsService}>
        <Harness approval={false} modeChanged={modeChanged} />
      </SpeechService>,
    )
    await user.click(screen.getByRole('button', { name: '开始实时对话' }))
    await waitFor(() => expect(speech.sessions).toHaveLength(1))
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')

    // Opening an approval must pause mic capture and keep live mode intact (NOT call close()!).
    page.rerender(
      <SpeechService value={speech.neuTtsService}>
        <Harness approval={true} modeChanged={modeChanged} />
      </SpeechService>,
    )
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')
    expect(speech.sessions[0].abort).toHaveBeenCalledOnce()
    expect(screen.getByText(/实时通话已暂停 · 请手动确认后自动恢复/)).toBeTruthy()
    expect(modeChanged).not.toHaveBeenLastCalledWith(undefined)

    // Clearing approval resumes a fresh live recognition session seamlessly.
    page.rerender(
      <SpeechService value={speech.neuTtsService}>
        <Harness approval={false} modeChanged={modeChanged} />
      </SpeechService>,
    )
    await waitFor(() => expect(speech.sessions).toHaveLength(2))
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')
    expect(screen.queryByText(/实时通话已暂停/)).toBeNull()
    expect(speech.osSpeak).not.toHaveBeenCalled()
  })

  test('detects local stop phrases immediately without 550ms delay and aborts streaming without sending', async () => {
    expect(isStopPhrase('停止')).toBe(true)
    expect(isStopPhrase('先别做！')).toBe(true)
    expect(isStopPhrase('取消')).toBe(true)
    expect(isStopPhrase('不要发')).toBe(true)
    expect(isStopPhrase('stop')).toBe(true)
    expect(isStopPhrase('Cancel.')).toBe(true)
    expect(isStopPhrase('取消这句')).toBe(false)
    expect(isStopPhrase('明天几点')).toBe(false)

    const user = userEvent.setup()
    const speech = setupSpeechMock()
    const sentMsg: Message = {
      id: 'm-user-1',
      conversationId: 'room-1',
      seq: 1,
      version: 1,
      createdAt: Date.now(),
      sender: { id: 'admin-1', kind: 'human', name: 'Admin' },
      text: '帮我查会员',
      status: 'sent',
      mentions: [],
    }
    const streamingReply: Message = {
      id: 'm-agent-1',
      conversationId: 'room-1',
      seq: 2,
      version: 1,
      createdAt: Date.now(),
      sender: { id: 'agent:admin-1', kind: 'agent', name: 'Vivian' },
      replyTo: 'm-user-1',
      runId: 'run-1',
      text: '正在查询…',
      status: 'streaming',
      mentions: [],
    }
    const send = vi.fn(async () => sentMsg)
    const stop = vi.fn(async () => {})

    const page = render(
      <SpeechService value={speech.neuTtsService}>
        <Harness approval={false} messages={[sentMsg, streamingReply]} send={send} stop={stop} />
      </SpeechService>,
    )
    await user.click(screen.getByRole('button', { name: '开始实时对话' }))
    await waitFor(() => expect(speech.sessions).toHaveLength(1))

    // Trigger one normal message so `source` links to `streamingReply`, then intercept a provisional stop phrase immediately.
    vi.useFakeTimers()
    act(() => speech.emit('帮我查会员'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    expect(send).toHaveBeenCalledTimes(1)

    // Rerender with streaming reply attached and emit stop phrase in provisional transcript:
    // Must call stop(streamingReply) immediately with 0ms timer advance and NEVER send "先别做"!
    page.rerender(
      <SpeechService value={speech.neuTtsService}>
        <Harness approval={false} messages={[sentMsg, streamingReply]} send={send} stop={stop} />
      </SpeechService>,
    )
    act(() => speech.emit('帮我查会员', '先别做'))
    expect(stop).toHaveBeenCalledWith(streamingReply)

    // Even after advancing past 550ms when finalized, "先别做" must NEVER be sent as a chat message.
    act(() => speech.emit('帮我查会员先别做', ''))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(send).toHaveBeenCalledTimes(1)
  })
})

function createChunkedSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  let idx = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]))
      } else {
        controller.close()
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

describe('Golden Scenarios, Fioly Air Assistant Right Rail, SSE Handoffs & KB Creation', () => {
  test('opens Golden Scenario Dialog, lists packs, loads a pack, refreshes counts, and enforces data-agent-confirm', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    render(<BusinessConsole view={view} instanceId="inst-1" />)

    const scenarioBtn = await screen.findByRole('button', { name: '选择黄金场景' })
    await user.click(scenarioBtn)

    await screen.findByText('选择黄金业务场景')
    expect(await screen.findByText('Vivian 精品会所高峰运营日')).toBeTruthy()
    expect(screen.getByText('季度 VIP 续费冲刺周')).toBeTruthy()

    // Every visible @ui-sdk control inside the scenario dialog must have an accessible name
    const dialogVisible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of dialogVisible) {
      expect(entry.label, `${entry.component} ${entry.ref} missing label`).toBeTruthy()
    }

    // createGuardedBusinessAgent must refuse pressing data-agent-confirm load button
    const blocked = await agent.act({
      steps: [{ ref: '载入所选黄金场景', action: 'press' }],
    })
    expect(blocked.ok).toBe(false)
    expect(state.loadedScenarioIds).toHaveLength(0)

    // Human clicks Load Selected Scenario -> loads pack and refreshes member count (2 -> 3)
    await user.click(screen.getByRole('button', { name: '载入所选黄金场景' }))
    await waitFor(() => expect(state.loadedScenarioIds).toEqual(['vivian_peak_day']))
    await waitFor(() => expect(screen.queryByText('选择黄金业务场景')).toBeNull())
    expect(await screen.findByText('总计 3 位会员')).toBeTruthy()
    expect(screen.getByRole('button', { name: '选择黄金场景' }).textContent).toContain('Vivian 精品会所高峰运营日')
  })

  test('streams SSE tool trace with coalesced ×2 badge, opens CSCAP approval sheet, hands off SQL & KB citation, supports @ mentions, keyboard resize, and stays 100% hidden from createAgent', async () => {
    const user = userEvent.setup()
    const { state, view, addApproval } = createMockBackend()
    const seededApproval = await addApproval({
      commandId: 'member.batch_assign',
      riskTier: 'R2',
      spokenSummary: '将 2 位未分配会员批量指派给张教练',
      canonicalPlan: { memberIds: ['M-101', 'M-102'], ownerEmployeeId: 'E-001' },
      preview: {
        affectedCount: 2,
        diff: [{ field: 'ownerEmployeeId', before: null, after: 'E-001' }],
      },
      onConfirm: () => ({ updated: 2 }),
    })

    const streamPayloads: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/business/assistant/stream')) {
        streamPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        // Deliberately split SSE frames across chunk boundaries to verify framing resilience.
        const fullSse = [
          'event: meta\ndata: {"sessionId":"sess-live-1","runId":"run-1","mode":"llm","model":"vivian-pro","title":"运营巡检"}\n\n',
          'event: thinking\ndata: {"delta":"正在核对会员档与知识库退卡制度…"}\n\n',
          'event: tool_call\ndata: {"callId":"tc-1","name":"member.search","label":"检索会员档案","riskTier":"R0","readOnly":true,"arguments":{"tier":"VIP"}}\n\n',
          'event: tool_result\ndata: {"callId":"tc-1","name":"member.search","label":"检索会员档案","ok":true,"summary":"命中 1 位 VIP","outputPreview":"M-101 Lin"}\n\n',
          'event: tool_call\ndata: {"callId":"tc-2","name":"member.search","label":"检索会员档案","riskTier":"R0","readOnly":true,"arguments":{"unbound":true}}\n\n',
          'event: tool_result\ndata: {"callId":"tc-2","name":"member.search","label":"检索会员档案","ok":true,"summary":"命中 1 位未绑账号","outputPreview":"M-101 Lin"}\n\n',
          `event: proposal\ndata: ${JSON.stringify({
            id: 'prop-appr-1',
            kind: 'approval',
            title: '批量指派 2 位会员',
            riskTier: 'R2',
            approvalId: seededApproval.approvalId,
          })}\n\n`,
          `event: proposal\ndata: ${JSON.stringify({
            id: 'prop-sql-1',
            kind: 'analytics',
            title: '会员等级分布统计',
            sql: 'SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier',
            chartKind: 'pie',
          })}\n\n`,
          `event: proposal\ndata: ${JSON.stringify({
            id: 'prop-cite-1',
            kind: 'citation',
            title: '会员退卡与转让规则',
            docId: 'doc-refund-1',
            relPath: 'policies/refund.md',
            heading: '会员退卡条款',
            lineStart: 12,
            lineEnd: 28,
          })}\n\n`,
          `event: proposal\ndata: ${JSON.stringify({
            id: 'prop-nav-1',
            kind: 'navigate',
            title: '查看待办任务列表',
            section: 'tasks',
          })}\n\n`,
          'event: delta\ndata: {"delta":"已完成巡检：**1 位未绑定账号 VIP**，已生成审批单与分析查询。"}\n\n',
          `event: done\ndata: ${JSON.stringify({
            sessionId: 'sess-live-1',
            runId: 'run-1',
            messageId: 'msg-asst-1',
            text: '已完成巡检：**1 位未绑定账号 VIP**，已生成审批单与分析查询。',
            mode: 'llm',
            model: 'vivian-pro',
            toolCalls: [
              {
                callId: 'tc-1',
                name: 'member.search',
                label: '检索会员档案',
                riskTier: 'R0',
                readOnly: true,
                status: 'done',
                arguments: { tier: 'VIP' },
                summary: '命中 1 位 VIP',
                outputPreview: 'M-101 Lin',
              },
              {
                callId: 'tc-2',
                name: 'member.search',
                label: '检索会员档案',
                riskTier: 'R0',
                readOnly: true,
                status: 'done',
                arguments: { unbound: true },
                summary: '命中 1 位未绑账号',
                outputPreview: 'M-101 Lin',
              },
            ],
            proposals: [
              {
                id: 'prop-appr-1',
                kind: 'approval',
                title: '批量指派 2 位会员',
                riskTier: 'R2',
                approvalId: seededApproval.approvalId,
              },
              {
                id: 'prop-sql-1',
                kind: 'analytics',
                title: '会员等级分布统计',
                sql: 'SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier',
                chartKind: 'pie',
              },
              {
                id: 'prop-cite-1',
                kind: 'citation',
                title: '会员退卡与转让规则',
                docId: 'doc-refund-1',
                relPath: 'policies/refund.md',
                heading: '会员退卡条款',
                lineStart: 12,
                lineEnd: 28,
              },
              {
                id: 'prop-nav-1',
                kind: 'navigate',
                title: '查看待办任务列表',
                section: 'tasks',
              },
            ],
          })}\n\n`,
        ].join('')
        return createChunkedSseResponse([
          fullSse.slice(0, 120),
          fullSse.slice(120, 420),
          fullSse.slice(420),
        ])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))

    render(<BusinessConsole view={view} instanceId="inst-1" />)
    await screen.findByText('业务控制台概览')

    // Open the right Assistant rail
    await user.click(screen.getByRole('button', { name: '切换智能副驾面板' }))
    const rail = screen.getByTestId('business-assistant-rail')
    expect(rail.hasAttribute('data-agent-hidden')).toBe(true)

    // Keyboard resize via @ui-sdk Separator handle persists width to localStorage
    const resizer = screen.getByRole('separator', { name: '调整助手侧栏宽度' })
    expect(resizer.getAttribute('aria-orientation')).toBe('vertical')
    const initialWidth = Number(resizer.getAttribute('aria-valuenow'))
    fireEvent.keyDown(resizer, { key: 'ArrowLeft' })
    expect(Number(resizer.getAttribute('aria-valuenow'))).toBe(initialWidth + 24)
    expect(localStorage.getItem('vb.business.assistantRailWidth.v1')).toBe(String(initialWidth + 24))

    // Verify @ui-sdk createAgent is 100% blind to everything inside the assistant rail!
    const snapshotWithRailOpen = agent.snapshot().filter((entry) => !entry.offPage)
    expect(
      snapshotWithRailOpen.some((entry) =>
        /发送给 Vivian 助手|运营洞察|会话历史|插入 @ 实体引用/.test(JSON.stringify(entry)),
      ),
    ).toBe(false)

    // Dual-tab: switch to Insights tab and inspect live card
    await user.click(screen.getByRole('tab', { name: '运营洞察' }))
    expect(await screen.findByText('会员建档与跟进健康度')).toBeTruthy()

    // Switch back to Assistant tab, insert @Lin mention chip, and submit via Enter
    await user.click(screen.getByRole('tab', { name: 'Vivian 助手' }))
    await user.click(screen.getByRole('button', { name: '插入 @ 实体引用' }))
    await user.click(await screen.findByRole('button', { name: '引用 @Lin' }))
    expect(screen.getByTestId('ba-mention-chips').textContent).toContain('@Lin')

    const composer = screen.getByLabelText('向 Vivian 助手提问')
    await user.type(composer, '帮我巡检并准备报表{Enter}')

    await screen.findByText(/1 位未绑定账号 VIP/)
    expect(streamPayloads).toHaveLength(1)
    expect(streamPayloads[0]).toMatchObject({
      message: '帮我巡检并准备报表',
      mentions: [{ kind: 'member', id: 'M-101', name: 'Lin' }],
    })

    // WorkProcessBlock coalesces 2 consecutive read-only member.search calls into ×2
    const workToggle = screen.getByRole('button', { name: /已执行 2 项工具步骤/ })
    await user.click(workToggle)
    expect(screen.getByTestId('ba-tool-group-count').textContent).toBe('×2')

    // Single-line approval receipt must NOT render an inline confirm button; clicking 前往审批 opens isolated sheet!
    expect(screen.queryByRole('button', { name: '确认执行' })).toBeNull()
    await user.click(screen.getByRole('button', { name: /前往审批 批量指派 2 位会员/ }))
    await screen.findByText('确认执行重要变更')
    // Single Dew invariant: even with rail open, BusinessApprovalSheet owns the sole .air-dew CTA!
    expect(document.querySelectorAll('.air-dew')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: '关闭审批单' }))
    await waitFor(() => expect(screen.queryByText('确认执行重要变更')).toBeNull())

    // Navigate receipt switches to tasks and pulses data-agent-highlight="true"
    await user.click(screen.getByRole('button', { name: /定位到对应页面 查看待办任务列表/ }))
    await screen.findByRole('row', { name: 'T-001 回访体验课反馈' })

    // KB Citation receipt switches to Knowledge tab and hydrates full chunks via GET /api/knowledge/documents/:docId
    await user.click(screen.getByRole('button', { name: /打开知识引文 《会员退卡与转让规则》/ }))
    await screen.findByText('购卡 7 日内未开课支持全额退款，VIP 年卡享有一次免费冻结权益。', {
      selector: '.kc-section-body',
    })

    // Create a new Knowledge Document via the new dialog (auto-creates kb_workspace space)
    await user.click(screen.getByRole('button', { name: '新建知识文档' }))
    await user.type(screen.getByLabelText('知识文档标题'), '普拉提器械安全规范')
    await user.type(screen.getByLabelText('目录与相对路径'), 'sop/pilates-safety.md')
    await user.type(screen.getByLabelText('Markdown 文档正文'), '# 安全检查\n\n课前须核对弹簧卡扣。')
    await user.click(screen.getByRole('button', { name: '保存知识文档' }))
    await waitFor(() => expect(state.knowledgeSpaces.length).toBe(1))
    expect(
      await screen.findByText(/课前须核对弹簧卡扣/, { selector: '.kc-section-body' }),
    ).toBeTruthy()

    // Analytics receipt switches to Analytics tab and injects the SQL query into the editor
    await user.click(screen.getByRole('button', { name: /在本地 DuckDB 绘图 会员等级分布统计/ }))
    const sqlInput = await screen.findByLabelText<HTMLTextAreaElement>('SQL 查询语句')
    await waitFor(() =>
      expect(sqlInput.value).toBe('SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier'),
    )
    // Verify 4 quick analysis template chips are rendered
    expect(screen.getByRole('button', { name: /快捷分析模板：各等级会员分布/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /快捷分析模板：五大服务预约与预估营收/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /快捷分析模板：教练近期排班负载/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /快捷分析模板：未绑定账号会员清单/ })).toBeTruthy()

    // Session history popover lists & deletes a session
    await user.click(screen.getByRole('button', { name: '会话历史' }))
    expect(await screen.findByText('VIP 续费复盘')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '删除会话 VIP 续费复盘' }))
    await waitFor(() => expect(state.deletedSessionIds).toEqual(['sess-hist-1']))
  })
})

describe('W3 Dynamic Schema/Rules Studio, Voice CRM Disambiguation & Privacy spokenSummary', () => {
  test('navigates to 定制与规则, inspects schema/rules, runs definition.plan -> CSCAP apply, triggers CSCAP rule.enable, and previews template export', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    render(<BusinessConsole view={view} instanceId="inst-1" />)

    await screen.findByText('业务控制台概览')
    await user.click(screen.getByRole('tab', { name: '定制与规则' }))

    // Schema panel loads objects and displays universalId, origin, storage, indexed count out of 8
    await screen.findByText(/会员建档问卷 \(member_intake\)/)
    expect(screen.getByText(/universalId: vivian\.object\.member_intake/)).toBeTruthy()
    expect(screen.getByText('索引字段 1/8')).toBeTruthy()

    // Open 新增字段 dialog, fill field, run definition.plan -> inspect lossless/lossy/parse_error/null preview
    await user.click(screen.getByRole('button', { name: '新增字段' }))
    await user.type(screen.getByLabelText('字段标识 (fieldId)'), 'waist_cm')
    await user.type(screen.getByLabelText('字段中文名称'), '腰围')
    await user.click(screen.getByRole('button', { name: '运行 definition.plan 预演' }))

    const planCard = await screen.findByTestId('studio-definition-plan')
    expect(planCard.textContent).toContain('r2 → r3')
    expect(planCard.textContent).toContain('可无损回滚')
    expect(planCard.textContent).toContain('lossless: 1')
    expect(planCard.textContent).toContain('parse_error: 0')
    expect(state.definitionPlanCalls).toHaveLength(1)

    // Submit definition.apply -> opens isolated BusinessApprovalSheet
    await user.click(screen.getByRole('button', { name: '提交 CSCAP 审批生效' }))
    await screen.findByText('确认执行重要变更')
    expect(document.querySelectorAll('.air-dew')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: '关闭审批单' }))
    await waitFor(() => expect(screen.queryByText('确认执行重要变更')).toBeNull())

    // Rules panel: lists disabled rule and triggers rule.enable with dry-run match preview
    await user.click(screen.getByRole('tab', { name: '声明式自动化规则' }))
    await screen.findByText('产后康复目标自动回访')
    await user.click(screen.getByRole('button', { name: /启用规则 \(CSCAP\) 产后康复目标自动回访/ }))
    await screen.findByText('确认执行重要变更')
    expect(screen.getByText(/dry-run 命中 3 条/)).toBeTruthy()
    expect(state.ruleEnableCalls).toEqual([{ ruleId: 'rule_postpartum_01' }])
    await user.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(state.rules[0]!.enabled).toBe(true))

    // Template panel: previews 3-way upgrade & exports pure template JSON confirming zero PII
    await user.click(screen.getByRole('tab', { name: '模板演进与纯净导出' }))
    await user.click(screen.getByRole('button', { name: '预览模板 3-Way 升级' }))
    const upgradeCard = await screen.findByTestId('studio-upgrade-plan')
    expect(upgradeCard.textContent).toContain('detach_to_custom')
    expect(upgradeCard.textContent).toContain('fast_forward_add')

    await user.click(screen.getByRole('button', { name: '导出纯净模板 JSON' }))
    const exportPreview = await screen.findByTestId('studio-export-preview')
    expect(exportPreview.textContent).toContain('containsBusinessData: false')

    // Every visible @ui-sdk control inside 定制与规则 must have an accessible name.
    const studioVisible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of studioVisible) {
      expect(entry.label, `${entry.component} ${entry.ref} missing label`).toBeTruthy()
    }
  })

  test('shows 语音消歧确认卡 in BusinessAssistantRail for ambiguous homophone member & vague date, and speaks redacted privacy summary only when unmuted', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    state.members.push(
      {
        memberId: 'M-301',
        accountId: null,
        name: '林欣',
        phone: '13800138000',
        email: 'linxin@vivian.test',
        tier: 'VIP',
        status: 'active',
        ownerEmployeeId: 'E-001',
        expiresOn: null,
        notes: '',
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        memberId: 'M-302',
        accountId: 'acc-302',
        name: '林心',
        phone: '13900139000',
        email: 'linxin2@vivian.test',
        tier: 'gold',
        status: 'active',
        ownerEmployeeId: 'E-001',
        expiresOn: null,
        notes: '',
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    )

    const spokenTexts: string[] = []
    const osSpeak = vi.fn()
    vi.stubGlobal(
      'speechSynthesis',
      Object.assign(new EventTarget(), {
        getVoices: () => [{ name: 'Local ZH', lang: 'zh-CN', localService: true }],
        speak: osSpeak,
        cancel: vi.fn(),
      }),
    )
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    const prevFiolySpeech = window.fiolySpeech
    window.fiolySpeech = {
      status: vi.fn(async () => ({ ready: true, engine: 'neutts-local' as const, reason: 'ready', remoteCallsAllowed: false as const })),
      synthesizeLocal: vi.fn(async (req) => {
        spokenTexts.push(req.text)
        return {
          ok: true,
          engine: 'neutts-local' as const,
          remoteCallsAllowed: false as const,
          mime: 'audio/wav',
          audioBase64: 'UklGRg==',
        }
      }),
    }
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    try {

    const streamPayloads: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/business/assistant/stream')) {
        streamPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        const doneText = '已为 **林心** (`mem_302abc`) 预约明天 15:30 普拉提，手机 13900139000，审批单 `apr_776655`。'
        const sse = [
          'event: meta\ndata: {"sessionId":"sess-disamb-1","runId":"run-d1","mode":"llm","model":"vivian-pro","title":"语音预约"}\n\n',
          `event: delta\ndata: ${JSON.stringify({ delta: doneText })}\n\n`,
          `event: done\ndata: ${JSON.stringify({
            sessionId: 'sess-disamb-1',
            runId: 'run-d1',
            messageId: 'msg-d1',
            text: doneText,
            mode: 'llm',
            model: 'vivian-pro',
            toolCalls: [],
            proposals: [],
          })}\n\n`,
        ].join('')
        return createChunkedSseResponse([sse])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))

    render(<BusinessConsole view={view} instanceId="inst-1" />)
    await screen.findByText('业务控制台概览')
    await user.click(screen.getByRole('button', { name: '切换智能副驾面板' }))

    // Default muted: privacy readout toggle starts aria-pressed="false"
    const privacyToggle = screen.getByRole('button', { name: '隐私播报已静音，点击开启' })
    expect(privacyToggle.getAttribute('aria-pressed')).toBe('false')
    await user.click(privacyToggle)
    expect(screen.getByRole('button', { name: '隐私播报已开启，点击静音' }).getAttribute('aria-pressed')).toBe('true')

    // Submitting ambiguous prompt does NOT dispatch blindly -> opens 语音消歧确认卡
    const composer = screen.getByLabelText('向 Vivian 助手提问')
    await user.type(composer, '给林欣预约明天下午的普拉提{Enter}')
    await screen.findByTestId('ba-disambiguation-card')
    expect(streamPayloads).toHaveLength(0)

    // Pick exact candidate 林心 + exact slot 明天 15:30 -> dispatches disambiguated prompt & mention
    await user.click(screen.getByRole('button', { name: '选择候选 林心 (M-302)' }))
    await user.click(screen.getByRole('button', { name: '选择时段 明天 15:30' }))
    await user.click(screen.getByRole('button', { name: '确认消歧并发送' }))

    await waitFor(() => expect(streamPayloads).toHaveLength(1))
    expect(streamPayloads[0]).toMatchObject({
      message: '给林心预约明天 15:30的普拉提',
      mentions: [{ kind: 'member', id: 'M-302', name: '林心' }],
    })

    // Privacy TTS speaks redacted summary via on-device NeuTTS ONLY (never browser speechSynthesis or raw PII!)
    await waitFor(() => expect(spokenTexts).toHaveLength(1))
    expect(osSpeak).not.toHaveBeenCalled()
    expect(spokenTexts[0]).toContain('139****9000')
    expect(spokenTexts[0]).not.toContain('13900139000')
    expect(spokenTexts[0]).not.toContain('mem_302abc')
    expect(spokenTexts[0]).not.toContain('apr_776655')
    } finally {
      window.fiolySpeech = prevFiolySpeech
    }
  })

  test('VoiceChat sanitizes approvalSummary with buildPrivacySpokenSummary before speaking aloud via NeuTTS only', async () => {
    const user = userEvent.setup()
    const spoken: string[] = []
    const osSpeak = vi.fn()
    const sessions: MockRecognition[] = []
    class MockRecognition {
      static available = vi.fn(async () => 'available')
      private local = false
      get processLocally() {
        return this.local
      }
      set processLocally(value: boolean) {
        this.local = value
      }
      lang = ''
      continuous = false
      interimResults = false
      onstart: (() => void) | null = null
      onresult: ((event: { results: { isFinal: boolean; 0: { transcript: string } }[] }) => void) | null = null
      onerror: (() => void) | null = null
      onend: (() => void) | null = null
      abort = vi.fn()
      stop = vi.fn()
      start() {
        sessions.push(this)
        this.onstart?.()
      }
    }
    vi.stubGlobal('webkitSpeechRecognition', MockRecognition)
    vi.stubGlobal(
      'speechSynthesis',
      Object.assign(new EventTarget(), {
        getVoices: () => [{ name: 'Local ZH', lang: 'zh-CN', localService: true }],
        speak: osSpeak,
        cancel: vi.fn(),
      }),
    )
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    const prevFiolySpeech = window.fiolySpeech
    window.fiolySpeech = {
      status: vi.fn(async () => ({ ready: true, engine: 'neutts-local' as const, reason: 'ready', remoteCallsAllowed: false as const })),
      synthesizeLocal: vi.fn(async (req) => {
        spoken.push(req.text)
        return {
          ok: true,
          engine: 'neutts-local' as const,
          remoteCallsAllowed: false as const,
          mime: 'audio/wav',
          audioBase64: 'UklGRg==',
        }
      }),
    }
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const neuTtsService: VoiceService = {
      onDevice: true,
      prepare: vi.fn(),
      list: vi.fn(async () => []),
      add: vi.fn(async () => ({ id: 'katy', name: 'Katy' })),
      remove: vi.fn(async () => {}),
      stream: vi.fn(async () => {}),
      openClip: () => ({ ready: Promise.resolve(), pause: vi.fn(), stop: vi.fn(), watchLevel: () => () => {} }),
    }

    function ApprovalVoiceHarness({ approval, approvalSummary }: { approval: boolean; approvalSummary?: string }) {
      const input = useRef<HTMLTextAreaElement>(null)
      const [text, setText] = useState('')
      const draftState = { text, mentions: [], attachments: [], pending: false, uploading: false }
      const draft = {
        state: draftState,
        snapshot: () => draftState,
        edit: (patch: { text?: string }) => { if (patch.text !== undefined) setText(patch.text) },
      } as unknown as ReturnType<typeof useChatDraft>
      const voice: VoiceOptions = {
        messages: [],
        approval,
        approvalSummary,
        assistant: 'Vivian',
        reduced: true,
        begin: vi.fn(),
        send: vi.fn(async () => undefined),
        stop: vi.fn(async () => {}),
      }
      const chat = useVoiceChat(voice, draft, input, vi.fn())
      return (
        <div>
          <textarea ref={input} aria-label="草稿" value={chat.text} onChange={(e) => setText(e.target.value)} />
          {chat.call}
          {chat.controls}
        </div>
      )
    }

    try {
      const page = render(
        <SpeechService value={neuTtsService}>
          <ApprovalVoiceHarness approval={false} />
        </SpeechService>,
      )
      await user.click(screen.getByRole('button', { name: '开始实时对话' }))
      await waitFor(() => expect(sessions).toHaveLength(1))
      await screen.findByRole('dialog', { name: /Vivian · 实时对话/ })

      page.rerender(
        <SpeechService value={neuTtsService}>
          <ApprovalVoiceHarness
            approval
            approvalSummary="待确认审批单 apr_991122：归档会员 **林欣** (`mem_112233`) 手机 13800138000 邮箱 lin@vivian.club"
          />
        </SpeechService>,
      )

      await waitFor(() => expect(spoken).toHaveLength(1))
      expect(osSpeak).not.toHaveBeenCalled()
      expect(spoken[0]).toContain('138****8000')
      expect(spoken[0]).not.toContain('13800138000')
      expect(spoken[0]).not.toContain('lin@vivian.club')
      expect(spoken[0]).not.toContain('mem_112233')
      expect(spoken[0]).not.toContain('apr_991122')
    } finally {
      window.fiolySpeech = prevFiolySpeech
    }
  })
})

describe('U2 Customer-Friendly Console UI, Humanized Approval Sheet & Audit Log', () => {
  test('renders humanized template.install and member.batch_assign cards in BusinessApprovalSheet and hides raw JSON behind a collapsed disclosure', async () => {
    const user = userEvent.setup()
    const { state, view, addApproval } = createMockBackend()
    state.employees.push(
      {
        employeeId: 'emp_han',
        accountId: null,
        name: '韩若溪',
        role: 'consultant',
        teamId: null,
        phone: '13900002222',
        email: '',
        status: 'active',
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        employeeId: 'emp_lin',
        accountId: null,
        name: '林婉清',
        role: 'coach',
        teamId: null,
        phone: '13900003333',
        email: '',
        status: 'active',
        custom: {},
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    )

    const tplBefore = {
      currentDefinitionRevision: 0,
      existingServiceIds: [],
      existingTeamIds: [],
    }
    const tplAfter = {
      templateId: 'vivian_club',
      templateVersion: '1.0.0',
      servicesToCreate: [
        {
          serviceId: 'svc_beauty',
          name: '美容护肤',
          description: '定制面部护理与皮肤管理',
          unitMinutes: 60,
          defaultCapacity: 1,
          priceCents: 68000,
        },
      ],
      teamsToCreate: [
        {
          teamId: 'team_beauty',
          name: '美容护肤部',
          description: '负责美容护肤咨询与护理服务',
        },
      ],
      fakeMembersSeeded: 0,
    }
    const tplApproval = await addApproval({
      commandId: 'template.install',
      riskTier: 'R2',
      spokenSummary: '即将安装 Vivian Club 会员俱乐部模板，新增 1 项服务与 1 个团队，请确认。',
      canonicalPlan: { commandId: 'template.install', templateId: 'vivian_club' },
      preview: {
        affectedCount: 3,
        before: tplBefore,
        after: tplAfter,
        diff: { before: tplBefore, after: tplAfter },
        warnings: [],
      },
      onConfirm: () => ({ ok: true }),
    })

    const batchBefore = [
      { memberId: 'M-101', name: '林悦', ownerEmployeeId: 'emp_han', tier: 'gold', revision: 1 },
    ]
    const batchAfter = [
      { memberId: 'M-101', name: '林悦', ownerEmployeeId: 'emp_lin', tier: 'vip', revision: 2 },
    ]
    const batchApproval = await addApproval({
      commandId: 'member.batch_assign',
      riskTier: 'R2',
      spokenSummary: '即将批量更新 1 名会员的负责人与等级，请人工确认。',
      canonicalPlan: { commandId: 'member.batch_assign', memberIds: ['M-101'], ownerEmployeeId: 'emp_lin', tier: 'vip' },
      preview: {
        affectedCount: 1,
        before: batchBefore,
        after: batchAfter,
        diff: { before: batchBefore, after: batchAfter },
        warnings: [],
      },
      onConfirm: () => ({ updated: 1 }),
    })

    render(<BusinessConsole view={view} instanceId="inst-1" />)
    await screen.findByText('业务控制台概览')

    // Open template.install approval sheet
    await user.click(screen.getByRole('button', { name: `审核待确认单 ${tplApproval.approvalId}` }))
    await screen.findByText('确认执行重要变更')
    expect(screen.queryByText(/CSCAP/)).toBeNull()
    expect(screen.getByText('美容护肤 · 60 分钟 · ¥680.00 · 1 席位')).toBeTruthy()
    expect(screen.getByText('美容护肤部 — 负责美容护肤咨询与护理服务')).toBeTruthy()
    expect(screen.getByText('不会生成任何虚假会员数据')).toBeTruthy()

    // Raw JSON and internal identifiers must NOT be rendered while technical details are collapsed!
    expect(screen.queryByText(/currentDefinitionRevision/)).toBeNull()
    expect(screen.queryByText(tplApproval.approvalId)).toBeNull()

    // Expanding technical details reveals the raw diff JSON and IDs
    await user.click(screen.getByRole('button', { name: '查看技术详情（原始变更数据）' }))
    expect(await screen.findByText(/currentDefinitionRevision/)).toBeTruthy()
    expect(screen.getByText(new RegExp(tplApproval.approvalId))).toBeTruthy()

    // Still 100% hidden from createAgent even when technical details are expanded
    const hiddenCheck = agent.snapshot().filter((entry) => !entry.offPage)
    expect(
      hiddenCheck.some((entry) => /确认执行|查看技术详情|currentDefinitionRevision/.test(JSON.stringify(entry))),
    ).toBe(false)

    await user.click(screen.getByRole('button', { name: '关闭审批单' }))
    await waitFor(() => expect(screen.queryByText('确认执行重要变更')).toBeNull())

    // Open member.batch_assign approval sheet and verify resolved employee names & tier badge
    await user.click(screen.getByRole('button', { name: `审核待确认单 ${batchApproval.approvalId}` }))
    await screen.findByText('确认执行重要变更')
    expect(screen.getByText('林悦 · 原负责人：韩若溪 → 新负责人：林婉清')).toBeTruthy()
    expect(screen.getByText('金卡 → VIP')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '关闭审批单' }))
  })

  test('humanizes Audit Log with Chinese statuses, contextual search placeholder, clean cells, and collapsed technical trace dialog', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    state.audit.unshift({
      auditId: 'aud_eeb39a2f99887766',
      commandId: 'template.install',
      riskTier: 'R2',
      actorUserId: '1OSl0Ggmg3SOwKc3U1GR0DS3Ok1ZUFJe',
      principalKind: 'human_interactive',
      source: 'web_console',
      approvalId: 'apr_07283f9911',
      receiptId: null,
      targetKind: 'approval',
      targetId: 'apr_07283f9911',
      summary: '即将安装 Vivian Club 会员俱乐部模板，新增 5 项服务与 6 个团队',
      diff: { templateId: 'vivian_club' },
      status: 'needs_confirmation',
      createdAt: Date.now() - 60_000,
    })

    render(<BusinessConsole view={view} instanceId="inst-1" />)
    await screen.findByText('业务控制台概览')

    await user.click(screen.getByRole('tab', { name: '审计日志' }))

    // Contextual search placeholder on Audit Log
    const search = await screen.findByRole<HTMLInputElement>('searchbox', { name: '搜索记录' })
    expect(search.placeholder).toBe('搜索操作记录…')

    // Humanized command title, status, risk level, and actor without raw hashes/codes in visible text
    expect(
      await screen.findByText('安装业务模板 · 即将安装 Vivian Club 会员俱乐部模板，新增 5 项服务与 6 个团队'),
    ).toBeTruthy()
    expect(screen.getByText('管理员 · 人工操作')).toBeTruthy()
    expect(screen.getByText('待确认')).toBeTruthy()
    expect(screen.getByText('已执行')).toBeTruthy()
    expect(screen.getByText('需确认')).toBeTruthy()

    const tableText = screen.getByRole('grid', { name: '审计日志列表' }).textContent ?? ''
    expect(tableText).not.toContain('aud_eeb39a2f')
    expect(tableText).not.toContain('1OSl0Ggmg3SOwKc3U1GR0DS3Ok1ZUFJe')
    expect(tableText).not.toContain('approval:apr_07283f')
    expect(tableText).not.toContain('needs_confirmation')
    expect(tableText).not.toContain('template.install')

    // Clicking the audit row opens a detail dialog with collapsed-by-default technical trace
    await user.click(screen.getByText('安装业务模板 · 即将安装 Vivian Club 会员俱乐部模板，新增 5 项服务与 6 个团队'))
    await screen.findByRole('button', { name: '关闭操作详情' })
    expect(screen.queryByText(/aud_eeb39a2f99887766/)).toBeNull()

    await user.click(screen.getByRole('button', { name: '查看技术追踪信息' }))
    expect(await screen.findByText(/aud_eeb39a2f99887766/)).toBeTruthy()
    expect(screen.getByText(/approval:apr_07283f9911/)).toBeTruthy()

    // Members tab shows clean name without M-101 prefix in visible cell while keeping accessible row label for createAgent
    await user.click(screen.getByRole('button', { name: '关闭操作详情' }))
    await user.click(screen.getByRole('tab', { name: '会员' }))
    const memberRow = await screen.findByRole('row', { name: 'M-101 Lin' })
    expect(memberRow.textContent).not.toContain('M-101')
    expect(memberRow.textContent).toContain('Lin')
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索记录' }).placeholder).toBe(
      '搜索会员姓名、手机号或等级…',
    )
  })
})
