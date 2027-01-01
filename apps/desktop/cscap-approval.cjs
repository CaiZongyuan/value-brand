'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const CSCAP_PROTOCOL_VERSION = 'vb-approve-v1'
const DEFAULT_MODAL_TIMEOUT_MS = 120_000
const APPROVAL_DECISION_SCHEME = 'fioly-approval://decision/'
const KEY_FILENAME = 'cscap-p256-key.bin'

function requireNonEmptyString(value, field, maxLen = 512) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid CSCAP field "${field}": expected string`)
  }
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || trimmed.includes('\0') || trimmed.includes('|')) {
    throw new Error(`Invalid CSCAP field "${field}"`)
  }
  return trimmed
}

/**
 * Canonical CSCAP signing message matching `crates/control-plane/src/business/cscap.rs`:
 * `"vb-approve-v1|" || instanceId || "|" || approvalId || "|" || actorId || "|" || planDigest || "|" || baseStateHash || "|" || serverNonce`
 *
 * ECDSA P-256 signs the UTF-8 bytes of this string with SHA-256 inside ECDSA (`crypto.sign('sha256', ...)`).
 */
function buildCscapChallengeMessage(challenge) {
  if (!challenge || typeof challenge !== 'object') {
    throw new Error('CSCAP challenge object is required')
  }
  const instanceId = requireNonEmptyString(challenge.instanceId, 'instanceId', 256)
  const approvalId = requireNonEmptyString(challenge.approvalId, 'approvalId', 256)
  const actorId = requireNonEmptyString(challenge.actorId, 'actorId', 256)
  const planDigest = requireNonEmptyString(challenge.planDigest, 'planDigest', 256)
  const baseStateHash = requireNonEmptyString(challenge.baseStateHash, 'baseStateHash', 256)
  const serverNonce = requireNonEmptyString(challenge.serverNonce, 'serverNonce', 512)
  return `${CSCAP_PROTOCOL_VERSION}|${instanceId}|${approvalId}|${actorId}|${planDigest}|${baseStateHash}|${serverNonce}`
}

/**
 * Computes the SHA-256 hex digest of the canonical CSCAP signing message
 * (matches `challenge_digest` in `crates/control-plane/src/business/cscap.rs`).
 */
function computeCscapDigest(challenge) {
  const message = typeof challenge === 'string' ? challenge : buildCscapChallengeMessage(challenge)
  return crypto.createHash('sha256').update(message, 'utf8').digest('hex')
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;')
}

function computeSec1UncompressedFingerprint(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' })
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('Expected ECDSA P-256 public key')
  }
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  if (x.length !== 32 || y.length !== 32) {
    throw new Error('Unexpected P-256 coordinate length')
  }
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y])
  return crypto.createHash('sha256').update(uncompressed).digest('hex')
}

function formatDiffRows(preview) {
  if (!preview || typeof preview !== 'object') return []
  if (Array.isArray(preview.diffRows)) {
    return preview.diffRows.slice(0, 40).map(row => ({
      field: String(row?.field ?? ''),
      before: row?.before === undefined ? '—' : typeof row.before === 'string' ? row.before : JSON.stringify(row.before),
      after: row?.after === undefined ? '—' : typeof row.after === 'string' ? row.after : JSON.stringify(row.after),
    }))
  }
  const diff = preview.diff && typeof preview.diff === 'object' ? preview.diff : preview
  const rows = []
  for (const [key, value] of Object.entries(diff)) {
    if (rows.length >= 40) break
    if (value && typeof value === 'object' && ('before' in value || 'after' in value)) {
      rows.push({
        field: key,
        before: value.before === undefined ? '—' : JSON.stringify(value.before),
        after: value.after === undefined ? '—' : JSON.stringify(value.after),
      })
    } else {
      rows.push({
        field: key,
        before: '—',
        after: typeof value === 'string' ? value : JSON.stringify(value),
      })
    }
  }
  return rows
}

/**
 * Renders a completely self-contained, zero-script, CSP-locked HTML confirmation dialog
 * strictly from server-computed `canonicalPlan`, `preview`/diff, and `spokenSummary`.
 * Completely isolated from the main renderer DOM and `@ui-sdk` agent tree.
 */
function buildCscapApprovalHtml(challenge, modalToken, options = {}) {
  if (!challenge || typeof challenge !== 'object') {
    throw new Error('CSCAP challenge is required to build approval dialog HTML')
  }
  const token = requireNonEmptyString(modalToken, 'modalToken', 128)
  const productName = escapeHtml(options.productName || 'Fioly')
  const commandId = escapeHtml(challenge.commandId || 'unknown.command')
  const riskTier = escapeHtml(challenge.riskTier || 'R2')
  const approvalId = escapeHtml(challenge.approvalId || '')
  const actorId = escapeHtml(challenge.actorId || '')
  const instanceId = escapeHtml(challenge.instanceId || '')
  const planDigest = escapeHtml(challenge.planDigest || '')
  const baseStateHash = escapeHtml(challenge.baseStateHash || '')
  const spokenSummary = escapeHtml(challenge.spokenSummary || '请核对下方服务端固化的变更计划后再确认签名。')
  const isR3 = String(challenge.riskTier || '').toUpperCase() === 'R3'
  const expiresText = typeof challenge.expiresAt === 'number' && Number.isFinite(challenge.expiresAt)
    ? escapeHtml(new Date(challenge.expiresAt).toISOString())
    : '—'
  const canonicalPlanText = escapeHtml(JSON.stringify(challenge.canonicalPlan ?? {}, null, 2))
  const diffRows = formatDiffRows(challenge.preview ?? challenge.diff)

  const diffHtml = diffRows.length
    ? `<table class="diff-table">
        <thead><tr><th>字段 / Field</th><th>变更前 / Before</th><th>变更后 / After</th></tr></thead>
        <tbody>${diffRows.map(row =>
          `<tr><td><code>${escapeHtml(row.field)}</code></td><td>${escapeHtml(row.before)}</td><td>${escapeHtml(row.after)}</td></tr>`,
        ).join('')}</tbody>
      </table>`
    : '<p class="muted">无结构化差异明细，请核对下方服务端完整固化计划。</p>'

  const approveHref = `${APPROVAL_DECISION_SCHEME}approve/${encodeURIComponent(token)}`
  const rejectHref = `${APPROVAL_DECISION_SCHEME}reject/${encodeURIComponent(token)}`

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'" />
<title>${productName} · CSCAP 安全审批确认</title>
<style>
  :root {
    --air-paper: #FAFBFD;
    --air-cloud: #F2F4F8;
    --air-ink: #1B2130;
    --air-ink-2: #586074;
    --air-ink-3: #9198A9;
    --air-sky-600: #3F7BE0;
    --air-sky-500: #5B95F2;
    --air-sky-100: #E6F0FE;
    --air-pollen: #F2B53A;
    --air-rose: #E66A78;
    --air-danger-bg: #FCE9EC;
    --air-danger-ink: #B93E4E;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
    background: linear-gradient(180deg, #E9F0F5 0%, var(--air-paper) 34%);
    color: var(--air-ink);
    line-height: 1.55;
  }
  .shell {
    max-width: 560px;
    margin: 0 auto;
    background: rgba(255, 255, 255, 0.92);
    border: 1px solid rgba(27, 33, 48, 0.08);
    border-radius: 24px;
    padding: 20px 22px;
    box-shadow: 0 14px 36px -14px rgba(52, 74, 128, 0.22);
  }
  .badge-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
  }
  .isolation-pill {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 500;
    background: var(--air-sky-100);
    color: var(--air-sky-600);
  }
  .risk-pill {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: ${isR3 ? 'var(--air-danger-bg)' : '#FEF6E4'};
    color: ${isR3 ? 'var(--air-danger-ink)' : '#8A5A00'};
  }
  h1 {
    margin: 0 0 6px 0;
    font-size: 20px;
    font-weight: 500;
  }
  .summary {
    margin: 0 0 14px 0;
    padding: 12px 14px;
    border-radius: 16px;
    background: var(--air-cloud);
    font-size: 14px;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
    margin-bottom: 14px;
    font-size: 12px;
    color: var(--air-ink-2);
  }
  .meta-grid code {
    display: block;
    margin-top: 2px;
    color: var(--air-ink);
    word-break: break-all;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
  }
  h2 {
    margin: 14px 0 8px 0;
    font-size: 13px;
    font-weight: 500;
    color: var(--air-ink-2);
  }
  .diff-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    margin-bottom: 12px;
  }
  .diff-table th, .diff-table td {
    text-align: left;
    padding: 6px 8px;
    border-bottom: 1px solid rgba(27, 33, 48, 0.08);
    vertical-align: top;
    word-break: break-word;
  }
  .diff-table th {
    color: var(--air-ink-2);
    font-weight: 500;
  }
  pre {
    margin: 0 0 16px 0;
    padding: 12px;
    max-height: 180px;
    overflow: auto;
    border-radius: 14px;
    background: var(--air-cloud);
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .muted { font-size: 12px; color: var(--air-ink-3); }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 16px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0 20px;
    border-radius: 999px;
    text-decoration: none;
    font-size: 14px;
    font-weight: 500;
  }
  .btn-cancel {
    background: var(--air-cloud);
    color: var(--air-ink);
    border: 1px solid rgba(27, 33, 48, 0.08);
  }
  .btn-approve {
    background: ${isR3 ? 'linear-gradient(180deg, #EC7C89 0%, #D95364 100%)' : 'linear-gradient(180deg, #EAF2FF 0%, #D9E7FD 100%)'};
    color: ${isR3 ? '#FFFFFF' : '#2A5FC2'};
    border: 1px solid ${isR3 ? 'rgba(185, 62, 78, 0.35)' : 'rgba(63, 123, 224, 0.25)'};
  }
</style>
</head>
<body>
  <main class="shell" data-cscap-isolated="true">
    <div class="badge-row">
      <span class="isolation-pill">隔离宿主安全弹窗 · 独立于渲染进程与 Agent</span>
      <span class="risk-pill">风险等级 ${riskTier}</span>
    </div>
    <h1>高风险操作人工确认：${commandId}</h1>
    <div class="summary">${spokenSummary}</div>
    <div class="meta-grid">
      <div>审批单号 / Approval ID<code>${approvalId}</code></div>
      <div>有效期至 / Expires At<code>${expiresText}</code></div>
      <div>实例 / Instance<code>${instanceId}</code></div>
      <div>确认人 / Actor<code>${actorId}</code></div>
      <div>计划摘要 / Plan Digest<code>${planDigest}</code></div>
      <div>状态基线 / Base State<code>${baseStateHash}</code></div>
    </div>
    <h2>服务端计算差异 / Server-Computed Diff</h2>
    ${diffHtml}
    <h2>服务端固化计划 / Canonical Plan (Immutable)</h2>
    <pre>${canonicalPlanText}</pre>
    <div class="actions">
      <a class="btn btn-cancel" href="${rejectHref}">取消 / Cancel</a>
      <a class="btn btn-approve" href="${approveHref}">确认并 P-256 签名 / Confirm &amp; Sign</a>
    </div>
  </main>
</body>
</html>`
}

