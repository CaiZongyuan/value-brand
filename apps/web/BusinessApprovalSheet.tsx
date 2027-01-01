'use client'

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import { Button } from '@ui-sdk/react/button'
import type {
  ApprovalChallengeResponse,
  ConfirmApprovalResponse,
} from '../../packages/contracts/business'
import {
  loadStoredApprovalKey,
  type BusinessClient,
  type StoredApprovalKey,
} from '../../packages/client-runtime/business'
import { HttpError } from '../../packages/client-runtime'
import { t, useLocale } from '../../packages/ui/i18n'
import { Check, Clock3, X } from '../../packages/ui/icons'
import { errorMessage } from './ui'

export type DiffRow = {
  kind: 'added' | 'removed' | 'changed'
  path: string
  before?: unknown
  after?: unknown
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function extractDiffRows(challenge: ApprovalChallengeResponse): DiffRow[] {
  const rows: DiffRow[] = []
  const preview = (challenge.preview && typeof challenge.preview === 'object'
    ? challenge.preview
    : {}) as Record<string, unknown>

  const rawDiff = preview.diff
  if (Array.isArray(rawDiff)) {
    for (const item of rawDiff) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const path = String(entry.field ?? entry.path ?? entry.target ?? entry.key ?? 'item')
      if ('before' in entry || 'after' in entry) {
        const before = entry.before
        const after = entry.after
        const kind: DiffRow['kind'] =
          before === undefined || before === null
            ? 'added'
            : after === undefined || after === null
              ? 'removed'
              : 'changed'
        rows.push({ kind, path, before, after })
      } else {
        rows.push({ kind: 'changed', path, after: entry })
      }
    }
    if (rows.length > 0) return rows
  } else if (rawDiff && typeof rawDiff === 'object') {
    for (const [key, val] of Object.entries(rawDiff as Record<string, unknown>)) {
      if (val && typeof val === 'object' && ('before' in val || 'after' in val)) {
        const pair = val as { before?: unknown; after?: unknown }
        const kind: DiffRow['kind'] =
          pair.before === undefined || pair.before === null
            ? 'added'
            : pair.after === undefined || pair.after === null
              ? 'removed'
              : 'changed'
        rows.push({ kind, path: key, before: pair.before, after: pair.after })
      } else {
        rows.push({ kind: 'changed', path: key, after: val })
      }
    }
    if (rows.length > 0) return rows
  }

  const beforeObj =
    preview.before && typeof preview.before === 'object' && !Array.isArray(preview.before)
      ? (preview.before as Record<string, unknown>)
      : undefined
  const afterObj =
    preview.after && typeof preview.after === 'object' && !Array.isArray(preview.after)
      ? (preview.after as Record<string, unknown>)
      : undefined

  if (beforeObj || afterObj) {
    const keys = new Set([...Object.keys(beforeObj ?? {}), ...Object.keys(afterObj ?? {})])
    for (const key of keys) {
      const b = beforeObj?.[key]
      const a = afterObj?.[key]
      if (JSON.stringify(b) === JSON.stringify(a)) continue
      if (b === undefined) rows.push({ kind: 'added', path: key, after: a })
      else if (a === undefined) rows.push({ kind: 'removed', path: key, before: b })
      else rows.push({ kind: 'changed', path: key, before: b, after: a })
    }
    if (rows.length > 0) return rows
  }

  if (challenge.canonicalPlan && typeof challenge.canonicalPlan === 'object') {
    for (const [key, val] of Object.entries(challenge.canonicalPlan as Record<string, unknown>)) {
      rows.push({ kind: 'added', path: key, after: val })
    }
  }
  return rows
}

function formatCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export type BusinessApprovalSheetProps = {
  client: BusinessClient
  approvalId: string
  actorId: string
  scopeKey: string
  onClose: () => void
  onConfirmed: (result: ConfirmApprovalResponse) => void
  onCancelled: (approvalId: string) => void
}

