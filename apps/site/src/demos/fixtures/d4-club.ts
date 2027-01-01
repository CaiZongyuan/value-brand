import type { SpaceItem } from '../../../../../packages/contracts/spaces.ts'
import type { KnowledgeDocument } from '../../../../web/KnowledgeCenter.tsx'
import type { ChartReportSpec, ChartTabularColumn, ChartTabularRow } from '../../../../../packages/artifacts-adapter/types.ts'

export type ClubRole = 'member' | 'coach' | 'admin'

export interface ClubService {
  readonly id: string
  readonly deptEn: string
  readonly deptZh: string
  readonly nameEn: string
  readonly nameZh: string
  readonly durationMin: number
  readonly capacity: number
  readonly priceLabel: string
  readonly coachNameEn: string
  readonly coachNameZh: string
  readonly slotTime: string
}

export interface ClubBooking {
  readonly id: string
  readonly memberNameEn: string
  readonly memberNameZh: string
  readonly memberTier: 'silver' | 'gold' | 'vip' | 'black'
  readonly serviceId: string
  readonly serviceNameEn: string
  readonly serviceNameZh: string
  readonly coachNameEn: string
  readonly coachNameZh: string
  readonly slotTime: string
  readonly status: 'pending' | 'approved' | 'completed'
  readonly memberNoteEn: string
  readonly memberNoteZh: string
  readonly coachFeedbackEn?: string
  readonly coachFeedbackZh?: string
}

export interface ClubMemberRow {
  readonly id: string
  readonly nameEn: string
  readonly nameZh: string
  readonly tier: 'silver' | 'gold' | 'vip' | 'black'
  readonly coachEn: string
  readonly coachZh: string
  readonly sessionsThisMonth: number
  readonly status: 'active' | 'followup'
}

// Mirrors crates/control-plane/src/business/template.rs (vivian_club 5-service schema) with 100% synthetic data.
export const CLUB_SERVICES: readonly ClubService[] = [
  {
    id: 'svc_pilates',
    deptEn: 'Pilates & Movement',
    deptZh: '普拉提与形体',
    nameEn: 'Reformer Foundations (Small Group)',
    nameZh: '核心床基础小班课',
    durationMin: 50,
    capacity: 4,
    priceLabel: '¥380',
    coachNameEn: 'Coach Lin',
    coachNameZh: '林教练',
    slotTime: 'Thu 10:00',
  },
  {
    id: 'svc_beauty',
    deptEn: 'Botanical Skincare',
    deptZh: '植萃护肤',
    nameEn: 'Seasonal Barrier Renewal Care',
    nameZh: '换季屏障舒缓护理',
    durationMin: 60,
    capacity: 1,
    priceLabel: '¥680',
    coachNameEn: 'Advisor Su',
    coachNameZh: '苏顾问',
    slotTime: 'Thu 14:30',
  },
  {
    id: 'svc_academy',
    deptEn: 'Member Academy',
    deptZh: '成长沙龙',
    nameEn: 'Brand Aesthetics & Floral Salon',
    nameZh: '生活美学与花艺沙龙',
    durationMin: 90,
    capacity: 12,
    priceLabel: '¥299',
    coachNameEn: 'Mentor Zhou',
    coachNameZh: '周讲师',
    slotTime: 'Sat 15:00',
  },
  {
    id: 'svc_pet',
    deptEn: 'Pet Care Lounge',
    deptZh: '伴侣宠物护理',
    nameEn: 'Gentle Spa & Coat Grooming',
    nameZh: '温和洗护与造型',
    durationMin: 60,
    capacity: 2,
    priceLabel: '¥260',
    coachNameEn: 'Groomer An',
    coachNameZh: '安技师',
    slotTime: 'Fri 11:00',
  },
  {
    id: 'svc_styling',
    deptEn: 'Jewelry & Private Styling',
    deptZh: '珠宝与私享穿搭',
    nameEn: 'Spring Capsule Wardrobe Session',
    nameZh: '春日胶囊衣橱私享搭配',
    durationMin: 75,
    capacity: 1,
    priceLabel: '¥880',
    coachNameEn: 'Stylist Chen',
    coachNameZh: '陈顾问',
    slotTime: 'Sun 16:00',
  },
] as const

