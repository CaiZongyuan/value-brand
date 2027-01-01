const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { createNetwork } = require('./device-fetch.cjs')

const timeoutMs = 180_000
const MAX_DELEGATED_SQL_ROWS = 200
const DELEGATED_SQL_TIMEOUT_MS = 30_000
const MAX_DELEGATED_SQL_CHARS = 16_384
const SAFE_DATASET_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/
const FORBIDDEN_SQL_KEYWORDS_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|COPY|EXPORT|IMPORT|CALL|LOAD|INSTALL|SET|RESET|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|EXEC|EXECUTE)\b/i
const FORBIDDEN_SQL_FUNCTIONS_RE = /\b(read_csv|read_csv_auto|read_parquet|read_json|read_json_auto|read_text|read_blob|glob|httpfs|duckdb_secrets|duckdb_settings|duckdb_databases|duckdb_extensions|postgres_scan|sqlite_scan|parquet_scan|iceberg_scan|delta_scan|load_extension)\b/i
const FORBIDDEN_SQL_TABLES_RE = /\b(auth_user|auth_session|auth_agent_tokens|auth_approval_keys|approval_intents|salami_rate_buckets|sqlite_master|sqlite_schema|sqlite_temp_master|business_audit_log|command_receipts|chat_messages|chat_rooms)\b/i
const FORBIDDEN_SQL_URI_RE = /\b(https?|file|s3|gs|az|abfs):\/\//i
let current

function stripSqlCommentsAndLiterals(rawSql) {
  let out = ''
  let i = 0
  const len = rawSql.length
  while (i < len) {
    const ch = rawSql[i]
    const next = rawSql[i + 1]
    // Single-line comment
    if (ch === '-' && next === '-') {
      i += 2
      while (i < len && rawSql[i] !== '\n') i++
      out += ' '
      continue
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(rawSql[i] === '*' && rawSql[i + 1] === '/')) i++
      if (i >= len) throw new Error('SQL 包含未闭合的注释块')
      i += 2
      out += ' '
      continue
    }
    // Single-quoted string literal -> inspect for URI injection inside strings, then mask
    if (ch === "'") {
      let literal = ''
      i++
      while (i < len) {
        if (rawSql[i] === "'" && rawSql[i + 1] === "'") {
          literal += "'"
          i += 2
          continue
        }
        if (rawSql[i] === "'") {
          i++
          break
        }
        literal += rawSql[i++]
      }
      if (FORBIDDEN_SQL_URI_RE.test(literal)) {
        throw new Error('SQL 禁止访问外部 URI 或本地文件路径')
      }
      out += "''"
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Validates that a delegated analytics SQL query is a single read-only `SELECT` or `WITH` statement
 * with zero write/DDL keywords, zero external table functions, and zero protected system tables.
 */
function validateDelegatedSql(sql) {
  if (typeof sql !== 'string') throw new Error('SQL 语句必须是字符串')
  if (sql.includes('\0')) throw new Error('SQL 包含非法空字节')
  const trimmed = sql.trim()
  if (!trimmed || trimmed.length > MAX_DELEGATED_SQL_CHARS) {
    throw new Error('SQL 语句不能为空且长度不能超过 16384 字符')
  }
  const stripped = stripSqlCommentsAndLiterals(trimmed).trim()
  const withoutTrailingSemicolon = stripped.endsWith(';') ? stripped.slice(0, -1).trim() : stripped
  if (!withoutTrailingSemicolon) throw new Error('SQL 语句不能为空')
  if (withoutTrailingSemicolon.includes(';')) {
    throw new Error('委派分析仅允许单条只读 SQL 语句，禁止多语句拼接')
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutTrailingSemicolon)) {
    throw new Error('委派分析仅允许只读 SELECT 或 WITH 查询')
  }
  if (FORBIDDEN_SQL_KEYWORDS_RE.test(withoutTrailingSemicolon)) {
    throw new Error('SQL 包含禁止的写入或配置关键字')
  }
  if (FORBIDDEN_SQL_FUNCTIONS_RE.test(withoutTrailingSemicolon)) {
    throw new Error('SQL 包含禁止的外部表函数或系统函数')
  }
  if (FORBIDDEN_SQL_TABLES_RE.test(withoutTrailingSemicolon)) {
    throw new Error('SQL 禁止访问受保护的系统表或凭据表')
  }
  return trimmed.endsWith(';') ? trimmed.slice(0, -1).trim() : trimmed
}

function sanitizeCellValue(value, containsInstanceToken) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (typeof containsInstanceToken === 'function' && containsInstanceToken(text)) {
    return '[REDACTED]'
  }
  if (text.includes('vba_') || text.includes('BEGIN PRIVATE KEY') || text.includes('Bearer ')) {
    return '[REDACTED]'
  }
  return text.length > 4096 ? `${text.slice(0, 4096)}…` : text
}

