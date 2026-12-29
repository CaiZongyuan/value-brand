export const bonbon = {
  shape: 'flower', zh: '绒糖', en: 'Bonbon', action: 'laugh',
  light: '#ffbe88', dark: '#ffd1a0', eyes: '#4b291e',
} as const

export const avatars = [
  bonbon,
  { shape: 'pebble', zh: '栗子', en: 'Chestnut', action: 'wink', light: '#b95637', dark: '#ed9675' },
  { shape: 'cloud', zh: '云朵', en: 'Cloud', action: 'hop', light: '#38766e', dark: '#87c9b8' },
  { shape: 'ghost', zh: '小幽灵', en: 'Boo', action: 'tilt', light: '#74629b', dark: '#c4ace7' },
] as const

export type Avatar = (typeof avatars)[number]
export type Activity = 'idle' | 'listening' | 'thinking' | 'speaking' | 'working' | 'waiting' | 'error' | 'done'
