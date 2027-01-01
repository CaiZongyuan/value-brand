#!/usr/bin/env node
// Pure Node 24 HTTP JSONL contract test runner (zero Hono dependency).
// Usable as a CLI (`node scripts/run-jsonl.mjs <file> --base-url <url>`)
// and as an ES module (`import { runJsonlSuite } from './run-jsonl.mjs'`).

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const EXPECT_KEYS = new Set(['status', 'headers', 'body', 'json', 'contains', 'notContains'])
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_READY_TIMEOUT_MS = 60_000

export class BatchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BatchError'
    this.code = code
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringRecord(value) {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string')
}

function isNullableStringRecord(value) {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string' || v === null)
}

function isStringOrStringArray(value) {
  return typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))
}

function isValidExpect(value) {
  if (!isPlainObject(value)) return false
  for (const key of Object.keys(value)) {
    if (!EXPECT_KEYS.has(key)) return false
  }
  if (
    value.status !== undefined &&
    typeof value.status !== 'number' &&
    !(Array.isArray(value.status) && value.status.length > 0 && value.status.every((s) => typeof s === 'number'))
  ) {
    return false
  }
  if (value.headers !== undefined && !isNullableStringRecord(value.headers)) return false
  if (value.contains !== undefined && !isStringOrStringArray(value.contains)) return false
  if (value.notContains !== undefined && !isStringOrStringArray(value.notContains)) return false
  return true
}

/**
 * Parse a JSONL string into validated request steps.
 * Strips optional UTF-8 BOM, skips blank lines, supports CRLF and LF.
 */
export function parseJsonl(input) {
  if (typeof input !== 'string') {
    throw new BatchError('BATCH_INVALID', 'Batch input must be a string')
  }
  const normalized = input.replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)
  const steps = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line === '') continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new BatchError(
        'BATCH_INVALID',
        `Line ${i + 1} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!isPlainObject(parsed)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1} is not a JSON object`)
    }
    if (typeof parsed.path !== 'string' || !/^(\/|\{\{|https?:\/\/)/.test(parsed.path)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1} needs a "path" starting with /, http(s)://, or {{name}}`)
    }
    if (parsed.method !== undefined && typeof parsed.method !== 'string') {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "method" must be a string`)
    }
    if (parsed.headers !== undefined && !isStringRecord(parsed.headers)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "headers" must be an object of strings`)
    }
    if (parsed.save !== undefined && !isStringRecord(parsed.save)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "save" must be an object of strings`)
    }
    if (parsed.extract !== undefined && !isStringRecord(parsed.extract)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "extract" must be an object of strings`)
    }
    if (parsed.expect !== undefined && !isValidExpect(parsed.expect)) {
      throw new BatchError(
        'BATCH_INVALID',
        `Line ${i + 1}: "expect" must be an object with status/headers/body/json/contains/notContains`,
      )
    }
    if (parsed.form !== undefined && typeof parsed.form !== 'string' && !isPlainObject(parsed.form)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "form" must be a string or an object`)
    }
    if (parsed.multipart !== undefined && !isPlainObject(parsed.multipart)) {
      throw new BatchError('BATCH_INVALID', `Line ${i + 1}: "multipart" must be an object`)
    }
    steps.push({
      line: i + 1,
      method: (parsed.method ?? 'GET').toUpperCase(),
      path: parsed.path,
      headers: parsed.headers,
      body: parsed.body,
      json: parsed.json,
      form: parsed.form,
      multipart: parsed.multipart,
      expect: parsed.expect,
      save: parsed.save,
      extract: parsed.extract,
    })
  }
  if (steps.length === 0) {
    throw new BatchError('BATCH_INVALID', 'The batch input is empty')
  }
  return steps
}

/**
 * Substitute `{{var}}` placeholders recursively.
 * A whole-variable string (`"{{id}}"`) preserves the saved value's original type.
 */
export function interpolate(value, vars) {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{(\w+)\}\}$/)
    if (whole) {
      const name = whole[1]
      if (!Object.hasOwn(vars, name)) {
        throw new BatchError('UNKNOWN_VARIABLE', `Unknown variable {{${name}}}. Save it in an earlier step`)
      }
      return vars[name]
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(vars, name)) {
        throw new BatchError('UNKNOWN_VARIABLE', `Unknown variable {{${name}}}. Save it in an earlier step`)
      }
      return String(vars[name])
    })
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, vars))
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      out[key] = interpolate(val, vars)
    }
    return out
  }
  return value
}

/**
 * Read a value from a parsed JSON body using a dot path such as `.user.id`,
 * `.items.0.id`, `$.user.id`, or `.`.
 */
export function getByPath(body, path) {
  if (path === '' || path === '.' || path === '$') return body
  const cleaned = path.replace(/^\$\.?/, '').replace(/^\./, '')
  if (cleaned === '') return body
  let current = body
  for (const segment of cleaned.split('.')) {
    if (segment === '') continue
    if (typeof current !== 'object' || current === null) return undefined
    current = current[segment]
  }
  return current
}

function shortValue(value) {
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

/**
 * Deep partial match identical to `@hono/cli` `subsetDiff`:
 * - Declared object keys must exist and match recursively; extra keys are ignored.
 * - Arrays must have identical length and match element by element.
 * - Primitives use strict equality (`===`).
 */
export function subsetDiff(actual, expected, path = 'body') {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected an array, got ${shortValue(actual)}`]
    if (actual.length !== expected.length) {
      return [`${path}: expected length ${expected.length}, got ${actual.length}`]
    }
    return expected.flatMap((item, index) => subsetDiff(actual[index], item, `${path}.${index}`))
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
      return [`${path}: expected an object, got ${shortValue(actual)}`]
    }
    return Object.entries(expected).flatMap(([key, val]) =>
      key in actual ? subsetDiff(actual[key], val, `${path}.${key}`) : [`${path}.${key}: missing`],
    )
  }
  return actual === expected ? [] : [`${path}: expected ${shortValue(expected)}, got ${shortValue(actual)}`]
}

