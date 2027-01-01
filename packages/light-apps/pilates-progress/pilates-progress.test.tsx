// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { setLocale } from '../../ui/i18n'
import {
  PilatesProgressApp,
  createMemoryPilatesStore,
  detectThreeWayConflict,
  filterMemberVisibleRecords,
  resolveThreeWayMerge,
  type PilatesMemberOption,
  type PilatesProgressRecord,
} from './index'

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

const agent = createAgent()

afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  vi.restoreAllMocks()
})

const MEMBERS: PilatesMemberOption[] = [
  { memberId: 'M-UNBOUND-1', name: '林欣', accountId: null, tier: 'VIP', status: 'active' },
  { memberId: 'M-BOUND-2', name: '苏晴', accountId: 'acc-suqing', tier: 'gold', status: 'active' },
]

const SEEDED_RECORDS: PilatesProgressRecord[] = [
  {
    recordId: 'pil_001',
    subjectId: 'M-UNBOUND-1',
    sessionDate: '2026-12-28',
    postureScore: 78,
    coreEnduranceSec: 65,
    flexibilityScore: 74,
    focusArea: 'core',
    coachNotes: '初始核心评估完成，肩胛稳定尚可',
    memberFeedback: '',
    nextGoal: '平板支撑突破 90 秒',
    photoFileRef: null,
    revision: 1,
    updatedAt: 1766880000000,
  },
  {
    recordId: 'pil_002',
    subjectId: 'M-BOUND-2',
    sessionDate: '2026-12-29',
    postureScore: 91,
    coreEnduranceSec: 110,
    flexibilityScore: 88,
    focusArea: 'spine',
    coachNotes: '苏晴专属敏感私教备注-禁止跨会员泄露',
    memberFeedback: '脊柱拉伸很舒服',
    nextGoal: '天鹅式控制强化',
    photoFileRef: null,
    revision: 1,
    updatedAt: 1766966400000,
  },
]

