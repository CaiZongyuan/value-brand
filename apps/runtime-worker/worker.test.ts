import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RuntimeWorkerClient } from './client.ts'
import { encodeFrame, FrameDecoder, FrameWriter, FramingError } from './framing.ts'
import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  RPC_ERROR_CODES,
  RpcError,
  type HostToolCallParams,
  type RunStreamEvent,
} from './protocol.ts'
import { finalizeStatements, selectSqliteBackend } from './sqlite-adapter.ts'

const repoRoot = resolve(import.meta.dirname, '..', '..')
const sourceWorkerPath = resolve(import.meta.dirname, 'worker.ts')
const builtBundlePath = join(repoRoot, 'dist', 'pi-worker.min.mjs')
const buildScriptPath = join(repoRoot, 'scripts', 'build-worker.mjs')

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}

interface MockSseServer {
  baseUrl: string
  requests: CapturedRequest[]
  setHandler: (fn: (req: CapturedRequest, res: ServerResponse, rawReq: IncomingMessage) => void | Promise<void>) => void
  close: () => Promise<void>
}

async function createMockSseServer(): Promise<MockSseServer> {
  const requests: CapturedRequest[] = []
  let handler: (req: CapturedRequest, res: ServerResponse, rawReq: IncomingMessage) => void | Promise<void> =
    (_req, res) => {
      res.writeHead(500)
      res.end('No handler configured')
    }

  const server: Server = createServer((rawReq, res) => {
    const chunks: Buffer[] = []
    rawReq.on('data', (chunk: Buffer) => chunks.push(chunk))
    rawReq.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let parsed: Record<string, unknown> = {}
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {}
      } catch {
        parsed = { rawBody }
      }
      const captured: CapturedRequest = {
        url: rawReq.url ?? '/',
        method: rawReq.method ?? 'POST',
        headers: rawReq.headers,
        body: parsed,
      }
      requests.push(captured)
      void Promise.resolve(handler(captured, res, rawReq)).catch(error => {
        if (!res.headersSent) res.writeHead(500)
        res.end(String(error))
      })
    })
  })

  await new Promise<void>(resolveListen => {
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind local mock SSE server')

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setHandler(fn) {
      handler = fn
    },
    close() {
      return new Promise<void>(resolveClose => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      })
    },
  }
}

function openAiChunk(delta: Record<string, unknown>, finishReason: string | null = null, usage?: Record<string, unknown>): string {
  return 'data: ' + JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }) + '\n\n'
}

function openAiToolCallResponse(
  id: string,
  name: string,
  args: Record<string, unknown>,
  text?: string,
): string {
  return openAiChunk({
    ...(text ? { content: text } : {}),
    tool_calls: [{
      index: 0,
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    }],
  }, 'tool_calls', { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 }) + 'data: [DONE]\n\n'
}

function openAiTextResponse(text: string, reasoning?: string): string {
  let out = ''
  if (reasoning) out += openAiChunk({ reasoning_content: reasoning })
  out += openAiChunk({ content: text }, 'stop', { prompt_tokens: 22, completion_tokens: 11, total_tokens: 33 })
  out += 'data: [DONE]\n\n'
  return out
}

function anthropicSseResponse(text: string, thinking?: string): string {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-local-test',
        content: [],
        usage: { input_tokens: 14, output_tokens: 0 },
      },
    },
  ]
  let idx = 0
  if (thinking) {
    events.push({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } })
    events.push({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking } })
    events.push({ type: 'content_block_stop', index: idx })
    idx++
  }
  events.push({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })
  events.push({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } })
  events.push({ type: 'content_block_stop', index: idx })
  events.push({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })
  events.push({ type: 'message_stop' })

  return events.map(evt => `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`).join('')
}

function openAiResponsesSseResponse(text: string): string {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text }],
      },
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_test_1',
        status: 'completed',
        output: [{
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text }],
        }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ]
  return events.map(evt => `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`).join('')
}

function hasBunBinary(): boolean {
  try {
    execFileSync('bun', ['--version'], { stdio: 'ignore', timeout: 3_000 })
    return true
  } catch {
    return false
  }
}

// ============================================================================
// Unit Tests: Framing, Backpressure, Stdio Safety & SQLite Adapter
// ============================================================================

