import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
// @ts-expect-error ESM script without declaration file
import * as rawRunJsonl from './run-jsonl.mjs'

const execFileAsync = promisify(execFile)

interface StepResult {
  method: string
  path: string
  status: number
  location?: string
  body: unknown
  pass: boolean
  expect?: unknown
  diff?: string[]
  error?: string
  saved?: Record<string, unknown>
}

interface BatchResult {
  ok: boolean
  passed: boolean
  data: {
    steps: StepResult[]
    summary: {
      total: number
      passed: number
      failed: number
    }
  }
  error?: { code: string; message: string }
}

interface RunJsonlModule {
  BatchError: new (code: string, message: string) => Error & { code: string }
  parseJsonl: (input: string) => Array<Record<string, unknown>>
  interpolate: (value: unknown, vars: Record<string, unknown>) => unknown
  getByPath: (body: unknown, path: string) => unknown
  subsetDiff: (actual: unknown, expected: unknown, path?: string) => string[]
  updateCookies: (jar: Map<string, string>, setCookies: string[]) => void
  splitCommand: (commandLine: string) => string[]
  runJsonlSteps: (steps: Array<Record<string, unknown>>, options?: Record<string, unknown>) => Promise<BatchResult>
  runJsonlSuite: (file: string, options?: Record<string, unknown>) => Promise<BatchResult>
  spawnServer: (
    spec: string | Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<{ baseUrl: string; close: () => Promise<void> }>
}

const {
  BatchError,
  parseJsonl,
  interpolate,
  getByPath,
  subsetDiff,
  updateCookies,
  splitCommand,
  runJsonlSteps,
  runJsonlSuite,
  spawnServer,
} = rawRunJsonl as RunJsonlModule

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', rejectBody)
  })
}

describe('parseJsonl', () => {
  test('parses BOM, CRLF, blank lines, and defaults method to GET', () => {
    const steps = parseJsonl(
      '\uFEFF\r\n{"path":"/api/health","expect":{"status":200}}\r\n\r\n{"method":"post","path":"/api/items","json":{"a":1}}\r\n',
    )
    expect(steps).toHaveLength(2)
    expect(steps[0].method).toBe('GET')
    expect(steps[1].method).toBe('POST')
  })

  test('parses all 14 contract .jsonl suites cleanly (375 steps)', () => {
    const suites = [
      'tests/blank.jsonl',
      'tests/smoke.jsonl',
      'tests/polls.jsonl',
      'tests/agent-controls.jsonl',
      'tests/membership.jsonl',
      'tests/device-smoke.jsonl',
      'tests/mobile-native.jsonl',
      'tests/inline-apps.jsonl',
      'tests/light-app-shares.jsonl',
      'tests/light-spaces.jsonl',
      'tests/space-items.jsonl',
      'tests/widget-flow.jsonl',
      'tests/project-functions.jsonl',
      'packages/devices/tests/community.jsonl',
    ]
    let total = 0
    for (const file of suites) {
      const steps = parseJsonl(readFileSync(resolve(file), 'utf8'))
      expect(steps.length).toBeGreaterThan(0)
      total += steps.length
    }
    expect(total).toBe(375)
  })

  test('rejects empty, malformed, and invalid steps', () => {
    expect(() => parseJsonl('   \n  ')).toThrow(/empty/i)
    expect(() => parseJsonl('not json')).toThrow(/not valid JSON/)
    expect(() => parseJsonl('[]')).toThrow(/not a JSON object/)
    expect(() => parseJsonl('{"path":"relative"}')).toThrow(/path/)
    expect(() => parseJsonl('{"path":"/ok","headers":{"a":123}}')).toThrow(/headers/)
    expect(() => parseJsonl('{"path":"/ok","save":{"id":123}}')).toThrow(/save/)
    expect(() => parseJsonl('{"path":"/ok","expect":{"unknown":true}}')).toThrow(/expect/)
  })
})

