'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Button } from '@ui-sdk/react/button'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import type {
  ScenarioCatalogResponse,
  ScenarioEntityCounts,
  ScenarioLoadResponse,
  ScenarioPackDescriptor,
} from '../../packages/contracts/business'
import type { BusinessClient } from '../../packages/client-runtime/business'
import { getLocale, t, useLocale } from '../../packages/ui/i18n'
import { Check, RefreshCcw, Sparkles, X } from '../../packages/ui/icons'
import { errorMessage } from './ui'

export type BusinessScenarioDialogProps = {
  open: boolean
  client: BusinessClient
  initialCatalog?: ScenarioCatalogResponse | null
  onOpenChange: (open: boolean) => void
  onLoaded: (result: ScenarioLoadResponse, pack?: ScenarioPackDescriptor) => void
  onReset: (result: ScenarioLoadResponse) => void
}

function formatCountBadges(counts: ScenarioEntityCounts, zh: boolean): string[] {
  const entries: Array<[number, string, string]> = [
    [counts.members, '会员', 'members'],
    [counts.employees, '员工', 'staff'],
    [counts.services, '服务', 'services'],
    [counts.appointments, '预约', 'appts'],
    [counts.tasks, '任务', 'tasks'],
    [counts.knowledgeDocs, '知识文档', 'KB docs'],
    [counts.analyticsArtifacts, '分析报表', 'reports'],
    [counts.pendingApprovals, '待审批', 'approvals'],
  ]
  return entries
    .filter(([val]) => val > 0)
    .map(([val, zhLabel, enLabel]) => (zh ? `${val} ${zhLabel}` : `${val} ${enLabel}`))
}

