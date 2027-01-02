// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { LocalSqlQueryResult } from '../../packages/analytics-client'
import type { ArtifactExportFormat, FollowUpCommandProposal } from '../../packages/artifacts-adapter'
import { setLocale } from '../../packages/ui/i18n'
import {
  AnalyticsStudio,
  type AnalyticsDatasetOption,
  type AnalyticsSqlExecutor,
} from './AnalyticsStudio'
import { BusinessAssistantRail } from './BusinessAssistantRail'
import {
  KnowledgeCenter,
  type KnowledgeCitation,
  type KnowledgeDocument,
} from './KnowledgeCenter'
import { createBusinessClient } from '../../packages/client-runtime/business'
import type { Api } from '../../packages/contracts'

declare global {
  var __UI_SDK_STRICT__: boolean | undefined
}

globalThis.__UI_SDK_STRICT__ = true
HTMLElement.prototype.showPopover = function () {}
HTMLElement.prototype.hidePopover = function () {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = function () {}
Element.prototype.checkVisibility = () => true
Element.prototype.getClientRects = () => [] as unknown as DOMRectList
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

let allowConfirm = false
const agent = createAgent({
  allow: (step) => !step.confirm || allowConfirm,
})

beforeEach(() => {
  allowConfirm = false
  setLocale('zh-CN')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const FIXED_NOW_MS = Date.UTC(2027, 0, 1, 14, 0, 0)

const SAMPLE_DATASETS: AnalyticsDatasetOption[] = [
  {
    datasetId: 'ds-members',
    tableName: 'members',
    label: '会员主档快照',
    rowCount: 1280,
    asOfMs: FIXED_NOW_MS - 15 * 60 * 1000,
    snapshotVersion: 'snap-20270101-1345',
    columns: [
      { name: 'tier', type: 'VARCHAR' },
      { name: 'member_count', type: 'BIGINT' },
      { name: 'avg_sessions', type: 'DOUBLE' },
    ],
    arrowIpcBytes: new Uint8Array([1, 2, 3, 4]),
  },
  {
    datasetId: 'ds-appointments',
    tableName: 'appointments',
    label: '课程预约明细',
    rowCount: 4620,
    asOfMs: FIXED_NOW_MS - 60 * 1000,
    snapshotVersion: 'snap-20270101-1359',
    columns: [
      { name: 'month', type: 'VARCHAR' },
      { name: 'completed_count', type: 'BIGINT' },
    ],
  },
]

const SAMPLE_DOCS: KnowledgeDocument[] = [
  {
    fileId: 'file-refund',
    versionId: 'ver-3',
    publishedVersionId: 'ver-3',
    versionNumber: 3,
    title: '会员退卡与转让规则',
    folder: 'policies',
    relPath: 'policies/refund.md',
    visibility: 'member_published',
    status: 'published',
    summary: '会员购卡 7 日内未开课支持全额退卡，VIP-2027 年度私教包可申请一次冻结。',
    content: '退卡规则正文',
    sections: [
      {
        heading: '会员退卡规则',
        lineStart: 12,
        lineEnd: 28,
        body: '会员购卡 7 日内未开课支持全额退卡；已消耗课时按原价核算。VIP-2027 专属会员享有一次免费停卡权益。',
      },
      {
        heading: '转让审批流程',
        lineStart: 30,
        lineEnd: 45,
        body: '所有会籍转让须经店长审批并在系统留痕。',
      },
    ],
    updatedAtMs: FIXED_NOW_MS - 10_000,
  },
  {
    fileId: 'file-coach-sop',
    versionId: 'ver-2',
    publishedVersionId: null,
    versionNumber: 2,
    title: '私教回访标准话术（草稿）',
    folder: 'sop',
    relPath: 'sop/coach-followup.md',
    visibility: 'draft',
    status: 'draft',
    summary: '体验课结束后 24 小时内由专属教练进行满意度回访。',
    content: '体验课结束后 24 小时内由专属教练完成回访并记录训练目标。',
    sections: [
      {
        heading: '24小时回访要点',
        lineStart: 1,
        lineEnd: 18,
        body: '体验课结束后 24 小时内由专属教练完成回访，重点确认普拉提体态评估反馈。',
      },
    ],
    updatedAtMs: FIXED_NOW_MS - 5_000,
  },
  {
    fileId: 'file-owner-margin',
    versionId: 'ver-1',
    publishedVersionId: 'ver-1',
    versionNumber: 1,
    title: '门店毛利核算口径',
    folder: 'finance',
    relPath: 'finance/margin-rules.md',
    visibility: 'owner_private',
    status: 'published',
    summary: '仅店主可见的课时抽成与续费返点核算说明。',
    content: '门店毛利按实收现金扣除教练课酬与场地折旧核算。',
    updatedAtMs: FIXED_NOW_MS - 20_000,
  },
]

function createMockSqlClient(rowsOverride?: Record<string, unknown>[]): AnalyticsSqlExecutor & {
  registered: string[]
  queries: string[]
} {
  const registered: string[] = []
  const queries: string[] = []
  return {
    registered,
    queries,
    async registerArrowIpcTable(tableName) {
      registered.push(tableName)
    },
    async runQuery(sql): Promise<LocalSqlQueryResult> {
      queries.push(sql)
      return {
        columns: [
          { name: 'tier', type: 'VARCHAR' },
          { name: 'member_count', type: 'BIGINT' },
          { name: 'avg_sessions', type: 'DOUBLE' },
        ],
        rows: rowsOverride ?? [
          { tier: 'VIP', member_count: 320, avg_sessions: 18.5 },
          { tier: '标准会员', member_count: 810, avg_sessions: 9.2 },
          { tier: '体验卡', member_count: 150, avg_sessions: 2.1 },
        ],
        rowCount: (rowsOverride ?? [1, 2, 3]).length,
        truncated: false,
        elapsedMs: 14.2,
        executedLocally: true,
        sql,
        referencedTables: ['members'],
      }
    },
    dispose() {},
  }
}

describe('AnalyticsStudio + ChartReportView', () => {
  test('runs manual SQL locally, renders ChartReportView with stale badge, exports CSV/HTML/CJK-PDF, proposes follow-up, and saves artifacts', async () => {
    const user = userEvent.setup()
    const sqlClient = createMockSqlClient()
    const proposals: FollowUpCommandProposal[] = []
    const exports: Array<{ format: ArtifactExportFormat; payload: Uint8Array | string; filename: string }> = []
    const onSaveArtifact = vi.fn()

    render(
      <AnalyticsStudio
        datasets={SAMPLE_DATASETS}
        sqlClient={sqlClient}
        nowMs={FIXED_NOW_MS}
        onProposeFollowUp={(p) => proposals.push(p)}
        onExportArtifact={(format, payload, filename) => exports.push({ format, payload, filename })}
        onSaveArtifact={onSaveArtifact}
      />,
    )

    expect(screen.getByText('本机隐私计算 · 原始明细不出本机')).toBeTruthy()
    expect(screen.queryByText(/DuckDB-Wasm/i)).toBeNull()

    const sqlDisclosureBtn = screen.getByRole('button', { name: '自定义 SQL 查询（高级）' })
    expect(sqlDisclosureBtn.getAttribute('aria-expanded')).toBe('false')

    await user.click(screen.getByRole('button', { name: /快捷分析模板：各等级会员分布/ }))
    await screen.findByRole('img', { name: /饼图/ })
    expect(sqlClient.queries).toHaveLength(1)

    await user.click(sqlDisclosureBtn)
    expect(sqlDisclosureBtn.getAttribute('aria-expanded')).toBe('true')

    const sqlBox = screen.getByLabelText<HTMLTextAreaElement>('SQL 查询语句')
    await user.clear(sqlBox)
    await user.type(sqlBox, 'SELECT tier, member_count, avg_sessions FROM members')
    await user.click(screen.getByRole('button', { name: '运行本地查询' }))

    await screen.findByText(/端侧本地执行 · Executed Locally on Device/)
    expect(sqlClient.registered).toEqual(['members'])
    expect(sqlClient.queries.at(-1)).toEqual('SELECT tier, member_count, avg_sessions FROM members')
    // Dataset snapshot is 15 min old (> 5 min default stale threshold) -> shows stale indicator + Refresh
    expect(screen.getByText('快照可能已过期')).toBeTruthy()
    expect(screen.getByRole('button', { name: '刷新数据' })).toBeTruthy()

    // Export CSV, zero-script HTML, and real selectable CJK PDF through the @ui-sdk Menu
    const exportBtn = screen.getByRole('button', { name: /导出报表/ })
    await user.click(exportBtn)
    await user.click(await screen.findByRole('menuitem', { name: '导出 CSV（防公式注入）' }))
    await waitFor(() => expect(exports.some((e) => e.format === 'csv')).toBe(true))

    await user.click(exportBtn)
    await user.click(await screen.findByRole('menuitem', { name: '导出静态 HTML（零脚本）' }))
    await waitFor(() => expect(exports.some((e) => e.format === 'html')).toBe(true))
    const htmlExport = exports.find((e) => e.format === 'html')!
    expect(String(htmlExport.payload)).toContain("default-src 'none'")
    expect(String(htmlExport.payload)).not.toMatch(/<script/i)

    await user.click(exportBtn)
    await user.click(await screen.findByRole('menuitem', { name: '导出 PDF（中文可复制）' }))
    await waitFor(() => expect(exports.some((e) => e.format === 'pdf')).toBe(true))
    const pdfExport = exports.find((e) => e.format === 'pdf')!
    expect(pdfExport.payload).toBeInstanceOf(Uint8Array)
    const pdfText = new TextDecoder('latin1').decode(pdfExport.payload as Uint8Array)
    expect(pdfText.startsWith('%PDF-1.7')).toBe(true)
    expect(pdfText).toContain('Identity-H')

    // Switch deterministically across bar, line, pie, and metric chart kinds
    const kindSelect = screen.getByRole('combobox', { name: '视图形态' })
    await user.click(kindSelect)
    await user.click(await screen.findByRole('option', { name: '折线图 (Line)' }))
    await screen.findByRole('img', { name: /折线图/ })

    await user.click(kindSelect)
    await user.click(await screen.findByRole('option', { name: '饼图 (Pie)' }))
    await screen.findByRole('img', { name: /饼图/ })

    await user.click(kindSelect)
    await user.click(await screen.findByRole('option', { name: '指标卡 (Metric)' }))
    await screen.findByText('VIP')

    // Propose follow-up tasks emits structured Command Proposal (never SQL write-back)
    await user.click(screen.getByRole('button', { name: '发起跟进任务提案' }))
    expect(proposals).toHaveLength(1)
    expect(proposals[0].commandId).toBe('task.create')
    expect(proposals[0].suggestedItems.length).toBeGreaterThan(0)

    // Save artifact pins it to Saved Artifacts sidebar
    await user.click(screen.getByRole('button', { name: '保存为分析制品' }))
    expect(onSaveArtifact).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('button', { name: /加载制品/ })).toBeTruthy()
  })

  test('cancels an in-flight slow query via AbortController when user clicks Cancel', async () => {
    const user = userEvent.setup()
    let aborted = false
    const slowClient: AnalyticsSqlExecutor = {
      async registerArrowIpcTable() {},
      runQuery(_sql, opts) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('SQL query was aborted and the worker was terminated.'))
          })
        })
      },
      dispose() {},
    }

    render(<AnalyticsStudio datasets={SAMPLE_DATASETS} sqlClient={slowClient} nowMs={FIXED_NOW_MS} />)

    await user.click(screen.getByRole('button', { name: '自定义 SQL 查询（高级）' }))
    await user.click(screen.getByRole('button', { name: '运行本地查询' }))
    const cancelBtn = await screen.findByRole('button', { name: '强终止取消' })
    await user.click(cancelBtn)

    await screen.findByRole('alert')
    expect(aborted).toBe(true)
  })

  test('@ui-sdk createAgent discovers every control by accessible name and runs SQL + switches to bar chart', async () => {
    const sqlClient = createMockSqlClient()
    render(<AnalyticsStudio datasets={SAMPLE_DATASETS} sqlClient={sqlClient} nowMs={FIXED_NOW_MS} />)

    const visible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of visible) {
      expect(entry.label, `${entry.component} ${entry.ref} is missing an accessible name`).toBeTruthy()
    }

    const res = await agent.act({
      steps: [
        { ref: '自定义 SQL 查询（高级）', action: 'press' },
        { ref: 'SQL 查询语句', action: 'setValue', args: ['SELECT tier, member_count FROM members'] },
        { ref: '视图形态', action: 'setValue', args: ['柱状图 (Bar)'] },
        { ref: '运行本地查询', action: 'press' },
      ],
    })
    expect(res.ok, res.error?.message).toBe(true)

    await screen.findByRole('img', { name: /柱状图/ })
    expect(sqlClient.queries).toEqual(['SELECT tier, member_count FROM members'])
  })
})

