import vivian from './vivian.json'

declare const __VB_PRODUCT__: {
  name: string
  wordmark?: string
  assistantName?: string
  defaultServerUrl: string
  icon: string
  iconSet?: string
}

export const clientProduct = typeof __VB_PRODUCT__ === 'undefined' ? { ...vivian, icon: vivian.webIcon } : __VB_PRODUCT__
export const brandName = clientProduct.wordmark ?? clientProduct.name
export const defaultAssistant = clientProduct.assistantName ?? clientProduct.name
