import { useEffect, useState } from 'react'
import {
  AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { jsonPost, type Api } from '../../contracts'
import type { ContextChange, ContextPolicy } from '../../contracts/agent'
import { Button } from '../../ui/controls'
import { RefreshCcw, Settings2 } from '../../ui/icons'
import { t } from '../../ui/i18n'
import { count } from '../format'

type Boundary = ContextChange['boundary']
type PolicyProps = { api: Api; path: string }
const limits = [0, 6, 12, 24, 48] as const

function BoundaryAction({ restore, disabled, save }: {
  restore: boolean
  disabled: boolean
  save: (boundary: Boundary) => Promise<void>
}) {
  const label = restore ? t('恢复旧历史', 'Restore history') : t('从这里重新开始', 'Start fresh here')
  const detail = restore
    ? t('后续调用可按历史条数重新带入此前的消息。已遗忘或无权访问的内容仍会排除。',
      'Future runs can use earlier messages within the history limit. Forgotten or inaccessible content stays excluded.')
    : t('后续调用只会带入确认时最新消息之后的历史。已发送的消息、个人记忆和运行中的任务都会保留。',
      'Future runs will use history after the latest message at confirmation. Sent messages, memories and active tasks are kept.')
  return (
    <AlertDialog onOpenChange={(open, details) => {
      if (!open && details.returnValue === 'confirm') void save(restore ? 'restore' : 'restart')
    }}>
      <AlertDialogTrigger data-ui-button="outline" disabled={disabled}>{label}</AlertDialogTrigger>
      <AlertDialogBackdrop className="vb-overlay" />
      <AlertDialogContent className="vb-ctx-confirm">
        <AlertDialogTitle>{label + t('？', '?')}</AlertDialogTitle>
        <AlertDialogDescription>{detail}</AlertDialogDescription>
        <div className="vb-actions">
          <AlertDialogClose data-ui-button="outline">{t('取消', 'Cancel')}</AlertDialogClose>
          <AlertDialogClose data-ui-button="primary" value="confirm" data-agent-confirm={label + ' · ' + detail}>
            {restore ? t('确认恢复', 'Confirm restore') : t('确认重新开始', 'Confirm restart')}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function PolicyForm({ api, path, initial, reload }: PolicyProps & { initial: ContextPolicy; reload: () => void }) {
  const [policy, setPolicy] = useState(initial)
  const [limit, setLimit] = useState(initial.historyLimit)
  const [memory, setMemory] = useState(initial.memoryEnabled)
  const [status, setStatus] = useState<'ready' | 'saving' | 'saved' | 'conflict' | 'failed'>('ready')
  const changed = limit !== policy.historyLimit || memory !== policy.memoryEnabled
  const blocked = status === 'saving' || status === 'conflict' || status === 'failed'
  const historyLabel = t('最多带入的历史消息数', 'History message limit')
  const memoryLabel = t('个人记忆召回与写入', 'Recall and save personal memories')
  async function save(boundary: Boundary) {
    if (blocked) return
    setStatus('saving')
    const body: ContextChange = { version: policy.version, historyLimit: limit, memoryEnabled: memory, boundary }
    try {
      const saved = await api<ContextPolicy>(path, jsonPost(body))
      setPolicy(saved)
      setLimit(saved.historyLimit)
      setMemory(saved.memoryEnabled)
      setStatus('saved')
    } catch (error) {
      const conflict = error && typeof error === 'object' && 'status' in error && error.status === 409
      setStatus(conflict ? 'conflict' : 'failed')
    }
  }
  return (
    <div className="vb-ctx-stack vb-ctx-settings">
      <section className="vb-ctx-stack">
        <h3><Settings2 size={17} />{t('从下次调用生效', 'Applies to future runs')}</h3>
        <fieldset>
          <legend>{historyLabel}</legend>
          <RadioGroup className="vb-segments" aria-label={historyLabel} value={String(limit)} disabled={blocked}
            onValueChange={value => {
              const choice = limits.find(item => String(item) === value)
              if (choice != null) setLimit(choice)
              setStatus('ready')
            }}>
            {limits.map(value => <Radio key={value} value={String(value)}>{value}</Radio>)}
          </RadioGroup>
        </fieldset>
        <p className="vb-muted">{t('选 0 时跳过历史消息，已有消息保留在对话中。',
          'Choose 0 to skip chat history. Existing messages stay in this chat.')}</p>
        <label>
          {memoryLabel}
          <Switch aria-label={memoryLabel} checked={memory} disabled={blocked}
            onCheckedChange={enabled => { setMemory(enabled); setStatus('ready') }}><SwitchThumb /></Switch>
        </label>
        <div className="vb-agent-pair">
          <span>{t('仅此对话', 'This chat only')}</span>
          <Button variant="primary" disabled={blocked || !changed} onClick={() => save('keep')}
            data-agent-confirm={t('保存此对话的历史和记忆设置', 'Save history and memory settings for this chat')}>
            {t('保存设置', 'Save settings')}
          </Button>
        </div>
      </section>
      {status === 'saving' && <p role="status">{t('正在保存…', 'Saving…')}</p>}
      {status === 'saved' && <p role="status">{t('已保存，下次调用生效。', 'Saved for the next run.')}</p>}
      {(status === 'failed' || status === 'conflict') && <div className="vb-agent-pair">
        <p className="vb-error" role="alert">{status === 'conflict'
          ? t('设置已在其他地方更新，请重新读取后再修改。', 'Settings changed elsewhere. Reload before editing.')
          : t('保存结果未确认，请重新读取设置。', 'Save unconfirmed. Reload to check your settings.')}</p>
        <Button onClick={reload}>{t('重新读取', 'Reload settings')}</Button>
      </div>}
      <section className="vb-ctx-stack">
        <h3><RefreshCcw size={17} />{t('历史起点', 'History boundary')}</h3>
        <p>{policy.afterSeq > 0
          ? t('只带入第 ' + count(policy.afterSeq) + ' 条消息之后的历史。', 'Only history after message ' + count(policy.afterSeq) + ' is eligible.')
          : t('从对话开头按条数选取最近的可用消息。', 'Use the latest eligible messages from the full conversation.')}</p>
        {changed && <p className="vb-muted">{t('请先保存设置，再调整历史起点。', 'Save settings before changing the boundary.')}</p>}
        <div className="vb-agent-pair">
          <BoundaryAction restore={false} disabled={blocked || changed} save={save} />
          {policy.afterSeq > 0 && <BoundaryAction restore disabled={blocked || changed} save={save} />}
        </div>
      </section>
    </div>
  )
}

export function Management({ api, path }: PolicyProps) {
  const [record, setRecord] = useState<{ api: Api; policy: ContextPolicy | null }>()
  const [attempt, retry] = useState(0)
  function reload() {
    setRecord(undefined)
    retry(value => value + 1)
  }
  useEffect(() => {
    let active = true
    api<ContextPolicy>(path).then(policy => {
      if (active) setRecord({ api, policy })
    }).catch(() => {
      if (active) setRecord({ api, policy: null })
    })
    return () => { active = false }
  }, [api, path, attempt])
  if (record?.api !== api) return <p role="status">{t('正在读取设置…', 'Loading settings…')}</p>
  if (!record.policy) return <div className="vb-agent-pair">
    <p className="vb-error" role="alert">{t('暂时无法读取上下文设置', 'Context settings unavailable')}</p>
    <Button onClick={reload}>{t('重试', 'Retry')}</Button>
  </div>
  return <PolicyForm api={api} path={path} initial={record.policy} reload={reload} />
}
