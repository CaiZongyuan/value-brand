import AVFoundation
import CryptoKit
import Foundation

// MARK: - On-Device Voice Descriptor (Parallels Android SpeechEngine.kt)

struct NeuTtsDeviceVoice: Equatable {
    let id: String
    let fileURL: URL
    let transcript: String
    let language: String
}

enum NeuTtsBackendMode: String, Equatable {
    case localModel = "neutts-local"
    case systemFallback = "avspeech-fallback"
}

enum NeuTtsError: LocalizedError {
    case emptyText
    case cancelled
    case audioEngineFailed(String)

    var errorDescription: String? {
        switch self {
        case .emptyText: return "朗读文本不能为空"
        case .cancelled: return "本地语音合成已取消"
        case .audioEngineFailed(let detail): return "音频引擎启动失败：\(detail)"
        }
    }
}

/// Optional native C++/CoreML local NeuTTS synthesizer binding plugged in when local
/// `neutts-plain750` weights are bundled in the app container. Never makes network calls.
protocol NeuTtsLocalBackend: AnyObject {
    func prepare(modelDirectory: URL, voice: NeuTtsDeviceVoice, language: String) throws
    func render(
        text: String,
        language: String,
        isCancelled: () -> Bool,
        onPcmFloat32Chunk: ([Float]) -> Void
    ) throws
    func releaseVoice()
}

/// 100% on-device iOS NeuTTS synthesis engine using `AVAudioEngine` + `AVAudioPlayerNode`
/// for streaming 24 kHz Float32 PCM playback from local `neutts-plain750` weights.
///
/// Mirrors Android `SpeechEngine.kt` (`prepare`, `synthesize`, `cancel`, `releaseVoice`)
/// and falls back cleanly to on-device `AVSpeechSynthesizer` when GGUF/CoreML weights
/// are not bundled — ZERO remote or cloud TTS calls!
final class NeuTtsEngine: NSObject, AVSpeechSynthesizerDelegate {
    static let sampleRate: Double = 24_000

    /// Official SHA-256 pins matching `scripts/neutts-model.mjs` (`neutts-plain750` v1.0.0).
    static let pinnedDigests: [String: String] = [
        "neutts-backbone-q8_0.gguf": "518f43ae5dafd2a5b2cc0ecba40d364ff6bfc1c12bd587309d624ee716961a98",
        "neutts-decoder-q8_0.gguf": "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
        "model.json": "4c0498a7e4e83a781898bc0af440c2a6a15916e6c8e63e9bce6a759460e2c920",
    ]

    private let audioEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let pcmFormat: AVAudioFormat
    private let speechSynthesizer = AVSpeechSynthesizer()
    private let workQueue = DispatchQueue(label: "com.valuebrand.fioly.neutts", qos: .userInitiated)
    private let stateLock = NSLock()

    private let modelDirectoryURL: URL
    private let localBackend: NeuTtsLocalBackend?

    private var preparedVoice: NeuTtsDeviceVoice?
    private var preparedLanguage: String?
    private var engineConfigured = false
    private var cancelledFlag = false
    private var pendingFallbackCompletion: ((Result<NeuTtsBackendMode, Error>) -> Void)?

