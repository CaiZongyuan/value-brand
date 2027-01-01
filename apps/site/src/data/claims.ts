import { z } from 'zod'

export const capabilityStatusSchema = z.enum(['verified', 'simulated', 'preview', 'planned'])
export type CapabilityStatus = z.infer<typeof capabilityStatusSchema>

export const capabilityClaimSchema = z.strictObject({
  claimId: z.string().regex(/^[a-z0-9-]+$/),
  demoId: z.enum(['D1', 'D2', 'D3', 'D4', 'D5', 'D6']).optional(),
  status: capabilityStatusSchema,
  sourceRef: z.string().min(1),
  evidenceRef: z.string().min(1),
  lastVerifiedVersion: z.string().min(1),
  titleEn: z.string().min(1),
  titleZh: z.string().min(1),
  disclosureEn: z.string().min(1),
  disclosureZh: z.string().min(1),
})

export type CapabilityClaim = z.infer<typeof capabilityClaimSchema>

export const CAPABILITY_CLAIMS: readonly CapabilityClaim[] = z.array(capabilityClaimSchema).parse([
  {
    claimId: 'daylight-garden-d1',
    demoId: 'D1',
    status: 'verified',
    sourceRef: 'packages/garden/scenes.ts',
    evidenceRef: 'v0.8.2 · Fioly Air Design Language',
    lastVerifiedVersion: 'v0.8.2',
    titleEn: 'Four-phase Fioly Air daylight stage',
    titleZh: 'Fioly Air 四时自然光舞台',
    disclosureEn: 'Shared lighting tokens and hour mapping from the real client; zero-React static stage on the portal.',
    disclosureZh: '直接复用真实客户端的四时天光 Token 与时段逻辑；官网首屏采用零 React 轻量静态舞台。',
  },
  {
    claimId: 'kyoto-checklist-d2',
    demoId: 'D2',
    status: 'simulated',
    sourceRef: 'packages/light-apps/space-checklist.tsx',
    evidenceRef: 'packages/light-apps/Spaces.test.tsx & seed.ts',
    lastVerifiedVersion: 'v0.8.2',
    titleEn: 'Conversation to interactive offline mini-app',
    titleZh: '对话生成可操作离线小应用',
    disclosureEn: 'Uses real Checklist, extractChecklist, ToolProgress, and Activity components over deterministic synthetic fixtures (no live LLM or API call).',
    disclosureZh: '复用真实 Checklist、extractChecklist、ToolProgress 与 Activity 组件，由确定性合成脚本驱动（不发模型请求）。',
  },
  {
    claimId: 'dataspace-collab-d3',
    demoId: 'D3',
    status: 'simulated',
    sourceRef: 'packages/app-sync/scrubber.ts',
    evidenceRef: 'packages/app-sync/e2e.test.ts · server-v0.9.1',
    lastVerifiedVersion: 'server-v0.9.1',
    titleEn: 'Personal vs Shared DataSpace with secret guard & 3-way conflict resolution',
    titleZh: '个人/共享数据空间、敏感字段拦截与三方冲突解决',
    disclosureEn: 'Runs real scanValueForSecrets() and conflict merge models locally in-browser with zero network side effects.',
    disclosureZh: '在浏览器内直接运行真实敏感信息扫描（scanValueForSecrets）与三方合并模型，无真实网络副作用。',
  },
  {
    claimId: 'fioly-club-business-d4',
    demoId: 'D4',
    status: 'preview',
    sourceRef: 'crates/control-plane/src/business/template.rs',
    evidenceRef: 'Issue #7 & #8 (in local main; community booking verified in server-v0.9.1)',
    lastVerifiedVersion: 'server-v0.9.1',
    titleEn: 'Fioly Club two-way business workflow, Knowledge Base & SQL reports',
    titleZh: 'Fioly Club 会员/教练/管理者双向业务流、知识库与报表',
    disclosureEn: 'Fictional showcase using synthetic test data. Community booking & DataSpace are verified in server-v0.9.1; Dynamic Business SaaS, CSCAP, CJK FTS5 KB & DuckDB Analytics are preview capabilities on local main awaiting release.',
    disclosureZh: '虚构品牌与合成测试数据。基础预约与 DataSpace 已在 server-v0.9.1 验证；动态业务中心、CSCAP 审批、CJK FTS5 知识库与端侧 SQL 报表为开发分支 Preview 能力，待发版验收。',
  },
  {
    claimId: 'voice-continuity-d5',
    demoId: 'D5',
    status: 'simulated',
    sourceRef: 'apps/web/VoiceCall.tsx',
    evidenceRef: 'v0.8.2 (Android Q8 NeuTTS + TinyASR; Desktop/iOS on-device TTS planned)',
    lastVerifiedVersion: 'v0.8.2',
    titleEn: 'Voice interaction sample & Phone-to-Desktop continuity',
    titleZh: '语音交互样例与手机到桌面接续',
    disclosureEn: 'Plays owned pre-recorded local-Qwen3-TTS sample clips on explicit user click (no mic permission, no live LLM). On-device NeuTTS is released on Android ARM64; Desktop/iOS local TTS is planned.',
    disclosureZh: '仅在主动点击后播放自有预录语音样例（不申请麦克风、不调用线上模型）。端侧 NeuTTS 已在 Android ARM64 发布，桌面/iOS 本地 TTS 规划中。',
  },
  {
    claimId: 'embedded-browser-sdk',
    status: 'planned',
    sourceRef: 'docs/PRODUCT.md',
    evidenceRef: 'Issue #6 (Roadmap)',
    lastVerifiedVersion: 'server-v0.9.1',
    titleEn: 'Embedded browser runtime & unified cross-device SDK',
    titleZh: '内嵌浏览器运行时与统一跨端设备 SDK',
    disclosureEn: 'Planned roadmap item tracked in Issue #6; not yet shipped in public releases.',
    disclosureZh: '路线图规划项（追踪于 Issue #6），尚未包含在公开正式版本中。',
  },
])

export function getStatusBadgeLabel(status: CapabilityStatus, locale: 'en' | 'zh-CN'): string {
  const map: Record<CapabilityStatus, { en: string; zh: string }> = {
    verified: { en: 'Verified in release', zh: '正式版已验证' },
    simulated: { en: 'Simulated demo', zh: '确定性模拟演示' },
    preview: { en: 'Roadmap preview', zh: '开发预览' },
    planned: { en: 'Planned', zh: '规划中' },
  }
  return locale === 'zh-CN' ? map[status].zh : map[status].en
}
