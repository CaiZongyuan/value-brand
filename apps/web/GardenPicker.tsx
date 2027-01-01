import { memo, useEffect, useRef, useState } from 'react'
import { Checkbox, CheckboxGroup, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import CloudFog from 'kubai-icons-react/line/icons/cloud-fog'
import CloudRain from 'kubai-icons-react/line/icons/cloud-rain'
import CloudSnow from 'kubai-icons-react/line/icons/cloud-snow'
import Sun from 'kubai-icons-react/line/icons/sun'
import { Button, Input, Modal } from '../../packages/ui/controls'
import { Check, RefreshCw } from '../../packages/ui/icons'
import { getLocale, t } from '../../packages/ui/i18n'
import { flowers, gardens, layerNames, sceneForDay, sceneForWeather, sceneView, selectedViews, shuffleScene,
  skies, viewOrder, views, weatherEffects, type GardenLayers, type GardenView, type GardenWeather, type Scene } from './gardenScenes'
import './garden-picker.css'
import './garden-weather.css'

const weatherIcons = { fair: Sun, mist: CloudFog, rain: CloudRain, snow: CloudSnow }

export const Scenery = memo(function Scenery({ layers }: { layers: GardenLayers }) {
  const { sky, view, left, right } = layers
  const landscape = selectedViews(view)
  const bokeh = flowers[left] || flowers[right]
  return <>
    {skies[sky] && <img alt="" className="garden-clouds" src={skies[sky]} />}
    {sky === 'stars' && <div className="garden-stars" />}
    {landscape.length > 0 && <div className="garden-distance" data-layered={landscape.length > 1 || undefined}>
      {landscape.map(id => <img key={id} alt="" className="garden-horizon" data-view={id} src={views[id]} decoding="async" />)}
    </div>}
    {flowers[left] && <img alt="" className="garden-cosmos" data-flower={left} src={flowers[left]} />}
    {flowers[right] && <img alt="" className="garden-flax" data-flower={right} src={flowers[right]} />}
    {bokeh && <img alt="" className="garden-bokeh" src={bokeh} />}
    {layers.weather !== 'fair' && <div className="garden-atmosphere" data-weather={layers.weather} />}
  </>
})

function LandscapeChoices({ view, select }: { view: GardenLayers['view']; select(view: GardenLayers['view']): void }) {
  const names = layerNames()
  const label = t('远景', 'Landscape')
  return <div>
    <strong>{label}</strong> <small>{t('可多选', 'Choose any')}</small>
    <CheckboxGroup<GardenView> className="garden-options garden-views" aria-label={label}
      value={selectedViews(view)} onValueChange={selection => select(sceneView(selection))}>
      {viewOrder.map(id => <label key={id}>
        <img src={views[id]} alt="" loading="lazy" decoding="async" />
        <span>
          <Checkbox value={id}>
            <CheckboxIndicator><Check size={14} /></CheckboxIndicator>
          </Checkbox>
          {names[id]}
        </span>
      </label>)}
    </CheckboxGroup>
  </div>
}

function LayerChoices<K extends keyof ReturnType<typeof layerNames>>({ label, choices, current, select }: {
  label: string; choices: Record<K, string>; current: K; select(value: K): void
}) {
  const names = layerNames()
  return <div>
    <strong>{label}</strong>
    <RadioGroup<K> className="garden-options" aria-label={label} value={current} onValueChange={value => { if (value) select(value) }}>
      {(Object.keys(choices) as K[]).map(value => <Radio key={value} value={value}>
        {choices[value] && <img src={choices[value]} alt="" loading="lazy" />}
        <span>{names[value]}</span>
        {current === value && <Check size={13} />}
      </Radio>)}
    </RadioGroup>
  </div>
}

async function weatherAt(city: string, signal: AbortSignal) {
  const key = 'vb-weather:' + getLocale() + ':' + city
  try {
    const entry = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (entry?.until > Date.now() && typeof entry.city === 'string' && Number.isInteger(entry.code)) return entry as { city: string; code: number }
  } catch { /* storage may be unavailable */ }
  const options = { signal, credentials: 'omit', referrerPolicy: 'no-referrer' } as const
  const query = new URLSearchParams({ name: city, count: '1', language: getLocale() === 'en' ? 'en' : 'zh' })
  const places = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + query, options)
  const place = (await places.json()).results?.[0]
  if (!place || !Number.isFinite(place.latitude) || !Number.isFinite(place.longitude)) throw new Error()
  const forecast = new URLSearchParams({ latitude: place.latitude, longitude: place.longitude, current: 'weather_code' })
  const response = await fetch('https://api.open-meteo.com/v1/forecast?' + forecast, options)
  const code = (await response.json()).current?.weather_code
  if (!Number.isInteger(code)) throw new Error()
  const entry = { city: String(place.name), code, until: Date.now() + 3600000 }
  try { localStorage.setItem(key, JSON.stringify(entry)) } catch { /* use this result once */ }
  return entry
}

