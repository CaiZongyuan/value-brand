'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@ui-sdk/react/button'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog'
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
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Textarea } from '@ui-sdk/react/textarea'
import { jsonPost, type ViewProps } from '../../packages/contracts'
import {
  ANALYTICS_ENDPOINTS,
  type AnalyticsArtifact,
  type DatasetManifest,
  type DescribeDatasetsResponse,
} from '../../packages/contracts/analytics'
import {
  KNOWLEDGE_ENDPOINTS,
  type KnowledgeDocument as ApiKnowledgeDocument,
  type KnowledgeSearchResponse,
  type KnowledgeSpace,
  type KnowledgeVisibilityScope,
} from '../../packages/contracts/knowledge'
import type { FollowUpCommandProposal } from '../../packages/artifacts-adapter'
import { t } from '../../packages/ui/i18n'
import { Check, ChevronDown, Plus, X } from '../../packages/ui/icons'
import {
  AnalyticsStudio,
  type AnalyticsDatasetOption,
  type InjectedAnalyticsQuery,
  type SavedAnalyticsArtifact,
} from './AnalyticsStudio'
import {
  KnowledgeCenter,
  type KnowledgeDocument,
  type KnowledgeDocumentSection,
  type KnowledgeFocusTarget,
  type KnowledgeSearchHit,
  type KnowledgeVisibility,
} from './KnowledgeCenter'
import { errorMessage } from './ui'

async function readJson<T>(api: ViewProps['api'], path: string, init?: RequestInit): Promise<T> {
  return api<T>(path, init)
}

type ApiKnowledgeChunk = {
  chunkId: number
  versionId: string
  headingPath: string
  pageNum: number | null
  lineStart: number
  lineEnd: number
  rawText: string
  untrustedExcerpt?: string
}

type ApiKnowledgeDocumentDetail = {
  document: ApiKnowledgeDocument
  versionId: string
  chunks: ApiKnowledgeChunk[]
}

