import { useMemo, useState } from 'react'
import { Button, Modal } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'
import { FiolyDataTable, type FiolyColumn } from '@vb/ui/DataTable.tsx'
import { Checklist, type Rename } from '@vb/light-apps/space-checklist.tsx'
import { KnowledgeCenter, type KnowledgeDocument } from '@vb/web/KnowledgeCenter.tsx'
import { ChartReportView } from '@vb/artifacts-adapter/ChartReportView.tsx'
import type { SpaceItem, SpaceItemChange } from '@vb/contracts/spaces.ts'
import type { Detail } from '@vb/light-apps/space-shared.tsx'
import {
  CLUB_KNOWLEDGE_DOCS,
  CLUB_MEMBERS,
  CLUB_REPORT_COLUMNS_EN,
  CLUB_REPORT_COLUMNS_ZH,
  CLUB_REPORT_ROWS_EN,
  CLUB_REPORT_ROWS_ZH,
  CLUB_REPORT_SPEC_EN,
  CLUB_REPORT_SPEC_ZH,
  CLUB_SERVICES,
  INITIAL_CLUB_BOOKINGS,
  INITIAL_PRACTICE_ITEMS_EN,
  INITIAL_PRACTICE_ITEMS_ZH,
  type ClubBooking,
  type ClubMemberRow,
  type ClubRole,
} from '../../demos/fixtures/d4-club.ts'

export interface D4FiolyClubIslandProps {
  locale: 'en' | 'zh-CN'
}

function applySpaceChange(items: SpaceItem[], change: SpaceItemChange): SpaceItem[] {
  if (change.op === 'add') return [...items, change.item]
  if (change.op === 'check') return items.map((i) => (i.id === change.itemId ? { ...i, checked: change.checked } : i))
  if (change.op === 'rename') return items.map((i) => (i.id === change.itemId ? { ...i, text: change.text } : i))
  if (change.op === 'remove') return items.filter((i) => i.id !== change.itemId)
  return items
}

