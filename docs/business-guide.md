# Vivian Club 业务运营与语音工作台指南 / Vivian Club Business Operations Handbook

本手册面向 **管理员 / 馆主（Admin / Owner）**、**运营与教练员工（Staff）** 以及 **会员（Member）**，说明 Vivian Club 的业务控制台、五大场景包、右侧流式助手、纯端侧语音操作、CSCAP 不可伪造人工审批、零 DDL 动态模型与自动化规则、PilatesProgress 轻应用以及 CLI / MCP 接入规范。

架构依据：[ADR 0027 业务核心与零 DDL 投影](adr/0027-voice-saas-core-and-zero-ddl-projection.md) · [ADR 0028 CSCAP 不可伪造审批协议](adr/0028-cscap-unforgeable-approval-protocol.md) · [术语表](../GLOSSARY.md)。

---

## 1. 角色与权限分层 / Roles & Access Boundaries

| 角色 / Role | 可访问界面 / Surfaces | 允许的命令与边界 / Command & ACL Scope |
| --- | --- | --- |
| **管理员 / 馆主 (`owner` / `admin` / `manager`)** | 全部 10 个控制台页签（概览、员工、会员、服务预约、任务、经营分析、知识库、审批中心、审计日志、设置） | 完整手动 CRUD、场景包切换、R2/R3 CSCAP 真人审批签名、签发/撤销 `vba_*` Agent 委托令牌、零 DDL 模型与规则变更、查看 `owner_private` 知识文档与未脱敏分析数据集 |
| **员工 / 顾问 / 教练 (`staff` / `coach` / `advisor`)** | 概览、会员档案、排课预约、跟进任务、知识库、脱敏经营分析 | 仅访问授权范围内会员与排课；分析导出自动对手机号/邮箱应用 `staff_masked` PII 脱敏；不可查看 `owner_private` 文档，不可自签管理员 R2/R3 审批 |
| **会员 (`member`)** | 个人助手对话、公开知识库、`member_published` 内容与本人数据空间（含 PilatesProgress 轻应用） | 仅读取 `member_published` 知识文档与本人 `subjectId` 绑定记录；无法访问管理员列表或企业分析数据集（403） |

---

## 2. 手动 CRUD 与五大核心服务模块 / Manual CRUD & 5 Service Modules

Vivian Club 默认围绕五大业务模块组织服务与排班，所有表单操作与 AI 命令共用同一 `CommandGateway`（`/api/business/commands/{commandId}/{preview,execute}`）与审计日志：

1. **美肌芳疗（Beauty）**：敏感肌冷敷护理、水光导入、春季精油芳疗沙龙。
2. **普拉提（Pilates）**：Reformer 核心床 / Cadillac 器械 4 席小班团课与产后私教，预约原子校验教练时间不重叠与席位容量上限。
3. **美学学院（Academy）**：花艺插花、宋代茶道、礼仪与摄影工作坊。
4. **萌宠寄养与洗护（Pet）**：入馆疫苗/驱虫核验与草本 SPA 洗护。
5. **私人穿搭与形象（Styling）**：四季色彩测试、衣橱规划与场合配饰顾问。

- **业务档案与账号解耦**：员工（`business_employees`）与会员（`business_members`）均支持 `accountId = null` 线下建档，独立于 `auth_user` 与模型额度表；支持 CSV 列映射预览与去重导入（[BusinessCsvImport.tsx](../apps/web/BusinessCsvImport.tsx)）。
- **无损归档**：归档员工/会员/记录默认软归档并记入 `business_audit_log`，且不破坏历史预约与引用完整性。

---

## 3. 五大黄金场景包 / 5 Golden Scenario Packs

通过控制台右上角「场景包 / Scenarios」（[BusinessScenarioDialog.tsx](../apps/web/BusinessScenarioDialog.tsx)）或 `POST /api/business/scenarios/{packId}/load` 可在单事务内一键切换相对日期（Asia/Shanghai UTC+8）的完整业务状态，且**严格保留当前登录账号、会话、P-256 审批密钥与 `vba_*` 委托令牌**：