/**
 * Update a cookie jar (`Map<string, string>`) from `Set-Cookie` header values.
 * Removes cookies with `Max-Age <= 0` or an `Expires` timestamp in the past.
 */
export function updateCookies(jar, setCookies) {
  for (const setCookie of setCookies ?? []) {
    const [pair, ...attributes] = setCookie.split(';')
    const eq = pair.indexOf('=')
    if (eq < 1) continue
    const name = pair.slice(0, eq).trim()
    const expired = attributes.some((attribute) => {
      const idx = attribute.indexOf('=')
      const key = (idx >= 0 ? attribute.slice(0, idx) : attribute).trim().toLowerCase()
      const value = idx >= 0 ? attribute.slice(idx + 1).trim() : ''
      if (key === 'max-age') {
        const seconds = Number(value)
        return Number.isFinite(seconds) && seconds <= 0
      }
      if (key === 'expires') {
        const ts = Date.parse(value)
        return Number.isFinite(ts) && ts <= Date.now()
      }
      return false
    })
    if (expired) jar.delete(name)
    else jar.set(name, pair.slice(eq + 1).trim())
  }
}

function hasHeader(headers, targetLower) {
  return Object.keys(headers).some((key) => key.toLowerCase() === targetLower)
}

function mergeHeaders(sharedHeaders, stepHeaders) {
  const result = {}
  const indexByLower = new Map()
  for (const source of [sharedHeaders, stepHeaders]) {
    if (!source) continue
    for (const [key, value] of Object.entries(source)) {
      const lower = key.toLowerCase()
      const existing = indexByLower.get(lower)
      if (existing !== undefined && existing !== key) delete result[existing]
      indexByLower.set(lower, key)
      result[key] = value
    }
  }
  return result
}

function inferStringBodyContentType(body) {
  try {
    const parsed = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null) return 'application/json'
  } catch {}
  return 'application/x-www-form-urlencoded'
}