describe('framing & sqlite-adapter unit tests', () => {
  it('reassembles 1-byte fragmented chunks, coalesced frames, and multibyte UTF-8 accurately', () => {
    const decoder = new FrameDecoder()
    const msg1 = { jsonrpc: '2.0', method: 'run.delta', params: { runId: 'r1', text: '柔焦花园 🌸 café' } }
    const msg2 = { jsonrpc: '2.0', id: 42, result: { ok: true, nested: [1, 2, 3] } }
    const combined = Buffer.concat([encodeFrame(msg1), encodeFrame(msg2)])

    const decoded: unknown[] = []
    for (let i = 0; i < combined.byteLength; i++) {
      decoded.push(...decoder.push(combined.subarray(i, i + 1)))
    }
    expect(decoded).toEqual([msg1, msg2])
    expect(decoder.pendingBytes).toBe(0)

    // Coalesced push in one buffer yields both frames at once.
    expect(decoder.push(combined)).toEqual([msg1, msg2])
  })

  it('rejects 0-byte and oversized (>16 MiB) frames immediately on header read', () => {
    const decoder = new FrameDecoder()

    const zeroHeader = Buffer.alloc(4)
    zeroHeader.writeUInt32BE(0, 0)
    expect(() => decoder.push(zeroHeader)).toThrowError(FramingError)

    const oversizedHeader = Buffer.alloc(4)
    oversizedHeader.writeUInt32BE(MAX_FRAME_BYTES + 1, 0)
    expect(() => decoder.push(oversizedHeader)).toThrowError(/exceeding max/)

    // Custom small limit on encodeFrame
    expect(() => encodeFrame({ data: 'x'.repeat(100) }, 32)).toThrowError(/exceeds max/)
  })

  it('preserves strict FIFO ordering under write backpressure', async () => {
    const received: Buffer[] = []
    let writes = 0
    const slowStream = new Writable({
      highWaterMark: 8,
      write(chunk: Buffer, _enc, cb) {
        writes++
        const delay = writes === 1 ? 25 : 5
        setTimeout(() => {
          received.push(Buffer.from(chunk))
          cb()
        }, delay)
      },
    })

    const writer = new FrameWriter(slowStream)
    await Promise.all([
      writer.writeMessage({ jsonrpc: '2.0', id: 1, method: 'first', params: { pad: 'a'.repeat(32) } }),
      writer.writeMessage({ jsonrpc: '2.0', id: 2, method: 'second', params: { pad: 'b'.repeat(32) } }),
      writer.writeMessage({ jsonrpc: '2.0', id: 3, method: 'third', params: { pad: 'c'.repeat(32) } }),
    ])
    await writer.flush()

    const decoder = new FrameDecoder()
    const messages = decoder.push(Buffer.concat(received))
    expect(messages.map(m => (m as { id?: number }).id)).toEqual([1, 2, 3])
  })

  it('detects SQLite backend preference and finalizes cached statements cleanly', () => {
    expect(selectSqliteBackend({ PI_WORKER_RUNTIME: 'node' })).toBe('node:sqlite')
    expect(selectSqliteBackend({})).toBe('node:sqlite')
    // Under Node.js, requesting bun falls back safely to node:sqlite.
    expect(selectSqliteBackend({ PI_WORKER_RUNTIME: 'bun' })).toBe('node:sqlite')

    const finalized: string[] = []
    const cache = new Map([
      ['SELECT 1', { finalize: () => { finalized.push('s1') } }],
      ['SELECT 2', { finalize: () => { finalized.push('s2') } }],
      ['BROKEN', { finalize: () => { throw new Error('already finalized') } }],
    ])
    const count = finalizeStatements(cache)
    expect(count).toBe(2)
    expect(finalized).toEqual(['s1', 's2'])
    expect(cache.size).toBe(0)
  })

  it('installStdioGuard redirects console.* and stray process.stdout.write to stderr without corrupting protocol frames', () => {
    const framingUrl = new URL('./framing.ts', import.meta.url).href
    const script = [
      `import { installStdioGuard, FrameWriter } from ${JSON.stringify(framingUrl)};`,
      'const raw = installStdioGuard();',
      'console.log("STRAY_LOG");',
      'console.info("STRAY_INFO");',
      'console.warn("STRAY_WARN");',
      'console.error("STRAY_ERROR");',
      'console.debug("STRAY_DEBUG");',
      'process.stdout.write("STRAY_STDOUT_WRITE\\n");',
      'const writer = new FrameWriter(raw);',
      'await writer.writeMessage({ jsonrpc: "2.0", method: "worker.ready", params: { ok: true } });',
      'await writer.flush();',
    ].join('\n')

    const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(res.status).toBe(0)
    const decoder = new FrameDecoder()
    const frames = decoder.push(res.stdout)
    expect(frames).toEqual([{ jsonrpc: '2.0', method: 'worker.ready', params: { ok: true } }])
    expect(decoder.pendingBytes).toBe(0)

    const stderrText = res.stderr.toString('utf8')
    for (const marker of ['STRAY_LOG', 'STRAY_INFO', 'STRAY_WARN', 'STRAY_ERROR', 'STRAY_DEBUG', 'STRAY_STDOUT_WRITE']) {
      expect(stderrText).toContain(marker)
    }
  })
})