| 场景包 ID / Pack ID | 定位 / Purpose | 核心体量 / Highlights |
| --- | --- | --- |
| `vivian_flagship_day` | **旗舰店 · 完整运营日**（默认推荐） | 6 部门、10 员工、28 会员（含 5 位 14 天内到期）、24 预约（含今日 4/4 满课普拉提）、16 任务、7 篇 FTS5 知识库、3 份报表、2 条真实待审批 CSCAP 单 |
| `vivian_renewal_sprint` | **季度续费冲刺 & 审批演练** | 10/16 会员 3–10 天内到期集中压在单一顾问名下 + 3 条不同类型 CSCAP 审批（`member.batch_assign` / `member.archive` / `rule.enable`） |
| `vivian_pilates_peak` | **周末普拉提满课排班 & 冲突调度** | 4 位普拉提教练 × 32 场紧凑排课（多节 4/4 满班团课），验证冲突检测与候补调度 |
| `vivian_analytics_density` | **经营分析 · 高密度压测包** | 20 员工 × 300 会员 × 640 预约 × 120 任务 × 80 份动态建档，用于虚拟列表与本地 DuckDB-Wasm 压测 |
| `vivian_clean_template` | **纯净 Vivian 模板（零虚假会员）** | 仅安装 6 部门、5 核心服务与初始定义，0 虚假会员/员工/演示预约，适合正式开业录入真实数据 |

---

## 4. 右侧流式业务助手 & 语音优先工作流 / Right-Sidebar Assistant & Voice-First Workflow

- **双引擎实时流式助手（[BusinessAssistantRail.tsx](../apps/web/BusinessAssistantRail.tsx)、`POST /api/business/assistant/stream`）**：
  - 当控制面配置了真实 LLM 渠道时经由 `PiSupervisor` 流式调用 14 个精选只读/轻写/提案工具（`biz_overview`、`biz_member_search`、`kb_search`、`analytics_query`、`biz_task_create`、`biz_propose_high_risk` 等）；在离线或 `MODEL_GATEWAY=mock` 环境下自动切换为确定性本地实时工具引擎（`vivian-local-agent`），调用完全相同的 14 个 Rust 实时工具。
  - **硬安全不变量**：助手内所有工具强制在 `PrincipalKind::PiServerRun` 下执行，绝不绕过 CSCAP 直接落库任何 R2/R3 变更；输出的引用卡片、分析 SQL 提案与审批卡片均可一键跳转到对应工作台视图。
- **端侧语音优先流程（Voice-First）**：
  - 全端语音识别与朗读在客户端本地完成（见 [端侧语音架构指南](speech-on-device.md)）。
  - 管理者可自然口述“把 14 天内到期的 VIP 会员分配给林婉清”或“新建任务回访沈知微”：R0 只读与 R1 轻写直接反馈结果；触发 R2 高风险或防切片（Anti-Salami）升级时，实时通话自动暂停采集 → 播报服务端脱敏 `spokenSummary` → 弹出原生隔离 CSCAP 确认界面 → 真人签名确认后平滑恢复语音会话。

---

## 5. CSCAP 不可伪造人工审批 / CSCAP Unforgeable Human Approval

命令按风险分层执行：**R0 只读**直接返回；**R1 轻写**原子落库并受 5 分钟防切片桶（`salami_rate_buckets`）监控；**R2 高风险**（如 `member.batch_assign`、`member.archive`、`employee.archive`、`appointment.cancel`、`rule.enable`、`definition.apply`）与 **R3 不可逆操作**（如 `definition.hard_purge`）必须经 CSCAP 流程：