describe('PilatesProgress bidirectional Coach/Member Mini-App', () => {
  test('logs a training session with photo FileRef for an unbound member (accountId = null)', async () => {
    const user = userEvent.setup()
    const store = createMemoryPilatesStore(SEEDED_RECORDS)
    const onToast = vi.fn()

    render(<PilatesProgressApp members={MEMBERS} store={store} onToast={onToast} />)

    await screen.findByText('未绑账号建档 (accountId = null)')
    await screen.findByText('初始核心评估完成，肩胛稳定尚可')

    await user.click(screen.getByRole('button', { name: '录入普拉提训练记录' }))
    await user.clear(screen.getByLabelText('体态评分 (1-100)'))
    await user.type(screen.getByLabelText('体态评分 (1-100)'), '88')
    await user.clear(screen.getByLabelText('核心耐力 (秒)'))
    await user.type(screen.getByLabelText('核心耐力 (秒)'), '95')
    await user.type(screen.getByLabelText('下阶段训练目标'), '骨盆中立位单腿稳定')
    await user.type(screen.getByLabelText('教练评估与备注'), '核心发力明显提升')
    await user.type(screen.getByLabelText('体态进度照片 FileRef 文件名'), 'linxin-side-2027.jpg')
    await user.click(screen.getByRole('button', { name: '保存训练记录' }))

    await screen.findByText(/核心发力明显提升/)
    expect(screen.getByText(/FileRef: linxin-side-2027\.jpg/)).toBeTruthy()
    const created = store.getAll().find((item) => item.coachNotes === '核心发力明显提升')
    expect(created).toMatchObject({
      subjectId: 'M-UNBOUND-1',
      postureScore: 88,
      coreEnduranceSec: 95,
      photoFileRef: expect.objectContaining({ name: 'linxin-side-2027.jpg' }),
    })
  })

  test('queues offline drafts and resolves 3-way merge conflicts field-by-field cleanly', async () => {
    const user = userEvent.setup()
    const store = createMemoryPilatesStore(SEEDED_RECORDS)

    render(<PilatesProgressApp members={MEMBERS} store={store} />)
    await screen.findByText('初始核心评估完成，肩胛稳定尚可')

    // Enable offline mode and edit record pil_001 locally.
    await user.click(screen.getByRole('switch', { name: '离线草稿模式' }))
    await user.click(screen.getByRole('button', { name: '编辑训练记录 pil_001' }))
    await user.clear(screen.getByLabelText('教练评估与备注'))
    await user.type(screen.getByLabelText('教练评估与备注'), '本地离线教练笔记：腰椎减压良好')
    await user.clear(screen.getByLabelText('下阶段训练目标'))
    await user.type(screen.getByLabelText('下阶段训练目标'), '本地离线目标：呼吸配合')
    await user.click(screen.getByRole('button', { name: '暂存至离线草稿' }))

    await screen.findByText('待同步离线草稿：1 条')

    // Simulate concurrent server update on the same record (overlapping coachNotes + non-overlapping postureScore).
    store.applyServerMutation('pil_001', {
      coachNotes: '服务端新笔记：已调整弹簧阻力',
      nextGoal: '服务端新目标：核心稳定 105 秒',
      postureScore: 86,
    })

    // Reconnect online and sync -> triggers 3-way conflict resolution dialog!
    await user.click(screen.getByRole('switch', { name: '离线草稿模式' }))
    await user.click(screen.getByRole('button', { name: '同步离线草稿' }))

    await screen.findByText('三方合并冲突解决（Base / Local / Server）')
    expect(screen.getByText('本地离线教练笔记：腰椎减压良好')).toBeTruthy()
    expect(screen.getByText('服务端新笔记：已调整弹簧阻力')).toBeTruthy()

    // Choose server for nextGoal while keeping local for coachNotes -> field-by-field merge!
    const nextGoalSelect = screen.getByRole('combobox', { name: '字段合并选择 下阶段目标' })
    await user.click(nextGoalSelect)
    await user.click(await screen.findByRole('option', { name: '采用服务端版本' }))

    await user.click(screen.getByRole('button', { name: '按逐字段选择合并' }))

    await waitFor(() => expect(screen.queryByText('三方合并冲突解决（Base / Local / Server）')).toBeNull())
    const merged = store.getAll().find((item) => item.recordId === 'pil_001')!
    expect(merged.revision).toBe(3)
    expect(merged.coachNotes).toBe('本地离线教练笔记：腰椎减压良好')
    expect(merged.nextGoal).toBe('服务端新目标：核心稳定 105 秒')
    expect(merged.postureScore).toBe(86)
  })

  test('enforces strict subjectId isolation in Member Mode, allows self check-in, and blocks immediately on access revocation', async () => {
    const user = userEvent.setup()
    const store = createMemoryPilatesStore(SEEDED_RECORDS)

    const view = render(
      <PilatesProgressApp
        members={MEMBERS}
        store={store}
        initialPerspective="member"
        initialMemberId="M-UNBOUND-1"
      />,
    )

    // Member M-UNBOUND-1 sees only pil_001 and ZERO records from M-BOUND-2!
    await screen.findByTestId('member-record-pil_001')
    expect(screen.queryByTestId('member-record-pil_002')).toBeNull()
    expect(screen.queryByText(/苏晴专属敏感私教备注/)).toBeNull()
    expect(screen.getByRole('img', { name: '普拉提体态与柔韧趋势图' })).toBeTruthy()

    // Member submits self check-in feedback cleanly.
    await user.type(screen.getByLabelText('会员课后自评反馈'), '课后腰部非常轻松，明天继续练习')
    await user.click(screen.getByRole('button', { name: '提交课后自评打卡' }))

    await screen.findByText(/课后腰部非常轻松，明天继续练习/)
    expect(store.getAll().find((r) => r.recordId === 'pil_001')?.memberFeedback).toBe(
      '课后腰部非常轻松，明天继续练习',
    )

    // Access revocation immediately removes all member records and shows explicit revoked banner!
    view.rerender(
      <PilatesProgressApp
        members={MEMBERS}
        store={store}
        initialPerspective="member"
        initialMemberId="M-UNBOUND-1"
        accessRevoked
      />,
    )
    expect(screen.getByTestId('pilates-access-revoked')).toBeTruthy()
    expect(screen.queryByTestId('member-record-pil_001')).toBeNull()
    expect(filterMemberVisibleRecords(SEEDED_RECORDS, 'M-UNBOUND-1', true)).toEqual([])
  })

  test('pure 3-way conflict helpers merge non-overlapping fields and keep choices deterministic', () => {
    const base = SEEDED_RECORDS[0]!
    const server: PilatesProgressRecord = {
      ...base,
      postureScore: 85,
      coachNotes: 'Server note',
      revision: 2,
    }
    const local = {
      ...base,
      flexibilityScore: 90,
      coachNotes: 'Local note',
    }
    const detected = detectThreeWayConflict(base, local, server)
    expect(detected.hasConflict).toBe(true)
    expect(detected.conflictingFields).toEqual(['coachNotes'])
    expect(detected.autoMerged.postureScore).toBe(85)
    expect(detected.autoMerged.flexibilityScore).toBe(90)

    const resolved = resolveThreeWayMerge(
      { recordId: base.recordId, base, local, server, ...detected },
      'field_by_field',
      { coachNotes: 'local' },
    )
    expect(resolved.postureScore).toBe(85)
    expect(resolved.flexibilityScore).toBe(90)
    expect(resolved.coachNotes).toBe('Local note')
  })

  test('passes @ui-sdk createAgent accessibility audit and semantic actions', async () => {
    const store = createMemoryPilatesStore(SEEDED_RECORDS)
    render(<PilatesProgressApp members={MEMBERS} store={store} />)
    await screen.findByText('初始核心评估完成，肩胛稳定尚可')

    const visible = agent
      .snapshot()
      .filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of visible) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy()
    }
    const labels = visible.map((entry) => entry.label)
    for (const required of ['离线草稿模式', '撤销会员访问授权', '当前档案会员（subjectId）', '录入普拉提训练记录']) {
      expect(labels, `${required} missing from snapshot`).toContain(required)
    }

    const res = await agent.act({
      steps: [
        { ref: '普拉提视角切换', action: 'setValue', args: ['会员视图'] },
        { ref: '会员课后自评反馈', action: 'setValue', args: ['Agent 辅助填写自评'] },
      ],
    })
    expect(res.ok, res.error?.message).toBe(true)
    expect(screen.getByLabelText<HTMLTextAreaElement>('会员课后自评反馈').value).toBe('Agent 辅助填写自评')
  })
})
