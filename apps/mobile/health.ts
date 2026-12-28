import { Capacitor, registerPlugin } from '@capacitor/core'

export interface HealthSummary {
  steps?: number
  distanceMeters?: number
  sleepMinutes?: number
}

interface HealthPlugin {
  status(): Promise<{ available: boolean; granted: boolean }>
  requestAccess(): Promise<{ granted: boolean }>
  today(): Promise<HealthSummary>
}

const plugin = registerPlugin<HealthPlugin>('VivianHealth')
export const healthPlatform = Capacitor.getPlatform()

export async function healthStatus() {
  if (!['android', 'ios'].includes(healthPlatform) || !Capacitor.isPluginAvailable('VivianHealth')) {
    return { available: false, granted: false }
  }
  return plugin.status()
}

export const requestHealthAccess = () => plugin.requestAccess()
export const readHealthToday = () => plugin.today()
