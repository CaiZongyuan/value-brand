import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'
import { PlushAvatar } from '@vb/companion/PlushAvatar.tsx'
import { ToolProgress } from '@vb/agent-ui/tools.tsx'
import Activity from '@vb/agent-ui/activity/index.tsx'
import { Checklist, type Rename } from '@vb/light-apps/space-checklist.tsx'
import type { SpaceItem, SpaceItemChange } from '@vb/contracts/spaces.ts'
import type { Message } from '@vb/contracts/index.ts'
import type { Detail } from '@vb/light-apps/space-shared.tsx'
import { DemoMachine } from '../../demos/core/machine.ts'
import { createRealClock, type DemoClock } from '../../demos/core/clock.ts'
import { readDemoStorage, removeDemoStorage, writeDemoStorage } from '../../demos/core/storage.ts'
import {
  KYOTO_SCENARIOS,
  buildDemoRunInsights,
  savedD2Schema,
  seedChecklistItems,
  type KyotoScenario,
} from '../../demos/fixtures/d2-kyoto.ts'

export interface D2KyotoIslandProps {
  locale: 'en' | 'zh-CN'
  baseUrl?: string
  clock?: DemoClock
  autoStart?: boolean
}

interface D2Domain {
  scenarioId: KyotoScenario['id']
  items: SpaceItem[]
  simulateError: boolean
  savedAtMs: number | null
}

const STORAGE_KEY = 'd2:kyoto'

function applySpaceChange(items: SpaceItem[], change: SpaceItemChange): SpaceItem[] {
  if (change.op === 'add') return [...items, change.item]
  if (change.op === 'check') {
    return items.map((item) => (item.id === change.itemId ? { ...item, checked: change.checked } : item))
  }
  if (change.op === 'rename') {
    return items.map((item) => (item.id === change.itemId ? { ...item, text: change.text } : item))
  }
  if (change.op === 'remove') {
    return items.filter((item) => item.id !== change.itemId)
  }
  return items
}