/**
 * Bounded `analytics.delegate_sql` capability handler allowing an authenticated Mobile device
 * to delegate heavy read-only SQL over an authorized `datasetId` to an online Desktop.
 * Strictly enforces: single-statement SELECT/WITH, `<= 200` rows, `<= 30s` timeout, sanitized receipt.
 */
async function executeDelegatedSql(request, options = {}) {
  if (!request || typeof request !== 'object') {
    throw new Error('无效的委派 SQL 请求')
  }
  const datasetId = typeof request.datasetId === 'string' ? request.datasetId.trim() : ''
  if (!SAFE_DATASET_ID_RE.test(datasetId)) {
    throw new Error('datasetId 格式无效')
  }
  const cleanedSql = validateDelegatedSql(request.sql)
  const requestedRows = Number.isInteger(request.maxRows) ? request.maxRows : MAX_DELEGATED_SQL_ROWS
  const maxRows = Math.max(1, Math.min(MAX_DELEGATED_SQL_ROWS, requestedRows))
  const requestedTimeout = Number.isInteger(request.timeoutMs) ? request.timeoutMs : DELEGATED_SQL_TIMEOUT_MS
  const effectiveTimeoutMs = Math.max(1000, Math.min(DELEGATED_SQL_TIMEOUT_MS, requestedTimeout))
  const requestId = typeof request.requestId === 'string' && request.requestId.trim()
    ? request.requestId.trim().slice(0, 128)
    : `dsql_${crypto.randomUUID()}`

  const sqlRunner = options.sqlRunner
  if (typeof sqlRunner !== 'function') {
    throw new Error('本机分析执行引擎尚未就绪，请先打开经营分析工作台')
  }

  const controller = new AbortController()
  const parentSignal = options.signal
  const onParentAbort = () => controller.abort(parentSignal.reason || new Error('设备会话已中断'))
  if (parentSignal) {
    if (parentSignal.aborted) throw parentSignal.reason || new Error('设备会话已中断')
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  const startedAt = Date.now()
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`委派 SQL 执行超时（超过 ${effectiveTimeoutMs}ms）`)
      controller.abort(err)
      reject(err)
    }, effectiveTimeoutMs)
    timer.unref?.()
  })

  try {
    const rawResult = await Promise.race([
      Promise.resolve(sqlRunner({
        datasetId,
        sql: cleanedSql,
        maxRows,
        signal: controller.signal,
      })),
      timeoutPromise,
    ])
    const rawColumns = Array.isArray(rawResult?.columns) ? rawResult.columns : []
    const columns = rawColumns.slice(0, 64).map(col =>
      typeof col === 'string'
        ? { name: col.slice(0, 128), type: 'TEXT' }
        : { name: String(col?.name ?? '').slice(0, 128), type: String(col?.type ?? 'TEXT').slice(0, 64) },
    )
    const rawRows = Array.isArray(rawResult?.rows) ? rawResult.rows : []
    const truncated = rawRows.length > maxRows || Boolean(rawResult?.truncated)
    const boundedRows = rawRows.slice(0, maxRows).map(row => {
      if (!row || typeof row !== 'object') return {}
      const cleanRow = {}
      for (const [k, v] of Object.entries(row)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        cleanRow[k.slice(0, 128)] = sanitizeCellValue(v, options.containsInstanceToken)
      }
      return cleanRow
    })

    const elapsedMs = Math.max(0, Date.now() - startedAt)
    const receiptId = `rcpt_sql_${crypto.randomUUID().replace(/-/g, '')}`
    const resultDigest = crypto
      .createHash('sha256')
      .update(JSON.stringify({ datasetId, sql: cleanedSql, columns, rows: boundedRows, truncated }))
      .digest('hex')

    return {
      capability: 'analytics.delegate_sql',
      receiptId,
      requestId,
      datasetId,
      status: 'completed',
      sql: cleanedSql,
      columns,
      rows: boundedRows,
      rowCount: boundedRows.length,
      truncated,
      elapsedMs,
      resultDigest,
      executedAt: Date.now(),
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
  }
}

