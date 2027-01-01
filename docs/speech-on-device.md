# 全端纯端侧语音架构与许可证合规指南 / On-Device Speech Architecture (ASR & TTS)

本文档说明 Fioly / Value Brand 在 **Web、Desktop（Electron）、Android 与 iOS** 四端统一的 **100% 纯端侧语音识别（ASR）与语音合成（TTS）** 架构、许可证合规流程与 CSCAP 语音安全边界。对应架构决策见 [ADR 0028](adr/0028-cscap-unforgeable-approval-protocol.md) 与 [ADR 0029](adr/0029-unified-file-infrastructure-and-storage-port.md)。

---

## 1. 核心原则 / Core Principles

1. **100% 端侧运行，零云端语音外传**：默认路径不向任何第三方云端语音 API 发送音频，也不在 4C4G 主机上把服务端 `/api/speech` 作为默认 TTS 通道，避免隐私出站与服务端 CPU/内存尖峰。
2. **模型完整性校验优先**：所有本地权重在加载或合成前必须通过 SHA-256 摘要核验（与 [scripts/neutts-model.mjs](../scripts/neutts-model.mjs) 与 `tinyasr-assets.mjs` 锁定一致）；缺失或校验不通过时平稳降级为系统端侧语音，绝不回退到远端服务。
3. **语音永不作为高风险审批凭据**：口述“好的 / 确认”只能作为对话上下文，绝不能放行 R2 / R3 高风险操作；必须由隔离的原生 CSCAP 审批弹窗/底部面板完成真人点击或生物特征硬件签名。

---

## 2. 跨端能力矩阵 / Cross-Platform Speech Matrix

| 平台 / Platform | 端侧 ASR / On-Device ASR | 离线音频文件转写 / Offline File ASR | 端侧 TTS / On-Device TTS | 权重未就绪回退 / Fallback |
| --- | --- | --- | --- | --- |
| **Web** | Apache-2.0 TinyASR Wasm (`AudioWorklet` + Silero VAD + `NearSpeech`) | TinyASR Worker `type: "file"` (`tinyasr_file_new`, 5s 分片，无 120s 上限) | 本地语音合成 (`apps/web/localSpeech.ts`) | 浏览器本机 `speechSynthesis`（零远端调用） |
| **Desktop (Electron)** | 与 Web 共用 TinyASR Wasm + `vivianMicrophone.begin()` 瞬态用户激活守卫 | TinyASR Worker `type: "file"`（独立 Web Worker，不阻塞主线程） | [apps/desktop/neutts-local.cjs](../apps/desktop/neutts-local.cjs)（SHA-256 校验 `neutts-plain750` + 本地子进程/Worker 流式 24 kHz PCM/WAV） | 返回 `{ engine: "os-speech-fallback", reason: "model_not_staged" }` |
| **Android** | TinyASR / 原生采集 (`ChatDictation.kt`) | TinyASR `type: "file"` / 本地音频管线 | [SpeechEngine.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/SpeechEngine.kt) (`libvivian_speech.so` + `libneutts.so` JNI，24 kHz 流式 PCM + `SpeechPlayback.kt`) | Android 本地系统 TTS |
| **iOS** | 原生音频采集 + 本地识别 | TinyASR `type: "file"` / 本地音频管线 | [NeuTtsEngine.swift](../apps/mobile/ios/App/NeuTtsEngine.swift) (`AVAudioEngine` + `AVAudioPlayerNode` 24 kHz Float32 PCM，与 Android `SpeechEngine.kt` 接口对齐) | 本地 `AVSpeechSynthesizer`（零云端请求） |

---

## 3. 端侧 ASR：Apache-2.0 TinyASR 流式与离线文件转写

### 3.1 实时流式识别（Streaming ASR）

实现位于 [apps/web/tinyAsr.ts](../apps/web/tinyAsr.ts) 与 [apps/web/speechAssets.ts](../apps/web/speechAssets.ts)：

