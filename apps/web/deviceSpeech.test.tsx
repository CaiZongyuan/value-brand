// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createAgent } from '@ui-sdk/react/agent'
import { VoicePreferences, useVoicePreferences } from './VoiceSettings'
import { ReadAloud } from './ReadAloud'
import { SpeechService } from './localSpeech'

const plugin = vi.hoisted(() => ({
  list: vi.fn(async () => ({ voices: [] })),
  synthesize: vi.fn(async () => ({ wav: btoa('a'.repeat(100)) })),
  cancel: vi.fn(async () => {}),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'VivianSpeech' },
  registerPlugin: (name: string) => name === 'VivianSpeech' ? plugin : {},
}))

function Reply() {
  const settings = useVoicePreferences()
  const answer = document.createElement('div')
  answer.textContent = '今天见。'
  return <SpeechService value={settings?.service}>
    <ReadAloud answer={{ current: answer }} text={answer.textContent} seq={1} toast={vi.fn()} />
  </SpeechService>
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

test.each([false, true])('Android 有无实例合成能力都走本机，停止时取消合成 · %s', async enabled => {
  vi.stubGlobal('speechSynthesis', undefined)
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const request = vi.fn()
  render(<VoicePreferences storageKey="phone" service={enabled ? request : undefined}><Reply /></VoicePreferences>)
  const button = (name: string) => screen.getByRole('button', { name })
  const agent = createAgent({ allow: step => !step.confirm })
  expect((await agent.act({ steps: [{ ref: '朗读回复 · 1', action: 'press' }] })).ok).toBe(false)
  fireEvent.click(button('朗读回复 · 1'))
  await waitFor(() => expect(play).toHaveBeenCalledOnce())
  expect(plugin.synthesize).toHaveBeenCalledWith(expect.objectContaining({ scope: 'phone', speaker: 'katy', text: '今天见。' }))
  fireEvent.click(button('停止朗读 · 1'))
  plugin.synthesize.mockImplementationOnce(() => new Promise(() => {}))
  fireEvent.click(button('朗读回复 · 1'))
  fireEvent.click(button('停止朗读 · 1'))
  expect(plugin.cancel).toHaveBeenCalledOnce()
  expect(request).not.toHaveBeenCalled()
})