function start(state, utilityProcess, key, job) {
  if (state.attempt) throw new Error('本机正在执行任务')
  const { runId, prompt, tools } = job
  if (typeof key !== 'string' || !key || typeof runId !== 'string' || typeof prompt !== 'string' || !Array.isArray(tools)) {
    throw new Error('设备任务格式无效')
  }
  const portable = path.join(__dirname, 'device-worker.cjs')
  const entry = fs.existsSync(portable) ? portable : path.join(__dirname, 'out', 'device-worker.cjs')
  if (!fs.existsSync(entry)) throw new Error('未安装本机执行器')
  const child = utilityProcess.fork(entry, [], {
    serviceName: 'Device worker', stdio: 'ignore',
    env: { NODE_ENV: 'production' }, execArgv: ['--max-old-space-size=256'],
  })
  const { promise, resolve } = Promise.withResolvers()
  const attempt = { key, send, cancel: () => stop('本机执行已停止') }
  state.attempt = attempt
  const watchdog = setTimeout(() => stop('本机执行超时'), timeoutMs)
  let grace

  function finish(result) {
    if (state.attempt !== attempt) return
    state.attempt = null
    clearTimeout(watchdog)
    if (result.type === 'failed') cancelAccess(state)
    resolve(result)
  }

  function stop(message) {
    if (state.attempt !== attempt) return
    finish({ type: 'failed', message })
    // Give Pi a chance to abort and close SQLite. A blocked loop cannot prevent termination.
    grace = setTimeout(() => child.kill(), 500)
    if (child.pid) send({ type: 'cancel' })
  }

  function send(command) {
    try {
      child.postMessage(command)
    } catch {
      finish({ type: 'failed', message: '本机执行器通信中断' })
      child.kill()
    }
  }

  child.once('spawn', () => {
    if (state.attempt !== attempt) return child.kill()
    send({ type: 'start', job: { runId, prompt, tools } })
  })
  child.on('message', event => {
    if (event.type === 'complete' || event.type === 'failed') {
      finish(event)
      child.kill()
    } else if (state.attempt === attempt) {
      try {
        state.sender.mainFrame.send('device:event', key, event)
      } catch {
        attempt.cancel()
      }
    }
  })
  child.once('error', () => stop('本机执行器异常'))
  child.once('exit', () => {
    clearTimeout(grace)
    finish({ type: 'failed', message: '本机执行器已退出' })
  })
  return promise
}

function cancelAccess(state) {
  state.network.clear()
  state.access.abort()
  state.access = new AbortController()
}

function interrupt() {
  if (!current) return
  if (current.attempt) current.attempt.cancel()
  else cancelAccess(current)
}

function navigate({ isMainFrame, isSameDocument }) {
  if (isMainFrame && !isSameDocument) clearDeviceSession()
}