function buildMultipartFormData(spec, baseDir) {
  const form = new FormData()
  const appendValue = (field, value) => {
    if (value === undefined || value === null) return
    if (Array.isArray(value)) {
      for (const item of value) appendValue(field, item)
      return
    }
    if (isPlainObject(value)) {
      let bytes
      let filename = value.filename
      if (typeof value.file === 'string') {
        const filePath = isAbsolute(value.file) ? value.file : resolve(baseDir, value.file)
        bytes = readFileSync(filePath)
        filename ??= basename(filePath)
      } else if (typeof value.base64 === 'string') {
        bytes = Buffer.from(value.base64, 'base64')
      } else if (typeof value.content === 'string') {
        bytes = Buffer.from(value.content, 'utf8')
      } else {
        throw new BatchError(
          'BATCH_INVALID',
          `multipart field "${field}" object must provide "content", "base64", or "file"`,
        )
      }
      const blob = new Blob([bytes], { type: value.contentType ?? 'application/octet-stream' })
      if (filename !== undefined) form.append(field, blob, String(filename))
      else form.append(field, blob)
      return
    }
    form.append(field, String(value))
  }
  for (const [field, value] of Object.entries(spec)) {
    appendValue(field, value)
  }
  return form
}

function buildRequestInit(step, vars, cookies, sharedHeaders, baseDir) {
  const headers = mergeHeaders(sharedHeaders, interpolate(step.headers ?? {}, vars))
  if (cookies.size > 0 && !hasHeader(headers, 'cookie')) {
    headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }
  const init = {
    method: step.method,
    headers,
    redirect: 'manual',
  }
  if (step.multipart !== undefined) {
    const spec = interpolate(step.multipart, vars)
    init.body = buildMultipartFormData(spec, baseDir)
  } else if (step.form !== undefined) {
    const value = interpolate(step.form, vars)
    if (typeof value === 'string') {
      init.body = value
    } else {
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(value)) {
        if (Array.isArray(v)) {
          for (const item of v) params.append(k, String(item))
        } else if (v !== undefined && v !== null) {
          params.append(k, String(v))
        }
      }
      init.body = params.toString()
    }
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded'
  } else if (step.json !== undefined) {
    init.body = JSON.stringify(interpolate(step.json, vars))
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/json'
  } else if (step.body !== undefined) {
    const value = interpolate(step.body, vars)
    if (typeof value === 'string') {
      init.body = value
      if (!hasHeader(headers, 'content-type')) headers['content-type'] = inferStringBodyContentType(value)
    } else {
      init.body = JSON.stringify(value)
      if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/json'
    }
  }
  return init
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie()
  const single = headers.get('set-cookie')
  return single ? [single] : []
}