export const INITIAL_CLUB_BOOKINGS: readonly ClubBooking[] = [
  {
    id: 'bk-101',
    memberNameEn: 'Lin Mei (Synthetic)',
    memberNameZh: '林梅（合成会员）',
    memberTier: 'gold',
    serviceId: 'svc_pilates',
    serviceNameEn: 'Reformer Foundations (Small Group)',
    serviceNameZh: '核心床基础小班课',
    coachNameEn: 'Coach Lin',
    coachNameZh: '林教练',
    slotTime: 'Tue 10:00',
    status: 'completed',
    memberNoteEn: 'Focus on shoulder mobility & gentle core stability.',
    memberNoteZh: '希望侧重肩背舒展与核心稳定练习。',
    coachFeedbackEn: 'Great breathing control. Continue 10-min ribcage mobility drill at home.',
    coachFeedbackZh: '呼吸节奏很稳，建议居家保持每天 10 分钟胸廓舒展。',
  },
  {
    id: 'bk-102',
    memberNameEn: 'Xu Jing (Synthetic)',
    memberNameZh: '许静（合成会员）',
    memberTier: 'vip',
    serviceId: 'svc_styling',
    serviceNameEn: 'Spring Capsule Wardrobe Session',
    serviceNameZh: '春日胶囊衣橱私享搭配',
    coachNameEn: 'Stylist Chen',
    coachNameZh: '陈顾问',
    slotTime: 'Fri 15:00',
    status: 'approved',
    memberNoteEn: 'Looking for light silk layers for gallery opening.',
    memberNoteZh: '画廊开幕活动轻盈真丝叠穿建议。',
  },
] as const

export const INITIAL_PRACTICE_ITEMS_EN: SpaceItem[] = [
  { id: 'p1', text: '5 min · Supine diaphragmatic breathing warm-up', checked: true },
  { id: 'p2', text: '10 min · Cat-cow & thoracic opener (Level 1)', checked: false },
  { id: 'p3', text: '8 min · Pelvic curl & gentle glute bridge', checked: false },
]

export const INITIAL_PRACTICE_ITEMS_ZH: SpaceItem[] = [
  { id: 'p1', text: '5 分钟 · 仰卧腹式呼吸热身（示意练习）', checked: true },
  { id: 'p2', text: '10 分钟 · 胸椎舒展与肩背打开（Level 1）', checked: false },
  { id: 'p3', text: '8 分钟 · 骨盆卷动与温和臀桥', checked: false },
]

export const CLUB_MEMBERS: readonly ClubMemberRow[] = [
  { id: 'm-1', nameEn: 'Lin Mei', nameZh: '林梅', tier: 'gold', coachEn: 'Coach Lin', coachZh: '林教练', sessionsThisMonth: 6, status: 'active' },
  { id: 'm-2', nameEn: 'Xu Jing', nameZh: '许静', tier: 'vip', coachEn: 'Stylist Chen', coachZh: '陈顾问', sessionsThisMonth: 9, status: 'active' },
  { id: 'm-3', nameEn: 'Tang Wan', nameZh: '唐婉', tier: 'black', coachEn: 'Coach Lin', coachZh: '林教练', sessionsThisMonth: 11, status: 'active' },
  { id: 'm-4', nameEn: 'Shen Ran', nameZh: '沈然', tier: 'silver', coachEn: 'Advisor Su', coachZh: '苏顾问', sessionsThisMonth: 2, status: 'followup' },
  { id: 'm-5', nameEn: 'Gu Qing', nameZh: '顾青', tier: 'gold', coachEn: 'Coach Lin', coachZh: '林教练', sessionsThisMonth: 5, status: 'active' },
] as const

export const CLUB_KNOWLEDGE_DOCS: KnowledgeDocument[] = [
  {
    fileId: 'file_kb_01',
    versionId: 'ver_03',
    publishedVersionId: 'ver_03',
    versionNumber: 3,
    title: 'Fioly Club · 普拉提课程预约与改期须知 / Pilates Booking Policy',
    folder: 'member',
    relPath: 'sop/member/pilates-booking.md',
    visibility: 'member_published',
    status: 'published',
    summary: '会员可提前 7 天预约核心床小班课（每班限 4 人），开课前 6 小时内免费改期。此练习等级仅供日常体感参考，不构成医疗或康复建议。',
    content: '# 普拉提课程预约与改期须知\n\n## 预约规则\n会员可提前 7 天在品牌 App 内预约核心床基础小班课（单节 50 分钟，限额 4 人）。\n\n## 改期与说明\n开课前 6 小时支持自助改期。课表中的 Level 1–3 为动作节奏示意，非医疗建议。',
    updatedAtMs: 1798750000000,
  },
  {
    fileId: 'file_kb_02',
    versionId: 'ver_02',
    publishedVersionId: 'ver_02',
    versionNumber: 2,
    title: '教练课后交接与跟进 SOP / Coach Post-Session Handoff SOP',
    folder: 'staff',
    relPath: 'sop/staff/coach-handoff.md',
    visibility: 'staff_published',
    status: 'published',
    summary: '课后 2 小时内在共享练习清单中更新 1–2 条居家巩固动作；严禁将未授权会员私人对话复制到团队公共区。',
    content: '# 教练课后交接与跟进 SOP\n\n## 共享清单更新\n每节体验或常规课结束后，教练通过共享小应用为对应会员更新练习要点，确保会员即时可见。\n\n## 隐私隔离红线\n会员与 Fio 或教练的一对一私聊仅参与者可见，运营后台与管理员不可越权读取。',
    updatedAtMs: 1798753600000,
  },
  {
    fileId: 'file_kb_03',
    versionId: 'ver_01',
    publishedVersionId: 'ver_01',
    versionNumber: 1,
    title: 'Q1 门店排班与毛利测算模板 / Q1 Margin & Capacity Notes',
    folder: 'owner',
    relPath: 'sop/owner/q1-margin.md',
    visibility: 'owner_private',
    status: 'published',
    summary: '仅管理员可见：基于合成测试样本测算核心床小班满班率 84% 与私享穿搭客单价结构。',
    content: '# Q1 门店排班与毛利测算模板（合成数据）\n\n仅主理人与管理员可见，不对员工与会员开放。所有数字均为演示样本。',
    updatedAtMs: 1798757200000,
  },
]