- 通过 `AudioWorklet`（`voice-capture.js`）采集 16 kHz 单声道音频，前端叠加 `NearSpeech` 近场门限与 Silero VAD（`silero_vad.onnx`），在实时通话模式下利用 `eou`（End-of-Utterance）概率控制停顿切分。
- Electron 桌面端在拉起麦克风前必须通过 `window.vivianMicrophone.begin()` 校验主窗口焦点与瞬态用户激活（`navigator.userActivation.isActive`），防止后台静默录音。

### 3.2 离线文件转写（`type: "file"` Worker 协议）

针对长语音备忘、会议录音与聊天语音附件，`transcribeFileDetailed()`（见 [apps/web/tinyAsr.ts](../apps/web/tinyAsr.ts)）实现了两级端侧转写：

1. **多声道统一降混与重采样**：`downmixToMono16k()` 将立体声或多声道 `AudioBuffer` 平均混合为有限值单声道，并线性重采样至 16 kHz `Float32Array`。
2. **优先使用 `type: "file"` 离线协议**：加载经 SHA-256 校验的 `worker.js`、`tinyasr.wasm`、`silero_vad.onnx` 与语言模型（`zh.tzf` / `en-ru-uk.tzf`），确认支持 `tinyasr_file_new` 后发送 `{ type: "file", file, lang, x }`，以 5 秒分片顺序解码，**解除旧版流式会话 120 秒时长上限**，持续上报 `onProgress(0..1)` 并输出带词级时间戳的 `segments`。
3. **向后兼容回退**：当旧版 `worker.js` 尚未升级包含 `tinyasr_file_new` 时，自动捕获 `FileModeUnsupportedError` 并平稳回退到 5120 样本步长的本地流式会话模式。

### 3.3 后置实体消歧与本地即时打断

- **实体消歧（Post-ASR Disambiguation）**：TinyASR 采用贪婪解码（`BEAM=1`）不支持热词偏置，对同音会员名、教练名与课程名，业务层在 `final transcript` 后统一基于确定性拼音与模糊匹配完成实体候选消歧，再提交命令预览。
- **本地即时打断（Barge-In / Cancel）**：本地检测到“停止 / 别发 / 取消”指令时，立即停止当前 TTS 播放、中止活跃流式请求、作废未签名审批单并取消关联 `durable_jobs`。

---

## 4. TinyASR Apache-2.0 许可证升级工具

上游 TinyASR 已从旧版 GPLv3 切换为 **Apache-2.0** 许可证，并新增了 `tinyasr_file_new` 文件模式。仓库提供 [scripts/sync-tinyasr-apache.mjs](../scripts/sync-tinyasr-apache.mjs) 用于自动化巡检与安全升级：

```bash
# 1. 只读巡检当前 speech-runtime 目录的 SHA-256 哈希、worker 能力与许可证状态（不修改任何文件）
node scripts/sync-tinyasr-apache.mjs --check --runtime-dir ../speech-runtime

# 2. 获取并校验上游 Apache-2.0 产物后执行原子升级：
#    - 逐文件核对 SHA-256 pin（任一不匹配则立即中止，零破坏）
#    - 校验 worker.js 包含 tinyasr_file_new
#    - 原子替换 bindings/web/build/tinyasr/* 并同步更新 tinyasr-assets.mjs 哈希
#    - 删除遗留 GPLv3 tinyasr-source.tar.gz 源码包
#    - 将 TinyASR-LICENSE.txt 更新为 Apache-2.0
node scripts/sync-tinyasr-apache.mjs --apply \
  --runtime-dir ../speech-runtime \
  --source /path/to/upstream-tinyasr-apache \
  --pins /path/to/tinyasr-pins.json
```

> 在运维人员显式运行 `--apply` 之前，脚本绝不改动仓库内既有检查点与 wasm 哈希。

---

## 5. 端侧 TTS：四端 NeuTTS 架构与模型钉选

