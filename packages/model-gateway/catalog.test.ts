import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { useLocalPi } from '../../apps/server/local-pi.ts'
import { loadCatalog, publicModel } from './catalog.ts'

it('imports just the active Pi provider and honors per-model APIs and unavailable thinking levels', () => {
  using directory = mkdtempDisposableSync(join(import.meta.dirname, '.pi-'))
  const write = (name: string, source: object) => writeFileSync(join(directory.path, name + '.json'), JSON.stringify(source))
  write('settings', { defaultProvider: 'local', defaultModel: 'second' })
  write('models', { providers: {
    ignored: { models: [{ id: 'other' }] },
    local: { api: 'openai-completions', baseUrl: 'https://example.test/v1', apiKey: 'LOCAL_TOKEN', models: [
      { id: 'first', name: 'First', reasoning: false, contextWindow: 16384, headers: { authorization: 'private-header' } },
      { id: 'second', api: 'openai-responses', reasoning: true, thinkingLevelMap: { off: null, medium: null }, maxTokens: 6000 },
      { id: 'third', api: 'anthropic-messages', baseUrl: 'https://other.test/v1' },
    ] },
  } })
  const env: NodeJS.ProcessEnv = { LOCAL_TOKEN: 'private-key' }
  useLocalPi(directory.path, env)
  const catalog = loadCatalog(env)
  expect(catalog.apiKey).toBe('private-key')
  expect(catalog.models[0]).toMatchObject({ id: 'second', levels: ['low', 'high'], maxTokens: 6000, api: 'openai-responses' })
  expect(catalog.models[1]).toMatchObject({ id: 'first', label: 'First', levels: ['off'], contextWindow: 16384 })
  expect(catalog.models[2].baseUrl).toBe('https://other.test')
  expect(catalog.models).toHaveLength(3)
  expect(env.MODEL_CATALOG).not.toContain('private')
  expect(JSON.stringify(catalog.models.map(publicModel))).not.toMatch(/https|private|apiKey|thinkingLevelMap/)
})

it('rejects ambiguous catalog entries and never imports direct credentials in gateway mode', () => {
  expect(() => loadCatalog({ MODEL_CATALOG: '[{"id":"x"},{"id":"x"}]' })).toThrow()
  expect(() => loadCatalog({ MODEL_GATEWAY: 'invalid', MODEL_ID: 'x' })).toThrow()
  const catalog = loadCatalog({ MODEL_GATEWAY: 'new-api', MODEL_API_KEY: 'private', MODEL_BASE_URL: 'https://private.test',
    MODEL_CATALOG: '[{"id":"x","levels":["off","medium"],"baseUrl":"https://private.test"}]' })
  expect(catalog.models[0].levels).toEqual(['off', 'medium'])
  expect(JSON.stringify(catalog)).not.toContain('private')
})

it('uses the stricter server and model Quota floors without projecting them as raw tokens', () => {
  const env = { MODEL_GATEWAY: 'new-api', NEW_API_MIN_QUOTA: '5',
    MODEL_CATALOG: JSON.stringify([{ id: 'base', minQuota: 2 }, { id: 'expensive', minQuota: 40 }]) }
  const { models } = loadCatalog(env)
  expect(models.map(item => item.minQuota)).toEqual([5, 40])
  expect(publicModel(models[1])).not.toHaveProperty('minQuota')
  for (const value of ['0', '-1', '0.5', 'not-a-number', '9007199254740992']) {
    expect(() => loadCatalog({ ...env, NEW_API_MIN_QUOTA: value })).toThrow()
  }
  expect(() => loadCatalog({ MODEL_GATEWAY: 'new-api', MODEL_ID: 'one,two' })).toThrow()
})
