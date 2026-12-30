import star from './bonbon.webp'
import starLaugh from './bonbon-laugh.webp'
import dew from './dew.webp'
import dewLaugh from './dew-laugh.webp'
import iris from './iris.webp'
import irisLaugh from './iris-laugh.webp'
import coral from './coral.webp'
import coralLaugh from './coral-laugh.webp'

export const bonbon = {
  shape: 'flower', zh: '绒糖', en: 'Bonbon', action: 'laugh',
  light: '#ffbe88', dark: '#ffd1a0', image: star, laugh: starLaugh,
} as const

export const avatars = [
  bonbon,
  { shape: 'droplet', zh: '青露', en: 'Dew', action: 'wink', light: '#c4daa3', dark: '#cfe3b9', image: dew, laugh: dewLaugh },
  { shape: 'spark', zh: '星芋', en: 'Iris', action: 'hop', light: '#d5b5f2', dark: '#e6c9ff', image: iris, laugh: irisLaugh },
  { shape: 'octopus', zh: '桃泡', en: 'Coral', action: 'tilt', light: '#ff9b8c', dark: '#ffb8a8', image: coral, laugh: coralLaugh },
] as const

export type Avatar = (typeof avatars)[number]
export type Activity = 'idle' | 'listening' | 'thinking' | 'speaking' | 'working' | 'waiting' | 'error' | 'done'
