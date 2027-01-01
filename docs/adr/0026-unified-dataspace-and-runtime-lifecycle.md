# 统一数据空间模型、成员围栏、持久任务围栏与零空闲应用生命周期

为同时支撑本机轻应用升级为个人同步、家庭共同编辑、按主体隔离的社群跟进空间（如教练与学员）以及千份休眠应用的轻量托管预算，Value Brand 在单一 Axum 控制面与 SQLite WAL 之上收敛出统一的 **DataSpace** 存储模型、增量同步游标、冲突合并与零空闲生命周期规范。[三模式数据边界](0016-local-first-apps.md) · [控制面架构](0019-axum-control-plane.md) · [资源预算](../ARCHITECHTURE.md#服务器资源预算)

## 核心机制

- **统一记录表 `app_records` 与主体级访问控制（Subject-scoped ACLs）**：
  全部托管个人同步与共享数据空间共用 `app_records` 表（按 `space_id`、`collection`、`record_id` 定位，含乐观并发 `version`、软删除 `deleted_at` 与 JSON 载荷）。权限模型除空间级角色（owner / editor / viewer / participant）外，原生支持按 `subject_user_id` 实现**主体级隔离**：在声明主体隔离的集合中，教练或空间管理员可读写全员记录，普通成员仅可见且仅可操作归属自身（`subject_user_id = current_user`）的记录。所有过滤与写入权限判定在 Axum 控制面强制执行。
- **`unique_key` 业务域唯一约束**：
  `app_records` 提供可选规范化列 `unique_key`，并在活跃记录上建立部分唯一索引 `(space_id, collection, unique_key) WHERE deleted_at IS NULL AND unique_key IS NOT NULL`。教练单时段独占预约、每账号一票投票、防重复报名等业务不变量直接由 SQLite Writer Actor 事务内原子约束，无需额外分布式锁。
- **`grant_id` 与 `joined_seq` 成员围栏（Membership Fencing）**：
  成员每次加入或受邀分配唯一 `grant_id` 与加入时的变更水位 `joined_seq`。所有读取、搜索与写入均须校验当前有效 `grant_id` 且增量同步仅暴露 `seq >= joined_seq` 的变更；移除成员立即失效原 `grant_id`、推进空间版本并失效其旧回执窗口；重新受邀分配全新的 `grant_id` 与 `joined_seq`，防止撤权后迟到请求重放或跨区间历史泄露。
- **有界 `UNION ALL` 稀疏游标查询（`app_changes`）**：
  空间变更统一写入 `app_changes`。客户端补拉增量时，Axum 按当前账号有效的空间授权分支构造**有界 `UNION ALL` 稀疏游标查询**——每个授权分支精确命中 `(space_id, seq)` 复合索引并带 `seq > cursor AND seq >= joined_seq`、主体范围过滤及分支 `LIMIT`，再在外层归并排序截断——避免全表 `OR` 过滤引发索引退化与多空间长尾延迟。
- **幂等回执（`app_op_receipts`）与基于 `baseValues` 的 3-way 合并**：
  每次变更提交携带稳定 `op_id`、有效 `grant_id`、预期版本及客户端编辑前的字段快照 `baseValues`。`app_op_receipts` 先按 `(space_id, op_id)` 去重：同载荷重试返回原回执，同 `op_id` 不同载荷返回 `409`。若记录版本已推进，控制面比较 `baseValues`、服务端当前值与客户端提交值执行字段级 3-way 合并：不相交字段修改自动合并并推进版本；同字段冲突或删除竞争返回结构化冲突供用户核对；金额、名额、预约、投票等强一致字段禁用自动合并，严格执行 CAS 校验。
- **持久任务单唤醒与围栏令牌（`durable_jobs`）**：
  托管提醒、条件监测、预约截止与异步投递统一落入 `durable_jobs`。调度器仅维护**单唤醒点（single-wakeup）**监听全局最早 `next_run_at`，避免每应用轮询器。每次领取或超时接管任务在事务内原子递增单调**围栏令牌（`lease_epoch`）**；执行器、Pi Worker 或客户端回填结果、推进计划与投递时必须校验当前 `lease_epoch`，拒绝一切过期租约或脑裂回写。
- **零空闲休眠应用生命周期（Zero-idle Dormant App Lifecycle）**：
  服务端不为单个应用分配常驻进程、容器、数据库连接、轮询器或独立 WebSocket；休眠托管应用仅占静态不可变发布包（内容寻址 `dist/index.html`）、SQLite 行记录与按需索引的 `durable_jobs` 记录，空闲内存与 CPU 增量趋近于零。客户端切离应用或退入后台时落盘草稿并销毁沙箱 iframe、独立 WebView 与构建 Worker，重开时凭不可变缓存与游标增量即时恢复。

## 考虑过的方案

- **每应用独立数据库/表或常驻运行时**：运维与句柄开销随应用数量线性增长，无法满足 1,000 份空闲共享应用平均 RSS 增量 ≤ 8 MiB、CPU 增量 ≤ 0.5% 的目标预算。
- **单条宽 `OR` 查询扫描变更日志**：在 SQLite 中容易退化为全表扫描，延迟随总变更量与成员空间数恶化。
- **客户端最后写入覆盖（LWW）或全量 CRDT**：LWW 会在弱网重连时静默丢失协作者改动；纯 CRDT 难以优雅表达预约独占、名额上限、投票单票与主体级权限撤回等强一致业务不变量。

## 代价与取舍

统一表结构与有界 `UNION ALL` 查询要求在新增业务集合时明确声明主体隔离字段、强一致字段列表与 `unique_key` 规范化规则，且跨空间超大规模游标分页需要控制单次分支数上限（超出阈值时回退空间快照同步）。这一约束换来了单 SQLite WAL 下极低的休眠成本、确定性事务延迟与统一的安全审计边界。
