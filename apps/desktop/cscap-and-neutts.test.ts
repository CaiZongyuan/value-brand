import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const cscap = require('./cscap-approval.cjs')
const neutts = require('./neutts-local.cjs')
const device = require('./device.cjs')

function makeMockSafeStorage() {
  const key = crypto.createHash('sha256').update('test-safe-storage-key').digest()
  return {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (plaintext: string) => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([iv, tag, enc])
    }),
    decryptStringAsync: vi.fn(async (ciphertext: Buffer) => {
      const iv = ciphertext.subarray(0, 12)
      const tag = ciphertext.subarray(12, 28)
      const enc = ciphertext.subarray(28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      const result = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
      return { result }
    }),
  }
}

function sampleChallenge(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: 'inst_vivian_01',
    approvalId: 'apr_test_001',
    actorId: 'usr_admin_01',
    commandId: 'member.batch_assign',
    riskTier: 'R2',
    planDigest: 'a'.repeat(64),
    baseStateHash: 'b'.repeat(64),
    serverNonce: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
    spokenSummary: '将 3 位即将到期的 VIP 会员批量分配给林婉清',
    canonicalPlan: {
      commandId: 'member.batch_assign',
      memberIds: ['mem_1', 'mem_2', 'mem_3'],
      ownerEmployeeId: 'emp_lin',
    },
    preview: {
      diffRows: [
        { field: 'ownerEmployeeId', before: 'emp_su', after: 'emp_lin' },
      ],
    },
    ...overrides,
  }
}

