import type { Plugin } from 'vite'

// Resolve the same WebP files the Web view uses, including Vite's content hashes.
const layers = {
  morning: 'morning', golden: 'golden', dusk: 'dusk', night: 'night', meadow: 'meadow',
  clouds: 'cumulus', cirrus: 'cirrus', alpine: 'snow-peak', lake: 'alpine-lake', forest: 'pine-forest',
  cosmos: 'cosmos', flax: 'flax', chamomile: 'daisy', tulips: 'tulip', pink: 'ranunculus', hydrangea: 'hydrangea',
  bonbon: 'bonbon', dew: 'dew', iris: 'iris', coral: 'coral',
  'bonbon-laugh': 'bonbon-laugh', 'dew-laugh': 'dew-laugh', 'iris-laugh': 'iris-laugh', 'coral-laugh': 'coral-laugh',
}

export function nativeGardenAssets(): Plugin {
  return {
    name: 'fioly-native-garden',
    apply: 'build',
    generateBundle(_, bundle) {
      const manifest: Record<string, string> = {}
      for (const [key, name] of Object.entries(layers)) {
        const file = Object.values(bundle).find(item => item.type === 'asset' && item.names.includes(name + '.webp'))
        if (!file) this.error('Missing native garden layer: ' + name)
        manifest[key] = file.fileName
      }
      this.emitFile({ type: 'asset', fileName: 'fioly-garden.json', source: JSON.stringify(manifest) })
    },
  }
}