describe('helpers', () => {
  test('interpolate preserves whole-variable types and substitutes embedded strings', () => {
    const vars = { id: 42, flag: true, empty: null, room: 'r-1' }
    expect(interpolate('{{id}}', vars)).toBe(42)
    expect(interpolate('{{flag}}', vars)).toBe(true)
    expect(interpolate('{{empty}}', vars)).toBeNull()
    expect(interpolate('/api/rooms/{{room}}/items/{{id}}', vars)).toBe('/api/rooms/r-1/items/42')
    expect(interpolate({ a: '{{id}}', b: ['x-{{room}}', '{{flag}}'] }, vars)).toEqual({
      a: 42,
      b: ['x-r-1', true],
    })
    expect(() => interpolate('{{missing}}', vars)).toThrow(BatchError)
  })

  test('getByPath traverses objects, arrays, and JSONPath prefixes', () => {
    const payload = { user: { id: 'u1' }, items: [{ name: 'first' }, { name: 'second' }] }
    expect(getByPath(payload, '.')).toEqual(payload)
    expect(getByPath(payload, '.user.id')).toBe('u1')
    expect(getByPath(payload, '$.items.1.name')).toBe('second')
    expect(getByPath(payload, '.items.0.name')).toBe('first')
    expect(getByPath(payload, '.missing.deep')).toBeUndefined()
  })

  test('subsetDiff enforces partial object match and exact array length', () => {
    expect(subsetDiff({ a: 1, b: { c: 2, extra: 9 } }, { a: 1, b: { c: 2 } })).toEqual([])
    expect(subsetDiff({ a: 1 }, { a: 1, b: 2 })).toEqual(['body.b: missing'])
    expect(subsetDiff([{ id: 1, extra: 'x' }], [{ id: 1 }])).toEqual([])
    expect(subsetDiff([{ id: 1 }, { id: 2 }], [{ id: 1 }])).toEqual(['body: expected length 1, got 2'])
  })

  test('updateCookies sets, updates, and expires cookies', () => {
    const jar = new Map<string, string>()
    updateCookies(jar, ['sid=abc123; Path=/; HttpOnly', 'theme=air; Max-Age=3600'])
    expect(jar.get('sid')).toBe('abc123')
    expect(jar.get('theme')).toBe('air')

    updateCookies(jar, ['sid=; Max-Age=0; Path=/'])
    expect(jar.has('sid')).toBe(false)
    expect(jar.get('theme')).toBe('air')

    updateCookies(jar, ['theme=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT'])
    expect(jar.has('theme')).toBe(false)
  })

  test('splitCommand handles quoted arguments and Windows paths', () => {
    expect(splitCommand('node --import tsx "apps/server/start.ts" --flag \'hello world\'')).toEqual([
      'node',
      '--import',
      'tsx',
      'apps/server/start.ts',
      '--flag',
      'hello world',
    ])
    expect(splitCommand('"C:\\Program Files\\nodejs\\node.exe" "D:\\dir\\server.mjs"')).toEqual([
      'C:\\Program Files\\nodejs\\node.exe',
      'D:\\dir\\server.mjs',
    ])
  })
})