export function BusinessScenarioDialog({
  open,
  client,
  initialCatalog = null,
  onOpenChange,
  onLoaded,
  onReset,
}: BusinessScenarioDialogProps) {
  useLocale()
  const zh = getLocale() !== 'en'

  const [catalog, setCatalog] = useState<ScenarioCatalogResponse | null>(initialCatalog)
  const [selectedPackId, setSelectedPackId] = useState<string>(
    initialCatalog?.activePackId ?? initialCatalog?.packs[0]?.packId ?? '',
  )
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [error, setError] = useState('')

  const fetchCatalog = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const next = await client.listScenarios()
      setCatalog(next)
      setSelectedPackId((prev) => {
        if (prev && next.packs.some((p) => p.packId === prev)) return prev
        return next.activePackId ?? next.packs[0]?.packId ?? ''
      })
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    if (!open) return
    void fetchCatalog()
  }, [open, fetchCatalog])

  useEffect(() => {
    if (initialCatalog && !catalog) {
      setCatalog(initialCatalog)
      setSelectedPackId(initialCatalog.activePackId ?? initialCatalog.packs[0]?.packId ?? '')
    }
  }, [initialCatalog, catalog])

  const selectedPack = useMemo(
    () => catalog?.packs.find((p) => p.packId === selectedPackId) ?? catalog?.packs[0] ?? null,
    [catalog, selectedPackId],
  )

  async function handleLoadSelected() {
    if (!selectedPack || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const res = await client.loadScenario(selectedPack.packId)
      onLoaded(res, selectedPack)
      onOpenChange(false)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleConfirmReset() {
    if (submitting) return
    setSubmitting(true)
    setError('')
    try {
      const res = await client.resetScenario()
      setResetConfirmOpen(false)
      onReset(res)
      onOpenChange(false)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSubmitting(false)
    }
  }

  if (!open) return null

  const liveCounts = catalog?.liveCounts
  const activePack = catalog?.packs.find((p) => p.packId === catalog.activePackId) ?? null

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !submitting) onOpenChange(false)
        }}
      >
        <DialogBackdrop className="vb-overlay" />
        <DialogContent className="bc-dialog bc-dialog-wide bc-scenario-dialog" initialFocus="content">
          <div className="bc-dialog-header">
            <div>
              <span className="bc-nav-kicker">
                {t('场景演练库 · Vivian 俱乐部', 'Scenario Library · Vivian Club')}
              </span>
              <DialogTitle>{t('选择黄金业务场景', 'Choose Golden Scenario')}</DialogTitle>
              <DialogDescription>
                {t(
                  '一键装载真实可交互的会员、教练排班、预约、知识库引文、分析报表与待审批业务数据；您的登录账号与安全审批密钥始终保留。',
                  'Load rich interactive members, staff, appointments, KB docs, analytics artifacts, and approvals while preserving your login account and approval keys.',
                )}
              </DialogDescription>
            </div>
            <DialogClose
              className="vb-icon"
              aria-label={t('关闭黄金场景弹窗', 'Close golden scenario dialog')}
              disabled={submitting}
            >
              <X size={18} aria-hidden="true" />
            </DialogClose>
          </div>

          {liveCounts && (
            <div className="bc-scenario-live-strip" role="status">
              <div className="bc-scenario-live-meta">
                <span className="bc-pill" data-tone={activePack ? 'leaf' : 'sky'}>
                  <Sparkles size={12} aria-hidden="true" />
                  {activePack
                    ? t(`当前场景：${activePack.title}`, `Active: ${activePack.titleEn}`)
                    : t('当前空间：自定义 / 空白', 'Active: Custom / Blank')}
                </span>
                <span className="fioly-dt-cell-sub">
                  {t('当前实况：', 'Live counts: ')}
                  {formatCountBadges(liveCounts, zh).join(' · ') || t('暂无业务记录', 'No business records')}
                </span>
              </div>
            </div>
          )}

          {loading && !catalog ? (
            <p role="status" className="vb-muted">
              {t('正在加载黄金场景目录…', 'Loading golden scenario catalog…')}
            </p>
          ) : (
            <div className="bc-scenario-grid" role="group" aria-label={t('可选黄金场景列表', 'Available golden scenarios')}>
              {(catalog?.packs ?? []).map((pack) => {
                const isSelected = pack.packId === selectedPack?.packId
                const isActive = pack.packId === catalog?.activePackId
                const title = zh ? pack.title : pack.titleEn
                const badge = zh ? pack.badge : pack.badgeEn
                const summary = zh ? pack.summary : pack.summaryEn
                const countBadges = formatCountBadges(pack.estimatedCounts, zh)

                return (
                  <Button
                    key={pack.packId}
                    type="button"
                    className="bc-scenario-card"
                    data-selected={isSelected ? 'true' : undefined}
                    aria-pressed={isSelected}
                    aria-label={`${t('选择场景', 'Select scenario')} ${title}`}
                    disabled={submitting}
                    onClick={() => setSelectedPackId(pack.packId)}
                  >
                    <div className="bc-scenario-card-top">
                      <span className="bc-pill" data-tone="sky">{badge}</span>
                      <div className="bc-scenario-card-status">
                        {isActive && (
                          <span className="bc-pill" data-tone="leaf">
                            {t('已载入', 'Loaded')}
                          </span>
                        )}
                        <span className="bc-scenario-check" data-selected={isSelected ? 'true' : undefined} aria-hidden="true">
                          {isSelected && <Check size={12} />}
                        </span>
                      </div>
                    </div>

                    <strong className="bc-scenario-card-title">{title}</strong>
                    <p className="bc-scenario-card-summary">{summary}</p>

                    {pack.highlights.length > 0 && (
                      <ul className="bc-scenario-highlights">
                        {pack.highlights.slice(0, 4).map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    )}

                    <div className="bc-scenario-counts">
                      {countBadges.map((label) => (
                        <span key={label} className="bc-pill">{label}</span>
                      ))}
                    </div>
                  </Button>
                )
              })}
            </div>
          )}

          {error && (
            <div className="bc-alert" role="alert">
              {error}
            </div>
          )}

          <div className="bc-scenario-footer">
            <Button
              type="button"
              className="bc-btn-danger"
              disabled={submitting}
              onClick={() => setResetConfirmOpen(true)}
            >
              <RefreshCcw size={14} aria-hidden="true" />
              {t('重置清空业务数据', 'Reset Business Data')}
            </Button>

            <div className="bc-scenario-footer-right">
              <DialogClose className="bc-btn-ghost" disabled={submitting}>
                {t('取消选择', 'Cancel')}
              </DialogClose>
              <Button
                type="button"
                className="bc-btn-primary"
                disabled={submitting || !selectedPack}
                data-agent-confirm={t(
                  `载入黄金场景「${selectedPack?.title ?? ''}」并替换当前演示业务数据（保留账号与安全密钥）`,
                  `Load golden scenario "${selectedPack?.titleEn ?? ''}" and replace demo business data`,
                )}
                onClick={() => void handleLoadSelected()}
              >
                <Sparkles size={15} aria-hidden="true" />
                {submitting
                  ? t('正在载入场景…', 'Loading scenario…')
                  : t('载入所选黄金场景', 'Load Selected Scenario')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {resetConfirmOpen && (
        <AlertDialog
          open={resetConfirmOpen}
          onOpenChange={(next, details) => {
            if (!next && details.returnValue === 'confirm') {
              void handleConfirmReset()
              return
            }
            setResetConfirmOpen(next)
          }}
        >
          <AlertDialogBackdrop className="vb-overlay" />
          <AlertDialogContent className="bc-dialog" initialFocus="content">
            <AlertDialogTitle>{t('确认重置业务空间数据', 'Confirm Business Data Reset')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                '将清空当前业务空间内的会员、员工、服务、预约、任务、知识库与分析报表；您的登录账号、安全审批密钥与助手配置将被完整保留。',
                'This clears business records, KB docs, and analytics reports while preserving your login account, approval keys, and assistant settings.',
              )}
            </AlertDialogDescription>
            <div className="bc-approval-footer">
              <AlertDialogClose className="bc-btn-petal" disabled={submitting}>
                {t('保留当前数据', 'Keep Data')}
              </AlertDialogClose>
              <AlertDialogClose
                value="confirm"
                className="bc-btn-danger"
                disabled={submitting}
                data-agent-confirm={t('清空当前业务空间全部演示数据（保留账号与安全密钥）', 'Reset all business demo data while keeping auth and keys')}
              >
                {submitting ? t('重置中…', 'Resetting…') : t('确认清空重置', 'Confirm Reset')}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}