afterEach(() => {
  device.clearDeviceSession()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Desktop CSCAP isolated approval & P-256 signing', () => {
  it('generates safeStorage-encrypted P-256 key, persists across restarts, and verifies signatures with Node crypto.verify', async () => {
    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-cscap-'))
    const safeStorage = makeMockSafeStorage()

    const signer1 = cscap.createDesktopCscapSigner({
      userDataDir: tmp.path,
      safeStorage,
      deviceLabel: 'Vivian Admin MacBook',
    })
    const pub1 = await signer1.getPublicKeyInfo()

    expect(pub1.keyId).toMatch(/^dsk_[0-9a-f]{16}$/)
    expect(pub1.publicKeyPem).toContain('-----BEGIN PUBLIC KEY-----')
    expect(pub1.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(pub1).not.toHaveProperty('privateKey')
    expect(pub1).not.toHaveProperty('privateKeyPem')
    expect(fs.existsSync(signer1.keyFile)).toBe(true)

    // Raw file on disk MUST be ciphertext (never plaintext PEM!).
    const rawDisk = fs.readFileSync(signer1.keyFile, 'utf8')
    expect(rawDisk).not.toContain('BEGIN PRIVATE KEY')

    // Reloading a second signer instance from the same userData dir yields the identical key.
    const signer2 = cscap.createDesktopCscapSigner({
      userDataDir: tmp.path,
      safeStorage,
    })
    const pub2 = await signer2.getPublicKeyInfo()
    expect(pub2.keyId).toBe(pub1.keyId)
    expect(pub2.publicKeyPem).toBe(pub1.publicKeyPem)
    expect(pub2.fingerprintSha256).toBe(pub1.fingerprintSha256)

    // Sign a canonical CSCAP challenge and independently verify with Node crypto.verify.
    const challenge = sampleChallenge()
    const signed = await signer2.signChallenge(challenge)
    const expectedMsg =
      `vb-approve-v1|${challenge.instanceId}|${challenge.approvalId}|${challenge.actorId}|` +
      `${challenge.planDigest}|${challenge.baseStateHash}|${challenge.serverNonce}`
    expect(signed.challengeMessage).toBe(expectedMsg)
    expect(signed.challengeDigest).toBe(crypto.createHash('sha256').update(expectedMsg, 'utf8').digest('hex'))

    // Verify ASN.1 DER signature directly with Node crypto.verify
    const verifiedDer = crypto.verify(
      'sha256',
      Buffer.from(expectedMsg, 'utf8'),
      pub1.publicKeyPem,
      Buffer.from(signed.signatureBase64, 'base64'),
    )
    expect(verifiedDer).toBe(true)

    // Verify IEEE-P1363 64-byte raw signature as well
    const rawBuf = Buffer.from(signed.signatureRawBase64, 'base64')
    expect(rawBuf.length).toBe(64)
    const verifiedRaw = crypto.verify(
      'sha256',
      Buffer.from(expectedMsg, 'utf8'),
      { key: pub1.publicKeyPem, dsaEncoding: 'ieee-p1363' },
      rawBuf,
    )
    expect(verifiedRaw).toBe(true)

    // Tampered nonce MUST fail verification
    const tamperedMsg = expectedMsg.replace(challenge.serverNonce, 'd'.repeat(64))
    const tamperedOk = crypto.verify(
      'sha256',
      Buffer.from(tamperedMsg, 'utf8'),
      pub1.publicKeyPem,
      Buffer.from(signed.signatureBase64, 'base64'),
    )
    expect(tamperedOk).toBe(false)
  })

  it('escapes HTML/XSS payloads across all fields and locks modal CSP to script-src none', () => {
    const xssPayload = '<script>alert("pwn")</script><img src=x onerror="fetch(\'https://evil.test\')">'
    const challenge = sampleChallenge({
      commandId: `member.archive${xssPayload}`,
      spokenSummary: `恶意摘要 ${xssPayload}`,
      canonicalPlan: { note: xssPayload, nested: { key: '</b><svg onload=alert(1)>' } },
      preview: {
        diffRows: [
          { field: 'notes', before: '<iframe src="javascript:1">', after: xssPayload },
        ],
      },
    })

    const html = cscap.buildCscapApprovalHtml(challenge, 'tok_modal_12345', { productName: 'Vivian<script>' })
    expect(html).toContain("Content-Security-Policy")
    expect(html).toContain("script-src 'none'")
    expect(html).toContain('data-cscap-isolated="true"')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<iframe ')
    expect(html).not.toContain('<svg ')
    expect(html).toContain('&lt;script&gt;alert(&quot;pwn&quot;)&lt;/script&gt;')
    expect(html).toContain('fioly-approval://decision/approve/tok_modal_12345')
    expect(html).toContain('fioly-approval://decision/reject/tok_modal_12345')
  })

  it('enforces isolated modal approval/rejection, expiry guard, and trusted IPC origin checks', async () => {
    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-cscap-ipc-'))
    const safeStorage = makeMockSafeStorage()
    const channels = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    const trusted = vi.fn(() => true)
    const modalDecisions: Array<{ approved: boolean; reason?: string }> = [
      { approved: false, reason: 'cancelled' },
      { approved: true },
    ]
    const presentModal = vi.fn(async () => modalDecisions.shift()!)

    const { signer } = cscap.installCscapBridge(
      trusted,
      {
        app: { getPath: () => tmp.path },
        ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => channels.set(ch, fn) },
        safeStorage,
      },
      { userDataDir: tmp.path, presentModal, productName: 'Fioly' },
    )

    const signSpy = vi.spyOn(signer, 'signChallenge')
    const challenge = sampleChallenge()

    // 1. Untrusted sender is rejected for both get-public-key and confirm-isolated.
    trusted.mockReturnValueOnce(false)
    await expect(channels.get('approval:get-public-key')!({})).rejects.toThrow('拒绝未授权')
    trusted.mockReturnValueOnce(false)
    await expect(channels.get('approval:confirm-isolated')!({}, challenge)).rejects.toThrow('拒绝未授权')
    expect(presentModal).not.toHaveBeenCalled()

    // 2. Expired challenge is rejected immediately without opening modal or signing.
    const expired = await channels.get('approval:confirm-isolated')!(
      {},
      sampleChallenge({ expiresAt: Date.now() - 1000 }),
    ) as { approved: boolean; reason: string }
    expect(expired).toEqual({ approved: false, reason: 'expired' })
    expect(presentModal).not.toHaveBeenCalled()
    expect(signSpy).not.toHaveBeenCalled()

    // 3. Human clicks Cancel in isolated modal -> NEVER signs!
    const rejected = await channels.get('approval:confirm-isolated')!({}, challenge) as { approved: boolean; reason: string }
    expect(rejected).toEqual({ approved: false, reason: 'cancelled' })
    expect(presentModal).toHaveBeenCalledTimes(1)
    expect(signSpy).not.toHaveBeenCalled()

    // 4. Human clicks Confirm in isolated modal -> signs and verifies!
    const approved = await channels.get('approval:confirm-isolated')!({}, challenge) as {
      approved: boolean
      signatureBase64: string
      publicKeyPem: string
      keyId: string
    }
    expect(approved.approved).toBe(true)
    expect(approved.keyId).toMatch(/^dsk_/)
    expect(signer.verifySignature(challenge, approved.signatureBase64, approved.publicKeyPem)).toBe(true)
  })

  it('drives real isolated BrowserWindow navigation protocol with sandbox/contextIsolation/no-nodeIntegration', async () => {
    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-cscap-win-'))
    const safeStorage = makeMockSafeStorage()
    const signer = cscap.createDesktopCscapSigner({ userDataDir: tmp.path, safeStorage })

    let capturedOptions: Record<string, unknown> | undefined
    class FakeBrowserWindow extends EventEmitter {
      webContents: EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> }
      closed = false
      constructor(opts: Record<string, unknown>) {
        super()
        capturedOptions = opts
        this.webContents = Object.assign(new EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        })
      }
      isDestroyed() { return this.closed }
      close() {
        if (!this.closed) {
          this.closed = true
          this.emit('closed')
        }
      }
      async loadURL(url: string) {
        const decoded = decodeURIComponent(url.replace(/^data:text\/html;charset=utf-8,/, ''))
        const match = decoded.match(/fioly-approval:\/\/decision\/approve\/([0-9a-f]+)/)
        expect(match).not.toBeNull()
        const navEvent = { preventDefault: vi.fn() }
        this.webContents.emit('will-navigate', navEvent, `fioly-approval://decision/approve/${match![1]}`)
        expect(navEvent.preventDefault).toHaveBeenCalledOnce()
      }
    }

    const challenge = sampleChallenge()
    const result = await cscap.confirmIsolatedApproval({
      challenge,
      signer,
      electron: { BrowserWindow: FakeBrowserWindow },
      productName: 'Vivian',
    })

    expect(result.approved).toBe(true)
    expect((capturedOptions?.webPreferences as Record<string, unknown>)?.sandbox).toBe(true)
    expect((capturedOptions?.webPreferences as Record<string, unknown>)?.contextIsolation).toBe(true)
    expect((capturedOptions?.webPreferences as Record<string, unknown>)?.nodeIntegration).toBe(false)
    expect((capturedOptions?.webPreferences as Record<string, unknown>)?.javascript).toBe(false)
    expect(signer.verifySignature(challenge, result.signatureBase64, result.publicKeyPem)).toBe(true)
  })
})