export function D4FiolyClubIsland({ locale }: D4FiolyClubIslandProps) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'

  const [role, setRole] = useState<ClubRole>('member')
  const [bookings, setBookings] = useState<ClubBooking[]>([...INITIAL_CLUB_BOOKINGS])
  const [practiceItems, setPracticeItems] = useState<SpaceItem[]>(
    zh ? INITIAL_PRACTICE_ITEMS_ZH : INITIAL_PRACTICE_ITEMS_EN,
  )
  const [docs, setDocs] = useState<KnowledgeDocument[]>(CLUB_KNOWLEDGE_DOCS)
  const [rename, setRename] = useState<Rename | undefined>(undefined)
  const [coachNote, setCoachNote] = useState(
    zh
      ? '核心稳态明显进步，周四课前建议增加 5 分钟肩胛下沉热身。'
      : 'Strong core stability progress — add 5 min scapular glide warm-up before Thursday.',
  )
  const [approvalOpen, setApprovalOpen] = useState(false)
  const [approvalConfirmed, setApprovalConfirmed] = useState(false)
  const [adminTab, setAdminTab] = useState<'analytics' | 'members' | 'knowledge'>('analytics')
  const [notice, setNotice] = useState<string | null>(null)

  function requestPilatesBooking(serviceId: string) {
    const svc = CLUB_SERVICES.find((s) => s.id === serviceId) ?? CLUB_SERVICES[0]
    const next: ClubBooking = {
      id: `bk-${Date.now().toString(36).slice(-4)}`,
      memberNameEn: 'Lin Mei (Synthetic)',
      memberNameZh: '林梅（合成会员）',
      memberTier: 'gold',
      serviceId: svc.id,
      serviceNameEn: svc.nameEn,
      serviceNameZh: svc.nameZh,
      coachNameEn: svc.coachNameEn,
      coachNameZh: svc.coachNameZh,
      slotTime: svc.slotTime,
      status: 'pending',
      memberNoteEn: 'Booked via brand app — please adapt pace for neck comfort.',
      memberNoteZh: '通过品牌 App 提交预约——希望动作节奏轻缓护颈。',
    }
    setBookings((prev) => [next, ...prev])
    setNotice(
      zh
        ? `已提交「${svc.nameZh}」模拟预约申请！现在可切换到「教练视角」完成审批并布置练习。`
        : `Submitted simulated booking for “${svc.nameEn}”. Switch to Coach view to approve and assign practice.`,
    )
  }

  function approveBooking(id: string) {
    setBookings((prev) =>
      prev.map((b) =>
        b.id === id
          ? {
              ...b,
              status: 'approved',
              coachFeedbackEn: coachNote,
              coachFeedbackZh: coachNote,
            }
          : b,
      ),
    )
    setPracticeItems((prev) => [
      ...prev,
      {
        id: `p-coach-${Date.now().toString(36).slice(-4)}`,
        text: zh
          ? '教练新布置 · 5 分钟肩胛下沉与核心呼气练习（示意）'
          : 'Assigned by Coach Lin · 5 min scapular glide & core exhale drill',
        checked: false,
      },
    ])
    setNotice(
      zh
        ? '教练已确认预约并写入共享练习清单——切回「会员视角」即可立即看到进度与反馈。'
        : 'Coach approved booking and pushed a new drill into the shared practice app — switch back to Member view to inspect.',
    )
  }

  function resetClubDemo() {
    setBookings([...INITIAL_CLUB_BOOKINGS])
    setPracticeItems(zh ? INITIAL_PRACTICE_ITEMS_ZH : INITIAL_PRACTICE_ITEMS_EN)
    setDocs(CLUB_KNOWLEDGE_DOCS)
    setApprovalConfirmed(false)
    setApprovalOpen(false)
    setNotice(null)
    setRole('member')
  }

  const practiceDetail = useMemo(
    () =>
      ({
        id: 'club-pilates-practice',
        title: zh ? '普拉提共享练习清单' : 'Shared Pilates Practice App',
        role: 'editor',
        kind: 'checklist',
        version: 1,
      }) as unknown as Detail,
    [zh],
  )

  const memberColumns = useMemo<FiolyColumn<ClubMemberRow>[]>(
    () => [
      {
        id: 'name',
        label: zh ? '会员（合成）' : 'Member (Synthetic)',
        sortable: true,
        render: (row) => (
          <div className="fioly-dt-cell-stack">
            <span className="fioly-dt-cell-primary">{zh ? row.nameZh : row.nameEn}</span>
            <span className="fioly-dt-cell-sub">{row.tier.toUpperCase()}</span>
          </div>
        ),
        sortValue: (row) => (zh ? row.nameZh : row.nameEn),
      },
      {
        id: 'coach',
        label: zh ? '主责教练 / 顾问' : 'Assigned Coach',
        sortable: true,
        render: (row) => <span>{zh ? row.coachZh : row.coachEn}</span>,
        sortValue: (row) => (zh ? row.coachZh : row.coachEn),
      },
      {
        id: 'sessions',
        label: zh ? '本月到访' : 'Sessions / mo',
        sortable: true,
        render: (row) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{row.sessionsThisMonth}</span>,
        sortValue: (row) => row.sessionsThisMonth,
      },
    ],
    [zh],
  )

  const roleDocs = useMemo(() => {
    if (role === 'member') return docs.filter((d) => d.visibility === 'member_published')
    if (role === 'coach') return docs.filter((d) => d.visibility === 'member_published' || d.visibility === 'staff_published')
    return docs
  }, [docs, role])

  const pendingForCoach = bookings.filter((b) => b.status === 'pending')

  return (
    <div className="demo-shell" data-air="" data-demo-id="D4">
      <div className="demo-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span className="site-badge" data-status="simulated">
            {zh ? '虚构案例 · 合成数据' : 'Fictional showcase · Synthetic data'}
          </span>
          <span className="site-badge" data-status="preview">
            {zh ? '动态经营 SaaS · 开发预览 (#7)' : 'Dynamic Business SaaS · Roadmap Preview (#7)'}
          </span>
        </div>
        <Button variant="outline" onClick={resetClubDemo}>
          {zh ? '重置俱乐部演示' : 'Reset club demo'}
        </Button>
      </div>

      {/* Role Switcher Bar */}
      <div
        role="tablist"
        aria-label={zh ? '切换俱乐部角色视角' : 'Switch Fioly Club role perspective'}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '8px',
          padding: '16px 24px',
          borderBottom: '1px solid var(--air-hair)',
          background: 'var(--air-paper)',
        }}
      >
        {(
          [
            { id: 'member', en: '1. Member · Lin Mei', zh: '1. 会员视角 · 林梅' },
            { id: 'coach', en: `2. Coach · Coach Lin${pendingForCoach.length ? ` (${pendingForCoach.length})` : ''}`, zh: `2. 教练视角 · 林教练${pendingForCoach.length ? ` (${pendingForCoach.length})` : ''}` },
            { id: 'admin', en: '3. Club Director · Operations', zh: '3. 管理者视角 · 经营与审批' },
          ] as const
        ).map((tab) => {
          const active = role === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setRole(tab.id)}
              className={active ? 'site-btn-primary' : 'site-btn-petal'}
              style={{ minHeight: '40px', padding: '0 16px', fontSize: '13.5px' }}
            >
              {zh ? tab.zh : tab.en}
            </button>
          )
        })}
      </div>

      {notice && (
        <div
          role="status"
          style={{
            padding: '12px 24px',
            background: 'rgba(79,174,134,0.12)',
            color: 'var(--site-leaf-text)',
            fontSize: '13.5px',
            borderBottom: '1px solid var(--air-hair)',
          }}
        >
          {notice}
        </div>
      )}

      {/* ROLE 1: MEMBER VIEW */}
      {role === 'member' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
          <div style={{ padding: '24px', borderInlineEnd: '1px solid var(--air-hair)', display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <h3 style={{ fontSize: '18px', fontWeight: 500, margin: '0 0 4px' }}>
                {zh ? '品牌会员专属服务目录（5 项示意模板）' : 'Brand Member Services (5-Service Template)'}
              </h3>
              <p style={{ margin: 0, fontSize: '13px', color: 'var(--site-ink-3)' }}>
                {zh
                  ? '价格、课表与等级均为合成示意，不构成医疗或健康建议。'
                  : 'Synthetic schedule, pricing, and illustrative levels — not medical advice.'}
              </p>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {CLUB_SERVICES.map((svc) => (
                <div
                  key={svc.id}
                  style={{
                    padding: '14px 16px',
                    borderRadius: '18px',
                    background: 'var(--air-paper)',
                    border: '1px solid var(--air-hair)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--site-sky-link)', fontWeight: 500 }}>
                      {zh ? svc.deptZh : svc.deptEn} · {svc.slotTime}
                    </div>
                    <div style={{ fontWeight: 500, fontSize: '15px', color: 'var(--air-ink)' }}>
                      {zh ? svc.nameZh : svc.nameEn}
                    </div>
                    <div style={{ fontSize: '12.5px', color: 'var(--site-ink-3)' }}>
                      {zh ? svc.coachNameZh : svc.coachNameEn} · {svc.durationMin} min · {svc.priceLabel}
                    </div>
                  </div>
                  <Button variant="primary" onClick={() => requestPilatesBooking(svc.id)}>
                    {zh ? '模拟预约' : 'Request'}
                  </Button>
                </div>
              ))}
            </div>

            <div
              style={{
                padding: '14px 16px',
                borderRadius: '16px',
                background: 'var(--air-cloud)',
                fontSize: '13px',
                color: 'var(--air-ink-2)',
              }}
            >
              <strong>{zh ? '私人对话隔离：' : 'Private 1:1 thread: '}</strong>
              {zh
                ? '林梅与 Fio 的私人咨询仅本人可见，切换至「管理者视角」可验证后台绝不可读取。'
                : 'Lin Mei’s private 1:1 thread with Fio stays private to her — switch to Club Director to verify it is never exposed.'}
            </div>
          </div>

          <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div>
              <h3 style={{ fontSize: '17px', fontWeight: 500, margin: '0 0 10px' }}>
                {zh ? '我的预约与教练反馈' : 'My Bookings & Coach Feedback'}
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {bookings.slice(0, 3).map((b) => (
                  <div
                    key={b.id}
                    style={{
                      padding: '12px 14px',
                      borderRadius: '16px',
                      border: '1px solid var(--air-hair)',
                      background: '#FFFFFF',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <strong style={{ fontWeight: 500, fontSize: '14.5px' }}>
                        {zh ? b.serviceNameZh : b.serviceNameEn}
                      </strong>
                      <span
                        className="site-badge"
                        data-status={b.status === 'approved' || b.status === 'completed' ? 'verified' : 'preview'}
                      >
                        {b.status === 'pending'
                          ? zh ? '待教练确认' : 'Pending coach'
                          : b.status === 'approved'
                            ? zh ? '教练已确认' : 'Confirmed'
                            : zh ? '已完成' : 'Completed'}
                      </span>
                    </div>
                    <div style={{ fontSize: '12.5px', color: 'var(--site-ink-3)', marginTop: '4px' }}>
                      {zh ? b.coachNameZh : b.coachNameEn} · {b.slotTime}
                    </div>
                    {(b.coachFeedbackEn || b.coachFeedbackZh) && (
                      <p style={{ margin: '8px 0 0', fontSize: '13.5px', color: 'var(--site-leaf-text)' }}>
                        {zh ? `教练反馈：${b.coachFeedbackZh}` : `Coach feedback: ${b.coachFeedbackEn}`}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h3 style={{ fontSize: '17px', fontWeight: 500, margin: '0 0 8px' }}>
                {zh ? '教练共享练习小应用（实时双向同步）' : 'Shared Practice Mini-App (Live Two-Way Sync)'}
              </h3>
              <Checklist
                detail={practiceDetail}
                items={practiceItems}
                disabled={false}
                rename={rename}
                setRename={setRename}
                change={(_base, change) => setPracticeItems((prev) => applySpaceChange(prev, change))}
              />
            </div>
          </div>
        </div>
      )}

      {/* ROLE 2: COACH VIEW */}
      {role === 'coach' && (
        <div style={{ padding: '24px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', gap: '24px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <h3 style={{ fontSize: '18px', fontWeight: 500, margin: 0 }}>
              {zh ? '已授权分派给我的预约请求' : 'Member Booking Requests Assigned to Coach Lin'}
            </h3>
            {pendingForCoach.length === 0 ? (
              <div style={{ padding: '18px', borderRadius: '16px', background: 'var(--air-paper)', fontSize: '14px', color: 'var(--air-ink-2)' }}>
                {zh
                  ? '暂无待审批预约。可在「会员视角」点击任意课程的「模拟预约」，或直接编辑右侧共享练习清单。'
                  : 'No pending requests right now. Book a session in Member view to test the approval loop, or edit the shared practice app on the right.'}
              </div>
            ) : (
              pendingForCoach.map((b) => (
                <div
                  key={b.id}
                  style={{
                    padding: '16px',
                    borderRadius: '18px',
                    background: 'rgba(230,240,254,0.42)',
                    border: '1px solid var(--air-sky-300)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ fontWeight: 500, fontSize: '15px' }}>
                    {zh ? `${b.memberNameZh} · ${b.serviceNameZh}` : `${b.memberNameEn} · ${b.serviceNameEn}`}
                  </div>
                  <div style={{ fontSize: '13px', color: 'var(--air-ink-2)' }}>
                    {b.slotTime} · {zh ? b.memberNoteZh : b.memberNoteEn}
                  </div>
                  <label style={{ fontSize: '12.5px', color: 'var(--site-ink-3)' }}>
                    {zh ? '课前/课后反馈（将同步至会员视图）' : 'Coach feedback (synced to Member view)'}
                    <input
                      type="text"
                      value={coachNote}
                      onChange={(e) => setCoachNote(e.target.value)}
                      data-slot="input"
                      style={{ marginTop: '6px' }}
                    />
                  </label>
                  <div>
                    <Button variant="primary" onClick={() => approveBooking(b.id)}>
                      {zh ? '确认预约并布置新练习' : 'Approve & assign practice drill'}
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <h3 style={{ fontSize: '18px', fontWeight: 500, margin: 0 }}>
              {zh ? '教练可用知识库（仅限 member + staff 可见）' : 'Coach Knowledge Base (Member + Staff Scopes Only)'}
            </h3>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--site-ink-3)' }}>
              {zh
                ? '管理员私密财务文档（owner_private）已被权限过滤，教练不可见。'
                : 'Owner-private financial docs (owner_private) are filtered out by visibility ACL.'}
            </p>
            <KnowledgeCenter
              documents={roleDocs}
              canPublish={false}
            />
          </div>
        </div>
      )}

      {/* ROLE 3: ADMIN / DIRECTOR VIEW */}
      {role === 'admin' && (
        <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Explicit non-bypassable Privacy Boundary Card */}
          <div
            style={{
              padding: '14px 18px',
              borderRadius: '18px',
              background: 'var(--air-cloud)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div style={{ fontSize: '13.5px', color: 'var(--air-ink-2)', maxWidth: '720px' }}>
              <strong style={{ color: 'var(--air-ink)' }}>
                {zh ? '协议级隐私边界（Chat::permitted）：' : 'Protocol Privacy Boundary (Chat::permitted): '}
              </strong>
              {zh
                ? '管理者只能查看授权的业务聚合报表、服务排期与公开/内部知识库；会员与 Fio 或教练的一对一私人聊天默认不可读取。'
                : 'Directors only see authorized business records, aggregate metrics, and scoped knowledge bases. Private 1:1 member chats are unreadable by protocol.'}
            </div>
            <Button variant="primary" onClick={() => setApprovalOpen(true)}>
              {approvalConfirmed
                ? zh ? 'CSCAP R2 批量指派已批准' : 'CSCAP R2 Batch Approved'
                : zh ? '预览 Agent R2 批量指派审批' : 'Preview Agent R2 Approval'}
            </Button>
          </div>

          {/* Admin Sub-tabs */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {(
              [
                { id: 'analytics', en: 'Analytics & Safe CSV Export', zh: '经营报表与安全 CSV 导出' },
                { id: 'members', en: 'Virtualized Member Table (@ui-sdk)', zh: '会员数据表（@ui-sdk）' },
                { id: 'knowledge', en: 'Enterprise Knowledge Base (CJK)', zh: '企业知识库与发布（CJK）' },
              ] as const
            ).map((tItem) => (
              <button
                key={tItem.id}
                type="button"
                onClick={() => setAdminTab(tItem.id)}
                className="site-badge"
                data-status={adminTab === tItem.id ? 'simulated' : 'planned'}
                style={{ border: 0, cursor: 'pointer', padding: '7px 14px', fontSize: '13px' }}
              >
                {zh ? tItem.zh : tItem.en}
              </button>
            ))}
          </div>

          {adminTab === 'analytics' && (
            <ChartReportView
              spec={zh ? CLUB_REPORT_SPEC_ZH : CLUB_REPORT_SPEC_EN}
              columns={zh ? CLUB_REPORT_COLUMNS_ZH : CLUB_REPORT_COLUMNS_EN}
              rows={zh ? CLUB_REPORT_ROWS_ZH : CLUB_REPORT_ROWS_EN}
              nowMs={1798761700000}
            />
          )}

          {adminTab === 'members' && (
            <FiolyDataTable
              label={zh ? 'Fioly Club 合成会员列表' : 'Fioly Club synthetic members'}
              rows={CLUB_MEMBERS}
              columns={memberColumns}
              getRowId={(r) => r.id}
              getRowLabel={(r) => (zh ? r.nameZh : r.nameEn)}
              getSearchText={(r) => `${r.nameEn} ${r.nameZh} ${r.coachEn} ${r.coachZh} ${r.tier}`}
              multiple={false}
              rowHeight={56}
              viewportHeight={300}
              searchPlaceholder={zh ? '搜索会员或教练…' : 'Filter members or coaches…'}
            />
          )}

          {adminTab === 'knowledge' && (
            <KnowledgeCenter
              documents={roleDocs}
              canPublish={true}
              onConfirmPublish={(doc, targetVisibility) => {
                setDocs((prev) =>
                  prev.map((d) =>
                    d.fileId === doc.fileId ? { ...d, visibility: targetVisibility, status: 'published' } : d,
                  ),
                )
              }}
              onWithdraw={(doc) => {
                setDocs((prev) =>
                  prev.map((d) => (d.fileId === doc.fileId ? { ...d, status: 'withdrawn' } : d)),
                )
              }}
            />
          )}

          {approvalOpen && (
            <Modal
              title={zh ? 'CSCAP 高风险命令审批（模拟预览）' : 'CSCAP Risk-Tier R2 Approval (Preview)'}
              onClose={() => setApprovalOpen(false)}
            >
              <p style={{ marginTop: 0, fontSize: '14px', color: 'var(--air-ink-2)', lineHeight: 1.65 }}>
                {zh
                  ? 'Agent 提案：将 2 位待跟进会员批量指派给林教练（命令：member.batch_assign，风险等级 R2）。写库前须经人类确认 Diff 摘要。'
                  : 'Agent proposal: batch-assign 2 follow-up members to Coach Lin (command: member.batch_assign, Risk Tier R2). Human confirmation of the sealed diff is required before execution.'}
              </p>
              <div style={{ padding: '12px', borderRadius: '14px', background: 'var(--air-cloud)', fontSize: '13px', fontFamily: 'var(--site-mono)' }}>
                + ownerEmployeeId: emp_coach_lin (2 synthetic rows)<br />
                - privateChatsAccessed: 0 (protocol-enforced)
              </div>
              <div className="vb-actions">
                <Button variant="outline" onClick={() => setApprovalOpen(false)}>
                  {zh ? '取消' : 'Cancel'}
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    setApprovalConfirmed(true)
                    setApprovalOpen(false)
                    setNotice(
                      zh
                        ? '已确认模拟 CSCAP 审批（仅在前端演示状态记录，无真实写库）。'
                        : 'Confirmed simulated CSCAP approval (demo state only — no backend write).',
                    )
                  }}
                >
                  {zh ? '批准模拟提案' : 'Approve simulated proposal'}
                </Button>
              </div>
            </Modal>
          )}
        </div>
      )}
    </div>
  )
}