describe('KnowledgeCenter search, citations, CSCAP publish/withdraw & @ui-sdk agent', () => {
  test('searches CJK & exact IDs with highlighted snippets, handles citation click, and runs Draft -> Publish + Withdraw', async () => {
    const user = userEvent.setup()
    const clickedCitations: KnowledgeCitation[] = []
    const onConfirmPublish = vi.fn()
    const onWithdraw = vi.fn()

    render(
      <KnowledgeCenter
        documents={SAMPLE_DOCS}
        onOpenCitation={(citation) => clickedCitations.push(citation)}
        onConfirmPublish={onConfirmPublish}
        onWithdraw={onWithdraw}
      />,
    )

    // CJK + exact ID search produces highlighted <mark> snippets and clickable citation
    const searchInput = screen.getByLabelText('搜索知识文档')
    await user.type(searchInput, '退卡规则 VIP-2027')

    const citationBtn = await screen.findByRole('button', {
      name: /打开引文 policies\/refund\.md · 会员退卡规则 · L12–L28/,
    })
    expect(document.querySelectorAll('mark.kc-highlight').length).toBeGreaterThan(0)
    await user.click(citationBtn)

    expect(clickedCitations).toHaveLength(1)
    expect(clickedCitations[0]).toMatchObject({
      relPath: 'policies/refund.md',
      heading: '会员退卡规则',
      lineStart: 12,
      lineEnd: 28,
    })
    expect(screen.getByText(/当前定位引文：policies\/refund\.md · 会员退卡规则 · L12–L28/)).toBeTruthy()

    // Filter to draft documents and publish via CSCAP preview/confirm modal
    await user.clear(searchInput)
    await user.click(screen.getByRole('button', { name: '可见范围：草稿' }))
    const draftCitation = await screen.findByRole('button', {
      name: /打开引文 sop\/coach-followup\.md · 24小时回访要点 · L1–L18/,
    })
    await user.click(draftCitation)

    await user.click(screen.getByRole('button', { name: '发布知识文档' }))
    await screen.findByText('确认发布知识文档')
    expect(screen.getByRole('combobox', { name: '发布目标可见范围' }).textContent).toBe('员工可见')
    expect(screen.queryByText(/FTS5/)).toBeNull()
    await user.click(screen.getByRole('button', { name: '确认发布文档' }))

    await waitFor(() => expect(onConfirmPublish).toHaveBeenCalledTimes(1))
    expect(onConfirmPublish.mock.calls[0][0].fileId).toBe('file-coach-sop')
    expect(onConfirmPublish.mock.calls[0][1]).toBe('staff_published')

    // Now the published document offers Withdraw action
    await user.click(await screen.findByRole('button', { name: '撤回发布文档' }))
    await screen.findByText('撤回已发布文档')
    await user.click(screen.getByRole('button', { name: '确认撤回发布' }))
    await waitFor(() => expect(onWithdraw).toHaveBeenCalledTimes(1))
  })

  test('@ui-sdk createAgent names every KnowledgeCenter control and gates data-agent-confirm on Publish', async () => {
    const onConfirmPublish = vi.fn()
    render(<KnowledgeCenter documents={SAMPLE_DOCS} onConfirmPublish={onConfirmPublish} />)

    const visible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of visible) {
      expect(entry.label, `${entry.component} ${entry.ref} is missing an accessible name`).toBeTruthy()
    }

    // Filter to draft and open Publish preview dialog via agent
    const openSteps = await agent.act({
      steps: [
        { ref: '可见范围：草稿', action: 'press' },
        { ref: '打开引文 sop/coach-followup.md · 24小时回访要点 · L1–L18', action: 'press' },
        { ref: '发布知识文档', action: 'press' },
      ],
    })
    expect(openSteps.ok, openSteps.error?.message).toBe(true)
    await screen.findByText('确认发布知识文档')

    // Confirm step must be refused while allowConfirm === false
    allowConfirm = false
    const denied = await agent.act({
      steps: [{ ref: '确认发布文档', action: 'press' }],
    })
    expect(denied.ok).toBe(false)
    expect(onConfirmPublish).not.toHaveBeenCalled()

    // Re-open and approve -> confirm succeeds
    await agent.act({ steps: [{ ref: '发布知识文档', action: 'press' }] })
    allowConfirm = true
    const approved = await agent.act({
      steps: [{ ref: '确认发布文档', action: 'press' }],
    })
    expect(approved.ok, approved.error?.message).toBe(true)
    await waitFor(() => expect(onConfirmPublish).toHaveBeenCalledTimes(1))
  })
})