describe('HTTP execution against a real local server', () => {
  let baseUrl = ''
  let closeServer: () => Promise<void>

  beforeAll(async () => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = await readBody(req)
      const text = raw.toString('utf8')

      if (req.method === 'POST' && url.pathname === '/login') {
        const data = JSON.parse(text) as { user: string }
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': [`session=${data.user}; Path=/; HttpOnly`, 'prefs=warm; Path=/'],
          'x-trace-id': 'trace-login-1',
        })
        res.end(JSON.stringify({ user: { id: 101, name: data.user }, token: 'tok-999' }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/me') {
        const cookie = req.headers.cookie ?? ''
        const match = cookie.match(/session=([^;]+)/)
        if (!match) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-custom': 'yes' })
        res.end(JSON.stringify({ user: match[1], cookie, shared: req.headers['x-shared'] ?? null }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/logout') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'session=; Path=/; Max-Age=0',
        })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/redirect') {
        res.writeHead(303, { location: 'http://localhost/landed?ok=1' })
        res.end()
        return
      }

      if (req.method === 'GET' && url.pathname === '/landed') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`landed:${url.searchParams.get('ok')}`)
        return
      }

      if (req.method === 'POST' && url.pathname === '/echo') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            contentType: req.headers['content-type'] ?? '',
            body: text,
          }),
        )
        return
      }

      if (req.method === 'DELETE' && url.pathname === '/empty') {
        res.writeHead(204)
        res.end()
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server')
    baseUrl = `http://127.0.0.1:${addr.port}`
    closeServer = () => new Promise((resolveClose) => server.close(() => resolveClose()))
  })

  afterAll(async () => {
    await closeServer()
  })

  test('supports cookies, redirects, headers, body/json/form/multipart, save/extract, and all expect assertions', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'run-jsonl-test-'))
    const sampleFile = join(tmpDir, 'note.txt')
    writeFileSync(sampleFile, 'disk-file-bytes')
    try {
      const steps = parseJsonl(
        [
          JSON.stringify({
            method: 'POST',
            path: '/login',
            body: { user: 'alice' },
            expect: {
              status: 200,
              headers: { 'x-trace-id': 'trace-login-1', 'x-missing': null },
              json: { user: { id: 101, name: 'alice' } },
            },
            save: { uid: '.user.id', trace: 'header:x-trace-id' },
            extract: { tok: '.token' },
          }),
          JSON.stringify({
            path: '/me',
            expect: {
              status: [200, 201],
              headers: { 'X-Custom': 'yes' },
              body: { user: 'alice', shared: 'from-shared' },
              contains: 'alice',
              notContains: 'bob',
            },
          }),
          // Step-level cookie overrides cookie jar
          JSON.stringify({
            path: '/me',
            headers: { Cookie: 'session=override', 'X-Shared': 'from-step' },
            expect: { status: 200, body: { user: 'override', shared: 'from-step' } },
          }),
          // Redirect must not be followed automatically; location saved via header:location
          JSON.stringify({
            path: '/redirect',
            expect: { status: 303 },
            save: { next: 'header:location' },
          }),
          JSON.stringify({
            path: '{{next}}',
            expect: { status: 200, contains: ['landed:1'], notContains: ['error'] },
          }),
          // String form body auto-detects application/x-www-form-urlencoded
          JSON.stringify({
            method: 'POST',
            path: '/echo',
            body: 'a=1&b={{tok}}',
            expect: {
              status: 200,
              body: { contentType: 'application/x-www-form-urlencoded', body: 'a=1&b=tok-999' },
            },
          }),
          // Structured form body
          JSON.stringify({
            method: 'POST',
            path: '/echo',
            form: { trace: '{{trace}}', uid: '{{uid}}' },
            expect: {
              status: 200,
              body: { contentType: 'application/x-www-form-urlencoded', body: 'trace=trace-login-1&uid=101' },
            },
          }),
          // Multipart body with text field, inline content blob, base64 blob, and file path
          JSON.stringify({
            method: 'POST',
            path: '/echo',
            multipart: {
              label: 'upload-{{uid}}',
              inline: { filename: 'hello.txt', content: 'inline-hello', contentType: 'text/plain' },
              b64: { filename: 'raw.bin', base64: Buffer.from('b64-data').toString('base64') },
              disk: { file: 'note.txt', contentType: 'text/plain' },
            },
            expect: {
              status: 200,
              contains: ['multipart/form-data', 'upload-101', 'inline-hello', 'b64-data', 'disk-file-bytes'],
            },
          }),
          // 204 No Content
          JSON.stringify({ method: 'DELETE', path: '/empty', expect: { status: 204 } }),
          // Logout expires session cookie via Max-Age=0
          JSON.stringify({ method: 'POST', path: '/logout', body: {}, expect: { status: 200 } }),
          JSON.stringify({ path: '/me', expect: { status: 401 } }),
        ].join('\n'),
      )

      const result = await runJsonlSteps(steps, {
        baseUrl,
        baseDir: tmpDir,
        headers: { 'x-shared': 'from-shared' },
      })
      expect(result.ok).toBe(true)
      expect(result.passed).toBe(true)
      expect(result.data.summary).toEqual({ total: 11, passed: 11, failed: 0 })
      expect(result.data.steps[0].saved).toEqual({ uid: 101, trace: 'trace-login-1', tok: 'tok-999' })
      expect(result.data.steps[3].location).toBe('http://localhost/landed?ok=1')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('fails step without expect on 4xx, reports missing save and downstream variable cleanly', async () => {
    const steps = parseJsonl(
      [
        JSON.stringify({ path: '/missing' }),
        JSON.stringify({ path: '/missing', expect: { status: 200 }, save: { item: '.id' } }),
        JSON.stringify({ path: '/items/{{item}}', expect: { status: 200 } }),
      ].join('\n'),
    )
    const result = await runJsonlSteps(steps, { baseUrl })
    expect(result.ok).toBe(true)
    expect(result.passed).toBe(false)
    expect(result.data.summary).toEqual({ total: 3, passed: 0, failed: 3 })
    expect(result.data.steps[0].diff?.[0]).toMatch(/expected 2xx or 3xx, got 404/)
    expect(result.data.steps[1].error).toMatch(/\.id not found/)
    expect(result.data.steps[2].error).toMatch(/Unknown variable \{\{item\}\}/)
  })

  test('supports in-process app.request target', async () => {
    const fakeApp = {
      async request(req: Request) {
        const url = new URL(req.url)
        return Response.json({ path: url.pathname, method: req.method })
      },
    }
    const steps = parseJsonl('{"path":"/ping","expect":{"status":200,"body":{"path":"/ping","method":"GET"}}}')
    const result = await runJsonlSteps(steps, { app: fakeApp })
    expect(result.passed).toBe(true)
  })

  test('CLI supports --spawn and --compact for passing and failing suites', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'run-jsonl-cli-'))
    try {
      const serverScript = join(tmpDir, 'server.mjs')
      writeFileSync(
        serverScript,
        `import { createServer } from 'node:http'
const s = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, path: req.url }))
})
s.listen(0, '127.0.0.1', () => {
  const { port } = s.address()
  console.log(JSON.stringify({ address: '127.0.0.1:' + port }))
})
`,
      )
      const passSuite = join(tmpDir, 'pass.jsonl')
      writeFileSync(passSuite, '{"path":"/api/health","expect":{"status":200,"body":{"ok":true}}}\n')

      const { stdout: out } = await execFileAsync(
        process.execPath,
        [
          resolve('scripts/run-jsonl.mjs'),
          passSuite,
          '--spawn',
          `"${process.execPath}" "${serverScript}"`,
          '--compact',
        ],
        { encoding: 'utf8', windowsHide: true },
      )
      const parsed = JSON.parse(out)
      expect(parsed).toEqual({
        ok: true,
        data: { steps: [], summary: { total: 1, passed: 1, failed: 0 } },
      })

      const failSuite = join(tmpDir, 'fail.jsonl')
      writeFileSync(failSuite, '{"path":"/missing","expect":{"status":201}}\n')
      let exitStatus = 0
      let failStdout = ''
      try {
        await execFileAsync(
          process.execPath,
          [resolve('scripts/run-jsonl.mjs'), failSuite, '--base-url', baseUrl, '--compact'],
          { encoding: 'utf8', windowsHide: true },
        )
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string }
        exitStatus = e.code ?? 0
        failStdout = e.stdout ?? ''
      }
      expect(exitStatus).toBe(1)
      const failParsed = JSON.parse(failStdout)
      expect(failParsed.ok).toBe(true)
      expect(failParsed.data.summary).toEqual({ total: 1, passed: 0, failed: 1 })
      expect(failParsed.data.steps).toHaveLength(1)

      // Also verify runJsonlSuite programmatically with a file path and spawnServer error handling
      const fileResult = await runJsonlSuite(passSuite, {
        spawn: `"${process.execPath}" "${serverScript}"`,
      })
      expect(fileResult.passed).toBe(true)
      expect(fileResult.data.summary).toEqual({ total: 1, passed: 1, failed: 0 })

      await expect(spawnServer('definitely-missing-binary-xyz-999')).rejects.toMatchObject({
        code: 'SPAWN_FAILED',
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v0.6.2 SQLite schema fixture', () => {
  const EXPECTED_TABLES = [
    'agent_device_steps',
    'agent_model_calls',
    'agent_policies',
    'agent_policy_changes',
    'agent_preferences',
    'agent_round_content',
    'agent_runs',
    'attachment_access',
    'auth_account',
    'auth_changes',
    'auth_local',
    'auth_member_invites',
    'auth_outbox',
    'auth_registration_settings',
    'auth_registrations',
    'auth_session',
    'auth_user',
    'auth_verification',
    'chat_collaborations',
    'chat_commands',
    'chat_context',
    'chat_execution',
    'chat_group_proposals',
    'chat_invitations',
    'chat_members',
    'chat_messages',
    'chat_rooms',
    'chat_runs',
    'chat_tool_steps',
    'community_assistants',
    'community_bookings',
    'community_checkins',
    'community_entries',
    'community_event_plans',
    'community_events',
    'community_members',
    'community_poll_drafts',
    'community_polls',
    'community_replies',
    'community_requests',
    'community_usage',
    'community_vote_receipts',
    'community_votes',
    'device_dispatch',
    'device_registrations',
    'files_attachments',
    'instance',
    'membership_operations',
    'membership_policy',
    'membership_users',
    'new_api_accounts',
    'new_api_catalog',
    'new_api_channel_operations',
    'new_api_operations',
    'personal_entries',
    'personal_requests',
  ]

  test('loads cleanly into fresh node:sqlite with exact 56 tables, 2 triggers, and zero data', () => {
    const sql = readFileSync(resolve('tests/fixtures/v062-schema.sql'), 'utf8')
    const withoutTriggers = sql.replace(/CREATE TRIGGER[\s\S]*?END;/gi, '')
    expect(withoutTriggers).not.toMatch(/^\s*(?:INSERT|UPDATE|DELETE)\b/im)

    const db = new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA foreign_keys = ON;')
      db.exec(sql)

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((row) => String(row.name))
      expect(tables).toEqual(EXPECTED_TABLES)
      expect(tables).toHaveLength(56)

      const triggers = db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
        .all()
        .map((row) => String(row.name))
      expect(triggers).toEqual(['auth_change_pending', 'auth_session_removed'])

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
      expect(indexes).toHaveLength(29)

      for (const table of tables) {
        const row = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }
        expect(row.n).toBe(0)
      }

      // Verify UTF-8 default on community_requests.status and trigger behavior
      const defaultStatus = db
        .prepare("SELECT dflt_value FROM pragma_table_info('community_requests') WHERE name='status'")
        .get() as { dflt_value: string }
      expect(defaultStatus.dflt_value).toBe("'待接手'")

      db.prepare("INSERT INTO auth_changes (user_id, seq, kind, key) VALUES ('u1', 1, 'read', 'r1')").run()
      const outboxRow = db
        .prepare("SELECT user_id, session_id, seq FROM auth_outbox WHERE user_id='u1' AND session_id=''")
        .get() as { user_id: string; session_id: string; seq: number }
      expect(outboxRow).toEqual({ user_id: 'u1', session_id: '', seq: 1 })

      db.prepare(
        "INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES ('u1', 'A', 'a@test', 1, '2026-01-01', '2026-01-01', 'user')",
      ).run()
      db.prepare(
        "INSERT INTO auth_session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('s1', '2027-01-01', 'tok1', '2026-01-01', '2026-01-01', 'u1')",
      ).run()
      db.prepare("DELETE FROM auth_session WHERE id='s1'").run()
      const revokedRow = db
        .prepare("SELECT user_id, session_id, expires_at FROM auth_outbox WHERE user_id='u1' AND session_id='s1'")
        .get() as { user_id: string; session_id: string; expires_at: number }
      expect(revokedRow.user_id).toBe('u1')
      expect(revokedRow.session_id).toBe('s1')
      expect(revokedRow.expires_at).toBeGreaterThan(0)

      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })
})
