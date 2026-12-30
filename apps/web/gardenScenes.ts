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
export const views = { meadow: '', alpine, lake, forest }
export const flowers = { cosmos, flax, chamomile, tulips, pink, hydrangea, none: '' }
export type GardenLayers = {
  sky: keyof typeof skies
  view: keyof typeof views
  left: keyof typeof flowers
  right: keyof typeof flowers
}
export type Scene = GardenLayers & { daily: boolean; speak: boolean }

export const gardens = {
  meadow: { sky: 'clear', view: 'meadow', left: 'cosmos', right: 'flax' },
  fresh: { sky: 'clouds', view: 'lake', left: 'chamomile', right: 'flax' },
  calm: { sky: 'cirrus', view: 'alpine', left: 'cosmos', right: 'hydrangea' },
  bright: { sky: 'clouds', view: 'forest', left: 'tulips', right: 'chamomile' },
  dreamy: { sky: 'stars', view: 'lake', left: 'pink', right: 'hydrangea' },
} as const satisfies Record<string, GardenLayers>

export function layerNames() {
  return {
    clear: t('晴空', 'Clear'), clouds: t('白云', 'Clouds'), cirrus: t('流云', 'Wisps'), stars: t('繁星', 'Stars'),
    meadow: t('草地', 'Meadow'), alpine: t('雪山', 'Snow'), lake: t('湖畔', 'Lake'), forest: t('松林', 'Pines'),
    cosmos: t('秋英', 'Cosmos'), flax: t('亚麻', 'Flax'), chamomile: t('雏菊', 'Daisy'), tulips: t('郁金香', 'Tulip'),
    pink: t('洋牡丹', 'Ranunculus'), hydrangea: t('绣球', 'Hydrangea'), none: t('无', 'None'),
  }
}

export function readScene(key: string): Scene {
  const initial: Scene = { ...gardens.calm, daily: false, speak: false }
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!value || !Object.hasOwn(skies, value.sky) || !Object.hasOwn(views, value.view) ||
      !Object.hasOwn(flowers, value.left) || !Object.hasOwn(flowers, value.right)) return initial
    return { sky: value.sky, view: value.view, left: value.left, right: value.right,
      daily: value.daily === true, speak: value.speak === true }
  } catch {
    return initial
  }
}

export function shuffleScene(seed = Math.random() * 0x100000000): GardenLayers {
  let state = seed >>> 0
  function pick<K extends string>(items: Record<K, string>, skip?: K) {
    const choices = (Object.keys(items) as K[]).filter(item => item !== skip)
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return choices[Math.floor(state / 0x100000000 * choices.length)]
  }
  const left = pick(flowers, 'none')
  return { sky: pick(skies), view: pick(views), left, right: pick(flowers, left) }
}
