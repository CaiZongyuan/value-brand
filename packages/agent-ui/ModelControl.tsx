import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Meter, MeterValue } from '@ui-sdk/react/meter'
import { Radio, RadioGroup, RadioIndicator } from '@ui-sdk/react/radio'
import { jsonPost, type ViewProps } from '../contracts'
import type { AgentPreferences, AgentSettings, Reasoning } from '../contracts/agent'
import { Button, Input, Modal } from '../ui/controls'
import { Check, ChevronDown, LoaderCircle, Settings2 } from '../ui/icons'
import { getLocale, t } from '../ui/i18n'
import { intensity } from './format'
import './model-control.css'

const path = '/api/agent/settings'

function share(tokens: number | null, budget: number | null | undefined, usedTokens: number, usedMicros = 0) {
  const shares: number[] = []
  if (budget === 0 || tokens === 0) return 0
  if (budget != null) shares.push(usedMicros / budget)
  if (tokens != null) shares.push(usedTokens / tokens)
  if (!shares.length) return null
  const used = Math.max(...shares)
  if (used > 0 && used < 0.01) return used * 100
  return Math.min(100, Math.floor(used * 100))
}

function Usage({ settings }: { settings: AgentSettings }) {
  const { remainingQuota, period, mode, daily, monthlyBudgetMicros, monthlyTokens } = settings
  const date = /^[0-9]{4}-(0[1-9]|1[012])$/.test(period)
    ? new Date(period + '-01T00:00:00').toLocaleDateString(getLocale(), { year: 'numeric', month: 'long' })
    : period
  const monthly = share(monthlyTokens, monthlyBudgetMicros, settings.usedTokens, settings.usedMicros)
  const today = daily && share(daily.dailyTokens, daily.dailyBudgetMicros, daily.usedTokens, daily.usedMicros)
  const percent = today ?? monthly
  const dailyZero = daily?.dailyTokens === 0 || daily?.dailyBudgetMicros === 0
  const monthlyZero = monthlyBudgetMicros === 0 || monthlyTokens === 0
  const dailyLabel = dailyZero ? t('今日可用', 'Available today') : t('今日已用', 'Used today')
  const monthlyLabel = monthlyZero ? t('本月可用', 'Available this month') : t('本月已用', 'Used this month')
  const label = today != null ? dailyLabel : monthlyLabel
  const reading = percent && percent < 1 ? '<1%' : (percent ?? 0).toLocaleString(getLocale()) + '%'
  const held = (daily?.dailyBudgetMicros != null && !!daily.reservedMicros) || (daily?.dailyTokens != null && !!daily.reservedTokens) ||
    (monthlyBudgetMicros != null && !!settings.reservedMicros) || (monthlyTokens != null && !!settings.reservedTokens)
  const exhausted = today === 100 || dailyZero
  const monthlyExhausted = monthly === 100 || monthlyZero
  return (
    <section className="vb-monthly-usage" data-exhausted={exhausted || monthlyExhausted || undefined}>
      {percent !== null && <Meter className="vb-usage-ring" data-ui-round="" value={percent} aria-label={label} getValueLabel={() => reading}>
        <MeterValue>{() => reading}</MeterValue>
      </Meter>}
      <div>
        <h3>{percent === null ? t('本月不限额', 'No monthly limit') : label}</h3>
        <span>{today != null ? t('北京时间 00:00 重置', 'Resets at 00:00 Beijing time') : date}</span>
        {mode === 'mock' && <span> · {t('模拟模式', 'Simulation')}</span>}
        {exhausted && <p className="vb-error">{t('今日额度已用尽', 'Daily limit reached')}</p>}
        {monthlyExhausted && <p className="vb-error">{t('本月额度已用尽', 'Monthly limit reached')}</p>}
        {held && <p>{t('另有用量待结算', 'Some usage is pending')}</p>}
        {!daily && mode === 'new-api' && remainingQuota === null && <p>{t('网关余额暂不可用', 'Gateway balance unavailable')}</p>}
        {!daily && remainingQuota !== null && remainingQuota <= 0 && <p className="vb-error">{t('网关额度已用尽', 'Gateway quota exhausted')}</p>}
      </div>
    </section>
  )
}

