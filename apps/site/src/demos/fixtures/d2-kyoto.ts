import { z } from 'zod'
import { extractChecklist } from '../../../../../packages/light-apps/seed.ts'
import type { SpaceItem } from '../../../../../packages/contracts/spaces.ts'
import type { RunInsights } from '../../../../../packages/contracts/agent.ts'

export interface KyotoScenario {
  readonly id: 'kyoto-retreat' | 'club-launch'
  readonly promptEn: string
  readonly promptZh: string
  readonly titleEn: string
  readonly titleZh: string
  readonly summaryEn: string
  readonly summaryZh: string
  readonly markdownEn: string
  readonly markdownZh: string
}

export const KYOTO_SCENARIOS: readonly KyotoScenario[] = [
  {
    id: 'kyoto-retreat',
    promptEn: 'Plan a 5-day Kyoto team retreat & packing checklist we can edit offline',
    promptZh: '规划一次五日京都团队小聚与行前清单，生成可离线勾选修改的小应用',
    titleEn: 'Kyoto 5-Day Retreat Checklist',
    titleZh: '京都五日行程与行前清单',
    summaryEn:
      'I organized the 5-day Kyoto itinerary and packing list into an interactive local mini-app. You can check items off, rename entries, add your own, or save it to your browser demo workspace.',
    summaryZh:
      '我把五日京都行程与行前事项整理成了一个可直接操作的本地小应用。你可以立即勾选、行内改名、增删条目，或保存到本次演示空间。',
    markdownEn: `# Kyoto 5-Day Retreat Checklist

- [x] Book Haruka Airport Express & ICOCA transit cards
- [x] Confirm Machiya townhouse check-in (Gion Higashiyama)
- [ ] Day 1 · Riverside tea house welcome briefing at 16:00
- [ ] Day 2 · Early Arashiyama bamboo walk & studio photography
- [ ] Day 3 · Craft workshop & team Q2 roadmap review
- [ ] Day 4 · Uji matcha tasting & local ceramic vendor visit
- [ ] Day 5 · Pack receipts, sync shared budget & airport transfer
- [ ] Export offline itinerary backup before boarding`,
    markdownZh: `# 京都五日行程与行前清单

- [x] 预订关西机场 Haruka 特急与 ICOCA 交通卡
- [x] 确认祇园东山町屋民宿入住时间
- [ ] 第 1 天 · 下午 4 点河畔茶屋碰头与行前说明
- [ ] 第 2 天 · 清晨岚山竹林散步与品牌视觉采风
- [ ] 第 3 天 · 手作体验与团队季度业务复盘
- [ ] 第 4 天 · 宇治茶席拜访与器物选品
- [ ] 第 5 天 · 汇总报销票据、同步共享账本与返程送机
- [ ] 登机前导出离线备份清单`,
  },
  {
    id: 'club-launch',
    promptEn: 'Prepare a studio open-house ops checklist for our Thursday Pilates event',
    promptZh: '为我们周四的普拉提开放日生成一份门店运营执行清单',
    titleEn: 'Thursday Studio Open-House Checklist',
    titleZh: '周四普拉提开放日运营清单',
    summaryEn:
      'Built an operational checklist for Thursday’s studio open house — covering reformer setup, member intake, coach handoff, and post-event follow-up.',
    summaryZh:
      '已生成周四开放日执行清单，涵盖器械核验、会员签到、教练交接与会后跟进。',
    markdownEn: `# Thursday Studio Open-House Checklist

- [x] Verify 4 Reformer beds & clean linen sets
- [x] Send pre-visit arrival guide to confirmed guests
- [ ] Assign Coach Lin to the 10:00 Reformer Foundations slot
- [ ] Prepare herbal tea bar & daylight welcome cards
- [ ] Record guest preferences in shared follow-up space
- [ ] Export attendance summary for club director`,
    markdownZh: `# 周四普拉提开放日运营清单

- [x] 核验 4 台核心床与备品毛巾
- [x] 向已确认到场会员发送行前指引
- [ ] 指派林教练承接 10:00 普拉提基础体验课
- [ ] 布置草本茶歇台与纸质迎宾卡
- [ ] 将到场偏好录入共享跟进空间
- [ ] 导出当日签到汇总供主理人复盘`,
  },
] as const

export function seedChecklistItems(scenario: KyotoScenario, locale: 'en' | 'zh-CN'): SpaceItem[] {
  const md = locale === 'zh-CN' ? scenario.markdownZh : scenario.markdownEn
  const parsed = extractChecklist(md)
  const labels = parsed?.items ?? []
  return labels.map((text, idx) => ({
    id: `${scenario.id}-${idx + 1}`,
    text,
    checked: idx < 2,
  }))
}

export function buildDemoRunInsights(locale: 'en' | 'zh-CN'): RunInsights {
  const zh = locale === 'zh-CN'
  return {
    runId: 'demo-run-kyoto-01',
    runtime: 'device',
    model: 'synthetic-demo-fixture',
    reasoning: 'medium',
    status: 'succeeded',
    contextWindow: 128_000,
    context: { instructions: 420, history: 180, input: 120, tools: 272 },
    inputTokens: 992,
    outputTokens: 462,
    totalTokens: 1454,
    durationMs: 1480,
    rounds: [
      {
        index: 1,
        status: 'done',
        offsetMs: 0,
        durationMs: 620,
        thinkingMs: 420,
        publicSummary: zh ? '核对偏好并规划五日结构化清单' : 'Reviewed preferences and structured a 5-day checklist',
        context: { instructions: 420, history: 180, input: 120, tools: 272 },
        toolNames: ['personal_memory', 'create_document'],
        inputTokens: 412,
        outputTokens: 168,
      },
      {
        index: 2,
        status: 'done',
        offsetMs: 620,
        durationMs: 860,
        thinkingMs: 310,
        publicSummary: zh ? '生成可离线保存的小应用视图' : 'Assembled offline-editable mini-app view',
        context: { instructions: 420, history: 180, input: 120, tools: 272 },
        toolNames: ['create_document'],
        inputTokens: 580,
        outputTokens: 294,
      },
    ],
    tools: [
      {
        name: 'personal_memory',
        status: 'done',
        durationMs: 190,
        offsetMs: 120,
        round: 1,
        resultCount: 3,
      },
      {
        name: 'create_document',
        status: 'done',
        durationMs: 420,
        offsetMs: 680,
        round: 2,
        resultCount: 8,
      },
    ],
  } as RunInsights
}

export const savedD2Schema = z.strictObject({
  v: z.literal(1),
  scenarioId: z.enum(['kyoto-retreat', 'club-launch']),
  items: z.array(
    z.strictObject({
      id: z.string().min(1),
      text: z.string().min(1).max(200),
      checked: z.boolean(),
    }),
  ),
  savedAtMs: z.number(),
})

export type SavedD2Snapshot = z.infer<typeof savedD2Schema>