function Weather({ apply }: { apply(layers: GardenLayers): void }) {
  const [city, setCity] = useState('')
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function lookup() {
    if (loading || !city.trim()) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setMessage('')
    try {
      const result = await weatherAt(city.trim(), AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      if (controller.signal.aborted) return
      const match = sceneForWeather(result.code)
      setMessage(result.city + ' · ' + match.label)
      apply(match.layers)
    } catch {
      if (!controller.signal.aborted) setMessage(t('未能查询天气，请检查城市名和网络。', 'Check the city name and network.'))
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  return <div className="garden-weather">
    <Input aria-label={t('城市', 'City')} maxLength={70} value={city} onValueChange={value => { setCity(value); setMessage('') }}
      placeholder={t('输入城市', 'Enter city')} disabled={loading} />
    <Button onClick={lookup} disabled={loading || !city.trim()} data-agent-confirm={t('将城市名发送给 Open-Meteo 查询天气', 'Send the city name to Open-Meteo')}>
      {loading ? t('查询中…', 'Checking…') : t('按天气搭配', 'Match weather')}
    </Button>
    <small role="status">{message || t('仅查询时向 Open-Meteo 发送城市名和城市坐标。', 'Looks up the city and its coordinates with Open-Meteo on request.')}</small>
  </div>
}

export function GardenPicker({ scene, now, light, close, save, pet, moving }: {
  scene: Scene; now: Date; light: string; close(): void; save(scene: Scene): void; pet?: string; moving: boolean
}) {
  const [selection, setSelection] = useState(scene)
  const draft = sceneForDay(selection, now)
  function apply(change: Partial<GardenLayers>) {
    setSelection(previous => ({ ...sceneForDay(previous, now), ...change, daily: false }))
  }
  const moods = { meadow: t('原初', 'Classic'), fresh: t('清新', 'Fresh'), bright: t('元气', 'Bright'),
    calm: t('宁静', 'Calm'), dreamy: t('星夜', 'Dreamy') }
  const phase = draft.sky === 'stars' ? 'night' : light
  const weather = { fair: t('晴好', 'Fair'), mist: t('薄雾', 'Mist'), rain: t('下雨', 'Rain'), snow: t('下雪', 'Snow') }
  return <Modal title={t('装扮花园', 'Style your garden')} onClose={close}>
    <div className="garden-picker">
      <div className="garden-sample" data-light={phase} data-moving={moving || undefined} aria-hidden="true">
        <div className="garden-layer" data-light={phase} />
        <Scenery layers={draft} />
        {pet && <img className="garden-sample-pet" src={pet} alt="" />}
      </div>
      <div className="garden-moods">
        {(Object.keys(moods) as (keyof typeof moods)[]).map(key => <Button key={key} variant="ghost" onClick={() => apply(gardens[key])}>{moods[key]}</Button>)}
      </div>
      <div>
        <strong>{t('天气', 'Weather')}</strong>
        <RadioGroup<GardenWeather> className="garden-options garden-conditions" aria-label={t('天气', 'Weather')}
          value={draft.weather} onValueChange={weather => { if (weather) apply({ weather }) }}>
          {weatherEffects.map(value => {
            const Icon = weatherIcons[value]
            return <Radio key={value} value={value}><Icon size={20} /><span>{weather[value]}</span></Radio>
          })}
        </RadioGroup>
      </div>
      <LayerChoices label={t('天空', 'Sky')} choices={skies} current={draft.sky} select={sky => apply({ sky })} />
      <LandscapeChoices view={draft.view} select={view => apply({ view })} />
      <LayerChoices label={t('左侧花枝', 'Left flowers')} choices={flowers} current={draft.left} select={left => apply({ left })} />
      <LayerChoices label={t('右侧花枝', 'Right flowers')} choices={flowers} current={draft.right} select={right => apply({ right })} />
      <Weather apply={apply} />
      <label>{t('每天换一景', 'New scene each day')}
        <Switch aria-label={t('每天换一景', 'New scene each day')} checked={draft.daily} onCheckedChange={daily => setSelection({ ...draft, daily })}><SwitchThumb /></Switch>
      </label>
      {pet && <label>{t('让宠物偶尔出声问候', 'Occasional spoken greetings')}
        <Switch aria-label={t('让宠物偶尔出声问候', 'Occasional spoken greetings')} checked={draft.speak} onCheckedChange={speak => setSelection({ ...draft, speak })}
          data-agent-confirm={draft.speak ? undefined : t('允许宠物主动出声', 'Allow spoken greetings')}><SwitchThumb /></Switch>
      </label>}
      <footer>
        <Button variant="ghost" onClick={() => apply(shuffleScene())}><RefreshCw size={16} />{t('换一组', 'Shuffle')}</Button>
        <Button variant="primary" onClick={() => save(draft)}>{t('应用', 'Apply')}</Button>
      </footer>
    </div>
  </Modal>
}