export function BusinessApprovalSheet({
  client,
  approvalId,
  actorId,
  scopeKey,
  onClose,
  onConfirmed,
  onCancelled,
}: BusinessApprovalSheetProps) {
  useLocale()
  const [challenge, setChallenge] = useState<ApprovalChallengeResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [storedKey, setStoredKey] = useState<StoredApprovalKey | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    setChallenge(null)
    Promise.all([
      client.getApprovalChallenge(approvalId),
      loadStoredApprovalKey(scopeKey),
    ])
      .then(([res, key]) => {
        if (!active) return
        setChallenge(res)
        setStoredKey(key)
        setNow(Date.now())
      })
      .catch((reason) => {
        if (!active) return
        setError(errorMessage(reason))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [client, approvalId, scopeKey])

  useEffect(() => {
    if (!challenge) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [challenge])

  const expiresAtMs = challenge ? (challenge.expiresAt < 1e12 ? challenge.expiresAt * 1000 : challenge.expiresAt) : 0
  const remainingMs = challenge ? Math.max(0, expiresAtMs - now) : 0
  const expired = Boolean(challenge && remainingMs === 0)

  const diffRows = useMemo(() => (challenge ? extractDiffRows(challenge) : []), [challenge])

  const previewRecord = (challenge?.preview && typeof challenge.preview === 'object'
    ? challenge.preview
    : {}) as Record<string, unknown>
  const affectedCount =
    typeof previewRecord.affectedCount === 'number' ? previewRecord.affectedCount : undefined
  const warnings = Array.isArray(previewRecord.warnings)
    ? previewRecord.warnings.map((w) => String(w))
    : []

  async function handleConfirm() {
    if (!challenge || submitting || cancelling || expired) return
    setSubmitting(true)
    setError('')
    try {
      const result = await client.confirmApproval(approvalId, {
        challenge,
        actorId,
        scopeKey,
        keyId: storedKey?.keyId,
        privateKey: storedKey?.keyPair.privateKey,
      })
      onConfirmed(result)
    } catch (reason) {
      if (reason instanceof HttpError && reason.status === 409) {
        setError(
          t(
            '数据已变更（状态哈希不一致），请关闭审批单并重新预览后再确认。',
            'Data changed since preview (state hash conflict). Close and re-preview before confirming.',
          ),
        )
      } else {
        setError(errorMessage(reason))
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCancel() {
    if (submitting || cancelling) return
    setCancelling(true)
    setError('')
    try {
      await client.cancelApproval(approvalId, 'cancelled_by_human')
      onCancelled(approvalId)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setCancelling(false)
    }
  }

  // Portaled outside the console tree and marked data-agent-hidden so createAgent cannot read nonces or press confirm.
  return createPortal(
    <div className="bc-approval-portal" data-agent-hidden="">
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !submitting && !cancelling) onClose()
        }}
      >
        <DialogBackdrop className="vb-overlay" data-agent-hidden="" />
        <DialogContent
          className="bc-approval-sheet"
          initialFocus="content"
          data-agent-hidden=""
          aria-describedby="bc-approval-desc"
        >
          <div className="bc-dialog-header">
            <div>
              <DialogTitle>{t('人工安全确认（CSCAP）', 'Human Security Confirmation (CSCAP)')}</DialogTitle>
              <DialogDescription id="bc-approval-desc">
                {t(
                  '以下变更由服务端权威计算并锁定，仅本人可手动确认执行。',
                  'This plan was computed and sealed by the server. Only a human operator may confirm.',
                )}
              </DialogDescription>
            </div>
            <DialogClose
              className="vb-icon"
              aria-label={t('关闭审批单', 'Close approval sheet')}
              data-agent-hidden=""
              disabled={submitting || cancelling}
            >
              <X size={18} />
            </DialogClose>
          </div>

          {loading && (
            <p role="status" className="vb-muted">
              {t('正在向控制面拉取审批挑战与权威差异…', 'Loading sealed challenge and server diff…')}
            </p>
          )}

          {challenge && (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                <span className="bc-pill" data-tone={challenge.riskTier === 'R3' ? 'rose' : 'pollen'}>
                  {challenge.riskTier}
                </span>
                <span className="bc-pill" data-tone="sky">{challenge.commandId}</span>
                {affectedCount !== undefined && (
                  <span className="bc-pill">
                    {t(`影响 ${affectedCount} 条记录`, `Affects ${affectedCount} record(s)`)}
                  </span>
                )}
                <span
                  className="bc-pill"
                  data-tone={expired ? 'rose' : 'pollen'}
                  style={{ marginInlineStart: 'auto' }}
                >
                  <Clock3 size={13} aria-hidden="true" />
                  {expired
                    ? t('已过期', 'Expired')
                    : `${t('剩余有效', 'TTL')} ${formatCountdown(remainingMs)}`}
                </span>
              </div>

              <div className="bc-approval-summary">
                {challenge.spokenSummary || t('请核对下方服务端计划差异后确认执行。', 'Review the server diff below before confirming.')}
              </div>

              {warnings.length > 0 && (
                <div className="bc-csv-list" role="note" aria-label={t('审批风险提示', 'Approval warnings')}>
                  {warnings.map((warning, idx) => (
                    <div key={`${idx}:${warning}`} className="bc-csv-row" data-tone="pollen">
                      {warning}
                    </div>
                  ))}
                </div>
              )}

              <div>
                <div className="bc-nav-kicker" style={{ marginBottom: '8px' }}>
                  {t('服务端权威变更差异（Canonical Plan Diff）', 'Server-Computed Canonical Plan Diff')}
                </div>
                {diffRows.length === 0 ? (
                  <pre className="bc-csv-row" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                    {formatValue(challenge.canonicalPlan)}
                  </pre>
                ) : (
                  <ul className="bc-diff-list">
                    {diffRows.map((row, idx) => (
                      <li key={`${row.path}:${idx}`} className="bc-diff-item" data-kind={row.kind}>
                        <span className="bc-diff-path">
                          {row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : '~'} {row.path}
                        </span>
                        <span className="bc-diff-values">
                          {row.kind === 'changed'
                            ? `${formatValue(row.before)} → ${formatValue(row.after)}`
                            : row.kind === 'added'
                              ? formatValue(row.after)
                              : formatValue(row.before)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="bc-crypto-meta">
                <span>
                  {storedKey
                    ? t(`签名模式：P-256 设备密钥 (${storedKey.deviceLabel})`, `Mode: P-256 Device Key (${storedKey.deviceLabel})`)
                    : t('签名模式：受信任审批门户（Challenge Nonce）', 'Mode: Trusted Portal (Challenge Nonce)')}
                </span>
                <span>Plan: {challenge.planDigest.slice(0, 12)}…</span>
                <span>State: {challenge.baseStateHash.slice(0, 12)}…</span>
              </div>
            </>
          )}

          {error && (
            <div className="bc-alert" role="alert">
              {error}
            </div>
          )}

          <div className="bc-approval-footer">
            <Button
              type="button"
              className="bc-btn-danger"
              data-agent-hidden=""
              disabled={loading || submitting || cancelling}
              onClick={() => void handleCancel()}
            >
              {cancelling ? t('正在取消…', 'Cancelling…') : t('拒绝并取消', 'Reject & Cancel')}
            </Button>
            <Button
              type="button"
              className="bc-btn-dew air-dew"
              data-agent-hidden=""
              disabled={loading || !challenge || submitting || cancelling || expired}
              onClick={() => void handleConfirm()}
            >
              <Check size={16} aria-hidden="true" />
              {submitting ? t('正在确认执行…', 'Confirming…') : t('确认执行', 'Confirm Action')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>,
    document.body,
  )
}
