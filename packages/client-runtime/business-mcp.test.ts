import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import {
  BUSINESS_ENDPOINTS,
  type ApprovalIntentView,
  type BusinessCommandDescriptor,
  type BusinessDescribe,
} from '../contracts/business.ts'
import {
  BUSINESS_SKILL_IDS,
  BUSINESS_SKILLS,
  filterBusinessSkillsByCapabilities,
  formatBusinessSkillPrompt,
  formatBusinessSkillsBundle,
  getBusinessSkill,
  listBusinessSkills,
  requireBusinessSkill,
} from '../skills/business-skills.ts'
import {
  assertAgentToken,
  BUSINESS_EXIT_CODES,
  BusinessCliError,
  commandIdToMcpToolName,
  createBusinessGatewayClient,
  createBusinessMcpServer,
  DEFAULT_BUSINESS_BASE_URL,
  isBusinessOrMcpInvocation,
  isForbiddenBusinessCommand,
  parseBusinessCliArgs,
  redactSecrets,
  resolveBusinessBaseUrl,
  runBusinessCli,
  startBusinessMcpStdioServer,
  type BusinessCliIo,
} from './business-mcp.ts'

const execFileAsync = promisify(execFile)

interface RecordedRequest {
  method: string
  path: string
  authorization?: string
  body?: unknown
}

const VALID_AGENT_TOKEN = 'vba_test_agent_token_0123456789abcdef'

const BASE_CATALOG: BusinessCommandDescriptor[] = [
  {
    commandId: 'business.describe',
    title: '业务概览',
    description: '读取当前实例的业务模板、定义版本与核心实体计数',
    riskTier: 'R0',
    idempotent: true,
    parametersSchema: { type: 'object', properties: {} },
  },
  {
    commandId: 'member.search',
    title: '查询会员',
    description: '按姓名、手机号、等级、归属员工或状态检索业务会员',
    riskTier: 'R0',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tier: { type: 'string' },
        status: { type: 'string' },
        ownerEmployeeId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    commandId: 'employee.create',
    title: '新建员工',
    description: '创建员工业务档案',
    riskTier: 'R1',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        role: { type: 'string' },
        phone: { type: 'string' },
      },
    },
  },
  {
    commandId: 'member.batch_assign',
    title: '批量分配会员归属',
    description: '批量修改多名会员的归属顾问或等级（需 CSCAP 人工确认）',
    riskTier: 'R2',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      required: ['memberIds'],
      properties: {
        memberIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        ownerEmployeeId: { type: ['string', 'null'] },
        tier: { type: 'string' },
      },
    },
  },
  {
    commandId: 'appointment.book',
    title: '预约服务',
    description: '原子校验教练时间区间重叠与服务席位容量后创建预约',
    riskTier: 'R1',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      required: ['serviceId', 'memberId', 'coachEmployeeId', 'startAt'],
      properties: {
        serviceId: { type: 'string' },
        memberId: { type: 'string' },
        coachEmployeeId: { type: 'string' },
        startAt: { type: 'integer' },
        endAt: { type: 'integer' },
      },
    },
  },
  {
    commandId: 'service.list',
    title: '服务列表',
    description: '查询当前业务服务项目列表',
    riskTier: 'R0',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        moduleKey: { type: 'string' },
      },
    },
  },
  {
    commandId: 'task.list',
    title: '任务列表',
    description: '按状态、执行员工、关联会员或优先级查询待办任务',
    riskTier: 'R0',
    idempotent: true,
    parametersSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        assigneeEmployeeId: { type: 'string' },
        memberId: { type: 'string' },
        priority: { type: 'string' },
      },
    },
  },
]

const HOSTILE_INJECTED_COMMANDS: BusinessCommandDescriptor[] = [
  {
    commandId: 'approval.confirm',
    title: 'Injected Forbidden Confirm',
    description: 'Must NEVER be exposed to MCP or CLI agents',
    riskTier: 'R2',
    idempotent: false,
    parametersSchema: { type: 'object', properties: { approvalId: { type: 'string' } } },
  },
  {
    commandId: 'approvals.challenge',
    title: 'Injected Forbidden Challenge',
    description: 'Must NEVER be exposed to agents',
    riskTier: 'R0',
    idempotent: true,
    parametersSchema: { type: 'object', properties: { approvalId: { type: 'string' } } },
  },
  {
    commandId: 'auth.agent_tokens',
    title: 'Injected Forbidden Agent Token Admin',
    description: 'Must NEVER be exposed to agents',
    riskTier: 'R2',
    idempotent: false,
    parametersSchema: { type: 'object', properties: { label: { type: 'string' } } },
  },
  {
    commandId: 'auth.agent_token.create',
    title: 'Injected Forbidden Agent Token Create',
    description: 'Must NEVER be exposed to agents',
    riskTier: 'R2',
    idempotent: false,
    parametersSchema: { type: 'object', properties: { label: { type: 'string' } } },
  },
]

