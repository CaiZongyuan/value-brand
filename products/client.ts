import vivian from './vivian.json'

declare const __VB_PRODUCT__: { name: string; defaultServerUrl: string; icon: string }

export const clientProduct = typeof __VB_PRODUCT__ === 'undefined' ? vivian : __VB_PRODUCT__
