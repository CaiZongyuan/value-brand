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
import {
  FileInput,
  FileInputDropzone,
  FileInputTrigger,
  formatFileSize,
} from '@ui-sdk/react/file-input'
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
import {
  DEFAULT_PDF_CMAP_URL,
  extractDocumentLocally,
  type DocumentExtractionResult,
} from '../../packages/client-runtime/doc-extract'
import { t } from '../../packages/ui/i18n'
import { Check, ChevronDown, FileText, Paperclip, Plus, X } from '../../packages/ui/icons'
import { localEngine, transcribeDetailed } from './localTranscription'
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

const KB_UPLOAD_ACCEPT = [
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.md',
  '.txt',
  '.csv',
  '.wav',
  '.mp3',
  '.webm',
  '.m4a',
] as const

function stripFileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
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

  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFiles, setUploadFiles] = useState<File[]>([])
  const [uploadResult, setUploadResult] = useState<DocumentExtractionResult | null>(null)
  const [uploadExtracting, setUploadExtracting] = useState(false)
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadRelPath, setUploadRelPath] = useState('')
  const [uploadScope, setUploadScope] = useState<KnowledgeVisibilityScope>('staff_published')
  const [uploadPublishNow, setUploadPublishNow] = useState(true)
  const [uploadSubmitting, setUploadSubmitting] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const uploadAbortRef = useRef<AbortController | null>(null)

  const hydratedRef = useRef(new Set<string>())
  const inFlightRef = useRef(new Set<string>())

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort()
    }
  }, [])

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

  const ensureKnowledgeSpace = useCallback(async (): Promise<string> => {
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
    return kbId
  }, [api])

  function resetUploadState() {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
    setUploadFiles([])
    setUploadResult(null)
    setUploadExtracting(false)
    setUploadTitle('')
    setUploadRelPath('')
    setUploadScope('staff_published')
    setUploadPublishNow(true)
    setUploadError('')
  }

  function closeUploadDialog() {
    if (uploadSubmitting) return
    resetUploadState()
    setUploadOpen(false)
  }

  async function runLocalFileExtraction(file: File) {
    uploadAbortRef.current?.abort()
    const controller = new AbortController()
    uploadAbortRef.current = controller

    setUploadExtracting(true)
    setUploadError('')
    setUploadResult(null)
    setUploadTitle(stripFileExtension(file.name))
    setUploadRelPath(`uploads/${file.name}`)

    try {
      const result = await extractDocumentLocally(file, {
        cMapUrl: DEFAULT_PDF_CMAP_URL,
        signal: controller.signal,
        transcribeAudio: async (blob) => {
          const lang = 'zh-CN'
          const engine = (await localEngine(lang, blob.type || 'audio/wav')) ?? 'tiny'
          return transcribeDetailed(engine, lang, blob, controller.signal)
        },
      })
      if (controller.signal.aborted) return
      setUploadResult(result)
    } catch (reason) {
      if (controller.signal.aborted) return
      setUploadError(errorMessage(reason))
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null
        setUploadExtracting(false)
      }
    }
  }

  async function handleUploadDocument() {
    const title = uploadTitle.trim()
    if (!title) {
      setUploadError(t('请填写上传文档标题。', 'Enter a document title.'))
      return
    }
    if (!uploadResult || uploadResult.status !== 'READY' || uploadResult.nonWhitespaceCharCount === 0) {
      setUploadError(
        t(
          '当前文件未提取出可索引正文（如扫描件或加密文档），不能直接入库。',
          'This file does not contain indexable text (e.g. scanned or encrypted PDF) and cannot be indexed.',
        ),
      )
      return
    }

    setUploadSubmitting(true)
    setUploadError('')
    try {
      const kbId = await ensureKnowledgeSpace()
      const relPath = uploadRelPath.trim() || `uploads/${uploadResult.filename}`
      const indexedPages = uploadResult.pages
        .map((page) => ({
          pageNum: page.page,
          text:
            page.heading && !page.text.trimStart().startsWith('#')
              ? `# ${page.heading}\n\n${page.text}`.trim()
              : page.text,
        }))
        .filter((page) => page.text.trim().length > 0)

      const payload: Record<string, unknown> = {
        kbId,
        title,
        relPath,
        visibilityScope: uploadScope,
        mime: uploadResult.mime,
        publish: uploadPublishNow,
      }
      if (indexedPages.length > 0) {
        payload.pages = indexedPages
      } else {
        payload.text = uploadResult.text
      }

      const created = await readJson<{ document: ApiKnowledgeDocument }>(
        api,
        KNOWLEDGE_ENDPOINTS.documents,
        { ...jsonPost(payload) },
      )

      resetUploadState()
      setUploadOpen(false)
      onToast(
        uploadPublishNow
          ? t(
              `文件「${title}」（${indexedPages.length || 1} 页）已解析入库并建立 FTS5 索引。`,
              `Indexed and published "${title}" (${indexedPages.length || 1} pages).`,
            )
          : t(
              `文件「${title}」已保存为知识库草稿。`,
              `Saved "${title}" as a knowledge draft.`,
            ),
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
      setUploadError(errorMessage(reason))
    } finally {
      setUploadSubmitting(false)
    }
  }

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
      const kbId = await ensureKnowledgeSpace()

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
          <>
            <Button
              type="button"
              className="as-btn-petal"
              onClick={() => {
                resetUploadState()
                setUploadOpen(true)
              }}
            >
              <Paperclip size={15} aria-hidden="true" />
              {t('上传文件入库', 'Upload File to KB')}
            </Button>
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
          </>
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

      {uploadOpen && (
        <Dialog
          open={uploadOpen}
          onOpenChange={(next) => {
            if (!next) closeUploadDialog()
          }}
        >
          <DialogBackdrop className="vb-overlay" />
          <DialogContent className="bc-dialog bc-dialog-wide" initialFocus="content">
            <div className="bc-dialog-header">
              <div>
                <DialogTitle>{t('上传文件入库（端侧本地解析）', 'Upload File to Knowledge Base')}</DialogTitle>
                <DialogDescription>
                  {t(
                    '在浏览器本地完成 PDF / Office / 文本解析与音频转写，按页生成 FTS5 精确页码引文，不静默入库空扫描件或加密文档。',
                    'Extracts PDF, Office, text, and audio locally in the browser with real page citations; blocks empty scanned or encrypted files.',
                  )}
                </DialogDescription>
              </div>
              <DialogClose
                className="vb-icon"
                aria-label={t('关闭上传文件入库弹窗', 'Close upload file dialog')}
                disabled={uploadSubmitting}
              >
                <X size={18} aria-hidden="true" />
              </DialogClose>
            </div>

            <form
              className="bc-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleUploadDocument()
              }}
            >
              <Field className="bc-field">
                <FieldLabel>{t('选择本地文档或录音文件', 'Select local document or audio file')}</FieldLabel>
                <FileInput
                  accept={KB_UPLOAD_ACCEPT}
                  value={uploadFiles}
                  disabled={uploadSubmitting}
                  onValueChange={(nextFiles) => {
                    setUploadFiles(nextFiles)
                    const chosen = nextFiles[0] ?? null
                    if (chosen) {
                      void runLocalFileExtraction(chosen)
                    } else {
                      uploadAbortRef.current?.abort()
                      uploadAbortRef.current = null
                      setUploadResult(null)
                      setUploadExtracting(false)
                      setUploadError('')
                    }
                  }}
                  onReject={(rejected) => {
                    const first = rejected[0]
                    if (first) {
                      setUploadError(
                        t(
                          `文件「${first.file.name}」格式不在支持列表中。`,
                          `File "${first.file.name}" has an unsupported format.`,
                        ),
                      )
                    }
                  }}
                >
                  <FileInputDropzone
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '18px 16px',
                      borderRadius: '18px',
                      border: '1px dashed var(--air-hair, rgba(27, 33, 48, .16))',
                      background: 'var(--air-cloud, #F2F4F8)',
                      textAlign: 'center',
                    }}
                  >
                    <FileText size={20} aria-hidden="true" />
                    <div style={{ fontSize: '14px', color: 'var(--air-ink, #1B2130)', fontWeight: 500 }}>
                      {uploadFiles[0]
                        ? `${uploadFiles[0].name} (${formatFileSize(uploadFiles[0].size)})`
                        : t('拖拽文件到此处，或点击下方按钮选择本地文件', 'Drop a file here or browse locally')}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--air-ink-3, #9198A9)' }}>
                      {t(
                        '支持 .pdf · .docx · .xlsx · .pptx · .md · .txt · .csv · .wav · .mp3 · .webm · .m4a',
                        'Supports .pdf, .docx, .xlsx, .pptx, .md, .txt, .csv, .wav, .mp3, .webm, .m4a',
                      )}
                    </div>
                    <FileInputTrigger className="bc-btn-petal">
                      <Paperclip size={14} aria-hidden="true" />
                      {uploadFiles[0] ? t('更换本地文件', 'Replace File') : t('选择本地文件', 'Choose File')}
                    </FileInputTrigger>
                  </FileInputDropzone>
                </FileInput>
              </Field>

              {uploadExtracting && (
                <div className="as-status-banner" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                  <span>{t('正在端侧本地解析文件内容…', 'Extracting document content locally…')}</span>
                  <Button
                    type="button"
                    className="bc-btn-ghost"
                    onClick={() => {
                      uploadAbortRef.current?.abort()
                      uploadAbortRef.current = null
                      setUploadExtracting(false)
                    }}
                  >
                    {t('取消解析', 'Cancel Extraction')}
                  </Button>
                </div>
              )}

              {uploadResult && (
                <div
                  style={{
                    display: 'grid',
                    gap: '10px',
                    padding: '14px 16px',
                    borderRadius: '18px',
                    background: 'var(--air-cloud, #F2F4F8)',
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                    <span
                      className="as-pill"
                      data-tone={
                        uploadResult.status === 'READY'
                          ? 'leaf'
                          : uploadResult.status === 'SCANNED_NEEDS_OCR'
                            ? 'pollen'
                            : 'rose'
                      }
                    >
                      {uploadResult.status === 'READY'
                        ? t('可入库 · READY', 'READY')
                        : uploadResult.status === 'SCANNED_NEEDS_OCR'
                          ? t('扫描件需 OCR · SCANNED_NEEDS_OCR', 'SCANNED_NEEDS_OCR')
                          : t('已加密文档 · ENCRYPTED', 'ENCRYPTED')}
                    </span>
                    <span className="as-pill" data-tone="sky">
                      {uploadResult.kind.toUpperCase()}
                    </span>
                    <span className="as-pill">
                      {t(`共 ${uploadResult.pageCount} 页`, `${uploadResult.pageCount} pages`)}
                    </span>
                    <span className="as-pill">
                      {t(`${uploadResult.nonWhitespaceCharCount} 有效字符`, `${uploadResult.nonWhitespaceCharCount} chars`)}
                    </span>
                  </div>

                  {(uploadResult.status !== 'READY' || uploadResult.nonWhitespaceCharCount === 0) && (
                    <div className="bc-alert" role="alert">
                      {uploadResult.warnings[0] ??
                        t(
                          '该文件未提取到有效可检索文本（加密或扫描件），已阻止静默入库。',
                          'No indexable text found (encrypted or scanned file); indexing is blocked.',
                        )}
                    </div>
                  )}

                  {uploadResult.status === 'READY' && uploadResult.warnings.length > 0 && (
                    <div className="as-status-banner" role="status">
                      {uploadResult.warnings.join(' ')}
                    </div>
                  )}

                  {uploadResult.text.trim().length > 0 && (
                    <pre
                      style={{
                        margin: 0,
                        maxHeight: '132px',
                        overflow: 'auto',
                        padding: '10px 12px',
                        borderRadius: '12px',
                        background: 'var(--air-paper, #FAFBFD)',
                        fontSize: '12.5px',
                        lineHeight: 1.55,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        color: 'var(--air-ink-2, #586074)',
                      }}
                    >
                      {uploadResult.text.length > 600
                        ? `${uploadResult.text.slice(0, 600)}…`
                        : uploadResult.text}
                    </pre>
                  )}
                </div>
              )}

              <Field className="bc-field">
                <FieldLabel>{t('上传文档标题', 'Uploaded document title')}</FieldLabel>
                <Input
                  value={uploadTitle}
                  onValueChange={setUploadTitle}
                  required
                  placeholder={t('例如：2027 会籍制度与退卡细则', 'e.g., 2027 Membership Policy')}
                />
              </Field>

              <div className="bc-form-grid">
                <Field className="bc-field">
                  <FieldLabel>{t('入库相对路径', 'Knowledge relative path')}</FieldLabel>
                  <Input
                    value={uploadRelPath}
                    onValueChange={setUploadRelPath}
                    placeholder="uploads/policy.pdf"
                  />
                </Field>

                <Field className="bc-field">
                  <FieldLabel>{t('入库可见范围', 'Upload visibility scope')}</FieldLabel>
                  <Select
                    items={[
                      { value: 'staff_published', label: t('员工可见 (staff_published)', 'Staff Published') },
                      { value: 'member_published', label: t('会员可见 (member_published)', 'Member Published') },
                      { value: 'owner_private', label: t('店主私有 (owner_private)', 'Owner Private') },
                    ]}
                    value={uploadScope}
                    onValueChange={(value) => {
                      if (value) setUploadScope(value as KnowledgeVisibilityScope)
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
                  <FieldLabel>{t('入库后立即发布并建立 FTS5 索引', 'Publish immediately after indexing')}</FieldLabel>
                </div>
                <Switch checked={uploadPublishNow} onCheckedChange={setUploadPublishNow}>
                  <SwitchThumb />
                </Switch>
              </Field>

              {uploadError && <div className="bc-alert" role="alert">{uploadError}</div>}

              <div className="bc-approval-footer">
                <Button type="button" className="bc-btn-ghost" onClick={closeUploadDialog}>
                  {t('取消上传', 'Cancel')}
                </Button>
                <Button
                  type="submit"
                  className="bc-btn-primary"
                  disabled={
                    uploadSubmitting ||
                    uploadExtracting ||
                    !uploadResult ||
                    uploadResult.status !== 'READY' ||
                    uploadResult.nonWhitespaceCharCount === 0
                  }
                >
                  {uploadSubmitting ? t('入库中…', 'Indexing…') : t('确认解析并入库', 'Confirm & Index')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
