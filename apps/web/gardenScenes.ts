import { t } from '../../packages/ui/i18n'
import alpine from './garden/snow-peak.webp'
import forest from './garden/pine-forest.webp'
import lake from './garden/alpine-lake.webp'
import chamomile from './garden/daisy.webp'
import tulips from './garden/tulip.webp'
import pink from './garden/ranunculus.webp'
import hydrangea from './garden/hydrangea.webp'
import cosmos from './garden/cosmos.webp'
import flax from './garden/flax.webp'
import clouds from './garden/cumulus.webp'
import cirrus from './garden/cirrus.webp'

export const skies = { clear: '', clouds, cirrus, stars: '' }
export const views = { alpine, forest, lake }
export type GardenView = keyof typeof views
export const viewOrder = Object.keys(views) as GardenView[]
export const flowers = { cosmos, flax, chamomile, tulips, pink, hydrangea, none: '' }
export const weatherEffects = ['fair', 'mist', 'rain', 'snow'] as const
export type GardenWeather = typeof weatherEffects[number]
export type GardenLayers = {
  sky: keyof typeof skies
  weather: GardenWeather
  view: 'meadow' | GardenView | GardenView[]
  left: keyof typeof flowers
  right: keyof typeof flowers
}
export type Scene = GardenLayers & { daily: boolean; speak: boolean }

export function selectedViews(view: GardenLayers['view']): GardenView[] {
  if (view === 'meadow') return []
  return Array.isArray(view) ? view : [view]
}

// Keep the v0.6.2 value for bare meadow and single views. Paint stacks back to front.
export function sceneView(selection: GardenView[]): GardenLayers['view'] {
  const layers = viewOrder.filter(view => selection.includes(view))
  return layers.length > 1 ? layers : layers[0] ?? 'meadow'
}

export const gardens = {
  meadow: { sky: 'clear', weather: 'fair', view: 'meadow', left: 'cosmos', right: 'flax' },
  fresh: { sky: 'clouds', weather: 'fair', view: 'lake', left: 'chamomile', right: 'flax' },
  calm: { sky: 'cirrus', weather: 'fair', view: 'alpine', left: 'cosmos', right: 'hydrangea' },
  bright: { sky: 'clouds', weather: 'fair', view: 'forest', left: 'tulips', right: 'chamomile' },
  dreamy: { sky: 'stars', weather: 'fair', view: 'lake', left: 'pink', right: 'hydrangea' },
} as const satisfies Record<string, GardenLayers>

export function sceneForWeather(code: number): { layers: GardenLayers; label: string } {
  if (code === 45 || code === 48) {
    return { layers: { ...gardens.fresh, weather: 'mist', view: 'forest' }, label: t('雾天', 'Fog') }
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return { layers: { ...gardens.calm, weather: 'snow', sky: 'clouds' }, label: t('雪天', 'Snow') }
  }
  if (code >= 51) {
    return { layers: { ...gardens.bright, weather: 'rain', right: 'hydrangea' }, label: t('雨天', 'Rain') }
  }
  if (code > 1) return { layers: gardens.fresh, label: t('多云', 'Cloudy') }
  return { layers: { ...gardens.bright, sky: 'cirrus' }, label: t('晴天', 'Clear') }
}

export function layerNames() {
  return {
    clear: t('晴空', 'Clear'), clouds: t('白云', 'Clouds'), cirrus: t('流云', 'Wisps'), stars: t('繁星', 'Stars'),
    alpine: t('雪山', 'Snow peak'), lake: t('湖畔', 'Lake'), forest: t('松林', 'Pines'),
    cosmos: t('秋英', 'Cosmos'), flax: t('亚麻', 'Flax'), chamomile: t('雏菊', 'Daisy'), tulips: t('郁金香', 'Tulip'),
    pink: t('洋牡丹', 'Ranunculus'), hydrangea: t('绣球', 'Hydrangea'), none: t('无', 'None'),
  }
}

export function readScene(key: string): Scene {
  const initial: Scene = { ...gardens.calm, daily: false, speak: false }
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!value || !Object.hasOwn(skies, value.sky) ||
      !Object.hasOwn(flowers, value.left) || !Object.hasOwn(flowers, value.right)) return initial
    const { view } = value
    if (!Array.isArray(view) && view !== 'meadow' && !viewOrder.includes(view)) return initial
    return { sky: value.sky, view: Array.isArray(view) ? sceneView(view) : view, left: value.left, right: value.right,
      weather: weatherEffects.includes(value.weather) ? value.weather : 'fair',
      daily: value.daily === true, speak: value.speak === true }
  } catch {
    return initial
  }
}

export function shuffleScene(seed = Math.random() * 0x100000000): GardenLayers {
  let state = seed >>> 0
  function random() {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 0x100000000
  }
  function pick<K extends string>(items: Record<K, string>, skip?: K) {
    const choices = (Object.keys(items) as K[]).filter(item => item !== skip)
    return choices[Math.floor(random() * choices.length)]
  }
  const left = pick(flowers, 'none')
  const sky = pick(skies)
  const view = sceneView(viewOrder.filter(() => random() < .5))
  const right = pick(flowers, left)
  const weather = sky === 'stars' ? 'fair' : weatherEffects[state % weatherEffects.length]
  return { sky, view, left, right, weather }
}

export function sceneForDay(scene: Scene, now: Date): Scene {
  if (!scene.daily) return scene
  const day = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000
  return { ...scene, ...shuffleScene(Math.imul(day, 2654435761)) }
}