1. **生成固化提案**：创建 `ApprovalIntent`（TTL：R2 120s / R3 60s），持久化不可变 `canonical_plan_json`、`plan_digest` 与实时 `base_state_hash`。
2. **仅真人会话拉取挑战**：`GET /api/approvals/{id}/challenge` 强制要求 `HumanInteractive` 主体（任何 `vba_*` 或 `PiServerRun` 返回 **403**），签发一次性 256-bit `serverNonce`（库内仅存哈希）。
3. **跨端硬件隔离签名**：对 `vb-approve-v1|<instanceId>|<approvalId>|<actorId>|<planDigest>|<baseStateHash>|<serverNonce>` 执行 ECDSA P-256（SHA-256）签名：
   - **Desktop**：`main.cjs` 独占弹出 `script-src 'none'` 隔离模态 `BrowserWindow` + `safeStorage` P-256 私钥（[cscap-approval.cjs](../apps/desktop/cscap-approval.cjs)）。
   - **Android / iOS**：独立于 WebView 的原生 Compose / SwiftUI 审批 Sheet + AndroidKeyStore StrongBox / Apple Secure Enclave P-256 私钥与生物特征验证（[BusinessCscapKeyStore.kt](../apps/mobile/android/app/src/main/java/com/valuebrand/app/BusinessCscapKeyStore.kt)、[BusinessMobileSheet.swift](../apps/mobile/ios/App/BusinessMobileSheet.swift)）。
   - **Web**：独立于 `createAgent` 根的审批 Portal（[BusinessApprovalSheet.tsx](../apps/web/BusinessApprovalSheet.tsx)）与 WebAuthn / Passkey。
4. **单事务原子消费**：`POST /api/approvals/{id}/confirm` 在单一 `BEGIN IMMEDIATE` 事务中验签、CAS 消费审批单、实时重算 `base_state_hash`（若并发变更则 `409` 拒绝）并执行固化计划。

---

## 6. 零 DDL 动态模型、规则与 PilatesProgress 轻应用 / Dynamic Schema, Rules & PilatesProgress

- **零 DDL 动态扩展（[BusinessExtensions.tsx](../apps/web/BusinessExtensions.tsx)）**：
  - 通过 `definition.plan`（R0 预览）→ `definition.apply`（R2 审批）为 `member_intake` 等业务对象增改字段，无需 `ALTER TABLE`；系统在同事务内维护二级投影表 `business_field_index`（加速过滤排序）、`business_record_links`（关联完整性 `restrict`/`nullify`/`cascade_archive`）与 `_raw_history`（支持 `definition.rollback` 无损回滚）。
  - 支持基于不可变 `universalId` 的三方模板升级合并（`template.upgrade_plan` / `template.upgrade_apply`）与剥离隐私数据的纯模板导出（`template.export`）。
- **声明式业务规则**：通过 `rule.create` 创建深度 `<= 4` 的过滤 AST 规则（默认 `enabled = false`），经 dry-run 预览与 CSCAP `rule.enable` 确认后启用；支持边沿触发与每小时限流熔断（`maxPerHour`），且规则动作仍受 CSCAP 约束。
- **PilatesProgress 轻应用**：基于统一 `DataSpace` 与本机优先应用运行时构建的普拉提体态与训练进度追踪轻应用；会员仅查看并更新自身 `subjectId` 记录，教练可在授权数据空间内记录体态评估与阶段目标，支持结果快照分享与跨设备个人同步。

---

## 7. CLI 与 MCP 接入规范 / CLI & Stdio MCP Integration

所有外部 CLI、脚本与 MCP Client **必须使用管理员在受信任界面签发的 `vba_*` Agent 委托令牌**（`POST /api/auth/agent-tokens`），严禁传递真人会话 Cookie 或登录密码：

```bash
export VIVIAN_URL="http://127.0.0.1:4310"
export VIVIAN_AGENT_TOKEN="vba_xxxxxxxxxxxxxxxxxxxxxxxx"

# 1. 查看命令目录与工作区概览
pnpm fioly business catalog --json
pnpm fioly business describe --json

# 2. 检索会员与执行 R1 轻写（带幂等键防重）
pnpm fioly business member search --query "黑卡" --json
pnpm fioly business exec task.create \
  --input '{"title":"回访黑卡续费意向","priority":"high"}' \
  --idempotency-key "cli-followup-001" --json

# 3. 发起 R2 高风险提案（仅生成待确认 approvalId，不可通过 CLI 自签）
pnpm fioly business exec member.archive \
  --input '{"memberId":"mem_01","reason":"会籍到期"}' --json

# 4. 启动标准输入输出 MCP Server（供外部 Agent 客户端连接）
pnpm fioly mcp --base-url "$VIVIAN_URL"
```

> 50 任务端到端评测脚本见 [benchmarks/business/eval-50-tasks.mjs](../benchmarks/business/eval-50-tasks.mjs)。
