import { useEffect, useRef, useState } from 'react'
import { useDirectoryBack } from '../../directory/Confirm'
import { Button, Modal } from '../../ui/controls'
import { t } from '../../ui/i18n'
import { PluginApproval } from '../widgets/Plugins'
import type { PluginCall, WidgetHost } from '../widgets/types'
import { denied, type Review } from './review'

type Request = { review: Review } | { plugin: PluginCall; host: WidgetHost; id: string; title: string }
type Pending = { request: Request; finish: (value?: string) => void }

export function useApprovals() {
  const [current, setCurrent] = useState<Pending>()
  const pending = useRef<Pending>(undefined)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pending.current?.finish()
    }
  }, [])
  function ask(request: Request, signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      signal.throwIfAborted()
      if (!mounted.current) return reject(denied())
      if (pending.current) return reject(new Error(t('请先处理上一个请求。', 'Finish the previous request first.')))
      const cancel = () => finish()
      function finish(value?: string) {
        if (pending.current?.finish !== finish) return
        signal.removeEventListener('abort', cancel)
        pending.current = undefined
        setCurrent(undefined)
        if (value === undefined || signal.aborted) reject(denied())
        else resolve(value)
      }
      signal.addEventListener('abort', cancel, { once: true })
      pending.current = { request, finish }
      setCurrent(pending.current)
    })
  }
  const modal = current && ('plugin' in current.request
    ? <PluginApproval host={current.request.host} appId={current.request.id} appTitle={current.request.title}
        call={current.request.plugin} onResult={current.finish} onClose={() => current.finish()} />
    : <ReviewDialog review={current.request.review} finish={current.finish} />)
  return {
    modal,
    approve: async (review: Review, signal: AbortSignal) => { await ask({ review }, signal) },
    plugin: (host: WidgetHost, id: string, title: string, plugin: PluginCall, signal: AbortSignal) => ask({ host, id, title, plugin }, signal),
  }
}

function ReviewDialog({ review, finish }: { review: Review; finish: Pending['finish'] }) {
  useDirectoryBack(true, () => finish())
  return <Modal title={review.title} onClose={() => finish()}>
    <p>{review.detail}</p>
    <pre className="project-text" data-agent-hidden>{review.content}</pre>
    {review.source && <details><summary>{t('查看函数代码', 'Review function source')}</summary>
      <pre className="project-text" data-agent-hidden>{review.source}</pre>
    </details>}
    <div className="vb-actions">
      <Button onClick={() => finish()}>{t('取消', 'Cancel')}</Button>
      <Button variant="primary" data-agent-confirm={review.title + ' ' + review.detail}
        onClick={() => finish('approved')}>{t('仅允许本次', 'Allow once')}</Button>
    </div>
  </Modal>
}