export const CLUB_REPORT_SPEC_EN: ChartReportSpec = {
  id: 'club-weekly-attendance',
  kind: 'bar',
  title: 'Fioly Club · Weekly Bookings by Service (Synthetic)',
  subtitle: 'Aggregate operations snapshot — zero private chat content exposed',
  sql: 'SELECT service, COUNT(*) AS bookings FROM business_appointments GROUP BY service ORDER BY bookings DESC',
  xField: 'service',
  yField: 'bookings',
  unit: 'sessions',
  asOfMs: 1798761600000,
  timezone: 'UTC',
  truncated: false,
  resultDigest: 'f1017c10b20270101synth',
  datasetRefs: [{ datasetId: 'ds_business_appointments', tableName: 'business_appointments', snapshotVersion: 'demo-v1' }],
  metrics: [
    { id: 'total', label: 'Weekly Bookings', value: 78, delta: '+14% vs last wk', tone: 'sky' },
    { id: 'fill', label: 'Pilates Fill Rate', value: '86%', delta: '4-bed studio', tone: 'leaf' },
    { id: 'repeat', label: '30d Member Return', value: '74%', delta: 'Synthetic sample', tone: 'pollen' },
  ],
  sourceCitation: { label: 'Synthetic Demo Snapshot', relPath: 'vivian_club/template-v1' },
}

export const CLUB_REPORT_SPEC_ZH: ChartReportSpec = {
  ...CLUB_REPORT_SPEC_EN,
  title: 'Fioly Club · 各服务线周预约汇总（合成数据）',
  subtitle: '仅聚合经营记录 — 严禁读取会员一对一私聊内容',
  unit: '节',
  metrics: [
    { id: 'total', label: '本周总预约', value: 78, delta: '较上周 +14%', tone: 'sky' },
    { id: 'fill', label: '普拉提满班率', value: '86%', delta: '4 人小班制', tone: 'leaf' },
    { id: 'repeat', label: '30 日复购率', value: '74%', delta: '合成测试样本', tone: 'pollen' },
  ],
}

export const CLUB_REPORT_COLUMNS_EN: ChartTabularColumn[] = [
  { name: 'service', label: 'Service Line', type: 'VARCHAR' },
  { name: 'bookings', label: 'Bookings', type: 'INTEGER' },
  { name: 'fillRate', label: 'Fill Rate', type: 'VARCHAR' },
  { name: 'avgTicket', label: 'Avg Ticket', type: 'VARCHAR' },
]

export const CLUB_REPORT_COLUMNS_ZH: ChartTabularColumn[] = [
  { name: 'service', label: '服务线', type: 'VARCHAR' },
  { name: 'bookings', label: '预约节数', type: 'INTEGER' },
  { name: 'fillRate', label: '满班率', type: 'VARCHAR' },
  { name: 'avgTicket', label: '参考客单', type: 'VARCHAR' },
]

export const CLUB_REPORT_ROWS_EN: ChartTabularRow[] = [
  { service: 'Pilates & Yoga', bookings: 32, fillRate: '86%', avgTicket: '¥380' },
  { service: 'Botanical Care', bookings: 18, fillRate: '79%', avgTicket: '¥680' },
  { service: 'Member Academy', bookings: 12, fillRate: '92%', avgTicket: '¥299' },
  { service: 'Pet Care Lounge', bookings: 9, fillRate: '75%', avgTicket: '¥260' },
  { service: 'Private Styling', bookings: 7, fillRate: '88%', avgTicket: '¥880' },
]

export const CLUB_REPORT_ROWS_ZH: ChartTabularRow[] = [
  { service: '普拉提与形体', bookings: 32, fillRate: '86%', avgTicket: '¥380' },
  { service: '植萃护肤', bookings: 18, fillRate: '79%', avgTicket: '¥680' },
  { service: '成长美学沙龙', bookings: 12, fillRate: '92%', avgTicket: '¥299' },
  { service: '伴侣宠物护理', bookings: 9, fillRate: '75%', avgTicket: '¥260' },
  { service: '珠宝与私享穿搭', bookings: 7, fillRate: '88%', avgTicket: '¥880' },
]
