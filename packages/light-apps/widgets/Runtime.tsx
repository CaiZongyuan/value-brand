import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '../../ui/controls'
import { t } from '../../ui/i18n'
import { initialize } from './development'
import { parseMarkup } from './markup'
import { PluginApproval } from './Plugins'
import { runWidget } from './sandbox'
import { Surface } from './Surface'
import type { PluginCall, WidgetEvent, WidgetHost, WidgetOutput, WidgetState } from './types'

export type RunningApp = {
  id: string
  title: string
  html: string
  state: WidgetState
  readOnly: boolean
  commit: (state: WidgetState) => Promise<void>
}

type Props = RunningApp & {
  host?: WidgetHost
  preview?: boolean
  onTrialChange?: (value: WidgetState) => void
  onBusy?: (busy: boolean) => void
  onFailure?: (message: string) => void
}

export function Runtime(props: Props) {
  const { html, id, title, state, readOnly, host, preview } = props
  const [output, setOutput] = useState<WidgetOutput>()
  const [pending, setPending] = useState<WidgetState>({})
  const [issue, setIssue] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState(0)
  const [call, setCall] = useState<PluginCall>()
  const latest = useRef(props)
  useLayoutEffect(() => { latest.current = props })
  const enqueue = useRef<(event: WidgetEvent) => void>(() => {})
  const external = useRef(state)
  const lastWrite = useRef<WidgetState>(undefined)
  const [reload, reset] = useState(0)
  useEffect(() => {
    if (external.current === state) return
    const previous = external.current
    external.current = state
    const value = JSON.stringify(state)
    if (value === JSON.stringify(previous) || value === JSON.stringify(lastWrite.current)) return
    lastWrite.current = undefined
    reset(n => n + 1)
  }, [state])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let data = external.current
    let running = false
    const queue: WidgetEvent[] = []
    setOutput(undefined)
    setCall(undefined)
    setPending({})
    setIssue('')
    setNotice('')
    async function drain() {
      if (running) return
      running = true
      latest.current.onBusy?.(true)
      try {
        while (queue.length) {
          const event = queue.shift()!
          const commit = latest.current.commit
          const next = await runWidget(html, data, event, signal)
          if (signal.aborted) return
          parseMarkup(next.html)
          if (event.type !== 'init' && preview) latest.current.onTrialChange?.(next.state)
          if (event.type !== 'init' && !preview) {
            if (latest.current.readOnly) throw new Error(t('当前内容只读', 'This app is read-only.'))
            lastWrite.current = next.state
            await commit(next.state)
            if (signal.aborted) return
          }
          data = next.state
          setOutput(next)
          const newer: WidgetState = {}
          for (const change of queue) {
            if (change.type === 'input') newer[change.name] = change.value
          }
          setPending(newer)
        }
      } catch (error) {
        if (signal.aborted) return
        queue.length = 0
        const message = error instanceof Error ? error.message.slice(0, 500) : t('应用运行失败', 'App failed to run')
        setIssue(message)
        latest.current.onFailure?.(message)
      } finally {
        running = false
        if (!signal.aborted) latest.current.onBusy?.(false)
      }
    }
    enqueue.current = event => {
      if (signal.aborted || (latest.current.readOnly && event.type !== 'init')) return
      if (event.type === 'input') {
        const last = queue.at(-1)
        if (last?.type === 'input' && last.name === event.name) queue.pop()
      }
      if (queue.length >= 32) {
        setNotice(t('操作较快，请稍后再试。', 'Please wait for pending changes.'))
        return
      }
      if (event.type === 'input') setPending(values => ({ ...values, [event.name]: event.value }))
      queue.push(event)
      void drain()
    }
    enqueue.current(initialize)
    return () => {
      controller.abort()
      if (running) latest.current.onBusy?.(false)
    }
  }, [html, id, preview, retry, reload])

  function requestPlugin(request: PluginCall) {
    if (readOnly) return
    if (!host || preview) {
      setNotice(preview ? t('预览中使用模拟结果。', 'Preview uses sample results.') :
        t('协作空间只允许应用内操作。', 'Only in-app actions are available in a shared space.'))
      if (preview) enqueue.current({ type: 'plugin', name: request.name, value: t('测试结果', 'Sample result') })
      return
    }
    setCall(request)
  }
  return <div className="widget-runtime">
    {!output && !issue && <p role="status">{t('正在打开…', 'Opening…')}</p>}
    {output && <Surface html={output.html} state={{ ...output.state, ...pending }} readOnly={readOnly || !!issue}
      onEvent={event => enqueue.current(event)} onPlugin={requestPlugin} />}
    {notice && <p role="status" className="vb-muted">{notice}</p>}
    {issue && <div role="alert" className="vb-error">{issue}
      <Button onClick={() => setRetry(n => n + 1)}>{t('重新载入', 'Reload')}</Button>
    </div>}
    {call && host && !preview && !readOnly && <PluginApproval host={host} appId={id} appTitle={title} call={call}
      onClose={() => setCall(undefined)} onResult={value => {
        enqueue.current({ type: 'plugin', name: call.name, value })
        setCall(undefined)
      }} />}
  </div>
}