function ModelOptions({ settings, saving, save }: {
  settings: AgentSettings
  saving: boolean
  save: (choice: AgentPreferences) => Promise<void>
}) {
  const { enabled, models } = settings
  const [query, setQuery] = useState('')
  const filter = query.trim().toLowerCase()
  const matching = filter ? models.filter(item => (item.label + ' ' + item.id).toLowerCase().includes(filter)) : models
  const [choice, choose] = useState<AgentPreferences>({ model: settings.model, reasoning: settings.reasoning })
  const model = models.find(item => item.id === choice.model)
  const valid = enabled && model?.levels.includes(choice.reasoning)
  const changed = choice.model !== settings.model || choice.reasoning !== settings.reasoning
  const modelLabel = t('模型', 'Model')
  const levelLabel = t('思考强度', 'Reasoning effort')
  return (
    <>
      <Usage settings={settings} />
      {!enabled || !models.length ? (
        <p role="status">{!enabled ? t('模型访问已停用', 'Model access disabled') : t('尚未分配模型', 'No models assigned')}</p>
      ) : (
        <>
          <fieldset>
            <legend>{modelLabel}</legend>
            {models.length > 6 && <Input type="search" name="modelSearch" value={query} onValueChange={setQuery}
              className="vb-model-search" autoComplete="off" spellCheck={false}
              aria-label={t('搜索模型', 'Search models')} placeholder={t('搜索模型名称或 ID…', 'Search by name or ID…')} />}
            {!matching.length && <p role="status">{t('没有匹配的模型', 'No matching models')}</p>}
            <RadioGroup className="vb-agent-models" aria-label={modelLabel} disabled={saving} value={model?.id ?? null}
              onValueChange={id => {
                const next = models.find(item => item.id === id)
                if (!next?.levels.length) return
                const reasoning = next.levels.includes(choice.reasoning) ? choice.reasoning : next.levels[0]
                choose({ model: next.id, reasoning })
              }}>
              {matching.map(option => (
                <Radio key={option.id} value={option.id} disabled={!option.levels.length}>
                  <span>{option.label}</span>
                  <small>{option.label !== option.id && option.id}</small>
                  <RadioIndicator><Check size={16} /></RadioIndicator>
                </Radio>
              ))}
            </RadioGroup>
          </fieldset>
          {!!model?.levels.length && (
            <fieldset>
              <legend>{levelLabel}</legend>
              <RadioGroup<Reasoning> className="vb-segments vb-reasoning-options" aria-label={levelLabel} disabled={saving}
                value={valid ? choice.reasoning : null}
                onValueChange={reasoning => {
                  if (reasoning && model.levels.includes(reasoning)) choose({ model: model.id, reasoning })
                }}>
                {model.levels.map(level => <Radio key={level} value={level}>{intensity(level)}</Radio>)}
              </RadioGroup>
            </fieldset>
          )}
          <div className="vb-agent-pair vb-model-apply">
            <span>{t('从下次调用生效', 'Applies to the next run')}</span>
            <Button variant="primary" disabled={!valid || !changed} onClick={() => save(choice)}
              pendingAnnouncement={t('正在保存', 'Saving')} data-agent-confirm={t('保存模型和思考强度', 'Save model and reasoning effort')}>
              {saving && <LoaderCircle size={16} className="vb-spin" />}{t('保存选择', 'Save selection')}
            </Button>
          </div>
        </>
      )}
    </>
  )
}

export function ModelControl({ view: { api, toast, agentRevision } }: { view: ViewProps }) {
  const [open, setOpen] = useState(false)
  const [settings, setSettings] = useState<AgentSettings>()
  const [busy, setBusy] = useState<'loading' | 'saving'>()
  const [error, setError] = useState<'load' | 'save'>()
  const request = useRef(0)
  const loadedRevision = useRef(agentRevision)
  const update = useCallback(async (choice?: AgentPreferences) => {
    const id = ++request.current
    setBusy(choice ? 'saving' : 'loading')
    setError(undefined)
    try {
      const data = await api<AgentSettings>(path, choice && jsonPost(choice))
      if (id !== request.current) return
      setSettings(data)
      if (choice) {
        setOpen(false)
        toast(t('已保存，下次调用生效', 'Saved for your next run'))
      }
    } catch {
      if (id !== request.current) return
      setSettings(undefined)
      setError(choice ? 'save' : 'load')
    } finally {
      if (id === request.current) setBusy(undefined)
    }
  }, [api, toast])
  useEffect(() => {
    void update()
    return () => { request.current++ }
  }, [update])
  useEffect(() => {
    if (open || busy || loadedRevision.current === agentRevision) return
    loadedRevision.current = agentRevision
    void update()
  }, [agentRevision, busy, open, update])
  useEffect(() => {
    if (open || busy) return
    function sync() { if (!document.hidden) void update() }
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('online', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('online', sync)
    }
  }, [update, open, busy])
  const label = t('模型与用量', 'Model and usage')
  const selected = settings?.enabled && settings.models.find(item => item.id === settings.model)
  const current = selected && settings ? selected.label + ' · ' + intensity(settings.reasoning) : label
  return (
    <>
      <Button variant="ghost" className="vb-agent-model" aria-label={label} title={current} aria-haspopup="dialog" disabled={busy === 'saving'}
        onClick={() => {
          setOpen(true)
          if (!busy) void update()
        }}>
        <Settings2 size={16} /><span>{current}</span><ChevronDown size={16} />
      </Button>
      {open && createPortal(
        <Modal title={t('模型与个人用量', 'Model and personal usage')} onClose={() => setOpen(false)}>
          <div className="vb-agent-panel">
            {busy === 'loading' && <p role="status">{t('正在读取设置…', 'Loading settings…')}</p>}
            {error && (
              <div className="vb-agent-pair">
                <p role="alert" className="vb-error">{error === 'load' ? t('无法读取模型设置', 'Could not load model settings')
                  : t('保存未确认，请重新读取可用模型', 'Save unconfirmed. Reload available models.')}</p>
                <Button onClick={() => update()}>{t('重新加载', 'Reload')}</Button>
              </div>
            )}
            {settings && busy !== 'loading' && <ModelOptions settings={settings} saving={busy === 'saving'} save={update} />}
          </div>
        </Modal>, document.body,
      )}
    </>
  )
}
