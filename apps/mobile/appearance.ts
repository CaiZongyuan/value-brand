import type { GardenLight } from '../../packages/contracts/native-chat'

export const appearanceAttributes = ['data-theme', 'data-light', 'data-scene']

export function mobileAppearance(garden: boolean, phase?: GardenLight): { light?: GardenLight; dark: boolean } {
  const { theme, scene, light } = document.documentElement.dataset
  const selected = phase ?? scene ?? light
  if (garden && (selected === 'morning' || selected === 'golden' || selected === 'dusk' || selected === 'night')) {
    return { light: selected, dark: selected === 'night' }
  }
  return { dark: theme === 'dark' }
}