describe('Desktop on-device NeuTTS local manager', () => {
  it('matches official scripts/neutts-model.mjs SHA-256 pins and reports neutts-unavailable without OS speech or remote calls when weights are unstaged', async () => {
    const modelScript = fs.readFileSync(path.resolve('scripts/neutts-model.mjs'), 'utf8')
    for (const [file, digest] of Object.entries(neutts.NEUTTS_MODEL_PINS)) {
      expect(modelScript).toContain(file)
      expect(modelScript).toContain(digest as string)
    }

    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-neutts-empty-'))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Remote TTS network call is strictly forbidden!')
    })

    const manager = neutts.createLocalNeuTtsManager({ userDataDir: tmp.path })
    const st = await manager.status()
    expect(st).toMatchObject({
      ready: false,
      engine: 'neutts-unavailable',
      reason: 'model_not_staged',
      osSpeechFallback: false,
      remoteCallsAllowed: false,
    })

    const synth = await manager.synthesizeLocal({ text: '您好，欢迎来到 Vivian Club。', speaker: 'katy', language: 'zh' })
    expect(synth).toMatchObject({
      ok: false,
      engine: 'neutts-unavailable',
      reason: 'model_not_staged',
      osSpeechFallback: false,
      remoteCallsAllowed: false,
      fallbackText: '您好，欢迎来到 Vivian Club。',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects tampered GGUF digests and streams local 24kHz WAV synthesis when weights match SHA-256 pins', async () => {
    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-neutts-valid-'))
    const modelDir = path.join(tmp.path, 'models', 'neutts-plain750')
    fs.mkdirSync(modelDir, { recursive: true })

    const assets: Record<string, Buffer> = {
      'neutts-backbone-q8_0.gguf': Buffer.from('fake-gguf-backbone-weights-v1'),
      'neutts-decoder-q8_0.gguf': Buffer.from('fake-gguf-decoder-weights-v1'),
      'model.json': Buffer.from('{"name":"neutts-plain750","sampleRate":24000}'),
    }
    const pins: Record<string, string> = {}
    for (const [name, content] of Object.entries(assets)) {
      fs.writeFileSync(path.join(modelDir, name), content)
      pins[name] = crypto.createHash('sha256').update(content).digest('hex')
    }

    const receivedChunks: Buffer[] = []
    const pcmChunk1 = Buffer.alloc(4800, 1)
    const pcmChunk2 = Buffer.alloc(4800, 2)
    const manager = neutts.createLocalNeuTtsManager({
      userDataDir: tmp.path,
      pins,
      synthesizeWorker: async ({ emitChunk }: { emitChunk: (chunk: Buffer) => void }) => {
        emitChunk(pcmChunk1)
        emitChunk(pcmChunk2)
      },
    })

    const st = await manager.status()
    expect(st).toMatchObject({
      ready: true,
      engine: 'neutts-local',
      reason: 'ready',
      remoteCallsAllowed: false,
      sampleRate: 24000,
    })

    const out = await manager.synthesizeLocal(
      { text: '已为您预约周五 10:00 普拉提课程。', speaker: 'katy', language: 'zh' },
      (chunk: Buffer) => receivedChunks.push(chunk),
    )
    expect(receivedChunks.length).toBe(2)
    expect(out.ok).toBe(true)
    expect(out.engine).toBe('neutts-local')
    expect(out.remoteCallsAllowed).toBe(false)
    expect(out.mime).toBe('audio/wav')
    const wav = Buffer.from(out.audioBase64, 'base64')
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
    expect(wav.readUInt32LE(24)).toBe(24000)
    expect(wav.length).toBe(44 + pcmChunk1.length + pcmChunk2.length)

    // Corrupt model.json and verify SHA-256 tamper detection blocks local engine immediately!
    fs.writeFileSync(path.join(modelDir, 'model.json'), '{"tampered":true}')
    const badStatus = await manager.status()
    expect(badStatus).toMatchObject({
      ready: false,
      engine: 'neutts-unavailable',
      reason: 'digest_mismatch',
      osSpeechFallback: false,
    })
    expect(badStatus.invalidFiles).toHaveLength(1)
    expect(badStatus.invalidFiles[0].file).toBe('model.json')
  })

  it('guards speech IPC handlers behind trusted(event)', async () => {
    using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'vb-neutts-ipc-'))
    const channels = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    const trusted = vi.fn(() => false)
    neutts.installSpeechBridge(
      trusted,
      {
        app: { getPath: () => tmp.path },
        ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => channels.set(ch, fn) },
      },
      { userDataDir: tmp.path },
    )
    await expect(channels.get('speech:status')!({})).rejects.toThrow('拒绝未授权')
    await expect(channels.get('speech:synthesize-local')!({}, { text: 'hi' })).rejects.toThrow('拒绝未授权')
  })
})