function resolveRequestUrl(baseUrl, path) {
  const normalizedBase = baseUrl.replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${normalizedBase}${normalizedPath}`
}

function checkExpectations(expected, status, headers, text, body) {
  if (expected === undefined) {
    return status >= 400
      ? [`status: expected 2xx or 3xx, got ${status} (set expect.status to accept it)`]
      : []
  }
  const diff = []
  if (expected.status !== undefined) {
    if (Array.isArray(expected.status)) {
      if (!expected.status.includes(status)) {
        diff.push(`status: expected one of ${JSON.stringify(expected.status)}, got ${status}`)
      }
    } else if (status !== expected.status) {
      diff.push(`status: expected ${expected.status}, got ${status}`)
    }
  }
  if (expected.headers !== undefined) {
    for (const [name, expectedValue] of Object.entries(expected.headers)) {
      const actualValue = headers.get(name)
      if (expectedValue === null) {
        if (actualValue !== null) {
          diff.push(`headers.${name}: expected absent, got ${shortValue(actualValue)}`)
        }
      } else if (actualValue !== expectedValue) {
        diff.push(`headers.${name}: expected ${shortValue(expectedValue)}, got ${shortValue(actualValue)}`)
      }
    }
  }
  if (expected.body !== undefined) {
    diff.push(...subsetDiff(body, expected.body, 'body'))
  }
  if (expected.json !== undefined) {
    diff.push(...subsetDiff(body, expected.json, 'body'))
  }
  if (expected.contains !== undefined) {
    const needles = Array.isArray(expected.contains) ? expected.contains : [expected.contains]
    for (const needle of needles) {
      if (!text.includes(needle)) {
        diff.push(`body: expected to contain ${shortValue(needle)}`)
      }
    }
  }
  if (expected.notContains !== undefined) {
    const needles = Array.isArray(expected.notContains) ? expected.notContains : [expected.notContains]
    for (const needle of needles) {
      if (text.includes(needle)) {
        diff.push(`body: expected not to contain ${shortValue(needle)}`)
      }
    }
  }
  return diff
}

/**
 * Execute parsed JSONL steps sequentially against an HTTP base URL, custom fetch, or in-process app.
 */
export async function runJsonlSteps(steps, options = {}) {
  const {
    baseUrl,
    fetch: customFetch,
    app,
    headers: sharedHeaders = {},
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    baseDir = process.cwd(),
    initialVars = {},
  } = options

  if (!baseUrl && !customFetch && !app) {
    throw new BatchError('MISSING_TARGET', 'Provide baseUrl, spawn, fetch, or app to run JSONL steps')
  }

  const vars = { ...initialVars }
  const declaredVars = new Set(Object.keys(initialVars))
  const cookies = new Map()
  const results = []
  const effectiveBase = baseUrl ?? 'http://localhost'

  for (const step of steps) {
    const extractors =
      step.save || step.extract ? { ...(step.extract ?? {}), ...(step.save ?? {}) } : undefined

    let rawPath
    let path
    let init
    try {
      rawPath = String(interpolate(step.path, vars))
      path = rawPath.replace(/^https?:\/\/[^/]+/, '') || '/'
      init = buildRequestInit(step, vars, cookies, sharedHeaders, baseDir)
    } catch (error) {
      if (error instanceof BatchError && error.code === 'UNKNOWN_VARIABLE') {
        const missingName = error.message.match(/\{\{(\w+)\}\}/)?.[1]
        if (missingName && declaredVars.has(missingName)) {
          results.push({
            method: step.method,
            path: step.path,
            status: 0,
            body: null,
            pass: false,
            error: error.message,
            diff: [error.message],
          })
          if (extractors) {
            for (const name of Object.keys(extractors)) declaredVars.add(name)
          }
          continue
        }
      }
      throw error
    }
    const targetUrl = resolveRequestUrl(effectiveBase, path)

    let response
    if (app && typeof app.request === 'function') {
      response = await app.request(new Request(targetUrl, init))
    } else {
      const fetchFn = customFetch ?? globalThis.fetch
      const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
      response = await fetchFn(targetUrl, signal ? { ...init, signal } : init)
    }

    updateCookies(cookies, getSetCookies(response.headers))

    const text = await response.text()
    const contentType = response.headers.get('content-type') ?? ''
    const isJson = contentType.toLowerCase().includes('json')
    let body = text
    if (isJson && text !== '') {
      try {
        body = JSON.parse(text)
      } catch {}
    }

    const location = response.headers.get('location')
    let expected
    try {
      expected = step.expect === undefined ? undefined : interpolate(step.expect, vars)
    } catch (error) {
      if (error instanceof BatchError && error.code === 'UNKNOWN_VARIABLE') {
        const missingName = error.message.match(/\{\{(\w+)\}\}/)?.[1]
        if (missingName && declaredVars.has(missingName)) {
          results.push({
            method: step.method,
            path,
            status: response.status,
            ...(location === null ? {} : { location }),
            body,
            pass: false,
            error: error.message,
            diff: [error.message],
          })
          if (extractors) {
            for (const name of Object.keys(extractors)) declaredVars.add(name)
          }
          continue
        }
      }
      throw error
    }

    const result = {
      method: step.method,
      path,
      status: response.status,
      ...(location === null ? {} : { location }),
      body,
      pass: true,
      ...(expected === undefined ? {} : { expect: expected }),
    }

    const diff = checkExpectations(expected, response.status, response.headers, text, body)
    if (diff.length > 0) {
      result.pass = false
      result.diff = diff
    }

    if (extractors) {
      const saved = {}
      for (const [name, selector] of Object.entries(extractors)) {
        declaredVars.add(name)
        const headerName = selector.startsWith('header:') ? selector.slice(7) : undefined
        const value =
          headerName === undefined
            ? getByPath(body, selector)
            : (response.headers.get(headerName) ?? undefined)
        if (value === undefined) {
          result.pass = false
          const msg = `save: ${headerName ?? selector} not found in the ${headerName ? 'headers' : 'body'}`
          result.error = result.error ? `${result.error}; ${msg}` : msg
          result.diff = [...(result.diff ?? []), msg]
        } else {
          vars[name] = value
          saved[name] = value
        }
      }
      if (Object.keys(saved).length > 0) result.saved = saved
    }

    results.push(result)
  }

  const passed = results.filter((step) => step.pass).length
  const failed = results.length - passed
  return {
    ok: true,
    passed: failed === 0 && results.length > 0,
    data: {
      steps: results,
      summary: {
        total: results.length,
        passed,
        failed,
      },
    },
  }
}

/**
 * Split a command string into `[command, ...args]` respecting single and double quotes.
 */
export function splitCommand(commandLine) {
  const parts = []
  let current = ''
  let quote = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < commandLine.length && (commandLine[i + 1] === '"' || commandLine[i + 1] === '\\')) {
        current += commandLine[++i]
      } else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current !== '') {
        parts.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (quote) throw new BatchError('INVALID_OPTION', `Unterminated quote in --spawn command: ${commandLine}`)
  if (current !== '') parts.push(current)
  if (parts.length === 0) throw new BatchError('INVALID_OPTION', 'Empty --spawn command')
  return parts
}

function detectBaseUrlFromLine(line, readyPattern) {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  if (readyPattern) {
    const match = trimmed.match(readyPattern)
    if (match) {
      const captured = match[1] ?? match[0]
      if (/^https?:\/\//.test(captured)) return captured.replace(/\/+$/, '')
      if (/^\d+$/.test(captured)) return `http://127.0.0.1:${captured}`
      if (/^[\w.:\[\]-]+:\d+$/.test(captured)) return `http://${captured}`
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed.address === 'string' && parsed.address) {
        return /^https?:\/\//.test(parsed.address)
          ? parsed.address.replace(/\/+$/, '')
          : `http://${parsed.address}`
      }
    } catch {}
  }
  const workerPort = trimmed.match(/^FIOLY_WORKER_PORT=(\d+)$/)
  if (workerPort) return `http://127.0.0.1:${workerPort[1]}`
  const httpUrl = trimmed.match(/\b(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)\b/)
  if (httpUrl) return httpUrl[1].replace(/\/+$/, '')
  return undefined
}

