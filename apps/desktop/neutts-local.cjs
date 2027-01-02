'use strict'

const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const NEUTTS_SAMPLE_RATE = 24_000
const NEUTTS_MAX_TEXT_CHARS = 2_000
const NEUTTS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const NEUTTS_TIMEOUT_MS = 30_000
const SAFE_SPEAKER_RE = /^[a-z0-9_-]{1,64}$/i

// Pinned SHA-256 digests matching `scripts/neutts-model.mjs` (neutts-plain750 v1.0.0 + Mini 1 Q8 decoder).
const NEUTTS_MODEL_PINS = Object.freeze({
  'neutts-backbone-q8_0.gguf': '518f43ae5dafd2a5b2cc0ecba40d364ff6bfc1c12bd587309d624ee716961a98',
  'neutts-decoder-q8_0.gguf': '3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d',
  'model.json': '4c0498a7e4e83a781898bc0af440c2a6a15916e6c8e63e9bce6a759460e2c920',
  'neutts-voice-encoder-q8_0.gguf': '716fae94ff76eabd4dca162e6b07f37f4c8b020478bf67ee84dc0b7f9a7a4f08',
})

const NEUTTS_REQUIRED_FILES = Object.freeze([
  'neutts-backbone-q8_0.gguf',
  'neutts-decoder-q8_0.gguf',
  'model.json',
])

function verifyFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function encodePcm16ToWav(pcmBuffer, sampleRate = NEUTTS_SAMPLE_RATE, channels = 1) {
  const byteRate = sampleRate * channels * 2
  const blockAlign = channels * 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcmBuffer.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20)  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(16, 34) // BitsPerSample
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcmBuffer.length, 40)
  return Buffer.concat([header, pcmBuffer])
}

function candidateModelDirs(options = {}) {
  const dirs = []
  if (options.modelDir) dirs.push(path.resolve(options.modelDir))
  if (process.env.VALUE_BRAND_NEUTTS_MODEL_DIR) {
    dirs.push(path.resolve(process.env.VALUE_BRAND_NEUTTS_MODEL_DIR))
  }
  if (options.userDataDir) {
    dirs.push(path.join(options.userDataDir, 'models', 'neutts-plain750'))
    dirs.push(path.join(options.userDataDir, 'models', 'neutts-plain750-v1'))
  }
  if (options.resourcesPath) {
    dirs.push(path.join(options.resourcesPath, 'models', 'neutts-plain750'))
    dirs.push(path.join(options.resourcesPath, 'models', 'neutts-plain750-v1'))
  }
  if (options.dataDir) {
    dirs.push(path.join(options.dataDir, 'neutts-plain750'))
    dirs.push(path.join(options.dataDir, 'neutts-plain750-v1'))
  }
  return Array.from(new Set(dirs))
}

function resolveLocalBinaryPath(options = {}) {
  const exe = process.platform === 'win32' ? 'neutts-local.exe' : 'neutts-local'
  const candidates = []
  if (options.binaryPath) candidates.push(path.resolve(options.binaryPath))
  if (process.env.VALUE_BRAND_NEUTTS_BINARY) candidates.push(path.resolve(process.env.VALUE_BRAND_NEUTTS_BINARY))
  if (options.resourcesPath) candidates.push(path.join(options.resourcesPath, 'speech', exe))
  if (options.userDataDir) candidates.push(path.join(options.userDataDir, 'speech', exe))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return null
}

function runLocalBinarySynthesis({ binaryPath, modelDir, text, speaker, language, format, signal, onChunk }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason || new Error('Aborted'))
    }
    const args = [
      '--model-dir', modelDir,
      '--speaker', speaker,
      '--language', language,
      '--format', format,
    ]
    const child = spawn(binaryPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: {
        // Never allow proxy/remote network leakage inside local speech runner.
        PATH: process.env.PATH || '',
        NO_PROXY: '*',
        VALUE_BRAND_OFFLINE_ONLY: '1',
      },
    })

    const chunks = []
    let totalBytes = 0
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(new Error('本地语音合成超时'))
    }, NEUTTS_TIMEOUT_MS)
    timer.unref?.()

    function onAbort() {
      try { child.kill() } catch {}
      finish(signal.reason || new Error('本地语音合成已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    function finish(err, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(value)
    }

    child.stdout.on('data', chunk => {
      const buf = Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > NEUTTS_MAX_OUTPUT_BYTES) {
        try { child.kill() } catch {}
        return finish(new Error('本地语音输出超过体积上限'))
      }
      chunks.push(buf)
      if (typeof onChunk === 'function') {
        try { onChunk(buf) } catch {}
      }
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.once('error', err => finish(err))
    child.once('close', code => {
      if (code !== 0) {
        return finish(new Error(`本地 NeuTTS 进程退出异常 (${code}): ${stderr.trim()}`))
      }
      finish(null, Buffer.concat(chunks))
    })

    child.stdin.end(text, 'utf8')
  })
}

