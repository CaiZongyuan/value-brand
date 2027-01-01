'use client'

import { useCallback, useEffect, useState } from 'react'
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
} from '../../packages/contracts/knowledge'
import type { FollowUpCommandProposal } from '../../packages/artifacts-adapter'
import { t } from '../../packages/ui/i18n'
import {
  AnalyticsStudio,
  type AnalyticsDatasetOption,
  type SavedAnalyticsArtifact,
} from './AnalyticsStudio'
import {
  KnowledgeCenter,
  type KnowledgeDocument,
  type KnowledgeSearchHit,
  type KnowledgeVisibility,
} from './KnowledgeCenter'
import { errorMessage } from './ui'

async function readJson<T>(api: ViewProps['api'], path: string, init?: RequestInit): Promise<T> {
  return api<T>(path, init)
}

export function ConnectedAnalyticsStudio({
  api,
  onToast,
  onProposeFollowUp,
}: {
  api: ViewProps['api']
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
  onToast,
}: {
  api: ViewProps['api']
  onToast: (message: string) => void
}) {
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const loadDocuments = useCallback(async () => {
    setLoading(true)
    setError('')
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
        onSearch={handleSearch}
        onConfirmPublish={handleConfirmPublish}
        onWithdraw={handleWithdraw}
        canPublish
      />
    </div>
  )
}
