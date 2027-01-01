import { describe, expect, test } from 'vitest'
import {
  applyVoiceDisambiguation,
  buildPrivacySpokenSummary,
  disambiguateVoiceIntent,
} from './voice-disambiguation'

const CRM_CONTEXT = {
  members: [
    { memberId: 'M-101', name: '林欣', tier: 'VIP', accountId: null },
    { memberId: 'M-102', name: '林心', tier: 'gold', accountId: 'acc-102' },
    { memberId: 'M-103', name: '苏晴', tier: 'VIP', accountId: null },
  ],
  employees: [
    { employeeId: 'E-001', name: '张教练', role: 'coach' },
    { employeeId: 'E-002', name: '陈晨', role: 'consultant' },
    { employeeId: 'E-003', name: '陈辰', role: 'coach' },
  ],
  services: [
    { serviceId: 'S-001', name: '普拉提', nameEn: 'Pilates' },
    { serviceId: 'S-002', name: '美容护肤', nameEn: 'Skincare' },
  ],
}

describe('disambiguateVoiceIntent', () => {
  test('detects Chinese homophone member ambiguity (林欣 / 林心) and vague relative date (明天下午)', () => {
    const result = disambiguateVoiceIntent('给林欣预约明天下午的普拉提', CRM_CONTEXT)

    expect(result.ambiguous).toBe(true)
    expect(result.entityDisambiguations).toHaveLength(1)
    expect(result.entityDisambiguations[0]!.query).toBe('林欣')
    expect(result.entityDisambiguations[0]!.candidates.map((c) => c.name)).toEqual(['林欣', '林心'])
    expect(result.entityDisambiguations[0]!.candidates[0]!.matchReason).toBe('exact')
    expect(result.entityDisambiguations[0]!.candidates[1]!.matchReason).toBe('homophone')

    expect(result.dateDisambiguations).toEqual([
      {
        phrase: '明天下午',
        slots: ['明天 14:00', '明天 15:30', '明天 17:00'],
      },
    ])
    expect(result.resolvedEntities.map((e) => e.name)).toContain('普拉提')

    const applied = applyVoiceDisambiguation(result.transcript, {
      entities: { 林欣: result.entityDisambiguations[0]!.candidates[1]! },
      dates: { 明天下午: '明天 15:30' },
    })
    expect(applied.text).toBe('给林心预约明天 15:30的普拉提')
    expect(applied.selectedEntities[0]!.id).toBe('M-102')
  })

  test('does not flag ambiguity when entity is unique and clock time is explicit', () => {
    const result = disambiguateVoiceIntent('给苏晴预约明天下午 3 点普拉提', CRM_CONTEXT)

    expect(result.ambiguous).toBe(false)
    expect(result.entityDisambiguations).toHaveLength(0)
    expect(result.dateDisambiguations).toHaveLength(0)
    expect(result.resolvedEntities.map((e) => e.name)).toEqual(expect.arrayContaining(['苏晴', '普拉提']))
  })

  test('detects staff homophones (陈晨 / 陈辰) and English ambiguous date', () => {
    const result = disambiguateVoiceIntent('Assign 陈晨 for tomorrow afternoon', CRM_CONTEXT)

    expect(result.ambiguous).toBe(true)
    expect(result.entityDisambiguations[0]!.candidates.map((c) => c.name)).toEqual(['陈晨', '陈辰'])
    expect(result.dateDisambiguations[0]!.slots).toEqual([
      'Tomorrow 14:00',
      'Tomorrow 15:30',
      'Tomorrow 17:00',
    ])
  })
})

describe('buildPrivacySpokenSummary', () => {
  test('strips Markdown, redacts Chinese phone numbers, emails, and internal IDs, and trims to <= 160 chars', () => {
    const raw = [
      '## 会员续费审批提示',
      '- 会员 **林欣** (`mem_982341a`) 手机号 13800138000，邮箱 linxin@vivian.club。',
      '- 待确认审批单 `apr_884210xz` 涉及 3 节私教课程调整，请查看 [详情页](https://vivian.club/approvals)。',
      '```sql\nSELECT * FROM business_members;\n```',
      '补充说明：'.padEnd(200, '请现场轻声核对隐私条款并仅在审批卡中点击确认。'),
    ].join('\n')

    const summary = buildPrivacySpokenSummary(raw)

    expect(summary.length).toBeLessThanOrEqual(160)
    expect(summary).toContain('138****8000')
    expect(summary).not.toContain('13800138000')
    expect(summary).not.toContain('linxin@vivian.club')
    expect(summary).not.toContain('mem_982341a')
    expect(summary).not.toContain('mem982341a')
    expect(summary).not.toContain('apr_884210xz')
    expect(summary).not.toContain('apr884210xz')
    expect(summary).toContain('[编号已脱敏]')
    expect(summary).not.toContain('##')
    expect(summary).not.toContain('**林欣**')
    expect(summary).not.toContain('SELECT * FROM')
    expect(summary.endsWith('…')).toBe(true)
  })

  test('supports opting out of PII redaction when maskPii is false', () => {
    const summary = buildPrivacySpokenSummary('**通知**：联系电话 13912345678', { maskPii: false })
    expect(summary).toBe('通知：联系电话 13912345678')
  })
})