export function ConnectedAnalyticsStudio({
  api,
  injectedQuery = null,
  onToast,
  onProposeFollowUp,
}: {
  api: ViewProps['api']
  injectedQuery?: InjectedAnalyticsQuery | null
  onToast: (message: string) => void
  onProposeFollowUp: (proposal: FollowUpCommandProposal) => void
}) {
  const [datasets, setDatasets] = useState<AnalyticsDatasetOption[]>([])
  const [savedArtifacts, setSavedArtifacts] = useState<SavedAnalyticsArtifact[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [described, artifactsRes] = await Promise.all([
        readJson<DescribeDatasetsResponse>(api, ANALYTICS_ENDPOINTS.describeDatasets),
        readJson<{ artifacts: AnalyticsArtifact[] }>(api, ANALYTICS_ENDPOINTS.artifacts),
      ])

      const options: AnalyticsDatasetOption[] = described.tables.map((tbl) => ({
        datasetId: `table:${tbl.table}`,
        tableName: tbl.table,
        label: tbl.label || tbl.table,
        description: `${tbl.kind} · ${tbl.aclMask}`,
        rowCount: tbl.defaultRowCap,
        asOfMs: Date.now(),
        snapshotVersion: 'live',
        columns: tbl.columns.map((c) => ({ name: c.name, type: c.arrowType })),
        loadArrowIpc: async () => {
          const manifest = await readJson<DatasetManifest>(api, ANALYTICS_ENDPOINTS.prepareDataset, {
            ...jsonPost({ table: tbl.table, limit: Math.min(tbl.defaultRowCap, 50_000) }),
          })
          const streamResp = await fetch(ANALYTICS_ENDPOINTS.streamDataset(manifest.datasetId), {
            credentials: 'include',
          })
          if (!streamResp.ok) {
            throw new Error(`Dataset stream failed (${streamResp.status})`)
          }
          return new Uint8Array(await streamResp.arrayBuffer())
        },
      }))
      setDatasets(options)

      const mappedArtifacts: SavedAnalyticsArtifact[] = (artifactsRes.artifacts ?? []).map((item) => ({
        id: item.artifactId,
        savedAtMs: item.updatedAt,
        spec: {
          kind: (item.spec.kind as SavedAnalyticsArtifact['spec']['kind']) || 'table',
          title: item.title,
          sql: item.sql,
          asOfMs: item.asOfMs,
          timezone:
            typeof item.spec.timezone === 'string' && item.spec.timezone
              ? item.spec.timezone
              : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          truncated: Boolean(item.spec.truncated),
          resultDigest: item.resultDigest,
          datasetRefs: [],
        },
        columns: [],
        rows: [],
      }))
      setSavedArtifacts(mappedArtifacts)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const handleSaveArtifact = useCallback(
    async (artifact: SavedAnalyticsArtifact) => {
      try {
        await readJson(api, ANALYTICS_ENDPOINTS.artifacts, {
          ...jsonPost({
            title: artifact.spec.title,
            spec: artifact.spec,
            datasetRefs: artifact.spec.datasetRefs,
            sql: artifact.spec.sql,
            resultDigest: artifact.spec.resultDigest,
            asOfMs: artifact.spec.asOfMs,
          }),
        })
        onToast(t('分析报告已保存。', 'Analytics artifact saved.'))
        void load()
      } catch (reason) {
        onToast(errorMessage(reason))
      }
    },
    [api, load, onToast],
  )

  if (loading && datasets.length === 0) {
    return (
      <div className="bc-card" style={{ padding: '24px', color: 'var(--bc-ink-2)' }}>
        {t('正在加载授权数据集目录…', 'Loading authorized analytics datasets…')}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {error && (
        <div className="bc-alert" role="alert">
          {error}
        </div>
      )}
      <AnalyticsStudio
        datasets={datasets}
        injectedQuery={injectedQuery}
        savedArtifacts={savedArtifacts}
        onSaveArtifact={handleSaveArtifact}
        onProposeFollowUp={onProposeFollowUp}
      />
    </div>
  )
}

function mapApiDoc(doc: ApiKnowledgeDocument): KnowledgeDocument {
  const folder = doc.relPath.includes('/') ? doc.relPath.split('/').slice(0, -1).join('/') : '根目录'
  const visibility: KnowledgeVisibility = doc.status === 'draft' ? 'draft' : doc.visibilityScope
  return {
    fileId: doc.docId,
    versionId: doc.currentVersionId,
    publishedVersionId: doc.publishedVersionId,
    versionNumber: 1,
    title: doc.title,
    folder,
    relPath: doc.relPath,
    visibility,
    status: doc.status,
    content: '',
    updatedBy: doc.createdBy,
    updatedAtMs: doc.updatedAt,
  }
}

export function ConnectedKnowledgeCenter({
  api,
  focusedDoc = null,
  onToast,
}: {
  api: ViewProps['api']
  focusedDoc?: KnowledgeFocusTarget | null
  onToast: (message: string) => void
}) {
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingDocId, setLoadingDocId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [localFocus, setLocalFocus] = useState<KnowledgeFocusTarget | null>(focusedDoc)

  const [createOpen, setCreateOpen] = useState(false)
  const [docTitle, setDocTitle] = useState('')
  const [docRelPath, setDocRelPath] = useState('')
  const [docScope, setDocScope] = useState<KnowledgeVisibilityScope>('staff_published')
  const [docPublishNow, setDocPublishNow] = useState(true)
  const [docBody, setDocBody] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')

  const hydratedRef = useRef(new Set<string>())
  const inFlightRef = useRef(new Set<string>())

  useEffect(() => {
    if (focusedDoc) setLocalFocus(focusedDoc)
  }, [focusedDoc])

  const loadDocuments = useCallback(async () => {
    setLoading(true)
    setError('')
    hydratedRef.current.clear()
    try {
      const res = await readJson<{ documents: ApiKnowledgeDocument[] }>(
        api,
        `${KNOWLEDGE_ENDPOINTS.documents}?includeDrafts=1`,
      )
      setDocuments((res.documents ?? []).map(mapApiDoc))
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void loadDocuments()
  }, [loadDocuments])

  const hydrateDocument = useCallback(
    async (docId: string) => {
      if (!docId || hydratedRef.current.has(docId) || inFlightRef.current.has(docId)) return
      inFlightRef.current.add(docId)
      setLoadingDocId(docId)
      try {
        const detail = await readJson<ApiKnowledgeDocumentDetail>(
          api,
          KNOWLEDGE_ENDPOINTS.documentById(docId),
        )
        const chunks = detail.chunks ?? []
        const sections: KnowledgeDocumentSection[] = chunks.map((chunk) => ({
          heading: chunk.headingPath || detail.document?.title || docId,
          lineStart: chunk.lineStart,
          lineEnd: chunk.lineEnd,
          page: chunk.pageNum ?? undefined,
          body: chunk.rawText,
        }))
        const fullContent = chunks.map((chunk) => chunk.rawText).join('\n\n')
        hydratedRef.current.add(docId)
        setDocuments((prev) =>
          prev.map((doc) =>
            doc.fileId === docId
              ? {
                  ...doc,
                  versionId: detail.versionId || doc.versionId,
                  content: fullContent,
                  sections: sections.length > 0 ? sections : undefined,
                }
              : doc,
          ),
        )
      } catch (reason) {
        setError(errorMessage(reason))
      } finally {
        inFlightRef.current.delete(docId)
        setLoadingDocId((current) => (current === docId ? null : current))
      }
    },
    [api],
  )

  const handleSelectDocument = useCallback(
    (doc: KnowledgeDocument) => {
      void hydrateDocument(doc.fileId)
    },
    [hydrateDocument],
  )

  useEffect(() => {
    if (!localFocus?.docId) return
    void hydrateDocument(localFocus.docId)
  }, [hydrateDocument, localFocus])

  const handleSearch = useCallback(
    async ({
      query,
      visibility,
    }: {
      query: string
      visibility: KnowledgeVisibility | 'all'
      folder: string
    }): Promise<KnowledgeSearchHit[]> => {
      const payload: Record<string, unknown> = { query, limit: 20 }
      if (visibility === 'draft') {
        payload.includeDrafts = true
      } else if (visibility !== 'all') {
        payload.visibilityScope = visibility
      }
      const res = await readJson<KnowledgeSearchResponse>(api, KNOWLEDGE_ENDPOINTS.search, {
        ...jsonPost(payload),
      })
      return (res.hits ?? []).map((hit) => ({
        chunkId: String(hit.chunkId),
        fileId: hit.citation.docId,
        versionId: hit.citation.versionId,
        title: hit.citation.title,
        folder: hit.citation.relPath.includes('/')
          ? hit.citation.relPath.split('/').slice(0, -1).join('/')
          : '根目录',
        visibility: hit.status === 'draft' ? 'draft' : hit.visibilityScope,
        snippet: hit.snippet,
        score: hit.citation.score,
        citation: {
          fileId: hit.citation.docId,
          versionId: hit.citation.versionId,
          relPath: hit.citation.relPath,
          heading: hit.citation.headingPath,
          lineStart: hit.citation.lineStart,
          lineEnd: hit.citation.lineEnd,
          page: hit.citation.pageNum ?? undefined,
        },
        updatedAtMs: Date.now(),
      }))
    },
    [api],
  )

  const handleConfirmPublish = useCallback(
    async (doc: KnowledgeDocument, targetVisibility: Exclude<KnowledgeVisibility, 'draft'>) => {
      await readJson(api, KNOWLEDGE_ENDPOINTS.documentPublish(doc.fileId), {
        ...jsonPost({ versionId: doc.versionId, visibilityScope: targetVisibility }),
      })
      onToast(t('知识文档已原子发布并更新 FTS5 索引。', 'Knowledge document published atomically.'))
      await loadDocuments()
    },
    [api, loadDocuments, onToast],
  )

  const handleWithdraw = useCallback(
    async (doc: KnowledgeDocument) => {
      await readJson(api, KNOWLEDGE_ENDPOINTS.documentWithdraw(doc.fileId), {
        ...jsonPost({}),
      })
      onToast(t('知识文档已即时撤回。', 'Knowledge document withdrawn immediately.'))
      await loadDocuments()
    },
    [api, loadDocuments, onToast],
  )

  async function handleCreateDocument() {
    const title = docTitle.trim()
    const body = docBody.trim()
    if (!title) {
      setCreateError(t('请填写知识文档标题。', 'Enter a document title.'))
      return
    }
    if (!body) {
      setCreateError(t('请填写 Markdown 正文内容。', 'Enter Markdown content.'))
      return
    }
    setCreateBusy(true)
    setCreateError('')
    try {
      const spacesRes = await readJson<{ spaces: KnowledgeSpace[] }>(api, KNOWLEDGE_ENDPOINTS.spaces)
      let kbId = spacesRes.spaces?.[0]?.kbId
      if (!kbId) {
        const createdSpace = await readJson<KnowledgeSpace>(api, KNOWLEDGE_ENDPOINTS.spaces, {
          ...jsonPost({
            kbId: 'kb_workspace',
            name: t('企业运营知识库', 'Workspace Knowledge Base'),
            defaultVisibility: 'staff_published',
          }),
        })
        kbId = createdSpace.kbId || 'kb_workspace'
      }

      const relPath = docRelPath.trim() || `docs/${title}.md`
      const created = await readJson<{ document: ApiKnowledgeDocument }>(
        api,
        KNOWLEDGE_ENDPOINTS.documents,
        {
          ...jsonPost({
            kbId,
            title,
            relPath,
            visibilityScope: docScope,
            text: body,
            publish: docPublishNow,
          }),
        },
      )

      setCreateOpen(false)
      setDocTitle('')
      setDocRelPath('')
      setDocBody('')
      onToast(
        docPublishNow
          ? t('知识文档已创建并发布至 FTS5 索引。', 'Document created and published.')
          : t('知识文档草稿已保存。', 'Knowledge draft saved.'),
      )
      await loadDocuments()
      if (created.document?.docId) {
        setLocalFocus({
          docId: created.document.docId,
          relPath: created.document.relPath,
          nonce: Date.now(),
        })
      }
    } catch (reason) {
      setCreateError(errorMessage(reason))
    } finally {
      setCreateBusy(false)
    }
  }

  if (loading && documents.length === 0) {
    return (
      <div className="bc-card" style={{ padding: '24px', color: 'var(--bc-ink-2)' }}>
        {t('正在加载企业知识库…', 'Loading enterprise knowledge base…')}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {error && (
        <div className="bc-alert" role="alert">
          {error}
        </div>
      )}
      <KnowledgeCenter
        documents={documents}
        focusedCitation={localFocus}
        loadingDocId={loadingDocId}
        onSelectDocument={handleSelectDocument}
        onSearch={handleSearch}
        onConfirmPublish={handleConfirmPublish}
        onWithdraw={handleWithdraw}
        canPublish
        headerActions={
          <Button
            type="button"
            className="as-btn-primary"
            onClick={() => {
              setCreateError('')
              setCreateOpen(true)
            }}
          >
            <Plus size={15} aria-hidden="true" />
            {t('新建知识文档', 'New Document')}
          </Button>
        }
      />

      {createOpen && (
        <Dialog
          open={createOpen}
          onOpenChange={(next) => {
            if (!next && !createBusy) setCreateOpen(false)
          }}
        >
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>{t('新建企业知识文档', 'New Knowledge Document')}</DialogTitle>
                <DialogDescription>
                  {t(
                    '支持按 Markdown 标题自动切片，并可即时发布至 SQLite FTS5 检索引擎。',
                    'Chunks Markdown sections automatically and optionally publishes to SQLite FTS5 immediately.',
                  )}
                </DialogDescription>
              </div>
              <DialogClose
                className="vb-icon"
                aria-label={t('关闭新建知识文档弹窗', 'Close new document dialog')}
                disabled={createBusy}
              >
                <X size={18} aria-hidden="true" />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleCreateDocument()
              }}
            >
              <Field className="bc-field">
                <FieldLabel>{t('知识文档标题', 'Document title')}</FieldLabel>
                <Input
                  value={docTitle}
                  onValueChange={setDocTitle}
                  required
                  placeholder={t('例如：VIP 会员私教课预约与改签制度', 'e.g., VIP Session Rescheduling Policy')}
                />
              </Field>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('目录与相对路径', 'Folder / relative path')}</FieldLabel>
                  <Input
                    value={docRelPath}
                    onValueChange={setDocRelPath}
                    placeholder="policies/vip-booking.md"
                  />
                </Field>

                <Field className="bc-field">
                  <FieldLabel>{t('文档可见范围', 'Visibility scope')}</FieldLabel>
                  <Select
                    items={[
                      { value: 'staff_published', label: t('员工可见 (staff_published)', 'Staff Published') },
                      { value: 'member_published', label: t('会员可见 (member_published)', 'Member Published') },
                      { value: 'owner_private', label: t('店主私有 (owner_private)', 'Owner Private') },
                    ]}
                    value={docScope}
                    onValueChange={(value) => {
                      if (value) setDocScope(value as KnowledgeVisibilityScope)
                    }}
                  >
                    <SelectTrigger className="bc-select-trigger">
                      <SelectValue />
                      <ChevronDown size={14} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent className="bc-select-content">
                      {(['staff_published', 'member_published', 'owner_private'] as const).map((scope) => (
                        <SelectItem key={scope} value={scope} className="bc-select-item">
                          {scope === 'staff_published'
                            ? t('员工可见 (staff_published)', 'Staff Published')
                            : scope === 'member_published'
                              ? t('会员可见 (member_published)', 'Member Published')
                              : t('店主私有 (owner_private)', 'Owner Private')}
                          <SelectItemIndicator><Check size={14} /></SelectItemIndicator>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <Field className="bc-switch-row">
                <div>
                  <FieldLabel>{t('立即发布并建立 FTS5 检索索引', 'Publish immediately to FTS5 index')}</FieldLabel>
                </div>
                <Switch checked={docPublishNow} onCheckedChange={setDocPublishNow}>
                  <SwitchThumb />
                </Switch>
              </Field>

              <Field className="bc-field">
                <FieldLabel>{t('Markdown 文档正文', 'Markdown content')}</FieldLabel>
                <Textarea
                  rows={6}
                  value={docBody}
                  onValueChange={setDocBody}
                  placeholder={t('# 标题\n\n在此编写条款、SOP 或常见问题说明…', '# Heading\n\nWrite policy or SOP Markdown…')}
                />
              </Field>

              {createError && <div className="bc-alert" role="alert">{createError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={() => setCreateOpen(false)}>
                  {t('取消新建', 'Cancel')}
                </Button>
                <Button type="submit" className="bc-btn-primary" disabled={createBusy}>
                  {createBusy ? t('保存中…', 'Creating…') : t('保存知识文档', 'Save Document')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
