import { useEffect, useState } from 'react'
import type { Api, Message } from '../../contracts'
import type { RunInsights } from '../../contracts/agent'

type RunRef = Pick<RunInsights, 'runId' | 'rounds'> & { status: RunInsights['status'] | Message['status'] }

export function useRun(api: Api | undefined, run?: RunRef) {
  const [result, setResult] = useState<{ api: Api; runId: string; detail: RunInsights | null }>()
  const [attempt, retry] = useState(0)
  const runId = run?.runId
  const latest = run?.rounds?.at(-1)
  useEffect(() => {
    setResult(previous => previous && previous.api === api && previous.runId === runId ? previous : undefined)
    if (!api || !runId) return
    const path = '/api/agent/runs/' + encodeURIComponent(runId) + '?content=1'
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const detail = await api<RunInsights>(path)
        if (!active) return
        setResult({ api, runId, detail: detail.runId === runId ? detail : null })
        if (detail.runId === runId && detail.status === 'running') timer = setTimeout(poll, 2000)
      } catch {
        if (active) setResult({ api, runId, detail: null })
      }
    }
    function poll() {
      if (document.hidden) timer = setTimeout(poll, 2000)
      else void load()
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [api, runId, run?.status, latest?.index, latest?.status, attempt])
  return {
    detail: result && result.api === api && result.runId === runId ? result.detail : undefined,
    reload() { setResult(undefined); retry(value => value + 1) },
  }
}
