'use client'

import { useRef, useState } from 'react'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Textarea } from '@ui-sdk/react/textarea'
import type { BusinessCommandPreviewResponse } from '../../packages/contracts/business'
import type { BusinessClient } from '../../packages/client-runtime/business'
import { t, useLocale } from '../../packages/ui/i18n'
import { FileText, X } from '../../packages/ui/icons'
import { humanizeTier } from './BusinessApprovalSheet'
import { errorMessage } from './ui'

type ParsedPreviewData = {
  validRows: Record<string, unknown>[]
  errorRows: { row?: number; reason: string; raw?: unknown }[]
  dedupeWarnings: string[]
}

function extractCsvPreview(preview: BusinessCommandPreviewResponse | null): ParsedPreviewData {
  if (!preview) return { validRows: [], errorRows: [], dedupeWarnings: [] }
  const data = (preview.data && typeof preview.data === 'object' ? preview.data : {}) as Record<string, unknown>
  const after = (preview.after && typeof preview.after === 'object' ? preview.after : {}) as Record<string, unknown>

  const validSource = Array.isArray(data.validRows)
    ? data.validRows
    : Array.isArray(data.rows)
      ? data.rows
      : Array.isArray(after.rows)
        ? after.rows
        : Array.isArray(preview.after)
          ? preview.after
          : []

  const errorSource = Array.isArray(data.invalidRows)
    ? data.invalidRows
    : Array.isArray(data.errors)
      ? data.errors
      : []

  const validRows = validSource.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'))
  const errorRows = errorSource.map((item, idx) => {
    if (typeof item === 'string') return { row: idx + 1, reason: item }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      return {
        row: typeof rec.row === 'number' ? rec.row : typeof rec.line === 'number' ? rec.line : idx + 1,
        reason: String(rec.reason ?? rec.error ?? rec.message ?? JSON.stringify(rec)),
        raw: rec.raw,
      }
    }
    return { row: idx + 1, reason: String(item) }
  })

  const dedupeWarnings: string[] = [...preview.warnings]
  for (const col of preview.collisions) {
    if (typeof col === 'string') dedupeWarnings.push(col)
    else if (col && typeof col === 'object') {
      const rec = col as Record<string, unknown>
      dedupeWarnings.push(String(rec.message ?? rec.reason ?? JSON.stringify(rec)))
    }
  }
  return { validRows, errorRows, dedupeWarnings }
}

export type BusinessCsvImportProps = {
  client: BusinessClient
  onClose: () => void
  onNeedsApproval: (approvalId: string) => void
  onImported: () => void
}