async function assertSafeStorageAvailable(safeStorage) {
  if (!safeStorage) {
    throw new Error('系统安全存储不可用')
  }
  if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
    const ok = await safeStorage.isAsyncEncryptionAvailable()
    if (!ok) throw new Error('系统安全存储不可用')
  } else if (typeof safeStorage.isEncryptionAvailable === 'function') {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用')
  } else {
    throw new Error('系统安全存储不可用')
  }
  if (
    process.platform === 'linux' &&
    typeof safeStorage.getSelectedStorageBackend === 'function' &&
    safeStorage.getSelectedStorageBackend() === 'basic_text'
  ) {
    throw new Error('系统安全存储不可用')
  }
}

async function encryptSecret(safeStorage, plaintext) {
  await assertSafeStorageAvailable(safeStorage)
  if (typeof safeStorage.encryptStringAsync === 'function') {
    return safeStorage.encryptStringAsync(plaintext)
  }
  return safeStorage.encryptString(plaintext)
}

async function decryptSecret(safeStorage, ciphertext) {
  await assertSafeStorageAvailable(safeStorage)
  if (typeof safeStorage.decryptStringAsync === 'function') {
    const output = await safeStorage.decryptStringAsync(ciphertext)
    return typeof output === 'string' ? output : output.result
  }
  return safeStorage.decryptString(ciphertext)
}

