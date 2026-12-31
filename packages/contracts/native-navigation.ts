import type { GardenLight, MobileTab, NativeChatFrame } from './native-chat.ts'

export type MobileNavigation = {
  pageId: string
  revision: number
  tabs: NonNullable<NativeChatFrame['tabs']>
  locale: 'zh-CN' | 'en'
  garden: boolean
  light?: GardenLight
  dark: boolean
}

export type SelectTab = Pick<MobileNavigation, 'pageId' | 'revision'> & { tab: MobileTab }

// height is in logical pixels, excluding the system bottom inset already handled by the Web view.
export interface NavigationPlugin {
  show(options: MobileNavigation): Promise<{ height: number }>
  dismiss(options: { pageId: string }): Promise<void>
  addListener(name: 'navigate', handle: (event: SelectTab) => void): Promise<{ remove(): Promise<void> }>
}
