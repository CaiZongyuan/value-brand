import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Api, Message } from '../contracts'
import type { ConversationInsights, ConversationRun } from '../contracts/agent'
import { HttpError } from '../client-runtime'

const empty: ConversationInsights = { runs: [], more: false }

// One room request for all visible activity. Inspecting a round fetches its larger structural detail separately.
export function useConversationInsights(api: Api, roomId: string, replies?: Pick<Message, 'runId' | 'status'>[]) {
  const [page, setPage] = useState(empty)
  const [error, setError] = useState(false)
  const [refresh, requestRefresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const older = useRef<AbortController | undefined>(undefined)
  const path = '/api/conversations/' + encodeURIComponent(roomId) + '/insights'
  const last = replies?.at(-1)
  const first = replies?.[0]?.runId
  const latest = last?.runId
  const status = last?.status
  const streaming = replies?.some(row => row.status === 'streaming')
  const ready = !!latest
  const reload = useCallback(() => requestRefresh(n => n + 1), [])

  useEffect(() => {
    setPage(empty)
    setError(false)
    setLoading(false)
    return () => { older.current?.abort(); older.current = undefined }
  }, [api, path, first])

  useEffect(() => {
    if (!ready) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined
    async function update(liveOnly = false) {
      if (stopped || active || document.hidden) return
      clearTimeout(timer)
      active = new AbortController()
      if (!liveOnly) setLoading(true)
      try {
        const fresh = await api<ConversationInsights>(path + (liveOnly ? '?limit=4' : '?limit=24'), {
          signal: AbortSignal.any([active.signal, AbortSignal.timeout(12000)]),
        })
        if (stopped) return
        setError(false)
        setPage(previous => {
          if (!fresh.more || !fresh.runs.length) return fresh
          const oldest = fresh.runs.at(-1)!.replySeq
          // A reconnect can skip whole pages. Only retain pages that still overlap this window.
          if (!previous.runs.some(run => run.replySeq === oldest)) return fresh
          const earlier = previous.runs.filter(run => run.replySeq < oldest)
          return { runs: [...fresh.runs, ...earlier], more: earlier.length ? previous.more : fresh.more }
        })
      } catch (reason) {
        if (stopped) return
        if (reason instanceof HttpError && [401, 403, 404].includes(reason.status)) {
          older.current?.abort()
          setPage(empty)
          stopped = true
          setLoading(false)
        }
        setError(true)
      } finally {
        active = undefined
        if (!stopped) {
          setLoading(false)
          if (streaming && !document.hidden) timer = setTimeout(() => void update(true), 1250)
        }
      }
    }
    const visible = () => { if (!document.hidden) void update() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    void update()
    return () => {
      stopped = true
      active?.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', visible)
    }
  }, [api, path, first, latest, status, streaming, ready, refresh])

  const before = page.runs.at(-1)?.replySeq
  const loadMore = useCallback(async () => {
    if (!ready || !before || !page.more || older.current) return
    const request = new AbortController()
    older.current = request
    try {
      const data = await api<ConversationInsights>(path + '?limit=24&before=' + before, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
      })
      if (request.signal.aborted) return
      setPage(current => {
        if (current.runs.at(-1)?.replySeq !== before) return current
        return { runs: [...current.runs, ...data.runs], more: data.more }
      })
    } catch (reason) {
      if (!request.signal.aborted) {
        if (reason instanceof HttpError && [401, 403, 404].includes(reason.status)) setPage(empty)
        throw reason
      }
    } finally {
      if (older.current === request) older.current = undefined
    }
  }, [ready, before, page.more, api, path])
  const runs = useMemo(() => {
    if (!replies?.length || !page.runs.length) return empty.runs
    const visible = new Set(replies.map(reply => reply.runId))
    return page.runs.filter(run => visible.has(run.runId))
  }, [replies, page.runs])
  return { runs, more: ready && page.more, error, loading, reload, loadMore }
}

export function windowUsage(record: ConversationRun) {
  const { instructions, history, input, tools } = record.context
  const used = instructions + history + input + tools
  return { used, fraction: record.contextWindow > 0 ? used / record.contextWindow : null }
}
