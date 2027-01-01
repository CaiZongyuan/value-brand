'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import { Field, FieldDescription, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Textarea } from '@ui-sdk/react/textarea'
import type { BusinessClient } from '../../client-runtime/business'
import { Check, ChevronDown, Paperclip, PencilLine, Plus, RefreshCw, Sparkles, X } from '../../ui/icons'
import { getLocale, t, useLocale } from '../../ui/i18n'
import {
  PILATES_FOCUS_AREAS,
  PilatesRevisionConflictError,
  createBusinessClientPilatesStore,
  createMemoryPilatesStore,
  detectThreeWayConflict,
  filterMemberVisibleRecords,
  normalizePilatesInput,
  resolveThreeWayMerge,
  type PilatesFocusArea,
  type PilatesMemberOption,
  type PilatesMergeConflict,
  type PilatesMergeField,
  type PilatesOfflineDraft,
  type PilatesPhotoFileRef,
  type PilatesProgressInput,
  type PilatesProgressRecord,
  type PilatesProgressStore,
} from './index'

export type PilatesProgressAppProps = {
  members: readonly PilatesMemberOption[]
  client?: BusinessClient
  store?: PilatesProgressStore
  objectId?: string
  initialPerspective?: 'coach' | 'member'
  initialMemberId?: string
  initialOffline?: boolean
  accessRevoked?: boolean
  onAccessRevokedChange?: (revoked: boolean) => void
  onToast?: (message: string) => void
}

const FIELD_LABELS: Record<PilatesMergeField, { zh: string; en: string }> = {
  sessionDate: { zh: '训练日期', en: 'Session Date' },
  postureScore: { zh: '体态评分', en: 'Posture Score' },
  coreEnduranceSec: { zh: '核心耐力(秒)', en: 'Core Endurance (s)' },
  flexibilityScore: { zh: '柔韧评分', en: 'Flexibility Score' },
  focusArea: { zh: '训练部位', en: 'Focus Area' },
  coachNotes: { zh: '教练备注', en: 'Coach Notes' },
  memberFeedback: { zh: '会员自评', en: 'Member Feedback' },
  nextGoal: { zh: '下阶段目标', en: 'Next Goal' },
  photoFileRef: { zh: '体态照附件', en: 'Photo Attachment' },
}

function focusLabel(area: PilatesFocusArea, zh: boolean): string {
  const found = PILATES_FOCUS_AREAS.find((item) => item.value === area)
  return found ? (zh ? found.labelZh : found.labelEn) : area
}

function formatFieldValue(field: PilatesMergeField, value: unknown, zh: boolean): string {
  if (value === null || value === undefined || value === '') return '—'
  if (field === 'focusArea') return focusLabel(String(value) as PilatesFocusArea, zh)
  if (field === 'photoFileRef' && typeof value === 'object') {
    const ref = value as PilatesPhotoFileRef
    return `${ref.name} (${ref.fileId})`
  }
  return String(value)
}

function ProgressTrendChart({ records, zh }: { records: readonly PilatesProgressRecord[]; zh: boolean }) {
  const ordered = useMemo(
    () => [...records].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate)),
    [records],
  )
  if (ordered.length === 0) return null

  const width = 420
  const height = 148
  const padX = 28
  const padY = 18
  const innerW = width - padX * 2
  const innerH = height - padY * 2
  const stepX = ordered.length > 1 ? innerW / (ordered.length - 1) : 0

  const pointFor = (idx: number, score: number) => {
    const x = ordered.length === 1 ? width / 2 : padX + idx * stepX
    const y = padY + innerH - ((Math.max(0, Math.min(100, score)) / 100) * innerH)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }

  const posturePath = ordered.map((rec, idx) => pointFor(idx, rec.postureScore)).join(' ')
  const flexPath = ordered.map((rec, idx) => pointFor(idx, rec.flexibilityScore)).join(' ')

  return (
    <div
      style={{
        borderRadius: '18px',
        padding: '14px 16px',
        background: 'var(--air-cloud, #F2F4F8)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
        <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--air-ink-2, #586074)' }}>
          {zh ? '体态与柔韧成长曲线（1–100）' : 'Posture & Flexibility Trend (1–100)'}
        </span>
        <div style={{ display: 'flex', gap: '10px', fontSize: '12px', color: 'var(--air-ink-3, #9198A9)' }}>
          <span style={{ color: 'var(--air-sky-600, #3F7BE0)' }}>● {zh ? '体态评分' : 'Posture'}</span>
          <span style={{ color: 'var(--air-leaf, #4FAE86)' }}>● {zh ? '柔韧评分' : 'Flexibility'}</span>
        </div>
      </div>
      <svg
        role="img"
        aria-label={zh ? '普拉提体态与柔韧趋势图' : 'Pilates posture and flexibility trend chart'}
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: '140px', display: 'block' }}
      >
        {[25, 50, 75, 100].map((mark) => {
          const y = padY + innerH - (mark / 100) * innerH
          return (
            <line
              key={mark}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              stroke="rgba(27,33,48,0.08)"
              strokeDasharray="3 4"
            />
          )
        })}
        {ordered.length > 1 && (
          <>
            <polyline fill="none" stroke="var(--air-sky-500, #5B95F2)" strokeWidth="2.5" points={posturePath} />
            <polyline fill="none" stroke="var(--air-leaf, #4FAE86)" strokeWidth="2.2" points={flexPath} />
          </>
        )}
        {ordered.map((rec, idx) => {
          const [px, py] = pointFor(idx, rec.postureScore).split(',').map(Number)
          const [fx, fy] = pointFor(idx, rec.flexibilityScore).split(',').map(Number)
          return (
            <g key={rec.recordId}>
              <circle cx={px} cy={py} r="4" fill="var(--air-sky-600, #3F7BE0)" />
              <circle cx={fx} cy={fy} r="3.5" fill="var(--air-leaf, #4FAE86)" />
            </g>
          )
        })}
      </svg>
    </div>
  )
}