async function waitForHttpReady(baseUrl, readyPath, deadline, exitPromise) {
  const url = resolveRequestUrl(baseUrl, readyPath)
  let exited = false
  exitPromise.then(() => {
    exited = true
  })
  while (Date.now() < deadline) {
    if (exited) throw new BatchError('SPAWN_EXITED', 'Spawned server exited before becoming ready')
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) })
      await res.arrayBuffer()
      if (res.status < 500) return
    } catch {}
    await delay(100)
  }
  throw new BatchError('SPAWN_TIMEOUT', `Timed out waiting for spawned server at ${url}`)
}

/**
 * Spawn a target HTTP server, wait for it to become ready, and return `{ baseUrl, child, close }`.
 */
export async function spawnServer(spec, options = {}) {
  const config = typeof spec === 'string'
    ? (() => {
        const [command, ...args] = splitCommand(spec)
        return { command, args }
      })()
    : spec

  const {
    command,
    args = [],
    cwd = options.cwd ?? process.cwd(),
    env = options.env,
    baseUrl: explicitBaseUrl = options.baseUrl,
    readyPath = options.readyPath,
    readyPattern = options.readyPattern,
    timeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
  } = config

  let childEnv = process.env
  if (env) {
    childEnv = { ...process.env }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete childEnv[key]
      else childEnv[key] = value
    }
  }

  const child = spawn(command, args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const stderrLines = []
  const stdoutLines = []
  const outRl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity })
  errRl.on('line', (line) => {
    stderrLines.push(line)
    if (stderrLines.length > 40) stderrLines.shift()
  })

  let spawnError = false
  let resolveClosed
  const closed = new Promise((r) => {
    resolveClosed = r
  })
  child.once('close', (code, signal) => resolveClosed({ code, signal }))
  const errored = new Promise((_, reject) => {
    child.once('error', (error) => {
      spawnError = true
      resolveClosed({ code: null, signal: null })
      reject(new BatchError('SPAWN_FAILED', `Failed to spawn ${command}: ${error.message}`))
    })
  })
  errored.catch(() => {})

  async function waitClosed(ms) {
    let timer
    try {
      return await Promise.race([
        closed.then(() => true),
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), ms)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async function close() {
    outRl.close()
    errRl.close()
    child.stdout?.destroy()
    child.stderr?.destroy()
    if (spawnError || child.pid === undefined) return
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      const settled = await waitClosed(5_000)
      if (!settled && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {}
        await waitClosed(2_000)
      }
    } else {
      await closed
    }
  }

  const deadline = Date.now() + timeoutMs
  try {
    let discoveredUrl = explicitBaseUrl
    if (!discoveredUrl) {
      discoveredUrl = await new Promise((resolveUrl, rejectUrl) => {
        const timer = setTimeout(() => {
          rejectUrl(
            new BatchError(
              'SPAWN_TIMEOUT',
              `Timed out waiting for server URL on stdout from "${command} ${args.join(' ')}"\n` +
                `stdout: ${stdoutLines.slice(-10).join('\n')}\nstderr: ${stderrLines.slice(-10).join('\n')}`,
            ),
          )
        }, timeoutMs)

        const onLine = (line) => {
          stdoutLines.push(line)
          if (stdoutLines.length > 40) stdoutLines.shift()
          const found = detectBaseUrlFromLine(line, readyPattern)
          if (found) {
            clearTimeout(timer)
            outRl.off('line', onLine)
            resolveUrl(found)
          }
        }
        outRl.on('line', onLine)
        // Keep draining stdout after readiness so the child never stalls on a full pipe.
        outRl.on('line', () => {})

        closed.then(({ code, signal }) => {
          if (spawnError) return
          clearTimeout(timer)
          outRl.off('line', onLine)
          rejectUrl(
            new BatchError(
              'SPAWN_EXITED',
              `Server exited before reporting listen address (code=${code}, signal=${signal})\n` +
                `stdout: ${stdoutLines.slice(-10).join('\n')}\nstderr: ${stderrLines.slice(-10).join('\n')}`,
            ),
          )
        })
        errored.catch((error) => {
          clearTimeout(timer)
          outRl.off('line', onLine)
          rejectUrl(error)
        })
      })
    } else {
      outRl.on('line', () => {})
      await waitForHttpReady(discoveredUrl, readyPath ?? '/api/health', deadline, closed)
    }

    if (readyPath && !explicitBaseUrl) {
      await waitForHttpReady(discoveredUrl, readyPath, deadline, closed)
    }

    return { baseUrl: discoveredUrl, child, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

function runViaHonoCli(file, options = {}) {
  let cliPath
  try {
    cliPath = fileURLToPath(import.meta.resolve('@hono/cli/dist/cli.js'))
  } catch {
    throw new BatchError('HONO_UNAVAILABLE', '--mode hono requires @hono/cli to be installed')
  }
  const appPath = options.appPath ?? 'apps/server/index.ts'
  const args = [cliPath, 'batch', file, appPath]
  if (options.compact) args.push('--compact')
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    args.push('-H', `${key}: ${value}`)
  }
  const output = execFileSync(process.execPath, args, {
    encoding: 'utf8',
    windowsHide: true,
    cwd: options.cwd ?? process.cwd(),
    env: options.env ? { ...process.env, ...options.env } : process.env,
  })
  const parsed = JSON.parse(output)
  const summary = parsed?.data?.summary
  return {
    ok: Boolean(parsed?.ok),
    passed: Boolean(parsed?.ok && summary?.total > 0 && summary?.failed === 0 && summary?.passed === summary?.total),
    data: parsed?.data,
    ...(parsed?.error ? { error: parsed.error } : {}),
  }
}

async function readStdin() {
  if (process.stdin.isTTY) {
    throw new BatchError('MISSING_STDIN', 'No input on stdin')
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Run a `.jsonl` suite file (or `'-'` for stdin) against:
 * - `{ baseUrl }`: live HTTP target using pure Node 24 `fetch`
 * - `{ spawn }`: spawns target server, runs via `fetch`, tears server down
 * - `{ app }`: in-process app implementing `app.request(Request)`
 * - `{ mode: 'hono', appPath? }`: transition fallback invoking `@hono/cli` lazily
 */
export async function runJsonlSuite(file, options = {}) {
  const mode = options.mode ?? 'http'
  if (mode === 'hono' && !options.app) {
    if (file === '-') {
      throw new BatchError('INVALID_OPTION', 'Passing stdin "-" with --mode hono requires an in-process app')
    }
    return runViaHonoCli(file, options)
  }

  let raw
  let baseDir = options.baseDir ?? process.cwd()
  if (file === '-') {
    raw = await readStdin()
  } else {
    const resolved = resolve(options.cwd ?? process.cwd(), file)
    if (!existsSync(resolved)) {
      throw new BatchError('BATCH_NOT_FOUND', `Batch file ${file} does not exist`)
    }
    raw = readFileSync(resolved, 'utf8')
    baseDir = options.baseDir ?? dirname(resolved)
  }

  const steps = parseJsonl(raw)

  if (options.spawn) {
    const server = await spawnServer(options.spawn, {
      cwd: options.cwd,
      env: options.env,
      baseUrl: options.baseUrl,
      readyPath: options.readyPath,
      readyPattern: options.readyPattern,
      readyTimeoutMs: options.readyTimeoutMs,
    })
    try {
      return await runJsonlSteps(steps, {
        ...options,
        baseUrl: server.baseUrl,
        baseDir,
      })
    } finally {
      await server.close()
    }
  }

  return runJsonlSteps(steps, {
    ...options,
    baseDir,
  })
}

function parseHeaderFlag(entries) {
  const headers = {}
  for (const entry of entries) {
    const idx = entry.indexOf(':')
    if (idx <= 0) {
      throw new BatchError('INVALID_OPTION', `Invalid header "${entry}". Expected "Key: value"`)
    }
    const key = entry.slice(0, idx).trim()
    const value = entry.slice(idx + 1).trim()
    if (!key) throw new BatchError('INVALID_OPTION', `Invalid header "${entry}". Header name is empty`)
    headers[key] = value
  }
  return headers
}

function parseCliArgs(argv) {
  const opts = {
    file: undefined,
    baseUrl: undefined,
    spawn: undefined,
    mode: 'http',
    appPath: undefined,
    compact: false,
    headers: [],
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    readyPath: undefined,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--compact') {
      opts.compact = true
    } else if (arg === '--base-url') {
      opts.baseUrl = argv[++i]
    } else if (arg.startsWith('--base-url=')) {
      opts.baseUrl = arg.slice('--base-url='.length)
    } else if (arg === '--spawn') {
      opts.spawn = argv[++i]
    } else if (arg.startsWith('--spawn=')) {
      opts.spawn = arg.slice('--spawn='.length)
    } else if (arg === '--mode') {
      opts.mode = argv[++i]
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length)
    } else if (arg === '--app') {
      opts.appPath = argv[++i]
    } else if (arg.startsWith('--app=')) {
      opts.appPath = arg.slice('--app='.length)
    } else if (arg === '-H' || arg === '--header') {
      opts.headers.push(argv[++i])
    } else if (arg.startsWith('--header=')) {
      opts.headers.push(arg.slice('--header='.length))
    } else if (arg === '--timeout') {
      opts.timeoutMs = Number(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      opts.timeoutMs = Number(arg.slice('--timeout='.length))
    } else if (arg === '--ready-path') {
      opts.readyPath = argv[++i]
    } else if (arg.startsWith('--ready-path=')) {
      opts.readyPath = arg.slice('--ready-path='.length)
    } else if (arg === '--ready-timeout') {
      opts.readyTimeoutMs = Number(argv[++i])
    } else if (arg.startsWith('--ready-timeout=')) {
      opts.readyTimeoutMs = Number(arg.slice('--ready-timeout='.length))
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new BatchError('INVALID_OPTION', `Unknown option: ${arg}`)
    } else if (opts.file === undefined) {
      opts.file = arg
    } else {
      throw new BatchError('INVALID_ARGUMENTS', `Unexpected argument: ${arg}`)
    }
  }
  return opts
}

const USAGE = `Usage: node scripts/run-jsonl.mjs <file|-> [options]

Options:
  --base-url <url>        Live HTTP server base URL (or API_BASE_URL env)
  --spawn <command>       Spawn a server command, wait for readiness, run suite, then stop it
  --ready-path <path>     Readiness probe path when using --spawn (e.g. /api/health)
  --ready-timeout <ms>    Max milliseconds to wait for spawned server (default 60000)
  --timeout <ms>          Per-request timeout in milliseconds (default 30000)
  --mode <http|hono>      Execution mode: pure fetch http (default) or hono transition fallback
  --app <file>            Hono app entry file when --mode hono (default apps/server/index.ts)
  -H, --header <K: V>     Shared header sent with every step (repeatable)
  --compact               Output single-line JSON with only failed steps and summary
  -h, --help              Show this help message`

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(USAGE)
      return
    }
    if (!opts.file) {
      throw new BatchError('INVALID_ARGUMENTS', 'Missing JSONL suite path (or "-" for stdin)')
    }
    if (opts.mode !== 'http' && opts.mode !== 'hono') {
      throw new BatchError('INVALID_OPTION', `Unknown --mode "${opts.mode}". Expected "http" or "hono"`)
    }
    const baseUrl = opts.baseUrl ?? (opts.mode === 'http' && !opts.spawn ? process.env.API_BASE_URL : undefined)
    if (opts.mode === 'http' && !baseUrl && !opts.spawn) {
      throw new BatchError('MISSING_TARGET', 'Pass --base-url <url>, --spawn <cmd>, or set API_BASE_URL')
    }

    const result = await runJsonlSuite(opts.file, {
      mode: opts.mode,
      baseUrl,
      spawn: opts.spawn,
      appPath: opts.appPath,
      compact: opts.compact,
      headers: parseHeaderFlag(opts.headers),
      timeoutMs: opts.timeoutMs,
      readyPath: opts.readyPath,
      readyTimeoutMs: opts.readyTimeoutMs,
    })

    const outputData = opts.compact
      ? {
          steps: (result.data?.steps ?? []).filter((step) => !step.pass),
          summary: result.data?.summary,
        }
      : result.data

    const envelope = result.ok
      ? { ok: true, data: outputData }
      : { ok: false, error: result.error ?? { code: 'BATCH_FAILED', message: 'Batch execution failed' } }

    console.log(opts.compact ? JSON.stringify(envelope) : JSON.stringify(envelope, null, 2))
    if (!result.passed) process.exitCode = 1
  } catch (error) {
    const code = error instanceof BatchError ? error.code : 'UNEXPECTED_ERROR'
    const message = error instanceof Error ? error.message : String(error)
    console.log(JSON.stringify({ ok: false, error: { code, message } }))
    process.exitCode = 1
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url
  }
}

if (isDirectRun()) {
  await main()
}
