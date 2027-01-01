export type GardenLight = 'morning' | 'golden' | 'dusk' | 'night'

export interface GardenLightMeta {
  readonly id: GardenLight
  readonly labelEn: string
  readonly labelZh: string
  readonly a1: string
  readonly a2: string
  readonly a3: string
  readonly paperTint: string
}

export const GARDEN_LIGHTS: readonly GardenLightMeta[] = [
  {
    id: 'morning',
    labelEn: 'Morning',
    labelZh: '清晨',
    a1: '#A7C8EE',
    a2: '#CADFF3',
    a3: '#E9F0F5',
    paperTint: '#F9FBFD',
  },
  {
    id: 'golden',
    labelEn: 'Golden hour',
    labelZh: '金色时刻',
    a1: '#EDC38F',
    a2: '#F6DBB7',
    a3: '#F8EEE2',
    paperTint: '#FCFAF6',
  },
  {
    id: 'dusk',
    labelEn: 'Dusk',
    labelZh: '暮色',
    a1: '#D2A4C0',
    a2: '#E6C8DA',
    a3: '#F0E6F0',
    paperTint: '#FBF9FC',
  },
  {
    id: 'night',
    labelEn: 'Night',
    labelZh: '夜晚',
    a1: '#121834',
    a2: '#1D2550',
    a3: '#2C3464',
    paperTint: '#242A4B',
  },
] as const

export function isGardenLight(value: string | null | undefined): value is GardenLight {
  return value === 'morning' || value === 'golden' || value === 'dusk' || value === 'night'
}

// Mirrors apps/web/Garden.tsx daylight(hour, dark) so site and product stay 1:1.
export function daylightForHour(hour: number, preferDark = false): GardenLight {
  if (preferDark) return 'night'
  if (hour >= 6 && hour < 15) return 'morning'
  if (hour >= 15 && hour < 18) return 'golden'
  if (hour >= 18 && hour < 20) return 'dusk'
  return 'night'
}