/**
 * Creates a main-process-only ECDSA P-256 CSCAP device signer backed by Electron `safeStorage`
 * and `0o600` key storage strictly inside `userDataDir`.
 * Private keys NEVER leave this closure or enter any renderer process.
 */
function createDesktopCscapSigner({ userDataDir, safeStorage, deviceLabel = 'Fioly Desktop', now = () => Date.now() }) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw new Error('userDataDir is required for CSCAP signer')
  }
  const keyFile = path.join(userDataDir, KEY_FILENAME)
  let cached = null
  let pendingLoad = null

  async function loadOrCreateKeyPair() {
    if (cached) return cached
    if (pendingLoad) return pendingLoad

    pendingLoad = (async () => {
      fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
      let privateKey
      let publicKey

      if (fs.existsSync(keyFile)) {
        const encrypted = fs.readFileSync(keyFile)
        const pem = await decryptSecret(safeStorage, encrypted)
        privateKey = crypto.createPrivateKey({ key: pem, format: 'pem' })
        publicKey = crypto.createPublicKey(privateKey)
      } else {
        const generated = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        privateKey = generated.privateKey
        publicKey = generated.publicKey
        const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
        const encrypted = await encryptSecret(safeStorage, pkcs8Pem)
        const tmpFile = `${keyFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
        try {
          fs.writeFileSync(tmpFile, encrypted, { mode: 0o600 })
          try { fs.chmodSync(tmpFile, 0o600) } catch {}
          fs.renameSync(tmpFile, keyFile)
        } finally {
          fs.rmSync(tmpFile, { force: true })
        }
      }

      const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
      const fingerprintSha256 = computeSec1UncompressedFingerprint(publicKey)
      const keyId = `dsk_${fingerprintSha256.slice(0, 16)}`
      cached = { privateKey, publicKey, publicKeyPem, fingerprintSha256, keyId }
      return cached
    })()

    try {
      return await pendingLoad
    } finally {
      pendingLoad = null
    }
  }

  async function getPublicKeyInfo() {
    const pair = await loadOrCreateKeyPair()
    return {
      keyId: pair.keyId,
      publicKeyPem: pair.publicKeyPem,
      fingerprintSha256: pair.fingerprintSha256,
      algorithm: 'ECDSA-P256-SHA256',
      deviceLabel,
    }
  }

  async function signChallenge(challenge) {
    const currentNow = now()
    if (typeof challenge?.expiresAt === 'number' && challenge.expiresAt <= currentNow) {
      throw new Error('审批单已过期，拒绝签名')
    }
    const challengeMessage = buildCscapChallengeMessage(challenge)
    const challengeDigest = computeCscapDigest(challengeMessage)
    const pair = await loadOrCreateKeyPair()
    const payload = Buffer.from(challengeMessage, 'utf8')
    const derSig = crypto.sign('sha256', payload, pair.privateKey)
    const rawSig = crypto.sign('sha256', payload, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' })

    return {
      keyId: pair.keyId,
      publicKeyPem: pair.publicKeyPem,
      fingerprintSha256: pair.fingerprintSha256,
      signatureBase64: derSig.toString('base64'),
      signatureRawBase64: rawSig.toString('base64'),
      challengeMessage,
      challengeDigest,
      signedAt: currentNow,
    }
  }

  function verifySignature(challenge, signatureBase64, publicKeyPem) {
    const challengeMessage = typeof challenge === 'string' ? challenge : buildCscapChallengeMessage(challenge)
    const signature = Buffer.from(signatureBase64, 'base64')
    const keyPem = publicKeyPem || cached?.publicKeyPem
    if (!keyPem) throw new Error('Public key PEM is required for verification')
    return crypto.verify('sha256', Buffer.from(challengeMessage, 'utf8'), keyPem, signature)
  }

  return {
    keyFile,
    getPublicKeyInfo,
    signChallenge,
    verifySignature,
  }
}

function openElectronApprovalModal({ electron, parentWindow, html, modalToken, timeoutMs, title }) {
  const { BrowserWindow } = electron
  const approveUrl = `${APPROVAL_DECISION_SCHEME}approve/${encodeURIComponent(modalToken)}`
  const rejectUrl = `${APPROVAL_DECISION_SCHEME}reject/${encodeURIComponent(modalToken)}`

  return new Promise(resolve => {
    let settled = false
    let timer = null

    const modal = new BrowserWindow({
      parent: parentWindow && !parentWindow.isDestroyed?.() ? parentWindow : undefined,
      modal: true,
      show: true,
      width: 580,
      height: 680,
      minWidth: 460,
      minHeight: 520,
      resizable: true,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: title || 'CSCAP 安全审批确认',
      backgroundColor: '#FAFBFD',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        javascript: false,
        devTools: false,
        spellcheck: false,
      },
    })

    function finish(result) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (!modal.isDestroyed?.()) {
        try { modal.close() } catch {}
      }
      resolve(result)
    }

    const contents = modal.webContents
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    contents.on?.('will-attach-webview', event => event.preventDefault())
    contents.on('will-navigate', (event, url) => {
      event.preventDefault()
      if (url === approveUrl) {
        finish({ approved: true })
      } else if (url === rejectUrl) {
        finish({ approved: false, reason: 'cancelled' })
      } else {
        finish({ approved: false, reason: 'blocked_navigation' })
      }
    })
    modal.on('closed', () => finish({ approved: false, reason: 'closed' }))

    timer = setTimeout(() => finish({ approved: false, reason: 'expired' }), Math.max(1000, timeoutMs))
    timer.unref?.()

    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
    Promise.resolve(modal.loadURL(dataUrl)).catch(() => finish({ approved: false, reason: 'load_failed' }))
  })
}

async function confirmIsolatedApproval({
  challenge,
  signer,
  electron,
  parentWindow,
  productName,
  presentModal,
  now = () => Date.now(),
}) {
  // Validate canonical challenge shape upfront before rendering any UI.
  buildCscapChallengeMessage(challenge)

  const currentNow = now()
  if (typeof challenge.expiresAt === 'number' && challenge.expiresAt <= currentNow) {
    return { approved: false, reason: 'expired' }
  }

  const remainingMs = typeof challenge.expiresAt === 'number'
    ? Math.min(DEFAULT_MODAL_TIMEOUT_MS, Math.max(1000, challenge.expiresAt - currentNow))
    : DEFAULT_MODAL_TIMEOUT_MS

  const modalToken = crypto.randomBytes(24).toString('hex')
  const html = buildCscapApprovalHtml(challenge, modalToken, { productName })

  const decision = typeof presentModal === 'function'
    ? await presentModal({ challenge, html, modalToken, timeoutMs: remainingMs })
    : await openElectronApprovalModal({
        electron,
        parentWindow,
        html,
        modalToken,
        timeoutMs: remainingMs,
        title: `${productName || 'Fioly'} · CSCAP 安全审批`,
      })

  if (!decision || decision.approved !== true) {
    return { approved: false, reason: decision?.reason || 'cancelled' }
  }

  if (typeof challenge.expiresAt === 'number' && challenge.expiresAt <= now()) {
    return { approved: false, reason: 'expired' }
  }

  const signed = await signer.signChallenge(challenge)
  return {
    approved: true,
    keyId: signed.keyId,
    publicKeyPem: signed.publicKeyPem,
    fingerprintSha256: signed.fingerprintSha256,
    signatureBase64: signed.signatureBase64,
    signatureRawBase64: signed.signatureRawBase64,
    challengeDigest: signed.challengeDigest,
    signedAt: signed.signedAt,
  }
}

function installCscapBridge(trusted, electron = require('electron'), options = {}) {
  const { app, ipcMain, safeStorage } = electron
  const userDataDir = options.userDataDir || app.getPath('userData')
  const getMainWindow = typeof options.getMainWindow === 'function' ? options.getMainWindow : () => null
  const signer = options.signer || createDesktopCscapSigner({
    userDataDir,
    safeStorage,
    deviceLabel: options.deviceLabel || `${options.productName || 'Fioly'} Desktop (${process.platform})`,
    now: options.now,
  })

  let activeApproval = false

  ipcMain.handle('approval:get-public-key', async event => {
    if (!trusted(event)) throw new Error('拒绝未授权的审批密钥请求')
    return signer.getPublicKeyInfo()
  })

  ipcMain.handle('approval:confirm-isolated', async (event, challenge) => {
    if (!trusted(event)) throw new Error('拒绝未授权的审批确认请求')
    if (activeApproval) {
      return { approved: false, reason: 'approval_in_progress' }
    }
    const parentWindow = getMainWindow()
    if (parentWindow && (parentWindow.isDestroyed?.() || parentWindow.isMinimized?.())) {
      return { approved: false, reason: 'window_not_active' }
    }
    activeApproval = true
    try {
      return await confirmIsolatedApproval({
        challenge,
        signer,
        electron,
        parentWindow,
        productName: options.productName,
        presentModal: options.presentModal,
        now: options.now,
      })
    } finally {
      activeApproval = false
    }
  })

  return { signer }
}

module.exports = {
  CSCAP_PROTOCOL_VERSION,
  APPROVAL_DECISION_SCHEME,
  buildCscapChallengeMessage,
  computeCscapDigest,
  escapeHtml,
  buildCscapApprovalHtml,
  createDesktopCscapSigner,
  confirmIsolatedApproval,
  installCscapBridge,
}