describe('BusinessAssistantRail unified main session & humanized UI', () => {
  test('hydrates unified main session on mount, syncs new turns to sessionId="main", opens full chat, and collapses raw JSON details', async () => {
    const user = userEvent.setup()
    const streamPayloads: Array<Record<string, unknown>> = []
    const onOpenMainChat = vi.fn()

    const mockApi: Api = async <T,>(path: string): Promise<T> => {
      if (path === '/api/business/assistant/sessions') {
        return { sessions: [], runtimeMode: 'llm', model: 'vivian-pro' } as T
      }
      if (path === '/api/business/assistant/sessions/main') {
        return {
          session: {
            sessionId: 'main',
            title: '小云主对话',
            activeSection: 'overview',
            messageCount: 2,
            lastMode: 'llm',
            updatedAt: FIXED_NOW_MS,
            createdAt: FIXED_NOW_MS - 60_000,
          },
          messages: [
            {
              messageId: 'm-1',
              role: 'user',
              content: '帮我查一下今天预约情况',
              mode: 'llm',
              model: 'vivian-pro',
              toolCalls: [],
              proposals: [],
              createdAt: FIXED_NOW_MS - 10_000,
            },
            {
              messageId: 'm-2',
              role: 'assistant',
              content: '今天共有 6 场私教预约，均已确认。',
              mode: 'llm',
              model: 'vivian-pro',
              toolCalls: [
                {
                  callId: 'tc-main-1',
                  name: 'biz_member_search',
                  label: 'biz_member_search',
                  riskTier: 'R0',
                  readOnly: true,
                  status: 'done',
                  arguments: { tier: 'VIP' },
                  summary: '找到 6 条预约关联的 VIP 会员',
                  outputPreview: '{"count":6}',
                },
              ],
              proposals: [],
              createdAt: FIXED_NOW_MS - 5_000,
            },
          ],
        } as T
      }
      throw new Error(`Unexpected path: ${path}`)
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/business/assistant/stream')) {
          streamPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          const sse = [
            'event: meta\ndata: {"sessionId":"main","runId":"run-m2","mode":"llm","model":"vivian-pro","title":"小云主对话"}\n\n',
            'event: delta\ndata: {"delta":"已同步更新到主对话。"}\n\n',
            'event: done\ndata: {"sessionId":"main","runId":"run-m2","messageId":"m-4","text":"已同步更新到主对话。","mode":"llm","model":"vivian-pro","toolCalls":[],"proposals":[]}\n\n',
          ].join('')
          return new Response(sse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          })
        }
        throw new Error(`Unexpected fetch: ${String(input)}`)
      }),
    )

    render(
      <BusinessAssistantRail
        client={createBusinessClient(mockApi)}
        activeSection="overview"
        assistantName="小云"
        containerWidth={900}
        onOpenMainChat={onOpenMainChat}
        members={[]}
        employees={[]}
        services={[]}
        appointments={[]}
        tasks={[]}
        approvals={[]}
        onCollapse={vi.fn()}
        onRefreshWorkspace={vi.fn()}
        onOpenApproval={vi.fn()}
        onOpenAnalytics={vi.fn()}
        onOpenCitation={vi.fn()}
        onNavigateSection={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    await screen.findByText('今天共有 6 场私教预约，均已确认。')
    expect(screen.getByTestId('ba-main-sync-indicator').textContent).toBe('与主对话同步')
    expect(screen.queryByText('LLM')).toBeNull()
    expect(screen.queryByText('本地引擎')).toBeNull()

    expect(screen.getByTestId('business-assistant-rail').getAttribute('data-overlay')).toBe('true')

    await user.click(screen.getByRole('button', { name: '在完整对话中打开' }))
    expect(onOpenMainChat).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: /已执行 1 项工具步骤/ }))
    const stepTrigger = await screen.findByRole('button', { name: '已查阅会员档案' })
    await user.click(stepTrigger)
    expect(await screen.findByText('找到 6 条预约关联的 VIP 会员')).toBeTruthy()
    const techBtn = screen.getByRole('button', { name: /查看技术明细/ })
    expect(techBtn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('{"count":6}')).toBeNull()

    const composer = screen.getByLabelText('向 小云 助手提问')
    await user.type(composer, '汇总门店会员跟进重点{Enter}')
    await screen.findByText('已同步更新到主对话。')
    expect(streamPayloads[0]).toMatchObject({
      sessionId: 'main',
      message: '汇总门店会员跟进重点',
    })
  })
})