export function PilatesProgressApp({
  members,
  client,
  store: injectedStore,
  objectId = 'pilates_progress',
  initialPerspective = 'coach',
  initialMemberId,
  initialOffline = false,
  accessRevoked: controlledAccessRevoked,
  onAccessRevokedChange,
  onToast,
}: PilatesProgressAppProps) {
  useLocale()
  const zh = getLocale() !== 'en'

  const fallbackStore = useMemo(() => createMemoryPilatesStore([]), [])
  const store = useMemo<PilatesProgressStore>(() => {
    if (injectedStore) return injectedStore
    if (client) return createBusinessClientPilatesStore(client)
    return fallbackStore
  }, [client, fallbackStore, injectedStore])

  const [perspective, setPerspective] = useState<'coach' | 'member'>(initialPerspective)
  const [activeMemberId, setActiveMemberId] = useState<string>(
    initialMemberId ?? members[0]?.memberId ?? '',
  )
  const [offlineMode, setOfflineMode] = useState(initialOffline)
  const [internalRevoked, setInternalRevoked] = useState(false)
  const accessRevoked = controlledAccessRevoked ?? internalRevoked

  const [records, setRecords] = useState<PilatesProgressRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [offlineDrafts, setOfflineDrafts] = useState<PilatesOfflineDraft[]>([])
  const [syncingDrafts, setSyncingDrafts] = useState(false)

  const [editorModal, setEditorModal] = useState<{
    mode: 'create' | 'edit'
    record?: PilatesProgressRecord
  } | null>(null)
  const [fDate, setFDate] = useState('2027-01-01')
  const [fPosture, setFPosture] = useState('84')
  const [fCoreSec, setFCoreSec] = useState('75')
  const [fFlex, setFFlex] = useState('80')
  const [fFocus, setFFocus] = useState<PilatesFocusArea>('core')
  const [fCoachNotes, setFCoachNotes] = useState('')
  const [fMemberFeedback, setFMemberFeedback] = useState('')
  const [fNextGoal, setFNextGoal] = useState('')
  const [fPhotoName, setFPhotoName] = useState('')
  const [fPhotoCaption, setFPhotoCaption] = useState('')
  const [fBusy, setFBusy] = useState(false)
  const [fError, setFError] = useState('')

  const [activeConflictDraftId, setActiveConflictDraftId] = useState<string | null>(null)
  const [fieldChoices, setFieldChoices] = useState<Partial<Record<PilatesMergeField, 'local' | 'server'>>>({})
  const [resolvingConflict, setResolvingConflict] = useState(false)

  const [selfCheckInText, setSelfCheckInText] = useState('')
  const [selfCheckInRecordId, setSelfCheckInRecordId] = useState<string>('')
  const [selfCheckInBusy, setSelfCheckInBusy] = useState(false)

  useEffect(() => {
    if (members.length === 0) return
    if (!activeMemberId || !members.some((m) => m.memberId === activeMemberId)) {
      setActiveMemberId(members[0]!.memberId)
    }
  }, [activeMemberId, members])

  const loadRecords = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await store.queryRecords({ objectId })
      setRecords(list)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [objectId, store])

  useEffect(() => {
    void loadRecords()
  }, [loadRecords])

  const activeMember = useMemo(
    () => members.find((m) => m.memberId === activeMemberId) ?? null,
    [activeMemberId, members],
  )

  const coachMemberRecords = useMemo(
    () =>
      records
        .filter((rec) => !activeMemberId || rec.subjectId === activeMemberId)
        .sort((a, b) => b.sessionDate.localeCompare(a.sessionDate) || b.updatedAt - a.updatedAt),
    [activeMemberId, records],
  )

  const memberScopedRecords = useMemo(
    () =>
      filterMemberVisibleRecords(records, activeMemberId, accessRevoked).sort(
        (a, b) => b.sessionDate.localeCompare(a.sessionDate) || b.updatedAt - a.updatedAt,
      ),
    [accessRevoked, activeMemberId, records],
  )

  useEffect(() => {
    if (memberScopedRecords.length === 0) {
      setSelfCheckInRecordId('')
      return
    }
    if (!memberScopedRecords.some((rec) => rec.recordId === selfCheckInRecordId)) {
      setSelfCheckInRecordId(memberScopedRecords[0]!.recordId)
    }
  }, [memberScopedRecords, selfCheckInRecordId])

  const activeConflictDraft = useMemo(
    () => offlineDrafts.find((d) => d.draftId === activeConflictDraftId && d.conflict) ?? null,
    [activeConflictDraftId, offlineDrafts],
  )

  function openCreateRecord() {
    setFDate('2027-01-01')
    setFPosture('85')
    setFCoreSec('90')
    setFFlex('82')
    setFFocus('core')
    setFCoachNotes('')
    setFMemberFeedback('')
    setFNextGoal('')
    setFPhotoName('')
    setFPhotoCaption('')
    setFError('')
    setEditorModal({ mode: 'create' })
  }

  function openEditRecord(rec: PilatesProgressRecord) {
    setFDate(rec.sessionDate)
    setFPosture(String(rec.postureScore))
    setFCoreSec(String(rec.coreEnduranceSec))
    setFFlex(String(rec.flexibilityScore))
    setFFocus(rec.focusArea)
    setFCoachNotes(rec.coachNotes)
    setFMemberFeedback(rec.memberFeedback)
    setFNextGoal(rec.nextGoal)
    setFPhotoName(rec.photoFileRef?.name ?? '')
    setFPhotoCaption(rec.photoFileRef?.caption ?? '')
    setFError('')
    setEditorModal({ mode: 'edit', record: rec })
  }

  function buildFormPayload(): PilatesProgressInput {
    const cleanPhoto = fPhotoName.trim()
    const photoFileRef: PilatesPhotoFileRef | null = cleanPhoto
      ? {
          fileId: `file_${cleanPhoto.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase()}`,
          name: cleanPhoto,
          mime: 'image/jpeg',
          sizeBytes: 245_760,
          ...(fPhotoCaption.trim() ? { caption: fPhotoCaption.trim() } : {}),
        }
      : null
    return normalizePilatesInput({
      sessionDate: fDate,
      postureScore: Number(fPosture),
      coreEnduranceSec: Number(fCoreSec),
      flexibilityScore: Number(fFlex),
      focusArea: fFocus,
      coachNotes: fCoachNotes,
      memberFeedback: fMemberFeedback,
      nextGoal: fNextGoal,
      photoFileRef,
    })
  }

  async function submitEditorForm() {
    if (!activeMemberId) {
      setFError(t('请先选择目标会员。', 'Select a target member first.'))
      return
    }
    const posture = Number(fPosture)
    const flex = Number(fFlex)
    const coreSec = Number(fCoreSec)
    if (!Number.isFinite(posture) || posture < 1 || posture > 100) {
      setFError(t('体态评分需在 1 到 100 之间。', 'Posture score must be between 1 and 100.'))
      return
    }
    if (!Number.isFinite(flex) || flex < 1 || flex > 100) {
      setFError(t('柔韧评分需在 1 到 100 之间。', 'Flexibility score must be between 1 and 100.'))
      return
    }
    if (!Number.isFinite(coreSec) || coreSec < 0) {
      setFError(t('核心耐力秒数不能为负数。', 'Core endurance seconds must be non-negative.'))
      return
    }

    const payload = buildFormPayload()

    if (offlineMode) {
      const draft: PilatesOfflineDraft = {
        draftId: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: editorModal?.mode === 'edit' ? 'update' : 'create',
        ...(editorModal?.mode === 'edit' && editorModal.record
          ? {
              recordId: editorModal.record.recordId,
              baseRevision: editorModal.record.revision,
              baseSnapshot: editorModal.record,
            }
          : {}),
        subjectId: activeMemberId,
        payload,
        queuedAt: Date.now(),
        conflict: null,
      }
      setOfflineDrafts((prev) => [...prev, draft])
      setEditorModal(null)
      onToast?.(t('当前处于离线模式，训练记录已暂存至离线草稿队列。', 'Saved to offline drafts queue.'))
      return
    }

    setFBusy(true)
    setFError('')
    try {
      if (editorModal?.mode === 'edit' && editorModal.record) {
        const updated = await store.updateRecord({
          objectId,
          recordId: editorModal.record.recordId,
          subjectId: activeMemberId,
          expectedRevision: editorModal.record.revision,
          body: payload,
        })
        setRecords((prev) =>
          prev.map((item) => (item.recordId === updated.recordId ? updated : item)),
        )
        onToast?.(t('训练记录已更新。', 'Progress record updated.'))
      } else {
        const created = await store.createRecord({
          objectId,
          subjectId: activeMemberId,
          body: payload,
        })
        setRecords((prev) => [created, ...prev])
        onToast?.(t('已录入新的普拉提训练记录。', 'Pilates progress record created.'))
      }
      setEditorModal(null)
    } catch (reason) {
      if (reason instanceof PilatesRevisionConflictError && editorModal?.record) {
        const base = editorModal.record
        const detection = detectThreeWayConflict(base, payload, reason.serverRecord)
        if (!detection.hasConflict) {
          const merged = await store.updateRecord({
            objectId,
            recordId: base.recordId,
            subjectId: activeMemberId,
            expectedRevision: reason.serverRecord.revision,
            body: detection.autoMerged,
          })
          setRecords((prev) =>
            prev.map((item) => (item.recordId === merged.recordId ? merged : item)),
          )
          setEditorModal(null)
          onToast?.(t('已自动完成无冲突三方合并并保存。', 'Auto-merged non-overlapping changes.'))
        } else {
          const conflict: PilatesMergeConflict = {
            recordId: base.recordId,
            base,
            local: payload,
            server: reason.serverRecord,
            conflictingFields: detection.conflictingFields,
            autoMerged: detection.autoMerged,
          }
          const draftId = `conflict_${Date.now()}`
          const conflictDraft: PilatesOfflineDraft = {
            draftId,
            kind: 'update',
            recordId: base.recordId,
            baseRevision: base.revision,
            baseSnapshot: base,
            subjectId: activeMemberId,
            payload,
            queuedAt: Date.now(),
            conflict,
          }
          setOfflineDrafts((prev) => [...prev, conflictDraft])
          setFieldChoices(
            Object.fromEntries(detection.conflictingFields.map((f) => [f, 'local' as const])),
          )
          setActiveConflictDraftId(draftId)
          setEditorModal(null)
        }
      } else {
        setFError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      setFBusy(false)
    }
  }

  async function syncOfflineDrafts() {
    if (offlineMode || offlineDrafts.length === 0 || syncingDrafts) return
    setSyncingDrafts(true)
    setError('')
    const remaining: PilatesOfflineDraft[] = []
    let firstConflictId: string | null = null
    let syncedCount = 0

    try {
      for (const draft of offlineDrafts) {
        if (draft.kind === 'create') {
          const created = await store.createRecord({
            objectId,
            subjectId: draft.subjectId,
            body: draft.payload,
          })
          setRecords((prev) => [created, ...prev])
          syncedCount += 1
          continue
        }

        const recordId = draft.recordId!
        const baseRevision = draft.baseRevision ?? 1
        try {
          const updated = await store.updateRecord({
            objectId,
            recordId,
            subjectId: draft.subjectId,
            expectedRevision: baseRevision,
            body: draft.payload,
          })
          setRecords((prev) =>
            prev.map((item) => (item.recordId === updated.recordId ? updated : item)),
          )
          syncedCount += 1
        } catch (reason) {
          if (reason instanceof PilatesRevisionConflictError && draft.baseSnapshot) {
            const detection = detectThreeWayConflict(
              draft.baseSnapshot,
              draft.payload,
              reason.serverRecord,
            )
            if (!detection.hasConflict) {
              const autoSaved = await store.updateRecord({
                objectId,
                recordId,
                subjectId: draft.subjectId,
                expectedRevision: reason.serverRecord.revision,
                body: detection.autoMerged,
              })
              setRecords((prev) =>
                prev.map((item) => (item.recordId === autoSaved.recordId ? autoSaved : item)),
              )
              syncedCount += 1
            } else {
              const conflict: PilatesMergeConflict = {
                recordId,
                base: draft.baseSnapshot,
                local: draft.payload,
                server: reason.serverRecord,
                conflictingFields: detection.conflictingFields,
                autoMerged: detection.autoMerged,
              }
              remaining.push({ ...draft, conflict })
              if (!firstConflictId) {
                firstConflictId = draft.draftId
                setFieldChoices(
                  Object.fromEntries(detection.conflictingFields.map((f) => [f, 'local' as const])),
                )
              }
            }
          } else {
            remaining.push(draft)
            setError(reason instanceof Error ? reason.message : String(reason))
          }
        }
      }

      setOfflineDrafts(remaining)
      if (firstConflictId) {
        setActiveConflictDraftId(firstConflictId)
      }
      if (syncedCount > 0) {
        onToast?.(
          t(`已同步 ${syncedCount} 条离线草稿。`, `Synced ${syncedCount} offline draft(s).`),
        )
      }
    } finally {
      setSyncingDrafts(false)
    }
  }

  async function applyConflictResolution(strategy: 'keep_local' | 'keep_server' | 'field_by_field') {
    if (!activeConflictDraft?.conflict || resolvingConflict) return
    const conflict = activeConflictDraft.conflict
    setResolvingConflict(true)
    setError('')
    try {
      const resolvedBody = resolveThreeWayMerge(conflict, strategy, fieldChoices)
      const saved = await store.updateRecord({
        objectId,
        recordId: conflict.recordId,
        subjectId: activeConflictDraft.subjectId,
        expectedRevision: conflict.server.revision,
        body: resolvedBody,
      })
      setRecords((prev) =>
        prev.map((item) => (item.recordId === saved.recordId ? saved : item)),
      )
      setOfflineDrafts((prev) => prev.filter((item) => item.draftId !== activeConflictDraft.draftId))
      setActiveConflictDraftId(null)
      onToast?.(t('三方合并冲突已解决并同步。', '3-way merge conflict resolved.'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setResolvingConflict(false)
    }
  }

  async function submitMemberCheckIn() {
    if (accessRevoked || !activeMemberId) return
    const feedback = selfCheckInText.trim()
    if (!feedback) return
    const target = memberScopedRecords.find((item) => item.recordId === selfCheckInRecordId)
    if (!target) return

    const nextPayload: PilatesProgressInput = {
      sessionDate: target.sessionDate,
      postureScore: target.postureScore,
      coreEnduranceSec: target.coreEnduranceSec,
      flexibilityScore: target.flexibilityScore,
      focusArea: target.focusArea,
      coachNotes: target.coachNotes,
      memberFeedback: feedback,
      nextGoal: target.nextGoal,
      photoFileRef: target.photoFileRef ?? null,
    }

    if (offlineMode) {
      setOfflineDrafts((prev) => [
        ...prev,
        {
          draftId: `self_${Date.now()}`,
          kind: 'update',
          recordId: target.recordId,
          baseRevision: target.revision,
          baseSnapshot: target,
          subjectId: activeMemberId,
          payload: nextPayload,
          queuedAt: Date.now(),
        },
      ])
      setSelfCheckInText('')
      onToast?.(t('课后自评已存入离线草稿。', 'Check-in queued offline.'))
      return
    }

    setSelfCheckInBusy(true)
    setError('')
    try {
      const updated = await store.updateRecord({
        objectId,
        recordId: target.recordId,
        subjectId: activeMemberId,
        expectedRevision: target.revision,
        body: nextPayload,
      })
      setRecords((prev) =>
        prev.map((item) => (item.recordId === updated.recordId ? updated : item)),
      )
      setSelfCheckInText('')
      onToast?.(t('会员课后自评已提交。', 'Member self check-in submitted.'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSelfCheckInBusy(false)
    }
  }

  const latestRecord = (perspective === 'coach' ? coachMemberRecords : memberScopedRecords)[0] ?? null
  const memberSelectItems = useMemo(
    () =>
      members.map((m) => ({
        value: m.memberId,
        label: `${m.memberId} ${m.name}${m.accountId === null ? (zh ? ' (未绑账号)' : ' (Unbound)') : ''}`,
      })),
    [members, zh],
  )

  return (
    <div
      className="bc-card"
      data-testid="pilates-progress-app"
      style={{ display: 'grid', gap: '16px' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <span className="bc-nav-kicker">DataSpace Mini-App · subjectId = memberId</span>
          <h3 style={{ margin: '4px 0 0', fontSize: '18px', fontWeight: 500 }}>
            {t('普拉提双向成长档案（PilatesProgress）', 'PilatesProgress Coach/Member Mini-App')}
          </h3>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <Field className="bc-switch-row" style={{ padding: '6px 12px', gap: '8px' }}>
            <FieldLabel>{t('离线草稿模式', 'Offline draft mode')}</FieldLabel>
            <Switch checked={offlineMode} onCheckedChange={setOfflineMode}>
              <SwitchThumb />
            </Switch>
          </Field>
          <Field className="bc-switch-row" style={{ padding: '6px 12px', gap: '8px' }}>
            <FieldLabel>{t('撤销会员访问授权', 'Revoke member access')}</FieldLabel>
            <Switch
              checked={accessRevoked}
              onCheckedChange={(next) => {
                if (controlledAccessRevoked === undefined) setInternalRevoked(next)
                onAccessRevokedChange?.(next)
              }}
            >
              <SwitchThumb />
            </Switch>
          </Field>
          <Button
            type="button"
            className="bc-btn-petal"
            aria-label={t('刷新普拉提档案', 'Refresh Pilates records')}
            onClick={() => void loadRecords()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t('刷新记录', 'Refresh')}
          </Button>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
        <Field className="bc-field" style={{ minWidth: '240px', flex: '1 1 260px' }}>
          <FieldLabel>{t('当前档案会员（subjectId）', 'Active member (subjectId)')}</FieldLabel>
          <Select
            items={memberSelectItems}
            value={activeMemberId || null}
            onValueChange={(value) => {
              if (value) setActiveMemberId(value)
            }}
            placeholder={t('选择会员', 'Select member')}
          >
            <SelectTrigger className="bc-select-trigger">
              <SelectValue />
              <ChevronDown size={14} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent className="bc-select-content">
              {memberSelectItems.map((item) => (
                <SelectItem key={item.value} value={item.value} label={item.label} className="bc-select-item">
                  {item.label}
                  <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        {activeMember && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="bc-pill" data-tone="sky">subjectId: {activeMember.memberId}</span>
            <span className="bc-pill" data-tone={activeMember.accountId ? 'leaf' : 'pollen'}>
              {activeMember.accountId
                ? t('已绑定登录账号', 'Bound account')
                : t('未绑账号建档 (accountId = null)', 'Unbound (accountId = null)')}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="bc-alert" role="alert">
          {error}
        </div>
      )}

      {offlineDrafts.length > 0 && (
        <div
          role="region"
          aria-label={t('离线草稿同步队列', 'Offline draft sync queue')}
          style={{
            borderRadius: '18px',
            padding: '12px 14px',
            background: 'color-mix(in srgb, var(--air-pollen, #F2B53A) 18%, var(--air-paper, #FAFBFD))',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'grid', gap: '4px' }}>
            <strong style={{ fontSize: '14px', fontWeight: 500 }}>
              {t(`待同步离线草稿：${offlineDrafts.length} 条`, `Queued offline drafts: ${offlineDrafts.length}`)}
            </strong>
            <span style={{ fontSize: '12.5px', color: 'var(--air-ink-2, #586074)' }}>
              {offlineDrafts.some((d) => d.conflict)
                ? t('检测到修订版本冲突，请打开三方合并器逐字段处理。', 'Revision conflict detected; resolve via 3-way merge.')
                : offlineMode
                  ? t('关闭「离线草稿模式」后即可一键同步至 DataSpace。', 'Disable offline mode to sync queued drafts.')
                  : t('网络已恢复，可立即将离线草稿同步至服务端。', 'Online again; ready to sync queued drafts.')}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {offlineDrafts.find((d) => d.conflict) && (
              <Button
                type="button"
                className="bc-btn-danger"
                onClick={() => {
                  const conflictDraft = offlineDrafts.find((d) => d.conflict)
                  if (conflictDraft?.conflict) {
                    setFieldChoices(
                      Object.fromEntries(
                        conflictDraft.conflict.conflictingFields.map((f) => [f, 'local' as const]),
                      ),
                    )
                    setActiveConflictDraftId(conflictDraft.draftId)
                  }
                }}
              >
                {t('处理三方合并冲突', 'Resolve 3-Way Conflict')}
              </Button>
            )}
            <Button
              type="button"
              className="bc-btn-primary"
              disabled={offlineMode || syncingDrafts}
              onClick={() => void syncOfflineDrafts()}
            >
              {syncingDrafts ? t('正在同步草稿…', 'Syncing drafts…') : t('同步离线草稿', 'Sync Offline Drafts')}
            </Button>
          </div>
        </div>
      )}

      <Tabs
        value={perspective}
        onValueChange={(val) => {
          if (val === 'coach' || val === 'member') setPerspective(val)
        }}
      >
        <TabsList
          className="ba-mode-list"
          aria-label={t('普拉提视角切换', 'Pilates perspective switcher')}
          style={{ maxWidth: '360px', marginBottom: '14px' }}
        >
          <TabsTab value="coach" className="ba-mode-tab">
            {t('教练视图', 'Coach Mode')}
          </TabsTab>
          <TabsTab value="member" className="ba-mode-tab">
            {t('会员视图', 'Member Mode')}
          </TabsTab>
        </TabsList>

        <TabsPanel value="coach">
          <div style={{ display: 'grid', gap: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
              <span style={{ fontSize: '13.5px', color: 'var(--air-ink-2, #586074)' }}>
                {activeMember
                  ? t(
                      `正在为「${activeMember.name}」管理训练成长记录（共 ${coachMemberRecords.length} 次课程）`,
                      `Managing training logs for ${activeMember.name} (${coachMemberRecords.length} sessions)`,
                    )
                  : t('请先选择一位会员', 'Select a member first')}
              </span>
              <Button
                type="button"
                className="bc-btn-primary"
                disabled={!activeMemberId}
                onClick={openCreateRecord}
              >
                <Plus size={15} aria-hidden="true" />
                {t('录入普拉提训练记录', 'Log Pilates Session')}
              </Button>
            </div>

            {latestRecord && (
              <div className="bc-kpi-grid">
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('最新体态评分', 'Posture Score')}</span>
                  <span className="bc-kpi-value">{latestRecord.postureScore}</span>
                  <span className="bc-kpi-sub">{latestRecord.sessionDate}</span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('核心耐力', 'Core Endurance')}</span>
                  <span className="bc-kpi-value">{latestRecord.coreEnduranceSec}s</span>
                  <span className="bc-kpi-sub">{focusLabel(latestRecord.focusArea, zh)}</span>
                </div>
                <div className="bc-kpi-card">
                  <span className="bc-kpi-label">{t('柔韧评分', 'Flexibility')}</span>
                  <span className="bc-kpi-value">{latestRecord.flexibilityScore}</span>
                  <span className="bc-kpi-sub">r{latestRecord.revision}</span>
                </div>
              </div>
            )}

            {loading ? (
              <p role="status" className="vb-muted">
                {t('正在加载普拉提训练档案…', 'Loading Pilates records…')}
              </p>
            ) : coachMemberRecords.length === 0 ? (
              <p role="status" className="vb-muted" style={{ margin: 0 }}>
                {t('该会员暂无训练记录，点击「录入普拉提训练记录」开始建档。', 'No training records yet for this member.')}
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '10px' }}>
                {coachMemberRecords.map((rec) => (
                  <div
                    key={rec.recordId}
                    style={{
                      borderRadius: '18px',
                      padding: '14px 16px',
                      background: 'var(--air-cloud, #F2F4F8)',
                      display: 'grid',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '15px', fontWeight: 500 }}>{rec.sessionDate}</strong>
                        <span className="bc-pill" data-tone="sky">{focusLabel(rec.focusArea, zh)}</span>
                        <span className="bc-pill">{t(`体态 ${rec.postureScore}`, `Posture ${rec.postureScore}`)}</span>
                        <span className="bc-pill">{t(`核心 ${rec.coreEnduranceSec}s`, `Core ${rec.coreEnduranceSec}s`)}</span>
                        <span className="bc-pill">{t(`柔韧 ${rec.flexibilityScore}`, `Flex ${rec.flexibilityScore}`)}</span>
                        <span className="bc-pill">r{rec.revision}</span>
                      </div>
                      <Button
                        type="button"
                        className="bc-btn-petal"
                        style={{ minHeight: '32px', padding: '0 12px', fontSize: '12.5px' }}
                        aria-label={`${t('编辑训练记录', 'Edit session')} ${rec.recordId}`}
                        onClick={() => openEditRecord(rec)}
                      >
                        <PencilLine size={13} aria-hidden="true" />
                        {t('编辑', 'Edit')}
                      </Button>
                    </div>
                    {rec.coachNotes && (
                      <div style={{ fontSize: '13.5px', color: 'var(--air-ink, #1B2130)' }}>
                        <span style={{ color: 'var(--air-ink-3, #9198A9)' }}>{t('教练评估：', 'Coach notes: ')}</span>
                        {rec.coachNotes}
                      </div>
                    )}
                    {rec.nextGoal && (
                      <div style={{ fontSize: '13px', color: 'var(--air-ink-2, #586074)' }}>
                        <span style={{ color: 'var(--air-ink-3, #9198A9)' }}>{t('下阶段目标：', 'Next goal: ')}</span>
                        {rec.nextGoal}
                      </div>
                    )}
                    {rec.memberFeedback && (
                      <div style={{ fontSize: '13px', color: 'var(--air-leaf, #4FAE86)' }}>
                        <Sparkles size={13} aria-hidden="true" style={{ marginInlineEnd: '4px', verticalAlign: 'middle' }} />
                        {t('会员自评：', 'Member feedback: ')}
                        {rec.memberFeedback}
                      </div>
                    )}
                    {rec.photoFileRef && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', color: 'var(--air-sky-600, #3F7BE0)' }}>
                        <Paperclip size={13} aria-hidden="true" />
                        <span>
                          FileRef: {rec.photoFileRef.name} ({rec.photoFileRef.fileId})
                          {rec.photoFileRef.caption ? ` · ${rec.photoFileRef.caption}` : ''}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </TabsPanel>

        <TabsPanel value="member">
          {accessRevoked ? (
            <div
              className="bc-alert"
              role="alert"
              data-testid="pilates-access-revoked"
              style={{ display: 'grid', gap: '6px', padding: '18px 20px', borderRadius: '18px' }}
            >
              <strong style={{ fontSize: '15px', fontWeight: 500 }}>
                {t('访问授权已撤销（Access Revoked）', 'Access Revoked')}
              </strong>
              <span>
                {t(
                  '您对当前普拉提成长档案 DataSpace 的访问授权已被会所撤销，已立即停止展示全部历史训练记录。',
                  'Your DataSpace access to this PilatesProgress archive has been revoked. All records are hidden immediately.',
                )}
              </span>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: '14px' }} data-testid="pilates-member-view">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <span style={{ fontSize: '13.5px', color: 'var(--air-ink-2, #586074)' }}>
                  {activeMember
                    ? t(
                        `会员本人隔离视图 · 仅展示 subjectId = ${activeMember.memberId} 的 ${memberScopedRecords.length} 条记录`,
                        `Member self-view · strictly filtered to subjectId = ${activeMember.memberId} (${memberScopedRecords.length} records)`,
                      )
                    : t('未选择会员', 'No active member')}
                </span>
                <span className="bc-pill" data-tone="leaf">
                  {t('零跨会员可见性', 'Strict subjectId isolation')}
                </span>
              </div>

              <ProgressTrendChart records={memberScopedRecords} zh={zh} />

              {memberScopedRecords.length === 0 ? (
                <p role="status" className="vb-muted" style={{ margin: 0 }}>
                  {t('您名下暂无训练成长记录。', 'No training progress records found for your profile.')}
                </p>
              ) : (
                <>
                  <div style={{ display: 'grid', gap: '10px' }}>
                    {memberScopedRecords.map((rec) => (
                      <div
                        key={rec.recordId}
                        data-testid={`member-record-${rec.recordId}`}
                        style={{
                          borderRadius: '18px',
                          padding: '14px 16px',
                          background: 'var(--air-cloud, #F2F4F8)',
                          display: 'grid',
                          gap: '6px',
                        }}
                      >
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: '15px', fontWeight: 500 }}>{rec.sessionDate}</strong>
                          <span className="bc-pill" data-tone="sky">{focusLabel(rec.focusArea, zh)}</span>
                          <span className="bc-pill">{t(`体态 ${rec.postureScore}`, `Posture ${rec.postureScore}`)}</span>
                          <span className="bc-pill">{t(`核心 ${rec.coreEnduranceSec}s`, `Core ${rec.coreEnduranceSec}s`)}</span>
                          <span className="bc-pill">{t(`柔韧 ${rec.flexibilityScore}`, `Flex ${rec.flexibilityScore}`)}</span>
                        </div>
                        {rec.coachNotes && (
                          <div style={{ fontSize: '13.5px', color: 'var(--air-ink, #1B2130)' }}>
                            {t('教练建议：', 'Coach notes: ')}
                            {rec.coachNotes}
                          </div>
                        )}
                        {rec.nextGoal && (
                          <div style={{ fontSize: '13px', color: 'var(--air-ink-2, #586074)' }}>
                            {t('我的下阶段目标：', 'Next goal: ')}
                            {rec.nextGoal}
                          </div>
                        )}
                        {rec.memberFeedback && (
                          <div style={{ fontSize: '13px', color: 'var(--air-leaf, #4FAE86)' }}>
                            {t('已提交自评：', 'My check-in: ')}
                            {rec.memberFeedback}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  <form
                    className="bc-form"
                    style={{
                      borderRadius: '18px',
                      padding: '14px 16px',
                      background: 'var(--air-sky-100, #E6F0FE)',
                    }}
                    onSubmit={(event) => {
                      event.preventDefault()
                      void submitMemberCheckIn()
                    }}
                  >
                    <Field className="bc-field">
                      <FieldLabel>{t('选择打卡课次', 'Check-in session')}</FieldLabel>
                      <Select
                        items={memberScopedRecords.map((rec) => ({
                          value: rec.recordId,
                          label: `${rec.sessionDate} · ${focusLabel(rec.focusArea, zh)} (${rec.recordId})`,
                        }))}
                        value={selfCheckInRecordId || null}
                        onValueChange={(val) => {
                          if (val) setSelfCheckInRecordId(val)
                        }}
                      >
                        <SelectTrigger className="bc-select-trigger">
                          <SelectValue />
                          <ChevronDown size={14} aria-hidden="true" />
                        </SelectTrigger>
                        <SelectContent className="bc-select-content">
                          {memberScopedRecords.map((rec) => {
                            const label = `${rec.sessionDate} · ${focusLabel(rec.focusArea, zh)} (${rec.recordId})`
                            return (
                              <SelectItem key={rec.recordId} value={rec.recordId} label={label} className="bc-select-item">
                                {label}
                                <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                              </SelectItem>
                            )
                          })}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field className="bc-field">
                      <FieldLabel>{t('会员课后自评反馈', 'Member self check-in feedback')}</FieldLabel>
                      <Textarea
                        rows={2}
                        value={selfCheckInText}
                        onValueChange={setSelfCheckInText}
                        placeholder={t('记录本次课后体感、发力部位或居家练习打卡…', 'Share how your body felt after the session…')}
                      />
                    </Field>
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <Button
                        type="submit"
                        className="bc-btn-primary"
                        disabled={selfCheckInBusy || !selfCheckInText.trim()}
                      >
                        {selfCheckInBusy ? t('提交中…', 'Submitting…') : t('提交课后自评打卡', 'Submit Self Check-in')}
                      </Button>
                    </div>
                  </form>
                </>
              )}
            </div>
          )}
        </TabsPanel>
      </Tabs>

      {editorModal && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !fBusy) setEditorModal(null)
          }}
        >
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>
                  {editorModal.mode === 'edit'
                    ? t('编辑普拉提训练记录', 'Edit Pilates Session')
                    : t('录入普拉提训练记录', 'Log Pilates Session')}
                </DialogTitle>
                <DialogDescription>
                  {activeMember
                    ? t(`绑定会员 subjectId = ${activeMember.memberId}（${activeMember.name}）`, `Bound to subjectId = ${activeMember.memberId}`)
                    : ''}
                </DialogDescription>
              </div>
              <DialogClose className="vb-icon" aria-label={t('关闭训练记录弹窗', 'Close Pilates session dialog')}>
                <X size={18} />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitEditorForm()
              }}
            >
              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('训练日期', 'Pilates session date')}</FieldLabel>
                  <Input type="date" value={fDate} onValueChange={setFDate} required />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('重点训练部位', 'Pilates focus area')}</FieldLabel>
                  <Select
                    items={PILATES_FOCUS_AREAS.map((item) => ({
                      value: item.value,
                      label: zh ? item.labelZh : item.labelEn,
                    }))}
                    value={fFocus}
                    onValueChange={(value) => {
                      if (value) setFFocus(value as PilatesFocusArea)
                    }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {PILATES_FOCUS_AREAS.map((item) => {
                        const label = zh ? item.labelZh : item.labelEn
                        return (
                          <SelectItem key={item.value} value={item.value} label={label} className="bc-select-item">
                            {label}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        )
                      })}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('体态评分 (1-100)', 'Posture score (1-100)')}</FieldLabel>
                  <Input inputMode="numeric" value={fPosture} onValueChange={setFPosture} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('核心耐力 (秒)', 'Core endurance (sec)')}</FieldLabel>
                  <Input inputMode="numeric" value={fCoreSec} onValueChange={setFCoreSec} />
                </Field>
              </div>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('柔韧评分 (1-100)', 'Flexibility score (1-100)')}</FieldLabel>
                  <Input inputMode="numeric" value={fFlex} onValueChange={setFFlex} />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('下阶段训练目标', 'Pilates next goal')}</FieldLabel>
                  <Input value={fNextGoal} onValueChange={setFNextGoal} placeholder={t('例如：平板支撑达到 120 秒', 'e.g., 120s plank hold')} />
                </Field>
              </div>

              <Field className="bc-field">
                <FieldLabel>{t('教练评估与备注', 'Pilates coach notes')}</FieldLabel>
                <Textarea rows={2} value={fCoachNotes} onValueChange={setFCoachNotes} />
              </Field>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('体态进度照片 FileRef 文件名', 'Progress photo FileRef name')}</FieldLabel>
                  <Input value={fPhotoName} onValueChange={setFPhotoName} placeholder="posture-2027-01.jpg" />
                </Field>
                <Field className="bc-field">
                  <FieldLabel>{t('照片说明（可选）', 'Photo caption (optional)')}</FieldLabel>
                  <Input value={fPhotoCaption} onValueChange={setFPhotoCaption} placeholder={t('侧面脊柱中立位对比', 'Side posture alignment')} />
                </Field>
              </div>

              {fError && <div className="bc-alert" role="alert">{fError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setEditorModal(null)}>
                  {t('取消录入', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={fBusy}>
                  {offlineMode
                    ? t('暂存至离线草稿', 'Queue Offline Draft')
                    : fBusy
                      ? t('保存中…', 'Saving…')
                      : t('保存训练记录', 'Save Session')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {activeConflictDraft?.conflict && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !resolvingConflict) setActiveConflictDraftId(null)
          }}
        >
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog bc-dialog-wide" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>{t('三方合并冲突解决（Base / Local / Server）', '3-Way Merge Conflict Resolution')}</DialogTitle>
                <DialogDescription>
                  {t(
                    `记录 ${activeConflictDraft.conflict.recordId} 在离线编辑期间服务端已更新至 r${activeConflictDraft.conflict.server.revision}（基线 r${activeConflictDraft.conflict.base.revision}）。`,
                    `Record ${activeConflictDraft.conflict.recordId} moved to r${activeConflictDraft.conflict.server.revision} from base r${activeConflictDraft.conflict.base.revision}.`,
                  )}
                </DialogDescription>
              </div>
              <DialogClose className="vb-icon" aria-label={t('关闭冲突合并弹窗', 'Close merge conflict dialog')}>
                <X size={18} />
              </DialogClose>
            </div>

            <div style={{ display: 'grid', gap: '12px' }}>
              {activeConflictDraft.conflict.conflictingFields.map((field) => {
                const label = zh ? FIELD_LABELS[field].zh : FIELD_LABELS[field].en
                const conflict = activeConflictDraft.conflict!
                const choice = fieldChoices[field] ?? 'local'
                return (
                  <div
                    key={field}
                    style={{
                      borderRadius: '16px',
                      padding: '12px 14px',
                      background: 'var(--air-cloud, #F2F4F8)',
                      display: 'grid',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '14px', fontWeight: 500 }}>{label}</strong>
                      <Select
                        items={[
                          { value: 'local', label: t('采用本地修改', 'Keep local') },
                          { value: 'server', label: t('采用服务端版本', 'Keep server') },
                        ]}
                        value={choice}
                        onValueChange={(value) => {
                          if (value === 'local' || value === 'server') {
                            setFieldChoices((prev) => ({ ...prev, [field]: value }))
                          }
                        }}
                      >
                        <SelectLabel className="vb-chat-sr">{`${t('字段合并选择', 'Merge choice for')} ${label}`}</SelectLabel>
                        <SelectTrigger className="bc-select-trigger">
                          <SelectValue />
                          <ChevronDown size={14} aria-hidden="true" />
                        </SelectTrigger>
                        <SelectContent className="bc-select-content">
                          <SelectItem value="local" label={t('采用本地修改', 'Keep local')} className="bc-select-item">
                            {t('采用本地修改', 'Keep local')}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                          <SelectItem value="server" label={t('采用服务端版本', 'Keep server')} className="bc-select-item">
                            {t('采用服务端版本', 'Keep server')}
                            <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', fontSize: '12.5px' }}>
                      <div style={{ padding: '8px 10px', borderRadius: '10px', background: 'rgba(255,255,255,0.65)' }}>
                        <div style={{ color: 'var(--air-ink-3, #9198A9)', marginBottom: '2px' }}>
                          {t(`基线 r${conflict.base.revision}`, `Base r${conflict.base.revision}`)}
                        </div>
                        <div>{formatFieldValue(field, conflict.base[field], zh)}</div>
                      </div>
                      <div style={{ padding: '8px 10px', borderRadius: '10px', background: 'var(--air-sky-100, #E6F0FE)' }}>
                        <div style={{ color: 'var(--air-sky-600, #3F7BE0)', marginBottom: '2px' }}>
                          {t('本地修改 (Local)', 'Local Draft')}
                        </div>
                        <div>{formatFieldValue(field, conflict.local[field], zh)}</div>
                      </div>
                      <div style={{ padding: '8px 10px', borderRadius: '10px', background: 'color-mix(in srgb, var(--air-pollen, #F2B53A) 22%, white)' }}>
                        <div style={{ color: '#8A5D00', marginBottom: '2px' }}>
                          {t(`服务端 r${conflict.server.revision}`, `Server r${conflict.server.revision}`)}
                        </div>
                        <div>{formatFieldValue(field, conflict.server[field], zh)}</div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            <FieldDescription style={{ fontSize: '12.5px', color: 'var(--air-ink-2, #586074)', marginTop: '8px' }}>
              {t('未冲突的字段已自动保留双端最新变更。', 'Non-conflicting fields automatically preserve changes from both sides.')}
            </FieldDescription>

            <div className="bc-approval-footer">
              <Button
                type="button"
                className="bc-btn-petal"
                disabled={resolvingConflict}
                onClick={() => void applyConflictResolution('keep_server')}
              >
                {t('全部采用服务端', 'Keep Server')}
              </Button>
              <Button
                type="button"
                className="bc-btn-petal"
                disabled={resolvingConflict}
                onClick={() => void applyConflictResolution('keep_local')}
              >
                {t('全部保留我的修改', 'Keep Mine')}
              </Button>
              <Button
                type="button"
                className="bc-btn-primary"
                disabled={resolvingConflict}
                onClick={() => void applyConflictResolution('field_by_field')}
              >
                {t('按逐字段选择合并', 'Merge Field-by-Field')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
