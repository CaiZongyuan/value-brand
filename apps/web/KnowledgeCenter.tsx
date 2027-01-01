'use client'

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import { t, useLocale } from '../../packages/ui/i18n'
import { BookOpen, Check, ChevronDown, FileText, Search, Sparkles } from '../../packages/ui/icons'
import './analytics-studio.css'

export type KnowledgeVisibility =
  | 'member_published'
  | 'staff_published'
  | 'owner_private'
  | 'draft'

export interface KnowledgeCitation {
  fileId: string
  versionId: string
  relPath: string
  heading: string
  lineStart?: number
  lineEnd?: number
  page?: number
}

export interface KnowledgeSearchHit {
  chunkId: string
  fileId: string
  versionId: string
  title: string
  folder: string
  visibility: KnowledgeVisibility
  snippet: string
  matchedTerms?: readonly string[]
  score?: number
  citation: KnowledgeCitation
  updatedAtMs: number
}

export interface KnowledgeDocumentSection {
  heading: string
  lineStart: number
  lineEnd: number
  page?: number
  body: string
}

export interface KnowledgeDocument {
  fileId: string
  versionId: string
  publishedVersionId: string | null
  versionNumber: number
  title: string
  folder: string
  relPath: string
  visibility: KnowledgeVisibility
  status: 'draft' | 'published' | 'withdrawn'
  summary?: string
  content: string
  sections?: readonly KnowledgeDocumentSection[]
  updatedBy?: string
  updatedAtMs: number
}

export interface KnowledgePublishPreview {
  fileId: string
  versionId: string
  targetVisibility: Exclude<KnowledgeVisibility, 'draft'>
  title: string
  relPath: string
  affectedAudience: string
  summary: string
  warnings?: readonly string[]
}

export interface KnowledgeFocusTarget {
  docId?: string
  relPath?: string
  heading?: string
  lineStart?: number
  lineEnd?: number
  nonce: number
}

export interface KnowledgeCenterProps {
  documents: readonly KnowledgeDocument[]
  folders?: readonly string[]
  focusedCitation?: KnowledgeFocusTarget | null
  loadingDocId?: string | null
  headerActions?: ReactNode
  onSelectDocument?: (doc: KnowledgeDocument) => void
  onSearch?: (params: {
    query: string
    visibility: KnowledgeVisibility | 'all'
    folder: string
  }) => Promise<KnowledgeSearchHit[]> | KnowledgeSearchHit[]
  onOpenCitation?: (citation: KnowledgeCitation, doc?: KnowledgeDocument) => void
  onPreviewPublish?: (
    doc: KnowledgeDocument,
    targetVisibility: Exclude<KnowledgeVisibility, 'draft'>,
  ) => Promise<KnowledgePublishPreview> | KnowledgePublishPreview
  onConfirmPublish?: (
    doc: KnowledgeDocument,
    targetVisibility: Exclude<KnowledgeVisibility, 'draft'>,
  ) => Promise<void> | void
  onWithdraw?: (doc: KnowledgeDocument) => Promise<void> | void
  canPublish?: boolean
  className?: string
}

const VISIBILITY_OPTIONS: ReadonlyArray<{
  value: KnowledgeVisibility | 'all'
  zh: string
  en: string
  tone?: 'leaf' | 'sky' | 'pollen'
}> = [
  { value: 'all', zh: '全部', en: 'All' },
  { value: 'member_published', zh: '会员可见', en: 'Member Published', tone: 'leaf' },
  { value: 'staff_published', zh: '员工可见', en: 'Staff Published', tone: 'sky' },
  { value: 'owner_private', zh: '店主私有', en: 'Owner Private', tone: 'pollen' },
  { value: 'draft', zh: '草稿', en: 'Draft' },
]

const PUBLISH_TARGETS: ReadonlyArray<{
  value: Exclude<KnowledgeVisibility, 'draft'>
  zh: string
  en: string
}> = [
  { value: 'staff_published', zh: '员工可见 (staff_published)', en: 'Staff Published' },
  { value: 'member_published', zh: '会员可见 (member_published)', en: 'Member Published' },
  { value: 'owner_private', zh: '仅店主私有 (owner_private)', en: 'Owner Private' },
]

