# 融合业务核心、零 DDL 动态投影与统一命令网关

为落地 Issue #7（Voice-first Dynamic Agent SaaS）与 Issue #8（Unified Agent File Infrastructure）并避免双线重复建设，Value Brand 在单一 Rust/Axum 控制面、SQLite WAL 与既有统一数据空间（[ADR 0026](0026-unified-dataspace-and-runtime-lifecycle.md)）之上，确立**固定核心业务表 + DataSpace 动态对象 + 零 DDL 二级投影表 + 单一 Business Command Gateway** 架构。[控制面决策](0019-axum-control-plane.md) · [可选数据库边界](0025-optional-postgresql.md)

## 核心机制

- **固定核心表与 DataSpace（`app_records`）的明确分层**：
  - **固定核心关系表**承载强约束与高频权限关联对象：`business_employees`、`business_members`（`account_id` 可空，与现有 LLM 额度表 `membership` 彻底解耦，附 `custom_json` 承载 L1 自定义字段）、`business_teams`、`business_role_bindings`、`business_policies`、`business_services`、`business_appointments`（区间 `[start_at, end_at)` 防重叠与多席位容量不变量）、`business_tasks`、`business_definitions`、`business_definition_revisions`、`business_template_installs`、`business_rules`，以及安全敏感表（`approval_intents`、`auth_agent_tokens`、`auth_approval_keys`、`business_audit_log`、`command_receipts`、`salami_rate_buckets`，绝不落入可被普通空间 `editor` 通过 `/api/spaces/{id}/ops` 修改的 `app_records`）。
  - **DataSpace `app_records`** 承载 L2 动态自定义业务对象（如 `pilates_progress`、`pet_service_profile`、`styling_consultation`）与 #5 协作小应用，直接复用 `grant_id`/`joined_seq` 围栏、字段级 3-way `baseValues` 合并与离线同步。
  - **稳定主体标识约定**：动态对象 `app_records.subject_id` 统一绑定稳定业务标识 `business_member.member_id`（而非可空的 `auth_user.id`）。未注册会员即可建档并同步，后续绑定登录账号只需设置 `data_space_members.subject_id = member_id`，零历史重写。
- **零 DDL 二级投影替代 SQLite 表达索引**：
  - 新增 `business_field_index(space_id, object_id, field_id, val_text, val_num, record_id, subject_id, updated_at)`，仅对声明 `indexed: true`（每对象上限 8 个字段）的动态字段在 Writer Actor 同一事务内维护。
  - 新增 `business_record_links(space_id, src_object, src_id, field_id, dst_object, dst_id, on_delete)`，写入时同步校验目标存在且当前主体有读权（返回统一错误码防存在性探测），归档/删除按 `restrict | nullify | cascade_archive` 在 O(log N) 内执行。
- **无损动态定制、规则防环与模板 3-Way 升级**：
  - 手工编辑器与 Agent 语音定制共用 `business.describe` → `definition.plan`（只读输出影响行数、改型样本分类、`planId + digest + baseRevision + expiresAt`）→ CSCAP 确认 → 原子 `apply` → `verify`。
  - 删除对象/字段默认 `status = 'archived'`（数据保留、可回滚），硬清理为 R3（≥7 天宽限期 + 0 入向链接 + 0 活跃规则）。字段改型将旧值保留于 `body_json._raw_history.<field>@r<N>`；索引回填 ≤5k 行同步完成，>5k 行经 `durable_jobs` 分 1k keyset 批重建。
  - 规则仅支持声明式过滤 AST（深度 ≤4）+ 边沿触发 `watch_fields`，默认禁用；经 `durable_jobs` 唯一键 `rule:{id}:r{rev}:ev:{eventId}:a{idx}` 幂等、因果深度 `depth <= 3`、`(rule_id, record_id)` 环路熔断、提交前 `assert_fencing_token()` 与实时 `rule.enabled && grant_epoch` 复核杜绝死循环与撤权幽灵执行。
  - 模板升级按不可变 `universal_id` + `origin: "template" | "custom"` 执行 3-way 合并，模板删除已含数据的字段默认 `detach_to_custom`，不覆盖企业私有定制。
- **单一 Business Command Gateway（UI / CLI / MCP / Pi / 规则同源）**：
  - 控制面暴露统一 `GET /api/business/catalog`、`POST /api/business/commands/{id}/preview`、`POST /api/business/commands/{id}/execute`。
  - Web/Desktop/Mobile 手工界面、`pi_supervisor` 进程内 Host Tool、`scripts/vivian.ts`（扩展 `business` CLI 与 stdio MCP Server）、规则执行器与小应用 `app.actions` 全部汇聚到此网关，严禁各端自建平行写库或绕过 `dataspace::ops` 的裸 SQL 路径。
- **防 WAL 饿死的数据快照导出**：
  - 授权数据集导出严禁在跨网络流式传输期间持有长只读事务；控制面采用 5,000 行 Keyset 分批读取并释放只读连接，落盘临时受控文件后再经 File Gateway 交付。

## 考虑过的方案

- **将全部业务实体与审批日志塞入 `app_records`**：普通空间 `editor` 具备通用写接口，难以安全承载审批与策略表；`unique_key` 仅支持等值唯一，无法约束预约区间 `[start_at, end_at)` 与席位容量；且 100k 行下纯 JSON 关联查询退化至 ~100 ms。
- **为自定义字段动态执行 `CREATE INDEX` 表达索引或物理 `ALTER TABLE`**：40 万行 SQLite 实测建立 3 个表达索引产生 **2,305 ms 排他写锁**，且 SQLite 优化器在关联查询 Q3 直接跳过表达索引（94.26 ms vs `business_record_links` 0.43 ms，慢 219 倍）；动态物理 DDL 更违背零重启安全边界。
- **单只读事务流式导出 100k 数据集**：实测在 5k 并发写入下导致 `PRAGMA wal_checkpoint(PASSIVE)` 饿死（`0 / 10,688` 帧），`-wal` 膨胀至 **44.03 MiB**；改为 5k Keyset 分批导出后峰值 `-wal` 仅为 **0.86 MiB（缩小 51 倍）**且吞吐保持 116k rows/s。
- **引入独立 Ontology 引擎或直接复用 Twenty/Chatwoot 后端源码**：Twenty（AGPL-3.0 + Commercial）与 Chatwoot Enterprise（Proprietary）均存在许可证隔离红线，仅借鉴其受控计划预览与自定义属性理念并独立实现。

## 代价与取舍

`business_field_index`（~182 B/条）与 `business_record_links`（~226 B/边）在 40 万行规模下带来约 177 MB 存储与少量单事务索引写入开销，因此将 `indexed: true` 设为按需显式开启并限制每对象最多 8 个索引字段。该取舍换来了零 DDL 锁表、35–231 倍的列表与关联查询提速、100% 确定性的关系完整性与不变量安全边界。