export function BusinessCsvImport({
  client,
  onClose,
  onNeedsApproval,
  onImported,
}: BusinessCsvImportProps) {
  useLocale()
  const fileRef = useRef<HTMLInputElement>(null)
  const [csvText, setCsvText] = useState('')
  const [fileName, setFileName] = useState('')
  const [preview, setPreview] = useState<BusinessCommandPreviewResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const parsed = extractCsvPreview(preview)

  async function handleFileChange(file: File | undefined) {
    if (!file) return
    setFileName(file.name)
    setError('')
    try {
      const text = await file.text()
      setCsvText(text)
      setPreview(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }

  async function handlePreview() {
    const trimmed = csvText.trim()
    if (!trimmed) {
      setError(t('请先粘贴 CSV 内容或上传 .csv 文件。', 'Paste CSV content or upload a .csv file first.'))
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await client.commandPreview('member.import_csv', {
        csv: trimmed,
        csvText: trimmed,
        ...(fileName ? { fileName } : {}),
      })
      setPreview(res)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setLoading(false)
    }
  }

  async function handleSubmit() {
    const trimmed = csvText.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const res = await client.commandExecute('member.import_csv', {
        input: {
          csv: trimmed,
          csvText: trimmed,
          ...(fileName ? { fileName } : {}),
        },
        source: 'web_console_csv',
      })
      if (res.status === 'needs_confirmation' && res.approvalId) {
        onClose()
        onNeedsApproval(res.approvalId)
        return
      }
      onImported()
      onClose()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !loading && !submitting) onClose()
      }}
    >
      <DialogBackdrop className="vb-overlay" />
      <DialogContent className="bc-dialog bc-dialog-wide" initialFocus="content">
        <div className="bc-dialog-header">
          <div>
            <DialogTitle>{t('批量导入会员（CSV 预览）', 'Import Members via CSV')}</DialogTitle>
            <DialogDescription>
              {t(
                '支持上传 .csv 或直接粘贴，先经系统去重与校验，再经人工安全确认后写入。',
                'Upload or paste CSV rows. Server validates and deduplicates before human confirmation.',
              )}
            </DialogDescription>
          </div>
          <DialogClose className="vb-icon" aria-label={t('关闭 CSV 导入', 'Close CSV import')}>
            <X size={18} />
          </DialogClose>
        </div>

        <div className="bc-form">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              hidden
              aria-hidden="true"
              tabIndex={-1}
              onChange={(event) => void handleFileChange(event.target.files?.[0])}
            />
            <Button
              type="button"
              className="bc-btn-petal"
              onClick={() => fileRef.current?.click()}
            >
              <FileText size={16} aria-hidden="true" />
              {t('选择 CSV 文件', 'Choose CSV file')}
            </Button>
            {fileName && <span className="bc-pill" data-tone="sky">{fileName}</span>}
          </div>

          <Field className="bc-field" invalid={Boolean(error) || undefined}>
            <FieldLabel>{t('CSV 数据内容', 'CSV content')}</FieldLabel>
            <Textarea
              rows={5}
              value={csvText}
              onValueChange={(value) => {
                setCsvText(value)
                setPreview(null)
                if (error) setError('')
              }}
              placeholder={t(
                'name,phone,email,tier,notes\n林悦,13800138001,linyue@example.com,VIP,线下会员直接建档',
                'name,phone,email,tier,notes\nLin Yue,13800138001,linyue@example.com,VIP,Offline member profile',
              )}
            />
            {error && <FieldError match>{error}</FieldError>}
          </Field>

          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <Button
              type="button"
              className="bc-btn-petal"
              disabled={loading || submitting || !csvText.trim()}
              onClick={() => void handlePreview()}
            >
              {loading ? t('正在校验预览…', 'Validating…') : t('预览校验结果', 'Preview CSV')}
            </Button>
          </div>

          {preview && (
            <div style={{ display: 'grid', gap: '12px' }}>
              <div className="bc-csv-summary">
                <div className="bc-csv-stat">
                  <span className="bc-nav-kicker">{t('有效待导入', 'Valid rows')}</span>
                  <strong>{parsed.validRows.length || preview.affectedCount}</strong>
                </div>
                <div className="bc-csv-stat">
                  <span className="bc-nav-kicker">{t('去重提醒', 'Dedupe warnings')}</span>
                  <strong>{parsed.dedupeWarnings.length}</strong>
                </div>
                <div className="bc-csv-stat">
                  <span className="bc-nav-kicker">{t('异常错误行', 'Invalid rows')}</span>
                  <strong>{parsed.errorRows.length}</strong>
                </div>
              </div>

              {parsed.dedupeWarnings.length > 0 && (
                <div>
                  <div className="bc-nav-kicker" style={{ marginBottom: '6px' }}>
                    {t('去重与冲突提示', 'Deduplication warnings')}
                  </div>
                  <ul className="bc-csv-list">
                    {parsed.dedupeWarnings.map((warning, idx) => (
                      <li key={`warn-${idx}`} className="bc-csv-row" data-tone="pollen">
                        {warning}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {parsed.errorRows.length > 0 && (
                <div>
                  <div className="bc-nav-kicker" style={{ marginBottom: '6px' }}>
                    {t('校验失败行', 'Invalid rows')}
                  </div>
                  <ul className="bc-csv-list">
                    {parsed.errorRows.map((item, idx) => (
                      <li key={`err-${idx}`} className="bc-csv-row" data-tone="rose">
                        {t(`第 ${item.row ?? idx + 1} 行：`, `Row ${item.row ?? idx + 1}: `)}
                        {item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {parsed.validRows.length > 0 && (
                <div>
                  <div className="bc-nav-kicker" style={{ marginBottom: '6px' }}>
                    {t('待导入预览行', 'Valid preview rows')}
                  </div>
                  <ul className="bc-csv-list">
                    {parsed.validRows.map((row, idx) => (
                      <li key={`valid-${idx}`} className="bc-csv-row">
                        <strong>{String(row.name ?? row.memberId ?? `#${idx + 1}`)}</strong>
                        {' · '}
                        {String(row.phone ?? '—')}
                        {row.tier ? ` · ${humanizeTier(String(row.tier))}` : ''}
                        {' · '}
                        <span className="bc-pill">
                          {row.accountId ? t('已绑登录账号', 'Account Linked') : t('线下会员', 'Offline Profile')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="bc-approval-footer">
            <Button
              type="button"
              className="bc-btn-ghost"
              disabled={submitting}
              onClick={onClose}
            >
              {t('取消', 'Cancel')}
            </Button>
            <Button
              type="button"
              className="bc-btn-primary"
              disabled={!preview || submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting
                ? t('正在提交审批…', 'Submitting…')
                : t('提交并进入审批', 'Submit for Approval')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
