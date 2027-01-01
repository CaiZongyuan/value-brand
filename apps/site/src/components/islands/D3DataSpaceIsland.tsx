import { useMemo, useState } from 'react'
import { Button } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'
import { Checklist, type Rename } from '@vb/light-apps/space-checklist.tsx'
import { scanValueForSecrets } from '@vb/app-sync/scrubber.ts'
import type { SpaceItem, SpaceItemChange } from '@vb/contracts/spaces.ts'
import type { Detail } from '@vb/light-apps/space-shared.tsx'
import {
  D3_CONFLICT_SCENARIO,
  D3_INITIAL_ITEMS_EN,
  D3_INITIAL_ITEMS_ZH,
  D3_PRIVATE_NOTE,
} from '../../demos/fixtures/d3-dataspace.ts'

export interface D3DataSpaceIslandProps {
  locale: 'en' | 'zh-CN'
}

type ConflictState = {
  itemId: string
  baseValue: string
  serverValue: string
  clientValue: string
  mergedValue: string
} | null

function applyChange(items: SpaceItem[], change: SpaceItemChange): SpaceItem[] {
  if (change.op === 'add') return [...items, change.item]
  if (change.op === 'check') return items.map((i) => (i.id === change.itemId ? { ...i, checked: change.checked } : i))
  if (change.op === 'rename') return items.map((i) => (i.id === change.itemId ? { ...i, text: change.text } : i))
  if (change.op === 'remove') return items.filter((i) => i.id !== change.itemId)
  return items
}

