import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { useLocalPi } from '../../apps/server/local-pi.ts'
import { loadCatalog, publicModel } from './catalog.ts'
import { discoverModels, gatewayCatalog } from './discovery.ts'
import { reasoningLevels } from '../contracts/agent.ts'

it('keeps every configured thinking effort and forwards extended levels without clamping', () => {
  const { models } = loadCatalog({ MODEL_CATALOG: JSON.stringify([
    { id: 'full', levels: reasoningLevels },
    { id: 'mapped', reasoning: true, thinkingLevelMap: { off: null, minimal: 'minimal', xhigh: 'extra', max: null } },
    { id: 'limited', levels: ['low', 'high'], thinkingLevelMap: { max: 'max', xhigh: 'xhigh' } },
  ]) })
  expect(models[0].levels).toEqual(reasoningLevels)
  expect(models[0].thinkingLevelMap).toMatchObject({ xhigh: 'xhigh', max: 'max' })
  expect(models[1].levels).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh'])
  expect(models[1].thinkingLevelMap?.xhigh).toBe('extra')
  expect(models[2].levels).toEqual(['low', 'high'])
})

it('uses the installed GLM catalog only for matching chat completions and respects explicit restrictions', () => {
  const id = 'zhipu/glm-5.3-flash'
  expect(loadCatalog({ MODEL_ID: id }).models[0].levels).toEqual(['off', 'low', 'high', 'max'])
  const { models } = loadCatalog({ MODEL_CATALOG: JSON.stringify([
    { id: 'other/GLM-5.4' }, { id: 'glm-5.3' }, { id, levels: ['off'] }, { id: 'glm-5.3-flash-preview' },
    { id: 'custom/glm-5.3-flash', reasoning: false }, { id: 'alt/glm-5.4', api: 'anthropic-messages' },
    { id: 'test/glm-5.3-flash', compat: { supportsReasoningEffort: false } }, { id: 'glm-4' },
  ]) })
  for (const model of models.slice(0, 2)) expect(model.levels).toEqual(['low', 'high', 'max'])
  for (const model of models.slice(2)) expect(model.levels).toEqual(['off'])
})

it('normalizes New API rates for the default group without publishing prices or inventing rates', () => {
  const base = { enable_groups: ['default'], supported_endpoint_types: ['openai'] }
  const pricing = { success: true, group_ratio: { default: 2 }, data: [
    { ...base, model_name: 'glm-5.3-flash', quota_type: 0, model_ratio: 0.5, completion_ratio: 4, cache_ratio: 0.5 },
    { ...base, model_name: 'fixed', quota_type: 1, model_price: 0.01 }, { ...base, model_name: 'unknown' },
  ] }
  const models = discoverModels(pricing, undefined, 500000)
  const { catalog } = gatewayCatalog(models, 'glm-5.3-flash', {})
  expect(catalog.models[0]).toMatchObject({ levels: ['off', 'low', 'high', 'max'], cost: { input: 2, output: 8, cacheRead: 1 } })
  expect(publicModel(catalog.models[0])).not.toHaveProperty('cost')
  expect(catalog.models[1].cost?.requestUsd).toBe(0.02)
  expect(catalog.models[2].cost).toBeUndefined()
  expect(discoverModels(pricing).every(model => !model.cost)).toBe(true)
})

it('imports GLM Flash’s native thinking switch independently of reasoning_effort', () => {
  using directory = mkdtempDisposableSync(join(import.meta.dirname, '.pi-'))
  const id = 'zhipu/glm-5.3-flash'
  writeFileSync(join(directory.path, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: id }))
  const thinkingLevelMap = { off: null, minimal: null, medium: null, high: 'high', low: 'low', xhigh: null, max: 'max' }
  writeFileSync(join(directory.path, 'models.json'), JSON.stringify({ providers: {
    local: { api: 'openai-completions', baseUrl: 'https://example.test/v1', apiKey: 'fixture',
      models: [{ id, reasoning: true, thinkingLevelMap }, { id: 'other', reasoning: true, thinkingLevelMap }] },
  } }))
  const env: NodeJS.ProcessEnv = {}
  useLocalPi(directory.path, env)
  const { models } = loadCatalog(env)
  expect(models[0].levels).toEqual(['off', 'low', 'high', 'max'])
  expect(models[1].levels).toEqual(['low', 'high', 'max'])
})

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