/**
 * Desktop 100% on-device NeuTTS manager.
 * - Locates pinned `neutts-plain750` model directory (`neutts-backbone-q8_0.gguf`, `neutts-decoder-q8_0.gguf`, `model.json`).
 * - Verifies SHA-256 digests against `scripts/neutts-model.mjs` pins before synthesis.
 * - Streams local PCM/WAV through a local binary/worker when installed.
 * - Returns `{ engine: "neutts-unavailable", reason: "model_not_staged" }` when model weights
 *   are not staged — NEVER calls OS system speech or any remote/cloud TTS service.
 */
function createLocalNeuTtsManager(options = {}) {
  const pins = { ...NEUTTS_MODEL_PINS, ...(options.pins || {}) }
  const requiredFiles = Array.isArray(options.requiredFiles) && options.requiredFiles.length
    ? options.requiredFiles
    : NEUTTS_REQUIRED_FILES
  const digestCache = new Map()

  async function cachedSha256(filePath) {
    const stat = fs.statSync(filePath)
    const key = `${filePath}:${stat.size}:${stat.mtimeMs}`
    if (digestCache.has(key)) return digestCache.get(key)
    const digest = await verifyFileSha256(filePath)
    if (digestCache.size > 64) digestCache.clear()
    digestCache.set(key, digest)
    return digest
  }

  async function inspectModelDir(dirPath) {
    const missingFiles = []
    const invalidFiles = []
    const verifiedFiles = {}

    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      return {
        exists: false,
        modelDir: dirPath,
        missingFiles: [...requiredFiles],
        invalidFiles: [],
        verifiedFiles,
      }
    }

    for (const filename of requiredFiles) {
      const fullPath = path.join(dirPath, filename)
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        missingFiles.push(filename)
        continue
      }
      const actual = await cachedSha256(fullPath)
      const expected = pins[filename]
      if (!expected || actual !== expected) {
        invalidFiles.push({ file: filename, expected, actual })
      } else {
        verifiedFiles[filename] = actual
      }
    }

    return {
      exists: true,
      modelDir: dirPath,
      missingFiles,
      invalidFiles,
      verifiedFiles,
    }
  }

  async function locateAndVerify() {
    const dirs = candidateModelDirs(options)
    let bestPartial = null
    for (const dirPath of dirs) {
      const check = await inspectModelDir(dirPath)
      if (check.exists && check.missingFiles.length === 0 && check.invalidFiles.length === 0) {
        return check
      }
      if (check.exists && !bestPartial) {
        bestPartial = check
      }
    }
    if (bestPartial) return bestPartial
    return {
      exists: false,
      modelDir: dirs[0] || null,
      missingFiles: [...requiredFiles],
      invalidFiles: [],
      verifiedFiles: {},
    }
  }

  async function status() {
    const check = await locateAndVerify()
    const hasWorker = typeof options.synthesizeWorker === 'function'
    const binaryPath = resolveLocalBinaryPath(options)

    if (!check.exists || check.missingFiles.length > 0) {
      return {
        ready: false,
        engine: 'neutts-unavailable',
        reason: 'model_not_staged',
        osSpeechFallback: false,
        remoteCallsAllowed: false,
        sampleRate: NEUTTS_SAMPLE_RATE,
        modelDir: check.modelDir,
        missingFiles: check.missingFiles,
        invalidFiles: check.invalidFiles,
      }
    }

    if (check.invalidFiles.length > 0) {
      return {
        ready: false,
        engine: 'neutts-unavailable',
        reason: 'digest_mismatch',
        osSpeechFallback: false,
        remoteCallsAllowed: false,
        sampleRate: NEUTTS_SAMPLE_RATE,
        modelDir: check.modelDir,
        missingFiles: [],
        invalidFiles: check.invalidFiles,
      }
    }

    if (!hasWorker && !binaryPath) {
      return {
        ready: false,
        engine: 'neutts-unavailable',
        reason: 'runtime_not_installed',
        weightsVerified: true,
        osSpeechFallback: false,
        remoteCallsAllowed: false,
        sampleRate: NEUTTS_SAMPLE_RATE,
        modelDir: check.modelDir,
        missingFiles: [],
        invalidFiles: [],
      }
    }

    return {
      ready: true,
      engine: 'neutts-local',
      reason: 'ready',
      weightsVerified: true,
      osSpeechFallback: false,
      remoteCallsAllowed: false,
      sampleRate: NEUTTS_SAMPLE_RATE,
      modelDir: check.modelDir,
      binaryPath: binaryPath || 'worker',
      missingFiles: [],
      invalidFiles: [],
    }
  }

  async function synthesizeLocal(request = {}, onChunk) {
    if (!request || typeof request !== 'object') {
      throw new Error('Speech synthesis request object is required')
    }
    const text = typeof request.text === 'string' ? request.text.trim() : ''
    if (!text) {
      throw new Error('Speech text cannot be empty')
    }
    if (text.length > NEUTTS_MAX_TEXT_CHARS) {
      throw new Error(`Speech text exceeds ${NEUTTS_MAX_TEXT_CHARS} characters`)
    }
    const speaker = typeof request.speaker === 'string' && request.speaker.trim() ? request.speaker.trim() : 'katy'
    if (!SAFE_SPEAKER_RE.test(speaker)) {
      throw new Error('Invalid speaker identifier')
    }
    const language = request.language === 'en' ? 'en' : 'zh'
    const format = request.format === 'pcm_s16le' ? 'pcm_s16le' : 'wav'

    const currentStatus = await status()
    if (!currentStatus.ready) {
      return {
        ok: false,
        engine: 'neutts-unavailable',
        reason: currentStatus.reason,
        osSpeechFallback: false,
        remoteCallsAllowed: false,
        fallbackText: text,
        language,
        missingFiles: currentStatus.missingFiles,
        invalidFiles: currentStatus.invalidFiles,
      }
    }

    let rawAudio
    if (typeof options.synthesizeWorker === 'function') {
      const streamedChunks = []
      const emitChunk = chunk => {
        const buf = Buffer.from(chunk)
        streamedChunks.push(buf)
        if (typeof onChunk === 'function') onChunk(buf)
      }
      const workerOutput = await options.synthesizeWorker({
        modelDir: currentStatus.modelDir,
        text,
        speaker,
        language,
        format,
        sampleRate: NEUTTS_SAMPLE_RATE,
        signal: request.signal,
        emitChunk,
      })
      if (Buffer.isBuffer(workerOutput) || workerOutput instanceof Uint8Array) {
        rawAudio = Buffer.from(workerOutput)
      } else if (streamedChunks.length > 0) {
        rawAudio = Buffer.concat(streamedChunks)
      } else {
        throw new Error('Local NeuTTS worker produced empty audio')
      }
    } else {
      rawAudio = await runLocalBinarySynthesis({
        binaryPath: currentStatus.binaryPath,
        modelDir: currentStatus.modelDir,
        text,
        speaker,
        language,
        format,
        signal: request.signal,
        onChunk,
      })
    }

    const isWav = rawAudio.length >= 12 &&
      rawAudio.subarray(0, 4).toString('ascii') === 'RIFF' &&
      rawAudio.subarray(8, 12).toString('ascii') === 'WAVE'
    const outputBuffer = format === 'wav' && !isWav ? encodePcm16ToWav(rawAudio, NEUTTS_SAMPLE_RATE, 1) : rawAudio

    return {
      ok: true,
      engine: 'neutts-local',
      remoteCallsAllowed: false,
      sampleRate: NEUTTS_SAMPLE_RATE,
      channels: 1,
      format,
      mime: format === 'wav' ? 'audio/wav' : 'audio/pcm',
      speaker,
      language,
      byteLength: outputBuffer.length,
      audioBase64: outputBuffer.toString('base64'),
    }
  }

  return {
    pins,
    status,
    synthesizeLocal,
  }
}

function installSpeechBridge(trusted, electron = require('electron'), options = {}) {
  const { app, ipcMain } = electron
  const manager = options.manager || createLocalNeuTtsManager({
    userDataDir: options.userDataDir || app?.getPath?.('userData'),
    resourcesPath: options.resourcesPath ?? process.resourcesPath,
    dataDir: options.dataDir,
    modelDir: options.modelDir,
    binaryPath: options.binaryPath,
    synthesizeWorker: options.synthesizeWorker,
    pins: options.pins,
  })

  ipcMain.handle('speech:status', async event => {
    if (!trusted(event)) throw new Error('拒绝未授权的本地语音状态请求')
    return manager.status()
  })

  ipcMain.handle('speech:synthesize-local', async (event, request) => {
    if (!trusted(event)) throw new Error('拒绝未授权的本地语音合成请求')
    return manager.synthesizeLocal(request)
  })

  return { manager }
}

module.exports = {
  NEUTTS_SAMPLE_RATE,
  NEUTTS_MAX_TEXT_CHARS,
  NEUTTS_MODEL_PINS,
  NEUTTS_REQUIRED_FILES,
  verifyFileSha256,
  encodePcm16ToWav,
  createLocalNeuTtsManager,
  installSpeechBridge,
}