export function D2KyotoIsland({ locale, baseUrl = '/', clock, autoStart = false }: D2KyotoIslandProps) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'
  const clockRef = useRef<DemoClock>(clock ?? createRealClock())

  const machineRef = useRef<DemoMachine<D2Domain> | null>(null)
  if (!machineRef.current) {
    const restored = readDemoStorage(STORAGE_KEY, savedD2Schema)
    const defaultScenario = KYOTO_SCENARIOS[0]
    const initialDomain: D2Domain = restored
      ? {
          scenarioId: restored.scenarioId,
          items: restored.items,
          simulateError: false,
          savedAtMs: restored.savedAtMs,
        }
      : {
          scenarioId: defaultScenario.id,
          items: seedChecklistItems(defaultScenario, locale),
          simulateError: false,
          savedAtMs: null,
        }
    machineRef.current = new DemoMachine(initialDomain, {
      clock: clockRef.current,
      initialPhase: restored ? 'saved' : 'idle',
      persisted: Boolean(restored),
    })
  }

  const [, setTick] = useState(0)
  const [rename, setRename] = useState<Rename | undefined>(undefined)

  useEffect(() => {
    const machine = machineRef.current!
    const unsub = machine.subscribe(() => setTick((n) => n + 1))
    return () => {
      unsub()
      machine.cancelPendingTimers()
    }
  }, [])

  const snap = machineRef.current.getState()
  const scenario = KYOTO_SCENARIOS.find((s) => s.id === snap.domain.scenarioId) ?? KYOTO_SCENARIOS[0]
  const doneCount = snap.domain.items.filter((i) => i.checked).length

  function runScenario(nextScenarioId: KyotoScenario['id'], simulateFailure = false) {
    const machine = machineRef.current!
    const picked = KYOTO_SCENARIOS.find((s) => s.id === nextScenarioId) ?? KYOTO_SCENARIOS[0]
    setRename(undefined)
    const token = machine.beginRun(
      {
        scenarioId: picked.id,
        items: seedChecklistItems(picked, locale),
        simulateError: simulateFailure,
        savedAtMs: null,
      },
      'running',
    )

    const reduced =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const step1Delay = reduced ? 80 : 520
    const step2Delay = reduced ? 160 : 1180

    machine.scheduleInRun(token, step1Delay, () => {
      if (simulateFailure) {
        machine.transition('failed', { stepIndex: 1, errorCode: 'DEMO_SIMULATED_TIMEOUT' })
      } else {
        machine.transition('running', { stepIndex: 1 })
      }
    })

    if (!simulateFailure) {
      machine.scheduleInRun(token, step2Delay, () => {
        machine.transition('result', { stepIndex: 2 })
      })
    }
  }

  useEffect(() => {
    if (autoStart && machineRef.current?.getState().phase === 'idle') {
      runScenario(KYOTO_SCENARIOS[0].id, false)
    }
  }, [autoStart])

  function handleSave() {
    const machine = machineRef.current!
    const current = machine.getState()
    const now = clockRef.current.now()
    writeDemoStorage(STORAGE_KEY, {
      v: 1,
      scenarioId: current.domain.scenarioId,
      items: current.domain.items,
      savedAtMs: now,
    })
    machine.transition('saved', {
      persisted: true,
      domain: { ...current.domain, savedAtMs: now },
    })
  }

  function handleReset() {
    setRename(undefined)
    removeDemoStorage(STORAGE_KEY)
    const machine = machineRef.current!
    const picked = KYOTO_SCENARIOS[0]
    machine.transition('idle', {
      stepIndex: 0,
      persisted: false,
      errorCode: null,
      domain: {
        scenarioId: picked.id,
        items: seedChecklistItems(picked, locale),
        simulateError: false,
        savedAtMs: null,
      },
    })
  }

  const detail = useMemo(
    () =>
      ({
        id: `demo-${scenario.id}`,
        title: zh ? scenario.titleZh : scenario.titleEn,
        role: 'owner',
        kind: 'checklist',
        version: 1,
      }) as unknown as Detail,
    [scenario.id, scenario.titleEn, scenario.titleZh, zh],
  )

  const demoRun = useMemo(() => buildDemoRunInsights(locale), [locale])
  const demoMessage: Message = useMemo(
    () => ({
      id: 'demo-msg-d2',
      conversationId: 'demo-conv-d2',
      seq: 2,
      version: 1,
      createdAt: 1798761600000,
      sender: { id: 'fio', kind: 'agent', name: 'Fio' },
      text: zh ? scenario.summaryZh : scenario.summaryEn,
      status: snap.phase === 'running' ? 'streaming' : 'sent',
      mentions: [],
      runId: 'demo-run-kyoto-01',
      localApp: true,
    }),
    [scenario.summaryEn, scenario.summaryZh, snap.phase, zh],
  )

  const fioState =
    snap.phase === 'running'
      ? snap.stepIndex === 0
        ? 'thinking'
        : 'working'
      : snap.phase === 'failed'
        ? 'error'
        : snap.phase === 'saved'
          ? 'done'
          : 'idle'

  const progressSteps = useMemo(() => {
    if (snap.phase !== 'running') return []
    return [
      {
        name: 'personal_memory',
        status: snap.stepIndex >= 1 ? ('done' as const) : ('running' as const),
        durationMs: snap.stepIndex >= 1 ? 190 : undefined,
      },
      ...(snap.stepIndex >= 1
        ? [{ name: 'create_document', status: 'running' as const }]
        : []),
    ]
  }, [snap.phase, snap.stepIndex])

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const downloadHref = zh ? `${normalizedBase}zh-cn/download/` : `${normalizedBase}download/`
  const docsHref = zh ? `${normalizedBase}zh-cn/docs/` : `${normalizedBase}docs/`

  return (
    <div className="demo-shell" data-air="" data-demo-id="D2">
      <div className="demo-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span className="site-badge" data-status="simulated">
            {zh ? '确定性模拟演示 · 零外部请求' : 'Simulated demo · Zero network calls'}
          </span>
          <span className="demo-disclosure">
            {zh ? '复用真实 Checklist / ToolProgress / Activity 组件' : 'Real Checklist, ToolProgress & Activity components'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <Button
            variant="outline"
            onClick={() => runScenario(scenario.id, true)}
            disabled={snap.phase === 'running'}
          >
            {zh ? '模拟异常' : 'Simulate error'}
          </Button>
          <Button variant="outline" onClick={handleReset}>
            {zh ? '重置演示' : 'Reset demo'}
          </Button>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
          gap: '0',
        }}
      >
        {/* Left: Conversation & Agent Progress Stream */}
        <div
          style={{
            padding: '24px',
            borderInlineEnd: '1px solid var(--air-hair)',
            background: 'linear-gradient(180deg, rgba(230,240,254,0.34) 0%, #FAFBFD 38%)',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <PlushAvatar state={fioState} size={52} interactive label={zh ? '轻点 Fio 打招呼' : 'Say hello to Fio'} />
            <div>
              <div style={{ fontWeight: 500, fontSize: '15.5px', color: 'var(--air-ink)' }}>
                Fio · {zh ? '个人与业务助手' : 'Personal & Business Assistant'}
              </div>
              <div style={{ fontSize: '13px', color: 'var(--site-ink-3)' }} aria-live="polite">
                {snap.phase === 'idle' && (zh ? '选择示例指令，亲手把对话变成小应用' : 'Pick a prompt to turn conversation into a living mini-app')}
                {snap.phase === 'running' && (zh ? '正在拆解任务并生成离线清单…' : 'Structuring steps and generating offline mini-app…')}
                {snap.phase === 'result' && (zh ? '已生成可交互清单（可直接勾选/改名/增删）' : 'Interactive checklist ready — edit items directly')}
                {snap.phase === 'saved' && (zh ? '已保存至当前浏览器演示空间' : 'Saved locally to this browser demo workspace')}
                {snap.phase === 'cancelled' && (zh ? '已中止本次生成，可随时重试' : 'Generation cancelled — ready to retry')}
                {snap.phase === 'failed' && (zh ? '演示模拟超时，请点击重试验证恢复' : 'Simulated timeout — retry to verify recovery')}
              </div>
            </div>
          </div>

          {/* Scenario selector pills */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {KYOTO_SCENARIOS.map((item) => {
              const active = item.id === scenario.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => runScenario(item.id, false)}
                  style={{
                    textAlign: 'start',
                    padding: '12px 14px',
                    borderRadius: '16px',
                    border: active ? '1px solid var(--air-sky-300)' : '1px solid var(--air-hair)',
                    background: active ? 'rgba(230,240,254,0.55)' : '#FFFFFF',
                    color: 'var(--air-ink)',
                    fontSize: '14px',
                    lineHeight: 1.5,
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ display: 'block', fontSize: '11.5px', fontWeight: 500, color: 'var(--site-sky-link)', marginBottom: '2px' }}>
                    {active ? (zh ? '当前示例 · 点击重新运行' : 'Selected prompt · Click to run') : (zh ? '切换示例' : 'Switch example')}
                  </span>
                  {zh ? item.promptZh : item.promptEn}
                </button>
              )
            })}
          </div>

          {snap.phase === 'idle' && (
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' }}>
              <Button variant="primary" onClick={() => runScenario(scenario.id, false)}>
                {zh ? '试试这个示例' : 'Try this example'}
              </Button>
            </div>
          )}

          {snap.phase === 'running' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <ToolProgress steps={progressSteps} detailed />
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button variant="outline" onClick={() => machineRef.current?.transition('cancelled')}>
                  {zh ? '取消生成' : 'Cancel'}
                </Button>
              </div>
            </div>
          )}

          {snap.phase === 'cancelled' && (
            <div
              role="status"
              style={{
                padding: '14px 16px',
                borderRadius: '16px',
                background: 'var(--air-cloud)',
                color: 'var(--air-ink-2)',
                fontSize: '14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
              }}
            >
              <span>{zh ? '生成已取消，未写入任何数据。' : 'Generation cancelled. Nothing was saved.'}</span>
              <Button variant="primary" onClick={() => runScenario(scenario.id, false)}>
                {zh ? '重新生成' : 'Run again'}
              </Button>
            </div>
          )}

          {snap.phase === 'failed' && (
            <div
              role="alert"
              style={{
                padding: '14px 16px',
                borderRadius: '16px',
                background: '#FCE9EC',
                color: '#B93E4E',
                fontSize: '14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
              }}
            >
              <span>
                {zh
                  ? '模拟异常（DEMO_SIMULATED_TIMEOUT）：网络/模型超时时保留上下文并支持一键重试。'
                  : 'Simulated error (DEMO_SIMULATED_TIMEOUT): context preserved for clean one-click retry.'}
              </span>
              <Button variant="primary" onClick={() => runScenario(scenario.id, false)}>
                {zh ? '重试' : 'Retry'}
              </Button>
            </div>
          )}

          {(snap.phase === 'result' || snap.phase === 'saved') && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <Activity
                message={demoMessage}
                run={demoRun}
                preferences={{ thinking: 'folded', tools: 'folded', context: false, motion: true }}
              />
              <p style={{ margin: 0, fontSize: '14.5px', lineHeight: 1.65, color: 'var(--air-ink)' }}>
                {zh ? scenario.summaryZh : scenario.summaryEn}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', paddingTop: '6px' }}>
                <Button variant="primary" onClick={handleSave}>
                  {snap.phase === 'saved'
                    ? zh ? '已保存到演示空间（点击更新）' : 'Saved in demo space (Update)'
                    : zh ? '保存到演示应用空间' : 'Save to demo app space'}
                </Button>
                <a className="site-btn-text" href={downloadHref}>
                  {zh ? '下载真实客户端' : 'Download real client'}
                </a>
                <a className="site-btn-text" href={docsHref}>
                  {zh ? '阅读文档' : 'Read docs'}
                </a>
              </div>
              {snap.phase === 'saved' && (
                <p
                  role="status"
                  style={{
                    margin: 0,
                    padding: '10px 14px',
                    borderRadius: '14px',
                    background: 'rgba(79,174,134,0.12)',
                    color: 'var(--site-leaf-text)',
                    fontSize: '13px',
                  }}
                >
                  {zh
                    ? '仅保存在当前浏览器的 fioly_demo_v1:d2:kyoto 键中（未上传云端或创建远端资源），随时可点击「重置演示」清空。'
                    : 'Stored locally in your browser under fioly_demo_v1:d2:kyoto only (no remote server or account created). Click Reset demo anytime to clear.'}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Right: Real Production Interactive Checklist Artifact */}
        <div style={{ padding: '24px', background: '#FFFFFF', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px' }}>
            <div>
              <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--site-sky-link)', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
                {zh ? '可保存离线小应用 · L1 Artifact' : 'Offline Mini-App · L1 Artifact'}
              </span>
              <h3 style={{ margin: '4px 0 0', fontSize: '19px', fontWeight: 500, color: 'var(--air-ink)' }}>
                {zh ? scenario.titleZh : scenario.titleEn}
              </h3>
            </div>
            <span
              style={{
                fontSize: '13px',
                fontWeight: 500,
                fontVariantNumeric: 'tabular-nums',
                padding: '4px 10px',
                borderRadius: '999px',
                background: 'var(--air-cloud)',
                color: 'var(--air-ink-2)',
              }}
            >
              {doneCount} / {snap.domain.items.length}
            </span>
          </div>

          {snap.phase === 'idle' ? (
            <div
              style={{
                padding: '22px',
                borderRadius: '18px',
                background: 'var(--air-paper)',
                border: '1px dashed rgba(27,33,48,0.16)',
                color: 'var(--air-ink-2)',
                fontSize: '14px',
                lineHeight: 1.65,
              }}
            >
              <p style={{ margin: '0 0 12px' }}>
                {zh
                  ? '点击左侧「试试这个示例」，观察 Fio 如何先读取偏好、执行工具，再把 Markdown 直接解析为可勾选、可改名、可离线保存的真实清单应用。'
                  : 'Click “Try this example” on the left to watch Fio read preferences, execute tools, and parse Markdown directly into a live, editable offline checklist mini-app.'}
              </p>
              <Button variant="primary" onClick={() => runScenario(scenario.id, false)}>
                {zh ? '立即运行示例' : 'Run interactive example'}
              </Button>
            </div>
          ) : (
            <Checklist
              detail={detail}
              items={snap.domain.items}
              disabled={snap.phase === 'running'}
              rename={rename}
              setRename={setRename}
              change={(_base, change) => {
                machineRef.current?.updateDomain(
                  (current) => ({
                    ...current,
                    items: applySpaceChange(current.items, change),
                  }),
                  { phase: snap.phase === 'saved' ? 'result' : snap.phase },
                )
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
