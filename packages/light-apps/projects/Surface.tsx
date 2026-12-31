import { useEffect, useRef, useState } from 'react'
import { Button, Textarea } from '../../ui/controls'
import { t } from '../../ui/i18n'
import type { AppFrame, Project, ProjectVersion } from './contract'
import { failureText } from './developer'
import { mountFrame } from './frame'
import { runLocalFunction } from './functions'
import { entrySource, projectTheme } from './runner'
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
    {issue && <div role="alert" className="vb-error">{issue}</div>}
    {!issue && !ready && <p role="status">{t('正在启动应用…', 'Starting app…')}</p>}
    <div className="project-frame" ref={area} />
  </div>
}

export function PluginConsole({ project, installed }: {
  project: Project; installed?: { scope: string; id: string; version: ProjectVersion }
}) {
  const [raw, setInput] = useState('{}')
  const [output, result] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef<AbortController>(undefined)
  const temporary = useRef<Record<string, unknown>>({})
  useEffect(() => () => running.current?.abort(), [])
  async function run() {
    if (running.current) return
    const task = new AbortController()
    running.current = task
    setBusy(true)
    setError('')
    try {
      const value = JSON.parse(raw)
      if (installed) {
        const { scope, id, version } = installed
        const response = await invokePlugin(scope, id, version, value, task.signal)
        result(JSON.stringify(response, null, 2))
      } else {
        const response = await runLocalFunction(entrySource(project), value, temporary.current, task.signal)
        temporary.current = response.db
        result(JSON.stringify(response.result, null, 2))
      }
    } catch (reason) {
      setError(reason instanceof SyntaxError ? t('请输入有效的 JSON。', 'Enter valid JSON.') : failureText(reason))
    } finally {
      setBusy(false)
      running.current = undefined
    }
  }
  const label = t('插件输入（JSON）', 'Plugin input (JSON)')
  return <section className="project-plugin">
    <h2>{project.title}</h2>
    {installed && <><p>{t('在其他应用中调用，输入参数和结果由你逐次确认。', 'Call from another app with your approval each time.')}</p>
      <code>await fioly.plugin({JSON.stringify(installed.id)}, {'{}'})</code></>}
    <label>{label}<Textarea aria-label={label} value={raw} onValueChange={setInput} rows={5} spellCheck={false} disabled={busy} /></label>
    <Button variant="primary" disabled={busy || !raw.trim()} onClick={() => void run()}
      data-agent-confirm={installed ? t('运行插件并更新本机数据', 'Run the plugin and update local data') : undefined}>
      {busy ? t('正在运行…', 'Running…') : t('运行插件', 'Run plugin')}
    </Button>
    {error ? <p role="alert" className="vb-error">{error}</p> : output && <pre className="project-text" role="status">{output}</pre>}
  </section>
}