function visibilityMeta(visibility: KnowledgeVisibility): { label: string; tone?: 'leaf' | 'sky' | 'pollen' } {
  const found = VISIBILITY_OPTIONS.find((item) => item.value === visibility)
  return {
    label: found ? t(found.zh, found.en) : visibility,
    tone: found?.tone,
  }
}

export function formatCitationLabel(citation: KnowledgeCitation): string {
  const loc =
    citation.page !== undefined
      ? `p.${citation.page}`
      : citation.lineStart !== undefined
        ? citation.lineEnd !== undefined && citation.lineEnd !== citation.lineStart
          ? `L${citation.lineStart}–L${citation.lineEnd}`
          : `L${citation.lineStart}`
        : ''
  return [citation.relPath, citation.heading, loc].filter(Boolean).join(' · ')
}

function extractCjkFriendlyTerms(query: string): string[] {
  const normalized = query.trim()
  if (!normalized) return []
  const terms = new Set<string>()
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue
    terms.add(part)
    const cjkRuns = part.match(/[\u4e00-\u9fff]+/g)
    if (cjkRuns) {
      for (const run of cjkRuns) {
        if (run.length <= 2) {
          terms.add(run)
        } else {
          for (let i = 0; i < run.length - 1; i++) {
            terms.add(run.slice(i, i + 2))
          }
        }
      }
    }
  }
  return [...terms].sort((a, b) => b.length - a.length)
}

function runLocalSearch(
  documents: readonly KnowledgeDocument[],
  query: string,
  visibility: KnowledgeVisibility | 'all',
  folder: string,
): KnowledgeSearchHit[] {
  const terms = extractCjkFriendlyTerms(query)
  const lowerTerms = terms.map((term) => term.toLowerCase())
  const hits: KnowledgeSearchHit[] = []

  for (const doc of documents) {
    if (visibility !== 'all' && doc.visibility !== visibility) continue
    if (folder !== '__all' && doc.folder !== folder) continue

    const sections: readonly KnowledgeDocumentSection[] =
      doc.sections && doc.sections.length > 0
        ? doc.sections
        : [{ heading: doc.title, lineStart: 1, lineEnd: Math.max(1, doc.content.split('\n').length), body: doc.content }]

    if (lowerTerms.length === 0) {
      const first = sections[0]
      hits.push({
        chunkId: `${doc.fileId}:${doc.versionId}:0`,
        fileId: doc.fileId,
        versionId: doc.versionId,
        title: doc.title,
        folder: doc.folder,
        visibility: doc.visibility,
        snippet: (doc.summary ?? first.body).slice(0, 140),
        matchedTerms: [],
        citation: {
          fileId: doc.fileId,
          versionId: doc.versionId,
          relPath: doc.relPath,
          heading: first.heading,
          lineStart: first.lineStart,
          lineEnd: first.lineEnd,
          page: first.page,
        },
        updatedAtMs: doc.updatedAtMs,
      })
      continue
    }

    for (let idx = 0; idx < sections.length; idx++) {
      const sec = sections[idx]
      const haystack = `${doc.title} ${doc.relPath} ${sec.heading} ${sec.body}`.toLowerCase()
      const matched = terms.filter((term) => haystack.includes(term.toLowerCase()))
      if (matched.length === 0) continue

      const bodyLower = sec.body.toLowerCase()
      let matchIdx = -1
      for (const term of matched) {
        const pos = bodyLower.indexOf(term.toLowerCase())
        if (pos >= 0) {
          matchIdx = pos
          break
        }
      }
      const start = matchIdx > 32 ? matchIdx - 32 : 0
      const excerpt = sec.body.slice(start, start + 150)
      hits.push({
        chunkId: `${doc.fileId}:${doc.versionId}:${idx}`,
        fileId: doc.fileId,
        versionId: doc.versionId,
        title: doc.title,
        folder: doc.folder,
        visibility: doc.visibility,
        snippet: `${start > 0 ? '…' : ''}${excerpt}${start + 150 < sec.body.length ? '…' : ''}`,
        matchedTerms: matched,
        score: matched.length,
        citation: {
          fileId: doc.fileId,
          versionId: doc.versionId,
          relPath: doc.relPath,
          heading: sec.heading,
          lineStart: sec.lineStart,
          lineEnd: sec.lineEnd,
          page: sec.page,
        },
        updatedAtMs: doc.updatedAtMs,
      })
    }
  }

  return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updatedAtMs - a.updatedAtMs)
}