所有平台共用 [scripts/neutts-model.mjs](../scripts/neutts-model.mjs) 锁定的 `neutts-plain750`（24 kHz 单声道）SHA-256 资产清单：

| 文件名 / File | SHA-256 钉选摘要 / Pinned SHA-256 | 用途 |
| --- | --- | --- |
| `neutts-backbone-q8_0.gguf` | `518f43ae5dafd2a5b2cc0ecba40d364ff6bfc1c12bd587309d624ee716961a98` | 中英混合主干声学模型 |
| `neutts-decoder-q8_0.gguf` | `3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d` | 24 kHz 声码器解码器 |
| `model.json` | `4c0498a7e4e83a781898bc0af440c2a6a15916e6c8e63e9bce6a759460e2c920` | 模型元数据配置 |
| `neutts-voice-encoder-q8_0.gguf` | `716fae94ff76eabd4dca162e6b07f37f4c8b020478bf67ee84dc0b7f9a7a4f08` | 可选音色编码器（自定义音色） |

### 5.1 各端实现细节

- **Android（`SpeechEngine.kt` + `libvivian_speech.so`）**：解包到 `noBackupFilesDir/neutts-plain750-v1`，通过 JNI 调用 `libneutts.so` 逐帧回传 24 kHz PCM 到 `SpeechSink`，支持 `prepare` / `synthesize` / `releaseVoice` 与中英混排自动切句重试。
- **iOS（`NeuTtsEngine.swift`）**：对齐 Android `SpeechEngine.kt` 接口（`prepare` / `synthesize` / `cancel` / `releaseVoice`），通过 `AVAudioEngine` + `AVAudioPlayerNode` 调度 24 kHz Float32 `AVAudioPCMBuffer` 流式播放；在启动前校验本地 `neutts-plain750` 包内 SHA-256，若未随包内置权重则无缝切换至本地 `AVSpeechSynthesizer`（零云端调用）。
- **Desktop（`apps/desktop/neutts-local.cjs`）**：在 `main.cjs` 注册 `speech:status` 与 `speech:synthesize-local`（经 `trusted(event)` 严格校源，通过 `preload.cjs` 暴露为 `window.fiolySpeech`）。查找 `VALUE_BRAND_NEUTTS_MODEL_DIR` / `userData/models/neutts-plain750` / `resources/models/neutts-plain750`，流式校验 SHA-256 后由本地子进程（`shell: false`、`NO_PROXY=*`、`VALUE_BRAND_OFFLINE_ONLY=1`、30s 超时、16 MiB 上限）输出 24 kHz PCM/WAV；未部署权重时返回 `{ ok: false, engine: "os-speech-fallback", reason: "model_not_staged", remoteCallsAllowed: false }`。
- **Mobile Bridge（`apps/mobile/bridge.ts`）**：统一提供 `synthesizeOnDevice()`，按 Desktop `window.fiolySpeech` → Mobile `ValueBrandSpeech` → 浏览器本机 `speechSynthesis` 的顺序本地降级，始终声明 `remoteCallsAllowed: false`。

---

## 6. 语音驱动 CSCAP 审批流程 / Voice-Driven CSCAP Flow

在实时语音通话或语音助手中触发 R2 / R3 高风险操作时，客户端严格遵循以下状态机：

1. **暂停采集**：暂停麦克风推流，避免将播报语音误识别为用户口令。
2. **播报服务端脱敏摘要**：端侧 TTS 朗读控制面计算出的 `spokenSummary`（绝不朗读未经校验的模型自由文本）。
3. **弹出硬件隔离确认界面**：Desktop 由 `main.cjs` 弹出 `script-src 'none'` 独立模态 `BrowserWindow`，Android / iOS 弹出独立于 WebView 的原生 Compose / SwiftUI 审批 Sheet，使用设备级 P-256 私钥签名。
4. **平滑恢复会话**：真人点击确认（或取消）后，将签名提交至 `POST /api/approvals/{id}/confirm` 并播报结果回执，随即恢复语音采集，不再粗暴断线。