    init(
        modelDirectoryURL: URL? = nil,
        localBackend: NeuTtsLocalBackend? = nil
    ) {
        self.pcmFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Self.sampleRate,
            channels: 1,
            interleaved: false
        )!
        self.modelDirectoryURL = modelDirectoryURL ?? Self.defaultModelDirectory()
        self.localBackend = localBackend
        super.init()
        self.speechSynthesizer.delegate = self
    }

    static func defaultModelDirectory() -> URL {
        if let bundled = Bundle.main.url(forResource: "neutts-plain750", withExtension: nil) {
            return bundled
        }
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return appSupport.appendingPathComponent("neutts-plain750-v1", isDirectory: true)
    }

    /// Checks whether all pinned `neutts-plain750` assets exist locally with valid SHA-256 digests.
    func verifyLocalModelBundle() -> Bool {
        let fm = FileManager.default
        for (filename, expectedHex) in Self.pinnedDigests {
            let fileURL = modelDirectoryURL.appendingPathComponent(filename)
            guard fm.fileExists(atPath: fileURL.path) else { return false }
            guard let digest = Self.sha256Hex(of: fileURL), digest == expectedHex else {
                return false
            }
        }
        return true
    }

    var isLocalModelReady: Bool {
        localBackend != nil && verifyLocalModelBundle()
    }

    /// Prepares the requested voice prompt and configures `AVAudioEngine` for 24 kHz Float32 PCM playback.
    func prepare(voice: NeuTtsDeviceVoice, language: String) throws {
        try configureAudioEngineIfNeeded()
        stateLock.lock()
        let alreadyPrepared = preparedVoice == voice && preparedLanguage == language
        stateLock.unlock()
        if alreadyPrepared { return }

        if let backend = localBackend, verifyLocalModelBundle() {
            try backend.prepare(modelDirectory: modelDirectoryURL, voice: voice, language: language)
        }
        stateLock.lock()
        preparedVoice = voice
        preparedLanguage = language
        stateLock.unlock()
    }

    /// Synthesizes `text` 100% on-device:
    /// - Streams 24 kHz Float32 PCM chunks through `AVAudioPlayerNode` when local NeuTTS weights + backend are ready.
    /// - Falls back cleanly to on-device `AVSpeechSynthesizer` when weights are not bundled.
    func synthesize(
        voice: NeuTtsDeviceVoice,
        text: String,
        language: String,
        onChunk: ((AVAudioPCMBuffer) -> Void)? = nil,
        completion: @escaping (Result<NeuTtsBackendMode, Error>) -> Void
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            completion(.failure(NeuTtsError.emptyText))
            return
        }

        cancel()
        setCancelled(false)

        workQueue.async { [weak self] in
            guard let self else { return }
            do {
                try self.prepare(voice: voice, language: language)
            } catch {
                DispatchQueue.main.async { completion(.failure(error)) }
                return
            }

            if let backend = self.localBackend, self.verifyLocalModelBundle() {
                self.synthesizeWithLocalModel(
                    backend: backend,
                    text: trimmed,
                    language: language,
                    onChunk: onChunk,
                    completion: completion
                )
            } else {
                self.synthesizeWithSystemFallback(text: trimmed, language: language, completion: completion)
            }
        }
    }

    /// Immediately cancels active playback or synthesis and flushes scheduled PCM buffers.
    func cancel() {
        setCancelled(true)
        if playerNode.isPlaying {
            playerNode.stop()
        }
        playerNode.reset()
        if speechSynthesizer.isSpeaking {
            speechSynthesizer.stopSpeaking(at: .immediate)
        }
        stateLock.lock()
        let pending = pendingFallbackCompletion
        pendingFallbackCompletion = nil
        stateLock.unlock()
        if let pending {
            DispatchQueue.main.async { pending(.failure(NeuTtsError.cancelled)) }
        }
    }

    /// Releases the prepared speaker context and stops the audio engine when idle.
    func releaseVoice() {
        cancel()
        localBackend?.releaseVoice()
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        stateLock.lock()
        preparedVoice = nil
        preparedLanguage = nil
        stateLock.unlock()
    }

    // MARK: - Private Streaming Helpers

    private func configureAudioEngineIfNeeded() throws {
        stateLock.lock()
        let configured = engineConfigured
        stateLock.unlock()

        if !configured {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try session.setActive(true)

            audioEngine.attach(playerNode)
            audioEngine.connect(playerNode, to: audioEngine.mainMixerNode, format: pcmFormat)
            audioEngine.prepare()

            stateLock.lock()
            engineConfigured = true
            stateLock.unlock()
        }

        if !audioEngine.isRunning {
            do {
                try audioEngine.start()
            } catch {
                throw NeuTtsError.audioEngineFailed(error.localizedDescription)
            }
        }
    }

    private func synthesizeWithLocalModel(
        backend: NeuTtsLocalBackend,
        text: String,
        language: String,
        onChunk: ((AVAudioPCMBuffer) -> Void)?,
        completion: @escaping (Result<NeuTtsBackendMode, Error>) -> Void
    ) {
        let group = DispatchGroup()
        var startedPlayback = false

        do {
            try backend.render(
                text: text,
                language: language,
                isCancelled: { [weak self] in self?.isCancelled() ?? true },
                onPcmFloat32Chunk: { [weak self] samples in
                    guard let self, !self.isCancelled(), !samples.isEmpty else { return }
                    guard let buffer = self.makePcmBuffer(from: samples) else { return }
                    onChunk?(buffer)
                    group.enter()
                    self.playerNode.scheduleBuffer(buffer) {
                        group.leave()
                    }
                    if !startedPlayback {
                        startedPlayback = true
                        self.playerNode.play()
                    }
                }
            )
            group.notify(queue: .main) { [weak self] in
                guard let self else { return }
                if self.isCancelled() {
                    completion(.failure(NeuTtsError.cancelled))
                } else {
                    completion(.success(.localModel))
                }
            }
        } catch {
            DispatchQueue.main.async {
                completion(.failure(self.isCancelled() ? NeuTtsError.cancelled : error))
            }
        }
    }

    private func synthesizeWithSystemFallback(
        text: String,
        language: String,
        completion: @escaping (Result<NeuTtsBackendMode, Error>) -> Void
    ) {
        let localeCode = language.lowercased().hasPrefix("en") ? "en-US" : "zh-CN"
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: localeCode)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate

        stateLock.lock()
        pendingFallbackCompletion = completion
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            guard let self, !self.isCancelled() else { return }
            self.speechSynthesizer.speak(utterance)
        }
    }

    private func makePcmBuffer(from samples: [Float]) -> AVAudioPCMBuffer? {
        let frameCount = AVAudioFrameCount(samples.count)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frameCount),
              let channel = buffer.floatChannelData?[0] else {
            return nil
        }
        buffer.frameLength = frameCount
        samples.withUnsafeBufferPointer { src in
            guard let base = src.baseAddress else { return }
            channel.update(from: base, count: samples.count)
        }
        return buffer
    }

    private func setCancelled(_ value: Bool) {
        stateLock.lock()
        cancelledFlag = value
        stateLock.unlock()
    }

    private func isCancelled() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return cancelledFlag
    }

    private static func sha256Hex(of fileURL: URL) -> String? {
        guard let stream = InputStream(url: fileURL) else { return nil }
        stream.open()
        defer { stream.close() }
        var hasher = SHA256()
        let bufferSize = 64 * 1024
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            if read < 0 { return nil }
            if read == 0 { break }
            hasher.update(data: Data(buffer[0..<read]))
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - AVSpeechSynthesizerDelegate

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        stateLock.lock()
        let callback = pendingFallbackCompletion
        pendingFallbackCompletion = nil
        stateLock.unlock()
        if let callback {
            DispatchQueue.main.async { callback(.success(.systemFallback)) }
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        stateLock.lock()
        let callback = pendingFallbackCompletion
        pendingFallbackCompletion = nil
        stateLock.unlock()
        if let callback {
            DispatchQueue.main.async { callback(.failure(NeuTtsError.cancelled)) }
        }
    }
}
