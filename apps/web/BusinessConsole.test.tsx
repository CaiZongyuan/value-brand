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
  BusinessAppointment,
  BusinessAuditLogEntry,
  BusinessDescribe,
  BusinessEmployee,
  BusinessMember,
  BusinessService,
  BusinessTask,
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
  }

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

  return { state, api, view, toast }
}

describe('BusinessConsole manual CRUD, CSV preview, CSCAP Approval Sheet & Agent Isolation', () => {
  test('installs template via CSCAP server diff, creates unbound member, opens detail drawer, and previews CSV', async () => {
    const user = userEvent.setup()
    const { state, view } = createMockBackend()
    render(<BusinessConsole view={view} instanceId="inst-1" />)

    // 1. Template install banner triggers CSCAP Approval Sheet with server-computed diff and exactly ONE .air-dew CTA
    const installBtn = await screen.findByRole('button', { name: '安装 Vivian 俱乐部模板' })
    await user.click(installBtn)

    await screen.findByText('人工安全确认（CSCAP）')
    expect(screen.getByText(/安装 vivian_club 模板/)).toBeTruthy()
    expect(screen.getByText(/0 → 5/)).toBeTruthy()
    expect(document.querySelectorAll('.air-dew')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: '确认执行' }))
    await waitFor(() => expect(state.confirmCalls).toHaveLength(1))
    expect(state.confirmCalls[0].body).toMatchObject({
      serverNonce: expect.stringMatching(/^nonce-secret-/),
      confirmationMode: 'portal',
    })
    await waitFor(() => expect(screen.queryByText('人工安全确认（CSCAP）')).toBeNull())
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
    await screen.findByText('人工安全确认（CSCAP）')
    expect(screen.getByText('导入 2 位 CSV 会员')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '拒绝并取消' }))
    await waitFor(() => expect(screen.queryByText('人工安全确认（CSCAP）')).toBeNull())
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

    // Open CSCAP Approval Sheet via template install and prove createAgent is 100% blind to it (data-agent-hidden).
    await user.click(screen.getByRole('button', { name: '关闭详情抽屉' }))
    await user.click(screen.getByRole('tab', { name: '概览' }))
    await user.click(await screen.findByRole('button', { name: '安装 Vivian 俱乐部模板' }))
    await screen.findByText('人工安全确认（CSCAP）')

    const duringApproval = agent.snapshot().filter((entry) => !entry.offPage)
    expect(duringApproval.some((entry) => /确认执行|拒绝并取消|人工安全确认|nonce-secret/.test(JSON.stringify(entry)))).toBe(false)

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
    vi.stubGlobal('webkitSpeechRecognition', MockRecognition)
    vi.stubGlobal(
      'speechSynthesis',
      Object.assign(new EventTarget(), {
        getVoices: () => [{ name: 'Local', lang: 'zh-CN', localService: true }],
        speak: vi.fn(),
        cancel: vi.fn(),
      }),
    )
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    return {
      sessions,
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

    const page = render(<Harness approval={false} modeChanged={modeChanged} />)
    await user.click(screen.getByRole('button', { name: '开始实时对话' }))
    await waitFor(() => expect(speech.sessions).toHaveLength(1))
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')

    // Opening an approval must pause mic capture and keep live mode intact (NOT call close()!).
    page.rerender(<Harness approval={true} modeChanged={modeChanged} />)
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')
    expect(speech.sessions[0].abort).toHaveBeenCalledOnce()
    expect(screen.getByText(/实时通话已暂停 · 请手动确认后自动恢复/)).toBeTruthy()
    expect(modeChanged).not.toHaveBeenLastCalledWith(undefined)

    // Clearing approval resumes a fresh live recognition session seamlessly.
    page.rerender(<Harness approval={false} modeChanged={modeChanged} />)
    await waitFor(() => expect(speech.sessions).toHaveLength(2))
    expect(screen.getByTestId('voice-mode').textContent).toBe('live')
    expect(screen.queryByText(/实时通话已暂停/)).toBeNull()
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

    const page = render(<Harness approval={false} messages={[sentMsg, streamingReply]} send={send} stop={stop} />)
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
    page.rerender(<Harness approval={false} messages={[sentMsg, streamingReply]} send={send} stop={stop} />)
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