function clearDeviceSession() {
  if (!current) return
  interrupt()
  const { sender, window } = current
  sender.off('did-start-navigation', navigate)
  sender.off('render-process-gone', clearDeviceSession)
  sender.off('destroyed', clearDeviceSession)
  window.off('hide', interrupt)
  window.off('minimize', interrupt)
  current.folder = null
  current = undefined
}

function installDeviceBridge(trusted, electron = require('electron'), containsInstanceToken, options = {}) {
  const { app, BrowserWindow, ipcMain, powerMonitor, session, utilityProcess, dialog } = electron
  session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(__dirname, 'device-preload.cjs'), matches: ['app://localhost/index.html'],
  })
  app.on('before-quit', clearDeviceSession)
  let locked = false
  let suspended = false
  powerMonitor.on('lock-screen', () => {
    locked = true
    interrupt()
  })
  powerMonitor.on('unlock-screen', () => { locked = false })
  powerMonitor.on('suspend', () => {
    suspended = true
    interrupt()
  })
  powerMonitor.on('resume', () => { suspended = false })

  function handle(channel, operation) {
    ipcMain.handle('device:' + channel, (event, ...args) => {
      if (!trusted(event)) throw new Error('拒绝未授权的设备请求')
      const { sender } = event
      if (current?.sender !== sender) {
        clearDeviceSession()
        const window = BrowserWindow.fromWebContents(sender)
        if (!window) throw new Error('无法访问当前窗口')
        current = {
          sender, window, access: new AbortController(), folder: null, attempt: null,
          network: createNetwork(containsInstanceToken),
        }
        sender.on('did-start-navigation', navigate)
        sender.on('render-process-gone', clearDeviceSession)
        sender.on('destroyed', clearDeviceSession)
        window.on('hide', interrupt)
        window.on('minimize', interrupt)
      }
      const { window } = current
      if (channel !== 'forget-folder' && (locked || suspended || !window.isVisible() || window.isMinimized())) {
        throw new Error('请在前台使用设备')
      }
      return operation(current, ...args)
    })
  }

  handle('fetch', (state, key, input) => state.network.fetch(key, input))
  handle('cancel-fetch', (state, key) => state.network.cancel(key))
  handle('command', (state, key, command) => {
    if (command.type === 'start') return start(state, utilityProcess, key, command.job)
    if (!state.attempt || state.attempt.key !== key) return
    if (command.type === 'cancel') state.attempt.cancel()
    if (command.type === 'reply' || command.type === 'error') state.attempt.send(command)
  })
  handle('choose-folder', async state => {
    if (state.choosing) throw new Error('正在选择文件夹')
    const { signal } = state.access
    state.choosing = true
    try {
      const result = await dialog.showOpenDialog(state.window, { properties: ['openDirectory', 'noResolveAliases'] })
      signal.throwIfAborted()
      if (result.canceled || !result.filePaths.length) return null
      const folder = await require('./device-files.cjs').authorize(result.filePaths[0])
      signal.throwIfAborted()
      if (state.folder) interrupt()
      state.folder = folder
      return path.basename(folder.path)
    } finally {
      state.choosing = false
    }
  })
  handle('forget-folder', state => {
    state.folder = null
    interrupt()
  })
  handle('list-folder', state => require('./device-files.cjs').list(state.folder, state.access.signal))
  handle('read-file', (state, name) => require('./device-files.cjs').read(state.folder, name, state.access.signal))
  handle('delegate-sql', (state, request) =>
    executeDelegatedSql(request, {
      sqlRunner: options.sqlRunner,
      containsInstanceToken,
      signal: state.access.signal,
    }),
  )
}

module.exports = {
  installDeviceBridge,
  clearDeviceSession,
  MAX_DELEGATED_SQL_ROWS,
  DELEGATED_SQL_TIMEOUT_MS,
  validateDelegatedSql,
  executeDelegatedSql,
}