// ============================================================================
// End-to-End Worker Contract Tests: Source TS & Zero-node_modules Standalone Bundle
// ============================================================================

let isolatedBundleDir: string
let isolatedBundlePath: string

beforeAll(() => {
  execFileSync(process.execPath, [buildScriptPath], { cwd: repoRoot, stdio: 'pipe' })
  expect(existsSync(builtBundlePath)).toBe(true)

  // Copy standalone bundle into an OS temp directory completely outside the repo (zero node_modules!).
  isolatedBundleDir = mkdtempSync(join(tmpdir(), 'fioly-pi-worker-isolated-'))
  isolatedBundlePath = join(isolatedBundleDir, 'pi-worker.min.mjs')
  copyFileSync(builtBundlePath, isolatedBundlePath)
})

afterAll(() => {
  if (isolatedBundleDir) {
    rmSync(isolatedBundleDir, { recursive: true, force: true })
  }
})

type WorkerMode = 'source-ts' | 'isolated-bundle'

describe.each<WorkerMode>(['source-ts', 'isolated-bundle'])('Pi Runtime Worker (%s)', mode => {
  let workDir: string

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), `fioly-worker-data-${mode}-`))
  })

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  function spawnWorker(extra?: {
    env?: NodeJS.ProcessEnv
    onToolCall?: (params: HostToolCallParams) => Promise<{ ok: boolean; content?: string; error?: string | null }> | { ok: boolean; content?: string; error?: string | null }
  }) {
    if (mode === 'source-ts') {
      return RuntimeWorkerClient.spawn({
        command: process.execPath,
        args: ['--import', 'tsx'],
        entryPath: sourceWorkerPath,
        cwd: repoRoot,
        env: { ...process.env, ...extra?.env },
        onToolCall: extra?.onToolCall,
      })
    }
    return RuntimeWorkerClient.spawn({
      command: process.execPath,
      entryPath: isolatedBundlePath,
      // Run inside isolated temp dir with ZERO node_modules in cwd or parent path!
      cwd: isolatedBundleDir,
      env: { ...process.env, ...extra?.env },
      onToolCall: extra?.onToolCall,
    })
  }

  it('emits worker.ready, completes handshake/ping/catalog.models, and isolates stdout from stderr', async () => {
    const worker = await spawnWorker()
    try {
      expect(worker.ready).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        runtime: 'node',
        pid: worker.pid,
      })
      expect(typeof worker.ready.runtimeVersion).toBe('string')

      const hs = await worker.handshake({
        protocolVersion: PROTOCOL_VERSION,
        clientName: 'vitest-supervisor',
        agentDir: join(workDir, 'agent-hs'),
      })
      expect(hs).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        runtime: 'node',
        sqliteBackend: 'node:sqlite',
        pid: worker.pid,
      })
      expect(hs.capabilities).toEqual(
        expect.arrayContaining(['turn.stream', 'run.start', 'run.cancel', 'catalog.models', 'host.tool_call', 'shutdown']),
      )

      const pong = await worker.ping({ ts: 12345 })
      expect(pong).toMatchObject({ ok: true, echoTs: 12345, activeRuns: 0, activeTurns: 0 })

      const catalog = await worker.catalogModels({
        validate: [
          { id: 'zhipu/glm-5.3-flash', api: 'openai-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
          { id: 'bad id with spaces', api: 'openai-completions' },
        ],
      })
      expect(catalog.protocolVersion).toBe(PROTOCOL_VERSION)
      expect(catalog.builtinProviders.zai.map(m => m.id)).toEqual(
        expect.arrayContaining(['glm-5.3', 'glm-5.3-flash', 'glm-5.4']),
      )
      expect(catalog.validated?.[0]).toMatchObject({
        id: 'zhipu/glm-5.3-flash',
        valid: true,
        api: 'openai-completions',
      })
      expect(catalog.validated?.[1]).toMatchObject({
        id: 'bad id with spaces',
        valid: false,
      })

      // Trigger a deliberate invalid JSON-RPC method to verify error response doesn't corrupt framing.
      await expect(worker.handshake({ protocolVersion: 999 })).rejects.toMatchObject({
        code: RPC_ERROR_CODES.INVALID_PARAMS,
      })
      // Transport remains completely healthy after error.
      expect((await worker.ping()).ok).toBe(true)
    } finally {
      const { result, exit } = await worker.shutdown()
      expect(result.ok).toBe(true)
      expect(exit.code).toBe(0)
    }
  })

  it('streams Mode 1 turn.stream in mock mode with thinking, text deltas, tool calls, and exact usage', async () => {
    const worker = await spawnWorker({ env: { MODEL_GATEWAY: 'mock' } })
    try {
      const events: RunStreamEvent[] = []
      const res = await worker.turnStream({
        runId: 'turn-mock-1',
        model: {
          mode: 'mock',
          id: 'faux-1',
          reasoning: true,
          mockThinking: 'Checking device calendar...',
          mockResponse: 'Let me check your device.',
          mockToolCalls: [{ id: 'tc-1', name: 'device_time', arguments: {} }],
        },
        reasoning: 'low',
        messages: [{ role: 'user', content: 'What time is it?' }],
        tools: [{
          name: 'device_time',
          description: 'Read local device time',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        }],
      }, evt => events.push(evt))

      expect(res.text).toBe('Let me check your device.')
      expect(res.thinking).toBe('Checking device calendar...')
      expect(res.toolCalls).toEqual([{ id: 'tc-1', name: 'device_time', arguments: {} }])
      expect(res.stopReason).toBe('toolUse')
      expect(res.usage.totalTokens).toBeGreaterThan(0)

      expect(events.some(e => e.kind === 'thinking')).toBe(true)
      expect(events.some(e => e.kind === 'delta')).toBe(true)
      expect(events.some(e => e.kind === 'tool_call' && e.call.name === 'device_time')).toBe(true)
      expect(events.some(e => e.kind === 'usage')).toBe(true)
      expect(events.at(-1)).toMatchObject({ kind: 'done', text: 'Let me check your device.' })
    } finally {
      const { exit } = await worker.shutdown()
      expect(exit.code).toBe(0)
    }
  })

  it('streams Mode 1 turn.stream over real local HTTP SSE (openai-completions & anthropic-messages) and cancels mid-stream', async () => {
    const mockServer = await createMockSseServer()
    const worker = await spawnWorker()
    try {
      // 1) OpenAI-completions SSE (Qwen local template + thinking + exact usage)
      mockServer.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(openAiTextResponse('周六有票', '先检查场次'))
      })

      const oaiEvents: RunStreamEvent[] = []
      const oaiRes = await worker.turnStream({
        runId: 'turn-oai-1',
        purpose: 'widget-develop',
        model: {
          mode: 'direct',
          id: 'Qwen-local-v2',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
          apiKey: 'local-test-key',
          contextWindow: 32768,
        },
        systemPrompt: 'Generate a compact widget.',
        messages: [{ role: 'user', content: '周六有票吗？' }],
        requestId: 'req-oai-1',
      }, evt => oaiEvents.push(evt))

      expect(oaiRes.text).toBe('周六有票')
      expect(oaiRes.thinking).toBe('先检查场次')
      expect(oaiRes.usage).toMatchObject({ inputTokens: 22, outputTokens: 11, totalTokens: 33 })
      expect(oaiEvents.some(e => e.kind === 'delta' && e.delta.includes('周六有票'))).toBe(true)
      expect(mockServer.requests[0].url).toBe('/v1/chat/completions')
      expect(mockServer.requests[0].headers['x-client-request-id']).toBe('req-oai-1')
      expect(mockServer.requests[0].body).toMatchObject({
        model: 'Qwen-local-v2',
        stream: true,
        chat_template_kwargs: { enable_thinking: false },
      })

      // 2) Anthropic-messages SSE (thinking + text + exact usage + x-api-key header)
      mockServer.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(anthropicSseResponse('你好，世界', '思考步骤'))
      })

      const anthEvents: RunStreamEvent[] = []
      const anthRes = await worker.turnStream({
        runId: 'turn-anth-1',
        model: {
          mode: 'direct',
          id: 'claude-local-test',
          api: 'anthropic-messages',
          baseUrl: mockServer.baseUrl + '/v1',
          apiKey: 'anth-secret-key',
          reasoning: true,
        },
        reasoning: 'low',
        messages: [{ role: 'user', content: 'Say hi' }],
      }, evt => anthEvents.push(evt))

      expect(anthRes.text).toBe('你好，世界')
      expect(anthRes.thinking).toBe('思考步骤')
      expect(anthRes.usage).toMatchObject({ inputTokens: 14, outputTokens: 8, totalTokens: 22 })
      expect(mockServer.requests[1].url).toMatch(/^\/v1\/messages(?:\?|$)/)
      expect(mockServer.requests[1].headers['x-api-key']).toBe('anth-secret-key')
      expect(anthEvents.some(e => e.kind === 'thinking')).toBe(true)

      // 2b) GLM thinkingFormat: 'zai' + widget-develop clampMaxTokensToContext overflow check
      mockServer.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(openAiTextResponse('GLM OK'))
      })
      const glmRes = await worker.turnStream({
        runId: 'turn-glm-1',
        model: {
          mode: 'direct',
          id: 'zhipu/glm-5.3-flash',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
        },
        reasoning: 'off',
        messages: [{ role: 'user', content: 'Hi GLM' }],
      })
      expect(glmRes.text).toBe('GLM OK')
      expect(mockServer.requests[2].body).toMatchObject({
        model: 'zhipu/glm-5.3-flash',
        thinking: { type: 'disabled' },
      })

      // 2c) OpenAI-responses SSE (store: false + exact usage)
      mockServer.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(openAiResponsesSseResponse('Responses API OK'))
      })
      const respRes = await worker.turnStream({
        runId: 'turn-oai-resp-1',
        model: {
          mode: 'direct',
          id: 'gpt-5-mini-local',
          api: 'openai-responses',
          baseUrl: mockServer.baseUrl,
        },
        messages: [{ role: 'user', content: 'Hi Responses API' }],
      })
      expect(respRes.text).toBe('Responses API OK')
      expect(respRes.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
      expect(mockServer.requests[3].url).toBe('/v1/responses')
      expect(mockServer.requests[3].body).toMatchObject({ store: false })

      await expect(worker.turnStream({
        runId: 'turn-overflow-1',
        purpose: 'widget-develop',
        model: {
          mode: 'direct',
          id: 'tiny-ctx-model',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
          contextWindow: 128,
        },
        messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
      })).rejects.toMatchObject({ code: RPC_ERROR_CODES.MODEL_ERROR })

      // 3) Mid-stream cancellation via run.cancel
      let upstreamClosed = false
      mockServer.setHandler((_req, res, rawReq) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(openAiChunk({ content: 'partial-' }))
        rawReq.on('close', () => {
          upstreamClosed = true
        })
      })

      let firstDeltaResolve!: () => void
      const firstDeltaSeen = new Promise<void>(r => { firstDeltaResolve = r })
      const cancelEvents: RunStreamEvent[] = []

      const pendingTurn = worker.turnStream({
        runId: 'turn-cancel-1',
        model: {
          mode: 'direct',
          id: 'Qwen-local-v2',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
        },
        messages: [{ role: 'user', content: 'Stream forever' }],
      }, evt => {
        cancelEvents.push(evt)
        if (evt.kind === 'delta') firstDeltaResolve()
      })

      await firstDeltaSeen
      const cancelAck = await worker.cancelRun('turn-cancel-1', 'user stopped')
      expect(cancelAck).toEqual({ ok: true, runId: 'turn-cancel-1', cancelled: true })

      await expect(pendingTurn).rejects.toSatisfy((err: unknown) =>
        err instanceof RpcError && err.code === RPC_ERROR_CODES.RUN_CANCELLED,
      )
      expect(cancelEvents.some(e => e.kind === 'error' && e.code === 'cancelled')).toBe(true)
      // Give socket close event a brief tick to settle.
      await new Promise(r => setTimeout(r, 50))
      expect(upstreamClosed).toBe(true)
    } finally {
      await worker.shutdown()
      await mockServer.close()
    }
  })

  it('executes Mode 2 durable run.start with bidirectional host.tool_call, LiveDoc deltas, usage, done, and idempotent replay', async () => {
    const mockServer = await createMockSseServer()
    let turn = 0
    mockServer.setHandler((_req, res) => {
      turn++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (turn === 1) {
        res.end(openAiToolCallResponse('call-lookup-1', 'lookup_event', { name: '画展' }, '正在查询'))
      } else {
        res.end(openAiTextResponse('本周六画展 14:00 开放。'))
      }
    })

    const toolCallsReceived: HostToolCallParams[] = []
    const worker = await spawnWorker({
      onToolCall(params) {
        toolCallsReceived.push(params)
        expect(params.runToken).toBe('tok-secure-1')
        return { ok: true, content: `活动详情：${String(params.arguments.name)} 周六 14:00` }
      },
    })

    const sqlitePath = join(workDir, 'run-durable-basic.sqlite')
    try {
      const events: RunStreamEvent[] = []
      const res = await worker.startRun({
        runId: 'run-durable-1',
        runToken: 'tok-secure-1',
        sqlitePath,
        binding: 'bind-v1',
        contextDigest: 'ctx-v1',
        model: {
          mode: 'direct',
          id: 'gpt-local-test',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
        },
        instructions: 'Use lookup_event to inspect schedules.',
        input: '帮我查一下画展时间',
        tools: [{
          name: 'lookup_event',
          description: 'Query event schedule',
          parameters: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
        }],
      }, evt => events.push(evt))

      expect(res.status).toBe('done')
      expect(res.replayed).toBe(false)
      expect(res.resumed).toBe(false)
      expect(res.text).toContain('本周六画展 14:00 开放。')
      expect(res.usage.totalTokens).toBe(60) // 27 + 33
      expect(toolCallsReceived).toHaveLength(1)
      expect(toolCallsReceived[0]).toMatchObject({
        runId: 'run-durable-1',
        name: 'lookup_event',
        arguments: { name: '画展' },
        runToken: 'tok-secure-1',
      })
      expect(events.some(e => e.kind === 'status' && e.status === 'tool_running')).toBe(true)
      expect(events.some(e => e.kind === 'status' && e.status === 'tool_done')).toBe(true)
      expect(events.some(e => e.kind === 'delta')).toBe(true)
      expect(events.some(e => e.kind === 'usage' && e.usage.totalTokens === 60)).toBe(true)
      expect(events.some(e => e.kind === 'done')).toBe(true)

      // Idempotent replay on the same checkpoint SQLite makes 0 new LLM or tool calls.
      const replay = await worker.startRun({
        runId: 'run-durable-1',
        runToken: 'tok-secure-1',
        sqlitePath,
        binding: 'bind-v1',
        contextDigest: 'ctx-v1',
        model: {
          mode: 'direct',
          id: 'gpt-local-test',
          api: 'openai-completions',
          baseUrl: mockServer.baseUrl,
        },
        input: '帮我查一下画展时间',
      })
      expect(replay.status).toBe('done')
      expect(replay.replayed).toBe(true)
      expect(replay.text).toBe(res.text)
      expect(mockServer.requests).toHaveLength(2)
      expect(toolCallsReceived).toHaveLength(1)

      // Mismatched binding rejects with RUN_CONFLICT.
      await expect(worker.startRun({
        runId: 'run-durable-1',
        runToken: 'tok-secure-1',
        sqlitePath,
        binding: 'bind-tampered',
        contextDigest: 'ctx-v1',
        model: { mode: 'direct', id: 'gpt-local-test', api: 'openai-completions', baseUrl: mockServer.baseUrl },
        input: '帮我查一下画展时间',
      })).rejects.toMatchObject({ code: RPC_ERROR_CODES.RUN_CONFLICT })
    } finally {
      await worker.shutdown()
      await mockServer.close()
    }
  })

  it('cancels Mode 2 run.start mid-tool via AbortSignal and keeps cancellation terminal on replay', async () => {
    const mockServer = await createMockSseServer()
    mockServer.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(openAiToolCallResponse('call-slow-1', 'slow_tool', { query: 'wait' }))
    })

    let toolStartedResolve!: () => void
    const toolStarted = new Promise<void>(r => { toolStartedResolve = r })
    let releaseHungTool!: () => void
    const hungToolPromise = new Promise<void>(r => { releaseHungTool = r })

    const worker = await spawnWorker({
      async onToolCall() {
        toolStartedResolve()
        await hungToolPromise
        return { ok: true, content: 'too late' }
      },
    })

    const sqlitePath = join(workDir, 'run-cancel-tool.sqlite')
    try {
      const events: RunStreamEvent[] = []
      const pending = worker.startRun({
        runId: 'run-cancel-mid-tool',
        runToken: 'tok-cancel',
        sqlitePath,
        binding: 'bind-cancel',
        contextDigest: 'ctx-cancel',
        model: { mode: 'direct', id: 'gpt-local-test', api: 'openai-completions', baseUrl: mockServer.baseUrl },
        input: 'Run the slow tool',
        tools: [{
          name: 'slow_tool',
          description: 'Slow domain tool',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        }],
      }, evt => events.push(evt))

      await toolStarted
      const cancelAck = await worker.cancelRun('run-cancel-mid-tool', 'host aborted mid-tool')
      expect(cancelAck).toEqual({ ok: true, runId: 'run-cancel-mid-tool', cancelled: true })

      const res = await pending
      expect(res.status).toBe('cancelled')
      expect(res.reason).toBe('aborted')
      expect(res.recoverable).toBe(false)
      expect(events.some(e => e.kind === 'error' && e.code === 'cancelled')).toBe(true)

      // Replaying an explicitly cancelled run remains cancelled without calling the model again.
      const replayed = await worker.startRun({
        runId: 'run-cancel-mid-tool',
        runToken: 'tok-cancel',
        sqlitePath,
        binding: 'bind-cancel',
        contextDigest: 'ctx-cancel',
        model: { mode: 'direct', id: 'gpt-local-test', api: 'openai-completions', baseUrl: mockServer.baseUrl },
        input: 'Run the slow tool',
      })
      expect(replayed.status).toBe('cancelled')
      expect(replayed.replayed).toBe(true)
      expect(mockServer.requests).toHaveLength(1)
    } finally {
      releaseHungTool()
      await worker.shutdown()
      await mockServer.close()
    }
  })

  it('recovers from mid-run crash after tool commit: detects unanswered without double-billing and resumes with toolExecCount === 0', async () => {
    const mockServer = await createMockSseServer()
    let turn2StartedResolve!: () => void
    const turn2Started = new Promise<void>(r => { turn2StartedResolve = r })
    let llmCallCount = 0

    mockServer.setHandler((_req, res) => {
      llmCallCount++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (llmCallCount === 1) {
        res.end(openAiToolCallResponse('call-charge-1', 'check_inventory', { item: 'matcha' }))
        return
      }
      if (llmCallCount === 2) {
        // Turn 2 is in-flight AFTER tool result was committed to SQLite -> signal test to SIGKILL worker!
        turn2StartedResolve()
        return
      }
      // Turn 3 (after explicit host release): return final answer!
      res.end(openAiTextResponse('恢复完成：抹茶库存 12 盒。'))
    })

    const sqlitePath = join(workDir, 'run-crash-recovery.sqlite')
    const sharedRunConfig = {
      runId: 'run-crash-1',
      runToken: 'tok-crash-1',
      sqlitePath,
      binding: 'bind-crash-1',
      contextDigest: 'ctx-crash-1',
      model: {
        mode: 'direct' as const,
        id: 'gpt-local-test',
        api: 'openai-completions' as const,
        baseUrl: mockServer.baseUrl,
      },
      instructions: 'Check inventory before answering.',
      input: '抹茶还有库存吗？',
      tools: [{
        name: 'check_inventory',
        description: 'Check item inventory',
        parameters: {
          type: 'object',
          properties: { item: { type: 'string' } },
          required: ['item'],
          additionalProperties: false,
        },
      }],
    }

    // Step 1: Start Worker 1, let tool execute & commit, then SIGKILL mid-Turn 2!
    let worker1ToolExecCount = 0
    const worker1 = await spawnWorker({
      onToolCall(params) {
        worker1ToolExecCount++
        return { ok: true, content: `inventory:${String(params.arguments.item)}=12` }
      },
    })

    const run1Promise = worker1.startRun(sharedRunConfig).catch(() => 'killed')
    await turn2Started
    expect(worker1ToolExecCount).toBe(1)
    expect(llmCallCount).toBe(2)

    await worker1.kill('SIGKILL')
    await run1Promise

    // Step 2: Reopen SAME per-run .sqlite on Worker 2 WITHOUT resumeReleaseId -> MUST detect `unanswered` and NOT double-bill!
    let resumedToolExecCount = 0
    const worker2 = await spawnWorker({
      onToolCall() {
        resumedToolExecCount++
        return { ok: true, content: 'SHOULD_NOT_RUN_AGAIN' }
      },
    })

    try {
      const detectEvents: RunStreamEvent[] = []
      const detected = await worker2.startRun(sharedRunConfig, evt => detectEvents.push(evt))

      expect(detected.status).toBe('unanswered')
      expect(detected.reason).toBe('interrupted')
      expect(detected.recoverable).toBe(true)
      expect(llmCallCount).toBe(2) // ZERO new LLM requests (no double-billing!)
      expect(resumedToolExecCount).toBe(0) // ZERO re-executed tools!
      expect(detectEvents.some(e => e.kind === 'status' && e.status === 'unanswered')).toBe(true)
      expect(detectEvents.some(e => e.kind === 'error' && e.code === 'unanswered' && e.recoverable === true)).toBe(true)

      // Calling again without resumeReleaseId still does not call LLM or tools.
      const detectedAgain = await worker2.startRun(sharedRunConfig)
      expect(detectedAgain.status).toBe('unanswered')
      expect(llmCallCount).toBe(2)
      expect(resumedToolExecCount).toBe(0)

      // Step 3: Host approves billing check and resumes with `resumeReleaseId` -> finishes with toolExecCount === 0!
      const resumed = await worker2.startRun({
        ...sharedRunConfig,
        resumeReleaseId: 'release-verified-001',
      })

      expect(resumed.status).toBe('done')
      expect(resumed.resumed).toBe(true)
      expect(resumed.replayed).toBe(false)
      expect(resumed.text).toBe('恢复完成：抹茶库存 12 盒。')
      expect(resumedToolExecCount).toBe(0) // Committed tool was NOT re-executed!
      expect(llmCallCount).toBe(3)

      // Verify Turn 3 LLM request received the previously committed tool result in its transcript!
      const thirdRequestMessages = JSON.stringify(mockServer.requests[2].body.messages)
      expect(thirdRequestMessages).toContain('inventory:matcha=12')
    } finally {
      await worker2.shutdown()
      await mockServer.close()
    }
  })

  it('exits cleanly with code 0 on stdin EOF (liveness pipe) with zero orphan processes', async () => {
    const worker = await spawnWorker()
    expect((await worker.ping()).ok).toBe(true)

    const exit = await worker.closeStdin(10_000)
    expect(exit.code).toBe(0)
    expect(worker.isExited).toBe(true)
  })
})