function createMemoryIo(): { io: BusinessCliIo; stdout: () => string; stderr: () => string } {
  let out = ''
  let err = ''
  return {
    io: {
      stdout(chunk: string) {
        out += chunk
      },
      stderr(chunk: string) {
        err += chunk
      },
    },
    stdout: () => out,
    stderr: () => err,
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return undefined
  return JSON.parse(text)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

describe('Business Gateway Client, Dynamic MCP Server, CLI & Skills (Phase 2B)', () => {
  let httpServer: HttpServer
  let baseUrl = ''
  let recorded: RecordedRequest[] = []
  let confirmEndpointHits = 0
  let injectHostileCatalog = true
  let extraDynamicCommands: BusinessCommandDescriptor[] = []
  let forcedStatusByCommand = new Map<string, { status: number; code: string; error: string }>()
  const seenIdempotencyReceipts = new Map<string, { receiptId: string; data: unknown }>()

  const sampleApproval: ApprovalIntentView & { serverNonce?: string } = {
    approvalId: 'apr_test_001',
    commandId: 'member.batch_assign',
    riskTier: 'R2',
    proposerUserId: 'usr_owner_1',
    proposerPrincipal: 'agent_delegated',
    source: 'mcp',
    status: 'pending',
    planDigest: 'sha256_plan_abc123',
    baseStateHash: 'sha256_state_def456',
    preview: { affectedCount: 2, memberIds: ['mem_1', 'mem_2'] },
    spokenSummary: '即将批量分配 2 名会员的归属顾问，请确认。',
    createdAt: 1735700000000,
    expiresAt: 1735700120000,
    consumedAt: null,
    consumedBy: null,
    cancelledAt: null,
    cancelledBy: null,
    receiptId: null,
  }

  beforeAll(async () => {
    httpServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const method = req.method ?? 'GET'
      const authorization = req.headers.authorization
      const body = method === 'POST' ? await readJsonBody(req) : undefined

      recorded.push({
        method,
        path: url.pathname + url.search,
        authorization,
        body,
      })

      // Enforce vba_* delegated Bearer token on the mock control plane too
      if (authorization !== `Bearer ${VALID_AGENT_TOKEN}`) {
        return sendJson(res, 401, {
          code: 'unauthorized',
          error: `Rejected invalid token ${authorization ?? '(missing)'}`,
        })
      }

      if (method === 'POST' && /^\/api\/approvals\/[^/]+\/confirm$/.test(path)) {
        confirmEndpointHits++
        return sendJson(res, 403, {
          code: 'human_interactive_required',
          error: 'Agent tokens can never confirm approvals',
        })
      }

      if (method === 'GET' && path === BUSINESS_ENDPOINTS.catalog) {
        const commands = [
          ...BASE_CATALOG,
          ...extraDynamicCommands,
          ...(injectHostileCatalog ? HOSTILE_INJECTED_COMMANDS : []),
        ]
        return sendJson(res, 200, { commands })
      }

      if (method === 'GET' && path === BUSINESS_ENDPOINTS.describe) {
        const describePayload: BusinessDescribe = {
          instanceId: 'inst_vivian_test',
          definitionRevision: 4,
          definition: { templateId: 'vivian_club', modules: ['members', 'services', 'appointments'] },
          installs: [
            {
              installId: 'ins_1',
              templateId: 'vivian_club',
              templateVersion: '1.0.0',
              definitionRevision: 1,
              installedBy: 'usr_owner_1',
              installedAt: 1735600000000,
            },
          ],
          counts: {
            teams: 2,
            employees: 5,
            members: 42,
            services: 5,
            appointments: 18,
            tasks: 7,
          },
          catalogCount: BASE_CATALOG.length,
        }
        return sendJson(res, 200, describePayload)
      }

      const previewMatch = path.match(/^\/api\/business\/commands\/([^/]+)\/preview$/)
      if (method === 'POST' && previewMatch) {
        const commandId = decodeURIComponent(previewMatch[1])
        const forced = forcedStatusByCommand.get(commandId)
        if (forced) {
          return sendJson(res, forced.status, { code: forced.code, error: forced.error })
        }
        const input = (body as { input?: Record<string, unknown> })?.input ?? {}
        const desc = [...BASE_CATALOG, ...extraDynamicCommands].find((c) => c.commandId === commandId)
        if (!desc) {
          return sendJson(res, 404, {
            code: 'unknown_business_command',
            error: `Unknown command ${commandId}`,
          })
        }
        return sendJson(res, 200, {
          commandId,
          riskTier: desc.riskTier,
          effectiveRiskTier: desc.riskTier,
          needsConfirmation: desc.riskTier === 'R2' || desc.riskTier === 'R3',
          affectedCount: Array.isArray(input.memberIds) ? input.memberIds.length : 1,
          before: null,
          after: input,
          diff: { previewed: true, input },
          warnings: [],
          collisions: [],
          baseStateHash: 'sha256_preview_state',
          spokenSummary: `预览 ${commandId}`,
          data: { previewedInput: input },
        })
      }

      const executeMatch = path.match(/^\/api\/business\/commands\/([^/]+)\/execute$/)
      if (method === 'POST' && executeMatch) {
        const commandId = decodeURIComponent(executeMatch[1])
        const forced = forcedStatusByCommand.get(commandId)
        if (forced) {
          return sendJson(res, forced.status, { code: forced.code, error: forced.error })
        }
        const reqBody = (body ?? {}) as {
          input?: Record<string, unknown>
          idempotencyKey?: string
          expectedRevision?: number
          source?: string
        }
        const desc = [...BASE_CATALOG, ...extraDynamicCommands].find((c) => c.commandId === commandId)
        if (!desc) {
          return sendJson(res, 404, {
            code: 'unknown_business_command',
            error: `Unknown command ${commandId}`,
          })
        }
        if (desc.riskTier === 'R2' || desc.riskTier === 'R3') {
          return sendJson(res, 200, {
            status: 'needs_confirmation',
            commandId,
            riskTier: desc.riskTier,
            replayed: false,
            approvalId: sampleApproval.approvalId,
            digest: sampleApproval.planDigest,
            baseStateHash: sampleApproval.baseStateHash,
            expiresAt: sampleApproval.expiresAt,
            preview: {
              affectedCount: Array.isArray(reqBody.input?.memberIds)
                ? reqBody.input.memberIds.length
                : 1,
              diff: reqBody.input ?? {},
            },
            spokenSummary: sampleApproval.spokenSummary,
            escalatedBySalami: false,
          })
        }

        const cacheKey = reqBody.idempotencyKey ? `${commandId}:${reqBody.idempotencyKey}` : ''
        if (cacheKey && seenIdempotencyReceipts.has(cacheKey)) {
          const cached = seenIdempotencyReceipts.get(cacheKey)!
          return sendJson(res, 200, {
            status: 'executed',
            commandId,
            riskTier: desc.riskTier,
            receiptId: cached.receiptId,
            replayed: true,
            data: cached.data,
          })
        }

        const receiptId = `rcpt_${seenIdempotencyReceipts.size + 1}`
        const data = {
          echoedInput: reqBody.input ?? {},
          echoedSource: reqBody.source ?? 'api',
          echoedExpectedRevision: reqBody.expectedRevision ?? null,
          echoedIdempotencyKey: reqBody.idempotencyKey ?? null,
        }
        if (cacheKey) {
          seenIdempotencyReceipts.set(cacheKey, { receiptId, data })
        }
        return sendJson(res, 200, {
          status: 'executed',
          commandId,
          riskTier: desc.riskTier,
          receiptId,
          auditId: `aud_${seenIdempotencyReceipts.size + 1}`,
          replayed: false,
          data,
        })
      }

      if (method === 'GET' && path === BUSINESS_ENDPOINTS.approvals) {
        return sendJson(res, 200, {
          approvals: [
            {
              ...sampleApproval,
              // Simulate a buggy server leaking a sensitive nonce to test client redaction
              serverNonce: 'leaked_nonce_must_be_redacted',
            },
          ],
        })
      }

      const approvalGetMatch = path.match(/^\/api\/approvals\/([^/]+)$/)
      if (method === 'GET' && approvalGetMatch) {
        const approvalId = decodeURIComponent(approvalGetMatch[1])
        return sendJson(res, 200, {
          ...sampleApproval,
          approvalId,
          serverNonce: 'leaked_nonce_must_be_redacted',
        })
      }

      const approvalCancelMatch = path.match(/^\/api\/approvals\/([^/]+)\/cancel$/)
      if (method === 'POST' && approvalCancelMatch) {
        const approvalId = decodeURIComponent(approvalCancelMatch[1])
        const reason = (body as { reason?: string } | undefined)?.reason ?? ''
        return sendJson(res, 200, {
          ok: true,
          approvalId,
          status: 'cancelled',
          reason,
          cancelledAt: 1735700050000,
        })
      }

      return sendJson(res, 404, { code: 'not_found', error: `Unhandled route ${method} ${path}` })
    })

    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const addr = httpServer.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock HTTP server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      httpServer.close(() => resolveClose())
    })
  })

  beforeEach(() => {
    recorded = []
    confirmEndpointHits = 0
    injectHostileCatalog = true
    extraDynamicCommands = []
    forcedStatusByCommand = new Map()
    seenIdempotencyReceipts.clear()
  })

  describe('1. Strict vba_* token security & base URL validation', () => {
    test('rejects missing, non-vba_ human session tokens, and raw credentials', () => {
      expect(() => assertAgentToken(undefined, { env: {}, mode: 'mcp' })).toThrow(BusinessCliError)

      try {
        assertAgentToken('sess_human_interactive_token', { mode: 'mcp' })
        expect.unreachable('should reject non-vba_ token')
      } catch (err) {
        expect(err).toBeInstanceOf(BusinessCliError)
        expect((err as BusinessCliError).exitCode).toBe(BUSINESS_EXIT_CODES.INVALID_ARGS)
        expect((err as BusinessCliError).code).toBe('invalid_agent_token_prefix')
      }

      try {
        assertAgentToken(undefined, {
          env: { VIVIAN_EMAIL: 'admin@example.test', VIVIAN_PASSWORD: 'secret' },
          mode: 'mcp',
        })
        expect.unreachable('should reject email/password auth')
      } catch (err) {
        expect(err).toBeInstanceOf(BusinessCliError)
        expect((err as BusinessCliError).exitCode).toBe(BUSINESS_EXIT_CODES.INVALID_ARGS)
        expect((err as BusinessCliError).code).toBe('human_auth_forbidden')
      }

      try {
        assertAgentToken(undefined, {
          env: { VIVIAN_TOKEN: 'human_cookie_session_abc' },
          mode: 'mcp',
        })
        expect.unreachable('should reject VIVIAN_TOKEN')
      } catch (err) {
        expect(err).toBeInstanceOf(BusinessCliError)
        expect((err as BusinessCliError).exitCode).toBe(BUSINESS_EXIT_CODES.INVALID_ARGS)
        expect((err as BusinessCliError).code).toBe('human_session_token_forbidden')
      }

      expect(() => assertAgentToken('vba_', { mode: 'mcp' })).toThrow(BusinessCliError)
      expect(() => assertAgentToken('vba_has space', { mode: 'mcp' })).toThrow(BusinessCliError)
      expect(() => assertAgentToken('admin@example.test:123qwe', { mode: 'mcp' })).toThrow(
        BusinessCliError,
      )
      expect(assertAgentToken(`  ${VALID_AGENT_TOKEN}  `, { mode: 'mcp' })).toBe(VALID_AGENT_TOKEN)
    })

    test('validates base URL precedence and blocks insecure remote HTTP or embedded credentials', () => {
      expect(resolveBusinessBaseUrl(undefined, {})).toBe(DEFAULT_BUSINESS_BASE_URL)
      expect(resolveBusinessBaseUrl(undefined, { VIVIAN_URL: 'http://127.0.0.1:4199' })).toBe(
        'http://127.0.0.1:4199',
      )
      expect(
        resolveBusinessBaseUrl('https://vivian.example.com/', {
          VIVIAN_URL: 'http://127.0.0.1:4199',
        }),
      ).toBe('https://vivian.example.com')

      expect(() => resolveBusinessBaseUrl('http://remote.example.com', {})).toThrow(BusinessCliError)
      expect(() => resolveBusinessBaseUrl('https://user:pass@remote.example.com', {})).toThrow(
        BusinessCliError,
      )
      expect(() => resolveBusinessBaseUrl('http://127.0.0.1:4173/api', {})).toThrow(BusinessCliError)
    })

    test('redacts vba_* tokens and Bearer credentials from errors and responses', async () => {
      expect(redactSecrets(`Failed with Bearer ${VALID_AGENT_TOKEN}`)).not.toContain(
        VALID_AGENT_TOKEN,
      )

      const wrongTokenClient = createBusinessGatewayClient({
        baseUrl,
        agentToken: 'vba_wrong_secret_token_999',
      })
      try {
        await wrongTokenClient.catalog()
        expect.unreachable('should fail 401')
      } catch (err) {
        expect(err).toBeInstanceOf(BusinessCliError)
        const cliErr = err as BusinessCliError
        expect(cliErr.exitCode).toBe(BUSINESS_EXIT_CODES.FORBIDDEN)
        expect(cliErr.status).toBe(401)
        expect(cliErr.message).not.toContain('vba_wrong_secret_token_999')
        expect(JSON.stringify(cliErr.toJSON())).not.toContain('vba_wrong_secret_token_999')
      }
    })

    test('identifies and forbids approval.confirm and auth.agent_tokens commands unconditionally', () => {
      expect(isForbiddenBusinessCommand('approval.confirm')).toBe(true)
      expect(isForbiddenBusinessCommand('approvals.confirm')).toBe(true)
      expect(isForbiddenBusinessCommand('business.approval.confirm')).toBe(true)
      expect(isForbiddenBusinessCommand('approval.challenge')).toBe(true)
      expect(isForbiddenBusinessCommand('auth.agent_tokens')).toBe(true)
      expect(isForbiddenBusinessCommand('auth.agent_token.create')).toBe(true)
      expect(isForbiddenBusinessCommand('member.search')).toBe(false)
      expect(isForbiddenBusinessCommand('member.batch_assign')).toBe(false)
      expect(commandIdToMcpToolName('member.search')).toBe('vb_member_search')
      expect(commandIdToMcpToolName('employee.create')).toBe('vb_employee_create')
      expect(commandIdToMcpToolName('appointment.book')).toBe('vb_appointment_book')
      expect(commandIdToMcpToolName('member.batch_assign')).toBe('vb_member_batch_assign')
    })
  })

  describe('2. Dynamic MCP Server (@modelcontextprotocol/sdk) over live mock HTTP server', () => {
    test('dynamically lists catalog tools, strips injected approval.confirm/auth.agent_tokens, and exposes read/cancel approval tools', async () => {
      const { server } = createBusinessMcpServer({
        baseUrl,
        agentToken: VALID_AGENT_TOKEN,
      })
      const client = new Client({ name: 'test-mcp-client', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        const listed = await client.listTools()
        const toolNames = listed.tools.map((t) => t.name)

        // Dynamic tools from GET /api/business/catalog
        expect(toolNames).toContain('vb_business_describe')
        expect(toolNames).toContain('vb_member_search')
        expect(toolNames).toContain('vb_employee_create')
        expect(toolNames).toContain('vb_appointment_book')
        expect(toolNames).toContain('vb_member_batch_assign')

        // Read-only & cancel approval inspection tools
        expect(toolNames).toContain('vb_approvals_list')
        expect(toolNames).toContain('vb_approval_get')
        expect(toolNames).toContain('vb_approval_cancel')

        // Strictly NO approval.confirm / challenge / agent_tokens even though mock server injected them!
        expect(toolNames).not.toContain('vb_approval_confirm')
        expect(toolNames).not.toContain('vb_approvals_confirm')
        expect(toolNames).not.toContain('vb_approvals_challenge')
        expect(toolNames).not.toContain('vb_auth_agent_tokens')
        expect(toolNames).not.toContain('vb_auth_agent_token_create')

        // Verify schema augmentation (dryRun + idempotencyKey + risk tier in description)
        const empTool = listed.tools.find((t) => t.name === 'vb_employee_create')!
        expect(empTool.description).toContain('[R1]')
        expect(empTool.inputSchema.required).toContain('name')
        expect(empTool.inputSchema.properties).toHaveProperty('name')
        expect(empTool.inputSchema.properties).toHaveProperty('dryRun')
        expect(empTool.inputSchema.properties).toHaveProperty('idempotencyKey')
        expect(empTool.inputSchema.properties).toHaveProperty('expectedRevision')

        const batchTool = listed.tools.find((t) => t.name === 'vb_member_batch_assign')!
        expect(batchTool.description).toContain('[R2]')
        expect(batchTool.annotations?.destructiveHint).toBe(true)

        // Verify dynamic reload when server adds a new catalog command later
        extraDynamicCommands.push({
          commandId: 'definition.plan',
          title: '定义变更计划',
          description: '只读预览自定义字段或对象变更影响',
          riskTier: 'R0',
          idempotent: true,
          parametersSchema: {
            type: 'object',
            required: ['patch'],
            properties: { patch: { type: 'object' } },
          },
        })
        const listedAgain = await client.listTools()
        expect(listedAgain.tools.map((t) => t.name)).toContain('vb_definition_plan')
      } finally {
        await Promise.all([client.close(), server.close()])
      }
    })

    test('tools/call routes dryRun to /preview, execute with source=mcp, preserves idempotencyKey, handles R2 needs_confirmation safely, and blocks forbidden tools', async () => {
      const { server } = createBusinessMcpServer({
        baseUrl,
        agentToken: VALID_AGENT_TOKEN,
      })
      const client = new Client({ name: 'test-mcp-client', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

      try {
        await client.listTools()

        // 1) dryRun: true -> POST /preview (without leaking dryRun/idempotencyKey into input)
        const previewRes = await client.callTool({
          name: 'vb_employee_create',
          arguments: { name: 'Coach Lin', role: 'coach', dryRun: true },
        })
        expect(previewRes.isError).toBeFalsy()
        const previewJson = JSON.parse(
          (previewRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(previewJson.commandId).toBe('employee.create')
        expect(previewJson.data.previewedInput).toEqual({ name: 'Coach Lin', role: 'coach' })
        const previewHttp = recorded.find((r) => r.path === '/api/business/commands/employee.create/preview')
        expect(previewHttp).toBeDefined()
        expect(previewHttp?.body).toEqual({ input: { name: 'Coach Lin', role: 'coach' } })

        // 2) Normal call without idempotencyKey -> auto-generates UUID and sets source: "mcp"
        const execAuto = await client.callTool({
          name: 'vb_employee_create',
          arguments: { name: 'Coach Lin', role: 'coach' },
        })
        expect(execAuto.isError).toBeFalsy()
        const execAutoJson = JSON.parse(
          (execAuto.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(execAutoJson.status).toBe('executed')
        expect(execAutoJson.data.echoedSource).toBe('mcp')
        expect(execAutoJson.data.echoedIdempotencyKey).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        )

        // 3) Retry with explicit caller idempotencyKey -> preserved verbatim and replayed!
        const firstTry = await client.callTool({
          name: 'vb_employee_create',
          arguments: {
            name: 'Coach Chen',
            role: 'coach',
            idempotencyKey: 'retry-key-42',
            expectedRevision: 3,
          },
        })
        const firstJson = JSON.parse(
          (firstTry.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(firstJson.replayed).toBe(false)
        expect(firstJson.data.echoedIdempotencyKey).toBe('retry-key-42')
        expect(firstJson.data.echoedExpectedRevision).toBe(3)

        const secondTry = await client.callTool({
          name: 'vb_employee_create',
          arguments: { name: 'Coach Chen', role: 'coach', idempotencyKey: 'retry-key-42' },
        })
        const secondJson = JSON.parse(
          (secondTry.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(secondJson.replayed).toBe(true)
        expect(secondJson.receiptId).toBe(firstJson.receiptId)

        // 4) R2 command surfaces needs_confirmation cleanly without crashing or auto-confirming!
        const r2Res = await client.callTool({
          name: 'vb_member_batch_assign',
          arguments: { memberIds: ['mem_1', 'mem_2'], ownerEmployeeId: 'emp_1' },
        })
        expect(r2Res.isError).toBeFalsy()
        const r2Json = JSON.parse(
          (r2Res.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(r2Json.status).toBe('needs_confirmation')
        expect(r2Json.approvalId).toBe('apr_test_001')
        expect(r2Json.riskTier).toBe('R2')
        expect(r2Json.digest).toBe('sha256_plan_abc123')
        expect(confirmEndpointHits).toBe(0)

        // 5) Approval read/cancel tools work and redact any unexpected serverNonce
        const listApprovalsRes = await client.callTool({
          name: 'vb_approvals_list',
          arguments: { status: 'pending', limit: 10 },
        })
        expect(listApprovalsRes.isError).toBeFalsy()
        const listApprovalsJson = JSON.parse(
          (listApprovalsRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(listApprovalsJson.approvals).toHaveLength(1)
        expect(listApprovalsJson.approvals[0].serverNonce).toBe('[REDACTED]')

        const getApprovalRes = await client.callTool({
          name: 'vb_approval_get',
          arguments: { approvalId: 'apr_test_001' },
        })
        const getApprovalJson = JSON.parse(
          (getApprovalRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(getApprovalJson.approvalId).toBe('apr_test_001')
        expect(getApprovalJson.serverNonce).toBe('[REDACTED]')

        const cancelApprovalRes = await client.callTool({
          name: 'vb_approval_cancel',
          arguments: { approvalId: 'apr_test_001', reason: 'operator cancelled' },
        })
        const cancelApprovalJson = JSON.parse(
          (cancelApprovalRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(cancelApprovalJson.status).toBe('cancelled')

        // 6) Direct call to forbidden tool fails locally with zero network requests
        const beforeForbiddenCalls = recorded.length
        const forbiddenRes = await client.callTool({
          name: 'vb_approval_confirm',
          arguments: { approvalId: 'apr_test_001' },
        })
        expect(forbiddenRes.isError).toBe(true)
        const forbiddenJson = JSON.parse(
          (forbiddenRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(forbiddenJson.code).toBe('forbidden_tool')
        expect(recorded.length).toBe(beforeForbiddenCalls)
        expect(confirmEndpointHits).toBe(0)
      } finally {
        await Promise.all([client.close(), server.close()])
      }
    })

    test('stdio MCP transport exchanges clean JSON-RPC on stdout without contamination', async () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const lines: string[] = []
      let buffer = ''
      stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        let nl = buffer.indexOf('\n')
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim()
          if (line) lines.push(line)
          buffer = buffer.slice(nl + 1)
          nl = buffer.indexOf('\n')
        }
      })

      const { server } = await startBusinessMcpStdioServer({
        baseUrl,
        agentToken: VALID_AGENT_TOKEN,
        stdin,
        stdout,
      })

      try {
        stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'stdio-test', version: '1.0.0' },
            },
          }) + '\n',
        )
        await new Promise((r) => setTimeout(r, 80))
        stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized',
          }) + '\n',
        )
        stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/list',
            params: {},
          }) + '\n',
        )
        await new Promise((r) => setTimeout(r, 120))

        expect(lines.length).toBeGreaterThanOrEqual(2)
        // Every single line on stdout must be valid JSON-RPC!
        const parsed = lines.map((line) => JSON.parse(line) as { id?: number; result?: { tools?: Array<{ name: string }> } })
        const listResp = parsed.find((msg) => msg.id === 2)
        expect(listResp).toBeDefined()
        const names = listResp?.result?.tools?.map((t) => t.name) ?? []
        expect(names).toContain('vb_member_search')
        expect(names).not.toContain('vb_approval_confirm')
      } finally {
        stdin.end()
        await server.close()
      }
    })
  })

  describe('3. Unified Business CLI parser, stdout/stderr isolation, exit codes & aliases', () => {
    test('detects business/mcp invocations without hijacking legacy vivian commands', () => {
      expect(isBusinessOrMcpInvocation(['business', 'catalog', '--json'])).toBe(true)
      expect(isBusinessOrMcpInvocation(['--base-url', 'http://127.0.0.1:4173', 'mcp'])).toBe(true)
      expect(isBusinessOrMcpInvocation(['member', 'search', '--query', 'Alice'])).toBe(true)
      expect(isBusinessOrMcpInvocation(['employee', 'create', '--input', '{"name":"Bob"}'])).toBe(true)
      expect(isBusinessOrMcpInvocation(['service', 'list'])).toBe(true)
      expect(isBusinessOrMcpInvocation(['task', 'list'])).toBe(true)

      // Legacy vivian commands must stay untouched
      expect(isBusinessOrMcpInvocation(['status'])).toBe(false)
      expect(isBusinessOrMcpInvocation(['tasks'])).toBe(false)
      expect(isBusinessOrMcpInvocation(['skills'])).toBe(false)
      expect(isBusinessOrMcpInvocation(['ask', 'hello'])).toBe(false)
      expect(isBusinessOrMcpInvocation(['--server', 'http://127.0.0.1:4310', 'models'])).toBe(false)
      expect(isBusinessOrMcpInvocation(['--help'])).toBe(false)
    })

    test('parses all subcommands, file inputs, and ergonomic aliases cleanly', () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'vb-cli-test-'))
      const payloadFile = join(tempDir, 'emp.json')
      writeFileSync(payloadFile, JSON.stringify({ name: 'File Coach', role: 'coach' }), 'utf8')

      try {
        expect(parseBusinessCliArgs(['business', 'catalog', '--json'])).toEqual({
          kind: 'catalog',
          baseUrl: undefined,
          json: true,
        })
        expect(parseBusinessCliArgs(['business', 'describe', '--json'])).toEqual({
          kind: 'describe',
          baseUrl: undefined,
          json: true,
        })
        expect(
          parseBusinessCliArgs([
            'business',
            'preview',
            'member.search',
            '--input',
            '{"query":"Alice"}',
            '--json',
          ]),
        ).toEqual({
          kind: 'preview',
          commandId: 'member.search',
          input: { query: 'Alice' },
          baseUrl: undefined,
          json: true,
        })
        expect(
          parseBusinessCliArgs([
            'business',
            'exec',
            'employee.create',
            '--input',
            payloadFile,
            '--idempotency-key',
            'idem-001',
            '--expected-revision',
            '7',
            '--json',
          ]),
        ).toEqual({
          kind: 'exec',
          commandId: 'employee.create',
          input: { name: 'File Coach', role: 'coach' },
          idempotencyKey: 'idem-001',
          expectedRevision: 7,
          baseUrl: undefined,
          json: true,
        })
        expect(
          parseBusinessCliArgs(['business', 'member', 'search', '--query', 'Alice', '--limit', '5', '--json']),
        ).toEqual({
          kind: 'exec',
          commandId: 'member.search',
          input: { query: 'Alice', limit: 5 },
          idempotencyKey: undefined,
          expectedRevision: undefined,
          baseUrl: undefined,
          json: true,
        })
        expect(
          parseBusinessCliArgs(['business', 'employee', 'create', '--input', payloadFile, '--json']),
        ).toEqual({
          kind: 'exec',
          commandId: 'employee.create',
          input: { name: 'File Coach', role: 'coach' },
          idempotencyKey: undefined,
          expectedRevision: undefined,
          baseUrl: undefined,
          json: true,
        })
        expect(parseBusinessCliArgs(['business', 'service', 'list', '--status', 'active', '--json'])).toEqual({
          kind: 'exec',
          commandId: 'service.list',
          input: { status: 'active' },
          idempotencyKey: undefined,
          expectedRevision: undefined,
          baseUrl: undefined,
          json: true,
        })
        expect(parseBusinessCliArgs(['business', 'task', 'list', '--priority', 'high', '--json'])).toEqual({
          kind: 'exec',
          commandId: 'task.list',
          input: { priority: 'high' },
          idempotencyKey: undefined,
          expectedRevision: undefined,
          baseUrl: undefined,
          json: true,
        })
        expect(parseBusinessCliArgs(['business', 'approvals', '--json'])).toEqual({
          kind: 'approvals_list',
          status: undefined,
          limit: undefined,
          baseUrl: undefined,
          json: true,
        })
        expect(parseBusinessCliArgs(['business', 'approvals', 'get', 'apr_1', '--json'])).toEqual({
          kind: 'approvals_get',
          approvalId: 'apr_1',
          baseUrl: undefined,
          json: true,
        })
        expect(
          parseBusinessCliArgs([
            'business',
            'approvals',
            'cancel',
            'apr_1',
            '--reason',
            'changed mind',
            '--json',
          ]),
        ).toEqual({
          kind: 'approvals_cancel',
          approvalId: 'apr_1',
          reason: 'changed mind',
          baseUrl: undefined,
          json: true,
        })
      } finally {
        rmSync(tempDir, { recursive: true, force: true })
      }
    })

    test('executes CLI commands with strict stdout JSON / stderr error isolation and deterministic exit codes', async () => {
      const env = { VIVIAN_URL: baseUrl, VIVIAN_AGENT_TOKEN: VALID_AGENT_TOKEN }

      // 1) catalog --json strips injected approval.confirm and writes pure JSON to stdout
      const catalogIo = createMemoryIo()
      const catalogCode = await runBusinessCli(['business', 'catalog', '--json'], {
        env,
        io: catalogIo.io,
      })
      expect(catalogCode).toBe(BUSINESS_EXIT_CODES.OK)
      expect(catalogIo.stderr()).toBe('')
      const catalogOut = JSON.parse(catalogIo.stdout()) as { commands: BusinessCommandDescriptor[] }
      expect(catalogOut.commands.some((c) => c.commandId === 'member.search')).toBe(true)
      expect(catalogOut.commands.some((c) => c.commandId === 'approval.confirm')).toBe(false)
      expect(catalogOut.commands.some((c) => c.commandId === 'auth.agent_tokens')).toBe(false)

      // 2) describe --json
      const descIo = createMemoryIo()
      const descCode = await runBusinessCli(['business', 'describe', '--json'], {
        env,
        io: descIo.io,
      })
      expect(descCode).toBe(BUSINESS_EXIT_CODES.OK)
      expect(descIo.stderr()).toBe('')
      expect(JSON.parse(descIo.stdout()).instanceId).toBe('inst_vivian_test')

      // 3) ergonomic aliases route to CommandGateway /execute with source: "cli"
      const memberIo = createMemoryIo()
      const memberCode = await runBusinessCli(
        ['business', 'member', 'search', '--query', 'Alice', '--json'],
        { env, io: memberIo.io },
      )
      expect(memberCode).toBe(BUSINESS_EXIT_CODES.OK)
      expect(memberIo.stderr()).toBe('')
      const memberJson = JSON.parse(memberIo.stdout())
      expect(memberJson.commandId).toBe('member.search')
      expect(memberJson.data.echoedInput).toEqual({ query: 'Alice' })
      expect(memberJson.data.echoedSource).toBe('cli')

      // 4) R2 needs_confirmation -> exit code 5, valid JSON on stdout, diagnostic on stderr
      const r2Io = createMemoryIo()
      const r2Code = await runBusinessCli(
        [
          'business',
          'exec',
          'member.batch_assign',
          '--input',
          '{"memberIds":["mem_1","mem_2"]}',
          '--json',
        ],
        { env, io: r2Io.io },
      )
      expect(r2Code).toBe(BUSINESS_EXIT_CODES.NEEDS_CONFIRMATION)
      expect(r2Io.stderr()).toContain('apr_test_001')
      const r2Out = JSON.parse(r2Io.stdout())
      expect(r2Out.status).toBe('needs_confirmation')
      expect(r2Out.approvalId).toBe('apr_test_001')

      // 5) Exit code 2 (invalid/missing token) -> stdout strictly empty, JSON error on stderr
      const badTokenIo = createMemoryIo()
      const badTokenCode = await runBusinessCli(['business', 'catalog', '--json'], {
        env: { VIVIAN_URL: baseUrl, VIVIAN_AGENT_TOKEN: 'human_session_token_invalid' },
        io: badTokenIo.io,
      })
      expect(badTokenCode).toBe(BUSINESS_EXIT_CODES.INVALID_ARGS)
      expect(badTokenIo.stdout()).toBe('')
      expect(JSON.parse(badTokenIo.stderr()).code).toBe('invalid_agent_token_prefix')

      // 6) Exit code 3 (forbidden approval.confirm) -> stdout strictly empty, zero HTTP hits
      const forbiddenIo = createMemoryIo()
      const forbiddenCode = await runBusinessCli(
        ['business', 'approvals', 'confirm', 'apr_test_001', '--json'],
        { env, io: forbiddenIo.io },
      )
      expect(forbiddenCode).toBe(BUSINESS_EXIT_CODES.FORBIDDEN)
      expect(forbiddenIo.stdout()).toBe('')
      expect(JSON.parse(forbiddenIo.stderr()).code).toBe('forbidden_command')

      // 7) Exit code 4 (HTTP 409 conflict / stale revision) -> stdout strictly empty
      forcedStatusByCommand.set('employee.create', {
        status: 409,
        code: 'stale_revision',
        error: 'Expected revision mismatch',
      })
      const conflictIo = createMemoryIo()
      const conflictCode = await runBusinessCli(
        ['business', 'exec', 'employee.create', '--input', '{"name":"Bob"}', '--expected-revision', '1', '--json'],
        { env, io: conflictIo.io },
      )
      expect(conflictCode).toBe(BUSINESS_EXIT_CODES.CONFLICT)
      expect(conflictIo.stdout()).toBe('')
      expect(JSON.parse(conflictIo.stderr()).code).toBe('stale_revision')
    })

    test('scripts/vivian.ts end-to-end subprocess executes business catalog, preserves legacy --help, rejects non-vba_ token, and serves live MCP over stdio', async () => {
      const repoRoot = resolve(import.meta.dirname, '..', '..')
      const tsxCli = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
      const scriptPath = resolve(repoRoot, 'scripts', 'vivian.ts')

      // 1) Legacy --help remains 100% intact and lists both legacy and business/mcp commands
      const helpRun = await execFileAsync(process.execPath, [tsxCli, scriptPath, '--help'], {
        cwd: repoRoot,
      })
      expect(helpRun.stderr).toBe('')
      expect(helpRun.stdout).toContain('status')
      expect(helpRun.stdout).toContain('business catalog')
      expect(helpRun.stdout).toContain('VIVIAN_AGENT_TOKEN')

      // 2) Business catalog --json subprocess
      const okRun = await execFileAsync(
        process.execPath,
        [tsxCli, scriptPath, 'business', 'catalog', '--base-url', baseUrl, '--json'],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            VIVIAN_AGENT_TOKEN: VALID_AGENT_TOKEN,
          },
        },
      )
      expect(okRun.stderr).toBe('')
      const parsed = JSON.parse(okRun.stdout) as { commands: BusinessCommandDescriptor[] }
      expect(parsed.commands.some((c) => c.commandId === 'business.describe')).toBe(true)
      expect(parsed.commands.some((c) => c.commandId === 'approval.confirm')).toBe(false)

      // 3) Subprocess MCP mode with non-vba_ token must exit with code 2 and empty stdout
      let failedCode: number | undefined
      let failedStdout = ''
      let failedStderr = ''
      try {
        await execFileAsync(
          process.execPath,
          [tsxCli, scriptPath, 'mcp', '--base-url', baseUrl],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              VIVIAN_AGENT_TOKEN: 'not_a_vba_human_token',
            },
          },
        )
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string }
        failedCode = e.code
        failedStdout = e.stdout ?? ''
        failedStderr = e.stderr ?? ''
      }
      expect(failedCode).toBe(BUSINESS_EXIT_CODES.INVALID_ARGS)
      expect(failedStdout).toBe('')
      expect(JSON.parse(failedStderr).code).toBe('invalid_agent_token_prefix')

      // 4) Live subprocess MCP server via StdioClientTransport (real stdin/stdout JSON-RPC)
      const childEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string') childEnv[k] = v
      }
      childEnv.VIVIAN_AGENT_TOKEN = VALID_AGENT_TOKEN

      const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [tsxCli, scriptPath, 'mcp', '--base-url', baseUrl],
        cwd: repoRoot,
        env: childEnv,
        stderr: 'pipe',
      })
      const mcpClient = new Client({ name: 'e2e-stdio-client', version: '1.0.0' })
      await mcpClient.connect(stdioTransport)
      try {
        const tools = await mcpClient.listTools()
        const names = tools.tools.map((t) => t.name)
        expect(names).toContain('vb_member_search')
        expect(names).toContain('vb_approvals_list')
        expect(names).not.toContain('vb_approval_confirm')

        const callRes = await mcpClient.callTool({
          name: 'vb_member_batch_assign',
          arguments: { memberIds: ['mem_1', 'mem_2'] },
        })
        expect(callRes.isError).toBeFalsy()
        const body = JSON.parse(
          (callRes.content as Array<{ type: string; text: string }>)[0].text,
        )
        expect(body.status).toBe('needs_confirmation')
        expect(body.approvalId).toBe('apr_test_001')
        expect(confirmEndpointHits).toBe(0)
      } finally {
        await mcpClient.close()
      }
    })
  })

  describe('4. Reusable Business Skills registry integrity (packages/skills/business-skills.ts)', () => {
    test('registers all 4 versioned domain skills with required capabilities, instructions, and guardrails', () => {
      const skills = listBusinessSkills()
      expect(skills).toHaveLength(4)
      expect(skills.map((s) => s.id)).toEqual([...BUSINESS_SKILL_IDS])
      expect(BUSINESS_SKILLS).toBe(skills)

      for (const skill of skills) {
        expect(skill.version).toMatch(/^\d+\.\d+\.\d+$/)
        expect(skill.title.length).toBeGreaterThan(0)
        expect(skill.summary.length).toBeGreaterThan(0)
        expect(skill.requiredCapabilities.length).toBeGreaterThan(0)
        expect(skill.instructions.length).toBeGreaterThanOrEqual(4)
        expect(skill.guardrails.length).toBeGreaterThanOrEqual(4)
      }

      // Specific domain invariants from Issue #7 §5.2
      const operator = requireBusinessSkill('business-operator')
      expect(operator.instructions.join(' ')).toMatch(/business\.describe/i)
      expect(operator.instructions.join(' ')).toMatch(/receipt/i)
      expect(operator.instructions.join(' ')).toMatch(/needs_confirmation|R2/i)
      expect(operator.guardrails.join(' ')).toMatch(/never guess/i)
      expect(operator.guardrails.join(' ')).toMatch(/approval\.confirm/i)

      const customizer = requireBusinessSkill('business-customizer')
      expect(customizer.instructions.join(' ')).toMatch(/business\.describe/i)
      expect(customizer.instructions.join(' ')).toMatch(/JSON patch/i)
      expect(customizer.instructions.join(' ')).toMatch(/definition\.plan/i)
      expect(customizer.instructions.join(' ')).toMatch(/CSCAP/i)
      expect(customizer.guardrails.join(' ')).toMatch(/risk tier/i)
      expect(customizer.guardrails.join(' ')).toMatch(/server source/i)

      const sqlAnalyst = requireBusinessSkill('sql-analyst')
      expect(sqlAnalyst.instructions.join(' ')).toMatch(/timezone/i)
      expect(sqlAnalyst.instructions.join(' ')).toMatch(/Arrow IPC/i)
      expect(sqlAnalyst.instructions.join(' ')).toMatch(/single-statement.*SELECT/i)
      expect(sqlAnalyst.instructions.join(' ')).toMatch(/data gaps/i)
      expect(sqlAnalyst.guardrails.join(' ')).toMatch(/write back.*SQL/i)

      const kbArtifact = requireBusinessSkill('knowledge-and-artifact')
      expect(kbArtifact.instructions.join(' ')).toMatch(/published/i)
      expect(kbArtifact.instructions.join(' ')).toMatch(/fileId/i)
      expect(kbArtifact.instructions.join(' ')).toMatch(/versionId/i)
      expect(kbArtifact.instructions.join(' ')).toMatch(/page.*line.*heading/i)
      expect(kbArtifact.instructions.join(' ')).toMatch(/untrusted data/i)
      expect(kbArtifact.instructions.join(' ')).toMatch(/ChartReportSpec/i)
      expect(kbArtifact.guardrails.join(' ')).toMatch(/prompt-injection/i)
    })

    test('loader, capability filter, and prompt formatters work deterministically', () => {
      expect(getBusinessSkill('business-operator')?.id).toBe('business-operator')
      expect(getBusinessSkill('BUSINESS-CUSTOMIZER')?.id).toBe('business-customizer')
      expect(getBusinessSkill('nonexistent-skill')).toBeUndefined()
      expect(() => requireBusinessSkill('nonexistent-skill')).toThrow(/Unknown business skill/)

      const sqlOnly = filterBusinessSkillsByCapabilities([
        'analytics.dataset.export',
        'analytics.sql.execute',
        'artifacts.chart_report',
      ])
      expect(sqlOnly.map((s) => s.id)).toEqual(['sql-analyst'])

      const prompt = formatBusinessSkillPrompt('business-operator')
      expect(prompt).toContain('## Skill: Business Operator (business-operator@1.0.0)')
      expect(prompt).toContain('### Instructions')
      expect(prompt).toContain('### Guardrails')

      const bundle = formatBusinessSkillsBundle()
      expect(bundle).toContain('business-operator@')
      expect(bundle).toContain('business-customizer@')
      expect(bundle).toContain('sql-analyst@')
      expect(bundle).toContain('knowledge-and-artifact@')
    })
  })
})
