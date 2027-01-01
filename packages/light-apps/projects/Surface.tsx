import { useEffect, useRef, useState } from 'react'
import { Button, Textarea } from '../../ui/controls'
import { t } from '../../ui/i18n'
import type { AppFrame, Project, ProjectData, ProjectVersion } from './contract'
import { failureText } from './developer'
import { mountFrame } from './frame'
import { runLocalFunction } from './functions'
import { entrySource, projectTheme } from './runtime'
import { invokePlugin } from './operations'

type Props = {
  html: string
  preview: boolean
  requests: (signal: AbortSignal) => Parameters<typeof mountFrame>[1]['onCall']
  onFailure?: (message: string) => void
}

export function Surface({ html, preview, requests, onFailure }: Props) {
  const area = useRef<HTMLDivElement>(null)
  const [issue, setIssue] = useState('')
  const [ready, setReady] = useState(false)
  const callbacks = useRef({ requests, onFailure })
  callbacks.current = { requests, onFailure }
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let mounted: AppFrame | undefined
    function report(text: string) {
      if (signal.aborted) return
      const safe = text.slice(0, 500)
      setIssue(safe)
      callbacks.current.onFailure?.(safe)
    }
    setIssue('')
    setReady(false)
    mountFrame(area.current!, { html, signal, preview, theme: projectTheme(),
      onCall: callbacks.current.requests(signal), onError: report,
    }).then(frame => {
      if (signal.aborted) frame.destroy()
      else { mounted = frame; setReady(true) }
    }).catch(reason => report(failureText(reason)))
    return () => {
      controller.abort()
      mounted?.destroy()
    }
  }, [html, preview])
  return <div className="project-surface">
    {issue && !preview && <div role="alert" className="vb-error">{t('应用运行遇到问题，请重新打开或让助手修改。', 'Reopen this app or ask the assistant for changes.')}</div>}
    {!issue && !ready && <p role="status">{t('正在启动应用…', 'Starting app…')}</p>}
    <div className="project-frame" ref={area} />
  </div>
}

function resultText(value: unknown): string {
  if (Array.isArray(value)) return value.map(resultText).join('\n')
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([key, item]) => key + ' · ' + resultText(item)).join('\n')
  }
  if (typeof value === 'boolean') return value ? t('是', 'Yes') : t('否', 'No')
  return value == null ? '' : String(value)
}

export function PluginConsole({ project, installed, trial, onTrial }: {
  project: Project; installed?: { scope: string; id: string; version: ProjectVersion }
  trial?: ProjectData; onTrial?: (value: ProjectData) => void
}) {
  const [raw, setInput] = useState('')
  const [output, result] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef<AbortController>(undefined)
  const temporary = useRef<Record<string, unknown>>(trial?.state ?? {})
  useEffect(() => () => running.current?.abort(), [])
  async function run() {
    if (running.current) return
    const task = new AbortController()
    running.current = task
    setBusy(true)
    setError('')
    try {
      let value: unknown = raw.trim() || {}
      if (raw.trim()) {
        try { value = JSON.parse(raw) } catch { /* This tool accepts plain text as well. */ }
      }
      let output: unknown
      if (installed) {
        const { scope, id, version } = installed
        output = await invokePlugin(scope, id, version, value, task.signal)
      } else {
        const response = await runLocalFunction(entrySource(project), value, temporary.current, task.signal)
        task.signal.throwIfAborted()
        onTrial?.({ tables: {}, files: {}, ...trial, state: response.db })
        temporary.current = response.db
        output = response.result
      }
      result(resultText(output) || t('已完成', 'Done'))
    } catch {
      setError(t('处理失败，检查输入内容后再试。', 'Check the input and try again.'))
    } finally {
      setBusy(false)
      running.current = undefined
    }
  }
  const label = t('输入要处理的内容', 'What would you like to process?')
  return <section className="project-plugin">
    <h2>{project.title}</h2>
    <label>{label}<Textarea aria-label={label} value={raw} onValueChange={setInput} rows={5} spellCheck={false} disabled={busy} /></label>
    <Button variant="primary" disabled={busy} onClick={() => void run()}
      data-agent-confirm={installed ? t('运行插件并更新本机数据', 'Run the plugin and update local data') : undefined}>
      {busy ? t('处理中…', 'Working…') : t('运行', 'Run')}
    </Button>
    {error ? <p role="alert" className="vb-error">{error}</p> : output && <p className="project-text" role="status">{output}</p>}
  </section>
}