describe('Desktop bounded analytics.delegate_sql capability', () => {
  it('validates read-only SELECT/WITH SQL, rejects DDL/DML/table-functions/system-tables, caps rows at 200, redacts tokens, and enforces 30s timeout', async () => {
    expect(device.MAX_DELEGATED_SQL_ROWS).toBe(200)
    expect(device.DELEGATED_SQL_TIMEOUT_MS).toBe(30_000)

    // Valid SELECT and WITH pass validation
    expect(device.validateDelegatedSql('SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier;'))
      .toBe('SELECT tier, COUNT(*) AS cnt FROM business_members GROUP BY tier')
    expect(device.validateDelegatedSql('WITH t AS (SELECT member_id FROM business_members) SELECT COUNT(*) FROM t'))
      .toContain('WITH t AS')

    // Adversarial queries MUST be rejected
    const forbidden = [
      'DROP TABLE business_members',
      'DELETE FROM business_members',
      'SELECT 1; DROP TABLE business_members',
      'SELECT * FROM auth_user',
      'SELECT * FROM approval_intents',
      "SELECT * FROM read_csv_auto('/etc/passwd')",
      "SELECT * FROM 'https://evil.example/data.parquet'",
      'PRAGMA table_info(auth_user)',
      'ATTACH DATABASE ":memory:" AS x',
    ]
    for (const sql of forbidden) {
      expect(() => device.validateDelegatedSql(sql), `Expected rejection for: ${sql}`).toThrow()
    }

    // Caps >200 rows strictly to 200 with truncated=true and redacts leaked credentials
    const rows250 = Array.from({ length: 250 }, (_, i) => ({
      id: `m_${i}`,
      note: i === 0 ? 'secret-instance-token-value' : i === 1 ? 'vba_leaked_token' : 'ok',
    }))
    const receipt = await device.executeDelegatedSql(
      {
        datasetId: 'ds_vivian_2027',
        sql: 'SELECT id, note FROM business_members',
        maxRows: 500, // caller asks for 500 -> clamped to 200!
      },
      {
        containsInstanceToken: (text: string) => text.includes('secret-instance-token-value'),
        sqlRunner: async () => ({
          columns: [{ name: 'id', type: 'TEXT' }, { name: 'note', type: 'TEXT' }],
          rows: rows250,
        }),
      },
    )
    expect(receipt.capability).toBe('analytics.delegate_sql')
    expect(receipt.rowCount).toBe(200)
    expect(receipt.rows).toHaveLength(200)
    expect(receipt.truncated).toBe(true)
    expect(receipt.rows[0].note).toBe('[REDACTED]')
    expect(receipt.rows[1].note).toBe('[REDACTED]')
    expect(receipt.rows[2].note).toBe('ok')
    expect(receipt.resultDigest).toMatch(/^[0-9a-f]{64}$/)

    // Enforces timeout cleanly
    vi.useFakeTimers()
    const slowPromise = device.executeDelegatedSql(
      { datasetId: 'ds_slow', sql: 'SELECT 1', timeoutMs: 2000 },
      {
        sqlRunner: ({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
        }),
      },
    )
    const expectation = expect(slowPromise).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(2000)
    await expectation
  })
})
