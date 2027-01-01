# CSCAP 不可伪造人工审批协议与全端本地语音交互边界

为兑现 Issue #7「管理者可全程自然语音操作，高风险动作仅需一次可信人工确认」目标，同时消除 Agent、CLI/MCP、前端 UI 桥接、文档提示注入及跨设备自动化对高风险动作的伪造风险，本决策确立 **CSCAP（Capability-Separated Cryptographic Approval Protocol）** 及全端纯端侧语音交互边界。[统一数据空间](0026-unified-dataspace-and-runtime-lifecycle.md) · [业务核心与命令网关](0027-voice-saas-core-and-zero-ddl-projection.md) · [客户端工具](0023-client-tools.md)

## 核心机制

- **三类主体令牌硬隔离（消除同令牌伪造）**：
  - `AuthSession` 区分 `HumanInteractive`（仅归真人客户端持有：Web `HttpOnly` Cookie、Desktop `main.cjs` 进程隔离令牌、Mobile 原生安全存储）、`AgentDelegated`（`auth_agent_tokens`，前缀 `vba_*`，库内仅存 SHA-256 哈希，限定 `max_risk_tier: R0 | R1 | R2_PROPOSE` 与 TTL）与 `PiServerRun`。
  - CLI、MCP Server 与外部自动化**只能**持 `vba_*` 委托令牌，绝不持有真人交互会话或账号密码。
  - Axum 中间件硬拦截：任何非 `HumanInteractive` 主体调用 `GET /api/approvals/{id}/challenge`、`POST /api/approvals/{id}/confirm` 或 `POST /api/auth/agent-tokens` 一律返回 `403`。Agent 工具目录永不注册 `approval.confirm`。
- **基于现成 `p256` crate 的密码学挑战绑定**：
  - 发起 R2/R3 提案时，控制面持久化不可变 `canonical_plan_json`，计算 `plan_digest = SHA256(canonical_json(plan))`、`base_state_hash = SHA256(sorted[(col, id, rev)] || def_rev || grant_epoch)` 与 256-bit `server_nonce`（库内仅存哈希，**永不向 Agent 返回明文 nonce**），TTL 固定 120s（R2）/ 60s（R3）。
  - 真人客户端渲染**服务端计算的精确 diff（绝不信任模型摘要）**，对 `msg = SHA256("vb-approve-v1" || instance_id || approval_id || actor_id || plan_digest || base_state_hash || server_nonce)` 签名：
    - **Desktop（Electron）**：由 `main.cjs` 独占弹出独立模态 `BrowserWindow`（彻底隔离于主渲染进程 DOM 与 `@ui-sdk` 树），使用 `safeStorage` 保护的 P-256 私钥签名（R3/高风险 R2 叠加 Windows Hello / TouchID）。
    - **Mobile（Android / iOS）**：原生 Compose / SwiftUI 确认 Sheet（独立于隔离 WebView），使用 AndroidKeyStore StrongBox / Apple Secure Enclave P-256 私钥（`BiometricPrompt` / `LAContext`）。
    - **Web**：WebAuthn/FIDO2 Passkey（`userVerification: "required"`，`challenge = msg`，控制面复用 `p256 = "0.13"` 验签）；未登记 Passkey 时，R2 走置于 `createAgent` 根之外且标 `data-agent-hidden` 的独立审批 Portal，R3 需密码/TOTP 二次认证否则保持草稿态。
- **单事务原子消费与防切片（Anti-Salami）升级**：
  - 确认提交在单一 `BEGIN IMMEDIATE` 事务中完成：`HumanInteractive` 复核 → 验签 → 原子 CAS 消费（`status='pending'->'consumed' AND expires_at > now`）→ 实时重算 `base_state_hash`（任何版本推进、目标集合变动或授权撤回均返回 `409` 要求重新预览）→ 执行固化的 `canonical_plan_json`。
  - `salami_rate_buckets` 按 `(actor_id, origin_class, bucket)` 原子累计 5 分钟/1 小时窗内 R1 写次数与受影响不同实体数，超过阈值（如 5 分钟 >3 名不同会员资料修改）单调升级为 R2 `needs_confirmation`，阻止通过连续多次 R1 绕过批处理审批。
- **`@ui-sdk` 协作层安全护栏（非权限边界）**：
  - 实测 `@ui-sdk/react@0.1.0-beta.26` 确认：`allow: () => true` 会绕过 `data-agent-confirm`，`data-agent-secret` 仅脱敏读取仍允许 `setValue` 覆写，且快照硬顶 100 项、存在同名子串碰撞与多步 `act()` 无回滚。
  - 因此 `createAgent` 包装层强制内置 `if (step.confirm) return false`，读写均禁区统一标记 `data-agent-hidden`，所有行内控件带唯一 ID 前缀，高风险操作仅在界面打开预览并交由 CSCAP 通道完成确认。
- **全端纯端侧 ASR / TTS 与语音审批交互**：
  - **所有 ASR 与 TTS 均在客户端本地完成**，不把服务端 `/api/speech` 作为默认路径：ASR 全端采用已切换为 **Apache-2.0** 的最新版 TinyASR（同时暴露其 `worker.js` 内置的无 120s 限制 `type: "file"` 流式文件转写模式）；TTS 在 Android（`libneutts.so` JNI）、iOS（原生 Swift/C++ NeuTTS + `AVAudioEngine`）、Desktop（原生本地 NeuTTS 运行时）与 Web 端侧本地运行。
  - 语音绝不作为身份或确认凭据（不可靠口述“好的/确认”放行 R2/R3）。修复实时通话遇到审批直接断线的行为：触发 R2 审批时暂停采集 → 播报脱敏 `spokenSummary` → 弹出 CSCAP 确认卡 → 真人触控/点击确认后平滑恢复语音会话。
  - 鉴于 TinyASR 贪婪解码（`BEAM=1`）不支持热词偏置，实体名（同音会员/教练/课程）统一在 `final transcript` 后经确定性拼音与模糊匹配做结构化消歧；本地检测到“停止/别发/取消”即时中断回复、作废待审单并取消关联 `durable_jobs`。

## 考虑过的方案

- **沿用现有同令牌 JSON `"confirmed": true` 二步提交**：CLI/MCP 与用户共享 `VIVIAN_TOKEN` 时，Agent 可直接顺序调用 `/prepare` 与 `/submit` 绕过审批；文档提示注入一旦触发工具调用即可酿成实质越权，明确否决。
- **仅靠 `@ui-sdk` `data-agent-confirm` 或浏览器 `Event.isTrusted`**：客户端属性与 `allow` 回调均在渲染进程内存内，无法防御 CLI/MCP 越权调用或误配回调；必须作为 UX 提示层配合服务端 CSCAP。
- **将 iOS / Web TTS 长期依赖服务端 `/api/speech`**：违背端侧优先与隐私最小化约束，并在 4C4G 服务器上引入不必要的 TTS CPU/内存峰值，决定全端统一走端侧 ASR 与 TTS。

## 代价与取舍

CSCAP 要求客户端维护设备级 P-256 密钥/Passkey 与独立审批宿主视图，CLI/MCP 首次接入需由管理员或用户在受信任界面签发 `vba_*` 令牌；全端纯端侧语音要求在主干阶段补齐 iOS 与 Desktop 的原生端侧 NeuTTS 集成。这一投入换来了可证明的防伪造高风险边界、零语音隐私出站与更低的 4C4G 服务端负载。
