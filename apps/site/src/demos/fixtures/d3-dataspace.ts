import type { SpaceItem } from '../../../../../packages/contracts/spaces.ts'

export interface D3PrivateNote {
  readonly labelEn: string
  readonly labelZh: string
  // Deliberate synthetic test credential string so real scanValueForSecrets() proves it blocks leaks.
  readonly syntheticSecretRecord: Record<string, string>
}

export const D3_INITIAL_ITEMS_EN: SpaceItem[] = [
  { id: 's1', text: 'Day 1 · Check in at Higashiyama Machiya', checked: true },
  { id: 's2', text: 'Day 2 · Morning photoshoot at Kiyomizu lane', checked: false },
  { id: 's3', text: 'Day 3 · Arashiyama Bamboo Grove visit', checked: false },
  { id: 's4', text: 'Day 4 · Tea farm tasting & partner invoice', checked: false },
]

export const D3_INITIAL_ITEMS_ZH: SpaceItem[] = [
  { id: 's1', text: '第 1 天 · 东山町屋民宿办理入住', checked: true },
  { id: 's2', text: '第 2 天 · 清晨清水寺街巷品牌采风', checked: false },
  { id: 's3', text: '第 3 天 · 岚山竹林与天龙寺参访', checked: false },
  { id: 's4', text: '第 4 天 · 宇治茶园品鉴与合作结算', checked: false },
]

export const D3_PRIVATE_NOTE: D3PrivateNote = {
  labelEn: 'Private expense credential note (stays on Alice’s device)',
  labelZh: '私人报销凭据备注（仅保留在 Alice 本机）',
  syntheticSecretRecord: {
    personalMemo: 'Private hotel confirmation & studio card note',
    demoBlockedToken: 'sk-proj-syntheticDemoBlocked0123456789abcdef',
  },
}

export const D3_CONFLICT_SCENARIO = {
  itemId: 's3',
  en: {
    base: 'Day 3 · Arashiyama Bamboo Grove visit',
    alice: 'Day 3 · Arashiyama Bamboo Grove (07:30 early light)',
    bob: 'Day 3 · Arashiyama Bamboo Grove (10:00 + Tenryu-ji lunch)',
    merged: 'Day 3 · Arashiyama Bamboo Grove (07:30 walk + 10:00 Tenryu-ji lunch)',
  },
  'zh-CN': {
    base: '第 3 天 · 岚山竹林与天龙寺参访',
    alice: '第 3 天 · 岚山竹林（07:30 晨光拍摄）',
    bob: '第 3 天 · 岚山竹林（10:00 + 天龙寺素斋午餐）',
    merged: '第 3 天 · 岚山竹林（07:30 晨光拍摄 + 10:00 天龙寺午餐）',
  },
} as const