describe.runIf(hasBunBinary())('Bun runtime & bun:sqlite opt-in adapter (isolated bundle)', () => {
  it('runs standalone pi-worker.min.mjs under Bun with PI_WORKER_RUNTIME=bun and closes SQLite handles cleanly', async () => {
    const bunWorkDir = mkdtempSync(join(tmpdir(), 'fioly-worker-bun-'))
    const sqlitePath = join(bunWorkDir, 'bun-run.sqlite')

    const worker = await RuntimeWorkerClient.spawn({
      command: 'bun',
      entryPath: isolatedBundlePath,
      cwd: isolatedBundleDir,
      env: { ...process.env, PI_WORKER_RUNTIME: 'bun', MODEL_GATEWAY: 'mock' },
    })

    try {
      expect(worker.ready.runtime).toBe('bun')
      const hs = await worker.handshake({ protocolVersion: PROTOCOL_VERSION })
      expect(hs.runtime).toBe('bun')
      expect(hs.sqliteBackend).toBe('bun:sqlite')

      const res = await worker.startRun({
        runId: 'run-bun-1',
        runToken: 'tok-bun-1',
        sqlitePath,
        binding: 'bind-bun-1',
        contextDigest: 'ctx-bun-1',
        model: { mode: 'mock', id: 'faux-1', mockResponse: 'Bun SQLite OK!' },
        input: 'Hello Bun',
      })
      expect(res.status).toBe('done')
      expect(res.text).toBe('Bun SQLite OK!')
    } finally {
      const { exit } = await worker.shutdown()
      expect(exit.code).toBe(0)
    }

    // On Windows, if bun:sqlite leaked a statement handle, rmSync would throw EBUSY.
    rmSync(bunWorkDir, { recursive: true, force: true })
    expect(existsSync(bunWorkDir)).toBe(false)
  })
})