function renderHighlightedSnippet(snippet: string, terms: readonly string[]): ReactNode {
  const unique = [...new Set(terms.filter((t) => t.trim().length > 0))].sort((a, b) => b.length - a.length)
  if (unique.length === 0) return snippet
  const escaped = unique.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = snippet.split(regex)
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={`${idx}-${part}`} className="kc-highlight">
        {part}
      </mark>
    ) : (
      <span key={`${idx}-${part}`}>{part}</span>
    ),
  )
}

export function KnowledgeCenter({
  documents: initialDocuments,
  folders: explicitFolders,
  focusedCitation = null,
  loadingDocId = null,
  headerActions,
  onSelectDocument,
  onSearch,
  onOpenCitation,
  onPreviewPublish,
  onConfirmPublish,
  onWithdraw,
  canPublish = true,
  className,
}: KnowledgeCenterProps) {
  useLocale()

  const [docs, setDocs] = useState<KnowledgeDocument[]>(() => [...initialDocuments])
  useEffect(() => {
    setDocs([...initialDocuments])
  }, [initialDocuments])

  const [query, setQuery] = useState('')
  const [visibility, setVisibility] = useState<KnowledgeVisibility | 'all'>('all')
  const [folder, setFolder] = useState<string>('__all')
  const [hits, setHits] = useState<KnowledgeSearchHit[]>(() => runLocalSearch(initialDocuments, '', 'all', '__all'))
  const [searching, setSearching] = useState(false)

  const [selectedFileId, setSelectedFileId] = useState<string | null>(initialDocuments[0]?.fileId ?? null)
  const [activeCitation, setActiveCitation] = useState<KnowledgeCitation | null>(null)

  const [publishOpen, setPublishOpen] = useState(false)
  const [publishTarget, setPublishTarget] = useState<Exclude<KnowledgeVisibility, 'draft'>>('staff_published')
  const [publishPreview, setPublishPreview] = useState<KnowledgePublishPreview | null>(null)
  const [withdrawOpen, setWithdrawOpen] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')

  const folderList = useMemo(() => {
    const set = new Set<string>(explicitFolders ?? [])
    for (const doc of docs) {
      if (doc.folder) set.add(doc.folder)
    }
    return [...set].sort()
  }, [docs, explicitFolders])

  const folderItems = useMemo(
    () => [
      { value: '__all', label: t('全部目录', 'All Folders') },
      ...folderList.map((name) => ({ value: name, label: name })),
    ],
    [folderList],
  )

  const publishTargetItems = useMemo(
    () => PUBLISH_TARGETS.map((item) => ({ value: item.value, label: t(item.zh, item.en) })),
    [],
  )

  const executeSearch = useCallback(
    async (nextQuery: string, nextVis: KnowledgeVisibility | 'all', nextFolder: string) => {
      setSearching(true)
      setError('')
      try {
        const result = onSearch
          ? await onSearch({ query: nextQuery, visibility: nextVis, folder: nextFolder === '__all' ? '' : nextFolder })
          : runLocalSearch(docs, nextQuery, nextVis, nextFolder)
        setHits(result)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setSearching(false)
      }
    },
    [docs, onSearch],
  )

  useEffect(() => {
    void executeSearch(query, visibility, folder)
  }, [executeSearch, folder, query, visibility])

  const selectedDoc = useMemo(
    () => docs.find((d) => d.fileId === selectedFileId) ?? docs[0] ?? null,
    [docs, selectedFileId],
  )

  useEffect(() => {
    if (!focusedCitation || docs.length === 0) return
    const match = docs.find(
      (doc) =>
        (focusedCitation.docId && doc.fileId === focusedCitation.docId) ||
        (focusedCitation.relPath && doc.relPath === focusedCitation.relPath),
    )
    if (!match) return
    setSelectedFileId(match.fileId)
    setActiveCitation({
      fileId: match.fileId,
      versionId: match.versionId,
      relPath: focusedCitation.relPath ?? match.relPath,
      heading: focusedCitation.heading ?? match.title,
      lineStart: focusedCitation.lineStart,
      lineEnd: focusedCitation.lineEnd,
    })
    onSelectDocument?.(match)
  }, [docs, focusedCitation, onSelectDocument])

  useEffect(() => {
    if (selectedDoc && !selectedDoc.content && !(selectedDoc.sections && selectedDoc.sections.length > 0)) {
      onSelectDocument?.(selectedDoc)
    }
  }, [onSelectDocument, selectedDoc])

  const publishedCount = useMemo(() => docs.filter((d) => d.status === 'published').length, [docs])
  const draftCount = useMemo(() => docs.filter((d) => d.status === 'draft').length, [docs])

  function handleCitationClick(hit: KnowledgeSearchHit) {
    const doc = docs.find((d) => d.fileId === hit.fileId)
    setSelectedFileId(hit.fileId)
    setActiveCitation(hit.citation)
    if (doc) onSelectDocument?.(doc)
    onOpenCitation?.(hit.citation, doc)
  }

  async function openPublishModal(doc: KnowledgeDocument) {
    setError('')
    setFeedback('')
    const defaultTarget: Exclude<KnowledgeVisibility, 'draft'> =
      doc.visibility === 'draft' ? 'staff_published' : doc.visibility
    setPublishTarget(defaultTarget)
    await refreshPublishPreview(doc, defaultTarget)
    setPublishOpen(true)
  }

  async function refreshPublishPreview(
    doc: KnowledgeDocument,
    target: Exclude<KnowledgeVisibility, 'draft'>,
  ) {
    if (onPreviewPublish) {
      const preview = await onPreviewPublish(doc, target)
      setPublishPreview(preview)
      return
    }
    setPublishPreview({
      fileId: doc.fileId,
      versionId: doc.versionId,
      targetVisibility: target,
      title: doc.title,
      relPath: doc.relPath,
      affectedAudience: visibilityMeta(target).label,
      summary: t(
        `将 ${doc.relPath}（版本 v${doc.versionNumber}）发布为「${visibilityMeta(target).label}」，并建立 SQLite FTS5 引文索引。`,
        `Publish ${doc.relPath} (v${doc.versionNumber}) as "${visibilityMeta(target).label}" into SQLite FTS5 index.`,
      ),
      warnings:
        target === 'member_published'
          ? [t('发布后所有已授权会员及客服助手均可检索该版本内容。', 'Authorized members and assistants will be able to search this version.')]
          : undefined,
    })
  }

  async function handleConfirmPublish() {
    if (!selectedDoc) return
    setBusyAction(true)
    setError('')
    try {
      await onConfirmPublish?.(selectedDoc, publishTarget)
      setDocs((prev) =>
        prev.map((doc) =>
          doc.fileId === selectedDoc.fileId
            ? {
                ...doc,
                status: 'published',
                visibility: publishTarget,
                publishedVersionId: doc.versionId,
              }
            : doc,
        ),
      )
      setPublishOpen(false)
      setFeedback(
        t(
          `已发布「${selectedDoc.title}」（v${selectedDoc.versionNumber} · ${visibilityMeta(publishTarget).label}）。`,
          `Published "${selectedDoc.title}" (v${selectedDoc.versionNumber} · ${visibilityMeta(publishTarget).label}).`,
        ),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  async function handleConfirmWithdraw() {
    if (!selectedDoc) return
    setBusyAction(true)
    setError('')
    try {
      await onWithdraw?.(selectedDoc)
      setDocs((prev) =>
        prev.map((doc) =>
          doc.fileId === selectedDoc.fileId
            ? {
                ...doc,
                status: 'withdrawn',
                visibility: 'draft',
                publishedVersionId: null,
              }
            : doc,
        ),
      )
      setWithdrawOpen(false)
      setFeedback(
        t(
          `已撤回「${selectedDoc.title}」，该文档已即时移出检索索引。`,
          `Withdrew "${selectedDoc.title}"; removed immediately from search index.`,
        ),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  return (
    <div className={`kc-shell${className ? ` ${className}` : ''}`} data-testid="knowledge-center">
      <header className="kc-header">
        <div className="kc-header-copy">
          <h2>{t('企业知识库', 'Knowledge Center')}</h2>
          <p>
            {t(
              'SQLite FTS5 中英文双字切分检索 · ACL 严格隔离 · 可点击版本引文与受控发布。',
              'SQLite FTS5 CJK-bigram search · ACL-scoped retrieval · clickable citations and controlled publishing.',
            )}
          </p>
        </div>
        <div className="kc-header-badges">
          <span className="as-pill" data-tone="leaf">
            <BookOpen size={13} aria-hidden="true" />
            {t(`已发布 ${publishedCount}`, `Published ${publishedCount}`)}
          </span>
          <span className="as-pill" data-tone="pollen">
            {t(`草稿 ${draftCount}`, `Drafts ${draftCount}`)}
          </span>
          {headerActions}
        </div>
      </header>

      <section className="as-card kc-toolbar" aria-label={t('知识检索与筛选', 'Knowledge search and filters')}>
        <div className="kc-search-row">
          <Field className="as-field">
            <FieldLabel>{t('搜索知识文档', 'Search Knowledge Base')}</FieldLabel>
            <div className="kc-search-input-wrap">
              <Search size={16} aria-hidden="true" />
              <Input
                type="search"
                className="kc-search-input"
                value={query}
                onValueChange={setQuery}
                placeholder={t('输入中文关键词、制度条款或编号（如 退卡规则、VIP-2027）…', 'Search Chinese/English terms or exact IDs…')}
              />
            </div>
          </Field>

          <Field className="as-field">
            <FieldLabel>{t('目录筛选', 'Folder Filter')}</FieldLabel>
            <Select
              items={folderItems}
              value={folder}
              onValueChange={(value) => setFolder(value ?? '__all')}
            >
              <SelectTrigger className="as-select-trigger">
                <SelectValue />
                <ChevronDown size={15} aria-hidden="true" />
              </SelectTrigger>
              <SelectContent className="as-select-content">
                {folderItems.map((item) => (
                  <SelectItem key={item.value} value={item.value} className="as-select-item">
                    <span>{item.label}</span>
                    <SelectItemIndicator>
                      <Check size={14} aria-hidden="true" />
                    </SelectItemIndicator>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Button
            type="button"
            className="as-btn-petal"
            onClick={() => {
              setQuery('')
              setVisibility('all')
              setFolder('__all')
            }}
          >
            {t('重置筛选', 'Reset Filters')}
          </Button>
        </div>

        <div className="kc-filter-chips" role="group" aria-label={t('可见范围筛选', 'Visibility filter')}>
          {VISIBILITY_OPTIONS.map((opt) => {
            const active = visibility === opt.value
            const label = t(opt.zh, opt.en)
            return (
              <Button
                key={opt.value}
                type="button"
                className="kc-chip"
                data-selected={active ? '' : undefined}
                aria-pressed={active}
                aria-label={`${t('可见范围：', 'Visibility: ')}${label}`}
                onClick={() => setVisibility(opt.value)}
              >
                {label}
              </Button>
            )
          })}
        </div>

        {feedback && (
          <div className="as-status-banner" role="status">
            {feedback}
          </div>
        )}
        {error && (
          <div className="as-alert" role="alert">
            {error}
          </div>
        )}
      </section>

      <div className="kc-grid">
        <section className="as-card" aria-label={t('检索命中列表', 'Search results')}>
          <div className="vb-report-header">
            <h3 className="vb-report-title">
              {searching ? t('检索中…', 'Searching…') : t(`命中结果 (${hits.length})`, `Results (${hits.length})`)}
            </h3>
            <span className="as-pill" data-tone="sky">
              <Sparkles size={13} aria-hidden="true" />
              {t('FTS5 中英文双字切分', 'FTS5 CJK-Bigram')}
            </span>
          </div>

          {hits.length === 0 ? (
            <p className="vb-report-empty">
              {t('未找到匹配的知识片段，请尝试调整关键词或可见范围。', 'No matching knowledge snippets found.')}
            </p>
          ) : (
            <ul className="kc-results-list">
              {hits.map((hit) => {
                const vis = visibilityMeta(hit.visibility)
                const isSelected = selectedDoc?.fileId === hit.fileId
                const citationLabel = formatCitationLabel(hit.citation)
                return (
                  <li key={hit.chunkId} className="kc-hit-card" data-selected={isSelected ? '' : undefined}>
                    <div className="kc-hit-top">
                      <h4 className="kc-hit-title">{hit.title}</h4>
                      <span className="as-pill" data-tone={vis.tone}>
                        {vis.label}
                      </span>
                    </div>
                    <p className="kc-hit-snippet">
                      {renderHighlightedSnippet(
                        hit.snippet,
                        hit.matchedTerms && hit.matchedTerms.length > 0
                          ? hit.matchedTerms
                          : extractCjkFriendlyTerms(query),
                      )}
                    </p>
                    <Button
                      type="button"
                      className="kc-citation-btn"
                      aria-label={`${t('打开引文', 'Open citation')} ${citationLabel}`}
                      onClick={() => handleCitationClick(hit)}
                    >
                      <FileText size={13} aria-hidden="true" />
                      <span>{citationLabel}</span>
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="as-card" aria-label={t('文档详情与版本控制', 'Document viewer')}>
          {!selectedDoc ? (
            <p className="vb-report-empty">{t('选择左侧引文以查看文档详情。', 'Select a citation to inspect the document.')}</p>
          ) : (
            <>
              <div className="kc-detail-head">
                <div>
                  <div className="vb-report-badges">
                    <span className="as-pill" data-tone={visibilityMeta(selectedDoc.visibility).tone}>
                      {visibilityMeta(selectedDoc.visibility).label}
                    </span>
                    <span className="as-pill" data-tone="sky">
                      {`v${selectedDoc.versionNumber} · ${selectedDoc.versionId}`}
                    </span>
                    <span className="as-pill" data-tone={selectedDoc.status === 'published' ? 'leaf' : 'pollen'}>
                      {selectedDoc.status === 'published'
                        ? t('已发布生效', 'Published')
                        : selectedDoc.status === 'withdrawn'
                          ? t('已撤回', 'Withdrawn')
                          : t('草稿未发布', 'Draft')}
                    </span>
                  </div>
                  <h3>{selectedDoc.title}</h3>
                  <div className="kc-detail-path">{selectedDoc.relPath}</div>
                </div>

                {canPublish && (
                  <div className="kc-detail-actions">
                    {selectedDoc.status !== 'published' ? (
                      <Button
                        type="button"
                        className="as-btn-primary"
                        onClick={() => void openPublishModal(selectedDoc)}
                      >
                        {t('发布知识文档', 'Publish Document')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        className="as-btn-danger"
                        onClick={() => setWithdrawOpen(true)}
                      >
                        {t('撤回发布文档', 'Withdraw Document')}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {activeCitation && activeCitation.fileId === selectedDoc.fileId && (
                <div className="as-status-banner" role="status">
                  {t('当前定位引文：', 'Active citation: ')}
                  {formatCitationLabel(activeCitation)}
                </div>
              )}

              {loadingDocId === selectedDoc.fileId ? (
                <p className="vb-report-empty" role="status">
                  {t('正在加载文档正文与章节引文…', 'Loading document body and sections…')}
                </p>
              ) : selectedDoc.sections && selectedDoc.sections.length > 0 ? (
                selectedDoc.sections.map((section) => {
                  const isCited =
                    activeCitation?.fileId === selectedDoc.fileId &&
                    (activeCitation.heading === section.heading ||
                      (activeCitation.lineStart !== undefined &&
                        activeCitation.lineStart >= section.lineStart &&
                        activeCitation.lineStart <= section.lineEnd))
                  const locLabel =
                    section.page !== undefined
                      ? `p.${section.page}`
                      : `L${section.lineStart}–L${section.lineEnd}`
                  return (
                    <article
                      key={`${selectedDoc.fileId}-${section.heading}-${section.lineStart}`}
                      className="kc-section-block"
                      data-cited={isCited ? '' : undefined}
                    >
                      <div className="kc-section-heading">
                        <span>{section.heading}</span>
                        <span className="kc-section-loc">{locLabel}</span>
                      </div>
                      <p className="kc-section-body">{section.body}</p>
                    </article>
                  )
                })
              ) : (
                <article className="kc-section-block">
                  <p className="kc-section-body">
                    {selectedDoc.content || t('暂无正文内容。', 'No document content available.')}
                  </p>
                </article>
              )}
            </>
          )}
        </section>
      </div>

      {publishOpen && (
        <AlertDialog
          open={publishOpen}
          onOpenChange={(open, details) => {
            if (!open && details.returnValue === 'confirm') {
              void handleConfirmPublish()
              return
            }
            setPublishOpen(open)
          }}
        >
          <AlertDialogBackdrop className="vb-overlay" />
          <AlertDialogContent className="as-dialog-content">
            <AlertDialogTitle>{t('发布知识文档确认（CSCAP 预检）', 'Confirm Knowledge Publication')}</AlertDialogTitle>
            <AlertDialogDescription>
              {publishPreview?.summary ??
                t('请核对发布目标可见范围与影响受众，确认后立即生效。', 'Review visibility scope before publishing.')}
            </AlertDialogDescription>

            {selectedDoc && (
              <Field className="as-field">
                <FieldLabel>{t('发布目标可见范围', 'Target Visibility Scope')}</FieldLabel>
                <Select
                  items={publishTargetItems}
                  value={publishTarget}
                  onValueChange={(next) => {
                    if (!next) return
                    const typed = next as Exclude<KnowledgeVisibility, 'draft'>
                    setPublishTarget(typed)
                    void refreshPublishPreview(selectedDoc, typed)
                  }}
                >
                  <SelectTrigger className="as-select-trigger">
                    <SelectValue />
                    <ChevronDown size={15} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent className="as-select-content">
                    {PUBLISH_TARGETS.map((item) => (
                      <SelectItem key={item.value} value={item.value} className="as-select-item">
                        <span>{t(item.zh, item.en)}</span>
                        <SelectItemIndicator>
                          <Check size={14} aria-hidden="true" />
                        </SelectItemIndicator>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}

            {publishPreview && (
              <div className="as-dialog-preview-box">
                <span>{`${t('文档路径：', 'Path: ')}${publishPreview.relPath}`}</span>
                <span>{`${t('发布版本：', 'Version: ')}${publishPreview.versionId}`}</span>
                <span>{`${t('受众范围：', 'Audience: ')}${publishPreview.affectedAudience}`}</span>
                {publishPreview.warnings?.map((warn) => (
                  <span key={warn} className="as-pill" data-tone="pollen">
                    {warn}
                  </span>
                ))}
              </div>
            )}

            <div className="as-dialog-footer">
              <AlertDialogClose className="as-btn-petal" disabled={busyAction}>
                {t('取消发布', 'Cancel')}
              </AlertDialogClose>
              <AlertDialogClose
                value="confirm"
                className="as-btn-dew air-dew"
                disabled={busyAction}
                data-agent-confirm="发布知识文档并向所选受众开放检索"
              >
                {busyAction ? t('发布中…', 'Publishing…') : t('确认发布文档', 'Confirm Publish')}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {withdrawOpen && (
        <AlertDialog
          open={withdrawOpen}
          onOpenChange={(open, details) => {
            if (!open && details.returnValue === 'confirm') {
              void handleConfirmWithdraw()
              return
            }
            setWithdrawOpen(open)
          }}
        >
          <AlertDialogBackdrop className="vb-overlay" />
          <AlertDialogContent className="as-dialog-content">
            <AlertDialogTitle>{t('撤回已发布文档', 'Withdraw Published Document')}</AlertDialogTitle>
            <AlertDialogDescription>
              {selectedDoc
                ? t(
                    `撤回「${selectedDoc.title}」（${selectedDoc.relPath}）后，所有成员与助手将立即无法检索此文档。`,
                    `Withdrawing "${selectedDoc.title}" (${selectedDoc.relPath}) removes it immediately from search.`,
                  )
                : ''}
            </AlertDialogDescription>
            <div className="as-dialog-footer">
              <AlertDialogClose className="as-btn-petal" disabled={busyAction}>
                {t('保持发布', 'Keep Published')}
              </AlertDialogClose>
              <AlertDialogClose
                value="confirm"
                className="as-btn-danger"
                disabled={busyAction}
                data-agent-confirm="撤回已发布知识文档并立即从检索索引中移除"
              >
                {busyAction ? t('撤回中…', 'Withdrawing…') : t('确认撤回发布', 'Confirm Withdraw')}
              </AlertDialogClose>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  )
}
