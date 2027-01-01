import { useMemo, useState } from 'react'
import { Button } from '@vb/ui/controls.tsx'
import { setLocale } from '@vb/ui/i18n.ts'
import { validateAppManifest } from '@vb/app-sdk/manifest.ts'

export interface D6SdkWhiteLabelIslandProps {
  locale: 'en' | 'zh-CN'
}

const BRAND_PRESETS = {
  fioly: {
    nameEn: 'Fioly Air (Default)',
    nameZh: 'Fioly Air（默认天蓝）',
    accent: '#2A5FC2',
    tint: '#E6F0FE',
    surface: '#FAFBFD',
    ctaBg: 'linear-gradient(180deg, #EAF2FF, #D9E7FD)',
    brandLabel: 'fioly',
    assistant: 'Fio',
  },
  atelier: {
    nameEn: 'Fioly Club · Warm Atelier',
    nameZh: 'Fioly Club · 暖光工作室',
    accent: '#8A5C0C',
    tint: '#F8EEE2',
    surface: '#FCFAF6',
    ctaBg: 'linear-gradient(180deg, #FDF4E4, #F6E2C0)',
    brandLabel: 'atelier club',
    assistant: 'Mira',
  },
  botanical: {
    nameEn: 'Botanical Wellness',
    nameZh: '植萃疗愈品牌',
    accent: '#2B7A58',
    tint: '#E4F5EC',
    surface: '#F7FBF9',
    ctaBg: 'linear-gradient(180deg, #E8F7EF, #D1EEDF)',
    brandLabel: 'verve studio',
    assistant: 'Sora',
  },
} as const

type PresetKey = keyof typeof BRAND_PRESETS

export function D6SdkWhiteLabelIsland({ locale }: D6SdkWhiteLabelIslandProps) {
  setLocale(locale, { persist: false })
  const zh = locale === 'zh-CN'
  const [presetKey, setPresetKey] = useState<PresetKey>('fioly')
  const [testUnsupportedSdk, setTestUnsupportedSdk] = useState(false)

  const preset = BRAND_PRESETS[presetKey]

  const sampleManifest = useMemo(
    () => ({
      appId: 'app_pilates_studio',
      releaseId: 'rel_2027_01_01',
      version: 1,
      sdkVersion: testUnsupportedSdk ? 9 : 1,
      contentDigest: 'a'.repeat(64),
      title: preset.brandLabel === 'fioly' ? 'Pilates & Client Schedule' : `${preset.brandLabel} Member App`,
      kind: 'react',
      entry: 'index.tsx',
      permissions: ['storage'],
      dataSchema: {
        plans: { fields: { subjectId: 'string', title: 'string', durationMin: 'number', status: 'string' } },
        bookings: { fields: { slotId: 'string', subjectId: 'string', status: 'string' } },
      },
    }),
    [preset.brandLabel, testUnsupportedSdk],
  )

  const validation = useMemo(() => validateAppManifest(sampleManifest), [sampleManifest])

  return (
    <div className="demo-shell" data-air="" data-demo-id="D6">
      <div className="demo-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span className="site-badge" data-status="simulated">
            {zh ? '白标 Token 与真实 AppManifest 校验器' : 'White-label tokens & live AppManifest validator'}
          </span>
          <span className="demo-disclosure">
            {zh ? '零任意访客代码执行 · 静态契约预览' : 'Zero untrusted code execution · Real contract validator'}
          </span>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {(Object.keys(BRAND_PRESETS) as PresetKey[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setPresetKey(key)}
              className="site-badge"
              data-status={presetKey === key ? 'simulated' : 'planned'}
              style={{ border: 0, cursor: 'pointer', padding: '6px 12px' }}
            >
              {zh ? BRAND_PRESETS[key].nameZh : BRAND_PRESETS[key].nameEn}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' }}>
        {/* Left: Scoped Brand Preview (never mutates :root) */}
        <div
          style={{
            padding: '24px',
            background: preset.surface,
            borderInlineEnd: '1px solid var(--air-hair)',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '20px', letterSpacing: '-0.04em', color: 'var(--air-ink)' }}>
              {preset.brandLabel}
            </strong>
            <span
              style={{
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 500,
                background: preset.tint,
                color: preset.accent,
              }}
            >
              {zh ? `助手：${preset.assistant}` : `Assistant: ${preset.assistant}`}
            </span>
          </div>

          <div
            style={{
              padding: '18px',
              borderRadius: '20px',
              background: '#FFFFFF',
              border: '1px solid var(--air-hair)',
              boxShadow: 'var(--air-e1)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--air-ink)' }}>
              {zh ? '一套 Value Brand 底座，替换少量 Token 即成自有品牌软件' : 'One Value Brand core — swap tokens & product config to ship your own brand app'}
            </div>
            <p style={{ margin: 0, fontSize: '13.5px', color: 'var(--air-ink-2)', lineHeight: 1.6 }}>
              {zh
                ? '客户端图标、字标、助手名称、色彩 Token 与业务模块均通过产品配置注入，无需维护第二套组件库。'
                : 'Icons, wordmark, assistant identity, semantic tokens, and business modules inject from product config — never maintaining a forked UI kit.'}
            </p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                style={{
                  minHeight: '40px',
                  padding: '0 16px',
                  borderRadius: '999px',
                  border: 0,
                  background: preset.ctaBg,
                  color: preset.accent,
                  fontWeight: 500,
                  fontSize: '13.5px',
                  cursor: 'pointer',
                }}
              >
                {zh ? `向 ${preset.assistant} 发起预约` : `Ask ${preset.assistant} to book`}
              </button>
            </div>
          </div>
        </div>

        {/* Right: Real validateAppManifest() Contract Inspector */}
        <div style={{ padding: '24px', background: '#FFFFFF', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '15px', fontWeight: 500 }}>
              packages/app-sdk/manifest.ts
            </strong>
            <Button variant="outline" onClick={() => setTestUnsupportedSdk((v) => !v)}>
              {testUnsupportedSdk
                ? zh ? '恢复合法 SDK 1.0.0' : 'Restore valid SDK 1.0.0'
                : zh ? '测试 SDK 版本不兼容拦截' : 'Test unsupported SDK version'}
            </Button>
          </div>

          <div
            role="status"
            style={{
              padding: '10px 14px',
              borderRadius: '14px',
              background: validation.ok ? 'rgba(79,174,134,0.12)' : '#FCE9EC',
              color: validation.ok ? 'var(--site-leaf-text)' : '#B93E4E',
              fontSize: '13px',
              fontWeight: 500,
            }}
          >
            {validation.ok
              ? zh
                ? 'validateAppManifest() 校验通过（合法声明与权限边界）'
                : 'validateAppManifest() passed — valid manifest & permission boundary'
              : zh
                ? `validateAppManifest() 拒绝加载：${validation.code} — ${validation.message}`
                : `validateAppManifest() blocked launch: ${validation.code} — ${validation.message}`}
          </div>

          <pre
            style={{
              margin: 0,
              padding: '14px',
              borderRadius: '14px',
              background: 'var(--air-cloud)',
              fontSize: '12px',
              lineHeight: 1.55,
              fontFamily: 'var(--site-mono)',
              overflowX: 'auto',
              color: 'var(--air-ink)',
            }}
          >
            {JSON.stringify(sampleManifest, null, 2)}
          </pre>
        </div>
      </div>
    </div>
  )
}
