// Explicit public brand allowlist for apps/site.
// NEVER import products/vivian.json, products/client.ts, or products/config.ts here
// because they include internal instance metadata (e.g. defaultServerUrl, desktopDataName).

export const PUBLIC_BRAND = {
  name: 'Fioly',
  wordmark: 'fioly',
  assistantName: 'Fio',
  platformName: 'Value Brand',
  repository: 'CaiZongyuan/value-brand',
  repositoryUrl: 'https://github.com/CaiZongyuan/value-brand',
  releasesUrl: 'https://github.com/CaiZongyuan/value-brand/releases',
  issuesUrl: 'https://github.com/CaiZongyuan/value-brand/issues',
  license: 'MIT',
} as const

export const SITE_SLOGAN = {
  en: {
    heroLine1: 'Bring agents into',
    heroEmphasis: 'your real business.',
    heroSubtitle:
      'Your personal AI, your clients and team, and the living apps your business runs on — unified in one brand you own.',
    metaTitle: 'Fioly — Bring agents into your real business',
    metaDescription:
      'Open-source local-first AI platform unifying personal assistant Fio, human-and-agent collaboration, living mini-apps, and white-label brand software powered by Value Brand.',
  },
  'zh-CN': {
    heroLine1: '让 Agent 真正',
    heroEmphasis: '介入你的生意。',
    heroSubtitle:
      '个人助手、客户与团队协作，以及随需生长的业务应用——收进一套真正属于你自己的品牌软件。',
    metaTitle: 'Fioly — 让 Agent 真正介入你的生意',
    metaDescription:
      '基于 Value Brand 开源平台的本地优先 AI 产品：把个人助手 Fio、真人与 Agent 协作、可创造小应用和白标品牌经营收进同一套轻量系统。',
  },
} as const
