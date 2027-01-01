import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { resolveAndroidNdk } from './android-speech.mjs'

test('ANDROID_NDK takes precedence when explicitly set', () => {
  expect(resolveAndroidNdk({ ANDROID_NDK: '/custom/ndk', ANDROID_HOME: '/unused' })).toBe('/custom/ndk')
})

test('prefers the default NDK version when installed under ANDROID_HOME/ndk', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ndk-'))
  mkdirSync(join(dir.path, 'ndk/28.2.13676358'), { recursive: true })
  mkdirSync(join(dir.path, 'ndk/29.0.13113456'), { recursive: true })
  expect(resolveAndroidNdk({ ANDROID_HOME: dir.path })).toBe(join(dir.path, 'ndk/28.2.13676358'))
})

test('falls back to the highest numerically installed NDK version when default is absent', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ndk-'))
  mkdirSync(join(dir.path, 'ndk/9.0.0'), { recursive: true })
  mkdirSync(join(dir.path, 'ndk/27.1.12297006'), { recursive: true })
  mkdirSync(join(dir.path, 'ndk/29.0.13113456'), { recursive: true })
  mkdirSync(join(dir.path, 'ndk/.installer'), { recursive: true })
  expect(resolveAndroidNdk({ ANDROID_HOME: dir.path })).toBe(join(dir.path, 'ndk/29.0.13113456'))
})

test('throws a clear error when no NDK can be located', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'fioly-ndk-'))
  expect(() => resolveAndroidNdk({})).toThrow(/ANDROID_NDK|ANDROID_HOME/)
  expect(() => resolveAndroidNdk({ ANDROID_HOME: dir.path })).toThrow(/Android NDK not found/)
})