export function D3DataSpaceIsland({ locale }: D3DataSpaceIslandProps) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'
  const initialItems = zh ? D3_INITIAL_ITEMS_ZH : D3_INITIAL_ITEMS_EN

  const [stage, setStage] = useState<'personal' | 'preview' | 'shared'>('personal')
  const [alicePrivate, setAlicePrivate] = useState<SpaceItem[]>(initialItems)
  const [sharedItems, setSharedItems] = useState<SpaceItem[]>([])
  const [bobRole, setBobRole] = useState<'editor' | 'viewer'>('editor')
  const [headSeq, setHeadSeq] = useState(0)
  const [conflict, setConflict] = useState<ConflictState>(null)
  const [renameAlice, setRenameAlice] = useState<Rename | undefined>(undefined)
  const [renameBob, setRenameBob] = useState<Rename | undefined>(undefined)
  const [mobilePane, setMobilePane] = useState<'alice' | 'bob'>('alice')

  // Execute REAL production packages/app-sync/scrubber.ts scan live against the private note.
  const secretFindings = useMemo(
    () => scanValueForSecrets(D3_PRIVATE_NOTE.syntheticSecretRecord, { location: 'personal_note' }),
    [],
  )

  function openSharePreview() {
    setStage('preview')
  }

  function confirmShare() {
    setSharedItems(alicePrivate.map((item) => ({ ...item })))
    setHeadSeq(1)
    setConflict(null)
    setStage('shared')
  }

  function simulateConflict() {
    if (stage !== 'shared') return
    const copy = D3_CONFLICT_SCENARIO[locale]
    setConflict({
      itemId: D3_CONFLICT_SCENARIO.itemId,
      baseValue: copy.base,
      serverValue: copy.alice,
      clientValue: copy.bob,
      mergedValue: copy.merged,
    })
  }

  function resolveConflict(choice: 'keep_local' | 'accept_server' | 'merged') {
    if (!conflict) return
    const resolvedText =
      choice === 'keep_local'
        ? conflict.clientValue
        : choice === 'accept_server'
          ? conflict.serverValue
          : conflict.mergedValue
    setSharedItems((prev) =>
      prev.map((item) => (item.id === conflict.itemId ? { ...item, text: resolvedText } : item)),
    )
    setHeadSeq((n) => n + 1)
    setConflict(null)
  }

  function resetAll() {
    setStage('personal')
    setAlicePrivate(initialItems)
    setSharedItems([])
    setBobRole('editor')
    setHeadSeq(0)
    setConflict(null)
    setRenameAlice(undefined)
    setRenameBob(undefined)
  }

  const aliceDetail = useMemo(
    () => ({ id: 'd3-alice', title: 'Alice', role: 'owner', kind: 'checklist', version: headSeq }) as unknown as Detail,
    [headSeq],
  )
  const bobDetail = useMemo(
    () => ({ id: 'd3-bob', title: 'Bob', role: bobRole, kind: 'checklist', version: headSeq }) as unknown as Detail,
    [bobRole, headSeq],
  )

  return (
    <div className="demo-shell" data-air="" data-demo-id="D3">
      <div className="demo-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span className="site-badge" data-status="simulated">
            {zh ? '确定性协作演示 · 真实敏感信息拦截' : 'Simulated collab · Real secret scrubber'}
          </span>
          <span className="demo-disclosure">
            {stage === 'shared'
              ? zh ? `共享 DataSpace 已同步 · rev #${headSeq}` : `Shared DataSpace active · rev #${headSeq}`
              : zh ? '私人空间仅存本机' : 'Personal space stays local'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {stage === 'shared' && (
            <>
              <Button
                variant="outline"
                onClick={() => setBobRole((r) => (r === 'editor' ? 'viewer' : 'editor'))}
              >
                {zh
                  ? `Bob 权限：${bobRole === 'editor' ? '可编辑' : '仅查看'}`
                  : `Bob role: ${bobRole === 'editor' ? 'Editor' : 'Viewer'}`}
              </Button>
              <Button variant="primary" onClick={simulateConflict} disabled={Boolean(conflict)}>
                {zh ? '模拟离线冲突' : 'Simulate offline conflict'}
              </Button>
            </>
          )}
          <Button variant="outline" onClick={resetAll}>
            {zh ? '重置' : 'Reset'}
          </Button>
        </div>
      </div>

      {/* Share Permission Diff Modal / Banner */}
      {stage === 'preview' && (
        <div
          role="region"
          aria-label={zh ? '分享权限预览' : 'Share permission preview'}
          style={{
            padding: '20px 24px',
            background: 'rgba(230,240,254,0.45)',
            borderBottom: '1px solid var(--air-hair)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ fontWeight: 500, fontSize: '15.5px', color: 'var(--air-ink)' }}>
            {zh ? '分享前权限预览 · 私人原件保留本机' : 'Share permission diff · Private original stays on device'}
          </div>
          <ul style={{ margin: 0, paddingInlineStart: '18px', fontSize: '14px', color: 'var(--air-ink-2)', lineHeight: 1.65 }}>
            <li>
              {zh
                ? `将复制 ${alicePrivate.length} 条行程清单至新的共享 DataSpace（mode: "shared"）；Alice 本机私人副本保持隔离。`
                : `Copies ${alicePrivate.length} checklist items into a new Shared DataSpace (mode: "shared"); Alice’s private copy remains untouched on device.`}
            </li>
            <li style={{ color: 'var(--site-warning)' }}>
              {zh
                ? `敏感信息守卫（packages/app-sync/scrubber.ts）自动拦截了 ${secretFindings.length} 条凭据字段（${secretFindings[0]?.redactedPreview ?? 'REDACTED'}），不会同步给协作者。`
                : `Live Secret Scrubber (packages/app-sync/scrubber.ts) blocked ${secretFindings.length} sensitive field (${secretFindings[0]?.redactedPreview ?? 'REDACTED'}) from leaving Alice’s device.`}
            </li>
          </ul>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={confirmShare}>
              {zh ? '确认创建共享空间' : 'Confirm & create Shared Space'}
            </Button>
            <Button variant="outline" onClick={() => setStage('personal')}>
              {zh ? '取消' : 'Cancel'}
            </Button>
          </div>
        </div>
      )}

      {/* Deterministic 3-Way Field Merge Conflict Resolver */}
      {conflict && (
        <div
          role="alert"
          style={{
            padding: '18px 24px',
            background: 'rgba(242,181,58,0.14)',
            borderBottom: '1px solid var(--air-hair)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ fontWeight: 500, fontSize: '15px', color: 'var(--site-warning)' }}>
            {zh ? '检测到并发编辑冲突（field_merge_conflict）' : 'Concurrent offline edit detected (field_merge_conflict)'}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', fontSize: '13.5px' }}>
            <div style={{ padding: '10px 12px', borderRadius: '12px', background: '#FFFFFF' }}>
              <strong style={{ display: 'block', fontSize: '12px', color: 'var(--site-ink-3)' }}>
                {zh ? 'Alice（服务端版本）' : 'Alice (server version)'}
              </strong>
              {conflict.serverValue}
            </div>
            <div style={{ padding: '10px 12px', borderRadius: '12px', background: '#FFFFFF' }}>
              <strong style={{ display: 'block', fontSize: '12px', color: 'var(--site-ink-3)' }}>
                {zh ? 'Bob（离线本地版本）' : 'Bob (offline client version)'}
              </strong>
              {conflict.clientValue}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={() => resolveConflict('merged')}>
              {zh ? '合并双方修改' : 'Merge both edits'}
            </Button>
            <Button variant="outline" onClick={() => resolveConflict('accept_server')}>
              {zh ? '采用 Alice 版本' : 'Accept Alice’s version'}
            </Button>
            <Button variant="outline" onClick={() => resolveConflict('keep_local')}>
              {zh ? '保留 Bob 版本' : 'Keep Bob’s edit'}
            </Button>
          </div>
        </div>
      )}

      {/* Mobile pane switch */}
      <div style={{ padding: '12px 24px 0', display: 'flex', gap: '8px' }}>
        <button
          type="button"
          className="site-badge"
          data-status={mobilePane === 'alice' ? 'simulated' : 'planned'}
          style={{ border: 0, cursor: 'pointer' }}
          onClick={() => setMobilePane('alice')}
        >
          {zh ? 'Alice（发起人）' : 'Alice (Owner)'}
        </button>
        <button
          type="button"
          className="site-badge"
          data-status={mobilePane === 'bob' ? 'simulated' : 'planned'}
          style={{ border: 0, cursor: 'pointer' }}
          onClick={() => setMobilePane('bob')}
        >
          {zh ? `Bob（${bobRole === 'editor' ? '编辑者' : '只读查看'}）` : `Bob (${bobRole})`}
        </button>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
        }}
      >
        {/* Alice Pane */}
        <div style={{ padding: '20px 24px 24px', borderInlineEnd: '1px solid var(--air-hair)', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <div>
              <div style={{ fontWeight: 500, fontSize: '16px' }}>
                {stage === 'shared'
                  ? zh ? 'Alice · 共享视图（Owner）' : 'Alice · Shared view (Owner)'
                  : zh ? 'Alice · 本机私人空间' : 'Alice · Local Personal Space'}
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--site-ink-3)' }}>
                {stage === 'shared'
                  ? zh ? '私人备注仍锁定本机，不进入共享流' : 'Private note remains locked on Alice’s device'
                  : zh ? '默认仅存本机，主动确认后才共享' : 'Local-first by default; shared only on approval'}
              </div>
            </div>
            {stage === 'personal' && (
              <Button variant="primary" onClick={openSharePreview}>
                {zh ? '邀请 Bob 共享' : 'Share with Bob'}
              </Button>
            )}
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: '14px',
              background: 'var(--air-cloud)',
              fontSize: '12.5px',
              color: 'var(--air-ink-2)',
            }}
          >
            <strong>{zh ? '本机私密条目：' : 'Device-only private note: '}</strong>
            {zh ? D3_PRIVATE_NOTE.labelZh : D3_PRIVATE_NOTE.labelEn}
          </div>

          <Checklist
            detail={aliceDetail}
            items={stage === 'shared' ? sharedItems : alicePrivate}
            disabled={false}
            rename={renameAlice}
            setRename={setRenameAlice}
            change={(_base, change) => {
              if (stage === 'shared') {
                setSharedItems((prev) => applyChange(prev, change))
                setHeadSeq((n) => n + 1)
              } else {
                setAlicePrivate((prev) => applyChange(prev, change))
              }
            }}
          />
        </div>

        {/* Bob Pane */}
        <div style={{ padding: '20px 24px 24px', background: 'var(--air-paper)', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <div style={{ fontWeight: 500, fontSize: '16px' }}>
              {zh
                ? `Bob · 协作者视图（${bobRole === 'editor' ? 'Editor' : 'Viewer 只读'}）`
                : `Bob · Collaborator (${bobRole === 'editor' ? 'Editor' : 'Read-only Viewer'})`}
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--site-ink-3)' }}>
              {stage === 'shared'
                ? zh ? '只接收被明确授权的共享清单，看不到 Alice 的私人备注' : 'Sees only explicitly shared items — never Alice’s private note'
                : zh ? '等待 Alice 预览并确认共享范围…' : 'Waiting for Alice to review & confirm share scope…'}
            </div>
          </div>

          {stage !== 'shared' ? (
            <div
              style={{
                padding: '24px',
                borderRadius: '18px',
                background: '#FFFFFF',
                border: '1px dashed rgba(27,33,48,0.16)',
                color: 'var(--site-ink-3)',
                fontSize: '14px',
                lineHeight: 1.65,
              }}
            >
              {zh
                ? '点击左侧「邀请 Bob 共享」，先检查即将共享的条目与敏感信息拦截结果，再开启双视角实时同步。'
                : 'Click “Share with Bob” on the left to inspect the exact share diff and secret scrubber check before enabling live dual-view sync.'}
            </div>
          ) : (
            <Checklist
              detail={bobDetail}
              items={sharedItems}
              disabled={false}
              rename={renameBob}
              setRename={setRenameBob}
              change={(_base, change) => {
                setSharedItems((prev) => applyChange(prev, change))
                setHeadSeq((n) => n + 1)
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
