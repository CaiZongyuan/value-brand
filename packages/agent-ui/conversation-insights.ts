import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Api, Message } from '../contracts'
import type { ConversationInsights, ConversationRun } from '../contracts/agent'
import { HttpError } from '../client-runtime'

const empty: ConversationInsights = { runs: [], more: false }

// One room request for all visible activity. Inspecting a round fetches its larger structural detail separately.
export function useConversationInsights(
  api: Api, roomId: string, replies?: Pick<Message, 'runId' | 'status'>[], includeThinking = false,
) {
  const [page, setPage] = useState(empty)
  const [error, setError] = useState(false)
  const [refresh, requestRefresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const polling = useRef<AbortController | undefined>(undefined)
  const older = useRef<AbortController | undefined>(undefined)
  const path = '/api/conversations/' + encodeURIComponent(roomId) + '/insights'
  const readPage = useCallback((signal: AbortSignal, limit: number, before?: number) => {
    const cursor = before == null ? '' : '&before=' + before
    const thinking = includeThinking ? '&thinking=1' : ''
    return api<ConversationInsights>(path + '?limit=' + limit + cursor + thinking, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    })
  }, [api, path, includeThinking])
  const last = replies?.at(-1)
  const first = replies?.[0]?.runId
  const latest = last?.runId
  const status = last?.status
  const streaming = replies?.some(row => row.status === 'streaming')
  const ready = !!latest
  const reload = useCallback(() => requestRefresh(n => n + 1), [])
  const clearIfRevoked = useCallback((reason: unknown) => {
    if (!(reason instanceof HttpError) || ![401, 403, 404].includes(reason.status)) return
    polling.current?.abort()
    older.current?.abort()
    setPage(empty)
    setLoading(false)
    setError(true)
  }, [])

  useEffect(() => {
    setPage(empty)
    setError(false)
    setLoading(false)
    return () => { older.current?.abort(); older.current = undefined }
  }, [readPage, first])

  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    polling.current = controller
    const { signal } = controller
    let fetching = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function update(liveOnly = false) {
      if (signal.aborted || fetching || document.hidden) return
      clearTimeout(timer)
      fetching = true
      if (!liveOnly) setLoading(true)
      try {
        const fresh = await readPage(signal, liveOnly ? 4 : 24)
        if (signal.aborted) return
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
        if (signal.aborted) return
        clearIfRevoked(reason)
        if (!signal.aborted) setError(true)
      } finally {
        fetching = false
        if (!signal.aborted) {
          setLoading(false)
          if (streaming && !document.hidden) timer = setTimeout(() => void update(true), includeThinking ? 750 : 1250)
        }
      }
    }
    const visible = () => { if (!document.hidden) void update() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    void update()
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', visible)
    }
  }, [readPage, first, latest, status, streaming, ready, refresh, includeThinking, clearIfRevoked])

  const before = page.runs.at(-1)?.replySeq
  const loadMore = useCallback(async () => {
    if (!ready || !before || !page.more || older.current) return
    const request = new AbortController()
    older.current = request
    try {
      const data = await readPage(request.signal, 24, before)
      if (request.signal.aborted) return
      setPage(current => {
        if (current.runs.at(-1)?.replySeq !== before) return current
        return { runs: [...current.runs, ...data.runs], more: data.more }
      })
    } catch (reason) {
      if (!request.signal.aborted) {
        clearIfRevoked(reason)
        throw reason
      }
    } finally {
      if (older.current === request) older.current = undefined
    }
  }, [ready, before, page.more, readPage, clearIfRevoked])
  const runs = useMemo(() => {
    if (!replies?.length || !page.runs.length) return empty.runs
    const visible = new Set(replies.map(reply => reply.runId))
    const matches = page.runs.filter(run => visible.has(run.runId))
    if (includeThinking) return matches
    return matches.map(run => {
      if (!run.rounds?.some(round => round.thinkingText)) return run
      const rounds = run.rounds.map(round => ({ ...round, thinkingText: undefined }))
      return { ...run, rounds }
    })
  }, [replies, page.runs, includeThinking])
  return { runs, more: ready && page.more, error, loading, reload, loadMore }
}

export function windowUsage(record: ConversationRun) {
  const { instructions, history, input, tools } = record.context
  const used = instructions + history + input + tools
  return { used, fraction: record.contextWindow > 0 ? used / record.contextWindow : null }
}
